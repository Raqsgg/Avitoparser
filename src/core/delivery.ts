import { setTimeout as delay } from "node:timers/promises";

import { telegramFetchWithRetry } from "../bot/telegram-fetch.js";
import {
  DEFAULT_SUBSCRIPTION_FILTERS,
  evaluateListingFilters,
  normalizeSellerKey,
} from "../domain/listing-filter.js";
import { formatDropCountLabel, formatPriceRub } from "../domain/price.js";
import type { DeliveryPayload } from "../domain/types.js";
import type { StoragePort } from "../ports/storage.js";
import { buildListingPhotoBuffer, type PhotoFetcher } from "./collage.js";
import { getPlatformLogger } from "./logger.js";

export interface TelegramSendResult {
  messageId: number | null;
  hasPhoto: boolean;
}

export class TelegramDeliveryError extends Error {
  constructor(
    message: string,
    readonly retryAfterSec = 15,
  ) {
    super(message);
    this.name = "TelegramDeliveryError";
  }
}

export type TelegramSender = (
  payload: DeliveryPayload,
  preparedPhoto?: Buffer | null,
) => Promise<TelegramSendResult>;

export type PhotoPreparer = (payload: DeliveryPayload) => Promise<Buffer | null>;

export type TelegramUpdater = (
  messageId: number,
  payload: DeliveryPayload,
  options: { hasPhoto: boolean; preparedPhoto?: Buffer | null | undefined },
) => Promise<void>;

export interface TelegramNoticeOptions {
  maxLength?: number;
  stagePending?: boolean | undefined;
}

export interface HttpSenderOptions {
  photoFetcher?: PhotoFetcher | undefined;
}

function escapeHtml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function decodeHtmlEntities(text: string): string {
  return text
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#(?:39|x27);/gi, "'")
    .replace(/&mdash;/gi, "—")
    .replace(/&ndash;/gi, "–")
    .replace(/&laquo;/gi, "«")
    .replace(/&raquo;/gi, "»");
}

const KNOWN_AVITO_HTML_RE =
  /<\/?(?:p|div|br|span|ul|ol|li|blockquote|h[1-6]|[biu]|strong|em)(?:\s[^>]*)?\/?>/i;
const KNOWN_AVITO_HTML_GLOBAL_RE =
  /<\/?(?:p|div|br|span|ul|ol|li|blockquote|h[1-6]|[biu]|strong|em)(?:\s[^>]*)?\/?>/gi;

/**
 * Strips Avito HTML formatting (<p>, <br>, <li>, etc.) into clean multi-line plain text
 * before Telegram HTML escaping runs.
 */
export function plainListingDescription(value: string): string {
  const normalized = value.replace(/\r\n/g, "\n").trim();
  if (!normalized) return "";
  if (
    !KNOWN_AVITO_HTML_RE.test(normalized) &&
    !/&(?:nbsp|amp|lt|gt|quot|mdash|ndash|laquo|raquo);/i.test(normalized)
  ) {
    return normalized.replace(/\n{3,}/g, "\n\n");
  }

  const withLineBreaks = normalized
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<li\b[^>]*>/gi, "\n• ")
    .replace(/<\/?(?:p|div|ul|ol|blockquote|h[1-6])\b[^>]*>/gi, "\n")
    .replace(KNOWN_AVITO_HTML_GLOBAL_RE, "");

  const decoded = decodeHtmlEntities(withLineBreaks);
  return decoded
    .split("\n")
    .map((line) => line.trim())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

const ADMIN_REGION_RE =
  /республик|област[ьи]|обл\.|автономн|край$|(?:^|\s)р-н(?:\s|$)|район|муниципальн|городской округ|(?:^|\s)г\.о\.|городское?\s+поселение/i;

export function compactLocation(value: string): string {
  const parts = value
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean);
  if (parts.length <= 1) {
    return parts[0] ?? "";
  }
  return parts.find((part) => !ADMIN_REGION_RE.test(part)) ?? parts[0]!;
}

