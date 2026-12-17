import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import { AdapterRegistry } from "../src/adapters/registry.js";
import { formatTelegramNotice, TelegramDeliveryWorker } from "../src/core/delivery.js";
import { MonitorOrchestrator } from "../src/core/scheduler.js";
import { canonicalizeSearchUrl } from "../src/domain/canonicalize.js";
import { computePriceDrop, formatDropCountLabel, formatPriceRub, parsePriceAmount } from "../src/domain/price.js";
import type { DeliveryPayload, NormalizedListing, PlatformId } from "../src/domain/types.js";
import { InMemoryQueue } from "../src/infra/local/memory-queue.js";
import { SqliteStorage } from "../src/infra/local/sqlite-storage.js";
import type { AdapterFetchOptions, PlatformAdapter } from "../src/ports/adapter.js";

function makeCard(id: string, title: string, price: string, seller = ""): NormalizedListing {
  return {
    platform: "avito",
    externalId: id,
    url: `https://www.avito.ru/moskva/item_${id}`,
    title,
    price,
    location: "Москва",
    seller,
    rating: "",
    reviews: "",
    description: "",
    photoUrls: [],
  };
}

class PriceTestAdapter implements PlatformAdapter {
  readonly platform: PlatformId = "avito";
  readonly defaultIntervalSec = 60;
  nextListings: () => Promise<NormalizedListing[]> = async () => [];
  detailCalls: string[] = [];
  nextDetails: (url: string, externalId: string) => Promise<Partial<NormalizedListing>> = async () => ({});

  canHandleUrl(url: string): boolean {
    return url.includes("avito.ru");
  }

  canonicalizeUrl(url: string): string {
    return canonicalizeSearchUrl(url).canonicalUrl;
  }

  async fetchListings(_searchUrl: string, _options?: AdapterFetchOptions): Promise<NormalizedListing[]> {
    return this.nextListings();
  }

  async fetchDetails(itemUrl: string, externalId: string): Promise<Partial<NormalizedListing>> {
    this.detailCalls.push(externalId);
    return this.nextDetails(itemUrl, externalId);
  }
}

test("price helpers parse amounts, format rubles, and compute drops accurately", () => {
  assert.equal(parsePriceAmount("45 000 ₽"), 45_000);
  assert.equal(parsePriceAmount("45\u00a0000\u202f₽"), 45_000);
  assert.equal(parsePriceAmount("от 1 250 000 ₽"), 1_250_000);
  assert.equal(parsePriceAmount("Цена не указана"), null);
  assert.equal(parsePriceAmount("Бесплатно"), null);
  assert.equal(parsePriceAmount("0 ₽"), null);
  assert.equal(parsePriceAmount(""), null);

  assert.equal(formatPriceRub(50_000), "50 000 ₽");
  assert.equal(formatPriceRub(1_250_000), "1 250 000 ₽");

  assert.equal(computePriceDrop("50 000 ₽", 50_000, 50_000, 1), null);
  assert.equal(computePriceDrop("50 000 ₽", 50_000, 55_000, 1), null);

  const first = computePriceDrop("50 000 ₽", 50_000, 45_000, 1);
  assert.deepEqual(first, {
    previousPrice: "50 000 ₽",
    previousPriceAmount: 50_000,
    currentPriceAmount: 45_000,
    dropAmount: 5_000,
    dropPercent: 10,
    dropCount: 1,
  });

  const subPercent = computePriceDrop("50 000 ₽", 50_000, 49_800, 2);
  assert.equal(subPercent?.dropPercent, 0);
  assert.equal(subPercent?.dropAmount, 200);
  assert.equal(subPercent?.dropCount, 2);

  assert.equal(formatDropCountLabel(1), "Первое снижение");
  assert.equal(formatDropCountLabel(2), "2-е снижение");
  assert.equal(formatDropCountLabel(3), "3-е снижение");
});

