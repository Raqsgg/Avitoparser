import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import { isDuplicateCloneListing } from "../../domain/listing-clone.js";
import { normalizeSellerKey, parseStopWordsInput } from "../../domain/listing-filter.js";
import { computePriceDrop, formatPriceRub, parsePriceAmount } from "../../domain/price.js";
import type {
  ActiveSubscriber,
  BlockedSeller,
  DeliveryEventType,
  DeliveryPayload,
  NormalizedListing,
  PlatformId,
  PriceDropMeta,
  SharedSearch,
  Stage2PendingUpgrade,
  SubscriptionFilters,
  UserSubscriptionSummary,
} from "../../domain/types.js";
import type {
  RecordedPollDiff,
  SearchPollRecordInput,
  StoragePort,
  UpsertSubscriptionInput,
} from "../../ports/storage.js";
import {
  deduplicateListingsByExternalId,
  mapBlockedSellerRow,
  mapDeliveryPayloadRow,
  mapNormalizedListingRow,
  mapSubscriptionSummaryRow,
  parseSubscriptionFilters,
} from "../delivery-row.js";

const SQLITE_DELIVERY_SELECT = `
  SELECT dj.id AS job_id, dj.subscription_id, dj.chat_id, dj.attempts, dj.created_at AS created_at_ms,
         dj.event_type, dj.previous_price, dj.previous_price_amount, dj.drop_count,
         sub.label, sub.stop_words, sub.only_new,
         l.platform, l.external_id, l.url, l.title, l.price, l.location, l.seller,
         l.rating, l.reviews, l.description, l.condition, l.completed, l.photo_urls
  FROM delivery_jobs dj
  JOIN subscriptions sub ON sub.id = dj.subscription_id
  JOIN listings l ON l.id = dj.listing_id`;

const LOCAL_SCHEMA = `
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  telegram_user_id INTEGER UNIQUE NOT NULL,
  username TEXT,
  plan TEXT NOT NULL DEFAULT 'free',
  max_searches INTEGER NOT NULL DEFAULT 10,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS telegram_chats (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  chat_id INTEGER UNIQUE NOT NULL,
  title TEXT,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS searches (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  platform TEXT NOT NULL,
  canonical_url TEXT NOT NULL,
  raw_url TEXT NOT NULL,
  interval_sec INTEGER NOT NULL DEFAULT 120,
  next_run_at INTEGER NOT NULL,
  failures INTEGER NOT NULL DEFAULT 0,
  last_count INTEGER,
  last_error TEXT,
  initialized_at INTEGER,
  created_at INTEGER NOT NULL,
  UNIQUE (platform, canonical_url)
);

CREATE TABLE IF NOT EXISTS subscriptions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  chat_id INTEGER NOT NULL REFERENCES telegram_chats(chat_id) ON DELETE CASCADE,
  search_id INTEGER NOT NULL REFERENCES searches(id) ON DELETE CASCADE,
  label TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  priority INTEGER NOT NULL DEFAULT 10,
  stop_words TEXT NOT NULL DEFAULT '[]',
  only_new INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  UNIQUE (chat_id, search_id)
);

CREATE TABLE IF NOT EXISTS seen_listings (
  search_id INTEGER NOT NULL REFERENCES searches(id) ON DELETE CASCADE,
  external_id TEXT NOT NULL,
  first_seen_at INTEGER NOT NULL,
  last_price_text TEXT NOT NULL DEFAULT '',
  last_price_amount INTEGER,
  lowest_price_amount INTEGER,
  price_drop_count INTEGER NOT NULL DEFAULT 0,
  last_price_changed_at INTEGER,
  PRIMARY KEY (search_id, external_id)
);

CREATE TABLE IF NOT EXISTS listings (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  platform TEXT NOT NULL,
  external_id TEXT NOT NULL,
  url TEXT NOT NULL,
  title TEXT NOT NULL,
  price TEXT NOT NULL,
  location TEXT NOT NULL DEFAULT '',
  seller TEXT NOT NULL DEFAULT '',
  rating TEXT NOT NULL DEFAULT '',
  reviews TEXT NOT NULL DEFAULT '',
  description TEXT NOT NULL DEFAULT '',
  condition TEXT NOT NULL DEFAULT '',
  completed TEXT NOT NULL DEFAULT '',
  photo_urls TEXT NOT NULL DEFAULT '[]',
  created_at INTEGER NOT NULL,
  UNIQUE (platform, external_id)
);

CREATE TABLE IF NOT EXISTS delivery_jobs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  subscription_id INTEGER NOT NULL REFERENCES subscriptions(id) ON DELETE CASCADE,
  chat_id INTEGER NOT NULL,
  listing_id INTEGER NOT NULL REFERENCES listings(id) ON DELETE CASCADE,
  event_type TEXT NOT NULL DEFAULT 'new',
  event_key TEXT NOT NULL DEFAULT 'new',
  previous_price TEXT NOT NULL DEFAULT '',
  previous_price_amount INTEGER,
  drop_count INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'pending',
  telegram_message_id INTEGER,
  has_photo INTEGER NOT NULL DEFAULT 0,
  upgrade_status TEXT NOT NULL DEFAULT 'none',
  upgrade_attempts INTEGER NOT NULL DEFAULT 0,
  next_upgrade_at INTEGER NOT NULL DEFAULT 0,
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at INTEGER NOT NULL,
  last_error TEXT,
  created_at INTEGER NOT NULL,
  sent_at INTEGER,
  UNIQUE (chat_id, listing_id, event_key)
);

CREATE TABLE IF NOT EXISTS platform_cooldowns (
  platform TEXT PRIMARY KEY,
  retry_until INTEGER NOT NULL,
  reason TEXT NOT NULL DEFAULT '',
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS bot_state (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS blocked_sellers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  chat_id INTEGER NOT NULL,
  seller_key TEXT NOT NULL,
  seller_name TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  UNIQUE (chat_id, seller_key)
);

CREATE INDEX IF NOT EXISTS idx_blocked_sellers_chat ON blocked_sellers (chat_id);
`;

