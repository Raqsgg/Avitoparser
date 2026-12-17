import fs from "node:fs/promises";
import path from "node:path";
import { Pool } from "pg";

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

const PG_DELIVERY_SELECT = `
  SELECT dj.id AS job_id, dj.subscription_id, dj.chat_id, dj.attempts,
         (EXTRACT(EPOCH FROM dj.created_at) * 1000)::bigint AS created_at_ms,
         dj.event_type, dj.previous_price, dj.previous_price_amount, dj.drop_count,
         sub.label, sub.stop_words, sub.only_new,
         l.platform, l.external_id, l.url, l.title, l.price, l.location, l.seller,
         l.rating, l.reviews, l.description, l.condition, l.completed, l.photo_urls
  FROM delivery_jobs dj
  JOIN subscriptions sub ON sub.id = dj.subscription_id
  JOIN listings l ON l.id = dj.listing_id`;

export class PostgresStorage implements StoragePort {
  private readonly pool: Pool;

  constructor(connectionString: string) {
    this.pool = new Pool({ connectionString });
  }

  async migrate(migrationPath = path.resolve("db/migrations/001_init.sql")): Promise<void> {
    const sql = await fs.readFile(migrationPath, "utf8");
    await this.pool.query(sql);
  }

  async ensureSubscription(input: UpsertSubscriptionInput): Promise<{ searchId: number; subscriptionId: number }> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const userRes = await client.query<{ id: string }>(
        `INSERT INTO users (telegram_user_id, username)
         VALUES ($1, $2)
         ON CONFLICT (telegram_user_id) DO UPDATE SET username = COALESCE(excluded.username, users.username)
         RETURNING id`,
        [input.telegramUserId, input.username ?? null],
      );
      const userId = Number(userRes.rows[0]!.id);

      await client.query(
        `INSERT INTO telegram_chats (user_id, chat_id)
         VALUES ($1, $2)
         ON CONFLICT (chat_id) DO NOTHING`,
        [userId, input.chatId],
      );

      const searchRes = await client.query<{ id: string }>(
        `INSERT INTO searches (platform, canonical_url, raw_url, interval_sec)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (platform, canonical_url) DO UPDATE SET raw_url = excluded.raw_url
         RETURNING id`,
        [input.platform, input.canonicalUrl, input.rawUrl, input.intervalSec ?? 120],
      );
      const searchId = Number(searchRes.rows[0]!.id);

