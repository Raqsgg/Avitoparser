import { canonicalizeSearchUrl, detectPlatformFromUrl } from "../../domain/canonicalize.js";
import { AdapterRateLimitError, type NormalizedListing, type SearchMetadata } from "../../domain/types.js";
import type { AdapterFetchOptions, PlatformAdapter } from "../../ports/adapter.js";
import { withZenTab, type ZenLaunchOptions } from "../../transport/zen-bidi.js";
import { AVITO_CARDS_SCRIPT, AVITO_DETAILS_SCRIPT, AVITO_SEARCH_META_SCRIPT } from "./scripts.js";

const AVITO_HOSTS = new Set(["www.avito.ru", "avito.ru", "m.avito.ru"]);

interface RawAvitoCard {
  id: string;
  title: string;
  price: string;
  url: string;
  photo_url?: string | null;
  photo_urls?: string[];
  location?: string;
  rating?: string;
  reviews?: string;
  description?: string;
}

interface RawCardsPage {
  blocked?: boolean;
  entries?: RawAvitoCard[];
  empty?: boolean;
  loaded?: boolean;
  cardCount?: number;
}

interface RawDetailsPage {
  id?: string;
  blocked?: boolean;
  ready?: boolean;
  structured?: boolean;
  condition?: string;
  seller?: string;
  rating?: string;
  reviews?: string;
  location?: string;
  description?: string;
  completed?: string;
  gallery_photos?: string[];
}

interface RawSearchMetaPage {
  location?: string;
  breadcrumbs?: string;
  lastCrumb?: string;
  totalCount?: number | null;
  h1?: string;
  sortTitle?: string;
}

function formatPriceNumber(raw: string): string {
  const num = Number(raw);
  return Number.isFinite(num) && num > 0 ? `${num.toLocaleString("ru-RU")} ₽` : raw;
}

export function buildAvitoSearchMetadata(searchUrl: string, dom?: RawSearchMetaPage): SearchMetadata {
  const parsed = new URL(searchUrl);
  const pmin = parsed.searchParams.get("pmin")?.trim() ?? "";
  const pmax = parsed.searchParams.get("pmax")?.trim() ?? "";
  const query = parsed.searchParams.get("q")?.trim() ?? "";
  const fParam = parsed.searchParams.get("f")?.trim() ?? "";
  const ignoredKeys = new Set([
    "s",
    "cd",
    "context",
    "slocation",
    "localpriority",
    "utm_source",
    "utm_medium",
    "utm_campaign",
    "utm_content",
    "utm_term",
    "fbclid",
    "pmin",
    "pmax",
    "q",
    "f",
  ]);
  const extraParams = [...parsed.searchParams.keys()].filter((k) => !ignoredKeys.has(k.toLowerCase()));

  let priceSummary = "Цены в ссылке нет - пришлю объявления с любой ценой.";
  if (pmin && pmax) {
    priceSummary = `Цена: от ${formatPriceNumber(pmin)} до ${formatPriceNumber(pmax)}`;
  } else if (pmin) {
    priceSummary = `Цена: от ${formatPriceNumber(pmin)}`;
  } else if (pmax) {
    priceSummary = `Цена: до ${formatPriceNumber(pmax)}`;
  }

  const filterParts: string[] = [];
  if (query) filterParts.push(`запрос «${query}»`);
  if (pmin || pmax) filterParts.push("цена");
  if (fParam || extraParams.length > 0) filterParts.push("параметры категории");
  const hasFilters = filterParts.length > 0;
  const sortSuffix = dom?.sortTitle ? ` · сортировка: ${dom.sortTitle}` : "";
  const filtersSummary = hasFilters
    ? `Выбрано: ${filterParts.join(", ")}${sortSuffix}`
    : `Фильтров нет - вся рубрика${sortSuffix}`;

  const location = dom?.location?.trim() || (parsed.pathname.startsWith("/all/") ? "Во всех регионах" : "По выбранному городу");
  const categoryPath = dom?.breadcrumbs?.trim() || dom?.h1?.trim() || undefined;
  const totalCount = typeof dom?.totalCount === "number" && Number.isFinite(dom.totalCount) ? dom.totalCount : undefined;
  const isBroad = !hasFilters && (location === "Во всех регионах" || (totalCount !== undefined && totalCount >= 50_000));
  const suggestedLabel = query || dom?.lastCrumb?.trim() || dom?.h1?.trim() || undefined;

  return {
    location,
    categoryPath,
    totalCount,
    filtersSummary,
    priceSummary,
    isBroad,
    suggestedLabel,
  };
}

