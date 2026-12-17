import { setTimeout as delay } from "node:timers/promises";

import { AdapterRegistry } from "../adapters/registry.js";
import { buildCloneGroupKey, buildPreEnrichCloneKey, buildShopSignatureKey } from "../domain/listing-clone.js";
import { DEFAULT_SUBSCRIPTION_FILTERS } from "../domain/listing-filter.js";
import {
  AdapterError,
  AdapterRateLimitError,
  type CheckExecutionReport,
  type DeliveryPayload,
  type NormalizedListing,
  type PlatformId,
} from "../domain/types.js";
import type { PlatformAdapter } from "../ports/adapter.js";
import type { QueuePort, SearchCheckJobData } from "../ports/queue.js";
import type { RecordedPollDiff, StoragePort } from "../ports/storage.js";
import { formatLocalTimestamp, getPlatformLogger, maskProxyForLog } from "./logger.js";

export interface PollingProfile {
  pollIntervalSec: number;
  maxDetailsPerPoll: number;
}

export function resolvePollingProfile(
  proxyCount: number,
  explicitIntervalSec?: number,
  explicitMaxDetails?: number,
): PollingProfile {
  const pollIntervalSec =
    explicitIntervalSec !== undefined && Number.isFinite(explicitIntervalSec) && explicitIntervalSec > 0
      ? Math.max(5, Math.round(explicitIntervalSec))
      : proxyCount >= 3
        ? Math.max(15, Math.round(75 / Math.min(5, proxyCount)))
        : proxyCount === 2
          ? 38
          : 45;

  const maxDetailsPerPoll =
    explicitMaxDetails !== undefined && Number.isFinite(explicitMaxDetails) && explicitMaxDetails > 0
      ? Math.round(explicitMaxDetails)
      : proxyCount === 0
        ? 6
        : Math.max(6, proxyCount * 3);

  return { pollIntervalSec, maxDetailsPerPoll };
}

interface CooldownStreakState {
  streak: number;
  lastHitAt: number;
  cleanSuccesses: number;
}

const STREAK_RESET_WINDOW_MS = 900_000;
const STREAK_RESET_SUCCESSES = 5;
const MAX_PROGRESSIVE_COOLDOWN_SEC = 600;

export class ProxyPool {
  private cursor = 0;
  private readonly cooldownUntil = new Map<string, number>();
  private readonly streakState = new Map<string, CooldownStreakState>();

  constructor(private readonly proxies: readonly string[]) {}

  get size(): number {
    return this.proxies.length;
  }

  private cooldownKey(proxy: string, platform?: PlatformId): string {
    return platform ? `${platform}|${proxy}` : proxy;
  }

  markRateLimited(proxy: string | undefined, untilMs: number, platform?: PlatformId): void {
    if (!proxy) return;
    const key = this.cooldownKey(proxy, platform);
    const prev = this.cooldownUntil.get(key) ?? 0;
    if (untilMs > prev) {
      this.cooldownUntil.set(key, untilMs);
    }
  }

  coolDown(
    proxy: string | undefined,
    nowMs: number,
    baseWaitSec: number,
    platform?: PlatformId,
  ): { untilMs: number; waitSec: number; streak: number } {
    if (!proxy) {
      const waitSec = Math.max(15, baseWaitSec);
      return { untilMs: nowMs + waitSec * 1000, waitSec, streak: 1 };
    }
    const key = this.cooldownKey(proxy, platform);
    const prev = this.streakState.get(key);
    const shouldResetStreak =
      !prev ||
      prev.cleanSuccesses >= STREAK_RESET_SUCCESSES ||
      nowMs - prev.lastHitAt >= STREAK_RESET_WINDOW_MS;
    const streak = shouldResetStreak ? 1 : prev.streak + 1;
    this.streakState.set(key, { streak, lastHitAt: nowMs, cleanSuccesses: 0 });

    const escalatedSec =
      streak === 1
        ? baseWaitSec
        : streak === 2
          ? Math.max(baseWaitSec, 240)
          : Math.min(MAX_PROGRESSIVE_COOLDOWN_SEC, Math.max(baseWaitSec, 420));
    const waitSec = Math.max(0.01, escalatedSec);
    const untilMs = nowMs + waitSec * 1000;
    this.markRateLimited(proxy, untilMs, platform);
    return { untilMs, waitSec, streak };
  }

  recordSuccess(proxy: string | undefined, nowMs: number, platform?: PlatformId): void {
    if (!proxy) return;
    const key = this.cooldownKey(proxy, platform);
    const state = this.streakState.get(key);
    if (!state) return;
    state.cleanSuccesses += 1;
    if (state.cleanSuccesses >= STREAK_RESET_SUCCESSES || nowMs - state.lastHitAt >= STREAK_RESET_WINDOW_MS) {
      this.streakState.delete(key);
    }
  }

  isCoolingDown(proxy: string, nowMs: number, platform?: PlatformId): boolean {
    const key = this.cooldownKey(proxy, platform);
    const until = this.cooldownUntil.get(key);
    if (until === undefined) return false;
    if (until > nowMs) return true;
    this.cooldownUntil.delete(key);
    return false;
  }

  hasHealthy(nowMs: number, platform?: PlatformId): boolean {
    return this.proxies.some((p) => !this.isCoolingDown(p, nowMs, platform));
  }

  healthyCount(nowMs: number, platform?: PlatformId): number {
    let count = 0;
    for (const p of this.proxies) {
      if (!this.isCoolingDown(p, nowMs, platform)) {
        count += 1;
      }
    }
    return count;
  }

  earliestRecoveryAt(nowMs: number, platform?: PlatformId): number {
    let earliest = Number.POSITIVE_INFINITY;
    for (const proxy of this.proxies) {
      const until = this.cooldownUntil.get(this.cooldownKey(proxy, platform));
      if (until !== undefined && until > nowMs && until < earliest) {
        earliest = until;
      }
    }
    return Number.isFinite(earliest) ? earliest : nowMs;
  }

  next(): string | undefined {
    if (this.proxies.length === 0) return undefined;
    const proxy = this.proxies[this.cursor % this.proxies.length];
    this.cursor = (this.cursor + 1) % this.proxies.length;
    return proxy;
  }