export function formatTelegramNotice(payload: DeliveryPayload, options: TelegramNoticeOptions = {}): string {
  const maxLength = options.maxLength ?? 1024;
  const isStagePending = options.stagePending ?? Boolean(payload.stage1Pending);
  const stageFooter = isStagePending ? "\n\n⏳ <i>Догружаю описание и HD-фото…</i>" : "";
  const effectiveMaxLength = Math.max(120, maxLength - stageFooter.length);
  const { listing, searchLabel } = payload;
  const isPriceDrop = payload.eventType === "price_drop" && Boolean(payload.priceDrop);

  const lines: string[] = [
    `${isPriceDrop ? "🔥" : "🆕"} <b>${escapeHtml(listing.title.trim())}</b>`,
  ];
  if (isPriceDrop && payload.priceDrop) {
    const drop = payload.priceDrop;
    const diffText =
      drop.dropPercent >= 1 ? `(-${drop.dropPercent}%)` : `(-${formatPriceRub(drop.dropAmount)})`;
    lines.push(
      `📉 <b>${escapeHtml(listing.price.trim())}</b> было <s>${escapeHtml(drop.previousPrice)}</s> ${escapeHtml(diffText)} · ⏳ ${escapeHtml(formatDropCountLabel(drop.dropCount))}`,
    );
  } else {
    lines.push(`💰 <b>${escapeHtml(listing.price.trim())}</b>`);
  }
  if (searchLabel.trim()) {
    lines.push(`🔎 ${escapeHtml(searchLabel.trim())}`);
  }
  const locationText = compactLocation(listing.location.trim());
  if (locationText) {
    lines.push(`📍 ${escapeHtml(locationText)}`);
  }
  if (listing.condition?.trim()) {
    lines.push(`📋 Состояние: ${escapeHtml(listing.condition.trim())}`);
  }
  const sellerName = listing.seller.trim();
  const rating = listing.rating.trim();
  const reviews = listing.reviews.trim();
  if (sellerName || rating || reviews) {
    const displaySeller = sellerName || "Продавец";
    const ratingSuffix = rating
      ? ` · ⭐️ ${escapeHtml(rating)}${reviews ? ` (${escapeHtml(reviews)})` : ""}`
      : reviews
        ? ` (${escapeHtml(reviews)})`
        : "";
    lines.push(`👤 ${escapeHtml(displaySeller)}${ratingSuffix}`);
  }
  if (listing.completed?.trim()) {
    lines.push(`🤝 ${escapeHtml(listing.completed.trim())}`);
  }

  const header = lines.join("\n");
  const rawDescription = plainListingDescription(listing.description);
  if (!rawDescription) {
    const base = header.length <= effectiveMaxLength ? header : header.slice(0, effectiveMaxLength);
    return `${base}${stageFooter}`;
  }

  const prefix = "\n\n📝 ";
  const available = effectiveMaxLength - header.length - prefix.length;
  if (available <= 24) {
    const base = header.length <= effectiveMaxLength ? header : header.slice(0, effectiveMaxLength);
    return `${base}${stageFooter}`;
  }

  // Truncate raw plain text first so HTML escaping never splits an entity tag.
  let sliceLen = Math.min(rawDescription.length, available);
  while (sliceLen > 0) {
    const needsEllipsis = sliceLen < rawDescription.length;
    const candidateRaw = needsEllipsis
      ? `${rawDescription.slice(0, Math.max(0, sliceLen - 3)).trimEnd()}...`
      : rawDescription;
    const full = `${header}${prefix}${escapeHtml(candidateRaw)}`;
    if (full.length <= effectiveMaxLength) {
      return `${full}${stageFooter}`;
    }
    sliceLen -= Math.max(4, Math.ceil((full.length - effectiveMaxLength) / 2));
  }

  return `${header}${stageFooter}`;
}

export function buildListingMarkup(payload: DeliveryPayload) {
  const rows: Array<Array<{ text: string; url?: string; callback_data?: string }>> = [
    [{ text: "🔗 Открыть объявление", url: payload.listing.url }],
  ];
  const sellerKey = normalizeSellerKey(payload.listing.seller);
  if (sellerKey) {
    const cleanSeller = payload.listing.seller.replace(/[\u00a0\u202f\s]+/gu, " ").trim();
    const shortSeller = cleanSeller.length > 22 ? `${cleanSeller.slice(0, 19)}...` : cleanSeller;
    rows.push([{ text: `🚫 Скрыть «${shortSeller}»`, callback_data: `blk:${payload.jobId}` }]);
  }
  return {
    inline_keyboard: rows,
  };
}

