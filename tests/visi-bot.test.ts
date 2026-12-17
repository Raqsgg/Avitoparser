import assert from "node:assert/strict";
import fs from "node:fs/promises";
import http from "node:http";
import net, { type AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import sharp from "sharp";

import { AdapterRegistry } from "../src/adapters/registry.js";
import { AvitoAdapter, buildAvitoSearchMetadata } from "../src/adapters/avito/avito-adapter.js";
import {
  createHttpTelegramBotApi,
  MENU_BTN_ADD,
  MENU_BTN_HELP,
  MENU_BTN_SEARCHES,
  TelegramBot,
  type TelegramBotApi,
  type TelegramUpdate,
} from "../src/bot/telegram-bot.js";
import {
  buildListingPhotoBuffer,
  composeCollageFromBuffers,
  defaultPhotoFetcher,
  setPhotoProxyUrls,
} from "../src/core/collage.js";
import {
  buildListingMarkup,
  compactLocation,
  formatTelegramNotice,
  plainListingDescription,
  TelegramDeliveryWorker,
} from "../src/core/delivery.js";
import { buildPreEnrichCloneKey, isDuplicateCloneListing } from "../src/domain/listing-clone.js";
import type { DeliveryPayload } from "../src/domain/types.js";
import { SqliteStorage } from "../src/infra/local/sqlite-storage.js";

test("plainListingDescription strips HTML <p>/<br>/<li> tags cleanly and compactLocation simplifies regions", () => {
  assert.equal(
    plainListingDescription("<p>Добрый день!</p><p>Продаю iPhone.<br>Торг уместен.</p><ul><li>Коробка</li></ul>"),
    "Добрый день!\n\nПродаю iPhone.\nТорг уместен.\n\n• Коробка",
  );
  assert.equal(compactLocation("Республика Дагестан, Махачкала"), "Махачкала");
  assert.equal(compactLocation("Тамбовская обл., г.о. Тамбов, с. Бокино"), "с. Бокино");
});

test("formatTelegramNotice matches Visi layout, strips <p>, handles missing optional fields, and respects 1024 limit", () => {
  const full: DeliveryPayload = {
    jobId: 1,
    subscriptionId: 1,
    chatId: 101,
    searchLabel: "rx 6800 xt",
    platform: "avito",
    attempts: 0,
    listing: {
      platform: "avito",
      externalId: "123",
      url: "https://www.avito.ru/samara/123",
      title: "Asus AMD Radeon RX 6800 XT TUF Gaming 16G",
      price: "52 000 ₽",
      location: "Самарская обл., Самара",
      seller: "",
      rating: "4,9",
      reviews: "57 отзывов",
      condition: "Б/у",
      completed: "52 завершённых объявления",
      description: "<p>Для сравнения карта на уровне между Rtx 5060 ti 16 gb и Rtx 5070.</p>",
      photoUrls: [],
    },
  };

  const formatted = formatTelegramNotice(full);
  assert.equal(
    formatted,
    [
      "🆕 <b>Asus AMD Radeon RX 6800 XT TUF Gaming 16G</b>",
      "💰 <b>52 000 ₽</b>",
      "🔎 rx 6800 xt",
      "📍 Самара",
      "📋 Состояние: Б/у",
      "👤 Продавец · ⭐️ 4,9 (57 отзывов)",
      "🤝 52 завершённых объявления",
      "",
      "📝 Для сравнения карта на уровне между Rtx 5060 ti 16 gb и Rtx 5070.",
    ].join("\n"),
  );

  const sparse: DeliveryPayload = {
    ...full,
    listing: {
      ...full.listing,
      seller: "",
      rating: "",
      reviews: "",
      condition: undefined,
      completed: undefined,
      description: "<script>&test</script> " + "A".repeat(1500),
    },
  };

  const limited = formatTelegramNotice(sparse, { maxLength: 1024 });
  assert.ok(limited.length <= 1024);
  assert.doesNotMatch(limited, /Состояние:|Продавец|🤝/);
  assert.match(limited, /&lt;script&gt;&amp;test&lt;\/script&gt;/);
  assert.ok(limited.endsWith("..."));
});

test("composeCollageFromBuffers builds valid JPEGs for 1, 2, and 3 photos", async () => {
  const red = await sharp({ create: { width: 120, height: 90, channels: 3, background: { r: 220, g: 30, b: 30 } } })
    .jpeg()
    .toBuffer();
  const green = await sharp({ create: { width: 90, height: 120, channels: 3, background: { r: 30, g: 200, b: 30 } } })
    .jpeg()
    .toBuffer();
  const blue = await sharp({ create: { width: 100, height: 100, channels: 3, background: { r: 30, g: 30, b: 220 } } })
    .jpeg()
    .toBuffer();

  assert.equal(await composeCollageFromBuffers([]), null);

  const one = await composeCollageFromBuffers([red]);
  assert.ok(one);
  const oneMeta = await sharp(one).metadata();
  assert.equal(oneMeta.format, "jpeg");
  assert.ok((oneMeta.width ?? 0) >= 720);

  const two = await composeCollageFromBuffers([red, green]);
  assert.ok(two);
  const twoMeta = await sharp(two).metadata();
  assert.equal(twoMeta.width, 1280);
  assert.equal(twoMeta.height, 1280);

  const three = await composeCollageFromBuffers([red, green, blue]);
  assert.ok(three);
  const threeMeta = await sharp(three).metadata();
  assert.equal(threeMeta.width, 1280);
  assert.equal(threeMeta.height, 1280);
});

class MockTelegramBotApi implements TelegramBotApi {
  sentMessages: Array<{ chat_id: number; text: string; reply_markup?: unknown }> = [];
  sentVideos: Array<{ chat_id: number; videoFileId?: string; caption?: string; reply_markup?: unknown }> = [];
  editedMessages: Array<{ chat_id: number; message_id: number; text: string; reply_markup?: unknown }> = [];
  callbackAnswers: Array<{ id: string; text?: string | undefined }> = [];
  commands: Array<{ command: string; description: string }> = [];

  async setMyCommands(commands: Array<{ command: string; description: string }>) {
    this.commands = commands;
  }
  async getUpdates(_offset: number, _timeoutSec: number, _signal?: AbortSignal): Promise<TelegramUpdate[]> {
    return [];
  }
  async sendMessage(params: { chat_id: number; text: string; reply_markup?: unknown }) {
    this.sentMessages.push(params);
    return { message_id: this.sentMessages.length };
  }
  async sendVideo(params: { chat_id: number; videoFileId?: string; caption?: string; reply_markup?: unknown }) {
    this.sentVideos.push(params);
    return { message_id: 99, file_id: "cached-video-id-1" };
  }
  async editMessageText(params: { chat_id: number; message_id: number; text: string; reply_markup?: unknown }) {
    this.editedMessages.push(params);
  }
  async answerCallbackQuery(id: string, text?: string) {
    this.callbackAnswers.push({ id, text });
  }
}

test("TelegramBot supports start video + cached file_id, adding/listing/deleting searches without /pause", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "pulse-bot-test-"));
  const videoPath = path.join(tmpDir, "start.mp4");
  await fs.writeFile(videoPath, Buffer.from("fake-mp4-bytes"));

  const storage = new SqliteStorage(":memory:");
  const avito = new AvitoAdapter();
  avito.inspectSearch = async (url) => {
    if (url.includes("telefony")) {
      return buildAvitoSearchMetadata(url, {
        location: "Во всех регионах",
        breadcrumbs: "Электроника › Телефоны › Мобильные телефоны",
        lastCrumb: "Мобильные телефоны",
        totalCount: 1_420_887,
        sortTitle: "По дате",
      });
    }
    return buildAvitoSearchMetadata(url);
  };
  const registry = new AdapterRegistry([avito]);
  const api = new MockTelegramBotApi();
  const addedSearchIds: number[] = [];

  const bot = new TelegramBot(storage, registry, api, {
    brand: { brandName: "Pulse", startVideoPath: videoPath },
    onSearchAdded: (searchId) => {
      addedSearchIds.push(searchId);
    },
  });

  await bot.initCommands();
  assert.ok(!api.commands.some((c) => c.command === "pause"));
  assert.ok(api.commands.some((c) => c.command === "searches"));

  // First /start uploads video and caches file_id; second /start reuses cached file_id.
  await bot.handleUpdate({
    update_id: 1,
    message: { message_id: 1, chat: { id: 555 }, from: { id: 777, username: "alice" }, text: "/start" },
  });
  await bot.handleUpdate({
    update_id: 2,
    message: { message_id: 2, chat: { id: 555 }, from: { id: 777, username: "alice" }, text: "/start" },
  });
  assert.equal(api.sentVideos.length, 2);
  assert.equal(api.sentVideos[0]!.videoFileId, undefined);
  assert.equal(api.sentVideos[1]!.videoFileId, "cached-video-id-1");
  assert.match(api.sentVideos[0]!.caption ?? "", /Pulse/);

  // Add flow via menu button -> Avito URL -> custom label.
  await bot.handleUpdate({
    update_id: 3,
    message: { message_id: 3, chat: { id: 555 }, from: { id: 777 }, text: MENU_BTN_ADD },
  });
  await bot.handleUpdate({
    update_id: 4,
    message: {
      message_id: 4,
      chat: { id: 555 },
      from: { id: 777 },
      text: "https://m.avito.ru/all/telefony?s=104&utm_source=tg",
    },
  });
  await bot.handleUpdate({
    update_id: 5,
    message: { message_id: 5, chat: { id: 555 }, from: { id: 777 }, text: "айфоны" },
  });
  assert.equal(addedSearchIds.length, 1);
  // First link preview uses inspectSearch -> edits progress message into Visi-style summary without proxy jargon or em-dashes.
  const previewText = api.editedMessages[0]!.text;
  assert.match(previewText, /Во всех регионах/);
  assert.match(previewText, /Электроника › Телефоны › Мобильные телефоны/);
  assert.match(previewText, /Фильтров нет - вся рубрика/);
  assert.match(previewText, /1[\s\u00a0]420[\s\u00a0]887 объявлений/);
  assert.match(previewText, /вся рубрика без фильтров/i);
  assert.doesNotMatch(previewText, /домашнем IP|прокси|—/i);

  const subs = await storage.listChatSubscriptions(555);
  assert.equal(subs.length, 1);
  assert.equal(subs[0]!.label, "айфоны");
  assert.equal(subs[0]!.canonicalUrl, "https://www.avito.ru/all/telefony?s=104");

  const filteredMeta = buildAvitoSearchMetadata("https://www.avito.ru/samara?q=rx+6800+xt&pmin=10000&pmax=50000", {
    location: "Самара",
    totalCount: 12,
  });
  assert.equal(filteredMeta.isBroad, false);
  assert.match(filteredMeta.priceSummary ?? "", /от 10[\s\u00a0]000 ₽ до 50[\s\u00a0]000 ₽/);
  assert.match(filteredMeta.filtersSummary ?? "", /rx 6800 xt/);

  // Direct link paste -> inline auto label callback.
  await bot.handleUpdate({
    update_id: 6,
    message: {
      message_id: 6,
      chat: { id: 555 },
      from: { id: 777 },
      text: "https://www.avito.ru/all/tovary_dlya_kompyutera/komplektuyuschie/videokarty-ASgBAgICAkTGB~pm7gmmZw?cd=1",
    },
  });
  await bot.handleUpdate({
    update_id: 7,
    callback_query: {
      id: "cb-auto",
      from: { id: 777 },
      message: { message_id: 10, chat: { id: 555 } },
      data: "label:auto",
    },
  });
  const afterAuto = await storage.listChatSubscriptions(555);
  assert.equal(afterAuto.length, 2);
  assert.equal(afterAuto[1]!.label, "videokarty");

  // List searches & delete first one via inline button.
  await bot.handleUpdate({
    update_id: 8,
    message: { message_id: 8, chat: { id: 555 }, from: { id: 777 }, text: MENU_BTN_SEARCHES },
  });
  await bot.handleUpdate({
    update_id: 9,
    callback_query: {
      id: "cb-del",
      from: { id: 777 },
      message: { message_id: 12, chat: { id: 555 } },
      data: `del:${subs[0]!.subscriptionId}`,
    },
  });
  assert.equal((await storage.listChatSubscriptions(555)).length, 1);
  assert.ok(api.editedMessages.at(-1)!.text.includes("videokarty"));

  // /help & /menu work cleanly.
  await bot.handleUpdate({
    update_id: 10,
    message: { message_id: 10, chat: { id: 555 }, from: { id: 777 }, text: MENU_BTN_HELP },
  });
  await bot.handleUpdate({
    update_id: 11,
    message: { message_id: 11, chat: { id: 555 }, from: { id: 777 }, text: "/menu" },
  });
  assert.ok(api.sentMessages.at(-1)!.text.includes("Кнопки меню"));

  // Missing video falls back smoothly to text message.
  const botNoVideo = new TelegramBot(storage, registry, api, {
    brand: { brandName: "Pulse", startVideoPath: path.join(tmpDir, "missing.mp4") },
  });
  const beforeMsgs = api.sentMessages.length;
  await botNoVideo.handleUpdate({
    update_id: 12,
    message: { message_id: 12, chat: { id: 888 }, from: { id: 888 }, text: "/start" },
  });
  assert.equal(api.sentMessages.length, beforeMsgs + 1);

  await storage.close();
  await fs.rm(tmpDir, { recursive: true, force: true });
});