export function createAvitoCardsReadiness(
  waitForComplete: boolean,
): (data: Pick<RawCardsPage, "blocked" | "entries" | "empty" | "loaded">, status: number | null) => boolean {
  let stableCount = 0;
  let stableTicks = 0;
  return (data, status) => {
    if (status !== 200) return false;
    if (data.blocked) return true;
    const count = data.entries?.length ?? 0;
    if (!waitForComplete) {
      if (count >= 40 || (Boolean(data.loaded) && Boolean(data.empty))) {
        return true;
      }
      if (count > 0) {
        if (count === stableCount) {
          stableTicks += 1;
        } else {
          stableCount = count;
          stableTicks = 1;
        }
        return stableTicks >= 2;
      }
      stableCount = 0;
      stableTicks = 0;
      return false;
    }
    if (data.loaded && (count > 0 || Boolean(data.empty))) {
      return true;
    }
    if (count > 0) {
      if (count === stableCount) {
        stableTicks += 1;
      } else {
        stableCount = count;
        stableTicks = 1;
      }
      if ((count >= 40 && stableTicks >= 2) || stableTicks >= 4) {
        return true;
      }
    } else {
      stableCount = 0;
      stableTicks = 0;
    }
    return false;
  };
}

export class AvitoAdapter implements PlatformAdapter {
  readonly platform = "avito" as const;
  readonly defaultIntervalSec = 45;

  constructor(private readonly zenDefaults: ZenLaunchOptions = {}) {}

  canHandleUrl(url: string): boolean {
    return detectPlatformFromUrl(url) === "avito";
  }

  canonicalizeUrl(url: string): string {
    return canonicalizeSearchUrl(url).canonicalUrl;
  }

  async fetchListings(searchUrl: string, options: AdapterFetchOptions = {}): Promise<NormalizedListing[]> {
    const launchOpts: ZenLaunchOptions = {
      ...this.zenDefaults,
      proxyUrl: options.proxyUrl ?? this.zenDefaults.proxyUrl,
      priority: options.priority ?? "high",
    };

    const raw = await withZenTab(AVITO_HOSTS, launchOpts, async (tab) => {
      const isReady = createAvitoCardsReadiness(Boolean(options.waitForComplete));
      const page = await tab.readUntil<RawCardsPage>(
        searchUrl,
        AVITO_CARDS_SCRIPT,
        isReady,
        {
          timeoutMs: options.timeoutMs ?? 20_000,
          pollIntervalMs: 250,
          fallbackOnTimeout: options.waitForComplete
            ? (data, status) => status === 200 && Boolean(data.entries?.length || data.empty)
            : undefined,
        },
      );
      if (page.blocked) {
        throw new AdapterRateLimitError("Site soft-blocked page load (IP restriction).", 403, 120);
      }
      return page;
    });

    return (raw.entries ?? []).map((entry) => ({
      platform: "avito",
      externalId: entry.id,
      url: entry.url,
      title: entry.title,
      price: entry.price,
      location: entry.location ?? "",
      seller: "",
      rating: entry.rating ?? "",
      reviews: entry.reviews ?? "",
      description: entry.description ?? "",
      photoUrls: entry.photo_urls?.length ? entry.photo_urls : entry.photo_url ? [entry.photo_url] : [],
    }));
  }

  async fetchDetails(
    listingUrl: string,
    externalId: string,
    options: AdapterFetchOptions = {},
  ): Promise<Partial<NormalizedListing>> {
    const launchOpts: ZenLaunchOptions = {
      ...this.zenDefaults,
      proxyUrl: options.proxyUrl ?? this.zenDefaults.proxyUrl,
      priority: options.priority ?? "low",
      navigationGapMs: 4_000,
    };

    const raw = await withZenTab(AVITO_HOSTS, launchOpts, async (tab) => {
      const page = await tab.readUntil<RawDetailsPage>(
        listingUrl,
        AVITO_DETAILS_SCRIPT,
        (data, status) => status === 200 && (Boolean(data.blocked) || (Boolean(data.ready) && data.id === externalId)),
        { timeoutMs: options.timeoutMs ?? 15_000, pollIntervalMs: 250 },
      );
      if (page.blocked) {
        throw new AdapterRateLimitError("Site soft-blocked page load (IP restriction).", 403, 120);
      }
      return page;
    });

    return {
      structured: raw.structured,
      condition: raw.condition,
      seller: raw.seller ?? "",
      rating: raw.rating ?? "",
      reviews: raw.reviews ?? "",
      location: raw.location ?? "",
      description: raw.description ?? "",
      completed: raw.completed,
      photoUrls: raw.gallery_photos ?? [],
    };
  }

  async inspectSearch(searchUrl: string, options: AdapterFetchOptions = {}): Promise<SearchMetadata> {
    const launchOpts: ZenLaunchOptions = {
      ...this.zenDefaults,
      proxyUrl: options.proxyUrl ?? this.zenDefaults.proxyUrl,
      priority: options.priority ?? "high",
    };

    const raw = await withZenTab(AVITO_HOSTS, launchOpts, async (tab) => {
      return tab.readUntil<RawSearchMetaPage>(
        searchUrl,
        AVITO_SEARCH_META_SCRIPT,
        (data, status) => status === 200 && Boolean(data.h1 || data.breadcrumbs || data.totalCount !== null),
        { timeoutMs: options.timeoutMs ?? 15_000, pollIntervalMs: 250 },
      );
    });

    return buildAvitoSearchMetadata(searchUrl, raw);
  }
}