  nextHealthy(nowMs: number, platform?: PlatformId): string | undefined {
    if (this.proxies.length === 0) return undefined;
    for (let i = 0; i < this.proxies.length; i += 1) {
      const proxy = this.proxies[this.cursor % this.proxies.length]!;
      this.cursor = (this.cursor + 1) % this.proxies.length;
      if (!this.isCoolingDown(proxy, nowMs, platform)) {
        return proxy;
      }
    }
    return undefined;
  }

  allStartingAfter(usedProxy?: string): string[] {
    if (this.proxies.length === 0) return [];
    const idx = usedProxy ? this.proxies.indexOf(usedProxy) : -1;
    const start = idx >= 0 ? (idx + 1) % this.proxies.length : 0;
    const ordered: string[] = [];
    for (let i = 0; i < this.proxies.length; i += 1) {
      ordered.push(this.proxies[(start + i) % this.proxies.length]!);
    }
    return ordered;
  }

  healthyStartingAfter(usedProxy: string | undefined, nowMs: number, platform?: PlatformId): string[] {
    return this.allStartingAfter(usedProxy).filter((p) => !this.isCoolingDown(p, nowMs, platform));
  }
}

export interface OrchestratorOptions {
  proxies?: readonly string[] | undefined;
  maxBackoffSec?: number | undefined;
  maxDetailsPerPoll?: number | undefined;
  backgroundEnrichment?: boolean | undefined;
  twoStageDelivery?: boolean | undefined;
  onListingEnriched?:
    | ((
        jobs: readonly DeliveryPayload[],
        stage1UrlsByJobId: ReadonlyMap<number, readonly string[]>,
      ) => Promise<void>)
    | undefined;
  onUpgradeClearNotice?: ((job: DeliveryPayload) => Promise<void>) | undefined;
  staleRebaselineSec?: number | undefined;
  detailRecoveryWaitMs?: number | undefined;
  burstShieldThreshold?: number | undefined;
  now?: (() => number) | undefined;
}

export class MonitorOrchestrator {
  private readonly proxyPool: ProxyPool;
  private readonly maxBackoffSec: number;
  private readonly maxDetailsPerPoll: number;
  private readonly backgroundEnrichment: boolean;
  private readonly twoStageDelivery: boolean;
  private readonly onListingEnriched: OrchestratorOptions["onListingEnriched"];
  private readonly onUpgradeClearNotice: OrchestratorOptions["onUpgradeClearNotice"];
  private readonly staleRebaselineSec: number;
  private readonly detailRecoveryWaitMs: number;
  private readonly burstShieldThreshold: number;
  private readonly now: () => number;
  private readonly activeEnrichments = new Set<Promise<void>>();
  private readonly searchEnrichmentChains = new Map<number, Promise<void>>();
  private readonly searchEnrichmentDepth = new Map<number, number>();
  private readonly pendingRebaselineSearchIds = new Set<number>();
  private readonly heldUpgradeIds = new Set<number>();

  constructor(
    private readonly storage: StoragePort,
    private readonly queue: QueuePort,
    private readonly registry: AdapterRegistry,
    options: OrchestratorOptions = {},
  ) {
    this.proxyPool = new ProxyPool(options.proxies ?? []);
    this.maxBackoffSec = options.maxBackoffSec ?? 600;
    this.maxDetailsPerPoll = options.maxDetailsPerPoll ?? 12;
    this.backgroundEnrichment = options.backgroundEnrichment ?? false;
    this.twoStageDelivery = options.twoStageDelivery ?? false;
    this.onListingEnriched = options.onListingEnriched;
    this.onUpgradeClearNotice = options.onUpgradeClearNotice;
    this.staleRebaselineSec = options.staleRebaselineSec ?? 0;
    this.detailRecoveryWaitMs = Math.max(0, options.detailRecoveryWaitMs ?? 0);
    this.burstShieldThreshold = Math.max(0, options.burstShieldThreshold ?? 15);
    this.now = options.now ?? (() => Date.now());
  }

  async drainEnrichments(): Promise<void> {
    while (this.activeEnrichments.size > 0) {
      await Promise.all([...this.activeEnrichments]);
    }
  }

  async dispatchDueSearches(limit = 20): Promise<number> {
    const nowMs = this.now();
    const due = await this.storage.listDueSearches(nowMs, limit);
    let dispatched = 0;
    const cooldownCache = new Map<PlatformId, number>();

    for (const search of due) {
      let cooldownUntil = cooldownCache.get(search.platform);
      if (cooldownUntil === undefined) {
        cooldownUntil = await this.storage.getPlatformCooldown(search.platform);
        cooldownCache.set(search.platform, cooldownUntil);
      }
      if (cooldownUntil > nowMs) {
        continue;
      }
      await this.queue.enqueueSearchCheck(
        { searchId: search.id, platform: search.platform },
        { jobId: `search-${search.id}` },
      );
      dispatched += 1;
    }
    return dispatched;
  }

  async dispatchPendingDeliveries(limit = 20): Promise<number> {
    const pending = await this.storage.listPendingDeliveries(this.now(), limit);
    if (pending.length > 0) {
      await this.queue.enqueueDeliveries(pending);
    }
    return pending.length;
  }

  private nextUpgradeRetryAtMs(platform: PlatformId): number {
    const nowMs = this.now();
    if (this.proxyPool.size > 0) {
      const earliest = this.proxyPool.earliestRecoveryAt(nowMs, platform);
      if (earliest > nowMs) return Math.max(nowMs + 15_000, earliest + 1_000);
    }
    return nowMs + 60_000;
  }