test("TelegramDeliveryWorker pre-builds prepared photo buffers concurrently ahead of per-chat send", async () => {
  const storage = new SqliteStorage(":memory:");
  let fakeNow = 1_700_000_000_000;
  const sub = await storage.ensureSubscription({
    telegramUserId: 1,
    chatId: 505,
    platform: "avito",
    canonicalUrl: "https://www.avito.ru/samara",
    rawUrl: "https://www.avito.ru/samara",
    label: "Самара",
  });
  await storage.recordPollResult({ searchId: sub.searchId, nowMs: fakeNow, listings: [], nextRunAtMs: fakeNow + 1000, failures: 0, lastError: null });
  const diff = await storage.recordPollResult({
    searchId: sub.searchId,
    nowMs: fakeNow + 1000,
    listings: [
      {
        platform: "avito",
        externalId: "900",
        url: "https://www.avito.ru/samara/900",
        title: "Card 900",
        price: "10 000 ₽",
        location: "Самара",
        seller: "Юлия",
        rating: "5,0",
        reviews: "10 отзывов",
        description: "<p>Отличный телефон</p>",
        photoUrls: ["https://img.avito.st/900.jpg"],
      },
    ],
    nextRunAtMs: fakeNow + 2000,
    failures: 0,
    lastError: null,
  });

  const seenBuffers: Array<Buffer | null | undefined> = [];
  const worker = new TelegramDeliveryWorker(
    storage,
    async (_payload, prepared) => {
      seenBuffers.push(prepared);
      return { messageId: 77, hasPhoto: Boolean(prepared) };
    },
    0,
    () => fakeNow,
    async () => Buffer.from("jpeg-ready"),
    2,
  );

  await worker.handle(diff.enqueuedJobs[0]!);
  assert.equal(seenBuffers.length, 1);
  assert.equal(seenBuffers[0]?.toString(), "jpeg-ready");
  await storage.close();
});

