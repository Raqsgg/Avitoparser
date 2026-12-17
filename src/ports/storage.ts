import type {
  ActiveSubscriber,
  BlockedSeller,
  DeliveryPayload,
  NormalizedListing,
  PlatformId,
  SharedSearch,
  Stage2PendingUpgrade,
  SubscriptionFilters,
  UserSubscriptionSummary,
} from "../domain/types.js";

export interface UpsertSubscriptionInput {
  telegramUserId: number;
  username?: string | undefined;
  chatId: number;
  platform: PlatformId;
  canonicalUrl: string;
  rawUrl: string;
  label: string;
  intervalSec?: number | undefined;
  priority?: number | undefined;
}

export interface SearchPollRecordInput {
  searchId: number;
  nowMs: number;
  listings: NormalizedListing[] | null;
  nextRunAtMs: number;
  failures: number;
  lastError: string | null;
  holdDeliveriesUntilMs?: number | undefined;
  forceBaseline?: boolean | undefined;
}

export interface RecordedPollDiff {
  baseline: boolean;
  newListings: NormalizedListing[];
  priceDropListings: NormalizedListing[];
  enqueuedJobs: DeliveryPayload[];
}

export interface StoragePort {
  ensureSubscription(input: UpsertSubscriptionInput): Promise<{ searchId: number; subscriptionId: number }>;
  syncSearchIntervals(platform: PlatformId, intervalSec: number, nowMs: number): Promise<void>;
  getSearchById(searchId: number): Promise<SharedSearch | null>;
  listDueSearches(nowMs: number, limit: number): Promise<SharedSearch[]>;
  getActiveSubscribers(searchId: number): Promise<ActiveSubscriber[]>;
  listChatSubscriptions(chatId: number): Promise<UserSubscriptionSummary[]>;
  getChatSubscription(chatId: number, subscriptionId: number): Promise<UserSubscriptionSummary | null>;
  updateSubscriptionFilters(
    chatId: number,
    subscriptionId: number,
    filters: SubscriptionFilters,
  ): Promise<UserSubscriptionSummary | null>;
  deleteChatSubscription(chatId: number, subscriptionId: number): Promise<boolean>;
  listBlockedSellers(chatId: number): Promise<BlockedSeller[]>;
  listBlockedSellerKeys(chatId: number): Promise<Set<string>>;
  addBlockedSeller(chatId: number, sellerName: string): Promise<BlockedSeller | null>;
  removeBlockedSeller(chatId: number, blockedSellerId: number): Promise<boolean>;
  blockSellerFromJob(chatId: number, jobId: number): Promise<{ sellerName: string; added: boolean } | null>;
  getUserMaxSearches(telegramUserId: number): Promise<number>;
  recordPollResult(input: SearchPollRecordInput): Promise<RecordedPollDiff>;
  updateListingDetails(platform: PlatformId, externalId: string, details: Partial<NormalizedListing>): Promise<void>;
  releaseHeldDeliveries(jobIds: readonly number[], readyAtMs: number): Promise<void>;
  listPendingDeliveries(nowMs: number, limit: number): Promise<DeliveryPayload[]>;
  claimDeliveryJob(jobId: number, nowMs: number, leaseMs?: number): Promise<DeliveryPayload | null>;
  hasRecentSimilarDelivery(
    chatId: number,
    excludeJobId: number,
    listing: NormalizedListing,
    sinceMs: number,
  ): Promise<boolean>;
  markDeliverySent(
    jobId: number,
    messageId: number | null,
    hasPhoto: boolean,
    sentAtMs: number,
    needsUpgrade?: boolean,
  ): Promise<void>;
  getSentDeliveryInfo(jobId: number): Promise<{ chatId: number; messageId: number; hasPhoto: boolean } | null>;
  listDueUpgrades(nowMs: number, limit: number): Promise<Stage2PendingUpgrade[]>;
  markUpgradeDone(jobId: number): Promise<void>;
  markUpgradeRetry(jobId: number, nextUpgradeAtMs: number, errorMessage: string): Promise<void>;
  markUpgradeFailed(jobId: number, reason: string): Promise<void>;
  expireStaleUpgrades(olderThanMs: number, reason: string): Promise<number>;
  markDeliveryRetry(jobId: number, nextAttemptAtMs: number, errorMessage: string): Promise<void>;
  markDeliverySkipped(jobId: number, reason: string): Promise<void>;
  expireStaleDeliveries(olderThanMs: number, reason: string): Promise<number>;
  getPlatformCooldown(platform: PlatformId): Promise<number>;
  setPlatformCooldown(platform: PlatformId, retryUntilMs: number, reason: string): Promise<void>;
  getBotState(key: string): Promise<string | null>;
  setBotState(key: string, value: string): Promise<void>;
  close(): Promise<void>;
}