async function parseTelegramResponse(res: Response): Promise<{
  ok?: boolean;
  description?: string;
  parameters?: { retry_after?: number };
  result?: { message_id?: number };
}> {
  try {
    return (await res.json()) as {
      ok?: boolean;
      description?: string;
      parameters?: { retry_after?: number };
      result?: { message_id?: number };
    };
  } catch {
    return { ok: false, description: `Telegram HTTP ${res.status}` };
  }
}

export function createHttpTelegramSender(botToken: string, options: HttpSenderOptions = {}): TelegramSender {
  return async (payload, preparedPhoto) => {
    const replyMarkup = buildListingMarkup(payload);
    const photoBuffer =
      preparedPhoto !== undefined
        ? preparedPhoto
        : await buildListingPhotoBuffer(payload.listing.photoUrls, options.photoFetcher);

    if (!photoBuffer && payload.listing.photoUrls.length > 0) {
      getPlatformLogger().warn("delivery", "collage.empty", {
        jobId: payload.jobId,
        externalId: payload.listing.externalId,
        urlsCount: payload.listing.photoUrls.length,
      });
    }

    if (photoBuffer) {
      const caption = formatTelegramNotice(payload, { maxLength: 1024 });
      const form = new FormData();
      form.append("chat_id", String(payload.chatId));
      form.append("caption", caption);
      form.append("parse_mode", "HTML");
      form.append("reply_markup", JSON.stringify(replyMarkup));
      form.append("photo", new Blob([new Uint8Array(photoBuffer)], { type: "image/jpeg" }), "listing.jpg");

      const photoRes = await telegramFetchWithRetry(
        `https://api.telegram.org/bot${botToken}/sendPhoto`,
        { method: "POST", body: form },
        { timeoutMs: 15_000, maxAttempts: 2, retryDelayMs: 300 },
      );
      const photoJson = await parseTelegramResponse(photoRes);
      if (photoRes.ok && photoJson.ok) {
        return { messageId: photoJson.result?.message_id ?? null, hasPhoto: true };
      }
      if (photoRes.status === 429 || photoJson.parameters?.retry_after) {
        const retryAfter = photoJson.parameters?.retry_after ?? 30;
        throw new TelegramDeliveryError(photoJson.description ?? `Telegram HTTP ${photoRes.status}`, retryAfter);
      }
      if (photoRes.status !== 400) {
        throw new TelegramDeliveryError(photoJson.description ?? `Telegram HTTP ${photoRes.status}`, 15);
      }
      getPlatformLogger().warn("delivery", "photo.fallback_to_text", {
        jobId: payload.jobId,
        externalId: payload.listing.externalId,
        reason: photoJson.description ?? `HTTP ${photoRes.status}`,
      });
    }

    const text = formatTelegramNotice(payload, { maxLength: 4096 });
    const res = await telegramFetchWithRetry(
      `https://api.telegram.org/bot${botToken}/sendMessage`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          chat_id: payload.chatId,
          text,
          parse_mode: "HTML",
          link_preview_options: { is_disabled: false },
          reply_markup: replyMarkup,
        }),
      },
      { timeoutMs: 15_000, maxAttempts: 2, retryDelayMs: 300 },
    );
    const json = await parseTelegramResponse(res);
    if (!res.ok || !json.ok) {
      const retryAfter = json.parameters?.retry_after ?? (res.status === 429 ? 30 : 15);
      throw new TelegramDeliveryError(json.description ?? `Telegram HTTP ${res.status}`, retryAfter);
    }
    return { messageId: json.result?.message_id ?? null, hasPhoto: false };
  };
}

