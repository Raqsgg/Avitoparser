import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import { AvitoAdapter } from "../src/adapters/avito/avito-adapter.js";
import { AdapterRegistry } from "../src/adapters/registry.js";
import {
  buildMainReplyKeyboard,
  MENU_BTN_BLACKLIST,
  MENU_BTN_SEARCHES,
  TelegramBot,
  type BotCommandScope,
  type EditMessageTextParams,
  type SendMessageParams,
  type SendVideoParams,
  type TelegramBotApi,
} from "../src/bot/telegram-bot.js";
import { buildListingMarkup, TelegramDeliveryWorker } from "../src/core/delivery.js";
import { MonitorOrchestrator } from "../src/core/scheduler.js";
import { canonicalizeSearchUrl } from "../src/domain/canonicalize.js";
import {
  evaluateListingFilters,
  isNewCondition,
  normalizeSellerKey,
  parseStopWordsInput,
} from "../src/domain/listing-filter.js";
import type { DeliveryPayload, NormalizedListing, PlatformId } from "../src/domain/types.js";
import { InMemoryQueue } from "../src/infra/local/memory-queue.js";
import { SqliteStorage } from "../src/infra/local/sqlite-storage.js";
import type { AdapterFetchOptions, PlatformAdapter } from "../src/ports/adapter.js";

function makeItem(overrides: Partial<NormalizedListing> = {}): NormalizedListing {
  return {
    platform: "avito",
    externalId: "9001",
    url: "https://www.avito.ru/moskva/telefony/item_9001",
    title: "iPhone 15 Pro 256 ГБ",
    price: "60 000 ₽",
    location: "Москва",
    seller: "Иван",
    rating: "5,0",
    reviews: "12 отзывов",
    description: "Оригинальный телефон в полном комплекте",
    condition: "Новое",
    photoUrls: ["https://10.img.avito.st/photo.jpg"],
    ...overrides,
  };
}

class MockBotApi implements TelegramBotApi {
  commands: Array<{ command: string; description: string }> = [];
  deletedScopes: Array<BotCommandScope | undefined> = [];
  sentMessages: SendMessageParams[] = [];
  editedMessages: EditMessageTextParams[] = [];
  callbackAnswers: Array<{ id: string; text?: string | undefined }> = [];

  async setMyCommands(commands: Array<{ command: string; description: string }>) {
    this.commands = commands;
  }
  async deleteMyCommands(scope?: BotCommandScope) {
    this.deletedScopes.push(scope);
  }
  async getUpdates() {
    return [];
  }
  async sendMessage(params: SendMessageParams) {
    this.sentMessages.push(params);
    return { message_id: this.sentMessages.length };
  }
  async sendVideo(_params: SendVideoParams) {
    return { message_id: 1, file_id: "vid-1" };
  }
  async editMessageText(params: EditMessageTextParams) {
    this.editedMessages.push(params);
  }
  async answerCallbackQuery(id: string, text?: string) {
    this.callbackAnswers.push({ id, text });
  }
}

test("filter helpers parse stop-words, ignore generic sellers, detect new condition, and evaluate rules", () => {
  assert.deepEqual(
    parseStopWordsInput("Реплика,  реплика ; разбит\nа,   На   запчасти "),
    ["реплика", "разбит", "на запчасти"],
  );
  assert.equal(normalizeSellerKey("Пользователь"), "");
  assert.equal(normalizeSellerKey("Продавец"), "");
  assert.equal(normalizeSellerKey("Частное лицо"), "");
  assert.equal(normalizeSellerKey("  Ёжик  Store "), "ежик store");

  assert.equal(isNewCondition(makeItem({ condition: "Новое" })), true);
  assert.equal(isNewCondition(makeItem({ condition: "Новое · Экран: без царапин" })), true);
  assert.equal(isNewCondition(makeItem({ condition: "Как новое" })), false);
  assert.equal(isNewCondition(makeItem({ condition: "Б/у" })), false);
  assert.equal(isNewCondition(makeItem({ condition: "Хорошее" })), false);
  assert.equal(
    isNewCondition(makeItem({ condition: undefined, title: "iPhone 15 Pro", description: "Новый запечатанный" })),
    true,
  );
  assert.equal(
    isNewCondition(makeItem({ condition: undefined, title: "iPhone 15 Pro", description: "Б/у состояние отличное" })),
    false,
  );

  const blocked = new Set(["trendstore"]);
  assert.equal(
    evaluateListingFilters(makeItem({ seller: "TrendStore" }), { stopWords: [], onlyNew: false }, blocked).matched,
    true,
  );
  assert.equal(
    evaluateListingFilters(makeItem({ condition: "Б/у" }), { stopWords: [], onlyNew: true }, new Set()).matched,
    true,
  );
  assert.deepEqual(
    evaluateListingFilters(
      makeItem({ description: "Качественная реплика с чеком" }),
      { stopWords: ["реплика"], onlyNew: true },
      new Set(),
    ),
    { matched: true, reason: "filtered_stop_word", detail: "реплика" },
  );
  assert.equal(
    evaluateListingFilters(makeItem({ condition: "Новое" }), { stopWords: ["реплика"], onlyNew: true }, new Set())
      .matched,
    false,
  );
});