test("defaultPhotoFetcher retries once on transient HTTP 503 and isDuplicateCloneListing normalizes NBSP prices", async () => {
  const realFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = (async () => {
    calls += 1;
    if (calls === 1) {
      return new Response("upstream busy", { status: 503 });
    }
    return new Response(Uint8Array.from([1, 2, 3, 4]), {
      status: 200,
      headers: { "content-type": "image/jpeg" },
    });
  }) as typeof fetch;

  try {
    const buf = await defaultPhotoFetcher("https://80.img.avito.st/image/1/test.jpg", 1);
    assert.ok(buf);
    assert.equal(buf.length, 4);
    assert.equal(calls, 2);
  } finally {
    globalThis.fetch = realFetch;
  }

  assert.equal(
    isDuplicateCloneListing(
      { title: "iPhone 17, 256 ГБ", price: "73\u00a0990 ₽", seller: "Константин", description: "" },
      { title: "iphone 17,  256 гб", price: "73 990 ₽", seller: "константин", description: "" },
    ),
    true,
  );
  assert.equal(
    isDuplicateCloneListing(
      { title: "iPhone 17, 256 ГБ", price: "73 990 ₽", seller: "Константин", description: "" },
      { title: "iPhone 17, 256 ГБ", price: "73 990 ₽", seller: "Мария", description: "" },
    ),
    false,
  );
});