test("formatTelegramNotice renders 1st, 2nd, and sub-1% price-drop cards cleanly", () => {
  const basePayload: DeliveryPayload = {
    jobId: 10,
    subscriptionId: 1,
    chatId: 101,
    searchLabel: "iPhone 15 Pro",
    platform: "avito",
    attempts: 0,
    eventType: "price_drop",
    priceDrop: computePriceDrop("50 000 ₽", 50_000, 45_000, 1)!,
    listing: {
      ...makeCard("1001", "iPhone 15 Pro 256 ГБ", "45 000 ₽", "Иван"),
      condition: "Б/у",
      description: "В отличном состоянии",
    },
  };

  const firstText = formatTelegramNotice(basePayload);
  assert.match(firstText, /^🔥 <b>iPhone 15 Pro 256 ГБ<\/b>/);
  assert.match(firstText, /📉 <b>45 000 ₽<\/b> было <s>50 000 ₽<\/s> \(-10%\) · ⏳ Первое снижение/);

  const secondText = formatTelegramNotice({
    ...basePayload,
    priceDrop: computePriceDrop("45 000 ₽", 45_000, 40_000, 2)!,
    listing: { ...basePayload.listing, price: "40 000 ₽" },
  });
  assert.match(secondText, /📉 <b>40 000 ₽<\/b> было <s>45 000 ₽<\/s> \(-11%\) · ⏳ 2-е снижение/);

  const subPercentText = formatTelegramNotice({
    ...basePayload,
    priceDrop: computePriceDrop("50 000 ₽", 50_000, 49_800, 1)!,
    listing: { ...basePayload.listing, price: "49 800 ₽" },
  });
  assert.match(subPercentText, /📉 <b>49 800 ₽<\/b> было <s>50 000 ₽<\/s> \(-200 ₽\) · ⏳ Первое снижение/);
});

test("end-to-end price drops: baseline drop, swing suppression, 2nd drop without re-enrich/clone skip, new-item drop, and rebaseline", async () => {
  let fakeNow = 1_700_000_000_000;
  const storage = new SqliteStorage(":memory:", () => fakeNow);
  const queue = new InMemoryQueue();
  const adapter = new PriceTestAdapter();
  const registry = new AdapterRegistry([adapter]);
  const orchestrator = new MonitorOrchestrator(storage, queue, registry, {
    now: () => fakeNow,
    staleRebaselineSec: 180,
  });

  const sentPayloads: DeliveryPayload[] = [];
  const deliveryWorker = new TelegramDeliveryWorker(
    storage,
    async (payload) => {
      sentPayloads.push(payload);
      return { messageId: sentPayloads.length, hasPhoto: false };
    },
    0,
    () => fakeNow,
  );

  await queue.startSearchWorker(async (job) => {
    await orchestrator.executeSearchJob(job);
  });
  await queue.startDeliveryWorker(async (job) => {
    await deliveryWorker.handle(job);
  });

  const { canonicalUrl } = canonicalizeSearchUrl("https://www.avito.ru/all/telefony?s=104");
  await storage.ensureSubscription({
    telegramUserId: 1,
    chatId: 555,
    platform: "avito",
    canonicalUrl,
    rawUrl: canonicalUrl,
    label: "iPhone",
    intervalSec: 60,
  });

  adapter.nextDetails = async (_url, externalId) => ({
    seller: `Продавец ${externalId}`,
    condition: "Отличное",
    description: "Оригинал, полный комплект",
  });

  // 1. Baseline poll: captures 50 000 ₽ silently, 0 deliveries, 0 detail fetches.
  adapter.nextListings = async () => [makeCard("101", "iPhone 15 Pro", "50 000 ₽")];
  await orchestrator.dispatchDueSearches();
  await queue.drain();
  assert.equal(sentPayloads.length, 0);
  assert.equal(adapter.detailCalls.length, 0);

  // 2. Baseline item drops 50 000 -> 45 000 ₽: enriches once & delivers 1st drop.
  fakeNow += 65_000;
  adapter.nextListings = async () => [makeCard("101", "iPhone 15 Pro", "45 000 ₽")];
  await orchestrator.dispatchDueSearches();
  await queue.drain();
  assert.equal(sentPayloads.length, 1);
  assert.deepEqual(adapter.detailCalls, ["101"]);
  assert.equal(sentPayloads[0]!.eventType, "price_drop");
  assert.equal(sentPayloads[0]!.priceDrop?.dropCount, 1);
  assert.equal(sentPayloads[0]!.priceDrop?.previousPrice, "50 000 ₽");
  assert.equal(sentPayloads[0]!.priceDrop?.dropPercent, 10);
  assert.equal(sentPayloads[0]!.listing.seller, "Продавец 101");

  // 3. Price swings 45 000 -> 48 000 -> 45 000 ₽: 0 false drop notifications.
  fakeNow += 65_000;
  adapter.nextListings = async () => [makeCard("101", "iPhone 15 Pro", "48 000 ₽")];
  await orchestrator.dispatchDueSearches();
  await queue.drain();
  fakeNow += 65_000;
  adapter.nextListings = async () => [makeCard("101", "iPhone 15 Pro", "45 000 ₽")];
  await orchestrator.dispatchDueSearches();
  await queue.drain();
  assert.equal(sentPayloads.length, 1);

  // 4. Second drop 45 000 -> 40 000 ₽ within 12h: skips re-fetchDetails AND skips clone false-positive!
  fakeNow += 65_000;
  adapter.nextListings = async () => [makeCard("101", "iPhone 15 Pro", "40 000 ₽")];
  await orchestrator.dispatchDueSearches();
  await queue.drain();
  assert.equal(sentPayloads.length, 2);
  assert.deepEqual(adapter.detailCalls, ["101"]);
  assert.equal(sentPayloads[1]!.eventType, "price_drop");
  assert.equal(sentPayloads[1]!.priceDrop?.dropCount, 2);
  assert.equal(sentPayloads[1]!.priceDrop?.previousPrice, "45 000 ₽");
  assert.equal(sentPayloads[1]!.listing.seller, "Продавец 101");
  assert.equal(sentPayloads[1]!.listing.description, "Оригинал, полный комплект");

  // 5. Brand-new item 202 arrives as "new", then drops 10 minutes later: delivered, not clone-skipped.
  fakeNow += 65_000;
  adapter.nextListings = async () => [
    makeCard("202", "MacBook Air M2", "80 000 ₽"),
    makeCard("101", "iPhone 15 Pro", "40 000 ₽"),
  ];
  await orchestrator.dispatchDueSearches();
  await queue.drain();
  assert.equal(sentPayloads.length, 3);
  assert.equal(sentPayloads[2]!.eventType, "new");
  assert.deepEqual(adapter.detailCalls, ["101", "202"]);

  fakeNow += 10 * 60_000;
  // Wait: >4*60s = 240s would trigger staleRebaselineSec! Keep under stale threshold (e.g. 2 polls of 65s).
  // Wait: let's test the 10-min drop in two normal polls or check rebaseline next.
  // First verify stale rebaseline suppresses drops after > 4 * intervalSec downtime!
  adapter.nextListings = async () => [
    makeCard("202", "MacBook Air M2", "72 000 ₽"),
    makeCard("101", "iPhone 15 Pro", "40 000 ₽"),
  ];
  await orchestrator.dispatchDueSearches();
  await queue.drain();
  // Downtime triggered quiet rebaseline -> 0 notifications, price silently updated to 72 000 ₽.
  assert.equal(sentPayloads.length, 3);

  // Next poll 65s later: drop 72 000 -> 68 000 ₽ on 202 (within 12h of "new" at sentPayloads[2]) delivers!
  fakeNow += 65_000;
  adapter.nextListings = async () => [
    makeCard("202", "MacBook Air M2", "68 000 ₽"),
    makeCard("101", "iPhone 15 Pro", "40 000 ₽"),
  ];
  await orchestrator.dispatchDueSearches();
  await queue.drain();
  assert.equal(sentPayloads.length, 4);
  assert.equal(sentPayloads[3]!.eventType, "price_drop");
  assert.equal(sentPayloads[3]!.listing.externalId, "202");
  assert.equal(sentPayloads[3]!.priceDrop?.previousPrice, "72 000 ₽");
  assert.equal(sentPayloads[3]!.priceDrop?.dropCount, 1);
  assert.deepEqual(adapter.detailCalls, ["101", "202"]);

  await storage.close();
});