test("TelegramDeliveryWorker filters stop-words before preparePhoto, enforces onlyNew, and isolates seller blacklist per chat", async () => {
  let fakeNow = 1_700_000_000_000;
  const storage = new SqliteStorage(":memory:", () => fakeNow);
  const queue = new InMemoryQueue();
  let photoCalls = 0;

  const avito: PlatformAdapter = {
    platform: "avito",
    defaultIntervalSec: 45,
    canHandleUrl: (url) => url.includes("avito.ru"),
    canonicalizeUrl: (url) => canonicalizeSearchUrl(url).canonicalUrl,
    fetchListings: async () =>
      fakeNow === 1_700_000_000_000
        ? [makeItem({ externalId: "1", title: "Baseline" })]
        : [
            makeItem({ externalId: "1", title: "Baseline" }),
            makeItem({ externalId: "2", title: "iPhone 15 Pro", seller: "TrendStore", condition: "Новое", description: "Оригинал" }),
            makeItem({ externalId: "3", title: "iPhone 15 Pro реплика", seller: "ShopA", condition: "Новое", description: "Копия" }),
            makeItem({ externalId: "4", title: "iPhone 15 Pro Б/у", seller: "ShopB", condition: "Б/у", description: "В идеале" }),
            makeItem({ externalId: "5", title: "iPhone 15 Pro Новый", seller: "GoodShop", condition: "Новое", description: "Запечатан" }),
          ],
  };

  const orchestrator = new MonitorOrchestrator(storage, queue, new AdapterRegistry([avito]), {
    now: () => fakeNow,
  });

  const delivered: Array<{ chatId: number; externalId: string }> = [];
  const worker = new TelegramDeliveryWorker(
    storage,
    async (payload) => {
      delivered.push({ chatId: payload.chatId, externalId: payload.listing.externalId });
      return { messageId: delivered.length, hasPhoto: true };
    },
    0,
    () => fakeNow,
    async () => {
      photoCalls += 1;
      return Buffer.from("jpg");
    },
  );
  await queue.startDeliveryWorker(async (job) => {
    await worker.handle(job);
  });

  // Chat 101: stop-word "реплика", onlyNew=true, TrendStore blacklisted.
  const subA = await storage.ensureSubscription({
    telegramUserId: 1,
    chatId: 101,
    platform: "avito",
    canonicalUrl: "https://www.avito.ru/all/telefony?q=filter-test",
    rawUrl: "https://www.avito.ru/all/telefony?q=filter-test",
    label: "A",
  });
  await storage.updateSubscriptionFilters(101, subA.subscriptionId, {
    stopWords: ["реплика"],
    onlyNew: true,
  });
  await storage.addBlockedSeller(101, "TrendStore");

  // Chat 202: same search, NO filters and NO blacklist -> must still receive all 4 new items!
  await storage.ensureSubscription({
    telegramUserId: 2,
    chatId: 202,
    platform: "avito",
    canonicalUrl: "https://www.avito.ru/all/telefony?q=filter-test",
    rawUrl: "https://www.avito.ru/all/telefony?q=filter-test",
    label: "B",
  });

  await orchestrator.executeSearchJob({ searchId: subA.searchId, platform: "avito" });
  fakeNow += 50_000;
  await orchestrator.executeSearchJob({ searchId: subA.searchId, platform: "avito" });
  await queue.drain();

  assert.deepEqual(
    delivered.filter((d) => d.chatId === 101).map((d) => d.externalId),
    ["5"],
  );
  assert.deepEqual(
    delivered.filter((d) => d.chatId === 202).map((d) => d.externalId).sort(),
    ["2", "3", "4", "5"],
  );
  // Chat 101 skipped 3 items BEFORE preparePhoto, so photoCalls = 1 (for item 5) + 4 (for Chat 202) = 5!
  assert.equal(photoCalls, 5);

  const markupNamed = buildListingMarkup({
    jobId: 42,
    subscriptionId: 1,
    chatId: 101,
    searchLabel: "A",
    platform: "avito",
    attempts: 0,
    listing: makeItem({ seller: "TrendStore" }),
  });
  assert.equal(markupNamed.inline_keyboard.length, 2);
  assert.equal(markupNamed.inline_keyboard[1]![0]!.callback_data, "blk:42");

  const markupGuest = buildListingMarkup({
    jobId: 43,
    subscriptionId: 1,
    chatId: 101,
    searchLabel: "A",
    platform: "avito",
    attempts: 0,
    listing: makeItem({ seller: "Пользователь" }),
  });
  assert.equal(markupGuest.inline_keyboard.length, 1);

  await queue.close();
  await storage.close();
});