test("TelegramBot completes label:auto even when answerCallbackQuery fails as expired and HTTP API retries fetch failed", async () => {
  const storage = new SqliteStorage(":memory:");
  const avito = new AvitoAdapter();
  avito.inspectSearch = async (url) => buildAvitoSearchMetadata(url);
  const registry = new AdapterRegistry([avito]);

  const api = new MockTelegramBotApi();
  api.answerCallbackQuery = async () => {
    throw new Error("Bad Request: query is too old and response timeout expired or query ID is invalid");
  };

  const warnings: string[] = [];
  const added: number[] = [];
  const bot = new TelegramBot(storage, registry, api, {
    onSearchAdded: (searchId) => {
      added.push(searchId);
    },
    logger: (line) => warnings.push(line),
  });

  await bot.handleUpdate({
    update_id: 100,
    message: {
      message_id: 100,
      chat: { id: 901 },
      from: { id: 901 },
      text: "https://www.avito.ru/all/tovary_dlya_kompyutera/videokarty?s=104",
    },
  });
  await bot.handleUpdate({
    update_id: 101,
    callback_query: {
      id: "expired-cb-1",
      from: { id: 901 },
      message: { message_id: 101, chat: { id: 901 } },
      data: "label:auto",
    },
  });

  const subs = await storage.listChatSubscriptions(901);
  assert.equal(subs.length, 1);
  assert.equal(added.length, 1);
  assert.match(api.sentMessages.at(-1)?.text ?? "", /добавлен/);
  assert.ok(warnings.some((w) => w.includes("query is too old")));

  const realFetch = globalThis.fetch;
  let attempts = 0;
  globalThis.fetch = (async () => {
    attempts += 1;
    if (attempts === 1) {
      throw new TypeError("fetch failed", { cause: Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }) });
    }
    return new Response(JSON.stringify({ ok: true, result: { message_id: 55 } }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;

  try {
    const httpApi = createHttpTelegramBotApi("token-123", 1);
    const res = await httpApi.sendMessage({ chat_id: 901, text: "hello" });
    assert.equal(res.message_id, 55);
    assert.equal(attempts, 2);
  } finally {
    globalThis.fetch = realFetch;
  }

  await storage.close();
});

test("buildListingPhotoBuffer uses 4th spare URL when one of the first 3 photo downloads fails", async () => {
  const sample = await sharp({ create: { width: 700, height: 700, channels: 3, background: { r: 20, g: 140, b: 210 } } })
    .jpeg()
    .toBuffer();
  const seenUrls: string[] = [];
  const collage = await buildListingPhotoBuffer(
    [
      "https://70.img.avito.st/fail-1.jpg",
      "https://b20.img.avito.st/fail-2.jpg",
      "https://60.img.avito.st/fail-3.jpg",
      "https://40.img.avito.st/spare-4.jpg",
    ],
    async (url) => {
      seenUrls.push(url);
      return url.includes("spare-4") ? sample : null;
    },
  );
  assert.ok(collage);
  assert.equal(seenUrls.length, 4);
});

test("buildListingPhotoBuffer gathers a 3-photo collage from URLs #4-#6 when #1-#3 fail", async () => {
  const sample = await sharp({ create: { width: 700, height: 700, channels: 3, background: { r: 20, g: 140, b: 210 } } })
    .jpeg()
    .toBuffer();
  const seenUrls: string[] = [];
  const collage = await buildListingPhotoBuffer(
    [
      "https://70.img.avito.st/fail-1.jpg",
      "https://b20.img.avito.st/fail-2.jpg",
      "https://60.img.avito.st/fail-3.jpg",
      "https://40.img.avito.st/ok-4.jpg",
      "https://50.img.avito.st/ok-5.jpg",
      "https://80.img.avito.st/ok-6.jpg",
      "https://90.img.avito.st/unused-7.jpg",
    ],
    async (url) => {
      seenUrls.push(url);
      return url.includes("ok-") ? sample : null;
    },
  );
  assert.ok(collage);
  const meta = await sharp(collage).metadata();
  assert.equal(meta.width, 1280);
  assert.equal(meta.height, 1280);
  assert.equal(seenUrls.length, 6);
});

test("defaultPhotoFetcher falls back through configured proxy when direct fetch fails", async () => {
  const jpeg = await sharp({ create: { width: 80, height: 80, channels: 3, background: { r: 10, g: 180, b: 90 } } })
    .jpeg()
    .toBuffer();

  const targetServer = http.createServer((_req, res) => {
    res.writeHead(200, { "content-type": "image/jpeg", "content-length": String(jpeg.length) });
    res.end(jpeg);
  });
  await new Promise<void>((r) => targetServer.listen(0, "127.0.0.1", r));
  const targetPort = (targetServer.address() as AddressInfo).port;

  // Reserve a closed port so direct fetch immediately hits ECONNREFUSED.
  const deadProbe = net.createServer();
  await new Promise<void>((r) => deadProbe.listen(0, "127.0.0.1", r));
  const deadPort = (deadProbe.address() as AddressInfo).port;
  await new Promise<void>((r) => deadProbe.close(() => r()));

  let proxyConnectHits = 0;
  const proxySockets = new Set<net.Socket>();
  const httpProxy = net.createServer((client) => {
    proxySockets.add(client);
    client.once("close", () => proxySockets.delete(client));
    let headerBuf = Buffer.alloc(0);
    let peer: net.Socket | null = null;
    client.on("data", (chunk) => {
      if (peer) {
        peer.write(chunk);
        return;
      }
      headerBuf = Buffer.concat([headerBuf, chunk]);
      const idx = headerBuf.indexOf("\r\n\r\n");
      if (idx < 0) return;
      const leftover = headerBuf.subarray(idx + 4);
      proxyConnectHits += 1;
      peer = net.createConnection({ host: "127.0.0.1", port: targetPort }, () => {
        client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        if (leftover.length > 0) peer!.write(leftover);
      });
      proxySockets.add(peer);
      peer.once("close", () => proxySockets.delete(peer!));
      peer.on("data", (d) => client.write(d));
      peer.on("close", () => client.destroy());
      peer.on("error", () => client.destroy());
    });
    client.on("close", () => peer?.destroy());
  });
  await new Promise<void>((r) => httpProxy.listen(0, "127.0.0.1", r));
  const proxyPort = (httpProxy.address() as AddressInfo).port;

  setPhotoProxyUrls([`http://127.0.0.1:${proxyPort}`]);
  try {
    const result = await defaultPhotoFetcher(`http://127.0.0.1:${deadPort}/photo.jpg`, 1, {
      allowHttpLoopback: true,
    });
    assert.ok(result);
    assert.equal(proxyConnectHits, 1);
    assert.deepEqual(result, jpeg);
  } finally {
    setPhotoProxyUrls([]);
    for (const s of proxySockets) s.destroy();
    await new Promise<void>((r) => httpProxy.close(() => r()));
    await new Promise<void>((r) => targetServer.close(() => r()));
  }
});

test("isDuplicateCloneListing and buildPreEnrichCloneKey deduplicate guest clones by rating+reviews without merging distinct sellers", () => {
  const baseCard = {
    title: "iPhone 15 Pro, 1 ТБ, SIM + eSIM",
    price: "73 200 ₽",
    seller: "ЯБЛОЧНЫЙ САД",
    rating: "5",
    reviews: "95 отзывов",
    description: "Гарантия 1 год",
  };
  const guestClone = {
    title: "iPhone 15 Pro, 1 ТБ, SIM + eSIM",
    price: "73\u00a0200 ₽",
    seller: "",
    rating: "5,0",
    reviews: "95 отзывов",
    description: "",
  };
  assert.equal(isDuplicateCloneListing(baseCard, guestClone), true);

  const otherNamedSeller = { ...guestClone, seller: "Анна", rating: "5,0", reviews: "95 отзывов" };
  const namedBase = { ...baseCard, seller: "Константин" };
  assert.equal(isDuplicateCloneListing(namedBase, otherNamedSeller), false);

  const newbieA = { ...guestClone, rating: "5,0", reviews: "1 отзыв" };
  const newbieB = { ...guestClone, rating: "5", reviews: "1 отзыв" };
  assert.equal(isDuplicateCloneListing(newbieA, newbieB), false);

  assert.equal(
    buildPreEnrichCloneKey({ ...guestClone, rating: "5", reviews: "95 отзывов" }),
    buildPreEnrichCloneKey({ ...guestClone, rating: "5,0", reviews: "95 отзывов" }),
  );
  assert.equal(buildPreEnrichCloneKey(newbieA), null);
});

test("TelegramBot handleCallback runs answerCallbackQuery and editMessageText concurrently", async () => {
  const storage = new SqliteStorage(":memory:");
  await storage.ensureSubscription({
    telegramUserId: 77,
    chatId: 7701,
    platform: "avito",
    canonicalUrl: "https://www.avito.ru/all/telefony",
    rawUrl: "https://www.avito.ru/all/telefony",
    label: "Телефоны",
  });
  const registry = new AdapterRegistry([new AvitoAdapter()]);
  const api = new MockTelegramBotApi();

  let editStarted = false;
  let releaseAnswer!: () => void;
  const answerGate = new Promise<void>((resolve) => {
    releaseAnswer = resolve;
  });

  api.answerCallbackQuery = async (id, text) => {
    api.callbackAnswers.push({ id, text });
    await answerGate;
  };
  api.editMessageText = async (params) => {
    editStarted = true;
    api.editedMessages.push(params);
    releaseAnswer();
  };

  const bot = new TelegramBot(storage, registry, api);
  // If answerCallbackQuery were awaited before editMessageText, this would deadlock.
  await Promise.race([
    bot.handleUpdate({
      update_id: 201,
      callback_query: {
        id: "cb-concurrent",
        from: { id: 77 },
        message: { message_id: 50, chat: { id: 7701 } },
        data: "searches:list",
      },
    }),
    new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error("handleCallback blocked sequentially on answerCallbackQuery")), 1_000),
    ),
  ]);

  assert.equal(editStarted, true);
  assert.equal(api.callbackAnswers.length, 1);
  assert.equal(api.editedMessages.length, 1);
  await storage.close();
});