  async dispatchDueUpgrades(limit = 6): Promise<number> {
    if (!this.twoStageDelivery || !this.onListingEnriched) return 0;
    const nowMs = this.now();
    const due = await this.storage.listDueUpgrades(nowMs, limit);
    let dispatched = 0;

    for (const pending of due) {
      const { job, upgradeAttempts } = pending;
      if (this.heldUpgradeIds.has(job.jobId)) continue;
      if ((await this.storage.getPlatformCooldown(job.platform)) > this.now()) continue;
      if (this.proxyPool.size > 0 && !this.proxyPool.hasHealthy(this.now(), job.platform)) continue;

      this.heldUpgradeIds.add(job.jobId);
      dispatched += 1;
      let task!: Promise<void>;
      task = (async () => {
        try {
          const adapter = this.registry.get(job.platform);
          if (!adapter.fetchDetails) {
            await this.storage.markUpgradeFailed(job.jobId, "no_details_adapter");
            return;
          }

          const proxyCandidates: Array<string | undefined> =
            this.proxyPool.size > 0 ? this.proxyPool.healthyStartingAfter(undefined, this.now(), job.platform) : [undefined];
          let details: Partial<NormalizedListing> | null = null;
          let rateLimited = false;

          for (const cand of proxyCandidates) {
            if (cand && this.proxyPool.isCoolingDown(cand, this.now(), job.platform)) continue;
            try {
              details = await adapter.fetchDetails(job.listing.url, job.listing.externalId, { proxyUrl: cand });
              this.proxyPool.recordSuccess(cand, this.now(), job.platform);
              rateLimited = false;
              break;
            } catch (err) {
              if (err instanceof AdapterRateLimitError) {
                const waitSec = err.retryAfterSec > 0 ? err.retryAfterSec : 120;
                this.proxyPool.coolDown(cand, this.now(), waitSec, job.platform);
                rateLimited = this.proxyPool.size > 0 && !this.proxyPool.hasHealthy(this.now(), job.platform);
                if (!rateLimited) continue;
                break;
              }
              rateLimited = false;
            }
          }

          if (rateLimited) {
            if (upgradeAttempts + 1 >= 4) {
              await this.storage.markUpgradeFailed(job.jobId, "rate_limited_max_retries");
              await this.onUpgradeClearNotice?.(job).catch(() => undefined);
            } else {
              await this.storage.markUpgradeRetry(job.jobId, this.nextUpgradeRetryAtMs(job.platform), "rate_limited");
            }
            return;
          }

          if (!details) {
            if (upgradeAttempts + 1 >= 3) {
              await this.storage.markUpgradeFailed(job.jobId, "details_unavailable");
              await this.onUpgradeClearNotice?.(job).catch(() => undefined);
            } else {
              await this.storage.markUpgradeRetry(job.jobId, this.now() + 25_000, "details_unavailable");
            }
            return;
          }

          const stage1Urls = [...job.listing.photoUrls];
          const merged: NormalizedListing = {
            ...job.listing,
            condition: details.condition?.trim() || job.listing.condition,
            seller: details.seller?.trim() || job.listing.seller,
            rating: details.rating?.trim() || job.listing.rating,
            reviews: details.reviews?.trim() || job.listing.reviews,
            location: details.location?.trim() || job.listing.location,
            description: details.description?.trim() || job.listing.description,
            completed: details.completed?.trim() || job.listing.completed,
            photoUrls: details.photoUrls?.length ? details.photoUrls : job.listing.photoUrls,
          };
          await this.storage.updateListingDetails(job.platform, job.listing.externalId, merged);
          job.listing = merged;
          await this.onListingEnriched!([job], new Map([[job.jobId, stage1Urls]]));
        } finally {
          this.heldUpgradeIds.delete(job.jobId);
          this.activeEnrichments.delete(task);
        }
      })();
      this.activeEnrichments.add(task);
    }

    return dispatched;
  }