test("TelegramBot manages per-search filters, blk:<jobId> card button without editMessageText, and /blacklist", async () => {
  const storage = new SqliteStorage(":memory:");
  const registry = new AdapterRegistry([new AvitoAdapter()]);
  const api = new MockBotApi();
  const bot = new TelegramBot(storage, registry, api);

  await bot.initCommands();
  assert.ok(api.commands.some((c) => c.command === "blacklist"));

  const sub = await storage.ensureSubscription({
    telegramUserId: 10,
    chatId: 500,
    platform: "avito",
    canonicalUrl: "https://www.avito.ru/all/telefony?s=104",
    rawUrl: "https://www.avito.ru/all/telefony?s=104",
    label: "iPhone",
  });

  // Open searches list -> click Filters -> toggle Only New -> set Stop-Words -> clear Stop-Words.
  await bot.handleUpdate({
    update_id: 1,
    message: { message_id: 1, chat: { id: 500 }, from: { id: 10 }, text: MENU_BTN_SEARCHES },
  });
  await bot.handleUpdate({
    update_id: 2,
    callback_query: {
      id: "cb-flt",
      from: { id: 10 },
      message: { message_id: 10, chat: { id: 500 } },
      data: `flt:${sub.subscriptionId}`,
    },
  });
  await bot.handleUpdate({
    update_id: 3,
    callback_query: {
      id: "cb-new",
      from: { id: 10 },
      message: { message_id: 10, chat: { id: 500 } },
      data: `flt:new:${sub.subscriptionId}`,
    },
  });
  await bot.handleUpdate({
    update_id: 4,
    callback_query: {
      id: "cb-sw",
      from: { id: 10 },
      message: { message_id: 10, chat: { id: 500 } },
      data: `flt:sw:${sub.subscriptionId}`,
    },
  });
  await bot.handleUpdate({
    update_id: 5,
    message: { message_id: 11, chat: { id: 500 }, from: { id: 10 }, text: "реплика, разбит" },
  });

  let updated = await storage.getChatSubscription(500, sub.subscriptionId);
  assert.equal(updated?.filters?.onlyNew, true);
  assert.deepEqual(updated?.filters?.stopWords, ["реплика", "разбит"]);

  await bot.handleUpdate({
    update_id: 6,
    callback_query: {
      id: "cb-swclear",
      from: { id: 10 },
      message: { message_id: 10, chat: { id: 500 } },
      data: `flt:swclear:${sub.subscriptionId}`,
    },
  });
  updated = await storage.getChatSubscription(500, sub.subscriptionId);
  assert.deepEqual(updated?.filters?.stopWords, []);

  // Create a delivered job and click `blk:<jobId>` from the photo card.
  const diff = await storage.recordPollResult({
    searchId: sub.searchId,
    nowMs: 1_000,
    listings: [makeItem({ externalId: "1", seller: "Base" })],
    nextRunAtMs: 2_000,
    failures: 0,
    lastError: null,
  });
  assert.equal(diff.baseline, true);
  const diff2 = await storage.recordPollResult({
    searchId: sub.searchId,
    nowMs: 3_000,
    listings: [makeItem({ externalId: "2", seller: "PhoneLab" })],
    nextRunAtMs: 4_000,
    failures: 0,
    lastError: null,
  });
  const jobId = diff2.enqueuedJobs[0]!.jobId;
  const editsBeforeBlk = api.editedMessages.length;

  await bot.handleUpdate({
    update_id: 7,
    callback_query: {
      id: "cb-blk",
      from: { id: 10 },
      message: { message_id: 99, chat: { id: 500 } },
      data: `blk:${jobId}`,
    },
  });
  assert.equal(api.editedMessages.length, editsBeforeBlk);
  assert.match(api.sentMessages.at(-1)?.text ?? "", /PhoneLab/);

  // /blacklist -> bl:add -> text -> bl:del
  await bot.handleUpdate({
    update_id: 8,
    message: { message_id: 12, chat: { id: 500 }, from: { id: 10 }, text: "/blacklist" },
  });
  await bot.handleUpdate({
    update_id: 9,
    callback_query: {
      id: "cb-bl-add",
      from: { id: 10 },
      message: { message_id: 13, chat: { id: 500 } },
      data: "bl:add",
    },
  });
  await bot.handleUpdate({
    update_id: 10,
    message: { message_id: 14, chat: { id: 500 }, from: { id: 10 }, text: "TrendStore" },
  });
  let list = await storage.listBlockedSellers(500);
  assert.equal(list.length, 2);

  const phoneLabRow = list.find((s) => s.sellerKey === "phonelab")!;
  await bot.handleUpdate({
    update_id: 11,
    callback_query: {
      id: "cb-bl-del",
      from: { id: 10 },
      message: { message_id: 15, chat: { id: 500 } },
      data: `bl:del:${phoneLabRow.id}`,
    },
  });
  list = await storage.listBlockedSellers(500);
  assert.equal(list.length, 1);
  assert.equal(list[0]!.sellerKey, "trendstore");

  await storage.close();
});