test("SqliteStorage safely migrates legacy seen_listings and delivery_jobs schemas and supports subsequent price_drop", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "avitoparser-migrate-"));
  const dbPath = path.join(tmpDir, "legacy.sqlite3");

  try {
    const legacyDb = new DatabaseSync(dbPath);
    legacyDb.exec(`
      PRAGMA foreign_keys = ON;
      CREATE TABLE users (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        telegram_user_id INTEGER UNIQUE NOT NULL,
        username TEXT,
        plan TEXT NOT NULL DEFAULT 'free',
        max_searches INTEGER NOT NULL DEFAULT 10,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE telegram_chats (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        chat_id INTEGER UNIQUE NOT NULL,
        title TEXT,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE searches (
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
      CREATE TABLE subscriptions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        chat_id INTEGER NOT NULL REFERENCES telegram_chats(chat_id) ON DELETE CASCADE,
        search_id INTEGER NOT NULL REFERENCES searches(id) ON DELETE CASCADE,
        label TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1,
        priority INTEGER NOT NULL DEFAULT 10,
        created_at INTEGER NOT NULL,
        UNIQUE (chat_id, search_id)
      );
      CREATE TABLE seen_listings (
        search_id INTEGER NOT NULL REFERENCES searches(id) ON DELETE CASCADE,
        external_id TEXT NOT NULL,
        first_seen_at INTEGER NOT NULL,
        PRIMARY KEY (search_id, external_id)
      );
      CREATE TABLE listings (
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
        photo_urls TEXT NOT NULL DEFAULT '[]',
        created_at INTEGER NOT NULL,
        UNIQUE (platform, external_id)
      );
      CREATE TABLE delivery_jobs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        subscription_id INTEGER NOT NULL REFERENCES subscriptions(id) ON DELETE CASCADE,
        chat_id INTEGER NOT NULL,
        listing_id INTEGER NOT NULL REFERENCES listings(id) ON DELETE CASCADE,
        status TEXT NOT NULL DEFAULT 'pending',
        telegram_message_id INTEGER,
        has_photo INTEGER NOT NULL DEFAULT 0,
        attempts INTEGER NOT NULL DEFAULT 0,
        next_attempt_at INTEGER NOT NULL,
        last_error TEXT,
        created_at INTEGER NOT NULL,
        sent_at INTEGER,
        UNIQUE (chat_id, listing_id)
      );
    `);

    const now = 1_700_000_000_000;
    legacyDb.prepare("INSERT INTO users (telegram_user_id, created_at) VALUES (1, ?)").run(now);
    legacyDb.prepare("INSERT INTO telegram_chats (user_id, chat_id, created_at) VALUES (1, 777, ?)").run(now);
    legacyDb
      .prepare(
        "INSERT INTO searches (platform, canonical_url, raw_url, interval_sec, next_run_at, initialized_at, created_at) VALUES ('avito', 'https://www.avito.ru/all/telefony', 'https://www.avito.ru/all/telefony', 60, ?, ?, ?)",
      )
      .run(now, now, now);
    legacyDb
      .prepare("INSERT INTO subscriptions (user_id, chat_id, search_id, label, created_at) VALUES (1, 777, 1, 'Тест', ?)")
      .run(now);
    legacyDb
      .prepare("INSERT INTO seen_listings (search_id, external_id, first_seen_at) VALUES (1, 'item-legacy', ?)")
      .run(now);
    legacyDb
      .prepare(
        "INSERT INTO listings (platform, external_id, url, title, price, seller, created_at) VALUES ('avito', 'item-legacy', 'https://www.avito.ru/item_1', 'Legacy Phone', '30 000 ₽', 'Старый продавец', ?)",
      )
      .run(now);
    legacyDb
      .prepare(
        "INSERT INTO delivery_jobs (subscription_id, chat_id, listing_id, status, telegram_message_id, next_attempt_at, created_at, sent_at) VALUES (1, 777, 1, 'sent', 42, ?, ?, ?)",
      )
      .run(now, now, now);
    legacyDb.close();

    // Open with SqliteStorage -> triggers safe migration.
    let fakeNow = now + 60_000;
    const storage = new SqliteStorage(dbPath, () => fakeNow);

    // 1st poll after migration on legacy item without stored price -> silently captures 30 000 ₽.
    const firstDiff = await storage.recordPollResult({
      searchId: 1,
      nowMs: fakeNow,
      listings: [makeCard("item-legacy", "Legacy Phone", "30 000 ₽")],
      nextRunAtMs: fakeNow + 60_000,
      failures: 0,
      lastError: null,
    });
    assert.equal(firstDiff.priceDropListings.length, 0);
    assert.equal(firstDiff.enqueuedJobs.length, 0);

    // 2nd poll: price drops to 26 000 ₽ -> creates a second delivery_jobs row for same (chat_id, listing_id)!
    fakeNow += 60_000;
    const dropDiff = await storage.recordPollResult({
      searchId: 1,
      nowMs: fakeNow,
      listings: [makeCard("item-legacy", "Legacy Phone", "26 000 ₽")],
      nextRunAtMs: fakeNow + 60_000,
      failures: 0,
      lastError: null,
    });
    assert.equal(dropDiff.priceDropListings.length, 1);
    assert.equal(dropDiff.enqueuedJobs.length, 1);
    assert.equal(dropDiff.enqueuedJobs[0]!.eventType, "price_drop");
    assert.equal(dropDiff.enqueuedJobs[0]!.priceDrop?.previousPrice, "30 000 ₽");
    assert.equal(dropDiff.enqueuedJobs[0]!.listing.seller, "Старый продавец");

    const pending = await storage.listPendingDeliveries(fakeNow, 10);
    assert.equal(pending.length, 1);
    assert.equal(pending[0]!.eventType, "price_drop");
    assert.equal(pending[0]!.priceDrop?.previousPriceAmount, 30_000);
    assert.equal(pending[0]!.priceDrop?.currentPriceAmount, 26_000);

    await storage.close();
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});
