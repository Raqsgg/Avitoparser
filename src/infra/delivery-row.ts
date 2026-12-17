import { parseStopWordsInput } from "../domain/listing-filter.js";
import { computePriceDrop, parsePriceAmount } from "../domain/price.js";
import type {
  BlockedSeller,
  DeliveryEventType,
  DeliveryPayload,
  NormalizedListing,
  PlatformId,
  SubscriptionFilters,
  UserSubscriptionSummary,
} from "../domain/types.js";

function parsePhotoUrls(raw: unknown): string[] {
  if (Array.isArray(raw)) {
    return raw.map((item) => String(item));
  }
  if (typeof raw === "string") {
    try {
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed.map((item) => String(item)) : [];
    } catch {
      return [];
    }
  }
  return [];
}

/** Parses persisted subscription filters (`stop_words`, `only_new`) from SQLite or PostgreSQL rows. */
export function parseSubscriptionFilters(stopWordsRaw: unknown, onlyNewRaw: unknown): SubscriptionFilters {
  let stopWords: string[] = [];
  if (Array.isArray(stopWordsRaw)) {
    stopWords = parseStopWordsInput(stopWordsRaw.map((item) => String(item)).join(","));
  } else if (typeof stopWordsRaw === "string" && stopWordsRaw.trim()) {
    try {
      const parsed = JSON.parse(stopWordsRaw);
      if (Array.isArray(parsed)) {
        stopWords = parseStopWordsInput(parsed.map((item) => String(item)).join(","));
      }
    } catch {
      stopWords = parseStopWordsInput(stopWordsRaw);
    }
  }
  const onlyNew = onlyNewRaw === true || onlyNewRaw === 1 || onlyNewRaw === "1" || onlyNewRaw === "true";
  return { stopWords, onlyNew };
}

/** Maps a joined `subscriptions + searches` SQL row into `UserSubscriptionSummary`. */
export function mapSubscriptionSummaryRow(r: Record<string, unknown>): UserSubscriptionSummary {
  return {
    subscriptionId: Number(r.subscription_id),
    searchId: Number(r.search_id),
    platform: String(r.platform) as PlatformId,
    canonicalUrl: String(r.canonical_url),
    rawUrl: String(r.raw_url),
    label: String(r.label),
    intervalSec: Number(r.interval_sec),
    lastCount: r.last_count === null ? null : Number(r.last_count),
    filters: parseSubscriptionFilters(r.stop_words, r.only_new),
  };
}

/** Maps a `blocked_sellers` SQL row into `BlockedSeller`. */
export function mapBlockedSellerRow(r: Record<string, unknown>): BlockedSeller {
  return {
    id: Number(r.id),
    chatId: Number(r.chat_id),
    sellerKey: String(r.seller_key),
    sellerName: String(r.seller_name),
    createdAtMs: Number(r.created_at_ms ?? r.created_at ?? 0),
  };
}

/** Deduplicates listings within a single poll batch by `externalId`, keeping the first occurrence. */
export function deduplicateListingsByExternalId(listings: readonly NormalizedListing[]): NormalizedListing[] {
  const seen = new Set<string>();
  const result: NormalizedListing[] = [];
  for (const item of listings) {
    if (seen.has(item.externalId)) continue;
    seen.add(item.externalId);
    result.push(item);
  }
  return result;
}

/** Maps a SQL `listings` row into a `NormalizedListing`. */
export function mapNormalizedListingRow(row: Record<string, unknown>): NormalizedListing {
  return {
    platform: String(row.platform) as PlatformId,
    externalId: String(row.external_id),
    url: String(row.url),
    title: String(row.title),
    price: String(row.price),
    location: String(row.location ?? ""),
    seller: String(row.seller ?? ""),
    rating: String(row.rating ?? ""),
    reviews: String(row.reviews ?? ""),
    description: String(row.description ?? ""),
    condition: row.condition ? String(row.condition) : undefined,
    completed: row.completed ? String(row.completed) : undefined,
    photoUrls: parsePhotoUrls(row.photo_urls),
  };
}

/** Maps a joined `delivery_jobs + subscriptions + listings` SQL row into a `DeliveryPayload`. */
export function mapDeliveryPayloadRow(row: Record<string, unknown>): DeliveryPayload {
  const platform = String(row.platform) as PlatformId;
  const listing = mapNormalizedListingRow(row);
  const rawEventType = row.event_type === "price_drop" ? "price_drop" : "new";
  let eventType: DeliveryEventType = "new";
  let priceDrop = undefined;

  if (rawEventType === "price_drop") {
    const currentAmount = parsePriceAmount(listing.price);
    const prevAmount =
      row.previous_price_amount !== undefined && row.previous_price_amount !== null
        ? Number(row.previous_price_amount)
        : 0;
    const dropCount = row.drop_count !== undefined && row.drop_count !== null ? Number(row.drop_count) : 1;
    const computed =
      currentAmount !== null
        ? computePriceDrop(String(row.previous_price ?? ""), prevAmount, currentAmount, dropCount)
        : null;
    if (computed) {
      eventType = "price_drop";
      priceDrop = computed;
    }
  }

  return {
    jobId: Number(row.job_id),
    subscriptionId: Number(row.subscription_id),
    chatId: Number(row.chat_id),
    searchLabel: String(row.label),
    platform,
    attempts: Number(row.attempts),
    createdAtMs:
      row.created_at_ms !== undefined && row.created_at_ms !== null ? Number(row.created_at_ms) : undefined,
    eventType,
    ...(priceDrop ? { priceDrop } : {}),
    ...(row.stop_words !== undefined || row.only_new !== undefined
      ? { filters: parseSubscriptionFilters(row.stop_words, row.only_new) }
      : {}),
    listing,
  };
}