test("TelegramBot exposes Blacklist bottom/empty-search buttons and clears stale v1 per-chat command scope once", async () => {
  const storage = new SqliteStorage(":memory:");
  const registry = new AdapterRegistry([new AvitoAdapter()]);
  const api = new MockBotApi();
  const bot = new TelegramBot(storage, registry, api, {
    knownChatIds: [7001],
  });

  const kb = buildMainReplyKeyboard();
  assert.ok(kb.keyboard.flat().some((btn) => btn.text === MENU_BTN_BLACKLIST));

  await bot.initCommands();
  assert.ok(api.commands.some((c) => c.command === "blacklist"));
  assert.deepEqual(api.deletedScopes, [{ type: "all_private_chats" }, { type: "chat", chat_id: 7001 }]);

  // Empty searches list still shows inline Blacklist button (even with 0 blocked sellers).
  await bot.handleUpdate({
    update_id: 1,
    message: { message_id: 1, chat: { id: 8002 }, from: { id: 8002 }, text: MENU_BTN_SEARCHES },
  });
  const emptySearchesMsg = api.sentMessages.at(-1)!;
  const rm = emptySearchesMsg.reply_markup as
    | { inline_keyboard?: Array<Array<{ text: string; callback_data: string }>> }
    | undefined;
  assert.ok(rm?.inline_keyboard?.flat().some((b) => b.callback_data === "bl:list"));

  // Pressing the bottom Blacklist button opens the blacklist menu, and chat 8002 scope is deleted only once.
  await bot.handleUpdate({
    update_id: 2,
    message: { message_id: 2, chat: { id: 8002 }, from: { id: 8002 }, text: MENU_BTN_BLACKLIST },
  });
  assert.match(api.sentMessages.at(-1)?.text ?? "", /Чёрный список продавцов \(0\)/);
  assert.deepEqual(api.deletedScopes, [
    { type: "all_private_chats" },
    { type: "chat", chat_id: 7001 },
    { type: "chat", chat_id: 8002 },
  ]);

  await storage.close();
});