test("TelegramBot startPolling continues polling immediately while slow updates run per-chat", async () => {
  const storage = new SqliteStorage(":memory:");
  const avito = new AvitoAdapter();
  let inspectStarted!: () => void;
  const inspectStartedPromise = new Promise<void>((resolve) => {
    inspectStarted = resolve;
  });
  let releaseInspect!: () => void;
  const inspectGate = new Promise<void>((resolve) => {
    releaseInspect = resolve;
  });
  avito.inspectSearch = async (url) => {
    inspectStarted();
    await inspectGate;
    return buildAvitoSearchMetadata(url);
  };

  const registry = new AdapterRegistry([avito]);
  const api = new MockTelegramBotApi();

  let secondPollStarted!: () => void;
  const secondPollPromise = new Promise<void>((resolve) => {
    secondPollStarted = resolve;
  });
  let thirdPollStarted!: () => void;
  const thirdPollPromise = new Promise<void>((resolve) => {
    thirdPollStarted = resolve;
  });

  let pollCount = 0;
  let bot!: TelegramBot;
  api.getUpdates = async (offset, _timeoutSec, signal) => {
    pollCount += 1;
    if (pollCount === 1) {
      return [
        {
          update_id: 10,
          message: {
            message_id: 1,
            chat: { id: 8801 },
            from: { id: 8801 },
            text: "https://www.avito.ru/all/telefony?s=104",
          },
        },
        {
          update_id: 11,
          message: {
            message_id: 2,
            chat: { id: 8801 },
            from: { id: 8801 },
            text: MENU_BTN_SEARCHES,
          },
        },
      ];
    }
    if (pollCount === 2) {
      secondPollStarted();
      return [
        {
          update_id: 12,
          message: {
            message_id: 3,
            chat: { id: 8802 },
            from: { id: 8802 },
            text: "/menu",
          },
        },
      ];
    }
    if (pollCount === 3) {
      thirdPollStarted();
    }
    await new Promise<void>((resolve) => {
      if (signal?.aborted) {
        resolve();
        return;
      }
      signal?.addEventListener("abort", () => resolve(), { once: true });
    });
    return [];
  };

  bot = new TelegramBot(storage, registry, api);
  const pollLoop = bot.startPolling();

  // Wait for slow update #10 (inspectSearch) to start, and verify poll #2 and poll #3
  // run immediately without waiting for inspectSearch to finish, AND chat 8802 gets /menu instantly.
  await inspectStartedPromise;
  await secondPollPromise;
  await thirdPollPromise;

  // Give chat 8802's fast /menu handler a tick to send its reply while chat 8801 is still blocked on inspectSearch.
  await new Promise((r) => setTimeout(r, 30));
  assert.ok(api.sentMessages.some((m) => m.chat_id === 8802 && m.text.includes("Кнопки меню")));
  assert.equal(await storage.getBotState("telegram_update_offset"), "13");

  // Chat 8801's second update (#11 MENU_BTN_SEARCHES) must stay ordered behind #10.
  assert.ok(!api.sentMessages.some((m) => m.chat_id === 8801 && m.text.includes("пока нет активных поисков")));

  releaseInspect();
  // Wait briefly for chat 8801 chain (#10 then #11) to finish, then stop polling cleanly.
  await new Promise((r) => setTimeout(r, 50));
  bot.stop();
  await pollLoop;

  assert.ok(api.sentMessages.some((m) => m.chat_id === 8801 && m.text.includes("пока нет активных поисков")));
  await storage.close();
});