export class SqliteStorage implements StoragePort {
  private readonly db: DatabaseSync;

  constructor(
    dbPath = ":memory:",
    private readonly now: () => number = () => Date.now(),
  ) {
    if (dbPath !== ":memory:") {
      fs.mkdirSync(path.dirname(path.resolve(dbPath)), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    this.db.exec(LOCAL_SCHEMA);
    this.ensureListingColumns();
    this.ensureSubscriptionColumns();
    this.ensureSeenListingColumns();
    this.ensureDeliveryJobsSchema();
    this.ensureDeliveryUpgradeColumns();
  }

  private ensureDeliveryUpgradeColumns(): void {
    const cols = this.db.prepare("PRAGMA table_info(delivery_jobs)").all() as Array<{ name: string }>;
    const existing = new Set(cols.map((c) => c.name));
    if (!existing.has("upgrade_status")) {
      this.db.exec("ALTER TABLE delivery_jobs ADD COLUMN upgrade_status TEXT NOT NULL DEFAULT 'none'");
    }
    if (!existing.has("upgrade_attempts")) {
      this.db.exec("ALTER TABLE delivery_jobs ADD COLUMN upgrade_attempts INTEGER NOT NULL DEFAULT 0");
    }
    if (!existing.has("next_upgrade_at")) {
      this.db.exec("ALTER TABLE delivery_jobs ADD COLUMN next_upgrade_at INTEGER NOT NULL DEFAULT 0");
    }
  }

  private ensureSubscriptionColumns(): void {
    const cols = this.db.prepare("PRAGMA table_info(subscriptions)").all() as Array<{ name: string }>;
    const existing = new Set(cols.map((c) => c.name));
    if (!existing.has("stop_words")) {
      this.db.exec("ALTER TABLE subscriptions ADD COLUMN stop_words TEXT NOT NULL DEFAULT '[]'");
    }
    if (!existing.has("only_new")) {
      this.db.exec("ALTER TABLE subscriptions ADD COLUMN only_new INTEGER NOT NULL DEFAULT 0");
    }
  }

  private ensureListingColumns(): void {
    const cols = this.db.prepare("PRAGMA table_info(listings)").all() as Array<{ name: string }>;
    const existing = new Set(cols.map((c) => c.name));
    if (!existing.has("condition")) {
      this.db.exec("ALTER TABLE listings ADD COLUMN condition TEXT NOT NULL DEFAULT ''");
    }
    if (!existing.has("completed")) {
      this.db.exec("ALTER TABLE listings ADD COLUMN completed TEXT NOT NULL DEFAULT ''");
    }
  }

  private ensureSeenListingColumns(): void {
    const cols = this.db.prepare("PRAGMA table_info(seen_listings)").all() as Array<{ name: string }>;
    const existing = new Set(cols.map((c) => c.name));
    if (!existing.has("last_price_text")) {
      this.db.exec("ALTER TABLE seen_listings ADD COLUMN last_price_text TEXT NOT NULL DEFAULT ''");
    }
    if (!existing.has("last_price_amount")) {
      this.db.exec("ALTER TABLE seen_listings ADD COLUMN last_price_amount INTEGER");
    }
    if (!existing.has("lowest_price_amount")) {
      this.db.exec("ALTER TABLE seen_listings ADD COLUMN lowest_price_amount INTEGER");
    }
    if (!existing.has("price_drop_count")) {
      this.db.exec("ALTER TABLE seen_listings ADD COLUMN price_drop_count INTEGER NOT NULL DEFAULT 0");
    }
    if (!existing.has("last_price_changed_at")) {
      this.db.exec("ALTER TABLE seen_listings ADD COLUMN last_price_changed_at INTEGER");
    }
  }

  private ensureDeliveryJobsSchema(): void {
    const cols = this.db.prepare("PRAGMA table_info(delivery_jobs)").all() as Array<{ name: string }>;
    const existingCols = new Set(cols.map((c) => c.name));
    const tableSqlRow = this.db
      .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'delivery_jobs'")
      .get() as { sql: string } | undefined;
    const hasEventKeyUnique = Boolean(tableSqlRow?.sql && /UNIQUE\s*\([^)]*event_key/i.test(tableSqlRow.sql));
    if (existingCols.has("event_key") && existingCols.has("drop_count") && hasEventKeyUnique) {
      return;
    }

    const selectEventType = existingCols.has("event_type") ? "COALESCE(event_type, 'new')" : "'new'";
    const selectEventKey = existingCols.has("event_key") ? "COALESCE(event_key, 'new')" : "'new'";
    const selectPrevPrice = existingCols.has("previous_price") ? "COALESCE(previous_price, '')" : "''";
    const selectPrevAmt = existingCols.has("previous_price_amount") ? "previous_price_amount" : "NULL";
    const selectDropCount = existingCols.has("drop_count") ? "COALESCE(drop_count, 0)" : "0";

    this.db.exec("PRAGMA foreign_keys = OFF");
    try {
      this.db.exec("BEGIN");
      this.db.exec(`
        CREATE TABLE delivery_jobs_new (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          subscription_id INTEGER NOT NULL REFERENCES subscriptions(id) ON DELETE CASCADE,
          chat_id INTEGER NOT NULL,
          listing_id INTEGER NOT NULL REFERENCES listings(id) ON DELETE CASCADE,
          event_type TEXT NOT NULL DEFAULT 'new',
          event_key TEXT NOT NULL DEFAULT 'new',
          previous_price TEXT NOT NULL DEFAULT '',
          previous_price_amount INTEGER,
          drop_count INTEGER NOT NULL DEFAULT 0,
          status TEXT NOT NULL DEFAULT 'pending',
          telegram_message_id INTEGER,
          has_photo INTEGER NOT NULL DEFAULT 0,
          attempts INTEGER NOT NULL DEFAULT 0,
          next_attempt_at INTEGER NOT NULL,
          last_error TEXT,
          created_at INTEGER NOT NULL,
          sent_at INTEGER,
          UNIQUE (chat_id, listing_id, event_key)
        );
        INSERT INTO delivery_jobs_new (
          id, subscription_id, chat_id, listing_id,
          event_type, event_key, previous_price, previous_price_amount, drop_count,
          status, telegram_message_id, has_photo, attempts, next_attempt_at, last_error, created_at, sent_at
        )
        SELECT
          id, subscription_id, chat_id, listing_id,
          ${selectEventType}, ${selectEventKey}, ${selectPrevPrice}, ${selectPrevAmt}, ${selectDropCount},
          status, telegram_message_id, has_photo, attempts, next_attempt_at, last_error, created_at, sent_at
        FROM delivery_jobs;
        DROP TABLE delivery_jobs;
        ALTER TABLE delivery_jobs_new RENAME TO delivery_jobs;
      `);
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    } finally {
      this.db.exec("PRAGMA foreign_keys = ON");
    }
  }

  async ensureSubscription(input: UpsertSubscriptionInput): Promise<{ searchId: number; subscriptionId: number }> {
    const now = this.now();
    this.db.exec("BEGIN");
    try {
      this.db
        .prepare("INSERT OR IGNORE INTO users (telegram_user_id, username, created_at) VALUES (?, ?, ?)")
        .run(input.telegramUserId, input.username ?? null, now);
      const userRow = this.db
        .prepare("SELECT id FROM users WHERE telegram_user_id = ?")
        .get(input.telegramUserId) as { id: number };

      this.db
        .prepare("INSERT OR IGNORE INTO telegram_chats (user_id, chat_id, created_at) VALUES (?, ?, ?)")
        .run(userRow.id, input.chatId, now);

      this.db
        .prepare(
          `INSERT OR IGNORE INTO searches
            (platform, canonical_url, raw_url, interval_sec, next_run_at, created_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run(input.platform, input.canonicalUrl, input.rawUrl, input.intervalSec ?? 120, now, now);

      const searchRow = this.db
        .prepare("SELECT id FROM searches WHERE platform = ? AND canonical_url = ?")
        .get(input.platform, input.canonicalUrl) as { id: number };

      this.db
        .prepare(
          `INSERT INTO subscriptions (user_id, chat_id, search_id, label, enabled, priority, created_at)
           VALUES (?, ?, ?, ?, 1, ?, ?)
           ON CONFLICT(chat_id, search_id) DO UPDATE SET label = excluded.label, enabled = 1`,
        )
        .run(userRow.id, input.chatId, searchRow.id, input.label, input.priority ?? 10, now);

      const subRow = this.db
        .prepare("SELECT id FROM subscriptions WHERE chat_id = ? AND search_id = ?")
        .get(input.chatId, searchRow.id) as { id: number };

      this.db.exec("COMMIT");
      return { searchId: searchRow.id, subscriptionId: subRow.id };
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  async syncSearchIntervals(platform: PlatformId, intervalSec: number, nowMs: number): Promise<void> {
    const capNextRunAt = nowMs + intervalSec * 1000;
    this.db
      .prepare(
        `UPDATE searches
         SET interval_sec = ?,
             next_run_at = MIN(next_run_at, ?)
         WHERE platform = ?`,
      )
      .run(intervalSec, capNextRunAt, platform);
  }

  async getSearchById(searchId: number): Promise<SharedSearch | null> {
    const row = this.db
      .prepare(
        `SELECT id, platform, canonical_url, raw_url, interval_sec, next_run_at, failures,
                initialized_at, last_count, last_error
         FROM searches WHERE id = ?`,
      )
      .get(searchId) as Record<string, unknown> | undefined;
    return row ? mapSearchRow(row) : null;
  }

  async listDueSearches(nowMs: number, limit: number): Promise<SharedSearch[]> {
    const rows = this.db
      .prepare(
        `SELECT DISTINCT s.id, s.platform, s.canonical_url, s.raw_url, s.interval_sec, s.next_run_at,
                s.failures, s.initialized_at, s.last_count, s.last_error
         FROM searches s
         JOIN subscriptions sub ON sub.search_id = s.id AND sub.enabled = 1
         WHERE s.next_run_at <= ?
         ORDER BY s.next_run_at ASC, s.id ASC
         LIMIT ?`,
      )
      .all(nowMs, limit) as Array<Record<string, unknown>>;
    return rows.map(mapSearchRow);
  }

  async getActiveSubscribers(searchId: number): Promise<ActiveSubscriber[]> {
    const rows = this.db
      .prepare(
        `SELECT id, user_id, chat_id, label, priority
         FROM subscriptions
         WHERE search_id = ? AND enabled = 1
         ORDER BY priority ASC, id ASC`,
      )
      .all(searchId) as Array<{ id: number; user_id: number; chat_id: number; label: string; priority: number }>;
    return rows.map((r) => ({
      subscriptionId: r.id,
      userId: r.user_id,
      chatId: r.chat_id,
      label: r.label,
      priority: r.priority,
    }));
  }

  async listChatSubscriptions(chatId: number): Promise<UserSubscriptionSummary[]> {
    const rows = this.db
      .prepare(
        `SELECT sub.id AS subscription_id, s.id AS search_id, s.platform, s.canonical_url, s.raw_url,
                sub.label, sub.stop_words, sub.only_new, s.interval_sec, s.last_count
         FROM subscriptions sub
         JOIN searches s ON s.id = sub.search_id
         WHERE sub.chat_id = ? AND sub.enabled = 1
         ORDER BY sub.id ASC`,
      )
      .all(chatId) as Array<Record<string, unknown>>;
    return rows.map(mapSubscriptionSummaryRow);
  }

  async getChatSubscription(chatId: number, subscriptionId: number): Promise<UserSubscriptionSummary | null> {
    const row = this.db
      .prepare(
        `SELECT sub.id AS subscription_id, s.id AS search_id, s.platform, s.canonical_url, s.raw_url,
                sub.label, sub.stop_words, sub.only_new, s.interval_sec, s.last_count
         FROM subscriptions sub
         JOIN searches s ON s.id = sub.search_id
         WHERE sub.chat_id = ? AND sub.id = ? AND sub.enabled = 1`,
      )
      .get(chatId, subscriptionId) as Record<string, unknown> | undefined;
    return row ? mapSubscriptionSummaryRow(row) : null;
  }

  async updateSubscriptionFilters(
    chatId: number,
    subscriptionId: number,
    filters: SubscriptionFilters,
  ): Promise<UserSubscriptionSummary | null> {
    const cleanedWords = parseStopWordsInput(filters.stopWords.join(","));
    this.db
      .prepare(
        `UPDATE subscriptions
         SET stop_words = ?, only_new = ?
         WHERE chat_id = ? AND id = ? AND enabled = 1`,
      )
      .run(JSON.stringify(cleanedWords), filters.onlyNew ? 1 : 0, chatId, subscriptionId);
    return await this.getChatSubscription(chatId, subscriptionId);
  }

  async listBlockedSellers(chatId: number): Promise<BlockedSeller[]> {
    const rows = this.db
      .prepare(
        `SELECT id, chat_id, seller_key, seller_name, created_at AS created_at_ms
         FROM blocked_sellers
         WHERE chat_id = ?
         ORDER BY id DESC`,
      )
      .all(chatId) as Array<Record<string, unknown>>;
    return rows.map(mapBlockedSellerRow);
  }

  async listBlockedSellerKeys(chatId: number): Promise<Set<string>> {
    const rows = this.db
      .prepare("SELECT seller_key FROM blocked_sellers WHERE chat_id = ?")
      .all(chatId) as Array<{ seller_key: string }>;
    return new Set(rows.map((r) => r.seller_key));
  }

  async addBlockedSeller(chatId: number, sellerName: string): Promise<BlockedSeller | null> {
    const sellerKey = normalizeSellerKey(sellerName);
    if (!sellerKey) return null;
    const displayName = sellerName.replace(/[\u00a0\u202f\s]+/gu, " ").trim().slice(0, 120);
    const now = this.now();
    this.db
      .prepare(
        `INSERT OR IGNORE INTO blocked_sellers (chat_id, seller_key, seller_name, created_at)
         VALUES (?, ?, ?, ?)`,
      )
      .run(chatId, sellerKey, displayName, now);
    const row = this.db
      .prepare(
        `SELECT id, chat_id, seller_key, seller_name, created_at AS created_at_ms
         FROM blocked_sellers
         WHERE chat_id = ? AND seller_key = ?`,
      )
      .get(chatId, sellerKey) as Record<string, unknown> | undefined;
    return row ? mapBlockedSellerRow(row) : null;
  }

  async removeBlockedSeller(chatId: number, blockedSellerId: number): Promise<boolean> {
    const res = this.db
      .prepare("DELETE FROM blocked_sellers WHERE id = ? AND chat_id = ?")
      .run(blockedSellerId, chatId);
    return Number(res.changes) > 0;
  }

  async blockSellerFromJob(chatId: number, jobId: number): Promise<{ sellerName: string; added: boolean } | null> {
    const row = this.db
      .prepare(
        `SELECT l.seller
         FROM delivery_jobs dj
         JOIN listings l ON l.id = dj.listing_id
         WHERE dj.id = ? AND dj.chat_id = ?`,
      )
      .get(jobId, chatId) as { seller: string } | undefined;
    if (!row) return null;
    const sellerKey = normalizeSellerKey(row.seller);
    if (!sellerKey) return null;
    const sellerName = row.seller.replace(/[\u00a0\u202f\s]+/gu, " ").trim().slice(0, 120);
    const res = this.db
      .prepare(
        `INSERT OR IGNORE INTO blocked_sellers (chat_id, seller_key, seller_name, created_at)
         VALUES (?, ?, ?, ?)`,
      )
      .run(chatId, sellerKey, sellerName, this.now());
    return { sellerName, added: Number(res.changes) > 0 };
  }

  async deleteChatSubscription(chatId: number, subscriptionId: number): Promise<boolean> {
    this.db.exec("BEGIN");
    try {
      const subRow = this.db
        .prepare("SELECT search_id FROM subscriptions WHERE id = ? AND chat_id = ?")
        .get(subscriptionId, chatId) as { search_id: number } | undefined;
      if (!subRow) {
        this.db.exec("COMMIT");
        return false;
      }
      this.db.prepare("DELETE FROM subscriptions WHERE id = ? AND chat_id = ?").run(subscriptionId, chatId);
      const remaining = this.db
        .prepare("SELECT COUNT(*) AS cnt FROM subscriptions WHERE search_id = ?")
        .get(subRow.search_id) as { cnt: number };
      if (remaining.cnt === 0) {
        this.db.prepare("DELETE FROM searches WHERE id = ?").run(subRow.search_id);
      }
      this.db.exec("COMMIT");
      return true;
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  async getUserMaxSearches(telegramUserId: number): Promise<number> {
    const row = this.db
      .prepare("SELECT max_searches FROM users WHERE telegram_user_id = ?")
      .get(telegramUserId) as { max_searches: number } | undefined;
    return row?.max_searches ?? 10;
  }

  async recordPollResult(input: SearchPollRecordInput): Promise<RecordedPollDiff> {
    this.db.exec("BEGIN");
    try {
      if (input.listings === null) {
        this.db
          .prepare("UPDATE searches SET next_run_at = ?, failures = ?, last_error = ? WHERE id = ?")
          .run(input.nextRunAtMs, input.failures, input.lastError, input.searchId);
        this.db.exec("COMMIT");
        return { baseline: false, newListings: [], priceDropListings: [], enqueuedJobs: [] };
      }

      const search = this.db
        .prepare("SELECT platform, initialized_at FROM searches WHERE id = ?")
        .get(input.searchId) as { platform: PlatformId; initialized_at: number | null } | undefined;
      if (!search) {
        throw new Error(`Search ${input.searchId} disappeared during update`);
      }

      const baseline = Boolean(input.forceBaseline) || search.initialized_at === null;
      const uniqueListings = deduplicateListingsByExternalId(input.listings);
      const newListings: NormalizedListing[] = [];
      const priceDropListings: NormalizedListing[] = [];
      const pendingEvents: Array<{
        listing: NormalizedListing;
        listingId: number;
        eventType: DeliveryEventType;
        eventKey: string;
        priceDrop?: PriceDropMeta;
      }> = [];

      const selectSeen = this.db.prepare(
        `SELECT last_price_text, last_price_amount, lowest_price_amount, price_drop_count
         FROM seen_listings
         WHERE search_id = ? AND external_id = ?`,
      );
      const insertSeen = this.db.prepare(
        `INSERT INTO seen_listings
          (search_id, external_id, first_seen_at, last_price_text, last_price_amount, lowest_price_amount, price_drop_count, last_price_changed_at)
         VALUES (?, ?, ?, ?, ?, ?, 0, NULL)`,
      );
      const updateSeenBaseline = this.db.prepare(
        `UPDATE seen_listings
         SET last_price_text = ?,
             last_price_amount = ?,
             lowest_price_amount = min(coalesce(lowest_price_amount, ?), ?)
         WHERE search_id = ? AND external_id = ?`,
      );
      const updateSeenPriceDrop = this.db.prepare(
        `UPDATE seen_listings
         SET last_price_text = ?,
             last_price_amount = ?,
             lowest_price_amount = ?,
             price_drop_count = ?,
             last_price_changed_at = ?
         WHERE search_id = ? AND external_id = ?`,
      );
      const updateSeenPriceOnly = this.db.prepare(
        `UPDATE seen_listings
         SET last_price_text = ?,
             last_price_amount = ?,
             lowest_price_amount = COALESCE(lowest_price_amount, ?)
         WHERE search_id = ? AND external_id = ?`,
      );
      const upsertListing = this.db.prepare(
        `INSERT INTO listings
          (platform, external_id, url, title, price, location, seller, rating, reviews, description, condition, completed, photo_urls, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(platform, external_id) DO UPDATE SET
           price = excluded.price,
           title = excluded.title,
           location = CASE WHEN excluded.location != '' THEN excluded.location ELSE listings.location END,
           seller = CASE WHEN excluded.seller != '' THEN excluded.seller ELSE listings.seller END,
           rating = CASE WHEN excluded.rating != '' THEN excluded.rating ELSE listings.rating END,
           reviews = CASE WHEN excluded.reviews != '' THEN excluded.reviews ELSE listings.reviews END,
           description = CASE WHEN excluded.description != '' THEN excluded.description ELSE listings.description END,
           condition = CASE WHEN excluded.condition != '' THEN excluded.condition ELSE listings.condition END,
           completed = CASE WHEN excluded.completed != '' THEN excluded.completed ELSE listings.completed END,
           photo_urls = CASE WHEN excluded.photo_urls != '[]' THEN excluded.photo_urls ELSE listings.photo_urls END`,
      );
      const selectListingByExternal = this.db.prepare(
        `SELECT id, platform, external_id, url, title, price, location, seller, rating, reviews,
                description, condition, completed, photo_urls
         FROM listings
         WHERE platform = ? AND external_id = ?`,
      );

      for (const item of uniqueListings) {
        const priceAmount = parsePriceAmount(item.price);
        const existingSeen = selectSeen.get(input.searchId, item.externalId) as
          | {
              last_price_text: string;
              last_price_amount: number | null;
              lowest_price_amount: number | null;
              price_drop_count: number;
            }
          | undefined;

        if (!existingSeen) {
          insertSeen.run(input.searchId, item.externalId, input.nowMs, item.price, priceAmount, priceAmount);
          if (!baseline) {
            newListings.push(item);
            upsertListing.run(
              item.platform,
              item.externalId,
              item.url,
              item.title,
              item.price,
              item.location,
              item.seller,
              item.rating,
              item.reviews,
              item.description,
              item.condition ?? "",
              item.completed ?? "",
              JSON.stringify(item.photoUrls),
              input.nowMs,
            );
            const row = selectListingByExternal.get(item.platform, item.externalId) as { id: number };
            pendingEvents.push({
              listing: item,
              listingId: row.id,
              eventType: "new",
              eventKey: "new",
            });
          }
          continue;
        }

        if (priceAmount === null) {
          continue;
        }

        if (baseline) {
          updateSeenBaseline.run(item.price, priceAmount, priceAmount, priceAmount, input.searchId, item.externalId);
          continue;
        }

        const prevLowest = existingSeen.lowest_price_amount ?? existingSeen.last_price_amount;
        if (prevLowest === null) {
          updateSeenPriceOnly.run(item.price, priceAmount, priceAmount, input.searchId, item.externalId);
          continue;
        }

        if (priceAmount < prevLowest) {
          const nextDropCount = existingSeen.price_drop_count + 1;
          const previousPriceText =
            existingSeen.last_price_amount === prevLowest && existingSeen.last_price_text.trim()
              ? existingSeen.last_price_text.trim()
              : formatPriceRub(prevLowest);
          const dropMeta = computePriceDrop(previousPriceText, prevLowest, priceAmount, nextDropCount);
          if (!dropMeta) continue;

          updateSeenPriceDrop.run(
            item.price,
            priceAmount,
            priceAmount,
            nextDropCount,
            input.nowMs,
            input.searchId,
            item.externalId,
          );
          upsertListing.run(
            item.platform,
            item.externalId,
            item.url,
            item.title,
            item.price,
            item.location,
            item.seller,
            item.rating,
            item.reviews,
            item.description,
            item.condition ?? "",
            item.completed ?? "",
            JSON.stringify(item.photoUrls),
            input.nowMs,
          );
          const row = selectListingByExternal.get(item.platform, item.externalId) as Record<string, unknown>;
          const mergedListing = mapNormalizedListingRow(row);
          priceDropListings.push(mergedListing);
          pendingEvents.push({
            listing: mergedListing,
            listingId: Number(row.id),
            eventType: "price_drop",
            eventKey: `price_drop:${priceAmount}`,
            priceDrop: dropMeta,
          });
        } else if (existingSeen.last_price_amount !== priceAmount || existingSeen.last_price_text !== item.price) {
          updateSeenPriceOnly.run(item.price, priceAmount, prevLowest, input.searchId, item.externalId);
        }
      }

      this.db
        .prepare(
          `UPDATE searches
           SET next_run_at = ?, failures = ?, last_count = ?, last_error = ?,
               initialized_at = COALESCE(initialized_at, ?)
           WHERE id = ?`,
        )
        .run(input.nextRunAtMs, input.failures, uniqueListings.length, input.lastError, input.nowMs, input.searchId);

      const enqueuedJobs: DeliveryPayload[] = [];
      if (pendingEvents.length > 0) {
        const subs = this.db
          .prepare(
            `SELECT id, chat_id, label, stop_words, only_new
             FROM subscriptions
             WHERE search_id = ? AND enabled = 1
             ORDER BY priority ASC, id ASC`,
          )
          .all(input.searchId) as Array<{
          id: number;
          chat_id: number;
          label: string;
          stop_words: string;
          only_new: number;
        }>;
        const deliveryNextAttemptAt = input.holdDeliveriesUntilMs ?? input.nowMs;
        const insertDelivery = this.db.prepare(
          `INSERT OR IGNORE INTO delivery_jobs
            (subscription_id, chat_id, listing_id, event_type, event_key, previous_price, previous_price_amount, drop_count, status, next_attempt_at, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)`,
        );
        for (const event of pendingEvents) {
          for (const sub of subs) {
            const res = insertDelivery.run(
              sub.id,
              sub.chat_id,
              event.listingId,
              event.eventType,
              event.eventKey,
              event.priceDrop?.previousPrice ?? "",
              event.priceDrop?.previousPriceAmount ?? null,
              event.priceDrop?.dropCount ?? 0,
              deliveryNextAttemptAt,
              input.nowMs,
            );
            if (res.changes > 0) {
              enqueuedJobs.push({
                jobId: Number(res.lastInsertRowid),
                subscriptionId: sub.id,
                chatId: sub.chat_id,
                searchLabel: sub.label,
                platform: event.listing.platform,
                listing: event.listing,
                attempts: 0,
                createdAtMs: input.nowMs,
                eventType: event.eventType,
                ...(event.priceDrop ? { priceDrop: event.priceDrop } : {}),
                filters: parseSubscriptionFilters(sub.stop_words, sub.only_new),
              });
            }
          }
        }
      }

      this.db.exec("COMMIT");
      return { baseline, newListings, priceDropListings, enqueuedJobs };
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  async updateListingDetails(
    platform: PlatformId,
    externalId: string,
    details: Partial<NormalizedListing>,
  ): Promise<void> {
    const photosJson = JSON.stringify(details.photoUrls ?? []);
    this.db
      .prepare(
        `UPDATE listings
         SET condition = CASE WHEN ? != '' THEN ? ELSE condition END,
             seller = CASE WHEN ? != '' THEN ? ELSE seller END,
             rating = CASE WHEN ? != '' THEN ? ELSE rating END,
             reviews = CASE WHEN ? != '' THEN ? ELSE reviews END,
             location = CASE WHEN ? != '' THEN ? ELSE location END,
             description = CASE WHEN ? != '' THEN ? ELSE description END,
             completed = CASE WHEN ? != '' THEN ? ELSE completed END,
             photo_urls = CASE WHEN ? != '[]' THEN ? ELSE photo_urls END
         WHERE platform = ? AND external_id = ?`,
      )
      .run(
        details.condition ?? "",
        details.condition ?? "",
        details.seller ?? "",
        details.seller ?? "",
        details.rating ?? "",
        details.rating ?? "",
        details.reviews ?? "",
        details.reviews ?? "",
        details.location ?? "",
        details.location ?? "",
        details.description ?? "",
        details.description ?? "",
        details.completed ?? "",
        details.completed ?? "",
        photosJson,
        photosJson,
        platform,
        externalId,
      );
  }

  async releaseHeldDeliveries(jobIds: readonly number[], readyAtMs: number): Promise<void> {
    if (jobIds.length === 0) return;
    const placeholders = jobIds.map(() => "?").join(",");
    this.db
      .prepare(
        `UPDATE delivery_jobs
         SET next_attempt_at = ?
         WHERE id IN (${placeholders}) AND status = 'pending'`,
      )
      .run(readyAtMs, ...jobIds);
  }

  async listPendingDeliveries(nowMs: number, limit: number): Promise<DeliveryPayload[]> {
    const rows = this.db
      .prepare(
        `${SQLITE_DELIVERY_SELECT}
         WHERE (dj.status = 'pending' OR dj.status = 'processing') AND dj.next_attempt_at <= ?
         ORDER BY dj.next_attempt_at ASC, dj.id ASC
         LIMIT ?`,
      )
      .all(nowMs, limit) as Array<Record<string, unknown>>;

    return rows.map(mapDeliveryPayloadRow);
  }

  async claimDeliveryJob(jobId: number, nowMs: number, leaseMs = 60_000): Promise<DeliveryPayload | null> {
    const claimed = this.db
      .prepare(
        `UPDATE delivery_jobs
         SET status = 'processing', next_attempt_at = ?
         WHERE id = ? AND (status = 'pending' OR (status = 'processing' AND next_attempt_at <= ?))
         RETURNING id`,
      )
      .get(nowMs + leaseMs, jobId, nowMs) as { id: number } | undefined;
    if (!claimed) return null;

    const row = this.db.prepare(`${SQLITE_DELIVERY_SELECT} WHERE dj.id = ?`).get(claimed.id) as
      | Record<string, unknown>
      | undefined;
    return row ? mapDeliveryPayloadRow(row) : null;
  }

  async hasRecentSimilarDelivery(
    chatId: number,
    excludeJobId: number,
    listing: NormalizedListing,
    sinceMs: number,
  ): Promise<boolean> {
    const rows = this.db
      .prepare(
        `SELECT l.title, l.price, l.seller, l.description, l.rating, l.reviews
         FROM delivery_jobs dj
         JOIN listings l ON l.id = dj.listing_id
         WHERE dj.chat_id = ? AND dj.id != ? AND dj.status = 'sent'
           AND dj.sent_at IS NOT NULL AND dj.sent_at >= ?
           AND NOT (l.platform = ? AND l.external_id = ?)
         ORDER BY dj.sent_at DESC
         LIMIT 250`,
      )
      .all(chatId, excludeJobId, sinceMs, listing.platform, listing.externalId) as Array<{
        title: string;
        price: string;
        seller: string;
        description: string;
        rating: string;
        reviews: string;
      }>;
    return rows.some((row) => isDuplicateCloneListing(row, listing));
  }

  async markDeliverySent(
    jobId: number,
    messageId: number | null,
    hasPhoto: boolean,
    sentAtMs: number,
    needsUpgrade = false,
  ): Promise<void> {
    const upgradeStatus = needsUpgrade && messageId !== null ? "pending" : "none";
    const nextUpgradeAt = upgradeStatus === "pending" ? sentAtMs + 2_000 : 0;
    this.db
      .prepare(
        `UPDATE delivery_jobs
         SET status = 'sent',
             telegram_message_id = ?,
             has_photo = ?,
             upgrade_status = ?,
             upgrade_attempts = 0,
             next_upgrade_at = ?,
             sent_at = ?,
             last_error = NULL
         WHERE id = ?`,
      )
      .run(messageId, hasPhoto ? 1 : 0, upgradeStatus, nextUpgradeAt, sentAtMs, jobId);
  }

  async getSentDeliveryInfo(jobId: number): Promise<{ chatId: number; messageId: number; hasPhoto: boolean } | null> {
    const row = this.db
      .prepare(
        `SELECT chat_id, telegram_message_id, has_photo
         FROM delivery_jobs
         WHERE id = ? AND status = 'sent' AND telegram_message_id IS NOT NULL`,
      )
      .get(jobId) as { chat_id: number; telegram_message_id: number | null; has_photo: number } | undefined;
    if (!row || row.telegram_message_id === null || row.telegram_message_id === undefined) {
      return null;
    }
    return {
      chatId: Number(row.chat_id),
      messageId: Number(row.telegram_message_id),
      hasPhoto: Boolean(row.has_photo),
    };
  }

  async listDueUpgrades(nowMs: number, limit = 10): Promise<Stage2PendingUpgrade[]> {
    const rows = this.db
      .prepare(
        `SELECT dj.id AS job_id, dj.subscription_id, dj.chat_id, dj.attempts,
                dj.created_at AS created_at_ms, dj.sent_at AS sent_at_ms,
                dj.telegram_message_id, dj.has_photo, dj.upgrade_attempts,
                dj.event_type, dj.previous_price, dj.previous_price_amount, dj.drop_count,
                sub.label, sub.stop_words, sub.only_new,
                l.platform, l.external_id, l.url, l.title, l.price, l.location, l.seller,
                l.rating, l.reviews, l.description, l.condition, l.completed, l.photo_urls
         FROM delivery_jobs dj
         JOIN subscriptions sub ON sub.id = dj.subscription_id
         JOIN listings l ON l.id = dj.listing_id
         WHERE dj.status = 'sent'
           AND dj.upgrade_status = 'pending'
           AND dj.telegram_message_id IS NOT NULL
           AND dj.upgrade_attempts < 4
           AND dj.next_upgrade_at <= ?
           AND COALESCE(dj.sent_at, dj.created_at) >= ?
         ORDER BY dj.next_upgrade_at ASC, dj.id ASC
         LIMIT ?`,
      )
      .all(nowMs, nowMs - 600_000, limit) as Array<Record<string, unknown>>;

    return rows.map((row) => ({
      job: mapDeliveryPayloadRow(row),
      messageId: Number(row.telegram_message_id),
      hasPhoto: Number(row.has_photo) === 1,
      upgradeAttempts: Number(row.upgrade_attempts ?? 0),
      sentAtMs: Number(row.sent_at_ms ?? row.created_at_ms ?? 0),
    }));
  }

  async markUpgradeDone(jobId: number): Promise<void> {
    this.db.prepare("UPDATE delivery_jobs SET upgrade_status = 'done', last_error = NULL WHERE id = ?").run(jobId);
  }

  async markUpgradeRetry(jobId: number, nextUpgradeAtMs: number, errorMessage: string): Promise<void> {
    this.db
      .prepare(
        `UPDATE delivery_jobs
         SET upgrade_attempts = upgrade_attempts + 1,
             upgrade_status = CASE WHEN upgrade_attempts + 1 >= 4 THEN 'failed' ELSE 'pending' END,
             next_upgrade_at = ?,
             last_error = ?
         WHERE id = ? AND status = 'sent' AND upgrade_status = 'pending'`,
      )
      .run(nextUpgradeAtMs, errorMessage, jobId);
  }

  async markUpgradeFailed(jobId: number, reason: string): Promise<void> {
    this.db
      .prepare(
        `UPDATE delivery_jobs
         SET upgrade_status = 'failed', last_error = ?
         WHERE id = ? AND upgrade_status = 'pending'`,
      )
      .run(reason, jobId);
  }

  async expireStaleUpgrades(olderThanMs: number, reason: string): Promise<number> {
    const res = this.db
      .prepare(
        `UPDATE delivery_jobs
         SET upgrade_status = 'failed', last_error = ?
         WHERE upgrade_status = 'pending' AND COALESCE(sent_at, created_at) < ?`,
      )
      .run(reason, olderThanMs);
    return Number(res.changes);
  }

  async markDeliveryRetry(jobId: number, nextAttemptAtMs: number, errorMessage: string): Promise<void> {
    this.db
      .prepare(
        `UPDATE delivery_jobs
         SET status = 'pending', attempts = attempts + 1, next_attempt_at = ?, last_error = ?
         WHERE id = ?`,
      )
      .run(nextAttemptAtMs, errorMessage, jobId);
  }

  async expireStaleDeliveries(olderThanMs: number, reason: string): Promise<number> {
    const res = this.db
      .prepare(
        `UPDATE delivery_jobs
         SET status = 'skipped', last_error = ?
         WHERE status IN ('pending', 'processing') AND created_at < ?`,
      )
      .run(reason, olderThanMs);
    return Number(res.changes);
  }

  async markDeliverySkipped(jobId: number, reason: string): Promise<void> {
    this.db
      .prepare(
        `UPDATE delivery_jobs
         SET status = 'skipped', last_error = ?
         WHERE id = ? AND status IN ('pending', 'processing')`,
      )
      .run(reason, jobId);
  }

  async getPlatformCooldown(platform: PlatformId): Promise<number> {
    const row = this.db
      .prepare("SELECT retry_until FROM platform_cooldowns WHERE platform = ?")
      .get(platform) as { retry_until: number } | undefined;
    return row?.retry_until ?? 0;
  }

  async setPlatformCooldown(platform: PlatformId, retryUntilMs: number, reason: string): Promise<void> {
    this.db
      .prepare(
        `INSERT INTO platform_cooldowns (platform, retry_until, reason, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(platform) DO UPDATE SET
           retry_until = max(platform_cooldowns.retry_until, excluded.retry_until),
           reason = excluded.reason,
           updated_at = excluded.updated_at`,
      )
      .run(platform, retryUntilMs, reason, this.now());
  }

  async getBotState(key: string): Promise<string | null> {
    const row = this.db.prepare("SELECT value FROM bot_state WHERE key = ?").get(key) as
      | { value: string }
      | undefined;
    return row?.value ?? null;
  }

  async setBotState(key: string, value: string): Promise<void> {
    this.db
      .prepare(
        `INSERT INTO bot_state (key, value, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      )
      .run(key, value, this.now());
  }

  async close(): Promise<void> {
    this.db.close();
  }
}

function mapSearchRow(row: Record<string, unknown>): SharedSearch {
  return {
    id: Number(row.id),
    platform: String(row.platform) as PlatformId,
    canonicalUrl: String(row.canonical_url),
    rawUrl: String(row.raw_url),
    intervalSec: Number(row.interval_sec),
    nextRunAt: Number(row.next_run_at),
    failures: Number(row.failures),
    initializedAt: row.initialized_at === null ? null : Number(row.initialized_at),
    lastCount: row.last_count === null ? null : Number(row.last_count),
    lastError: row.last_error === null ? null : String(row.last_error),
  };
}