function samePhotoUrls(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

type TelegramEditOutcome = "ok" | "gone" | "bad_request";

async function checkTelegramEditResponse(
  res: Response,
  json: Awaited<ReturnType<typeof parseTelegramResponse>>,
  context: { jobId: number; messageId: number; method: string },
): Promise<TelegramEditOutcome> {
  if (res.ok && json.ok) {
    return "ok";
  }
  const desc = json.description ?? `Telegram HTTP ${res.status}`;
  if (res.status === 400) {
    if (/message is not modified/i.test(desc)) {
      return "ok";
    }
    if (/message to edit not found|message_id_invalid|message can't be edited/i.test(desc)) {
      getPlatformLogger().warn("delivery", "upgrade.message_gone", {
        jobId: context.jobId,
        messageId: context.messageId,
        method: context.method,
        reason: desc,
      });
      return "gone";
    }
    return "bad_request";
  }
  const retryAfter = json.parameters?.retry_after ?? (res.status === 429 ? 30 : 15);
  throw new TelegramDeliveryError(desc, retryAfter);
}

export function createHttpTelegramUpdater(botToken: string): TelegramUpdater {
  return async (messageId, payload, options) => {
    const replyMarkup = buildListingMarkup(payload);

    const postEditJson = async (
      method: "editMessageCaption" | "editMessageText",
      body: Record<string, unknown>,
    ): Promise<void> => {
      const res = await telegramFetchWithRetry(
        `https://api.telegram.org/bot${botToken}/${method}`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        },
        { timeoutMs: 15_000, maxAttempts: 2, retryDelayMs: 300 },
      );
      const json = await parseTelegramResponse(res);
      const outcome = await checkTelegramEditResponse(res, json, {
        jobId: payload.jobId,
        messageId,
        method,
      });
      if (outcome === "bad_request") {
        throw new TelegramDeliveryError(json.description ?? `Telegram HTTP ${res.status}`, 15);
      }
    };

    if (options.hasPhoto) {
      const caption = formatTelegramNotice(payload, { maxLength: 1024 });
      if (options.preparedPhoto) {
        const form = new FormData();
        form.append("chat_id", String(payload.chatId));
        form.append("message_id", String(messageId));
        form.append(
          "media",
          JSON.stringify({
            type: "photo",
            media: "attach://listing",
            caption,
            parse_mode: "HTML",
          }),
        );
        form.append("reply_markup", JSON.stringify(replyMarkup));
        form.append("listing", new Blob([new Uint8Array(options.preparedPhoto)], { type: "image/jpeg" }), "listing.jpg");

        const mediaRes = await telegramFetchWithRetry(
          `https://api.telegram.org/bot${botToken}/editMessageMedia`,
          { method: "POST", body: form },
          { timeoutMs: 15_000, maxAttempts: 2, retryDelayMs: 300 },
        );
        const mediaJson = await parseTelegramResponse(mediaRes);
        const mediaOutcome = await checkTelegramEditResponse(mediaRes, mediaJson, {
          jobId: payload.jobId,
          messageId,
          method: "editMessageMedia",
        });
        if (mediaOutcome !== "bad_request") {
          return;
        }
        getPlatformLogger().warn("delivery", "upgrade.media_fallback_caption", {
          jobId: payload.jobId,
          messageId,
          reason: mediaJson.description ?? `HTTP ${mediaRes.status}`,
        });
      }

      await postEditJson("editMessageCaption", {
        chat_id: payload.chatId,
        message_id: messageId,
        caption,
        parse_mode: "HTML",
        reply_markup: replyMarkup,
      });
      return;
    }

    const text = formatTelegramNotice(payload, { maxLength: 4096 });
    await postEditJson("editMessageText", {
      chat_id: payload.chatId,
      message_id: messageId,
      text,
      parse_mode: "HTML",
      link_preview_options: { is_disabled: false },
      reply_markup: replyMarkup,
    });
  };
}

class AsyncSemaphore {
  private active = 0;
  private readonly waiters: Array<() => void> = [];

  constructor(private readonly maxConcurrent: number) {}

  async run<T>(fn: () => Promise<T>): Promise<T> {
    if (this.active >= this.maxConcurrent) {
      await new Promise<void>((resolve) => this.waiters.push(resolve));
    }
    this.active += 1;
    try {
      return await fn();
    } finally {
      this.active -= 1;
      const next = this.waiters.shift();
      next?.();
    }
  }
}