test("TelegramDeliveryWorker.upgradeDelivered edits message in-place when Stage-2 details arrive", async () => {
  let fakeNow = 1_700_000_000_000;
  const storage = new SqliteStorage(":memory:", () => fakeNow);
  await storage.ensureSubscription({
    telegramUserId: 1,
    chatId: 901,
    platform: "avito",
    canonicalUrl: "https://www.avito.ru/all/telefony?s=104",
    rawUrl: "https://www.avito.ru/all/telefony?s=104",
    label: "gpu",
  });

  await storage.recordPollResult({
    searchId: 1,
    nowMs: fakeNow,
    listings: [],
    nextRunAtMs: fakeNow + 15_000,
    failures: 0,
    lastError: null,
  });

  fakeNow += 15_000;
  const diff = await storage.recordPollResult({
    searchId: 1,
    nowMs: fakeNow,
    listings: [
      {
        platform: "avito",
        externalId: "4200",
        url: "https://www.avito.ru/item/4200",
        title: "RTX 3060 12GB",
        price: "25 000 ₽",
        location: "Казань",
        seller: "",
        rating: "",
        reviews: "",
        description: "",
        photoUrls: ["https://img.example/636_1.jpg"],
      },
    ],
    nextRunAtMs: fakeNow + 15_000,
    failures: 0,
    lastError: null,
  });

  assert.equal(diff.enqueuedJobs.length, 1);
  const job = diff.enqueuedJobs[0]!;
  const preparedUrls: string[][] = [];
  const updates: Array<{
    messageId: number;
    hasPhoto: boolean;
    hasNewBuffer: boolean;
    seller: string;
    markupButtons: string[];
  }> = [];

  const worker = new TelegramDeliveryWorker(
    storage,
    async () => ({ messageId: 42, hasPhoto: true }),
    0,
    () => fakeNow,
    async (payload) => {
      preparedUrls.push([...payload.listing.photoUrls]);
      return Buffer.from(`photo:${payload.listing.photoUrls.join(",")}`);
    },
    2,
    async (messageId, payload, options) => {
      const markup = buildListingMarkup(payload);
      updates.push({
        messageId,
        hasPhoto: options.hasPhoto,
        hasNewBuffer: Boolean(options.preparedPhoto),
        seller: payload.listing.seller,
        markupButtons: markup.inline_keyboard.flat().map((b) => b.text),
      });
    },
  );

  await worker.handle(job);
  assert.equal(preparedUrls.length, 1);

  const stage1Urls = [...job.listing.photoUrls];
  const enrichedListing = {
    ...job.listing,
    seller: "Вероника",
    condition: "Б/у",
    description: "FurMark 15 минут без перегрева",
    photoUrls: ["https://img.example/1280_1.jpg", "https://img.example/1280_2.jpg"],
  };
  await storage.updateListingDetails("avito", "4200", enrichedListing);
  job.listing = enrichedListing;

  const didUpgrade = await worker.upgradeDelivered(job, stage1Urls);
  assert.equal(didUpgrade, true);
  assert.equal(preparedUrls.length, 2);
  assert.deepEqual(preparedUrls[1], ["https://img.example/1280_1.jpg", "https://img.example/1280_2.jpg"]);
  assert.equal(updates.length, 1);
  assert.equal(updates[0]!.messageId, 42);
  assert.equal(updates[0]!.hasPhoto, true);
  assert.equal(updates[0]!.hasNewBuffer, true);
  assert.equal(updates[0]!.seller, "Вероника");
  assert.ok(updates[0]!.markupButtons.some((t) => t.includes("Скрыть «Вероника»")));

  await storage.close();
});