test("MonitorOrchestrator passes waitForComplete=true on baseline and rebaseline, and false on incremental polls", async () => {
  let fakeNow = 1_700_000_000_000;
  const storage = new SqliteStorage(":memory:", () => fakeNow);
  const queue = new InMemoryQueue();
  const waitFlags: Array<boolean | undefined> = [];

  const avito: PlatformAdapter = {
    platform: "avito",
    defaultIntervalSec: 25,
    canHandleUrl: (url) => url.includes("avito.ru"),
    canonicalizeUrl: (url) => canonicalizeSearchUrl(url).canonicalUrl,
    fetchListings: async (_url, options?: AdapterFetchOptions) => {
      waitFlags.push(options?.waitForComplete);
      return [makeItem({ externalId: "1" })];
    },
  };

  const orchestrator = new MonitorOrchestrator(storage, queue, new AdapterRegistry([avito]), {
    staleRebaselineSec: 180,
    now: () => fakeNow,
  });

  const sub = await storage.ensureSubscription({
    telegramUserId: 1,
    chatId: 101,
    platform: "avito",
    canonicalUrl: "https://www.avito.ru/all/telefony?q=complete-flag",
    rawUrl: "https://www.avito.ru/all/telefony?q=complete-flag",
    label: "flag",
    intervalSec: 25,
  });

  // 1. Initial baseline -> true
  await orchestrator.executeSearchJob({ searchId: sub.searchId, platform: "avito" });
  // 2. Normal poll -> false
  fakeNow += 30_000;
  await orchestrator.executeSearchJob({ searchId: sub.searchId, platform: "avito" });
  // 3. Overdue (>180s after nextRunAt) rebaseline -> true
  fakeNow += 220_000;
  await orchestrator.executeSearchJob({ searchId: sub.searchId, platform: "avito" });

  assert.deepEqual(waitFlags, [true, false, true]);

  await queue.close();
  await storage.close();
});

test("SqliteStorage safely migrates legacy subscriptions table without stop_words/only_new and creates blocked_sellers", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "avitoparser-filters-mig-"));
  const dbPath = path.join(tmpDir, "legacy-filters.sqlite3");

  try {
    const legacy = new DatabaseSync(dbPath);
    legacy.exec(`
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
    `);
    const now = 1_700_000_000_000;
    legacy.prepare("INSERT INTO users (telegram_user_id, created_at) VALUES (1, ?)").run(now);
    legacy.prepare("INSERT INTO telegram_chats (user_id, chat_id, created_at) VALUES (1, 888, ?)").run(now);
    legacy
      .prepare(
        "INSERT INTO searches (platform, canonical_url, raw_url, next_run_at, created_at) VALUES ('avito', 'https://www.avito.ru/all', 'https://www.avito.ru/all', ?, ?)",
      )
      .run(now, now);
    legacy
      .prepare("INSERT INTO subscriptions (user_id, chat_id, search_id, label, created_at) VALUES (1, 888, 1, 'Старый', ?)")
      .run(now);
    legacy.close();

    const storage = new SqliteStorage(dbPath);
    const sub = await storage.getChatSubscription(888, 1);
    assert.ok(sub);
    assert.deepEqual(sub.filters, { stopWords: [], onlyNew: false });

    const updated = await storage.updateSubscriptionFilters(888, 1, {
      stopWords: ["реплика"],
      onlyNew: true,
    });
    assert.deepEqual(updated?.filters, { stopWords: ["реплика"], onlyNew: true });

    const blocked = await storage.addBlockedSeller(888, "SpamShop");
    assert.equal(blocked?.sellerKey, "spamshop");
    assert.equal((await storage.listBlockedSellers(888)).length, 1);

    await storage.close();
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});