  async executeSearchJob(job: SearchCheckJobData): Promise<CheckExecutionReport> {
    const startedAt = this.now();
    const search = await this.storage.getSearchById(job.searchId);
    if (!search) {
      return {
        searchId: job.searchId,
        platform: job.platform,
        canonicalUrl: "",
        baseline: false,
        totalFound: 0,
        newCount: 0,
        queuedJobs: 0,
        durationMs: 0,
        error: "Search not found",
      };
    }

    const cooldownUntil = await this.storage.getPlatformCooldown(search.platform);
    if (cooldownUntil > startedAt) {
      return {
        searchId: search.id,
        platform: search.platform,
        canonicalUrl: search.canonicalUrl,
        baseline: false,
        totalFound: 0,
        newCount: 0,
        queuedJobs: 0,
        durationMs: 0,
        rateLimited: true,
        error: `Platform ${search.platform} is in cooldown until ${new Date(cooldownUntil).toISOString()}`,
      };
    }

    const staleThresholdMs =
      this.staleRebaselineSec > 0 ? Math.max(this.staleRebaselineSec, search.intervalSec * 4) * 1000 : 0;
    const effectiveDueAt = Math.max(search.nextRunAt, cooldownUntil);
    const shouldRebaseline =
      this.pendingRebaselineSearchIds.has(search.id) ||
      (staleThresholdMs > 0 &&
        search.initializedAt !== null &&
        startedAt - effectiveDueAt >= staleThresholdMs);
    if (shouldRebaseline) {
      this.pendingRebaselineSearchIds.add(search.id);
    }

    if (this.proxyPool.size > 0 && !this.proxyPool.hasHealthy(startedAt, search.platform)) {
      const retryUntilMs = this.proxyPool.earliestRecoveryAt(startedAt, search.platform);
      const errorMsg = "All proxies are in cooldown";
      await this.storage.recordPollResult({
        searchId: search.id,
        nowMs: startedAt,
        listings: null,
        nextRunAtMs: retryUntilMs,
        failures: search.failures,
        lastError: errorMsg,
      });
      return {
        searchId: search.id,
        platform: search.platform,
        canonicalUrl: search.canonicalUrl,
        baseline: false,
        totalFound: 0,
        newCount: 0,
        queuedJobs: 0,
        durationMs: 0,
        rateLimited: true,
        error: errorMsg,
      };
    }

    const adapter = this.registry.get(search.platform);
    const maxAttempts = Math.max(1, this.proxyPool.size || 1);
    const isBaselineRun = search.initializedAt === null || shouldRebaseline;
    let lastError: unknown;
    let chosenProxy: string | undefined;

    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      const proxyUrl = this.proxyPool.size > 0 ? this.proxyPool.nextHealthy(this.now(), search.platform) : undefined;
      if (this.proxyPool.size > 0 && !proxyUrl) {
        break;
      }
      chosenProxy = proxyUrl;
      try {
        const listings = await adapter.fetchListings(search.rawUrl, {
          proxyUrl,
          waitForComplete: isBaselineRun,
        });
        const finishedAt = this.now();
        this.proxyPool.recordSuccess(proxyUrl, finishedAt, search.platform);
        const totalProxies = this.proxyPool.size;
        const healthyProxies = totalProxies > 0 ? this.proxyPool.healthyCount(finishedAt, search.platform) : 0;
        const minPoolSec = totalProxies > 0 ? Math.max(search.intervalSec * totalProxies, 42) : search.intervalSec;
        const effectiveIntervalSec =
          totalProxies > 0 && healthyProxies < totalProxies
            ? Math.max(
                search.intervalSec,
                Math.min(75, Math.ceil(minPoolSec / Math.max(1, healthyProxies))),
              )
            : search.intervalSec;
        if (effectiveIntervalSec > search.intervalSec) {
          getPlatformLogger().info("scheduler", "interval.scaled", {
            searchId: search.id,
            platform: search.platform,
            baseIntervalSec: search.intervalSec,
            effectiveIntervalSec,
            healthyProxies,
            totalProxies,
          });
        }
        const nextRunAtMs = startedAt + effectiveIntervalSec * 1000;
        const willEnrich = Boolean(adapter.fetchDetails && this.maxDetailsPerPoll > 0);
        const queuedChains = this.backgroundEnrichment ? (this.searchEnrichmentDepth.get(search.id) ?? 0) : 0;
        const holdWindowMs = Math.max(120_000, this.maxDetailsPerPoll * 15_000) * (queuedChains + 1);
        const holdDeliveriesUntilMs =
          !shouldRebaseline && willEnrich ? finishedAt + holdWindowMs : undefined;
        const recorded = await this.storage.recordPollResult({
          searchId: search.id,
          nowMs: finishedAt,
          listings,
          nextRunAtMs,
          failures: 0,
          lastError: null,
          holdDeliveriesUntilMs,
          forceBaseline: shouldRebaseline,
        });
        this.pendingRebaselineSearchIds.delete(search.id);

        let detailsStats:
          | {
              attempted: number;
              ok: number;
              fail: number;
              skippedClones: number;
              skippedOverflow: number;
              rateLimited: boolean;
            }
          | undefined;
        const heldJobIds = recorded.enqueuedJobs.map((item) => item.jobId);
        const streamedJobIds = new Set<number>();
        const stage1JobIds = new Set<number>();
        const stage1UrlsByJobId = new Map<number, readonly string[]>();
        const listingsToEnrich = collectListingsToEnrich(recorded);
        const enrichKeys = new Set(listingsToEnrich.map((item) => `${item.platform}:${item.externalId}`));

        const runEnrichmentFlow = async () => {
          try {
            if (!recorded.baseline && listingsToEnrich.length > 0 && willEnrich) {
              detailsStats = await this.enrichNewListings(
                adapter,
                listingsToEnrich,
                recorded.enqueuedJobs,
                proxyUrl,
                streamedJobIds,
                stage1JobIds,
                stage1UrlsByJobId,
              );
            }
          } finally {
            const remainingHeldIds = heldJobIds.filter((id) => !streamedJobIds.has(id));
            if (holdDeliveriesUntilMs !== undefined && remainingHeldIds.length > 0) {
              await this.storage.releaseHeldDeliveries(remainingHeldIds, this.now());
            }
          }

          const remainingJobs = recorded.enqueuedJobs.filter((job) => !streamedJobIds.has(job.jobId));
          if (remainingJobs.length > 0) {
            await this.queue.enqueueDeliveries(remainingJobs);
          }
          return detailsStats;
        };

        const runInBackground =
          this.backgroundEnrichment && !recorded.baseline && listingsToEnrich.length > 0 && willEnrich;

        if (runInBackground) {
          const immediateJobs: DeliveryPayload[] = [];
          const chatNoBlockedSellers = new Map<number, boolean>();
          const seenStage1GroupKeysByChat = new Map<number, Set<string>>();

          for (const job of recorded.enqueuedJobs) {
            const needsEnrich = enrichKeys.has(`${job.platform}:${job.listing.externalId}`);
            if (!needsEnrich) {
              immediateJobs.push(job);
              continue;
            }
            if (!this.twoStageDelivery) {
              continue;
            }
            const filters = job.filters ?? DEFAULT_SUBSCRIPTION_FILTERS;
            if (filters.onlyNew || filters.stopWords.length > 0) {
              continue;
            }
            let noBlocked = chatNoBlockedSellers.get(job.chatId);
            if (noBlocked === undefined) {
              noBlocked = (await this.storage.listBlockedSellerKeys(job.chatId)).size === 0;
              chatNoBlockedSellers.set(job.chatId, noBlocked);
            }
            if (!noBlocked) {
              continue;
            }
            const groupKey = buildCloneGroupKey(job.listing);
            if (groupKey) {
              let seenGroups = seenStage1GroupKeysByChat.get(job.chatId);
              if (!seenGroups) {
                seenGroups = new Set<string>();
                seenStage1GroupKeysByChat.set(job.chatId, seenGroups);
              }
              if (seenGroups.has(groupKey)) {
                continue;
              }
              seenGroups.add(groupKey);
            }
            stage1JobIds.add(job.jobId);
            this.heldUpgradeIds.add(job.jobId);
            job.stage1Pending = true;
            stage1UrlsByJobId.set(job.jobId, job.listing.photoUrls);
            immediateJobs.push(job);
          }

          if (stage1JobIds.size > 0) {
            getPlatformLogger().info("details", "two_stage.released", {
              searchId: search.id,
              platform: search.platform,
              stage1Immediate: stage1JobIds.size,
              heldForDetails: recorded.enqueuedJobs.length - immediateJobs.length,
            });
          }

          if (immediateJobs.length > 0) {
            const immediateIds = immediateJobs.map((job) => job.jobId);
            for (const id of immediateIds) streamedJobIds.add(id);
            if (holdDeliveriesUntilMs !== undefined) {
              await this.storage.releaseHeldDeliveries(immediateIds, this.now());
            }
            await this.queue.enqueueDeliveries(immediateJobs);
          }

          const prevChain = this.searchEnrichmentChains.get(search.id) ?? Promise.resolve();
          this.searchEnrichmentDepth.set(search.id, (this.searchEnrichmentDepth.get(search.id) ?? 0) + 1);
          let bgTask!: Promise<void>;
          bgTask = prevChain
            .catch(() => undefined)
            .then(() => runEnrichmentFlow())
            .then((bgStats) => {
              getPlatformLogger().info("details", "details.done", {
                searchId: search.id,
                platform: search.platform,
                ...(bgStats ? { details: bgStats } : {}),
              });
            })
            .catch((err) => {
              getPlatformLogger().error("details", "background.error", {
                searchId: search.id,
                platform: search.platform,
                error: err instanceof Error ? err.message : String(err),
              });
            })
            .finally(() => {
              for (const id of stage1JobIds) {
                this.heldUpgradeIds.delete(id);
              }
              this.activeEnrichments.delete(bgTask);
              const nextDepth = (this.searchEnrichmentDepth.get(search.id) ?? 1) - 1;
              if (nextDepth <= 0) {
                this.searchEnrichmentDepth.delete(search.id);
              } else {
                this.searchEnrichmentDepth.set(search.id, nextDepth);
              }
              if (this.searchEnrichmentChains.get(search.id) === bgTask) {
                this.searchEnrichmentChains.delete(search.id);
              }
            });
          this.searchEnrichmentChains.set(search.id, bgTask);
          this.activeEnrichments.add(bgTask);
        } else {
          await runEnrichmentFlow();
        }

        const report: CheckExecutionReport = {
          searchId: search.id,
          platform: search.platform,
          canonicalUrl: search.canonicalUrl,
          baseline: recorded.baseline,
          totalFound: listings.length,
          newCount: recorded.newListings.length,
          priceDropCount: recorded.priceDropListings.length,
          queuedJobs: recorded.enqueuedJobs.length,
          durationMs: this.now() - startedAt,
        };
        getPlatformLogger().info("scheduler", "check.done", {
          searchId: report.searchId,
          platform: report.platform,
          proxy: maskProxyForLog(proxyUrl),
          baseline: report.baseline,
          ...(shouldRebaseline ? { rebaseline: true } : {}),
          found: report.totalFound,
          newCount: report.newCount,
          ...(report.priceDropCount ? { priceDrops: report.priceDropCount } : {}),
          queued: report.queuedJobs,
          durationMs: report.durationMs,
          ...(runInBackground ? { detailsBackground: true } : detailsStats ? { details: detailsStats } : {}),
        });
        return report;
      } catch (err) {
        lastError = err;
        // If we have multiple proxies and hit a rate limit, cool down that proxy and rotate immediately.
        if (err instanceof AdapterRateLimitError) {
          const baseWaitSec = err.retryAfterSec > 0 ? err.retryAfterSec : 120;
          const cool = proxyUrl
            ? this.proxyPool.coolDown(proxyUrl, this.now(), baseWaitSec, search.platform)
            : { waitSec: baseWaitSec, streak: 1 };
          if (this.proxyPool.size > 0 && this.proxyPool.hasHealthy(this.now(), search.platform)) {
            getPlatformLogger().warn("scheduler", "proxy.rotate", {
              searchId: search.id,
              platform: search.platform,
              attempt: attempt + 1,
              statusCode: err.statusCode,
              cooldownSec: cool.waitSec,
              streak: cool.streak,
              proxy: maskProxyForLog(proxyUrl),
            });
            continue;
          }
        }
        break;
      }
    }