const CLONE_DEDUPE_WINDOW_MS = 12 * 3_600_000;

/**
 * Isolated per-chat delivery handler ensuring a burst in one Telegram chat
 * does not throttle deliveries to other subscribers, while pre-rendering photo
 * collages concurrently ahead of the Telegram rate-limit gate.
 */
export class TelegramDeliveryWorker {
  private readonly chatNextAllowedAt = new Map<number, number>();
  private readonly chatChains = new Map<number, Promise<void>>();
  private readonly inFlightJobs = new Map<number, Promise<void>>();
  private readonly sentSnapshots = new Map<
    number,
    { description: string; seller: string; condition: string; photoUrls: readonly string[] }
  >();
  private readonly photoSemaphore: AsyncSemaphore;

  constructor(
    private readonly storage: StoragePort,
    private readonly sender: TelegramSender,
    private readonly perChatGapMs = 1_100,
    private readonly now: () => number = () => Date.now(),
    private readonly preparePhoto?: PhotoPreparer,
    prepareConcurrency = 4,
    private readonly updater?: TelegramUpdater,
  ) {
    this.photoSemaphore = new AsyncSemaphore(Math.max(1, prepareConcurrency));
  }

  handle(payload: DeliveryPayload): Promise<void> {
    const previous = this.chatChains.get(payload.chatId) ?? Promise.resolve();
    const prepareAndClaim = (async () => {
      const claimedRaw = await this.storage.claimDeliveryJob(payload.jobId, this.now());
      if (!claimedRaw) {
        getPlatformLogger().info("delivery", "skipped.claimed", {
          jobId: payload.jobId,
          chatId: payload.chatId,
          externalId: payload.listing.externalId,
        });
        return null;
      }
      const stillNeedsDetails = !claimedRaw.listing.seller.trim() && !claimedRaw.listing.condition?.trim();
      const claimed: DeliveryPayload = {
        ...claimedRaw,
        ...(payload.stage1Pending && stillNeedsDetails ? { stage1Pending: true } : {}),
      };
      const blockedKeys = await this.storage.listBlockedSellerKeys(claimed.chatId);
      const filterResult = evaluateListingFilters(
        claimed.listing,
        claimed.filters ?? DEFAULT_SUBSCRIPTION_FILTERS,
        blockedKeys,
      );
      if (filterResult.matched) {
        await this.storage.markDeliverySkipped(
          claimed.jobId,
          `${filterResult.reason}:${filterResult.detail.slice(0, 60)}`,
        );
        getPlatformLogger().info("delivery", "skipped.filter", {
          jobId: claimed.jobId,
          chatId: claimed.chatId,
          externalId: claimed.listing.externalId,
          reason: filterResult.reason,
          detail: filterResult.detail,
        });
        return null;
      }
      const prepared = this.preparePhoto
        ? await this.photoSemaphore.run(() => this.preparePhoto!(claimed)).catch(() => null)
        : undefined;
      return { claimed, prepared };
    })();

    const run = previous.then(async () => {
      const item = await prepareAndClaim;
      if (!item) return;
      return await this.deliverSingle(item.claimed, item.prepared);
    });
    const settled = run.catch(() => undefined);
    this.chatChains.set(payload.chatId, settled);
    this.inFlightJobs.set(payload.jobId, settled);
    void settled.finally(() => {
      if (this.inFlightJobs.get(payload.jobId) === settled) {
        this.inFlightJobs.delete(payload.jobId);
      }
    });
    return run;
  }

