import { setTimeout as delay } from "node:timers/promises";

import { createDefaultRegistry } from "./adapters/registry.js";
import { createHttpTelegramBotApi, TelegramBot } from "./bot/telegram-bot.js";
import {
  closeTelegramProxyAgents,
  resolveTelegramRouteConfig,
  setTelegramTransportConfig,
} from "./bot/telegram-fetch.js";
import { buildListingPhotoBuffer, setPhotoProxyUrls } from "./core/collage.js";
import {
  createHttpTelegramSender,
  createHttpTelegramUpdater,
  TelegramDeliveryWorker,
} from "./core/delivery.js";
import { FileSystemLogger, maskProxyForLog, setPlatformLogger } from "./core/logger.js";
import { MonitorOrchestrator, resolvePollingProfile } from "./core/scheduler.js";
import { canonicalizeSearchUrl } from "./domain/canonicalize.js";
import { InMemoryQueue } from "./infra/local/memory-queue.js";
import { SqliteStorage } from "./infra/local/sqlite-storage.js";
import { BullMqQueue } from "./infra/pg-bullmq/bullmq-queue.js";
import { PostgresStorage } from "./infra/pg-bullmq/pg-storage.js";
import type { QueuePort } from "./ports/queue.js";
import type { StoragePort } from "./ports/storage.js";
import { parseProxySpec } from "./transport/proxy-bridge.js";
import { closeAllZenSessions } from "./transport/zen-bidi.js";

const DEFAULT_AVITO_URL =
  "https://www.avito.ru/all/tovary_dlya_kompyutera/komplektuyuschie/" +
  "videokarty-ASgBAgICAkTGB~pm7gmmZw/category-rx-6800-xt?cd=1&s=104";

type DeliveryMode = "two_stage" | "wait";

function resolveDeliveryMode(raw?: string): DeliveryMode {
  const normalized = raw?.trim().toLowerCase();
  if (normalized === "wait" || normalized === "strict") {
    return "wait";
  }
  return "two_stage";
}