test("formatTelegramNotice shows and strips Stage-1 pending indicator, and clearStage1Notice clears without re-sending photo", async () => {
  let fakeNow = 1_700_000_000_000;
  const storage = new SqliteStorage(":memory:", () => fakeNow);
  await storage.ensureSubscription({
    telegramUserId: 1,
    chatId: 902,
    platform: "avito",
    canonicalUrl: "https://www.avito.ru/all/telefony?s=104",
    rawUrl: "https://www.avito.ru/all/telefony?s=104",
    label: "gpu",
  });

  await storage.recordPollResult({
    searchId: 1,
    nowMs: fakeNow,
    listings: [],
    nextRunAtMs: fakeNow + 15_000,
    failures: 0,
    lastError: null,
  });

  fakeNow += 15_000;
  const diff = await storage.recordPollResult({
    searchId: 1,
    nowMs: fakeNow,
    listings: [
      {
        platform: "avito",
        externalId: "4201",
        url: "https://www.avito.ru/item/4201",
        title: "RTX 4070 Super",
        price: "55 000 ₽",
        location: "Москва",
        seller: "",
        rating: "",
        reviews: "",
        description: "",
        photoUrls: ["https://img.example/636_a.jpg"],
      },
    ],
    nextRunAtMs: fakeNow + 15_000,
    failures: 0,
    lastError: null,
  });

  const job = diff.enqueuedJobs[0]!;
  job.stage1Pending = true;

  const pendingHtml = formatTelegramNotice(job, { stagePending: true });
  assert.match(pendingHtml, /Догружаю описание и HD-фото/);
  const finalHtml = formatTelegramNotice({ ...job, stage1Pending: false });
  assert.doesNotMatch(finalHtml, /Догружаю описание и HD-фото/);

  const sentHtmls: string[] = [];
  const clearedUpdates: Array<{ messageId: number; hasPhoto: boolean; hasBuffer: boolean; html: string }> = [];

  const worker = new TelegramDeliveryWorker(
    storage,
    async (payload) => {
      sentHtmls.push(formatTelegramNotice(payload));
      return { messageId: 77, hasPhoto: true };
    },
    0,
    () => fakeNow,
    async () => Buffer.from("stage1-photo"),
    2,
    async (messageId, payload, options) => {
      clearedUpdates.push({
        messageId,
        hasPhoto: options.hasPhoto,
        hasBuffer: Boolean(options.preparedPhoto),
        html: formatTelegramNotice(payload),
      });
    },
  );

  await worker.handle(job);
  assert.equal(sentHtmls.length, 1);
  assert.match(sentHtmls[0]!, /Догружаю описание и HD-фото/);

  await worker.clearStage1Notice(job);
  assert.equal(clearedUpdates.length, 1);
  assert.equal(clearedUpdates[0]!.messageId, 77);
  assert.equal(clearedUpdates[0]!.hasPhoto, true);
  assert.equal(clearedUpdates[0]!.hasBuffer, false);
  assert.doesNotMatch(clearedUpdates[0]!.html, /Догружаю описание и HD-фото/);

  await storage.close();
});