    const finishedAt = this.now();
    const failures = search.failures + 1;
    const retryAfterSec = lastError instanceof AdapterError ? lastError.retryAfterSec : 0;
    const errorMsg = lastError instanceof Error ? lastError.message : String(lastError);
    const isRateLimit = lastError instanceof AdapterRateLimitError;

    let delaySec: number;
    if (isRateLimit) {
      const recoveryMs =
        this.proxyPool.size > 0 ? this.proxyPool.earliestRecoveryAt(finishedAt, search.platform) : finishedAt;
      const poolWaitSec = recoveryMs > finishedAt ? Math.ceil((recoveryMs - finishedAt) / 1000) : 0;
      const baseDirectSec = retryAfterSec || 120;
      const directWaitSec =
        this.proxyPool.size === 0
          ? failures >= 3
            ? Math.max(baseDirectSec, 420)
            : failures === 2
              ? Math.max(baseDirectSec, 240)
              : baseDirectSec
          : baseDirectSec;
      delaySec = Math.min(this.maxBackoffSec, Math.max(15, poolWaitSec || directWaitSec));
      const retryUntilMs = finishedAt + delaySec * 1000;
      await this.storage.setPlatformCooldown(search.platform, retryUntilMs, errorMsg);
      getPlatformLogger().warn("scheduler", "cooldown.set", {
        platform: search.platform,
        until: formatLocalTimestamp(retryUntilMs).stamp,
        retryAfterSec: delaySec,
        reason: errorMsg,
      });
    } else {
      delaySec = Math.min(180, Math.max(15, search.intervalSec) * Math.min(failures, 3));
    }

    await this.storage.recordPollResult({
      searchId: search.id,
      nowMs: finishedAt,
      listings: null,
      nextRunAtMs: finishedAt + delaySec * 1000,
      failures,
      lastError: errorMsg,
    });

    getPlatformLogger().error("scheduler", "check.failed", {
      searchId: search.id,
      platform: search.platform,
      proxy: maskProxyForLog(chosenProxy),
      failures,
      nextDelaySec: delaySec,
      rateLimited: isRateLimit,
      durationMs: finishedAt - startedAt,
      error: errorMsg,
    });