  async upgradeDelivered(payload: DeliveryPayload, stage1PhotoUrls?: readonly string[]): Promise<boolean> {
    if (!this.updater) return false;
    const updater = this.updater;

    const inFlight = this.inFlightJobs.get(payload.jobId);
    if (inFlight) {
      await inFlight;
    }

    const sentInfo = await this.storage.getSentDeliveryInfo(payload.jobId);
    if (!sentInfo) {
      this.sentSnapshots.delete(payload.jobId);
      return false;
    }

    const snapshot = this.sentSnapshots.get(payload.jobId);
    this.sentSnapshots.delete(payload.jobId);
    if (
      snapshot &&
      snapshot.description === payload.listing.description &&
      snapshot.seller === payload.listing.seller &&
      snapshot.condition === (payload.listing.condition ?? "") &&
      samePhotoUrls(snapshot.photoUrls, payload.listing.photoUrls)
    ) {
      return false;
    }

    const blockedKeys = await this.storage.listBlockedSellerKeys(payload.chatId);
    const filterResult = evaluateListingFilters(
      payload.listing,
      payload.filters ?? DEFAULT_SUBSCRIPTION_FILTERS,
      blockedKeys,
    );
    if (filterResult.matched) {
      getPlatformLogger().info("delivery", "upgrade.skipped_filtered", {
        jobId: payload.jobId,
        chatId: payload.chatId,
        externalId: payload.listing.externalId,
        reason: filterResult.reason,
      });
      await this.storage.markUpgradeFailed(payload.jobId, `filtered:${filterResult.reason}`);
      return false;
    }

    const cleanPayload: DeliveryPayload = { ...payload, stage1Pending: false };
    const baseUrls = stage1PhotoUrls ?? snapshot?.photoUrls;
    const photosChanged = baseUrls === undefined ? true : !samePhotoUrls(baseUrls, payload.listing.photoUrls);
    const preparedPhoto =
      sentInfo.hasPhoto && photosChanged && this.preparePhoto && payload.listing.photoUrls.length > 0
        ? await this.photoSemaphore.run(() => this.preparePhoto!(cleanPayload)).catch(() => null)
        : undefined;

    const previous = this.chatChains.get(payload.chatId) ?? Promise.resolve();
    const run = previous.then(async () => {
      try {
        const nowMs = this.now();
        const nextAllowed = this.chatNextAllowedAt.get(payload.chatId) ?? 0;
        const waitMs = nextAllowed - nowMs;
        if (waitMs > 0) {
          await delay(waitMs);
        }
        await updater(sentInfo.messageId, cleanPayload, { hasPhoto: sentInfo.hasPhoto, preparedPhoto });
        const updatedAt = this.now();
        this.chatNextAllowedAt.set(payload.chatId, updatedAt + this.perChatGapMs);
        await this.storage.markUpgradeDone(payload.jobId);
        getPlatformLogger().info("delivery", "upgraded", {
          jobId: payload.jobId,
          chatId: payload.chatId,
          messageId: sentInfo.messageId,
          externalId: payload.listing.externalId,
          hasPhoto: sentInfo.hasPhoto,
          photoUpgraded: Boolean(preparedPhoto),
        });
        return true;
      } catch (err) {
        const retrySec = err instanceof TelegramDeliveryError ? err.retryAfterSec : 15;
        this.chatNextAllowedAt.set(payload.chatId, this.now() + retrySec * 1000);
        getPlatformLogger().warn("delivery", "upgrade.error", {
          jobId: payload.jobId,
          chatId: payload.chatId,
          messageId: sentInfo.messageId,
          externalId: payload.listing.externalId,
          error: err instanceof Error ? err.message : String(err),
        });
        return false;
      }
    });
    const settled = run.then(
      () => undefined,
      () => undefined,
    );
    this.chatChains.set(payload.chatId, settled);
    return await run;
  }

  async clearStage1Notice(payload: DeliveryPayload): Promise<void> {
    if (!this.updater) return;
    const updater = this.updater;
    const inFlight = this.inFlightJobs.get(payload.jobId);
    if (inFlight) {
      await inFlight;
    }
    const sentInfo = await this.storage.getSentDeliveryInfo(payload.jobId);
    if (!sentInfo) return;
    const cleanPayload: DeliveryPayload = { ...payload, stage1Pending: false };

    const previous = this.chatChains.get(payload.chatId) ?? Promise.resolve();
    const run = previous.then(async () => {
      try {
        const nowMs = this.now();
        const nextAllowed = this.chatNextAllowedAt.get(payload.chatId) ?? 0;
        const waitMs = nextAllowed - nowMs;
        if (waitMs > 0) {
          await delay(waitMs);
        }
        await updater(sentInfo.messageId, cleanPayload, { hasPhoto: sentInfo.hasPhoto, preparedPhoto: undefined });
        this.chatNextAllowedAt.set(payload.chatId, this.now() + this.perChatGapMs);
      } catch {
        // Ignore cleanup failure when stripping Stage-1 draft footer.
      }
    });
    const settled = run.then(
      () => undefined,
      () => undefined,
    );
    this.chatChains.set(payload.chatId, settled);
    await run;
  }