      const subRes = await client.query<{ id: string }>(
        `INSERT INTO subscriptions (user_id, chat_id, search_id, label, enabled, priority)
         VALUES ($1, $2, $3, $4, true, $5)
         ON CONFLICT (chat_id, search_id) DO UPDATE SET label = excluded.label, enabled = true
         RETURNING id`,
        [userId, input.chatId, searchId, input.label, input.priority ?? 10],
      );
      await client.query("COMMIT");
      return { searchId, subscriptionId: Number(subRes.rows[0]!.id) };
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }
  }

  async syncSearchIntervals(platform: PlatformId, intervalSec: number, nowMs: number): Promise<void> {
    const capNextRunAt = nowMs + intervalSec * 1000;
    await this.pool.query(
      `UPDATE searches
       SET interval_sec = $1,
           next_run_at = LEAST(next_run_at, to_timestamp($2 / 1000.0))
       WHERE platform = $3`,
      [intervalSec, capNextRunAt, platform],
    );
  }

  async getSearchById(searchId: number): Promise<SharedSearch | null> {
    const res = await this.pool.query<Record<string, unknown>>(
      `SELECT id, platform, canonical_url, raw_url, interval_sec,
              (EXTRACT(EPOCH FROM next_run_at) * 1000)::bigint AS next_run_at,
              failures, last_count, last_error,
              (EXTRACT(EPOCH FROM initialized_at) * 1000)::bigint AS initialized_at
       FROM searches WHERE id = $1`,
      [searchId],
    );
    return res.rows[0] ? mapPgSearchRow(res.rows[0]) : null;
  }

  async listDueSearches(nowMs: number, limit: number): Promise<SharedSearch[]> {
    const res = await this.pool.query<Record<string, unknown>>(
      `SELECT DISTINCT s.id, s.platform, s.canonical_url, s.raw_url, s.interval_sec,
              (EXTRACT(EPOCH FROM s.next_run_at) * 1000)::bigint AS next_run_at,
              s.failures, s.last_count, s.last_error,
              (EXTRACT(EPOCH FROM s.initialized_at) * 1000)::bigint AS initialized_at
       FROM searches s
       JOIN subscriptions sub ON sub.search_id = s.id AND sub.enabled = true
       WHERE s.next_run_at <= to_timestamp($1 / 1000.0)
       ORDER BY next_run_at ASC, s.id ASC
       LIMIT $2`,
      [nowMs, limit],
    );
    return res.rows.map(mapPgSearchRow);
  }

  async getActiveSubscribers(searchId: number): Promise<ActiveSubscriber[]> {
    const res = await this.pool.query<{
      id: string;
      user_id: string;
      chat_id: string;
      label: string;
      priority: number;
    }>(
      `SELECT id, user_id, chat_id, label, priority
       FROM subscriptions
       WHERE search_id = $1 AND enabled = true
       ORDER BY priority ASC, id ASC`,
      [searchId],
    );
    return res.rows.map((r) => ({
      subscriptionId: Number(r.id),
      userId: Number(r.user_id),
      chatId: Number(r.chat_id),
      label: r.label,
      priority: r.priority,
    }));
  }

  async listChatSubscriptions(chatId: number): Promise<UserSubscriptionSummary[]> {
    const res = await this.pool.query<Record<string, unknown>>(
      `SELECT sub.id AS subscription_id, s.id AS search_id, s.platform, s.canonical_url, s.raw_url,
              sub.label, sub.stop_words, sub.only_new, s.interval_sec, s.last_count
       FROM subscriptions sub
       JOIN searches s ON s.id = sub.search_id
       WHERE sub.chat_id = $1 AND sub.enabled = true
       ORDER BY sub.id ASC`,
      [chatId],
    );
    return res.rows.map(mapSubscriptionSummaryRow);
  }

  async getChatSubscription(chatId: number, subscriptionId: number): Promise<UserSubscriptionSummary | null> {
    const res = await this.pool.query<Record<string, unknown>>(
      `SELECT sub.id AS subscription_id, s.id AS search_id, s.platform, s.canonical_url, s.raw_url,
              sub.label, sub.stop_words, sub.only_new, s.interval_sec, s.last_count
       FROM subscriptions sub
       JOIN searches s ON s.id = sub.search_id
       WHERE sub.chat_id = $1 AND sub.id = $2 AND sub.enabled = true`,
      [chatId, subscriptionId],
    );
    return res.rows[0] ? mapSubscriptionSummaryRow(res.rows[0]) : null;
  }

  async updateSubscriptionFilters(
    chatId: number,
    subscriptionId: number,
    filters: SubscriptionFilters,
  ): Promise<UserSubscriptionSummary | null> {
    const cleanedWords = parseStopWordsInput(filters.stopWords.join(","));
    await this.pool.query(
      `UPDATE subscriptions
       SET stop_words = $1::jsonb, only_new = $2
       WHERE chat_id = $3 AND id = $4 AND enabled = true`,
      [JSON.stringify(cleanedWords), filters.onlyNew, chatId, subscriptionId],
    );
    return await this.getChatSubscription(chatId, subscriptionId);
  }

  async listBlockedSellers(chatId: number): Promise<BlockedSeller[]> {
    const res = await this.pool.query<Record<string, unknown>>(
      `SELECT id, chat_id, seller_key, seller_name,
              (EXTRACT(EPOCH FROM created_at) * 1000)::bigint AS created_at_ms
       FROM blocked_sellers
       WHERE chat_id = $1
       ORDER BY id DESC`,
      [chatId],
    );
    return res.rows.map(mapBlockedSellerRow);
  }

  async listBlockedSellerKeys(chatId: number): Promise<Set<string>> {
    const res = await this.pool.query<{ seller_key: string }>(
      "SELECT seller_key FROM blocked_sellers WHERE chat_id = $1",
      [chatId],
    );
    return new Set(res.rows.map((r) => r.seller_key));
  }

  async addBlockedSeller(chatId: number, sellerName: string): Promise<BlockedSeller | null> {
    const sellerKey = normalizeSellerKey(sellerName);
    if (!sellerKey) return null;
    const displayName = sellerName.replace(/[\u00a0\u202f\s]+/gu, " ").trim().slice(0, 120);
    await this.pool.query(
      `INSERT INTO blocked_sellers (chat_id, seller_key, seller_name)
       VALUES ($1, $2, $3)
       ON CONFLICT (chat_id, seller_key) DO NOTHING`,
      [chatId, sellerKey, displayName],
    );
    const res = await this.pool.query<Record<string, unknown>>(
      `SELECT id, chat_id, seller_key, seller_name,
              (EXTRACT(EPOCH FROM created_at) * 1000)::bigint AS created_at_ms
       FROM blocked_sellers
       WHERE chat_id = $1 AND seller_key = $2`,
      [chatId, sellerKey],
    );
    return res.rows[0] ? mapBlockedSellerRow(res.rows[0]) : null;
  }

  async removeBlockedSeller(chatId: number, blockedSellerId: number): Promise<boolean> {
    const res = await this.pool.query(
      "DELETE FROM blocked_sellers WHERE id = $1 AND chat_id = $2",
      [blockedSellerId, chatId],
    );
    return (res.rowCount ?? 0) > 0;
  }

  async blockSellerFromJob(chatId: number, jobId: number): Promise<{ sellerName: string; added: boolean } | null> {
    const res = await this.pool.query<{ seller: string }>(
      `SELECT l.seller
       FROM delivery_jobs dj
       JOIN listings l ON l.id = dj.listing_id
       WHERE dj.id = $1 AND dj.chat_id = $2`,
      [jobId, chatId],
    );
    const row = res.rows[0];
    if (!row) return null;
    const sellerKey = normalizeSellerKey(row.seller);
    if (!sellerKey) return null;
    const sellerName = row.seller.replace(/[\u00a0\u202f\s]+/gu, " ").trim().slice(0, 120);
    const insertRes = await this.pool.query(
      `INSERT INTO blocked_sellers (chat_id, seller_key, seller_name)
       VALUES ($1, $2, $3)
       ON CONFLICT (chat_id, seller_key) DO NOTHING`,
      [chatId, sellerKey, sellerName],
    );
    return { sellerName, added: (insertRes.rowCount ?? 0) > 0 };
  }

  async deleteChatSubscription(chatId: number, subscriptionId: number): Promise<boolean> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const subRes = await client.query<{ search_id: string }>(
        "SELECT search_id FROM subscriptions WHERE id = $1 AND chat_id = $2",
        [subscriptionId, chatId],
      );
      const row = subRes.rows[0];
      if (!row) {
        await client.query("COMMIT");
        return false;
      }
      const searchId = Number(row.search_id);
      await client.query("DELETE FROM subscriptions WHERE id = $1 AND chat_id = $2", [subscriptionId, chatId]);
      const remRes = await client.query<{ cnt: string }>(
        "SELECT COUNT(*) AS cnt FROM subscriptions WHERE search_id = $1",
        [searchId],
      );
      if (Number(remRes.rows[0]?.cnt ?? 0) === 0) {
        await client.query("DELETE FROM searches WHERE id = $1", [searchId]);
      }
      await client.query("COMMIT");
      return true;
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }
  }

  async getUserMaxSearches(telegramUserId: number): Promise<number> {
    const res = await this.pool.query<{ max_searches: number }>(
      "SELECT max_searches FROM users WHERE telegram_user_id = $1",
      [telegramUserId],
    );
    return res.rows[0]?.max_searches ?? 10;
  }

  async recordPollResult(input: SearchPollRecordInput): Promise<RecordedPollDiff> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      if (input.listings === null) {
        await client.query(
          `UPDATE searches
           SET next_run_at = to_timestamp($1 / 1000.0), failures = $2, last_error = $3
           WHERE id = $4`,
          [input.nextRunAtMs, input.failures, input.lastError, input.searchId],
        );
        await client.query("COMMIT");
        return { baseline: false, newListings: [], priceDropListings: [], enqueuedJobs: [] };
      }

      const searchRes = await client.query<{ initialized_at: Date | null }>(
        "SELECT initialized_at FROM searches WHERE id = $1 FOR UPDATE",
        [input.searchId],
      );
      if (!searchRes.rows[0]) {
        throw new Error(`Search ${input.searchId} not found`);
      }

      const baseline = Boolean(input.forceBaseline) || searchRes.rows[0].initialized_at === null;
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

      const upsertListingSql = `
        INSERT INTO listings
          (platform, external_id, url, title, price, location, seller, rating, reviews, description, condition, completed, photo_urls)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13::jsonb)
        ON CONFLICT (platform, external_id) DO UPDATE SET
          price = excluded.price,
          title = excluded.title,
          location = CASE WHEN excluded.location != '' THEN excluded.location ELSE listings.location END,
          seller = CASE WHEN excluded.seller != '' THEN excluded.seller ELSE listings.seller END,
          rating = CASE WHEN excluded.rating != '' THEN excluded.rating ELSE listings.rating END,
          reviews = CASE WHEN excluded.reviews != '' THEN excluded.reviews ELSE listings.reviews END,
          description = CASE WHEN excluded.description != '' THEN excluded.description ELSE listings.description END,
          condition = CASE WHEN excluded.condition != '' THEN excluded.condition ELSE listings.condition END,
          completed = CASE WHEN excluded.completed != '' THEN excluded.completed ELSE listings.completed END,
          photo_urls = CASE WHEN excluded.photo_urls != '[]'::jsonb THEN excluded.photo_urls ELSE listings.photo_urls END
        RETURNING id, platform, external_id, url, title, price, location, seller, rating, reviews,
                  description, condition, completed, photo_urls`;

      for (const item of uniqueListings) {
        const priceAmount = parsePriceAmount(item.price);
        const seenRes = await client.query<{
          last_price_text: string;
          last_price_amount: string | null;
          lowest_price_amount: string | null;
          price_drop_count: number;
        }>(
          `SELECT last_price_text, last_price_amount, lowest_price_amount, price_drop_count
           FROM seen_listings
           WHERE search_id = $1 AND external_id = $2
           FOR UPDATE`,
          [input.searchId, item.externalId],
        );

        const existingSeen = seenRes.rows[0];
        if (!existingSeen) {
          await client.query(
            `INSERT INTO seen_listings
              (search_id, external_id, first_seen_at, last_price_text, last_price_amount, lowest_price_amount, price_drop_count, last_price_changed_at)
             VALUES ($1, $2, to_timestamp($3 / 1000.0), $4, $5, $6, 0, NULL)`,
            [input.searchId, item.externalId, input.nowMs, item.price, priceAmount, priceAmount],
          );
          if (!baseline) {
            newListings.push(item);
            const listingRes = await client.query<Record<string, unknown>>(upsertListingSql, [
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
            ]);
            pendingEvents.push({
              listing: item,
              listingId: Number(listingRes.rows[0]!.id),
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
          await client.query(
            `UPDATE seen_listings
             SET last_price_text = $1,
                 last_price_amount = $2,
                 lowest_price_amount = LEAST(COALESCE(lowest_price_amount, $2), $2)
             WHERE search_id = $3 AND external_id = $4`,
            [item.price, priceAmount, input.searchId, item.externalId],
          );
          continue;
        }

        const lastPriceAmt = existingSeen.last_price_amount !== null ? Number(existingSeen.last_price_amount) : null;
        const lowestPriceAmt = existingSeen.lowest_price_amount !== null ? Number(existingSeen.lowest_price_amount) : null;
        const prevLowest = lowestPriceAmt ?? lastPriceAmt;

        if (prevLowest === null) {
          await client.query(
            `UPDATE seen_listings
             SET last_price_text = $1,
                 last_price_amount = $2,
                 lowest_price_amount = COALESCE(lowest_price_amount, $2)
             WHERE search_id = $3 AND external_id = $4`,
            [item.price, priceAmount, input.searchId, item.externalId],
          );
          continue;
        }

        if (priceAmount < prevLowest) {
          const nextDropCount = Number(existingSeen.price_drop_count ?? 0) + 1;
          const previousPriceText =
            lastPriceAmt === prevLowest && existingSeen.last_price_text.trim()
              ? existingSeen.last_price_text.trim()
              : formatPriceRub(prevLowest);
          const dropMeta = computePriceDrop(previousPriceText, prevLowest, priceAmount, nextDropCount);
          if (!dropMeta) continue;

          await client.query(
            `UPDATE seen_listings
             SET last_price_text = $1,
                 last_price_amount = $2,
                 lowest_price_amount = $2,
                 price_drop_count = $3,
                 last_price_changed_at = to_timestamp($4 / 1000.0)
             WHERE search_id = $5 AND external_id = $6`,
            [item.price, priceAmount, nextDropCount, input.nowMs, input.searchId, item.externalId],
          );

          const listingRes = await client.query<Record<string, unknown>>(upsertListingSql, [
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
          ]);
          const row = listingRes.rows[0]!;
          const mergedListing = mapNormalizedListingRow(row);
          priceDropListings.push(mergedListing);
          pendingEvents.push({
            listing: mergedListing,
            listingId: Number(row.id),
            eventType: "price_drop",
            eventKey: `price_drop:${priceAmount}`,
            priceDrop: dropMeta,
          });
        } else if (lastPriceAmt !== priceAmount || existingSeen.last_price_text !== item.price) {
          await client.query(
            `UPDATE seen_listings
             SET last_price_text = $1,
                 last_price_amount = $2,
                 lowest_price_amount = COALESCE(lowest_price_amount, $3)
             WHERE search_id = $4 AND external_id = $5`,
            [item.price, priceAmount, prevLowest, input.searchId, item.externalId],
          );
        }
      }

      await client.query(
        `UPDATE searches
         SET next_run_at = to_timestamp($1 / 1000.0),
             failures = $2,
             last_count = $3,
             last_error = $4,
             initialized_at = COALESCE(initialized_at, to_timestamp($5 / 1000.0))
         WHERE id = $6`,
        [input.nextRunAtMs, input.failures, uniqueListings.length, input.lastError, input.nowMs, input.searchId],
      );

      const enqueuedJobs: DeliveryPayload[] = [];
      if (pendingEvents.length > 0) {
        const subsRes = await client.query<{
          id: string;
          chat_id: string;
          label: string;
          stop_words: unknown;
          only_new: boolean;
        }>(
          `SELECT id, chat_id, label, stop_words, only_new
           FROM subscriptions
           WHERE search_id = $1 AND enabled = true
           ORDER BY priority ASC, id ASC`,
          [input.searchId],
        );
        const deliveryNextAttemptAt = input.holdDeliveriesUntilMs ?? input.nowMs;
        for (const event of pendingEvents) {
          for (const sub of subsRes.rows) {
            const jobRes = await client.query<{ id: string }>(
              `INSERT INTO delivery_jobs
                (subscription_id, chat_id, listing_id, event_type, event_key, previous_price, previous_price_amount, drop_count, status, next_attempt_at)
               VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'pending', to_timestamp($9 / 1000.0))
               ON CONFLICT (chat_id, listing_id, event_key) DO NOTHING
               RETURNING id`,
              [
                Number(sub.id),
                Number(sub.chat_id),
                event.listingId,
                event.eventType,
                event.eventKey,
                event.priceDrop?.previousPrice ?? "",
                event.priceDrop?.previousPriceAmount ?? null,
                event.priceDrop?.dropCount ?? 0,
                deliveryNextAttemptAt,
              ],
            );
            if (jobRes.rows[0]) {
              enqueuedJobs.push({
                jobId: Number(jobRes.rows[0].id),
                subscriptionId: Number(sub.id),
                chatId: Number(sub.chat_id),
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

      await client.query("COMMIT");
      return { baseline, newListings, priceDropListings, enqueuedJobs };
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }
  }

  async updateListingDetails(
    platform: PlatformId,
    externalId: string,
    details: Partial<NormalizedListing>,
  ): Promise<void> {
    const photosJson = JSON.stringify(details.photoUrls ?? []);
    await this.pool.query(
      `UPDATE listings
       SET condition = CASE WHEN $1 != '' THEN $1 ELSE condition END,
           seller = CASE WHEN $2 != '' THEN $2 ELSE seller END,
           rating = CASE WHEN $3 != '' THEN $3 ELSE rating END,
           reviews = CASE WHEN $4 != '' THEN $4 ELSE reviews END,
           location = CASE WHEN $5 != '' THEN $5 ELSE location END,
           description = CASE WHEN $6 != '' THEN $6 ELSE description END,
           completed = CASE WHEN $7 != '' THEN $7 ELSE completed END,
           photo_urls = CASE WHEN $8::jsonb != '[]'::jsonb THEN $8::jsonb ELSE photo_urls END
       WHERE platform = $9 AND external_id = $10`,
      [
        details.condition ?? "",
        details.seller ?? "",
        details.rating ?? "",
        details.reviews ?? "",
        details.location ?? "",
        details.description ?? "",
        details.completed ?? "",
        photosJson,
        platform,
        externalId,
      ],
    );
  }

  async releaseHeldDeliveries(jobIds: readonly number[], readyAtMs: number): Promise<void> {
    if (jobIds.length === 0) return;
    await this.pool.query(
      `UPDATE delivery_jobs
       SET next_attempt_at = to_timestamp($1 / 1000.0)
       WHERE id = ANY($2::bigint[]) AND status = 'pending'`,
      [readyAtMs, [...jobIds]],
    );
  }

  async listPendingDeliveries(nowMs: number, limit: number): Promise<DeliveryPayload[]> {
    const res = await this.pool.query<Record<string, unknown>>(
      `${PG_DELIVERY_SELECT}
       WHERE (dj.status = 'pending' OR dj.status = 'processing')
         AND dj.next_attempt_at <= to_timestamp($1 / 1000.0)
       ORDER BY dj.next_attempt_at ASC, dj.id ASC
       LIMIT $2`,
      [nowMs, limit],
    );
    return res.rows.map(mapDeliveryPayloadRow);
  }

  async claimDeliveryJob(jobId: number, nowMs: number, leaseMs = 60_000): Promise<DeliveryPayload | null> {
    const res = await this.pool.query<Record<string, unknown>>(
      `WITH claimed AS (
         UPDATE delivery_jobs
         SET status = 'processing',
             next_attempt_at = to_timestamp($1 / 1000.0)
         WHERE id = $2
           AND (status = 'pending' OR (status = 'processing' AND next_attempt_at <= to_timestamp($3 / 1000.0)))
         RETURNING id
       )
       ${PG_DELIVERY_SELECT}
       JOIN claimed ON claimed.id = dj.id`,
      [nowMs + leaseMs, jobId, nowMs],
    );
    return res.rows[0] ? mapDeliveryPayloadRow(res.rows[0]) : null;
  }

  async hasRecentSimilarDelivery(
    chatId: number,
    excludeJobId: number,
    listing: NormalizedListing,
    sinceMs: number,
  ): Promise<boolean> {
    const res = await this.pool.query<{
      title: string;
      price: string;
      seller: string;
      description: string;
      rating: string;
      reviews: string;
    }>(
      `SELECT l.title, l.price, l.seller, l.description, l.rating, l.reviews
       FROM delivery_jobs dj
       JOIN listings l ON l.id = dj.listing_id
       WHERE dj.chat_id = $1 AND dj.id != $2 AND dj.status = 'sent'
         AND dj.sent_at IS NOT NULL AND dj.sent_at >= to_timestamp($3 / 1000.0)
         AND NOT (l.platform = $4 AND l.external_id = $5)
       ORDER BY dj.sent_at DESC
       LIMIT 250`,
      [chatId, excludeJobId, sinceMs, listing.platform, listing.externalId],
    );
    return res.rows.some((row) => isDuplicateCloneListing(row, listing));
  }

  async markDeliverySent(
    jobId: number,
    messageId: number | null,
    hasPhoto: boolean,
    sentAtMs: number,
    needsUpgrade = false,
  ): Promise<void> {
    const upgradeStatus = needsUpgrade && messageId !== null ? "pending" : "none";
    const nextUpgradeMs = upgradeStatus === "pending" ? sentAtMs + 2_000 : sentAtMs;
    await this.pool.query(
      `UPDATE delivery_jobs
       SET status = 'sent',
           telegram_message_id = $1,
           has_photo = $2,
           upgrade_status = $3,
           upgrade_attempts = 0,
           next_upgrade_at = to_timestamp($4 / 1000.0),
           sent_at = to_timestamp($5 / 1000.0),
           last_error = NULL
       WHERE id = $6`,
      [messageId, hasPhoto, upgradeStatus, nextUpgradeMs, sentAtMs, jobId],
    );
  }

  async getSentDeliveryInfo(jobId: number): Promise<{ chatId: number; messageId: number; hasPhoto: boolean } | null> {
    const res = await this.pool.query<{
      chat_id: string | number;
      telegram_message_id: string | number | null;
      has_photo: boolean;
    }>(
      `SELECT chat_id, telegram_message_id, has_photo
       FROM delivery_jobs
       WHERE id = $1 AND status = 'sent' AND telegram_message_id IS NOT NULL`,
      [jobId],
    );
    const row = res.rows[0];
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
    const res = await this.pool.query<Record<string, unknown>>(
      `SELECT dj.id AS job_id, dj.subscription_id, dj.chat_id, dj.attempts,
              (EXTRACT(EPOCH FROM dj.created_at) * 1000)::bigint AS created_at_ms,
              (EXTRACT(EPOCH FROM dj.sent_at) * 1000)::bigint AS sent_at_ms,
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
         AND dj.next_upgrade_at <= to_timestamp($1 / 1000.0)
         AND COALESCE(dj.sent_at, dj.created_at) >= to_timestamp($2 / 1000.0)
       ORDER BY dj.next_upgrade_at ASC, dj.id ASC
       LIMIT $3`,
      [nowMs, nowMs - 600_000, limit],
    );
    return res.rows.map((row) => ({
      job: mapDeliveryPayloadRow(row),
      messageId: Number(row.telegram_message_id),
      hasPhoto: Boolean(row.has_photo),
      upgradeAttempts: Number(row.upgrade_attempts ?? 0),
      sentAtMs: Number(row.sent_at_ms ?? row.created_at_ms ?? 0),
    }));
  }

  async markUpgradeDone(jobId: number): Promise<void> {
    await this.pool.query(
      "UPDATE delivery_jobs SET upgrade_status = 'done', last_error = NULL WHERE id = $1",
      [jobId],
    );
  }

  async markUpgradeRetry(jobId: number, nextUpgradeAtMs: number, errorMessage: string): Promise<void> {
    await this.pool.query(
      `UPDATE delivery_jobs
       SET upgrade_attempts = upgrade_attempts + 1,
           upgrade_status = CASE WHEN upgrade_attempts + 1 >= 4 THEN 'failed' ELSE 'pending' END,
           next_upgrade_at = to_timestamp($1 / 1000.0),
           last_error = $2
       WHERE id = $3 AND status = 'sent' AND upgrade_status = 'pending'`,
      [nextUpgradeAtMs, errorMessage, jobId],
    );
  }

  async markUpgradeFailed(jobId: number, reason: string): Promise<void> {
    await this.pool.query(
      `UPDATE delivery_jobs
       SET upgrade_status = 'failed', last_error = $1
       WHERE id = $2 AND upgrade_status = 'pending'`,
      [reason, jobId],
    );
  }

  async expireStaleUpgrades(olderThanMs: number, reason: string): Promise<number> {
    const res = await this.pool.query(
      `UPDATE delivery_jobs
       SET upgrade_status = 'failed', last_error = $1
       WHERE upgrade_status = 'pending' AND COALESCE(sent_at, created_at) < to_timestamp($2 / 1000.0)`,
      [reason, olderThanMs],
    );
    return res.rowCount ?? 0;
  }

  async markDeliveryRetry(jobId: number, nextAttemptAtMs: number, errorMessage: string): Promise<void> {
    await this.pool.query(
      `UPDATE delivery_jobs
       SET status = 'pending',
           attempts = attempts + 1,
           next_attempt_at = to_timestamp($1 / 1000.0),
           last_error = $2
       WHERE id = $3`,
      [nextAttemptAtMs, errorMessage, jobId],
    );
  }

  async markDeliverySkipped(jobId: number, reason: string): Promise<void> {
    await this.pool.query(
      `UPDATE delivery_jobs
       SET status = 'skipped',
           last_error = $1
       WHERE id = $2 AND status IN ('pending', 'processing')`,
      [reason, jobId],
    );
  }

  async expireStaleDeliveries(olderThanMs: number, reason: string): Promise<number> {
    const res = await this.pool.query(
      `UPDATE delivery_jobs
       SET status = 'skipped',
           last_error = $1
       WHERE status IN ('pending', 'processing') AND created_at < to_timestamp($2 / 1000.0)`,
      [reason, olderThanMs],
    );
    return res.rowCount ?? 0;
  }

  async getPlatformCooldown(platform: PlatformId): Promise<number> {
    const res = await this.pool.query<{ retry_until: string }>(
      "SELECT (EXTRACT(EPOCH FROM retry_until) * 1000)::bigint AS retry_until FROM platform_cooldowns WHERE platform = $1",
      [platform],
    );
    return res.rows[0] ? Number(res.rows[0].retry_until) : 0;
  }

  async setPlatformCooldown(platform: PlatformId, retryUntilMs: number, reason: string): Promise<void> {
    await this.pool.query(
      `INSERT INTO platform_cooldowns (platform, retry_until, reason, updated_at)
       VALUES ($1, to_timestamp($2 / 1000.0), $3, now())
       ON CONFLICT (platform) DO UPDATE SET
         retry_until = GREATEST(platform_cooldowns.retry_until, excluded.retry_until),
         reason = excluded.reason,
         updated_at = now()`,
      [platform, retryUntilMs, reason],
    );
  }

  async getBotState(key: string): Promise<string | null> {
    const res = await this.pool.query<{ value: string }>(
      "SELECT value FROM bot_state WHERE key = $1",
      [key],
    );
    return res.rows[0]?.value ?? null;
  }

  async setBotState(key: string, value: string): Promise<void> {
    await this.pool.query(
      `INSERT INTO bot_state (key, value, updated_at)
       VALUES ($1, $2, now())
       ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = now()`,
      [key, value],
    );
  }

  async close(): Promise<void> {
    await this.pool.end();
  }
}

function mapPgSearchRow(row: Record<string, unknown>): SharedSearch {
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
