import type { NormalizedListing, SubscriptionFilters } from "./types.js";

export const DEFAULT_SUBSCRIPTION_FILTERS: SubscriptionFilters = {
  stopWords: [],
  onlyNew: false,
};

const WHITESPACE_RE = /[\u00a0\u202f\s]+/gu;
const GENERIC_SELLER_RE = /^(?:пользователь|продавец|частное\s+лицо)$/iu;
const NEW_CONDITION_PREFIX_RE = /^нов(?:ое|ый|ая|ые)(?=$|\s|·|[^\p{L}\p{N}_])/iu;
const USED_TEXT_HINT_RE =
  /(?:^|[^\p{L}\p{N}_])(?:б\/у|б\.у\.|бу|подержан\p{L}*|на\s+запчасти)(?=$|[^\p{L}\p{N}_])/iu;
const NEW_TEXT_HINT_RE =
  /(?:^|[^\p{L}\p{N}_])(?:новы[ей]|новая|новое|запечатан\p{L}*|в\s+пл[её]нке|не\s+вскрывал\p{L}*)(?=$|[^\p{L}\p{N}_])/iu;

/** Normalizes text for case-insensitive and ё/е-agnostic filter matching. */
export function normalizeFilterToken(raw: string): string {
  return raw.replace(WHITESPACE_RE, " ").trim().toLowerCase().replace(/ё/gu, "е");
}

/** Normalizes a seller display name to a canonical blacklist key, ignoring generic guest placeholders. */
export function normalizeSellerKey(sellerName: string): string {
  const trimmed = sellerName.replace(WHITESPACE_RE, " ").trim();
  if (!trimmed || GENERIC_SELLER_RE.test(trimmed)) {
    return "";
  }
  return normalizeFilterToken(trimmed);
}

/** Parses comma/semicolon/newline-separated stop-words into a deduplicated bounded list. */
export function parseStopWordsInput(raw: string): string[] {
  const result: string[] = [];
  const seen = new Set<string>();
  for (const part of raw.split(/[,;\n\r]+/u)) {
    const cleaned = part.replace(WHITESPACE_RE, " ").trim().toLowerCase().slice(0, 60).trim();
    if (cleaned.length < 2) continue;
    const norm = normalizeFilterToken(cleaned);
    if (!norm || seen.has(norm)) continue;
    seen.add(norm);
    result.push(cleaned);
    if (result.length >= 50) break;
  }
  return result;
}

/** Determines whether a listing represents a brand-new item (`Новое`). */
export function isNewCondition(listing: Pick<NormalizedListing, "condition" | "title" | "description">): boolean {
  const cond = listing.condition?.replace(WHITESPACE_RE, " ").trim() ?? "";
  if (cond) {
    return NEW_CONDITION_PREFIX_RE.test(cond);
  }
  const combined = `${listing.title} ${listing.description}`.replace(WHITESPACE_RE, " ").trim();
  if (!combined || USED_TEXT_HINT_RE.test(combined)) {
    return false;
  }
  return NEW_TEXT_HINT_RE.test(combined);
}

export type FilterEvaluationResult =
  | { matched: false }
  | {
      matched: true;
      reason: "filtered_blocked_seller" | "filtered_only_new" | "filtered_stop_word";
      detail: string;
    };

/** Evaluates per-chat seller blacklist and per-subscription filters (`onlyNew`, `stopWords`). */
export function evaluateListingFilters(
  listing: NormalizedListing,
  filters: SubscriptionFilters,
  blockedSellerKeys: ReadonlySet<string>,
): FilterEvaluationResult {
  const sellerKey = normalizeSellerKey(listing.seller);
  if (sellerKey && blockedSellerKeys.has(sellerKey)) {
    return { matched: true, reason: "filtered_blocked_seller", detail: listing.seller.trim() };
  }

  if (filters.onlyNew && !isNewCondition(listing)) {
    return {
      matched: true,
      reason: "filtered_only_new",
      detail: listing.condition?.trim() || "unknown",
    };
  }

  if (filters.stopWords.length > 0) {
    const haystack = normalizeFilterToken(
      [listing.title, listing.description, listing.condition ?? "", listing.seller].join("\n"),
    );
    for (const word of filters.stopWords) {
      const needle = normalizeFilterToken(word);
      if (needle && haystack.includes(needle)) {
        return { matched: true, reason: "filtered_stop_word", detail: word };
      }
    }
  }

  return { matched: false };
}