  private async deliverSingle(payload: DeliveryPayload, preparedPhoto?: Buffer | null): Promise<void> {
    try {
      const sellerKey = normalizeSellerKey(payload.listing.seller);
      if (sellerKey) {
        const blockedKeys = await this.storage.listBlockedSellerKeys(payload.chatId);
        if (blockedKeys.has(sellerKey)) {
          await this.storage.markDeliverySkipped(
            payload.jobId,
            `filtered_blocked_seller:${payload.listing.seller.trim().slice(0, 60)}`,
          );
          getPlatformLogger().info("delivery", "skipped.filter", {
            jobId: payload.jobId,
            chatId: payload.chatId,
            externalId: payload.listing.externalId,
            reason: "filtered_blocked_seller",
            detail: payload.listing.seller.trim(),
          });
          return;
        }
      }
      const nowForClone = this.now();
      const isClone = await this.storage.hasRecentSimilarDelivery(
        payload.chatId,
        payload.jobId,
        payload.listing,
        nowForClone - CLONE_DEDUPE_WINDOW_MS,
      );
      if (isClone) {
        await this.storage.markDeliverySkipped(payload.jobId, "duplicate_clone");
        getPlatformLogger().info("delivery", "skipped.clone", {
          jobId: payload.jobId,
          chatId: payload.chatId,
          externalId: payload.listing.externalId,
          title: payload.listing.title,
          price: payload.listing.price,
          seller: payload.listing.seller || null,
        });
        return;
      }

      const nextAllowed = this.chatNextAllowedAt.get(payload.chatId) ?? 0;
      const waitMs = nextAllowed - nowForClone;
      if (waitMs > 0) {
        await delay(waitMs);
      }

      const sent = await this.sender(payload, preparedPhoto);
      const sentAt = this.now();
      this.chatNextAllowedAt.set(payload.chatId, sentAt + this.perChatGapMs);
      await this.storage.markDeliverySent(
        payload.jobId,
        sent.messageId,
        sent.hasPhoto,
        sentAt,
        Boolean(payload.stage1Pending),
      );
      if (this.updater && sent.messageId !== null) {
        if (this.sentSnapshots.size >= 500) {
          const oldestKey = this.sentSnapshots.keys().next().value;
          if (oldestKey !== undefined) this.sentSnapshots.delete(oldestKey);
        }
        this.sentSnapshots.set(payload.jobId, {
          description: payload.listing.description,
          seller: payload.listing.seller,
          condition: payload.listing.condition ?? "",
          photoUrls: payload.listing.photoUrls,
        });
      }
      getPlatformLogger().info("delivery", "sent", {
        jobId: payload.jobId,
        chatId: payload.chatId,
        externalId: payload.listing.externalId,
        eventType: payload.eventType ?? "new",
        hasPhoto: sent.hasPhoto,
        photoBytes: preparedPhoto ? preparedPhoto.length : null,
        queueLagMs: payload.createdAtMs ? Math.max(0, sentAt - payload.createdAtMs) : null,
      });
    } catch (err) {
      const retrySec = err instanceof TelegramDeliveryError ? err.retryAfterSec : 15;
      const nowMs = this.now();
      this.chatNextAllowedAt.set(payload.chatId, nowMs + retrySec * 1000);
      const msg = err instanceof Error ? err.message : String(err);
      await this.storage.markDeliveryRetry(payload.jobId, nowMs + retrySec * 1000, msg);
      getPlatformLogger().warn("delivery", "retry", {
        jobId: payload.jobId,
        chatId: payload.chatId,
        externalId: payload.listing.externalId,
        attempts: payload.attempts + 1,
        retryAfterSec: retrySec,
        error: msg,
      });
      throw err;
    }
  }
}
