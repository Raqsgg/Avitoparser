import assert from "node:assert/strict";
import test from "node:test";

import { AdapterRegistry } from "../src/adapters/registry.js";
import { TelegramDeliveryWorker } from "../src/core/delivery.js";
import { MonitorOrchestrator, ProxyPool, resolvePollingProfile } from "../src/core/scheduler.js";
import { canonicalizeSearchUrl } from "../src/domain/canonicalize.js";
import { AdapterError, AdapterRateLimitError, type NormalizedListing, type PlatformId } from "../src/domain/types.js";
import { InMemoryQueue } from "../src/infra/local/memory-queue.js";
import { SqliteStorage } from "../src/infra/local/sqlite-storage.js";
import type { AdapterFetchOptions, PlatformAdapter } from "../src/ports/adapter.js";

function makeListing(platform: PlatformId, id: string, title: string): NormalizedListing {
  return {
    platform,
    externalId: id,
    url: `https://www.${platform}.ru/item_${id}`,
    title,
    price: "15 000 ₽",
    location: "Москва",
    seller: "Тест",
    rating: "5,0",
    reviews: "10 отзывов",
    description: "Описание",
    photoUrls: [],
  };
}

class FakeAdapter implements PlatformAdapter {
  readonly defaultIntervalSec = 120;
  calls: Array<{ url: string; proxyUrl: string | undefined }> = [];
  nextResult: (opts?: AdapterFetchOptions) => Promise<NormalizedListing[]> = async () => [];

  constructor(readonly platform: PlatformId) {}

  canHandleUrl(url: string): boolean {
    return url.includes(`${this.platform}.ru`);
  }

  canonicalizeUrl(url: string): string {
    return canonicalizeSearchUrl(url).canonicalUrl;
  }

  async fetchListings(searchUrl: string, options?: AdapterFetchOptions): Promise<NormalizedListing[]> {
    this.calls.push({ url: searchUrl, proxyUrl: options?.proxyUrl });
    return this.nextResult(options);
  }
}