    return {
      searchId: search.id,
      platform: search.platform,
      canonicalUrl: search.canonicalUrl,
      baseline: false,
      totalFound: 0,
      newCount: 0,
      queuedJobs: 0,
      durationMs: finishedAt - startedAt,
      error: errorMsg,
      rateLimited: isRateLimit,
    };
  }

  private async enrichNewListings(
    adapter: PlatformAdapter,
    targetListings: readonly NormalizedListing[],
    enqueuedJobs: RecordedPollDiff["enqueuedJobs"],
    proxyUrl: string | undefined,
    streamedJobIds: Set<number>,
    stage1JobIds: ReadonlySet<number>,
    stage1UrlsByJobId: ReadonlyMap<number, readonly string[]>,
  ): Promise<{
    attempted: number;
    ok: number;
    fail: number;
    skippedClones: number;
    skippedOverflow: number;
    rateLimited: boolean;
  }> {
    const stats = { attempted: 0, ok: 0, fail: 0, skippedClones: 0, skippedOverflow: 0, rateLimited: false };
    if (!adapter.fetchDetails) return stats;

    const jobsByListingKey = new Map<string, RecordedPollDiff["enqueuedJobs"]>();
    for (const job of enqueuedJobs) {
      const key = `${job.platform}:${job.listing.externalId}`;
      const list = jobsByListingKey.get(key) ?? [];
      list.push(job);
      jobsByListingKey.set(key, list);
    }

    const streamListingJobs = async (listing: NormalizedListing): Promise<void> => {
      const jobs = (jobsByListingKey.get(`${listing.platform}:${listing.externalId}`) ?? []).filter(
        (job) => !streamedJobIds.has(job.jobId),
      );
      if (jobs.length === 0) return;
      const ids = jobs.map((j) => j.jobId);
      for (const id of ids) streamedJobIds.add(id);
      await this.storage.releaseHeldDeliveries(ids, this.now());
      await this.queue.enqueueDeliveries(jobs);
    };

    const skipFloodListing = async (listing: NormalizedListing): Promise<void> => {
      const jobs = (jobsByListingKey.get(`${listing.platform}:${listing.externalId}`) ?? []).filter(
        (job) => !streamedJobIds.has(job.jobId),
      );
      if (jobs.length === 0) return;
      for (const job of jobs) {
        streamedJobIds.add(job.jobId);
        await this.storage.markDeliverySkipped(job.jobId, "duplicate_clone");
      }
      stats.skippedClones += 1;
      getPlatformLogger().info("details", "item.skipped_flood", {
        externalId: listing.externalId,
        title: listing.title,
        price: listing.price,
      });
    };

    const prioritizedRaw = prioritizeUniqueListings(targetListings);
    const isAutoloadBurst = this.burstShieldThreshold > 0 && targetListings.length >= this.burstShieldThreshold;
    const seenPreKeys = new Set<string>();
    const shopBurstCounts = new Map<string, number>();
    const dedupedPrioritized: NormalizedListing[] = [];
    for (const item of prioritizedRaw) {
      const preKey = buildPreEnrichCloneKey(item);
      if (preKey && seenPreKeys.has(preKey)) {
        await skipFloodListing(item);
        continue;
      }
      if (isAutoloadBurst) {
        const shopKey = buildShopSignatureKey(item);
        if (shopKey) {
          const shopCount = shopBurstCounts.get(shopKey) ?? 0;
          if (shopCount >= 2) {
            await skipFloodListing(item);
            continue;
          }
          shopBurstCounts.set(shopKey, shopCount + 1);
        }
      }
      if (preKey) seenPreKeys.add(preKey);
      dedupedPrioritized.push(item);
    }
    const effectiveMaxDetails = isAutoloadBurst
      ? Math.min(this.maxDetailsPerPoll, Math.max(4, this.proxyPool.size * 2 || 4))
      : this.maxDetailsPerPoll;
    if (isAutoloadBurst) {
      getPlatformLogger().info("details", "burst.shield", {
        totalNew: targetListings.length,
        deduped: dedupedPrioritized.length,
        effectiveMaxDetails,
      });
    }
    const batch = dedupedPrioritized.slice(0, effectiveMaxDetails);
    const beyondBatch = dedupedPrioritized.slice(effectiveMaxDetails);

    const hasConfiguredProxies = this.proxyPool.size > 0;
    const orderedProxies = hasConfiguredProxies
      ? this.proxyPool.healthyStartingAfter(proxyUrl, this.now(), adapter.platform)
      : [];
    const blockedProxies = new Set<string>();
    const busyProxies = new Set<string>();
    const proxySlotChains = new Map<string, Promise<void>>();
    const sellerCountsByGroup = new Map<string, Map<string, number>>();
    const floodedGroups = new Set<string>();
    let cursor = 0;
    let stopAll = false;
    let recoveryChain: Promise<string[]> | null = null;

    const refreshHealthyProxies = (): string[] => {
      if (!hasConfiguredProxies) return [];
      const nowMs = this.now();
      const fresh = this.proxyPool.healthyStartingAfter(proxyUrl, nowMs, adapter.platform);
      for (const p of fresh) {
        blockedProxies.delete(p);
        if (!orderedProxies.includes(p)) {
          orderedProxies.push(p);
        }
      }
      return orderedProxies.filter(
        (p) => !blockedProxies.has(p) && !this.proxyPool.isCoolingDown(p, nowMs, adapter.platform),
      );
    };

    const withProxySlot = async <T>(candProxy: string | undefined, fn: () => Promise<T>): Promise<T> => {
      if (!candProxy) return await fn();
      const prev = proxySlotChains.get(candProxy) ?? Promise.resolve();
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const nextChain = prev.then(() => gate);
      proxySlotChains.set(candProxy, nextChain);
      await prev;
      busyProxies.add(candProxy);
      try {
        return await fn();
      } finally {
        busyProxies.delete(candProxy);
        release();
        if (proxySlotChains.get(candProxy) === nextChain) {
          proxySlotChains.delete(candProxy);
        }
      }
    };

    const waitForProxyRecovery = async (externalId: string): Promise<string[]> => {
      if (!hasConfiguredProxies || this.detailRecoveryWaitMs <= 0) return [];
      const alreadyHealthy = refreshHealthyProxies();
      if (alreadyHealthy.length > 0) return alreadyHealthy;
      if (recoveryChain) return await recoveryChain;
      recoveryChain = (async () => {
        const rechecked = refreshHealthyProxies();
        if (rechecked.length > 0) return rechecked;
        const nowMs = this.now();
        const rawWaitMs = this.proxyPool.earliestRecoveryAt(nowMs, adapter.platform) - nowMs;
        if (rawWaitMs <= 0) {
          return refreshHealthyProxies();
        }
        const marginMs = Math.min(500, Math.max(5, Math.ceil(rawWaitMs * 0.1)));
        const waitMs = rawWaitMs + marginMs;
        if (waitMs > this.detailRecoveryWaitMs) {
          return [];
        }
        getPlatformLogger().info("details", "item.wait_recovery", { externalId, waitMs });
        await delay(waitMs);
        return refreshHealthyProxies();
      })().finally(() => {
        recoveryChain = null;
      });
      return await recoveryChain;
    };

    let noHealthyProxiesAtStart = hasConfiguredProxies && orderedProxies.length === 0;
    if (noHealthyProxiesAtStart && batch.length > 0 && this.detailRecoveryWaitMs > 0) {
      const recovered = await waitForProxyRecovery(batch[0]!.externalId);
      if (recovered.length > 0) {
        noHealthyProxiesAtStart = false;
      }
    }
    if (noHealthyProxiesAtStart) {
      stats.rateLimited = true;
    }
    const hasMultiProxy = () => orderedProxies.length > 1;

    const runWorker = async (workerIdx: number): Promise<void> => {
      while (!stopAll && cursor < batch.length) {
        const idx = cursor;
        cursor += 1;
        const listing = batch[idx]!;
        const groupKey = buildCloneGroupKey(listing);
        if (groupKey && floodedGroups.has(groupKey)) {
          await skipFloodListing(listing);
          continue;
        }

        let healthy = refreshHealthyProxies();
        let waitedForRecovery = false;
        if (hasConfiguredProxies && healthy.length === 0) {
          const recovered = await waitForProxyRecovery(listing.externalId);
          waitedForRecovery = true;
          healthy = recovered.filter(
            (p) => !blockedProxies.has(p) && !this.proxyPool.isCoolingDown(p, this.now(), adapter.platform),
          );
          if (healthy.length === 0) {
            stats.rateLimited = true;
            stopAll = true;
            break;
          }
        }

        const multi = hasMultiProxy();
        const candidates: Array<string | undefined> = !hasConfiguredProxies
          ? [undefined]
          : (() => {
              const preferred = orderedProxies[workerIdx % orderedProxies.length];
              const startIdx = preferred && healthy.includes(preferred) ? healthy.indexOf(preferred) : 0;
              const rotated = [...healthy.slice(startIdx), ...healthy.slice(0, startIdx)];
              return [
                ...rotated.filter((p) => !busyProxies.has(p)),
                ...rotated.filter((p) => busyProxies.has(p)),
              ];
            })();

        stats.attempted += 1;
        let details: Partial<NormalizedListing> | null = null;
        let nonRateErrors = 0;
        let didTimeoutRetry = false;
        let triedFetch = false;

        for (let i = 0; i < candidates.length; i += 1) {
          const candProxy = candidates[i];
          if (
            candProxy &&
            (blockedProxies.has(candProxy) || this.proxyPool.isCoolingDown(candProxy, this.now(), adapter.platform))
          ) {
            continue;
          }

          try {
            type SlotOutcome = { skipped: true } | { skipped: false; result: Partial<NormalizedListing> };
            const outcome = await withProxySlot<SlotOutcome>(candProxy, async () => {
              if (
                candProxy &&
                (blockedProxies.has(candProxy) ||
                  this.proxyPool.isCoolingDown(candProxy, this.now(), adapter.platform))
              ) {
                return { skipped: true };
              }
              triedFetch = true;
              const result = await adapter.fetchDetails!(listing.url, listing.externalId, { proxyUrl: candProxy });
              return { skipped: false, result };
            });
            if (outcome.skipped) {
              for (const p of refreshHealthyProxies()) {
                if (!candidates.includes(p)) candidates.push(p);
              }
              continue;
            }
            this.proxyPool.recordSuccess(candProxy, this.now(), adapter.platform);
            details = outcome.result;
            break;
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            if (err instanceof AdapterRateLimitError) {
              const baseWaitSec = err.retryAfterSec > 0 ? err.retryAfterSec : 120;
              let coolSec = baseWaitSec;
              let coolStreak = 1;
              if (candProxy) {
                blockedProxies.add(candProxy);
                const cool = this.proxyPool.coolDown(candProxy, this.now(), baseWaitSec, adapter.platform);
                coolSec = cool.waitSec;
                coolStreak = cool.streak;
              }
              const freshHealthy = refreshHealthyProxies();
              getPlatformLogger().warn("details", "item.rate_limited", {
                externalId: listing.externalId,
                statusCode: err.statusCode,
                cooldownSec: coolSec,
                streak: coolStreak,
                proxy: maskProxyForLog(candProxy),
                rotated: freshHealthy.length > 0,
                remaining: Math.max(0, batch.length - cursor),
              });
              if (freshHealthy.length > 0) {
                for (const p of freshHealthy) {
                  if (!candidates.includes(p)) {
                    candidates.push(p);
                  }
                }
                continue;
              }
              if (hasConfiguredProxies && !waitedForRecovery && this.detailRecoveryWaitMs > 0) {
                waitedForRecovery = true;
                const recovered = await waitForProxyRecovery(listing.externalId);
                if (recovered.length > 0) {
                  for (const p of recovered) {
                    candidates.push(p);
                  }
                  continue;
                }
              }
              stats.fail += 1;
              stats.rateLimited = true;
              stopAll = true;
              break;
            }

            nonRateErrors += 1;
            const freshHealthyAfterErr = refreshHealthyProxies();
            for (const p of freshHealthyAfterErr) {
              if (!candidates.includes(p)) candidates.push(p);
            }
            const moreCandidates = candidates.slice(i + 1).some((p) => !p || !blockedProxies.has(p));
            if (multi && nonRateErrors < 2 && moreCandidates) {
              getPlatformLogger().warn("details", "item.retry_proxy", {
                externalId: listing.externalId,
                proxy: maskProxyForLog(candProxy),
                error: msg,
              });
              continue;
            }

            const isTransientTransport =
              err instanceof AdapterError || /timed out|timeout|socket|bidi/i.test(msg);
            if (!didTimeoutRetry && isTransientTransport) {
              didTimeoutRetry = true;
              const freshHealthy = freshHealthyAfterErr.filter((p) => !candidates.includes(p));
              const retryTarget = freshHealthy[0] ?? candProxy;
              candidates.push(retryTarget);
              getPlatformLogger().warn("details", "item.retry_proxy", {
                externalId: listing.externalId,
                proxy: maskProxyForLog(candProxy),
                error: msg,
              });
              continue;
            }

            stats.fail += 1;
            getPlatformLogger().warn("details", "item.error", {
              externalId: listing.externalId,
              proxy: maskProxyForLog(candProxy),
              error: msg,
            });
            break;
          }
        }

        if (hasConfiguredProxies && !triedFetch && !details) {
          const lastChance = waitedForRecovery
            ? refreshHealthyProxies()
            : await waitForProxyRecovery(listing.externalId);
          if (lastChance.length > 0) {
            try {
              const cand = lastChance[0]!;
              details = await withProxySlot(cand, async () => {
                if (blockedProxies.has(cand) || this.proxyPool.isCoolingDown(cand, this.now(), adapter.platform)) {
                  return null;
                }
                triedFetch = true;
                return await adapter.fetchDetails!(listing.url, listing.externalId, { proxyUrl: cand });
              });
            } catch {
              details = null;
            }
          }
          if (!triedFetch && !details) {
            stats.rateLimited = true;
            stopAll = true;
          }
        }

        if (details) {
          stats.ok += 1;
          const merged: NormalizedListing = {
            ...listing,
            condition: details.condition?.trim() || listing.condition,
            seller: details.seller?.trim() || listing.seller,
            rating: details.rating?.trim() || listing.rating,
            reviews: details.reviews?.trim() || listing.reviews,
            location: details.location?.trim() || listing.location,
            description: details.description?.trim() || listing.description,
            completed: details.completed?.trim() || listing.completed,
            photoUrls: details.photoUrls?.length ? details.photoUrls : listing.photoUrls,
          };

          await this.storage.updateListingDetails(listing.platform, listing.externalId, merged);
          const matchingJobs = jobsByListingKey.get(`${listing.platform}:${listing.externalId}`) ?? [];
          for (const job of matchingJobs) {
            job.listing = merged;
          }
          const stage1Jobs = matchingJobs.filter((job) => stage1JobIds.has(job.jobId));
          if (stage1Jobs.length > 0 && this.onListingEnriched) {
            await this.onListingEnriched(stage1Jobs, stage1UrlsByJobId).catch((err) => {
              getPlatformLogger().warn("details", "stage2.upgrade_failed", {
                externalId: listing.externalId,
                error: err instanceof Error ? err.message : String(err),
              });
            });
          }

          const normSeller = merged.seller.replace(/[\u00a0\u202f\s]+/gu, " ").trim().toLowerCase();
          if (groupKey && normSeller) {
            let groupMap = sellerCountsByGroup.get(groupKey);
            if (!groupMap) {
              groupMap = new Map<string, number>();
              sellerCountsByGroup.set(groupKey, groupMap);
            }
            const nextCount = (groupMap.get(normSeller) ?? 0) + 1;
            groupMap.set(normSeller, nextCount);
            if (nextCount >= 2) {
              floodedGroups.add(groupKey);
            }
          }
        }

        if (!stopAll) {
          if (!details && needsDetailEnrichment(listing)) {
            const matching = jobsByListingKey.get(`${listing.platform}:${listing.externalId}`) ?? [];
            const jobs = matching.filter((job) => !streamedJobIds.has(job.jobId));
            for (const job of jobs) {
              streamedJobIds.add(job.jobId);
              await this.storage.markDeliverySkipped(job.jobId, "details_failed_unenriched");
            }
            for (const s1Job of matching.filter((job) => stage1JobIds.has(job.jobId))) {
              await this.storage.markUpgradeFailed(s1Job.jobId, "details_unavailable");
              await this.onUpgradeClearNotice?.(s1Job).catch(() => undefined);
            }
            if (jobs.length > 0) {
              getPlatformLogger().warn("details", "item.skipped_unenriched", {
                externalId: listing.externalId,
                title: listing.title,
                price: listing.price,
              });
            }
          } else {
            await streamListingJobs(listing);
          }
        }
      }
    };

    if (!noHealthyProxiesAtStart && !stopAll && batch.length > 0) {
      const workerCount = hasMultiProxy() ? Math.min(orderedProxies.length, 3, batch.length) : 1;
      await Promise.all(Array.from({ length: workerCount }, (_, workerIdx) => runWorker(workerIdx)));
    }

    if (stopAll || noHealthyProxiesAtStart) {
      for (const pendingItem of batch) {
        const matching = jobsByListingKey.get(`${pendingItem.platform}:${pendingItem.externalId}`) ?? [];
        for (const s1Job of matching.filter((job) => stage1JobIds.has(job.jobId))) {
          await this.storage.markUpgradeRetry(s1Job.jobId, this.nextUpgradeRetryAtMs(adapter.platform), "rate_limited");
        }
        const jobs = matching.filter((job) => !streamedJobIds.has(job.jobId));
        if (jobs.length === 0) continue;
        const groupKey = buildCloneGroupKey(pendingItem);
        if (groupKey && floodedGroups.has(groupKey)) {
          await skipFloodListing(pendingItem);
          continue;
        }
        if (needsDetailEnrichment(pendingItem)) {
          for (const job of jobs) {
            streamedJobIds.add(job.jobId);
            await this.storage.markDeliverySkipped(job.jobId, "rate_limited_unenriched");
          }
          getPlatformLogger().warn("details", "item.skipped_rate_limited", {
            externalId: pendingItem.externalId,
            title: pendingItem.title,
            price: pendingItem.price,
          });
        }
      }
    }

    for (const leftover of beyondBatch) {
      const groupKey = buildCloneGroupKey(leftover);
      if (groupKey && floodedGroups.has(groupKey)) {
        await skipFloodListing(leftover);
        continue;
      }
      const jobs = (jobsByListingKey.get(`${leftover.platform}:${leftover.externalId}`) ?? []).filter(
        (job) => !streamedJobIds.has(job.jobId),
      );
      if (jobs.length === 0) continue;
      for (const job of jobs) {
        streamedJobIds.add(job.jobId);
        await this.storage.markDeliverySkipped(job.jobId, "burst_overflow");
      }
      stats.skippedOverflow += 1;
      getPlatformLogger().info("details", "item.skipped_overflow", {
        externalId: leftover.externalId,
        title: leftover.title,
        price: leftover.price,
      });
    }

    return stats;
  }
}

function needsDetailEnrichment(listing: NormalizedListing): boolean {
  return !listing.seller.trim() && !listing.condition?.trim();
}

function collectListingsToEnrich(recorded: RecordedPollDiff): NormalizedListing[] {
  const seen = new Set<string>();
  const result: NormalizedListing[] = [];
  for (const item of recorded.newListings) {
    const key = `${item.platform}:${item.externalId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(item);
  }
  for (const item of recorded.priceDropListings) {
    if (!needsDetailEnrichment(item)) continue;
    const key = `${item.platform}:${item.externalId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(item);
  }
  return result;
}

function prioritizeUniqueListings(listings: readonly NormalizedListing[]): NormalizedListing[] {
  const seenKeys = new Set<string>();
  const primary: NormalizedListing[] = [];
  const duplicates: NormalizedListing[] = [];
  for (const item of listings) {
    const key = buildCloneGroupKey(item) ?? `${item.platform}:${item.externalId}`;
    if (!seenKeys.has(key)) {
      seenKeys.add(key);
      primary.push(item);
    } else {
      duplicates.push(item);
    }
  }
  return [...primary, ...duplicates];
}