function parseProxies(): string[] {
  return (process.env.PROXY_URLS ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

function formatSafeProxyLabel(rawProxy?: string): string {
  if (!rawProxy) return "direct";
  try {
    const parsed = parseProxySpec(rawProxy);
    return `${parsed.protocol}://${parsed.host}:${parsed.port}`;
  } catch {
    return "configured-proxy";
  }
}

async function runSingleCheck(rawUrl: string, logger: FileSystemLogger): Promise<void> {
  const registry = createDefaultRegistry(process.env.ZEN_PATH);
  const { platform, canonicalUrl } = canonicalizeSearchUrl(rawUrl);
  const adapter = registry.get(platform);
  const started = Date.now();
  const proxies = parseProxies();
  try {
    console.log(`[route] ${formatSafeProxyLabel(proxies[0])}`);
    logger.info("cli", "check.start", { platform, proxy: formatSafeProxyLabel(proxies[0]) });
    const listings = await adapter.fetchListings(rawUrl, { proxyUrl: proxies[0] });
    const sec = ((Date.now() - started) / 1000).toFixed(1);
    logger.info("cli", "check.done", { platform, found: listings.length, durationMs: Date.now() - started });
    console.log(`[${platform}] ${canonicalUrl}`);
    console.log(`Found ${listings.length} listings in ${sec}s.`);
    for (const item of listings.slice(0, 3)) {
      console.log(`- ${item.title} | ${item.price} | ${item.url}`);
    }
  } finally {
    await closeAllZenSessions();
  }
}

async function runLoop(
  storage: StoragePort,
  queue: QueuePort,
  mode: "local" | "worker",
  logger: FileSystemLogger,
): Promise<void> {
  const registry = createDefaultRegistry(process.env.ZEN_PATH);
  const proxies = parseProxies();
  const deliveryMode = resolveDeliveryMode(process.env.DELIVERY_MODE);
  const { pollIntervalSec, maxDetailsPerPoll } = resolvePollingProfile(
    proxies.length,
    Number(process.env.POLL_INTERVAL_SEC ?? "0"),
    Number(process.env.MAX_DETAILS_PER_POLL ?? "0"),
  );

  const syncNow = Date.now();
  for (const platform of registry.listLivePlatforms()) {
    await storage.syncSearchIntervals(platform, pollIntervalSec, syncNow);
  }
  const expiredStale = await storage.expireStaleDeliveries(syncNow - 180_000, "stale_after_restart");
  if (expiredStale > 0) {
    logger.info("startup", "deliveries.pruned_stale", { count: expiredStale });
    console.log(`Skipped ${expiredStale} stale pending deliveries from previous run.`);
  }
  const expiredUpgrades = await storage.expireStaleUpgrades(syncNow - 600_000, "stale_upgrade_after_restart");
  if (expiredUpgrades > 0) {
    logger.info("startup", "upgrades.pruned_stale", { count: expiredUpgrades });
  }

  const telegramRoute = resolveTelegramRouteConfig(process.env.TELEGRAM_PROXY_URL, proxies);
  setTelegramTransportConfig(telegramRoute);
  setPhotoProxyUrls(proxies);

  logger.info("startup", "loop.start", {
    mode,
    node: process.version,
    livePlatforms: registry.listLivePlatforms(),
    proxies: proxies.map((p) => maskProxyForLog(p)),
    telegramRouteMode: telegramRoute.mode,
    telegramProxies: telegramRoute.proxies.map((p) => maskProxyForLog(p)),
    pollIntervalSec,
    maxDetailsPerPoll,
    deliveryMode,
  });

  const token = process.env.TELEGRAM_BOT_TOKEN?.trim();
  const sender = token
    ? createHttpTelegramSender(token)
    : async () => ({ messageId: null, hasPhoto: false });
  const updater = token ? createHttpTelegramUpdater(token) : undefined;
  const deliveryWorker = new TelegramDeliveryWorker(
    storage,
    sender,
    700,
    () => Date.now(),
    token ? (payload) => buildListingPhotoBuffer(payload.listing.photoUrls) : undefined,
    3,
    updater,
  );

  const orchestrator = new MonitorOrchestrator(storage, queue, registry, {
    proxies,
    maxDetailsPerPoll,
    backgroundEnrichment: true,
    twoStageDelivery: deliveryMode === "two_stage",
    onListingEnriched: async (jobs, stage1UrlsByJobId) => {
      for (const job of jobs) {
        await deliveryWorker.upgradeDelivered(job, stage1UrlsByJobId.get(job.jobId));
      }
    },
    onUpgradeClearNotice: async (job) => {
      await deliveryWorker.clearStage1Notice(job);
    },
    staleRebaselineSec: 180,
    detailRecoveryWaitMs: 35_000,
  });
  console.log(proxies.length > 0 ? `Proxies loaded: ${proxies.length}.` : "Proxies loaded: 0 (direct IP).");
  console.log(
    telegramRoute.mode === "auto"
      ? `Telegram route: direct-first (proxy fallback: ${telegramRoute.proxies.length}).`
      : telegramRoute.mode === "proxy"
        ? `Telegram route: proxy pool (${telegramRoute.proxies.length}).`
        : "Telegram route: direct.",
  );
  console.log(`Diagnostic log: ${logger.getCurrentLogPath()}`);

  await queue.startSearchWorker(async (job) => {
    const report = await orchestrator.executeSearchJob(job);
    console.log(
      `[check] search=${report.searchId} platform=${report.platform} found=${report.totalFound}` +
        ` new=${report.newCount}` +
        (report.priceDropCount ? ` drops=${report.priceDropCount}` : "") +
        ` queued=${report.queuedJobs}` +
        (report.error ? ` err=${report.error}` : ""),
    );
  }, 1);
  await queue.startDeliveryWorker(async (payload) => {
    await deliveryWorker.handle(payload);
  }, 2);

  let bot: TelegramBot | null = null;
  if (token) {
    let inspectProxyCursor = 0;
    const seedChatId = Number(process.env.TELEGRAM_CHAT_ID);
    const botApi = createHttpTelegramBotApi(token);
    bot = new TelegramBot(storage, registry, botApi, {
      onSearchAdded: async (searchId, platform) => {
        await queue.enqueueSearchCheck({ searchId, platform }, { jobId: `search-${searchId}` });
      },
      getProxyUrl: () => {
        if (proxies.length === 0) return undefined;
        const chosen = proxies[inspectProxyCursor % proxies.length];
        inspectProxyCursor += 1;
        return chosen;
      },
      defaultIntervalSec: pollIntervalSec,
      knownChatIds: Number.isFinite(seedChatId) && seedChatId !== 0 ? [seedChatId] : undefined,
      logger: (line) => console.error(`[bot] ${line}`),
    });
    void bot.startPolling();
    console.log("Telegram bot menu & commands enabled.");
  } else {
    console.log("TELEGRAM_BOT_TOKEN is empty — running without interactive bot.");
  }

  let stopping = false;
  const shutdown = async () => {
    if (stopping) return;
    stopping = true;
    logger.info("startup", "loop.shutdown", { mode });
    bot?.stop();
    closeTelegramProxyAgents();
    const drainAc = new AbortController();
    await Promise.race([
      orchestrator.drainEnrichments(),
      delay(10_000, undefined, { signal: drainAc.signal }).catch(() => undefined),
    ]);
    drainAc.abort();
    await closeAllZenSessions();
    await queue.close();
    await storage.close();
    logger.close();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);

  console.log(
    `Platform loop started (${registry.listLivePlatforms().join(", ")}; mode=${deliveryMode}, poll=${pollIntervalSec}s, details=${maxDetailsPerPoll}).`,
  );
  let tick = 0;
  while (!stopping) {
    await orchestrator.dispatchDueSearches(20);
    if (tick % 10 === 0) {
      await orchestrator.dispatchPendingDeliveries(20);
      await orchestrator.dispatchDueUpgrades(6);
    }
    tick += 1;
    await delay(500);
  }
}

async function main(): Promise<void> {
  const logDir = process.env.LOG_DIR?.trim() || "logs";
  const retentionDays = Number(process.env.LOG_RETENTION_DAYS ?? "14") || 14;
  const logger = new FileSystemLogger({ logDir, retentionDays });
  setPlatformLogger(logger);

  process.on("uncaughtException", (err) => {
    logger.error("process", "uncaughtException", { error: err.stack ?? err.message });
    process.exit(1);
  });
  process.on("unhandledRejection", (reason) => {
    logger.error("process", "unhandledRejection", {
      error: reason instanceof Error ? reason.stack ?? reason.message : String(reason),
    });
  });

  const [command = "check", arg] = process.argv.slice(2);
  if (command === "check") {
    await runSingleCheck(arg ?? DEFAULT_AVITO_URL, logger);
    return;
  }
  if (command === "local") {
    const storage = new SqliteStorage(process.env.LOCAL_DB_PATH ?? "data/platform.sqlite3");
    const queue = new InMemoryQueue();
    await runLoop(storage, queue, "local", logger);
    return;
  }
  if (command === "worker") {
    const databaseUrl = process.env.DATABASE_URL;
    const redisUrl = process.env.REDIS_URL;
    if (!databaseUrl || !redisUrl) {
      throw new Error("DATABASE_URL and REDIS_URL are required for worker mode.");
    }
    const storage = new PostgresStorage(databaseUrl);
    await storage.migrate();
    const queue = new BullMqQueue(redisUrl);
    await runLoop(storage, queue, "worker", logger);
    return;
  }
  throw new Error(`Unknown command '${command}'. Use: check [url] | local | worker`);
}

main().catch((err) => {
  const msg = err instanceof Error ? err.stack ?? err.message : String(err);
  console.error(err instanceof Error ? err.message : String(err));
  try {
    const logDir = process.env.LOG_DIR?.trim() || "logs";
    new FileSystemLogger({ logDir }).error("process", "fatal", { error: msg });
  } catch {
    // Ignore secondary log write failure on exit.
  }
  process.exit(1);
});
