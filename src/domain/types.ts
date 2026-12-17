export type PlatformId = "avito" | "cian" | "autoru" | "youla" | (string & {});

export interface NormalizedListing {
  platform: PlatformId;
  externalId: string;
  url: string;
  title: string;
  price: string;
  location: string;
  seller: string;
  rating: string;
  reviews: string;
  description: string;
  photoUrls: string[];
  condition?: string | undefined;
  completed?: string | undefined;
  structured?: boolean | undefined;
}

export interface SharedSearch {
  id: number;
  platform: PlatformId;
  canonicalUrl: string;
  rawUrl: string;
  intervalSec: number;
  nextRunAt: number; // epoch ms
  failures: number;
  initializedAt: number | null;
  lastCount: number | null;
  lastError: string | null;
}

export interface ActiveSubscriber {
  subscriptionId: number;
  userId: number;
  chatId: number;
  label: string;
  priority: number;
}

export interface SubscriptionFilters {
  stopWords: string[];
  onlyNew: boolean;
}

export interface BlockedSeller {
  id: number;
  chatId: number;
  sellerKey: string;
  sellerName: string;
  createdAtMs: number;
}

export interface UserSubscriptionSummary {
  subscriptionId: number;
  searchId: number;
  platform: PlatformId;
  canonicalUrl: string;
  rawUrl: string;
  label: string;
  intervalSec: number;
  lastCount: number | null;
  filters?: SubscriptionFilters | undefined;
}

export type DeliveryEventType = "new" | "price_drop";

export interface PriceDropMeta {
  previousPrice: string;
  previousPriceAmount: number;
  currentPriceAmount: number;
  dropAmount: number;
  dropPercent: number;
  dropCount: number;
}

export interface DeliveryPayload {
  jobId: number;
  subscriptionId: number;
  chatId: number;
  searchLabel: string;
  platform: PlatformId;
  listing: NormalizedListing;
  attempts: number;
  createdAtMs?: number | undefined;
  eventType?: DeliveryEventType | undefined;
  priceDrop?: PriceDropMeta | undefined;
  filters?: SubscriptionFilters | undefined;
  stage1Pending?: boolean | undefined;
}

export interface Stage2PendingUpgrade {
  job: DeliveryPayload;
  messageId: number;
  hasPhoto: boolean;
  upgradeAttempts: number;
  sentAtMs: number;
}

export interface SearchMetadata {
  location?: string | undefined;
  categoryPath?: string | undefined;
  totalCount?: number | undefined;
  filtersSummary?: string | undefined;
  priceSummary?: string | undefined;
  isBroad?: boolean | undefined;
  suggestedLabel?: string | undefined;
}

export interface CheckExecutionReport {
  searchId: number;
  platform: PlatformId;
  canonicalUrl: string;
  baseline: boolean;
  totalFound: number;
  newCount: number;
  priceDropCount?: number | undefined;
  queuedJobs: number;
  durationMs: number;
  error?: string | undefined;
  rateLimited?: boolean | undefined;
}

export class AdapterError extends Error {
  readonly retryAfterSec: number;

  constructor(message: string, retryAfterSec = 0) {
    super(message);
    this.name = "AdapterError";
    this.retryAfterSec = retryAfterSec;
  }
}

export class AdapterRateLimitError extends AdapterError {
  readonly statusCode: number;

  constructor(message: string, statusCode: number, retryAfterSec: number) {
    super(message, retryAfterSec);
    this.name = "AdapterRateLimitError";
    this.statusCode = statusCode;
  }
}

export class BrowserTransportError extends AdapterError {
  constructor(message: string) {
    super(message, 0);
    this.name = "BrowserTransportError";
  }
}