test("shared searches deduplicate across users, skip baseline spam, and deliver diffs", async () => {
  let fakeNow = 1_700_000_000_000;
  const storage = new SqliteStorage(":memory:", () => fakeNow);
  const queue = new InMemoryQueue();
  const avito = new FakeAdapter("avito");
  const registry = new AdapterRegistry([avito]);
  const orchestrator = new MonitorOrchestrator(storage, queue, registry, { now: () => fakeNow });

  const delivered: Array<{ chatId: number; externalId: string }> = [];
  const deliveryWorker = new TelegramDeliveryWorker(
    storage,
    async (payload) => {
      delivered.push({ chatId: payload.chatId, externalId: payload.listing.externalId });
      return { messageId: delivered.length, hasPhoto: false };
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

  // Two users subscribe to the same Avito phone search with different query order / UTM tags.
  const first = canonicalizeSearchUrl("https://m.avito.ru/all/telefony?s=104&cd=1&utm_source=bot");
  const second = canonicalizeSearchUrl("https://www.avito.ru/all/telefony?cd=1&s=104");
  const sub1 = await storage.ensureSubscription({
    telegramUserId: 1,
    chatId: 101,
    platform: first.platform,
    canonicalUrl: first.canonicalUrl,
    rawUrl: first.canonicalUrl,
    label: "Телефоны (А)",
  });
  const sub2 = await storage.ensureSubscription({
    telegramUserId: 2,
    chatId: 202,
    platform: second.platform,
    canonicalUrl: second.canonicalUrl,
    rawUrl: second.canonicalUrl,
    label: "Телефоны (Б)",
  });
  assert.equal(sub1.searchId, sub2.searchId);

  // First poll = baseline: sees 2 items, sends 0 notifications.
  avito.nextResult = async () => [makeListing("avito", "1", "iPhone 13"), makeListing("avito", "2", "Pixel 8")];
  assert.equal(await orchestrator.dispatchDueSearches(), 1);
  await queue.drain();
  assert.equal(avito.calls.length, 1);
  assert.equal(delivered.length, 0);

  // Second poll after interval: 1 new listing -> checked ONCE, delivered to BOTH chats!
  fakeNow += 121_000;
  avito.nextResult = async () => [
    makeListing("avito", "3", "Nothing Phone 2"),
    makeListing("avito", "2", "Pixel 8"),
  ];
  assert.equal(await orchestrator.dispatchDueSearches(), 1);
  await queue.drain();

  assert.equal(avito.calls.length, 2);
  assert.deepEqual(
    delivered.sort((a, b) => a.chatId - b.chatId),
    [
      { chatId: 101, externalId: "3" },
      { chatId: 202, externalId: "3" },
    ],
  );

  await queue.close();
  await storage.close();
});

test("proxy rotation recovers from HTTP 439 and platform cooldown isolates CIAN from Avito", async () => {
  let fakeNow = 1_700_000_000_000;
  const storage = new SqliteStorage(":memory:", () => fakeNow);
  const queue = new InMemoryQueue();
  const avito = new FakeAdapter("avito");
  const cian = new FakeAdapter("cian");
  const registry = new AdapterRegistry([avito, cian]);

  const orchestrator = new MonitorOrchestrator(storage, queue, registry, {
    proxies: ["http://p1:8080", "http://p2:8080"],
    now: () => fakeNow,
  });

  const sAvito = await storage.ensureSubscription({
    telegramUserId: 1,
    chatId: 101,
    platform: "avito",
    canonicalUrl: "https://www.avito.ru/all/telefony",
    rawUrl: "https://www.avito.ru/all/telefony",
    label: "Avito",
  });
  const sCian = await storage.ensureSubscription({
    telegramUserId: 1,
    chatId: 101,
    platform: "cian",
    canonicalUrl: "https://www.cian.ru/cat.php",
    rawUrl: "https://www.cian.ru/cat.php",
    label: "CIAN",
  });

  // Case 1: proxy 1 hits 439, rotates immediately to proxy 2 and succeeds.
  avito.nextResult = async (opts) => {
    if (opts?.proxyUrl === "http://p1:8080") {
      throw new AdapterRateLimitError("HTTP 439", 439, 120);
    }
    return [makeListing("avito", "10", "RTX 6800 XT")];
  };
  const r1 = await orchestrator.executeSearchJob({ searchId: sAvito.searchId, platform: "avito" });
  assert.equal(r1.error, undefined);
  assert.equal(r1.totalFound, 1);
  assert.equal(await storage.getPlatformCooldown("avito"), 0);

  // Case 2: all proxies hit 439 -> Avito enters cooldown, CIAN still dispatches & runs normally!
  fakeNow += 125_000;
  avito.nextResult = async () => {
    throw new AdapterRateLimitError("HTTP 439", 439, 120);
  };
  cian.nextResult = async () => [makeListing("cian", "77", "2-комн. квартира")];

  const r2 = await orchestrator.executeSearchJob({ searchId: sAvito.searchId, platform: "avito" });
  assert.equal(r2.rateLimited, true);
  assert.ok((await storage.getPlatformCooldown("avito")) > fakeNow);

  const dueDispatched = await orchestrator.dispatchDueSearches();
  // Only CIAN should be dispatched while Avito is in cooldown.
  assert.equal(dueDispatched, 1);
  const rCian = await orchestrator.executeSearchJob({ searchId: sCian.searchId, platform: "cian" });
  assert.equal(rCian.totalFound, 1);

  await queue.close();
  await storage.close();
});

test("per-chat delivery rate-limit on Chat A does not block Chat B", async () => {
  let fakeNow = 1_700_000_000_000;
  const storage = new SqliteStorage(":memory:", () => fakeNow);
  const subA = await storage.ensureSubscription({
    telegramUserId: 1,
    chatId: 101,
    platform: "avito",
    canonicalUrl: "https://www.avito.ru/all/telefony",
    rawUrl: "https://www.avito.ru/all/telefony",
    label: "Телефоны",
  });
  const subB = await storage.ensureSubscription({
    telegramUserId: 2,
    chatId: 202,
    platform: "avito",
    canonicalUrl: "https://www.avito.ru/all/telefony",
    rawUrl: "https://www.avito.ru/all/telefony",
    label: "Телефоны",
  });
  await storage.recordPollResult({
    searchId: subA.searchId,
    nowMs: fakeNow,
    listings: [],
    nextRunAtMs: fakeNow + 120_000,
    failures: 0,
    lastError: null,
  });
  const diff = await storage.recordPollResult({
    searchId: subA.searchId,
    nowMs: fakeNow + 120_000,
    listings: [makeListing("avito", "99", "RTX 6800 XT")],
    nextRunAtMs: fakeNow + 240_000,
    failures: 0,
    lastError: null,
  });
  assert.equal(diff.enqueuedJobs.length, 2);

  const delivered: number[] = [];
  const worker = new TelegramDeliveryWorker(
    storage,
    async (payload) => {
      if (payload.chatId === 101) {
        const { TelegramDeliveryError } = await import("../src/core/delivery.js");
        throw new TelegramDeliveryError("Too Many Requests", 30);
      }
      delivered.push(payload.chatId);
      return { messageId: 1, hasPhoto: false };
    },
    1_100,
    () => fakeNow,
  );

  const jobA = diff.enqueuedJobs.find((j) => j.chatId === subA.subscriptionId ? false : j.chatId === 101)!;
  const jobB = diff.enqueuedJobs.find((j) => j.chatId === 202)!;
  assert.ok(subB.subscriptionId > 0);

  await assert.rejects(() => worker.handle(jobA));
  await worker.handle(jobB);
  assert.deepEqual(delivered, [202]);

  await storage.close();
});

test("orchestrator enriches new listings once (skipping baseline) and tolerates detail fetch failure", async () => {
  let fakeNow = 1_700_000_000_000;
  const storage = new SqliteStorage(":memory:", () => fakeNow);
  const queue = new InMemoryQueue();
  const detailCalls: string[] = [];

  const avito: PlatformAdapter = {
    platform: "avito",
    defaultIntervalSec: 120,
    canHandleUrl: (url) => url.includes("avito.ru"),
    canonicalizeUrl: (url) => canonicalizeSearchUrl(url).canonicalUrl,
    fetchListings: async () =>
      fakeNow === 1_700_000_000_000
        ? [makeListing("avito", "1", "Baseline GPU")]
        : [
            makeListing("avito", "1", "Baseline GPU"),
            makeListing("avito", "2", "RX 6800 XT"),
            makeListing("avito", "3", "Fallback GPU"),
          ],
    fetchDetails: async (_url, externalId) => {
      detailCalls.push(externalId);
      if (externalId === "3") {
        throw new Error("Transient detail failure");
      }
      return {
        condition: "Б/у",
        seller: "",
        rating: "4,9",
        reviews: "57 отзывов",
        completed: "52 завершённых объявления",
        photoUrls: ["https://img.avito.st/1.jpg", "https://img.avito.st/2.jpg"],
      };
    },
  };

  const registry = new AdapterRegistry([avito]);
  const orchestrator = new MonitorOrchestrator(storage, queue, registry, { now: () => fakeNow });

  const delivered: NormalizedListing[] = [];
  const worker = new TelegramDeliveryWorker(
    storage,
    async (payload) => {
      delivered.push(payload.listing);
      return { messageId: delivered.length, hasPhoto: true };
    },
    0,
    () => fakeNow,
  );

  await queue.startSearchWorker(async (job) => {
    await orchestrator.executeSearchJob(job);
  });
  await queue.startDeliveryWorker(async (job) => {
    await worker.handle(job);
  });

  const sub1 = await storage.ensureSubscription({
    telegramUserId: 1,
    chatId: 101,
    platform: "avito",
    canonicalUrl: "https://www.avito.ru/all?q=rx+6800+xt",
    rawUrl: "https://www.avito.ru/all?q=rx+6800+xt",
    label: "rx 6800 xt",
  });
  await storage.ensureSubscription({
    telegramUserId: 2,
    chatId: 202,
    platform: "avito",
    canonicalUrl: "https://www.avito.ru/all?q=rx+6800+xt",
    rawUrl: "https://www.avito.ru/all?q=rx+6800+xt",
    label: "видеокарты",
  });

  // Baseline: zero detail fetches, zero deliveries.
  await orchestrator.dispatchDueSearches();
  await queue.drain();
  assert.deepEqual(detailCalls, []);
  assert.equal(delivered.length, 0);

  // New poll: details fetched once per unique new item, shared across both subscribers, fallback on error.
  fakeNow += 121_000;
  await orchestrator.dispatchDueSearches();
  await queue.drain();

  assert.deepEqual(detailCalls, ["2", "3"]);
  assert.equal(delivered.length, 4);
  const enriched = delivered.filter((d) => d.externalId === "2");
  assert.equal(enriched.length, 2);
  assert.equal(enriched[0]!.condition, "Б/у");
  assert.equal(enriched[0]!.completed, "52 завершённых объявления");
  assert.deepEqual(enriched[0]!.photoUrls, ["https://img.avito.st/1.jpg", "https://img.avito.st/2.jpg"]);

  const fallback = delivered.filter((d) => d.externalId === "3");
  assert.equal(fallback.length, 2);
  assert.equal(fallback[0]!.condition, undefined);

  // Subscription listing & deletion cleanup.
  const chat1Subs = await storage.listChatSubscriptions(101);
  assert.equal(chat1Subs.length, 1);
  assert.equal(await storage.deleteChatSubscription(101, sub1.subscriptionId), true);
  assert.equal(await storage.deleteChatSubscription(101, sub1.subscriptionId), false);
  // Shared search remains alive for chat 202.
  assert.ok(await storage.getSearchById(sub1.searchId));

  const chat2Subs = await storage.listChatSubscriptions(202);
  assert.equal(await storage.deleteChatSubscription(202, chat2Subs[0]!.subscriptionId), true);
  assert.equal(await storage.getSearchById(sub1.searchId), null);

  await queue.close();
  await storage.close();
});

test("held deliveries cannot be dispatched un-enriched and double-enqueue never delivers twice", async () => {
  let fakeNow = 1_700_000_000_000;
  const storage = new SqliteStorage(":memory:", () => fakeNow);
  const queue = new InMemoryQueue();
  let duringEnrichmentPendingCount = -1;

  let orchestrator!: MonitorOrchestrator;
  const avito: PlatformAdapter = {
    platform: "avito",
    defaultIntervalSec: 120,
    canHandleUrl: (url) => url.includes("avito.ru"),
    canonicalizeUrl: (url) => canonicalizeSearchUrl(url).canonicalUrl,
    fetchListings: async () =>
      fakeNow === 1_700_000_000_000
        ? [makeListing("avito", "1", "Baseline")]
        : [
            makeListing("avito", "1", "Baseline"),
            {
              ...makeListing("avito", "200", "Samsung S25 Ultra"),
              seller: "",
              condition: undefined,
              description: "",
              photoUrls: ["https://img.avito.st/thumb-208.jpg"],
            },
          ],
    fetchDetails: async () => {
      // Simulate a 15s tick firing dispatchPendingDeliveries() mid-enrichment.
      fakeNow += 15_000;
      duringEnrichmentPendingCount = await orchestrator.dispatchPendingDeliveries(20);
      return {
        seller: "SNAT Store",
        condition: "Отличное",
        description: "Полное описание товара",
        photoUrls: ["https://img.avito.st/full-1280.jpg"],
      };
    },
  };

  orchestrator = new MonitorOrchestrator(storage, queue, new AdapterRegistry([avito]), {
    now: () => fakeNow,
  });

  const sentPayloads: Array<{ externalId: string; seller: string; photoUrls: string[] }> = [];
  const worker = new TelegramDeliveryWorker(
    storage,
    async (payload) => {
      sentPayloads.push({
        externalId: payload.listing.externalId,
        seller: payload.listing.seller,
        photoUrls: payload.listing.photoUrls,
      });
      return { messageId: sentPayloads.length, hasPhoto: true };
    },
    0,
    () => fakeNow,
  );

  await queue.startSearchWorker(async (job) => {
    await orchestrator.executeSearchJob(job);
  });
  await queue.startDeliveryWorker(async (job) => {
    await worker.handle(job);
  });

  await storage.ensureSubscription({
    telegramUserId: 1,
    chatId: 101,
    platform: "avito",
    canonicalUrl: "https://www.avito.ru/all/telefony",
    rawUrl: "https://www.avito.ru/all/telefony",
    label: "mobile",
  });

  await orchestrator.dispatchDueSearches();
  await queue.drain();

  fakeNow += 121_000;
  await orchestrator.dispatchDueSearches();
  await queue.drain();

  assert.equal(duringEnrichmentPendingCount, 0);
  assert.equal(sentPayloads.length, 1);
  assert.equal(sentPayloads[0]!.seller, "SNAT Store");
  assert.deepEqual(sentPayloads[0]!.photoUrls, ["https://img.avito.st/full-1280.jpg"]);

  // Extra dispatches / direct worker replays must never send the same job twice.
  assert.equal(await orchestrator.dispatchPendingDeliveries(20), 0);
  const pendingRows = await storage.claimDeliveryJob(1, fakeNow);
  assert.equal(pendingRows, null);
  assert.equal(sentPayloads.length, 1);

  await queue.close();
  await storage.close();
});

test("enrichNewListings rotates away from rate-limited proxy onto healthy proxies", async () => {
  let fakeNow = 1_700_000_000_000;
  const storage = new SqliteStorage(":memory:", () => fakeNow);
  const queue = new InMemoryQueue();
  const detailCalls: Array<{ id: string; proxy: string | undefined }> = [];

  const avito: PlatformAdapter = {
    platform: "avito",
    defaultIntervalSec: 120,
    canHandleUrl: (url) => url.includes("avito.ru"),
    canonicalizeUrl: (url) => canonicalizeSearchUrl(url).canonicalUrl,
    fetchListings: async () =>
      fakeNow === 1_700_000_000_000
        ? [makeListing("avito", "1", "Baseline")]
        : [
            makeListing("avito", "1", "Baseline"),
            makeListing("avito", "11", "Phone A"),
            makeListing("avito", "12", "Phone B"),
            makeListing("avito", "13", "Phone C"),
          ],
    fetchDetails: async (_url, externalId, opts) => {
      detailCalls.push({ id: externalId, proxy: opts?.proxyUrl });
      if (opts?.proxyUrl === "http://p2:8080") {
        throw new AdapterRateLimitError("HTTP 429", 429, 120);
      }
      return {
        condition: "Новое",
        seller: `Seller-${externalId}`,
        photoUrls: [`https://img.avito.st/hd-${externalId}.jpg`],
      };
    },
  };

  const orchestrator = new MonitorOrchestrator(storage, queue, new AdapterRegistry([avito]), {
    proxies: ["http://p1:8080", "http://p2:8080", "http://p3:8080"],
    now: () => fakeNow,
  });

  const delivered: string[] = [];
  const worker = new TelegramDeliveryWorker(
    storage,
    async (payload) => {
      delivered.push(`${payload.listing.externalId}:${payload.listing.seller}:${payload.listing.condition ?? ""}`);
      return { messageId: delivered.length, hasPhoto: false };
    },
    0,
    () => fakeNow,
  );

  await queue.startSearchWorker(async (job) => {
    await orchestrator.executeSearchJob(job);
  });
  await queue.startDeliveryWorker(async (job) => {
    await worker.handle(job);
  });

  await storage.ensureSubscription({
    telegramUserId: 1,
    chatId: 101,
    platform: "avito",
    canonicalUrl: "https://www.avito.ru/all/telefony",
    rawUrl: "https://www.avito.ru/all/telefony",
    label: "mobile",
  });

  await orchestrator.dispatchDueSearches();
  await queue.drain();

  fakeNow += 121_000;
  await orchestrator.dispatchDueSearches();
  await queue.drain();

  assert.equal(delivered.length, 3);
  assert.deepEqual(delivered.slice().sort(), ["11:Seller-11:Новое", "12:Seller-12:Новое", "13:Seller-13:Новое"]);
  assert.equal(detailCalls.filter((c) => c.proxy === "http://p2:8080").length, 1);

  await queue.close();
  await storage.close();
});

test("TelegramDeliveryWorker skips duplicate multi-city clones while preserving distinct sellers", async () => {
  let fakeNow = 1_700_000_000_000;
  const storage = new SqliteStorage(":memory:", () => fakeNow);
  const queue = new InMemoryQueue();
  const longDesc = "Оригинальный телефон без сколов и трещин, полный комплект, любые проверки на месте при встрече.";

  const avito: PlatformAdapter = {
    platform: "avito",
    defaultIntervalSec: 120,
    canHandleUrl: (url) => url.includes("avito.ru"),
    canonicalizeUrl: (url) => canonicalizeSearchUrl(url).canonicalUrl,
    fetchListings: async () =>
      fakeNow === 1_700_000_000_000
        ? []
        : [
            { ...makeListing("avito", "501", "iPhone 17, 256 ГБ"), price: "73 990 ₽", seller: "Константин" },
            { ...makeListing("avito", "502", "iPhone 17, 256 ГБ"), price: "73\u00a0990 ₽", seller: "Константин" },
            { ...makeListing("avito", "503", "iPhone 17, 256 ГБ"), price: "73 990 ₽", seller: "Анна" },
            { ...makeListing("avito", "504", "Pixel 9"), price: "45 000 ₽", seller: "", description: longDesc },
            { ...makeListing("avito", "505", "Pixel 9"), price: "45 000 ₽", seller: "", description: longDesc },
          ],
  };

  const orchestrator = new MonitorOrchestrator(storage, queue, new AdapterRegistry([avito]), {
    now: () => fakeNow,
  });

  const sentIds: string[] = [];
  const worker = new TelegramDeliveryWorker(
    storage,
    async (payload) => {
      sentIds.push(payload.listing.externalId);
      return { messageId: sentIds.length, hasPhoto: false };
    },
    0,
    () => fakeNow,
  );

  await queue.startSearchWorker(async (job) => {
    await orchestrator.executeSearchJob(job);
  });
  await queue.startDeliveryWorker(async (job) => {
    await worker.handle(job);
  });

  await storage.ensureSubscription({
    telegramUserId: 1,
    chatId: 101,
    platform: "avito",
    canonicalUrl: "https://www.avito.ru/all/telefony",
    rawUrl: "https://www.avito.ru/all/telefony",
    label: "mobile",
  });

  await orchestrator.dispatchDueSearches();
  await queue.drain();

  fakeNow += 121_000;
  await orchestrator.dispatchDueSearches();
  await queue.drain();

  assert.deepEqual(sentIds, ["501", "503", "504"]);

  await queue.close();
  await storage.close();
});

test("enrichNewListings prioritizes unique items, skips flood clones before exhausting detail budget, and streams immediately", async () => {
  let fakeNow = 1_700_000_000_000;
  const storage = new SqliteStorage(":memory:", () => fakeNow);
  const queue = new InMemoryQueue();
  const fetchedIds: string[] = [];

  const floodAds = Array.from({ length: 8 }, (_, idx) => ({
    ...makeListing("avito", `70${idx}`, "Nvidia RTX PRO 6000"),
    price: "1 820 000 ₽",
    seller: "",
    description: "",
  }));

  const avito: PlatformAdapter = {
    platform: "avito",
    defaultIntervalSec: 120,
    canHandleUrl: (url) => url.includes("avito.ru"),
    canonicalizeUrl: (url) => canonicalizeSearchUrl(url).canonicalUrl,
    fetchListings: async () =>
      fakeNow === 1_700_000_000_000
        ? []
        : [
            ...floodAds,
            {
              ...makeListing("avito", "899", "Видеокарта rx580 8gb"),
              price: "2 500 ₽",
              seller: "",
              description: "",
            },
          ],
    fetchDetails: async (_url, externalId) => {
      fetchedIds.push(externalId);
      if (externalId === "899") {
        return { seller: "mister X", condition: "Б/у", description: "Карта ok" };
      }
      return { seller: "Chip Deal", condition: "Новое", description: "В наличии 8 штук" };
    },
  };

  // Small maxDetailsPerPoll=4 would fail without unique-first priority & flood skip!
  const orchestrator = new MonitorOrchestrator(storage, queue, new AdapterRegistry([avito]), {
    maxDetailsPerPoll: 4,
    now: () => fakeNow,
  });

  const sent: Array<{ id: string; seller: string; condition: string | undefined }> = [];
  const worker = new TelegramDeliveryWorker(
    storage,
    async (payload) => {
      sent.push({
        id: payload.listing.externalId,
        seller: payload.listing.seller,
        condition: payload.listing.condition,
      });
      return { messageId: sent.length, hasPhoto: false };
    },
    0,
    () => fakeNow,
  );

  await queue.startSearchWorker(async (job) => {
    await orchestrator.executeSearchJob(job);
  });
  await queue.startDeliveryWorker(async (job) => {
    await worker.handle(job);
  });

  const sub = await storage.ensureSubscription({
    telegramUserId: 1,
    chatId: 101,
    platform: "avito",
    canonicalUrl: "https://www.avito.ru/all/tovary_dlya_kompyutera/videokarty",
    rawUrl: "https://www.avito.ru/all/tovary_dlya_kompyutera/videokarty",
    label: "videokarty",
  });

  await orchestrator.dispatchDueSearches();
  await queue.drain();

  fakeNow += 121_000;
  await orchestrator.dispatchDueSearches();
  await queue.drain();

  // Unique rx580 (899) was prioritized ahead of flood copies, enriched as mister X,
  // and all overflowing flood clones (702..707) were skipped cleanly without hitting Telegram!
  assert.ok(fetchedIds.includes("899"));
  assert.ok(fetchedIds.length <= 4);
  assert.deepEqual(sent, [
    { id: "700", seller: "Chip Deal", condition: "Новое" },
    { id: "899", seller: "mister X", condition: "Б/у" },
  ]);

  await storage.syncSearchIntervals("avito", 40, fakeNow);
  assert.equal((await storage.getSearchById(sub.searchId))?.intervalSec, 40);

  await queue.close();
  await storage.close();
});

test("resolvePollingProfile tunes intervals and detail budgets for 0, 1, 2, 3+ proxies and respects explicit overrides", () => {
  assert.deepEqual(resolvePollingProfile(0), { pollIntervalSec: 45, maxDetailsPerPoll: 6 });
  assert.deepEqual(resolvePollingProfile(1), { pollIntervalSec: 45, maxDetailsPerPoll: 6 });
  assert.deepEqual(resolvePollingProfile(2), { pollIntervalSec: 38, maxDetailsPerPoll: 6 });
  assert.deepEqual(resolvePollingProfile(3), { pollIntervalSec: 25, maxDetailsPerPoll: 9 });
  assert.deepEqual(resolvePollingProfile(5), { pollIntervalSec: 15, maxDetailsPerPoll: 15 });
  assert.deepEqual(resolvePollingProfile(3, 10, 30), { pollIntervalSec: 10, maxDetailsPerPoll: 30 });
  assert.deepEqual(resolvePollingProfile(0, 2, 0), { pollIntervalSec: 5, maxDetailsPerPoll: 6 });
});

test("per-proxy cooldown carries from fetchListings into enrichNewListings and expires cleanly", async () => {
  let fakeNow = 1_700_000_000_000;
  const storage = new SqliteStorage(":memory:", () => fakeNow);
  const queue = new InMemoryQueue();
  const listProxies: Array<string | undefined> = [];
  const detailProxies: Array<string | undefined> = [];
  let pollNum = 0;

  const avito: PlatformAdapter = {
    platform: "avito",
    defaultIntervalSec: 45,
    canHandleUrl: (url) => url.includes("avito.ru"),
    canonicalizeUrl: (url) => canonicalizeSearchUrl(url).canonicalUrl,
    fetchListings: async (_url, opts) => {
      listProxies.push(opts?.proxyUrl);
      if (opts?.proxyUrl === "http://p1:8080" && pollNum <= 2) {
        throw new AdapterRateLimitError("HTTP 429", 429, 90);
      }
      if (pollNum === 0) {
        return [makeListing("avito", "1", "Baseline")];
      }
      return [
        makeListing("avito", "1", "Baseline"),
        makeListing("avito", `${10 + pollNum}`, `Item ${pollNum}`),
      ];
    },
    fetchDetails: async (_url, externalId, opts) => {
      detailProxies.push(opts?.proxyUrl);
      return {
        seller: `Seller-${externalId}`,
        condition: "Б/у",
      };
    },
  };

  const orchestrator = new MonitorOrchestrator(storage, queue, new AdapterRegistry([avito]), {
    proxies: ["http://p1:8080", "http://p2:8080"],
    now: () => fakeNow,
  });

  await storage.ensureSubscription({
    telegramUserId: 1,
    chatId: 101,
    platform: "avito",
    canonicalUrl: "https://www.avito.ru/all/telefony",
    rawUrl: "https://www.avito.ru/all/telefony",
    label: "mobile",
    intervalSec: 25,
  });

  // Baseline: p1 hits 429 (90s cooldown), rotates immediately to p2.
  await orchestrator.executeSearchJob({ searchId: 1, platform: "avito" });
  assert.deepEqual(listProxies, ["http://p1:8080", "http://p2:8080"]);

  // Poll 1 at +30s: p1 is still cooling down, fetchListings uses p2 and enrichNewListings must skip p1.
  fakeNow += 30_000;
  pollNum = 1;
  await orchestrator.executeSearchJob({ searchId: 1, platform: "avito" });
  assert.equal(listProxies.at(-1), "http://p2:8080");
  assert.deepEqual(detailProxies, ["http://p2:8080"]);

  // Poll 2 at +95s from start (>90s cooldown): p1 has recovered and is used again.
  fakeNow += 65_000;
  pollNum = 3;
  await orchestrator.executeSearchJob({ searchId: 1, platform: "avito" });
  assert.equal(listProxies.at(-1), "http://p1:8080");

  await queue.close();
  await storage.close();
});

test("backgroundEnrichment unblocks executeSearchJob immediately and non-rate-limit backoff stays bounded", async () => {
  let fakeNow = 1_700_000_000_000;
  const storage = new SqliteStorage(":memory:", () => fakeNow);
  const queue = new InMemoryQueue();

  let releaseDetails!: () => void;
  const detailsGate = new Promise<void>((resolve) => {
    releaseDetails = resolve;
  });
  let shouldFailListings = false;
  let pollStep = 0;

  const avito: PlatformAdapter = {
    platform: "avito",
    defaultIntervalSec: 45,
    canHandleUrl: (url) => url.includes("avito.ru"),
    canonicalizeUrl: (url) => canonicalizeSearchUrl(url).canonicalUrl,
    fetchListings: async () => {
      if (shouldFailListings) {
        throw new Error("Transient timeout");
      }
      return pollStep === 0
        ? [makeListing("avito", "1", "Baseline")]
        : [
            makeListing("avito", "1", "Baseline"),
            { ...makeListing("avito", "20", "iPhone 15 Pro"), seller: "", description: "" },
          ];
    },
    fetchDetails: async () => {
      await detailsGate;
      return {
        seller: "Fast Seller",
        condition: "Отличное",
        description: "Полный комплект",
      };
    },
  };

  const orchestrator = new MonitorOrchestrator(storage, queue, new AdapterRegistry([avito]), {
    backgroundEnrichment: true,
    now: () => fakeNow,
  });

  const delivered: Array<{ id: string; seller: string }> = [];
  const worker = new TelegramDeliveryWorker(
    storage,
    async (payload) => {
      delivered.push({ id: payload.listing.externalId, seller: payload.listing.seller });
      return { messageId: delivered.length, hasPhoto: false };
    },
    0,
    () => fakeNow,
  );
  await queue.startDeliveryWorker(async (job) => {
    await worker.handle(job);
  });

  const sub = await storage.ensureSubscription({
    telegramUserId: 1,
    chatId: 101,
    platform: "avito",
    canonicalUrl: "https://www.avito.ru/all/telefony",
    rawUrl: "https://www.avito.ru/all/telefony",
    label: "mobile",
    intervalSec: 90,
  });

  await orchestrator.executeSearchJob({ searchId: sub.searchId, platform: "avito" });
  pollStep = 1;
  fakeNow += 91_000;

  const report = await orchestrator.executeSearchJob({ searchId: sub.searchId, platform: "avito" });
  assert.equal(report.newCount, 1);
  // executeSearchJob returned while fetchDetails is still pending, so nothing was prematurely delivered yet.
  assert.equal(delivered.length, 0);

  releaseDetails();
  await orchestrator.drainEnrichments();
  await queue.drain();
  assert.deepEqual(delivered, [{ id: "20", seller: "Fast Seller" }]);

  // Verify non-rate-limit backoff stays capped at 180s even across repeated failures.
  shouldFailListings = true;
  for (let i = 0; i < 4; i += 1) {
    fakeNow += 200_000;
    await orchestrator.executeSearchJob({ searchId: sub.searchId, platform: "avito" });
  }
  const failedSearch = await storage.getSearchById(sub.searchId);
  assert.ok(failedSearch);
  assert.equal(failedSearch.nextRunAt - fakeNow, 180_000);

  await queue.close();
  await storage.close();
});

test("staleRebaselineSec silently re-baselines overdue searches and expireStaleDeliveries skips old pending jobs", async () => {
  let fakeNow = 1_700_000_000_000;
  const storage = new SqliteStorage(":memory:", () => fakeNow);
  const queue = new InMemoryQueue();
  let detailCalls = 0;
  let listingsBatch: NormalizedListing[] = [makeListing("avito", "1", "Baseline Item")];

  const avito: PlatformAdapter = {
    platform: "avito",
    defaultIntervalSec: 25,
    canHandleUrl: (url) => url.includes("avito.ru"),
    canonicalizeUrl: (url) => canonicalizeSearchUrl(url).canonicalUrl,
    fetchListings: async () => listingsBatch,
    fetchDetails: async () => {
      detailCalls += 1;
      return { seller: "Seller", condition: "Б/у" };
    },
  };

  const orchestrator = new MonitorOrchestrator(storage, queue, new AdapterRegistry([avito]), {
    staleRebaselineSec: 180,
    now: () => fakeNow,
  });

  const sentIds: string[] = [];
  const worker = new TelegramDeliveryWorker(
    storage,
    async (payload) => {
      sentIds.push(payload.listing.externalId);
      return { messageId: sentIds.length, hasPhoto: false };
    },
    0,
    () => fakeNow,
  );
  await queue.startDeliveryWorker(async (job) => {
    await worker.handle(job);
  });

  const sub = await storage.ensureSubscription({
    telegramUserId: 1,
    chatId: 101,
    platform: "avito",
    canonicalUrl: "https://www.avito.ru/all/telefony",
    rawUrl: "https://www.avito.ru/all/telefony",
    label: "mobile",
    intervalSec: 25,
  });

  // 1. Initial baseline.
  await orchestrator.executeSearchJob({ searchId: sub.searchId, platform: "avito" });

  // 2. Create one old pending job (+5s) and one fresh pending job (+300s), then prune older than 180s at +350s.
  await storage.recordPollResult({
    searchId: sub.searchId,
    nowMs: fakeNow + 5_000,
    listings: [makeListing("avito", "1", "Baseline Item"), makeListing("avito", "2", "Old Pending")],
    nextRunAtMs: fakeNow + 30_000,
    failures: 0,
    lastError: null,
  });
  await storage.recordPollResult({
    searchId: sub.searchId,
    nowMs: fakeNow + 300_000,
    listings: [makeListing("avito", "1", "Baseline Item"), makeListing("avito", "3", "Fresh Pending")],
    nextRunAtMs: fakeNow + 325_000,
    failures: 0,
    lastError: null,
  });

  fakeNow += 350_000;
  const expiredCount = await storage.expireStaleDeliveries(fakeNow - 180_000, "stale_after_restart");
  assert.equal(expiredCount, 1);
  const pendingAfterPrune = await storage.listPendingDeliveries(fakeNow, 10);
  assert.deepEqual(pendingAfterPrune.map((p) => p.listing.externalId), ["3"]);

  // 3. Simulate a 6-minute downtime -> overdue search triggers silent re-baseline on 10 new listings.
  fakeNow += 400_000;
  listingsBatch = [
    makeListing("avito", "1", "Baseline Item"),
    ...Array.from({ length: 10 }, (_, idx) => makeListing("avito", `10${idx}`, `Downtime Ad ${idx}`)),
  ];
  const rebaselineReport = await orchestrator.executeSearchJob({ searchId: sub.searchId, platform: "avito" });
  assert.equal(rebaselineReport.baseline, true);
  assert.equal(rebaselineReport.newCount, 0);
  assert.equal(rebaselineReport.queuedJobs, 0);
  assert.equal(detailCalls, 0);

  // 4. Next normal poll 25s later delivers only genuinely fresh listings.
  fakeNow += 25_000;
  listingsBatch = [...listingsBatch, makeListing("avito", "999", "Brand New Phone")];
  const normalReport = await orchestrator.executeSearchJob({ searchId: sub.searchId, platform: "avito" });
  await queue.drain();
  assert.equal(normalReport.baseline, false);
  assert.equal(normalReport.newCount, 1);
  assert.equal(detailCalls, 1);
  assert.deepEqual(sentIds, ["999"]);

  await queue.close();
  await storage.close();
});

test("enrichNewListings skips burst_overflow beyond maxDetailsPerPoll and serializes per-search background enrichment", async () => {
  let fakeNow = 1_700_000_000_000;
  const storage = new SqliteStorage(":memory:", () => fakeNow);
  const queue = new InMemoryQueue();
  let pollStep = 0;
  let activeDetails = 0;
  let maxConcurrentDetails = 0;

  const avito: PlatformAdapter = {
    platform: "avito",
    defaultIntervalSec: 25,
    canHandleUrl: (url) => url.includes("avito.ru"),
    canonicalizeUrl: (url) => canonicalizeSearchUrl(url).canonicalUrl,
    fetchListings: async () => {
      if (pollStep === 0) return [makeListing("avito", "1", "Baseline")];
      if (pollStep === 1) {
        return [
          makeListing("avito", "1", "Baseline"),
          ...Array.from({ length: 6 }, (_, i) => ({
            ...makeListing("avito", `20${i}`, `Unique Phone ${i}`),
            seller: "",
            condition: undefined,
            description: "",
          })),
        ];
      }
      return [
        makeListing("avito", "1", "Baseline"),
        { ...makeListing("avito", "300", "Followup Phone"), seller: "", condition: undefined, description: "" },
      ];
    },
    fetchDetails: async (_url, externalId) => {
      activeDetails += 1;
      maxConcurrentDetails = Math.max(maxConcurrentDetails, activeDetails);
      await new Promise((r) => setTimeout(r, 15));
      activeDetails -= 1;
      return {
        seller: `Seller-${externalId}`,
        condition: "Отличное",
        description: `Full details for ${externalId}`,
      };
    },
  };

  const orchestrator = new MonitorOrchestrator(storage, queue, new AdapterRegistry([avito]), {
    maxDetailsPerPoll: 3,
    backgroundEnrichment: true,
    now: () => fakeNow,
  });

  const sent: Array<{ id: string; seller: string }> = [];
  const worker = new TelegramDeliveryWorker(
    storage,
    async (payload) => {
      sent.push({ id: payload.listing.externalId, seller: payload.listing.seller });
      return { messageId: sent.length, hasPhoto: false };
    },
    0,
    () => fakeNow,
  );
  await queue.startDeliveryWorker(async (job) => {
    await worker.handle(job);
  });

  const sub = await storage.ensureSubscription({
    telegramUserId: 1,
    chatId: 101,
    platform: "avito",
    canonicalUrl: "https://www.avito.ru/all/telefony",
    rawUrl: "https://www.avito.ru/all/telefony",
    label: "mobile",
    intervalSec: 25,
  });

  await orchestrator.executeSearchJob({ searchId: sub.searchId, platform: "avito" });

  // Poll 1 finds 6 unique listings while maxDetailsPerPoll=3, and Poll 2 starts immediately after.
  pollStep = 1;
  fakeNow += 26_000;
  await orchestrator.executeSearchJob({ searchId: sub.searchId, platform: "avito" });

  pollStep = 2;
  fakeNow += 26_000;
  await orchestrator.executeSearchJob({ searchId: sub.searchId, platform: "avito" });

  await orchestrator.drainEnrichments();
  await queue.drain();

  // Only the 3 enriched listings from Poll 1 + 1 from Poll 2 are sent; 3 raw overflow listings are skipped.
  assert.equal(maxConcurrentDetails, 1);
  assert.equal(sent.length, 4);
  assert.ok(sent.every((item) => item.seller.startsWith("Seller-")));
  assert.equal((await storage.listPendingDeliveries(fakeNow + 1_000_000, 50)).length, 0);

  await queue.close();
  await storage.close();
});

test("enrichNewListings enforces burst_overflow when all proxies cool down and markDeliverySkipped preserves sent jobs", async () => {
  let fakeNow = 1_700_000_000_000;
  const storage = new SqliteStorage(":memory:", () => fakeNow);
  const queue = new InMemoryQueue();

  let releasePoll1!: () => void;
  const poll1Gate = new Promise<void>((r) => {
    releasePoll1 = r;
  });
  let search1Step = 0;
  let force429OnListings = false;

  const avito: PlatformAdapter = {
    platform: "avito",
    defaultIntervalSec: 25,
    canHandleUrl: (url) => url.includes("avito.ru"),
    canonicalizeUrl: (url) => canonicalizeSearchUrl(url).canonicalUrl,
    fetchListings: async (url) => {
      if (force429OnListings) {
        throw new AdapterRateLimitError("HTTP 429", 429, 90);
      }
      if (url.includes("search-two")) {
        return [makeListing("avito", "b2", "Baseline Two")];
      }
      if (search1Step === 0) return [makeListing("avito", "b1", "Baseline One")];
      if (search1Step === 1) {
        return [makeListing("avito", "b1", "Baseline One"), makeListing("avito", "10", "First Holding Ad")];
      }
      return [
        makeListing("avito", "b1", "Baseline One"),
        makeListing("avito", "10", "First Holding Ad"),
        makeListing("avito", "20", "Batch Head"),
        makeListing("avito", "21", "Overflow One"),
        makeListing("avito", "22", "Overflow Two"),
      ];
    },
    fetchDetails: async (_url, externalId) => {
      if (externalId === "10") {
        await poll1Gate;
      }
      return { seller: `Seller-${externalId}`, condition: "Отличное" };
    },
  };

  const orchestrator = new MonitorOrchestrator(storage, queue, new AdapterRegistry([avito]), {
    proxies: ["http://p1:8080"],
    maxDetailsPerPoll: 1,
    backgroundEnrichment: true,
    now: () => fakeNow,
  });

  const sentIds: string[] = [];
  const worker = new TelegramDeliveryWorker(
    storage,
    async (payload) => {
      sentIds.push(payload.listing.externalId);
      return { messageId: sentIds.length, hasPhoto: false };
    },
    0,
    () => fakeNow,
  );
  await queue.startDeliveryWorker(async (job) => {
    await worker.handle(job);
  });

  const s1 = await storage.ensureSubscription({
    telegramUserId: 1,
    chatId: 101,
    platform: "avito",
    canonicalUrl: "https://www.avito.ru/all/telefony?q=search-one",
    rawUrl: "https://www.avito.ru/all/telefony?q=search-one",
    label: "s1",
    intervalSec: 25,
  });
  const s2 = await storage.ensureSubscription({
    telegramUserId: 2,
    chatId: 102,
    platform: "avito",
    canonicalUrl: "https://www.avito.ru/all/telefony?q=search-two",
    rawUrl: "https://www.avito.ru/all/telefony?q=search-two",
    label: "s2",
    intervalSec: 25,
  });

  // Baseline both searches.
  await orchestrator.executeSearchJob({ searchId: s1.searchId, platform: "avito" });
  await orchestrator.executeSearchJob({ searchId: s2.searchId, platform: "avito" });

  // Search 1 starts background enrichment on item 10 and holds the per-search chain.
  search1Step = 1;
  fakeNow += 26_000;
  await orchestrator.executeSearchJob({ searchId: s1.searchId, platform: "avito" });

  // Search 1 Poll 2 queues behind Poll 1 with 3 items (1 in batch + 2 beyondBatch).
  search1Step = 2;
  fakeNow += 26_000;
  await orchestrator.executeSearchJob({ searchId: s1.searchId, platform: "avito" });

  // Search 2 hits 429 on p1, putting the sole proxy into cooldown before Search 1's Poll 2 enrichment runs.
  force429OnListings = true;
  await orchestrator.executeSearchJob({ searchId: s2.searchId, platform: "avito" });

  releasePoll1();
  await orchestrator.drainEnrichments();
  await queue.drain();

  // Only item 10 (enriched) + item 20 (released head) were sent; overflow items 21 and 22 were skipped!
  assert.deepEqual(sentIds, ["10", "20"]);
  assert.equal((await storage.listPendingDeliveries(fakeNow + 1_000_000, 20)).length, 0);

  // markDeliverySkipped must never overwrite an already-'sent' delivery row.
  const allRows = (storage as unknown as { db: { prepare: (s: string) => { all: () => Array<{ id: number; status: string }> } } })
    .db.prepare("SELECT id, status FROM delivery_jobs ORDER BY id ASC")
    .all();
  const sentRow = allRows.find((r) => r.status === "sent");
  assert.ok(sentRow);
  await storage.markDeliverySkipped(sentRow.id, "late_skip");
  const afterSkip = (storage as unknown as { db: { prepare: (s: string) => { get: (id: number) => { status: string } } } })
    .db.prepare("SELECT status FROM delivery_jobs WHERE id = ?")
    .get(sentRow.id);
  assert.equal(afterSkip.status, "sent");

  await queue.close();
  await storage.close();
});

test("staleRebaselineSec does not re-baseline another search immediately after platform cooldown expires", async () => {
  let fakeNow = 1_700_000_000_000;
  const storage = new SqliteStorage(":memory:", () => fakeNow);
  const queue = new InMemoryQueue();
  let failAWith429 = false;
  let listB: NormalizedListing[] = [makeListing("avito", "b1", "Baseline B")];

  const avito: PlatformAdapter = {
    platform: "avito",
    defaultIntervalSec: 25,
    canHandleUrl: (url) => url.includes("avito.ru"),
    canonicalizeUrl: (url) => canonicalizeSearchUrl(url).canonicalUrl,
    fetchListings: async (url) => {
      if (url.includes("search-a")) {
        if (failAWith429) throw new AdapterRateLimitError("HTTP 429", 429, 200);
        return [makeListing("avito", "a1", "Baseline A")];
      }
      return listB;
    },
    fetchDetails: async () => ({ seller: "Seller", condition: "Новое" }),
  };

  const orchestrator = new MonitorOrchestrator(storage, queue, new AdapterRegistry([avito]), {
    staleRebaselineSec: 180,
    now: () => fakeNow,
  });

  const subA = await storage.ensureSubscription({
    telegramUserId: 1,
    chatId: 101,
    platform: "avito",
    canonicalUrl: "https://www.avito.ru/all/telefony?q=search-a",
    rawUrl: "https://www.avito.ru/all/telefony?q=search-a",
    label: "A",
    intervalSec: 25,
  });
  const subB = await storage.ensureSubscription({
    telegramUserId: 1,
    chatId: 101,
    platform: "avito",
    canonicalUrl: "https://www.avito.ru/all/telefony?q=search-b",
    rawUrl: "https://www.avito.ru/all/telefony?q=search-b",
    label: "B",
    intervalSec: 25,
  });

  await orchestrator.executeSearchJob({ searchId: subA.searchId, platform: "avito" });
  await orchestrator.executeSearchJob({ searchId: subB.searchId, platform: "avito" });

  // Search A hits 200s platform cooldown.
  fakeNow += 25_000;
  failAWith429 = true;
  await orchestrator.executeSearchJob({ searchId: subA.searchId, platform: "avito" });

  // Advance just past the 200s platform cooldown: Search B's nextRunAt is >180s ago,
  // but cooldown only just expired, so Search B must deliver rather than re-baseline!
  fakeNow += 201_000;
  listB = [makeListing("avito", "b1", "Baseline B"), makeListing("avito", "b2", "After Cooldown")];
  const afterCooldown = await orchestrator.executeSearchJob({ searchId: subB.searchId, platform: "avito" });
  assert.equal(afterCooldown.baseline, false);
  assert.equal(afterCooldown.newCount, 1);

  // Now simulate real overdue downtime (>180s after both nextRunAt and cooldownUntil): re-baseline triggers.
  fakeNow += 220_000;
  listB = [...listB, makeListing("avito", "b3", "Stale Item")];
  const staleReport = await orchestrator.executeSearchJob({ searchId: subB.searchId, platform: "avito" });
  assert.equal(staleReport.baseline, true);
  assert.equal(staleReport.newCount, 0);

  await queue.close();
  await storage.close();
});

test("enrichNewListings retries read_timeout once on a single proxy and delivers enriched card", async () => {
  let fakeNow = 1_700_000_000_000;
  const storage = new SqliteStorage(":memory:", () => fakeNow);
  const queue = new InMemoryQueue();
  let detailAttempts = 0;

  const avito: PlatformAdapter = {
    platform: "avito",
    defaultIntervalSec: 25,
    canHandleUrl: (url) => url.includes("avito.ru"),
    canonicalizeUrl: (url) => canonicalizeSearchUrl(url).canonicalUrl,
    fetchListings: async () =>
      fakeNow === 1_700_000_000_000
        ? [makeListing("avito", "1", "Baseline")]
        : [
            makeListing("avito", "1", "Baseline"),
            { ...makeListing("avito", "50", "iPhone"), seller: "", condition: undefined, description: "" },
          ],
    fetchDetails: async () => {
      detailAttempts += 1;
      if (detailAttempts === 1) {
        throw new AdapterError("Zen timed out waiting for page readiness (HTTP 200).", 0);
      }
      return { seller: "Магазин", condition: "Отличное", description: "Полный комплект" };
    },
  };

  const orchestrator = new MonitorOrchestrator(storage, queue, new AdapterRegistry([avito]), {
    proxies: ["http://p1:8080"],
    now: () => fakeNow,
  });

  const delivered: NormalizedListing[] = [];
  const worker = new TelegramDeliveryWorker(
    storage,
    async (payload) => {
      delivered.push(payload.listing);
      return { messageId: delivered.length, hasPhoto: false };
    },
    0,
    () => fakeNow,
  );
  await queue.startDeliveryWorker(async (job) => {
    await worker.handle(job);
  });

  const sub = await storage.ensureSubscription({
    telegramUserId: 1,
    chatId: 101,
    platform: "avito",
    canonicalUrl: "https://www.avito.ru/all/telefony?q=retry-timeout",
    rawUrl: "https://www.avito.ru/all/telefony?q=retry-timeout",
    label: "retry",
    intervalSec: 25,
  });

  await orchestrator.executeSearchJob({ searchId: sub.searchId, platform: "avito" });
  fakeNow += 30_000;
  await orchestrator.executeSearchJob({ searchId: sub.searchId, platform: "avito" });
  await queue.drain();

  assert.equal(detailAttempts, 2);
  assert.equal(delivered.length, 1);
  assert.equal(delivered[0]!.seller, "Магазин");
  assert.equal(delivered[0]!.condition, "Отличное");
  assert.equal(delivered[0]!.description, "Полный комплект");

  await queue.close();
  await storage.close();
});

test("enrichNewListings waits briefly for proxy recovery when detailRecoveryWaitMs is configured", async () => {
  const storage = new SqliteStorage(":memory:");
  const queue = new InMemoryQueue();
  let pollNum = 0;
  const detailLog: Array<string | undefined> = [];

  const avito: PlatformAdapter = {
    platform: "avito",
    defaultIntervalSec: 25,
    canHandleUrl: (url) => url.includes("avito.ru"),
    canonicalizeUrl: (url) => canonicalizeSearchUrl(url).canonicalUrl,
    fetchListings: async (_url, opts) => {
      if (pollNum === 1 && opts?.proxyUrl === "http://p2:8080") {
        // Put p2 in a short 40ms cooldown so p1 runs fetchListings, then p1 fails in fetchDetails.
        throw new AdapterRateLimitError("HTTP 429", 429, 0.04);
      }
      if (pollNum === 0) return [makeListing("avito", "1", "Baseline")];
      return [
        makeListing("avito", "1", "Baseline"),
        { ...makeListing("avito", "60", "Recovering Phone"), seller: "", condition: undefined, description: "" },
      ];
    },
    fetchDetails: async (_url, _externalId, opts) => {
      detailLog.push(opts?.proxyUrl);
      if (opts?.proxyUrl === "http://p1:8080") {
        throw new AdapterRateLimitError("HTTP 403", 403, 90);
      }
      return { seller: "Восстановленный", condition: "Новое", description: "После recovery" };
    },
  };

  const orchestrator = new MonitorOrchestrator(storage, queue, new AdapterRegistry([avito]), {
    proxies: ["http://p1:8080", "http://p2:8080"],
    detailRecoveryWaitMs: 250,
  });

  const delivered: NormalizedListing[] = [];
  const worker = new TelegramDeliveryWorker(
    storage,
    async (payload) => {
      delivered.push(payload.listing);
      return { messageId: delivered.length, hasPhoto: false };
    },
    0,
  );
  await queue.startDeliveryWorker(async (job) => {
    await worker.handle(job);
  });

  const sub = await storage.ensureSubscription({
    telegramUserId: 1,
    chatId: 101,
    platform: "avito",
    canonicalUrl: "https://www.avito.ru/all/telefony?q=recovery-wait",
    rawUrl: "https://www.avito.ru/all/telefony?q=recovery-wait",
    label: "recovery",
    intervalSec: 25,
  });

  await orchestrator.executeSearchJob({ searchId: sub.searchId, platform: "avito" });
  pollNum = 1;
  await orchestrator.executeSearchJob({ searchId: sub.searchId, platform: "avito" });
  await queue.drain();

  assert.deepEqual(detailLog, ["http://p1:8080", "http://p2:8080"]);
  assert.equal(delivered.length, 1);
  assert.equal(delivered[0]!.seller, "Восстановленный");
  assert.equal(delivered[0]!.condition, "Новое");

  await queue.close();
  await storage.close();
});

test("enrichNewListings pre-filters 12 multi-city store clones (4 prices x 3) down to 4 fetchDetails calls", async () => {
  let fakeNow = 1_700_000_000_000;
  const storage = new SqliteStorage(":memory:", () => fakeNow);
  const queue = new InMemoryQueue();
  const detailCalls: string[] = [];

  const prices = ["59 300 ₽", "62 400 ₽", "67 100 ₽", "73 200 ₽"];
  const storeBurst: NormalizedListing[] = [];
  for (let pIdx = 0; pIdx < prices.length; pIdx += 1) {
    for (let copy = 0; copy < 3; copy += 1) {
      storeBurst.push({
        ...makeListing("avito", `${pIdx}_${copy}`, `iPhone 15 Pro ${pIdx}`),
        price: prices[pIdx]!,
        seller: "",
        rating: "5,0",
        reviews: "95 отзывов",
        description: "",
      });
    }
  }

  const avito: PlatformAdapter = {
    platform: "avito",
    defaultIntervalSec: 25,
    canHandleUrl: (url) => url.includes("avito.ru"),
    canonicalizeUrl: (url) => canonicalizeSearchUrl(url).canonicalUrl,
    fetchListings: async () =>
      fakeNow === 1_700_000_000_000
        ? [makeListing("avito", "base", "Baseline")]
        : [makeListing("avito", "base", "Baseline"), ...storeBurst],
    fetchDetails: async (_url, externalId) => {
      detailCalls.push(externalId);
      return { seller: "ЯБЛОЧНЫЙ САД", rating: "5", reviews: "95 отзывов", condition: "Новое", description: "Магазин" };
    },
  };

  const orchestrator = new MonitorOrchestrator(storage, queue, new AdapterRegistry([avito]), {
    maxDetailsPerPoll: 12,
    now: () => fakeNow,
  });

  const sentIds: string[] = [];
  const worker = new TelegramDeliveryWorker(
    storage,
    async (payload) => {
      sentIds.push(payload.listing.externalId);
      return { messageId: sentIds.length, hasPhoto: false };
    },
    0,
    () => fakeNow,
  );
  await queue.startDeliveryWorker(async (job) => {
    await worker.handle(job);
  });

  const sub = await storage.ensureSubscription({
    telegramUserId: 1,
    chatId: 101,
    platform: "avito",
    canonicalUrl: "https://www.avito.ru/all/telefony?q=apple-garden",
    rawUrl: "https://www.avito.ru/all/telefony?q=apple-garden",
    label: "Apple",
    intervalSec: 25,
  });

  await orchestrator.executeSearchJob({ searchId: sub.searchId, platform: "avito" });
  fakeNow += 30_000;
  await orchestrator.executeSearchJob({ searchId: sub.searchId, platform: "avito" });
  await queue.drain();

  assert.deepEqual(detailCalls, ["0_0", "1_0", "2_0", "3_0"]);
  assert.deepEqual(sentIds, ["0_0", "1_0", "2_0", "3_0"]);

  await queue.close();
  await storage.close();
});

test("enrichNewListings picks up newly recovered proxy mid-batch, serializes proxy slots, and skips bare cards on stopAll", async () => {
  let fakeNow = 1_700_000_000_000;
  const storage = new SqliteStorage(":memory:", () => fakeNow);
  const queue = new InMemoryQueue();
  let pollNum = 0;
  const detailAttempts: Array<{ id: string; proxy: string | undefined }> = [];
  let killAllProxies = false;

  const avito: PlatformAdapter = {
    platform: "avito",
    defaultIntervalSec: 25,
    canHandleUrl: (url) => url.includes("avito.ru"),
    canonicalizeUrl: (url) => canonicalizeSearchUrl(url).canonicalUrl,
    fetchListings: async (_url, opts) => {
      if (pollNum === 1 && opts?.proxyUrl === "http://p2:8080") {
        // p2 gets 25s cooldown during fetchListings; p1 succeeds.
        throw new AdapterRateLimitError("HTTP 429", 429, 25);
      }
      if (pollNum === 0) return [makeListing("avito", "b", "Baseline")];
      if (pollNum === 1) {
        return [
          makeListing("avito", "b", "Baseline"),
          { ...makeListing("avito", "11", "Unique Phone A"), seller: "", condition: undefined, description: "" },
          { ...makeListing("avito", "12", "Unique Phone B"), seller: "", condition: undefined, description: "" },
        ];
      }
      return [
        makeListing("avito", "b", "Baseline"),
        { ...makeListing("avito", "11", "Unique Phone A"), seller: "", condition: undefined, description: "" },
        { ...makeListing("avito", "12", "Unique Phone B"), seller: "", condition: undefined, description: "" },
        { ...makeListing("avito", "13", "Bare Unenriched C"), seller: "", condition: undefined, description: "" },
        { ...makeListing("avito", "14", "Bare Unenriched D"), seller: "", condition: undefined, description: "" },
      ];
    },
    fetchDetails: async (_url, externalId, opts) => {
      detailAttempts.push({ id: externalId, proxy: opts?.proxyUrl });
      if (killAllProxies) {
        throw new AdapterRateLimitError("HTTP 403", 403, 90);
      }
      if (opts?.proxyUrl === "http://p1:8080") {
        // Advance fakeNow past p2's 25s cooldown while p1 fails -> p2 must be picked up dynamically!
        fakeNow += 30_000;
        throw new AdapterRateLimitError("HTTP 403", 403, 90);
      }
      return { seller: `Seller-${externalId}`, condition: "Новое", description: "Enriched ok" };
    },
  };

  const orchestrator = new MonitorOrchestrator(storage, queue, new AdapterRegistry([avito]), {
    proxies: ["http://p1:8080", "http://p2:8080"],
    now: () => fakeNow,
  });

  const deliveredIds: string[] = [];
  const worker = new TelegramDeliveryWorker(
    storage,
    async (payload) => {
      deliveredIds.push(payload.listing.externalId);
      return { messageId: deliveredIds.length, hasPhoto: false };
    },
    0,
    () => fakeNow,
  );
  await queue.startDeliveryWorker(async (job) => {
    await worker.handle(job);
  });

  const sub = await storage.ensureSubscription({
    telegramUserId: 1,
    chatId: 101,
    platform: "avito",
    canonicalUrl: "https://www.avito.ru/all/telefony?q=dynamic-recovery",
    rawUrl: "https://www.avito.ru/all/telefony?q=dynamic-recovery",
    label: "dyn",
    intervalSec: 25,
  });

  await orchestrator.executeSearchJob({ searchId: sub.searchId, platform: "avito" });

  // Poll 1: p2 cools down for 25s on fetchListings, p1 starts fetchDetails and fails with 403 after 30s -> p2 recovered!
  pollNum = 1;
  fakeNow += 26_000;
  await orchestrator.executeSearchJob({ searchId: sub.searchId, platform: "avito" });
  await queue.drain();

  assert.deepEqual(deliveredIds, ["11", "12"]);
  assert.ok(detailAttempts.some((a) => a.proxy === "http://p2:8080"));

  // Poll 2: all remaining proxies hit 403 in fetchDetails -> bare unenriched items 13 & 14 must be skipped!
  pollNum = 2;
  killAllProxies = true;
  fakeNow += 95_000;
  await orchestrator.executeSearchJob({ searchId: sub.searchId, platform: "avito" });
  await queue.drain();

  assert.deepEqual(deliveredIds, ["11", "12"]);
  const dbRows = (
    storage as unknown as {
      db: { prepare: (s: string) => { all: () => Array<{ status: string; last_error: string | null }> } };
    }
  ).db
    .prepare("SELECT status, last_error FROM delivery_jobs ORDER BY id ASC")
    .all();
  assert.ok(dbRows.some((r) => r.status === "skipped" && r.last_error === "rate_limited_unenriched"));

  await queue.close();
  await storage.close();
});

test("Burst Shield caps autoload spike details to 6 on 3 proxies and limits same-shop listings to 2", async () => {
  let fakeNow = 1_700_000_000_000;
  const storage = new SqliteStorage(":memory:", () => fakeNow);
  const queue = new InMemoryQueue();
  const fetchedIds: string[] = [];

  const shopBurst: NormalizedListing[] = Array.from({ length: 6 }, (_, i) => ({
    ...makeListing("avito", `shop-${i}`, `iPhone 15 Pro ${128 + i * 128}`),
    price: `${40_000 + i * 1_000} ₽`,
    seller: "",
    rating: "4,6",
    reviews: "129 отзывов",
    description: "",
    condition: undefined,
  }));
  const privateBurst: NormalizedListing[] = Array.from({ length: 14 }, (_, i) => ({
    ...makeListing("avito", `priv-${i}`, `Private Phone ${i}`),
    price: `${30_000 + i * 500} ₽`,
    seller: "",
    rating: "5,0",
    reviews: "2 отзыва",
    description: "",
    condition: undefined,
  }));

  const avito: PlatformAdapter = {
    platform: "avito",
    defaultIntervalSec: 25,
    canHandleUrl: (url) => url.includes("avito.ru"),
    canonicalizeUrl: (url) => canonicalizeSearchUrl(url).canonicalUrl,
    fetchListings: async () =>
      fakeNow === 1_700_000_000_000
        ? [makeListing("avito", "base", "Baseline")]
        : [makeListing("avito", "base", "Baseline"), ...shopBurst, ...privateBurst],
    fetchDetails: async (_url, externalId) => {
      fetchedIds.push(externalId);
      return {
        seller: externalId.startsWith("shop-") ? "re:premium" : `User-${externalId}`,
        condition: "Новое",
        description: "Details",
      };
    },
  };

  const orchestrator = new MonitorOrchestrator(storage, queue, new AdapterRegistry([avito]), {
    proxies: ["http://p1:8080", "http://p2:8080", "http://p3:8080"],
    maxDetailsPerPoll: 9,
    now: () => fakeNow,
  });

  const sentIds: string[] = [];
  const worker = new TelegramDeliveryWorker(
    storage,
    async (payload) => {
      sentIds.push(payload.listing.externalId);
      return { messageId: sentIds.length, hasPhoto: false };
    },
    0,
    () => fakeNow,
  );
  await queue.startDeliveryWorker(async (job) => {
    await worker.handle(job);
  });

  const sub = await storage.ensureSubscription({
    telegramUserId: 1,
    chatId: 101,
    platform: "avito",
    canonicalUrl: "https://www.avito.ru/all/telefony?q=burst-shield",
    rawUrl: "https://www.avito.ru/all/telefony?q=burst-shield",
    label: "burst",
    intervalSec: 25,
  });

  await orchestrator.executeSearchJob({ searchId: sub.searchId, platform: "avito" });
  fakeNow += 30_000;
  await orchestrator.executeSearchJob({ searchId: sub.searchId, platform: "avito" });
  await queue.drain();

  assert.equal(fetchedIds.length, 6);
  assert.equal(sentIds.length, 6);
  assert.ok(fetchedIds.filter((id) => id.startsWith("shop-")).length <= 2);

  const dbRows = (
    storage as unknown as {
      db: { prepare: (s: string) => { all: () => Array<{ status: string; last_error: string | null }> } };
    }
  ).db
    .prepare("SELECT status, last_error FROM delivery_jobs ORDER BY id ASC")
    .all();
  assert.equal(dbRows.filter((r) => r.status === "skipped" && r.last_error === "duplicate_clone").length, 4);
  assert.equal(dbRows.filter((r) => r.status === "skipped" && r.last_error === "burst_overflow").length, 10);

  await queue.close();
  await storage.close();
});

test("enrichNewListings skips bare unenriched card as details_failed_unenriched when fetchDetails fails", async () => {
  let fakeNow = 1_700_000_000_000;
  const storage = new SqliteStorage(":memory:", () => fakeNow);
  const queue = new InMemoryQueue();

  const avito: PlatformAdapter = {
    platform: "avito",
    defaultIntervalSec: 25,
    canHandleUrl: (url) => url.includes("avito.ru"),
    canonicalizeUrl: (url) => canonicalizeSearchUrl(url).canonicalUrl,
    fetchListings: async () =>
      fakeNow === 1_700_000_000_000
        ? [makeListing("avito", "b", "Baseline")]
        : [
            makeListing("avito", "b", "Baseline"),
            { ...makeListing("avito", "bare-1", "iPhone 15 Pro"), seller: "", condition: undefined, description: "" },
          ],
    fetchDetails: async () => {
      throw new Error("Detail page parse error");
    },
  };

  const orchestrator = new MonitorOrchestrator(storage, queue, new AdapterRegistry([avito]), {
    proxies: ["http://p1:8080"],
    now: () => fakeNow,
  });

  const sentIds: string[] = [];
  const worker = new TelegramDeliveryWorker(
    storage,
    async (payload) => {
      sentIds.push(payload.listing.externalId);
      return { messageId: sentIds.length, hasPhoto: false };
    },
    0,
    () => fakeNow,
  );
  await queue.startDeliveryWorker(async (job) => {
    await worker.handle(job);
  });

  const sub = await storage.ensureSubscription({
    telegramUserId: 1,
    chatId: 101,
    platform: "avito",
    canonicalUrl: "https://www.avito.ru/all/telefony?q=bare-fail",
    rawUrl: "https://www.avito.ru/all/telefony?q=bare-fail",
    label: "bare",
    intervalSec: 25,
  });

  await orchestrator.executeSearchJob({ searchId: sub.searchId, platform: "avito" });
  fakeNow += 30_000;
  await orchestrator.executeSearchJob({ searchId: sub.searchId, platform: "avito" });
  await queue.drain();

  assert.equal(sentIds.length, 0);
  const dbRows = (
    storage as unknown as {
      db: { prepare: (s: string) => { all: () => Array<{ status: string; last_error: string | null }> } };
    }
  ).db
    .prepare("SELECT status, last_error FROM delivery_jobs ORDER BY id ASC")
    .all();
  assert.deepEqual(
    dbRows.map((r) => ({ ...r })),
    [{ status: "skipped", last_error: "details_failed_unenriched" }],
  );

  await queue.close();
  await storage.close();
});

test("MonitorOrchestrator keeps shouldRebaseline sticky across failed overdue check so retry does not spam new items", async () => {
  let fakeNow = 1_700_000_000_000;
  const storage = new SqliteStorage(":memory:", () => fakeNow);
  const queue = new InMemoryQueue();
  const waitFlags: Array<boolean | undefined> = [];
  let mode: "baseline" | "fail" | "recover" | "normal" = "baseline";

  const avito: PlatformAdapter = {
    platform: "avito",
    defaultIntervalSec: 25,
    canHandleUrl: (url) => url.includes("avito.ru"),
    canonicalizeUrl: (url) => canonicalizeSearchUrl(url).canonicalUrl,
    fetchListings: async (_url, opts) => {
      waitFlags.push(opts?.waitForComplete);
      if (mode === "baseline") {
        return [makeListing("avito", "1", "Initial")];
      }
      if (mode === "fail") {
        throw new AdapterError("Zen timed out waiting for page readiness (HTTP 200).");
      }
      if (mode === "recover") {
        return [
          makeListing("avito", "1", "Initial"),
          ...Array.from({ length: 10 }, (_, idx) => makeListing("avito", String(100 + idx), `Gap ${idx}`)),
        ];
      }
      return [
        makeListing("avito", "1", "Initial"),
        ...Array.from({ length: 10 }, (_, idx) => makeListing("avito", String(100 + idx), `Gap ${idx}`)),
        makeListing("avito", "999", "Fresh Item"),
      ];
    },
    fetchDetails: async () => ({ seller: "Seller", condition: "Б/у" }),
  };

  const orchestrator = new MonitorOrchestrator(storage, queue, new AdapterRegistry([avito]), {
    staleRebaselineSec: 180,
    now: () => fakeNow,
  });

  const sub = await storage.ensureSubscription({
    telegramUserId: 1,
    chatId: 101,
    platform: "avito",
    canonicalUrl: "https://www.avito.ru/all/telefony?q=sticky",
    rawUrl: "https://www.avito.ru/all/telefony?q=sticky",
    label: "sticky",
    intervalSec: 25,
  });

  // 1. Initial baseline.
  const initReport = await orchestrator.executeSearchJob({ searchId: sub.searchId, platform: "avito" });
  assert.equal(initReport.baseline, true);
  assert.equal(waitFlags.at(-1), true);

  // 2. Overdue (> 180s) -> fails with timeout, overwriting search.nextRunAt in DB (+50s).
  fakeNow += 250_000;
  mode = "fail";
  const failedReport = await orchestrator.executeSearchJob({ searchId: sub.searchId, platform: "avito" });
  assert.ok(failedReport.error?.includes("HTTP 200"));
  assert.equal(waitFlags.at(-1), true);

  // 3. Retry 60s later (no longer overdue relative to nextRunAt): must STILL rebaseline cleanly!
  fakeNow += 60_000;
  mode = "recover";
  const recoveredReport = await orchestrator.executeSearchJob({ searchId: sub.searchId, platform: "avito" });
  assert.equal(waitFlags.at(-1), true);
  assert.equal(recoveredReport.baseline, true);
  assert.equal(recoveredReport.newCount, 0);
  assert.equal(recoveredReport.queuedJobs, 0);

  // 4. Subsequent regular poll runs normally (waitForComplete: false) and emits new items.
  fakeNow += 30_000;
  mode = "normal";
  const normalReport = await orchestrator.executeSearchJob({ searchId: sub.searchId, platform: "avito" });
  assert.equal(waitFlags.at(-1), false);
  assert.equal(normalReport.baseline, false);
  assert.equal(normalReport.newCount, 1);
  assert.equal(normalReport.queuedJobs, 1);

  await queue.close();
  await storage.close();
});

test("twoStageDelivery releases unfiltered primary listings immediately, holds filtered/secondary clones, and conserves last healthy proxy", async () => {
  let fakeNow = 1_700_000_000_000;
  const storage = new SqliteStorage(":memory:", () => fakeNow);
  const queue = new InMemoryQueue();

  let pollStep = 0;
  let releaseDetails!: () => void;
  const detailsGate = new Promise<void>((resolve) => {
    releaseDetails = resolve;
  });
  let detailCalls = 0;

  const avito: PlatformAdapter = {
    platform: "avito",
    defaultIntervalSec: 15,
    canHandleUrl: (url) => url.includes("avito.ru"),
    canonicalizeUrl: (url) => canonicalizeSearchUrl(url).canonicalUrl,
    fetchListings: async (_url, opts) => {
      if (pollStep === 0) {
        if (opts?.proxyUrl === "http://p1:8080") {
          throw new AdapterRateLimitError("HTTP 403", 403, 120);
        }
        return [makeListing("avito", "1", "Baseline")];
      }
      if (pollStep === 1) {
        return [
          makeListing("avito", "1", "Baseline"),
          { ...makeListing("avito", "20", "RTX 3060 12GB"), price: "25 000 ₽", seller: "", description: "" },
          { ...makeListing("avito", "21", "RTX 3060 12GB"), price: "25 000 ₽", seller: "", description: "" },
        ];
      }
      return [
        makeListing("avito", "1", "Baseline"),
        { ...makeListing("avito", "30", "RTX 3070"), price: "32 000 ₽", seller: "", description: "" },
      ];
    },
    fetchDetails: async (_url, externalId) => {
      detailCalls += 1;
      if (externalId === "20" || externalId === "21") {
        await detailsGate;
      }
      return externalId === "20"
        ? {
            seller: "Хороший",
            condition: "Новое",
            description: "Идеальное состояние",
            photoUrls: ["https://img.example/1280.jpg"],
          }
        : {
            seller: "Плохой",
            condition: "Б/у",
            description: "Заблокированный продавец",
          };
    },
  };

  const enrichedCallbacks: Array<{ jobId: number; seller: string; stage1Urls: readonly string[] | undefined }> = [];
  const sentDeliveries: Array<{ chatId: number; externalId: string }> = [];
  const worker = new TelegramDeliveryWorker(
    storage,
    async (payload) => {
      sentDeliveries.push({ chatId: payload.chatId, externalId: payload.listing.externalId });
      return { messageId: sentDeliveries.length, hasPhoto: false };
    },
    0,
    () => fakeNow,
  );
  await queue.startDeliveryWorker(async (job) => {
    await worker.handle(job);
  });

  // Scenario A: single healthy proxy (size=1) or multi-proxy with >=2 healthy runs two-stage release + upgrade.
  const orchestrator = new MonitorOrchestrator(storage, queue, new AdapterRegistry([avito]), {
    proxies: ["http://p2:8080"],
    backgroundEnrichment: true,
    twoStageDelivery: true,
    onListingEnriched: async (jobs, stage1UrlsByJobId) => {
      for (const job of jobs) {
        enrichedCallbacks.push({
          jobId: job.jobId,
          seller: job.listing.seller,
          stage1Urls: stage1UrlsByJobId.get(job.jobId),
        });
      }
    },
    now: () => fakeNow,
  });

  // Chat 101: no filters -> receives #20 immediately (Stage 1), #21 held as same-(title,price) secondary clone.
  const sub101 = await storage.ensureSubscription({
    telegramUserId: 1,
    chatId: 101,
    platform: "avito",
    canonicalUrl: "https://www.avito.ru/all/telefony?q=rtx",
    rawUrl: "https://www.avito.ru/all/telefony?q=rtx",
    label: "clean",
    intervalSec: 15,
  });
  // Chat 102: onlyNew -> held until fetchDetails.
  const sub102 = await storage.ensureSubscription({
    telegramUserId: 2,
    chatId: 102,
    platform: "avito",
    canonicalUrl: "https://www.avito.ru/all/telefony?q=rtx",
    rawUrl: "https://www.avito.ru/all/telefony?q=rtx",
    label: "newOnly",
    intervalSec: 15,
  });
  await storage.updateSubscriptionFilters(102, sub102.subscriptionId, {
    onlyNew: true,
    stopWords: [],
  });
  // Chat 103: blocked_sellers populated -> held until fetchDetails.
  await storage.ensureSubscription({
    telegramUserId: 3,
    chatId: 103,
    platform: "avito",
    canonicalUrl: "https://www.avito.ru/all/telefony?q=rtx",
    rawUrl: "https://www.avito.ru/all/telefony?q=rtx",
    label: "blocked",
    intervalSec: 15,
  });
  await storage.addBlockedSeller(103, "Плохой");

  await orchestrator.executeSearchJob({ searchId: sub101.searchId, platform: "avito" });
  fakeNow += 15_000;
  pollStep = 1;
  await orchestrator.executeSearchJob({ searchId: sub101.searchId, platform: "avito" });

  // Wait a tick for Stage 1 queue delivery while fetchDetails is still blocked on detailsGate.
  await new Promise((r) => setTimeout(r, 30));
  assert.deepEqual(sentDeliveries, [{ chatId: 101, externalId: "20" }]);
  assert.equal(enrichedCallbacks.length, 0);

  // Release fetchDetails -> Stage 2 fires callback for #20 (chat 101) and delivers #20 to 102 & 103 (Хороший is not blocked),
  // while #21 (seller "Плохой") is blocked for 103 and filtered (onlyNew=false failed condition "Б/у") for 102!
  releaseDetails();
  await orchestrator.drainEnrichments();
  await new Promise((r) => setTimeout(r, 40));

  assert.equal(enrichedCallbacks.length, 1);
  assert.equal(enrichedCallbacks[0]!.seller, "Хороший");
  assert.deepEqual(enrichedCallbacks[0]!.stage1Urls, []);
  // #20 sent to 102 and 103 in Stage 2; #21 skipped for 102 (onlyNew), 103 (blocked seller "Плохой"), sent once for 101 (different seller).
  assert.ok(sentDeliveries.some((d) => d.chatId === 102 && d.externalId === "20"));
  assert.ok(sentDeliveries.some((d) => d.chatId === 103 && d.externalId === "20"));
  assert.ok(!sentDeliveries.some((d) => d.chatId === 102 && d.externalId === "21"));
  assert.ok(!sentDeliveries.some((d) => d.chatId === 103 && d.externalId === "21"));

  // Scenario B: with 2 proxies where 1 is cooled down (healthyCount=1), twoStageDelivery continues enriching so Stage-2 never drops.
  const storage2 = new SqliteStorage(":memory:", () => fakeNow);
  const queue2 = new InMemoryQueue();
  detailCalls = 0;
  pollStep = 0;
  const orchContinue = new MonitorOrchestrator(storage2, queue2, new AdapterRegistry([avito]), {
    proxies: ["http://p1:8080", "http://p2:8080"],
    backgroundEnrichment: true,
    twoStageDelivery: true,
    now: () => fakeNow,
  });
  const subContinue = await storage2.ensureSubscription({
    telegramUserId: 1,
    chatId: 201,
    platform: "avito",
    canonicalUrl: "https://www.avito.ru/all/telefony?q=continue",
    rawUrl: "https://www.avito.ru/all/telefony?q=continue",
    label: "continue",
    intervalSec: 15,
  });
  await orchContinue.executeSearchJob({ searchId: subContinue.searchId, platform: "avito" }); // p1 rate-limited, p2 baseline
  fakeNow += 15_000;
  pollStep = 2;
  await orchContinue.executeSearchJob({ searchId: subContinue.searchId, platform: "avito" });
  await orchContinue.drainEnrichments();
  assert.equal(detailCalls, 1);

  await queue2.close();
  await storage2.close();
  await queue.close();
  await storage.close();
});

test("ProxyPool escalates repeat cooldown streaks and wait mode blocks snippet-only search cards when fetchDetails fails", async () => {
  let fakeNow = 1_700_000_000_000;
  const pool = new ProxyPool(["http://p1:8080"]);

  const hit1 = pool.coolDown("http://p1:8080", fakeNow, 120, "avito");
  assert.equal(hit1.streak, 1);
  assert.equal(hit1.waitSec, 120);

  fakeNow += 125_000;
  const hit2 = pool.coolDown("http://p1:8080", fakeNow, 120, "avito");
  assert.equal(hit2.streak, 2);
  assert.equal(hit2.waitSec, 240);

  fakeNow += 245_000;
  const hit3 = pool.coolDown("http://p1:8080", fakeNow, 120, "avito");
  assert.equal(hit3.streak, 3);
  assert.equal(hit3.waitSec, 420);

  fakeNow += 425_000;
  for (let i = 0; i < 5; i += 1) {
    pool.recordSuccess("http://p1:8080", fakeNow + i * 1000, "avito");
  }
  const hitReset = pool.coolDown("http://p1:8080", fakeNow + 10_000, 120, "avito");
  assert.equal(hitReset.streak, 1);
  assert.equal(hitReset.waitSec, 120);

  // Snippet-only card (non-empty description, missing seller & condition) must be skipped if fetchDetails fails in wait mode.
  const storage = new SqliteStorage(":memory:", () => fakeNow);
  const queue = new InMemoryQueue();
  let snippetPoll = 0;
  const avito: PlatformAdapter = {
    platform: "avito",
    defaultIntervalSec: 25,
    canHandleUrl: (url) => url.includes("avito.ru"),
    canonicalizeUrl: (url) => canonicalizeSearchUrl(url).canonicalUrl,
    fetchListings: async () => {
      snippetPoll += 1;
      return snippetPoll === 1
        ? [makeListing("avito", "b", "Baseline")]
        : [
            makeListing("avito", "b", "Baseline"),
            {
              ...makeListing("avito", "snippet-1", "GTX 760"),
              seller: "",
              condition: undefined,
              description: "Небольшой отрывок...",
            },
          ];
    },
    fetchDetails: async () => {
      throw new Error("Transient parse timeout");
    },
  };
  const orchestrator = new MonitorOrchestrator(storage, queue, new AdapterRegistry([avito]), {
    proxies: ["http://p1:8080"],
    twoStageDelivery: false,
    now: () => fakeNow,
  });
  const sentIds: string[] = [];
  const worker = new TelegramDeliveryWorker(
    storage,
    async (payload) => {
      sentIds.push(payload.listing.externalId);
      return { messageId: 1, hasPhoto: false };
    },
    0,
    () => fakeNow,
  );
  await queue.startDeliveryWorker(async (job) => {
    await worker.handle(job);
  });

  const sub = await storage.ensureSubscription({
    telegramUserId: 1,
    chatId: 501,
    platform: "avito",
    canonicalUrl: "https://www.avito.ru/all/telefony?q=snippet",
    rawUrl: "https://www.avito.ru/all/telefony?q=snippet",
    label: "snippet",
    intervalSec: 25,
  });
  await orchestrator.executeSearchJob({ searchId: sub.searchId, platform: "avito" });
  fakeNow += 30_000;
  await orchestrator.executeSearchJob({ searchId: sub.searchId, platform: "avito" });
  await queue.drain();

  assert.deepEqual(sentIds, []);
  await queue.close();
  await storage.close();
});

test("adaptive effectiveIntervalSec scales search poll interval cleanly while proxies are in cooldown", async () => {
  let fakeNow = 1_700_000_000_000;
  const storage = new SqliteStorage(":memory:", () => fakeNow);
  const queue = new InMemoryQueue();
  let failP1AndP2 = true;

  const avito: PlatformAdapter = {
    platform: "avito",
    defaultIntervalSec: 15,
    canHandleUrl: (url) => url.includes("avito.ru"),
    canonicalizeUrl: (url) => canonicalizeSearchUrl(url).canonicalUrl,
    fetchListings: async (_url, opts) => {
      if (failP1AndP2 && (opts?.proxyUrl === "http://p1:8080" || opts?.proxyUrl === "http://p2:8080")) {
        throw new AdapterRateLimitError("HTTP 403", 403, 120);
      }
      return [makeListing("avito", "1", "Baseline")];
    },
  };

  const orchestrator = new MonitorOrchestrator(storage, queue, new AdapterRegistry([avito]), {
    proxies: ["http://p1:8080", "http://p2:8080", "http://p3:8080"],
    now: () => fakeNow,
  });
  const sub = await storage.ensureSubscription({
    telegramUserId: 1,
    chatId: 301,
    platform: "avito",
    canonicalUrl: "https://www.avito.ru/all/telefony?q=scale",
    rawUrl: "https://www.avito.ru/all/telefony?q=scale",
    label: "scale",
    intervalSec: 15,
  });

  // 2 of 3 proxies hit 403 (120s cooldown) -> 1 healthy of 3 -> nextRunAt = startedAt + ceil(15 * 3 / 1) = +45s.
  await orchestrator.executeSearchJob({ searchId: sub.searchId, platform: "avito" });
  const scaled = await storage.getSearchById(sub.searchId);
  assert.equal(scaled!.nextRunAt - fakeNow, 45_000);

  // After 125s all 3 proxies recover -> nextRunAt uses unscaled base 15s.
  fakeNow += 125_000;
  failP1AndP2 = false;
  await orchestrator.executeSearchJob({ searchId: sub.searchId, platform: "avito" });
  const recovered = await storage.getSearchById(sub.searchId);
  assert.equal(recovered!.nextRunAt - fakeNow, 15_000);

  await queue.close();
  await storage.close();
});

test("twoStageDelivery persists failed Stage-2 upgrades, skips dispatch during cooldown, and recovers when proxy cools down", async () => {
  let fakeNow = 1_700_000_000_000;
  const storage = new SqliteStorage(":memory:", () => fakeNow);
  const queue = new InMemoryQueue();
  let pollStep = 0;
  let stage2Fail429 = true;
  let fetchDetailsCalls = 0;
  const sentDeliveries: Array<{ chatId: number; externalId: string; stage1Pending: boolean }> = [];
  const upgradedMessages: Array<{ messageId: number; externalId: string; stage1Pending: boolean }> = [];
  const enrichedCallbacks: Array<{
    jobId: number;
    externalId: string;
    seller: string;
    stage1Urls: readonly string[] | undefined;
  }> = [];
  const clearedNotices: number[] = [];

  const avito: PlatformAdapter = {
    platform: "avito",
    defaultIntervalSec: 15,
    canHandleUrl: (url) => url.includes("avito.ru"),
    canonicalizeUrl: (url) => canonicalizeSearchUrl(url).canonicalUrl,
    fetchListings: async () =>
      pollStep === 0
        ? [makeListing("avito", "1", "Baseline")]
        : [
            makeListing("avito", "1", "Baseline"),
            {
              platform: "avito",
              externalId: "7701",
              url: "https://www.avito.ru/item/7701",
              title: "RTX 4060 Ti",
              price: "32 000 ₽",
              location: "Москва",
              seller: "",
              rating: "",
              reviews: "",
              description: "",
              photoUrls: ["https://img.example/636_stage1.jpg"],
            },
          ],
    fetchDetails: async (url) => {
      await new Promise((r) => setTimeout(r, 15));
      fetchDetailsCalls += 1;
      if (stage2Fail429) {
        throw new AdapterRateLimitError("HTTP 429 Too Many Requests", 429, 90);
      }
      return {
        platform: "avito",
        externalId: url.endsWith("7701") ? "7701" : "other",
        url,
        title: "RTX 4060 Ti",
        price: "32 000 ₽",
        location: "Москва",
        seller: "Александр",
        condition: "Б/у",
        rating: "5,0",
        reviews: "18 отзывов",
        description: "Полное описание и HD фото",
        photoUrls: ["https://img.example/1280_hd1.jpg", "https://img.example/1280_hd2.jpg"],
      };
    },
  };

  const worker = new TelegramDeliveryWorker(
    storage,
    async (payload) => {
      sentDeliveries.push({
        chatId: payload.chatId,
        externalId: payload.listing.externalId,
        stage1Pending: Boolean(payload.stage1Pending),
      });
      return { messageId: 500 + payload.jobId, hasPhoto: false };
    },
    0,
    () => fakeNow,
    undefined,
    2,
    async (messageId, payload) => {
      upgradedMessages.push({
        messageId,
        externalId: payload.listing.externalId,
        stage1Pending: Boolean(payload.stage1Pending),
      });
    },
  );
  await queue.startDeliveryWorker(async (job) => {
    await worker.handle(job);
  });

  const orchestrator = new MonitorOrchestrator(storage, queue, new AdapterRegistry([avito]), {
    proxies: ["http://p1:8080"],
    backgroundEnrichment: true,
    twoStageDelivery: true,
    onListingEnriched: async (jobs, stage1UrlsByJobId) => {
      for (const job of jobs) {
        enrichedCallbacks.push({
          jobId: job.jobId,
          externalId: job.listing.externalId,
          seller: job.listing.seller,
          stage1Urls: stage1UrlsByJobId.get(job.jobId),
        });
        await worker.upgradeDelivered(job, stage1UrlsByJobId.get(job.jobId));
      }
    },
    onUpgradeClearNotice: async (job) => {
      clearedNotices.push(job.jobId);
    },
    now: () => fakeNow,
  });

  const sub = await storage.ensureSubscription({
    telegramUserId: 1,
    chatId: 601,
    platform: "avito",
    canonicalUrl: "https://www.avito.ru/all/telefony?q=retry",
    rawUrl: "https://www.avito.ru/all/telefony?q=retry",
    label: "retry",
    intervalSec: 15,
  });

  await orchestrator.executeSearchJob({ searchId: sub.searchId, platform: "avito" });
  fakeNow += 15_000;
  pollStep = 1;
  await orchestrator.executeSearchJob({ searchId: sub.searchId, platform: "avito" });
  await orchestrator.drainEnrichments();
  await queue.drain();

  assert.equal(sentDeliveries.length, 1);
  assert.equal(sentDeliveries[0]!.externalId, "7701");
  assert.equal(sentDeliveries[0]!.stage1Pending, true);
  assert.equal(enrichedCallbacks.length, 0);

  // During 90s proxy cooldown: due upgrades are skipped cleanly without hammering Avito.
  fakeNow += 30_000;
  const callsBeforeCooldownCheck = fetchDetailsCalls;
  const dispatchedDuringCooldown = await orchestrator.dispatchDueUpgrades(6);
  assert.equal(dispatchedDuringCooldown, 0);
  assert.equal(fetchDetailsCalls, callsBeforeCooldownCheck);

  // After cooldown + retry window pass and proxy recovers: dispatchDueUpgrades completes Stage-2 upgrade.
  stage2Fail429 = false;
  fakeNow += 150_000;
  const dispatchedAfterRecovery = await orchestrator.dispatchDueUpgrades(6);
  assert.equal(dispatchedAfterRecovery, 1);
  await orchestrator.drainEnrichments();
  assert.equal(enrichedCallbacks.length, 1);
  assert.equal(enrichedCallbacks[0]!.externalId, "7701");
  assert.equal(enrichedCallbacks[0]!.seller, "Александр");
  assert.deepEqual(enrichedCallbacks[0]!.stage1Urls, ["https://img.example/636_stage1.jpg"]);
  assert.deepEqual(upgradedMessages, [{ messageId: 501, externalId: "7701", stage1Pending: false }]);
  assert.deepEqual(await storage.listDueUpgrades(fakeNow + 600_000, 10), []);
  assert.deepEqual(clearedNotices, []);

  await queue.close();
  await storage.close();
});

test("twoStageDelivery triggers onUpgradeClearNotice when Stage-2 enrichment permanently fails", async () => {
  let fakeNow = 1_700_000_000_000;
  const storage = new SqliteStorage(":memory:", () => fakeNow);
  const queue = new InMemoryQueue();
  let pollStep = 0;
  const clearedNotices: number[] = [];

  const avito: PlatformAdapter = {
    platform: "avito",
    defaultIntervalSec: 15,
    canHandleUrl: (url) => url.includes("avito.ru"),
    canonicalizeUrl: (url) => canonicalizeSearchUrl(url).canonicalUrl,
    fetchListings: async () =>
      pollStep === 0
        ? [makeListing("avito", "1", "Baseline")]
        : [
            makeListing("avito", "1", "Baseline"),
            {
              platform: "avito",
              externalId: "7702",
              url: "https://www.avito.ru/item/7702",
              title: "RTX 3080",
              price: "40 000 ₽",
              location: "Казань",
              seller: "",
              rating: "",
              reviews: "",
              description: "",
              photoUrls: ["https://img.example/636_stage1.jpg"],
            },
          ],
    fetchDetails: async () => {
      throw new AdapterError("Listing removed", 404);
    },
  };

  const worker = new TelegramDeliveryWorker(
    storage,
    async (payload) => ({ messageId: 600 + payload.jobId, hasPhoto: false }),
    0,
    () => fakeNow,
  );
  await queue.startDeliveryWorker(async (job) => {
    await worker.handle(job);
  });

  const orchestrator = new MonitorOrchestrator(storage, queue, new AdapterRegistry([avito]), {
    proxies: ["http://p1:8080"],
    backgroundEnrichment: true,
    twoStageDelivery: true,
    onUpgradeClearNotice: async (job) => {
      clearedNotices.push(job.jobId);
    },
    now: () => fakeNow,
  });

  const sub = await storage.ensureSubscription({
    telegramUserId: 1,
    chatId: 602,
    platform: "avito",
    canonicalUrl: "https://www.avito.ru/all/telefony?q=gone",
    rawUrl: "https://www.avito.ru/all/telefony?q=gone",
    label: "gone",
    intervalSec: 15,
  });

  await orchestrator.executeSearchJob({ searchId: sub.searchId, platform: "avito" });
  fakeNow += 15_000;
  pollStep = 1;
  await orchestrator.executeSearchJob({ searchId: sub.searchId, platform: "avito" });
  await orchestrator.drainEnrichments();
  await queue.drain();

  assert.equal(clearedNotices.length, 1);
  assert.deepEqual(await storage.listDueUpgrades(fakeNow + 600_000, 10), []);

  await queue.close();
  await storage.close();
});
