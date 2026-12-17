import fs from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import { buildAvitoSearchMetadata } from "../adapters/avito/avito-adapter.js";
import { AdapterRegistry } from "../adapters/registry.js";
import { getPlatformLogger } from "../core/logger.js";
import { canonicalizeSearchUrl } from "../domain/canonicalize.js";
import { parseStopWordsInput } from "../domain/listing-filter.js";
import type { BlockedSeller, PlatformId, SearchMetadata, UserSubscriptionSummary } from "../domain/types.js";
import type { StoragePort } from "../ports/storage.js";
import { buildHelpText, buildStartCaption, escapeBotHtml, type BotBrandConfig, loadBotBrandConfig } from "./brand.js";
import { formatNetworkError, telegramFetchWithRetry } from "./telegram-fetch.js";

export const MENU_BTN_ADD = "➕ Добавить поиск";
export const MENU_BTN_SEARCHES = "📋 Мои поиски";
export const MENU_BTN_BLACKLIST = "🚫 Чёрный список";
export const MENU_BTN_HELP = "❓ Помощь";

export type BotCommandScope =
  | { type: "default" }
  | { type: "all_private_chats" }
  | { type: "chat"; chat_id: number };

export const BOT_COMMANDS: Array<{ command: string; description: string }> = [
  { command: "start", description: "Запустить бота и показать меню" },
  { command: "add", description: "Добавить ссылку на поиск" },
  { command: "searches", description: "Мои активные поиски" },
  { command: "blacklist", description: "Чёрный список продавцов" },
  { command: "menu", description: "Показать нижнее меню" },
  { command: "help", description: "Как пользоваться ботом" },
];

export interface TelegramUpdate {
  update_id: number;
  message?: {
    message_id: number;
    from?: { id: number; username?: string };
    chat: { id: number; type?: string };
    text?: string;
  };
  callback_query?: {
    id: string;
    from: { id: number; username?: string };
    message?: { message_id: number; chat: { id: number } };
    data?: string;
  };
}

export interface SendMessageParams {
  chat_id: number;
  text: string;
  parse_mode?: "HTML";
  reply_markup?: unknown;
  link_preview_options?: { is_disabled: boolean };
}

export interface EditMessageTextParams {
  chat_id: number;
  message_id: number;
  text: string;
  parse_mode?: "HTML";
  reply_markup?: unknown;
  link_preview_options?: { is_disabled: boolean };
}

export interface SendVideoParams {
  chat_id: number;
  videoFileId?: string | undefined;
  videoBuffer?: Buffer | undefined;
  fileName?: string | undefined;
  caption?: string | undefined;
  parse_mode?: "HTML";
  supports_streaming?: boolean;
  reply_markup?: unknown;
}

export interface TelegramBotApi {
  setMyCommands(commands: Array<{ command: string; description: string }>, scope?: BotCommandScope): Promise<void>;
  deleteMyCommands?(scope?: BotCommandScope): Promise<void>;
  getUpdates(offset: number, timeoutSec: number, signal?: AbortSignal): Promise<TelegramUpdate[]>;
  sendMessage(params: SendMessageParams): Promise<{ message_id?: number | undefined }>;
  sendVideo(params: SendVideoParams): Promise<{ message_id?: number | undefined; file_id?: string | undefined }>;
  editMessageText(params: EditMessageTextParams): Promise<void>;
  answerCallbackQuery(callbackQueryId: string, text?: string): Promise<void>;
}

export function createHttpTelegramBotApi(botToken: string, retryDelayMs = 250): TelegramBotApi {
  const baseUrl = `https://api.telegram.org/bot${botToken}`;

  async function postJson<T>(
    method: string,
    body: unknown,
    opts: { signal?: AbortSignal | undefined; timeoutMs?: number; maxAttempts?: number } = {},
  ): Promise<T> {
    const res = await telegramFetchWithRetry(
      `${baseUrl}/${method}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      },
      {
        timeoutMs: opts.timeoutMs ?? 10_000,
        maxAttempts: opts.maxAttempts ?? 3,
        retryDelayMs,
        signal: opts.signal,
      },
    );
    const json = (await res.json()) as { ok?: boolean; description?: string; result?: T };
    if (!res.ok || !json.ok) {
      throw new Error(json.description ?? `Telegram ${method} HTTP ${res.status}`);
    }
    return json.result as T;
  }

  return {
    async setMyCommands(commands, scope) {
      await postJson("setMyCommands", { commands, ...(scope ? { scope } : {}) });
    },
    async deleteMyCommands(scope) {
      await postJson("deleteMyCommands", scope ? { scope } : {});
    },
    async getUpdates(offset, timeoutSec, signal) {
      return await postJson<TelegramUpdate[]>(
        "getUpdates",
        {
          offset,
          timeout: timeoutSec,
          allowed_updates: ["message", "callback_query"],
        },
        { signal, timeoutMs: (timeoutSec + 12) * 1000, maxAttempts: 3 },
      );
    },
    async sendMessage(params) {
      return await postJson<{ message_id?: number }>("sendMessage", params);
    },
    async sendVideo(params) {
      if (params.videoFileId) {
        const res = await postJson<{ message_id?: number; video?: { file_id?: string } }>("sendVideo", {
          chat_id: params.chat_id,
          video: params.videoFileId,
          caption: params.caption,
          parse_mode: params.parse_mode,
          supports_streaming: params.supports_streaming ?? true,
          reply_markup: params.reply_markup,
        });
        return { message_id: res.message_id, file_id: res.video?.file_id };
      }
      if (!params.videoBuffer) {
        throw new Error("Either videoFileId or videoBuffer is required for sendVideo.");
      }
      const form = new FormData();
      form.append("chat_id", String(params.chat_id));
      if (params.caption) form.append("caption", params.caption);
      if (params.parse_mode) form.append("parse_mode", params.parse_mode);
      if (params.supports_streaming !== false) form.append("supports_streaming", "true");
      if (params.reply_markup !== undefined) form.append("reply_markup", JSON.stringify(params.reply_markup));
      form.append(
        "video",
        new Blob([new Uint8Array(params.videoBuffer)], { type: "video/mp4" }),
        params.fileName ?? "start.mp4",
      );

      const res = await telegramFetchWithRetry(
        `${baseUrl}/sendVideo`,
        { method: "POST", body: form },
        { timeoutMs: 25_000, maxAttempts: 2, retryDelayMs },
      );
      const json = (await res.json()) as {
        ok?: boolean;
        description?: string;
        result?: { message_id?: number; video?: { file_id?: string } };
      };
      if (!res.ok || !json.ok) {
        throw new Error(json.description ?? `Telegram sendVideo HTTP ${res.status}`);
      }
      return {
        message_id: json.result?.message_id,
        file_id: json.result?.video?.file_id,
      };
    },
    async editMessageText(params) {
      await postJson("editMessageText", params);
    },
    async answerCallbackQuery(callbackQueryId, text) {
      await postJson("answerCallbackQuery", { callback_query_id: callbackQueryId, text });
    },
  };
}

export function buildMainReplyKeyboard() {
  return {
    keyboard: [
      [{ text: MENU_BTN_ADD }, { text: MENU_BTN_SEARCHES }],
      [{ text: MENU_BTN_BLACKLIST }, { text: MENU_BTN_HELP }],
    ],
    resize_keyboard: true,
    is_persistent: true,
  };
}

export function deriveSearchLabel(canonicalUrl: string, platform: PlatformId): string {
  try {
    const parsed = new URL(canonicalUrl);
    const segments = parsed.pathname
      .split("/")
      .map((s) => s.trim())
      .filter(Boolean);
    const last = segments.at(-1) ?? "";
    const cleaned = last
      .replace(/-[A-Za-z0-9_~]{10,}$/, "")
      .replace(/^category-/, "")
      .replace(/[-_]+/g, " ")
      .trim();
    if (cleaned.length >= 2) {
      return cleaned.slice(0, 60);
    }
  } catch {
    // Fallback below.
  }
  return platform.toUpperCase();
}

function extractFirstUrl(text: string): string | null {
  const match = text.match(/https?:\/\/\S+/i);
  return match ? match[0] : null;
}

type ChatDialogState =
  | { step: "awaiting_url" }
  | {
      step: "awaiting_label";
      telegramUserId: number;
      username?: string | undefined;
      platform: PlatformId;
      canonicalUrl: string;
      rawUrl: string;
      suggestedLabel: string;
    }
  | {
      step: "awaiting_stop_words";
      subscriptionId: number;
    }
  | {
      step: "awaiting_block_seller";
    };

export interface TelegramBotOptions {
  brand?: BotBrandConfig | undefined;
  onSearchAdded?: ((searchId: number, platform: PlatformId) => Promise<void> | void) | undefined;
  getProxyUrl?: (() => string | undefined) | undefined;
  defaultIntervalSec?: ((platform: PlatformId) => number) | number | undefined;
  knownChatIds?: readonly number[] | undefined;
  logger?: ((line: string) => void) | undefined;
}

export class TelegramBot {
  private readonly brand: BotBrandConfig;
  private readonly states = new Map<number, ChatDialogState>();
  private readonly chatChains = new Map<number, Promise<void>>();
  private readonly inFlight = new Set<Promise<void>>();
  private readonly syncedCommandChats = new Set<number>();
  private cachedVideoFileId: string | null = null;
  private running = false;
  private pollAbort: AbortController | null = null;

  constructor(
    private readonly storage: StoragePort,
    private readonly registry: AdapterRegistry,
    private readonly api: TelegramBotApi,
    private readonly options: TelegramBotOptions = {},
  ) {
    this.brand = options.brand ?? loadBotBrandConfig();
  }

  private async clearLegacyChatCommandScope(chatId: number): Promise<void> {
    if (!this.api.deleteMyCommands || !Number.isFinite(chatId) || chatId === 0 || this.syncedCommandChats.has(chatId)) {
      return;
    }
    this.syncedCommandChats.add(chatId);
    try {
      await this.api.deleteMyCommands({ type: "chat", chat_id: chatId });
    } catch {
      // Ignore if Telegram has no per-chat override or transient error; will retry next restart.
    }
  }

  async initCommands(): Promise<void> {
    await this.api.setMyCommands(BOT_COMMANDS);
    if (this.api.deleteMyCommands) {
      await this.api.deleteMyCommands({ type: "all_private_chats" }).catch(() => undefined);
      for (const chatId of this.options.knownChatIds ?? []) {
        await this.clearLegacyChatCommandScope(chatId);
      }
    }
  }

  async startPolling(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      await this.initCommands();
    } catch (err) {
      this.log(`setMyCommands warning: ${err instanceof Error ? err.message : String(err)}`);
    }

    const storedOffset = await this.storage.getBotState("telegram_update_offset");
    let offset = storedOffset ? Number(storedOffset) || 0 : 0;

    while (this.running) {
      this.pollAbort = new AbortController();
      try {
        const updates = await this.api.getUpdates(offset, 25, this.pollAbort.signal);
        if (updates.length > 0) {
          for (const update of updates) {
            offset = Math.max(offset, update.update_id + 1);
          }
          await this.storage.setBotState("telegram_update_offset", String(offset)).catch(() => undefined);
          for (const update of updates) {
            if (!this.running) break;
            this.dispatchUpdateAsync(update);
          }
        }
      } catch (err) {
        if (!this.running) break;
        this.log(`Telegram poll error: ${formatNetworkError(err)}`);
        await delay(1_500);
      }
    }
    if (this.inFlight.size > 0) {
      await Promise.allSettled([...this.inFlight]);
    }
  }

  private dispatchUpdateAsync(update: TelegramUpdate): void {
    const chatId =
      update.callback_query?.message?.chat.id ??
      update.message?.chat.id ??
      update.callback_query?.from.id ??
      0;
    const prev = this.chatChains.get(chatId) ?? Promise.resolve();
    const task = prev
      .then(async () => {
        if (!this.running) return;
        await this.handleUpdate(update);
      })
      .catch((err) => {
        if (!this.running) return;
        this.log(`Telegram update error: ${formatNetworkError(err)}`);
      });
    const tracked = task.finally(() => {
      this.inFlight.delete(tracked);
      if (this.chatChains.get(chatId) === tracked) {
        this.chatChains.delete(chatId);
      }
    });
    this.inFlight.add(tracked);
    this.chatChains.set(chatId, tracked);
  }

  stop(): void {
    this.running = false;
    this.pollAbort?.abort();
  }

  async handleUpdate(update: TelegramUpdate): Promise<void> {
    const incomingChatId = update.callback_query?.message?.chat.id ?? update.message?.chat.id;
    if (incomingChatId !== undefined) {
      await this.clearLegacyChatCommandScope(incomingChatId);
    }
    if (update.callback_query) {
      await this.handleCallback(update.callback_query);
      return;
    }
    const msg = update.message;
    if (!msg?.text) return;

    const chatId = msg.chat.id;
    const userId = msg.from?.id ?? chatId;
    const username = msg.from?.username;
    const text = msg.text.trim();

    if (text === "/start" || text.startsWith("/start ")) {
      this.states.delete(chatId);
      getPlatformLogger().info("bot", "command.start", { chatId, userId });
      await this.handleStart(chatId);
      return;
    }
    if (text === "/menu") {
      await this.api.sendMessage({
        chat_id: chatId,
        text: "Кнопки меню - под полем ввода 👇",
        reply_markup: buildMainReplyKeyboard(),
      });
      return;
    }
    if (text === "/help" || text === MENU_BTN_HELP) {
      this.states.delete(chatId);
      await this.api.sendMessage({
        chat_id: chatId,
        text: buildHelpText(this.brand.brandName),
        parse_mode: "HTML",
        reply_markup: buildMainReplyKeyboard(),
      });
      return;
    }
    if (text === "/searches" || text === MENU_BTN_SEARCHES) {
      this.states.delete(chatId);
      await this.sendSearchesList(chatId, userId);
      return;
    }
    if (text === "/blacklist" || text === MENU_BTN_BLACKLIST) {
      this.states.delete(chatId);
      await this.sendBlacklistMenu(chatId);
      return;
    }
    if (text === "/add" || text === MENU_BTN_ADD) {
      this.states.set(chatId, { step: "awaiting_url" });
      await this.api.sendMessage({
        chat_id: chatId,
        text:
          "Пришлите ссылку на поиск (например, с Авито со всеми настроенными фильтрами).\n\n" +
          `Сейчас активно: ${this.registry.listLivePlatforms().join(", ").toUpperCase()}.`,
        reply_markup: buildMainReplyKeyboard(),
      });
      return;
    }
    if (text.startsWith("/add ")) {
      const rest = text.slice(5).trim();
      const firstUrl = extractFirstUrl(rest);
      if (firstUrl) {
        const inlineLabel = rest.replace(firstUrl, "").trim();
        await this.beginUrlAdd(chatId, userId, username, firstUrl, inlineLabel || undefined);
        return;
      }
    }

    const maybeUrl = extractFirstUrl(text);
    const state = this.states.get(chatId);
    if (maybeUrl) {
      await this.beginUrlAdd(chatId, userId, username, maybeUrl);
      return;
    }

    if (state?.step === "awaiting_url") {
      await this.api.sendMessage({
        chat_id: chatId,
        text: "Не вижу HTTPS-ссылку. Скопируйте адрес страницы поиска целиком и отправьте в чат.",
        reply_markup: buildMainReplyKeyboard(),
      });
      return;
    }

    if (state?.step === "awaiting_label") {
      const customLabel = text.slice(0, 80);
      await this.finalizeSearchAdd(chatId, state, customLabel);
      return;
    }

    if (state?.step === "awaiting_stop_words") {
      const subId = state.subscriptionId;
      this.states.delete(chatId);
      if (/^(?:отмена|cancel)$/iu.test(text)) {
        await this.sendFilterMenu(chatId, subId, "Настройка стоп-слов отменена.");
        return;
      }
      const sub = await this.storage.getChatSubscription(chatId, subId);
      if (!sub) {
        await this.api.sendMessage({
          chat_id: chatId,
          text: "Этот поиск больше не активен.",
          reply_markup: buildMainReplyKeyboard(),
        });
        return;
      }
      const stopWords = parseStopWordsInput(text);
      const updated = await this.storage.updateSubscriptionFilters(chatId, subId, {
        stopWords,
        onlyNew: sub.filters?.onlyNew ?? false,
      });
      if (updated) {
        const rendered = renderFilterMenu(updated);
        await this.api.sendMessage({
          chat_id: chatId,
          text: rendered.text,
          parse_mode: "HTML",
          reply_markup: rendered.replyMarkup,
        });
      }
      return;
    }

    if (state?.step === "awaiting_block_seller") {
      if (/^(?:отмена|cancel)$/iu.test(text)) {
        this.states.delete(chatId);
        await this.sendBlacklistMenu(chatId, "Добавление в чёрный список отменено.");
        return;
      }
      const added = await this.storage.addBlockedSeller(chatId, text);
      if (!added) {
        await this.api.sendMessage({
          chat_id: chatId,
          text: "Некорректное имя продавца (служебные подписи вроде «Пользователь» не подходят). Пришлите название магазина/продавца или «отмена».",
          reply_markup: buildMainReplyKeyboard(),
        });
        return;
      }
      this.states.delete(chatId);
      await this.sendBlacklistMenu(
        chatId,
        `🚫 Продавец <b>«${escapeBotHtml(added.sellerName)}»</b> добавлен в чёрный список.`,
      );
      return;
    }

    await this.api.sendMessage({
      chat_id: chatId,
      text: "Отправьте ссылку на поиск для отслеживания или воспользуйтесь кнопками меню внизу 👇",
      reply_markup: buildMainReplyKeyboard(),
    });
  }

  private async handleStart(chatId: number): Promise<void> {
    const caption = buildStartCaption(this.brand.brandName);
    const replyMarkup = buildMainReplyKeyboard();

    const sentVideo = await this.trySendStartVideo(chatId, caption, replyMarkup);
    if (!sentVideo) {
      await this.api.sendMessage({
        chat_id: chatId,
        text: caption,
        parse_mode: "HTML",
        reply_markup: replyMarkup,
      });
    }
  }

  private async trySendStartVideo(chatId: number, caption: string, replyMarkup: unknown): Promise<boolean> {
    if (this.cachedVideoFileId) {
      try {
        await this.api.sendVideo({
          chat_id: chatId,
          videoFileId: this.cachedVideoFileId,
          caption,
          parse_mode: "HTML",
          supports_streaming: true,
          reply_markup: replyMarkup,
        });
        return true;
      } catch {
        this.cachedVideoFileId = null;
      }
    }

    const resolvedPath = path.resolve(this.brand.startVideoPath);
    let videoBuffer: Buffer;
    try {
      await fs.access(resolvedPath);
      videoBuffer = await fs.readFile(resolvedPath);
    } catch {
      return false;
    }
    if (videoBuffer.length === 0) return false;

    try {
      const res = await this.api.sendVideo({
        chat_id: chatId,
        videoBuffer,
        fileName: path.basename(resolvedPath),
        caption,
        parse_mode: "HTML",
        supports_streaming: true,
        reply_markup: replyMarkup,
      });
      if (res.file_id) {
        this.cachedVideoFileId = res.file_id;
      }
      return true;
    } catch (err) {
      this.log(`sendVideo fallback to text: ${err instanceof Error ? err.message : String(err)}`);
      return false;
    }
  }

  private async beginUrlAdd(
    chatId: number,
    telegramUserId: number,
    username: string | undefined,
    rawUrl: string,
    explicitLabel?: string,
  ): Promise<void> {
    let platform: PlatformId;
    let canonicalUrl: string;
    try {
      ({ platform, canonicalUrl } = canonicalizeSearchUrl(rawUrl));
    } catch {
      await this.api.sendMessage({
        chat_id: chatId,
        text: "Некорректная или неподдерживаемая ссылка. Пришлите HTTPS-ссылку на поиск.",
        reply_markup: buildMainReplyKeyboard(),
      });
      return;
    }

    if (!this.registry.listLivePlatforms().includes(platform)) {
      await this.api.sendMessage({
        chat_id: chatId,
        text: `Площадка ${platform.toUpperCase()} пока в разработке. Сейчас активно: ${this.registry
          .listLivePlatforms()
          .join(", ")
          .toUpperCase()}.`,
        reply_markup: buildMainReplyKeyboard(),
      });
      return;
    }

    const existing = await this.storage.listChatSubscriptions(chatId);
    const maxSearches = await this.storage.getUserMaxSearches(telegramUserId);
    const alreadySubscribed = existing.some((s) => s.canonicalUrl === canonicalUrl);
    if (!alreadySubscribed && existing.length >= maxSearches) {
      this.states.delete(chatId);
      await this.api.sendMessage({
        chat_id: chatId,
        text: `Достигнут лимит активных поисков (${existing.length}/${maxSearches}). Удалите лишний поиск в «${MENU_BTN_SEARCHES}».`,
        reply_markup: buildMainReplyKeyboard(),
      });
      return;
    }

    const adapter = this.registry.get(platform);
    const fallbackMeta: SearchMetadata =
      platform === "avito"
        ? buildAvitoSearchMetadata(canonicalUrl)
        : {
            location: "По параметрам ссылки",
            filtersSummary: "Из параметров ссылки",
            priceSummary: "Цены в ссылке нет - пришлю объявления с любой ценой.",
          };

    if (explicitLabel) {
      const pending: Extract<ChatDialogState, { step: "awaiting_label" }> = {
        step: "awaiting_label",
        telegramUserId,
        username,
        platform,
        canonicalUrl,
        rawUrl: rawUrl.trim(),
        suggestedLabel: fallbackMeta.suggestedLabel || deriveSearchLabel(canonicalUrl, platform),
      };
      await this.finalizeSearchAdd(chatId, pending, explicitLabel.slice(0, 80));
      return;
    }

    let checkingMessageId: number | undefined;
    let meta: SearchMetadata = fallbackMeta;
    if (adapter.inspectSearch) {
      try {
        const sent = await this.api.sendMessage({
          chat_id: chatId,
          text: "🔎 Проверяю ссылку...",
        });
        checkingMessageId = sent.message_id;
      } catch {
        // Ignore progress placeholder failure.
      }
      try {
        meta = await adapter.inspectSearch(canonicalUrl, {
          proxyUrl: this.options.getProxyUrl?.(),
          timeoutMs: 15_000,
        });
      } catch (err) {
        this.log(`inspectSearch fallback: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    const suggestedLabel = (meta.suggestedLabel || deriveSearchLabel(canonicalUrl, platform)).slice(0, 60);
    const pending: Extract<ChatDialogState, { step: "awaiting_label" }> = {
      step: "awaiting_label",
      telegramUserId,
      username,
      platform,
      canonicalUrl,
      rawUrl: rawUrl.trim(),
      suggestedLabel,
    };

    const previewText = formatSearchPreviewMessage(platform, meta);
    const previewMarkup = {
      inline_keyboard: [[{ text: "Пропустить", callback_data: "label:auto" }]],
    };

    this.states.set(chatId, pending);
    if (checkingMessageId !== undefined) {
      try {
        await this.api.editMessageText({
          chat_id: chatId,
          message_id: checkingMessageId,
          text: previewText,
          parse_mode: "HTML",
          reply_markup: previewMarkup,
        });
        return;
      } catch {
        // Fall through to sendMessage if editing failed.
      }
    }

    await this.api.sendMessage({
      chat_id: chatId,
      text: previewText,
      parse_mode: "HTML",
      reply_markup: previewMarkup,
    });
  }

  private async finalizeSearchAdd(
    chatId: number,
    pending: Extract<ChatDialogState, { step: "awaiting_label" }>,
    label: string,
  ): Promise<void> {
    this.states.delete(chatId);
    const cleanLabel = label.trim() || pending.suggestedLabel;
    const configuredInterval =
      typeof this.options.defaultIntervalSec === "function"
        ? this.options.defaultIntervalSec(pending.platform)
        : this.options.defaultIntervalSec;
    const saved = await this.storage.ensureSubscription({
      telegramUserId: pending.telegramUserId,
      username: pending.username,
      chatId,
      platform: pending.platform,
      canonicalUrl: pending.canonicalUrl,
      rawUrl: pending.rawUrl,
      label: cleanLabel,
      intervalSec: configuredInterval ?? this.registry.get(pending.platform).defaultIntervalSec,
    });

    getPlatformLogger().info("bot", "subscription.added", {
      chatId,
      searchId: saved.searchId,
      subscriptionId: saved.subscriptionId,
      platform: pending.platform,
      label: cleanLabel,
    });

    await this.options.onSearchAdded?.(saved.searchId, pending.platform);

    await this.api.sendMessage({
      chat_id: chatId,
      text:
        `✅ Поиск <b>«${escapeBotHtml(cleanLabel)}»</b> добавлен!\n` +
        "Первый проход молча зафиксирует текущие объявления без спама, а все новые сразу придут сюда.",
      parse_mode: "HTML",
      reply_markup: buildMainReplyKeyboard(),
    });
  }

  private async safeAnswerCallback(callbackQueryId: string, text?: string): Promise<void> {
    try {
      await this.api.answerCallbackQuery(callbackQueryId, text);
    } catch (err) {
      this.log(`answerCallbackQuery warning: ${formatNetworkError(err)}`);
    }
  }

  private async sendSearchesList(chatId: number, telegramUserId: number): Promise<void> {
    const [subs, maxSearches, blocked] = await Promise.all([
      this.storage.listChatSubscriptions(chatId),
      this.storage.getUserMaxSearches(telegramUserId),
      this.storage.listBlockedSellers(chatId),
    ]);
    const rendered = renderSearchesMessage(subs, maxSearches, blocked.length);

    await this.api.sendMessage({
      chat_id: chatId,
      text: rendered.text,
      parse_mode: "HTML",
      link_preview_options: { is_disabled: true },
      reply_markup: rendered.replyMarkup,
    });
  }

  private async sendFilterMenu(chatId: number, subscriptionId: number, prefix?: string): Promise<void> {
    const sub = await this.storage.getChatSubscription(chatId, subscriptionId);
    if (!sub) {
      await this.api.sendMessage({
        chat_id: chatId,
        text: "Этот поиск больше не активен.",
        reply_markup: buildMainReplyKeyboard(),
      });
      return;
    }
    const rendered = renderFilterMenu(sub, prefix);
    await this.api.sendMessage({
      chat_id: chatId,
      text: rendered.text,
      parse_mode: "HTML",
      reply_markup: rendered.replyMarkup,
    });
  }

  private async sendBlacklistMenu(chatId: number, prefix?: string): Promise<void> {
    const sellers = await this.storage.listBlockedSellers(chatId);
    const rendered = renderBlacklistMenu(sellers, prefix);
    await this.api.sendMessage({
      chat_id: chatId,
      text: rendered.text,
      parse_mode: "HTML",
      reply_markup: rendered.replyMarkup,
    });
  }

  private async handleCallback(cb: NonNullable<TelegramUpdate["callback_query"]>): Promise<void> {
    const chatId = cb.message?.chat.id;
    const messageId = cb.message?.message_id;
    const data = cb.data ?? "";
    if (!chatId || !messageId) {
      await this.safeAnswerCallback(cb.id);
      return;
    }

    if (data === "label:auto") {
      const state = this.states.get(chatId);
      if (state?.step === "awaiting_label") {
        await Promise.all([
          this.safeAnswerCallback(cb.id, "Название выбрано"),
          this.finalizeSearchAdd(chatId, state, state.suggestedLabel),
        ]);
      } else {
        await this.safeAnswerCallback(cb.id, "Сессия добавления устарела");
      }
      return;
    }

    if (data === "label:cancel") {
      this.states.delete(chatId);
      await Promise.all([
        this.safeAnswerCallback(cb.id, "Отменено"),
        this.api.editMessageText({
          chat_id: chatId,
          message_id: messageId,
          text: "Добавление поиска отменено.",
        }),
      ]);
      return;
    }

    if (data === "searches:list") {
      const [subs, maxSearches, blocked] = await Promise.all([
        this.storage.listChatSubscriptions(chatId),
        this.storage.getUserMaxSearches(cb.from.id),
        this.storage.listBlockedSellers(chatId),
      ]);
      const rendered = renderSearchesMessage(subs, maxSearches, blocked.length);
      await Promise.all([
        this.safeAnswerCallback(cb.id),
        this.api.editMessageText({
          chat_id: chatId,
          message_id: messageId,
          text: rendered.text,
          parse_mode: "HTML",
          link_preview_options: { is_disabled: true },
          reply_markup: rendered.replyMarkup,
        }),
      ]);
      return;
    }

    if (data.startsWith("blk:")) {
      const jobId = Number(data.slice(4));
      const blocked = Number.isInteger(jobId) ? await this.storage.blockSellerFromJob(chatId, jobId) : null;
      if (!blocked) {
        await this.safeAnswerCallback(cb.id, "Продавец недоступен");
        return;
      }
      getPlatformLogger().info("bot", "seller.blocked_from_card", {
        chatId,
        jobId,
        sellerName: blocked.sellerName,
        added: blocked.added,
      });
      await Promise.all([
        this.safeAnswerCallback(
          cb.id,
          blocked.added ? `Скрыт: ${blocked.sellerName}` : `Уже скрыт: ${blocked.sellerName}`,
        ),
        this.api.sendMessage({
          chat_id: chatId,
          text: blocked.added
            ? `🚫 Продавец <b>«${escapeBotHtml(blocked.sellerName)}»</b> добавлен в чёрный список.\nУправлять списком: /blacklist`
            : `ℹ️ Продавец <b>«${escapeBotHtml(blocked.sellerName)}»</b> уже в чёрном списке.\nУправлять списком: /blacklist`,
          parse_mode: "HTML",
        }),
      ]);
      return;
    }

    if (data === "bl:list") {
      const sellers = await this.storage.listBlockedSellers(chatId);
      const rendered = renderBlacklistMenu(sellers);
      await Promise.all([
        this.safeAnswerCallback(cb.id),
        this.api.editMessageText({
          chat_id: chatId,
          message_id: messageId,
          text: rendered.text,
          parse_mode: "HTML",
          reply_markup: rendered.replyMarkup,
        }),
      ]);
      return;
    }

    if (data === "bl:add") {
      this.states.set(chatId, { step: "awaiting_block_seller" });
      await Promise.all([
        this.safeAnswerCallback(cb.id),
        this.api.sendMessage({
          chat_id: chatId,
          text: "Напишите имя продавца или магазина для скрытия из выдачи (например: <code>TrendStore</code>).\n\nДля отмены напишите <code>отмена</code>.",
          parse_mode: "HTML",
          reply_markup: buildMainReplyKeyboard(),
        }),
      ]);
      return;
    }

    if (data.startsWith("bl:del:")) {
      const sellerId = Number(data.slice(7));
      const removed = Number.isInteger(sellerId) ? await this.storage.removeBlockedSeller(chatId, sellerId) : false;
      const sellers = await this.storage.listBlockedSellers(chatId);
      const rendered = renderBlacklistMenu(sellers);
      await Promise.all([
        this.safeAnswerCallback(cb.id, removed ? "Продавец убран из ЧС" : "Запись уже удалена"),
        this.api.editMessageText({
          chat_id: chatId,
          message_id: messageId,
          text: rendered.text,
          parse_mode: "HTML",
          reply_markup: rendered.replyMarkup,
        }),
      ]);
      return;
    }

    if (data.startsWith("flt:new:")) {
      const subId = Number(data.slice(8));
      const sub = Number.isInteger(subId) ? await this.storage.getChatSubscription(chatId, subId) : null;
      if (!sub) {
        await this.safeAnswerCallback(cb.id, "Поиск не найден");
        return;
      }
      const nextOnlyNew = !(sub.filters?.onlyNew ?? false);
      const updated = await this.storage.updateSubscriptionFilters(chatId, subId, {
        stopWords: sub.filters?.stopWords ?? [],
        onlyNew: nextOnlyNew,
      });
      const rendered = updated ? renderFilterMenu(updated) : null;
      await Promise.all([
        this.safeAnswerCallback(cb.id, nextOnlyNew ? "Только новые: ВКЛ" : "Только новые: ВЫКЛ"),
        ...(rendered
          ? [
              this.api.editMessageText({
                chat_id: chatId,
                message_id: messageId,
                text: rendered.text,
                parse_mode: "HTML",
                reply_markup: rendered.replyMarkup,
              }),
            ]
          : []),
      ]);
      return;
    }

    if (data.startsWith("flt:sw:")) {
      const subId = Number(data.slice(7));
      const sub = Number.isInteger(subId) ? await this.storage.getChatSubscription(chatId, subId) : null;
      if (!sub) {
        await this.safeAnswerCallback(cb.id, "Поиск не найден");
        return;
      }
      this.states.set(chatId, { step: "awaiting_stop_words", subscriptionId: subId });
      await Promise.all([
        this.safeAnswerCallback(cb.id),
        this.api.sendMessage({
          chat_id: chatId,
          text:
            `Напишите стоп-слова через запятую для поиска <b>«${escapeBotHtml(sub.label)}»</b>\n` +
            "(например: <code>реплика, разбит, на запчасти</code>).\n\nДля отмены напишите <code>отмена</code>.",
          parse_mode: "HTML",
          reply_markup: buildMainReplyKeyboard(),
        }),
      ]);
      return;
    }

    if (data.startsWith("flt:swclear:")) {
      const subId = Number(data.slice(12));
      const sub = Number.isInteger(subId) ? await this.storage.getChatSubscription(chatId, subId) : null;
      if (!sub) {
        await this.safeAnswerCallback(cb.id, "Поиск не найден");
        return;
      }
      const updated = await this.storage.updateSubscriptionFilters(chatId, subId, {
        stopWords: [],
        onlyNew: sub.filters?.onlyNew ?? false,
      });
      const rendered = updated ? renderFilterMenu(updated) : null;
      await Promise.all([
        this.safeAnswerCallback(cb.id, "Стоп-слова очищены"),
        ...(rendered
          ? [
              this.api.editMessageText({
                chat_id: chatId,
                message_id: messageId,
                text: rendered.text,
                parse_mode: "HTML",
                reply_markup: rendered.replyMarkup,
              }),
            ]
          : []),
      ]);
      return;
    }

    if (data.startsWith("flt:")) {
      const subId = Number(data.slice(4));
      const sub = Number.isInteger(subId) ? await this.storage.getChatSubscription(chatId, subId) : null;
      if (!sub) {
        await this.safeAnswerCallback(cb.id, "Поиск не найден");
        return;
      }
      const rendered = renderFilterMenu(sub);
      await Promise.all([
        this.safeAnswerCallback(cb.id),
        this.api.editMessageText({
          chat_id: chatId,
          message_id: messageId,
          text: rendered.text,
          parse_mode: "HTML",
          reply_markup: rendered.replyMarkup,
        }),
      ]);
      return;
    }

    if (data.startsWith("del:")) {
      const subId = Number(data.slice(4));
      const deleted = Number.isInteger(subId)
        ? await this.storage.deleteChatSubscription(chatId, subId)
        : false;
      getPlatformLogger().info("bot", "subscription.deleted", { chatId, subscriptionId: subId, deleted });
      const [subs, maxSearches, blocked] = await Promise.all([
        this.storage.listChatSubscriptions(chatId),
        this.storage.getUserMaxSearches(cb.from.id),
        this.storage.listBlockedSellers(chatId),
      ]);
      const rendered = renderSearchesMessage(subs, maxSearches, blocked.length);
      await Promise.all([
        this.safeAnswerCallback(cb.id, deleted ? "Поиск удалён" : "Поиск уже удалён"),
        this.api.editMessageText({
          chat_id: chatId,
          message_id: messageId,
          text: rendered.text,
          parse_mode: "HTML",
          link_preview_options: { is_disabled: true },
          reply_markup: rendered.replyMarkup,
        }),
      ]);
      return;
    }

    await this.safeAnswerCallback(cb.id);
  }

  private log(line: string): void {
    getPlatformLogger().warn("bot", "event", { message: line });
    this.options.logger?.(line);
  }
}

function formatListingCountRu(count: number): string {
  const formatted = new Intl.NumberFormat("ru-RU").format(count);
  const word = new Intl.PluralRules("ru").select(count);
  const suffix =
    word === "one" ? "объявление" : word === "few" ? "объявления" : "объявлений";
  return `${formatted} ${suffix}`;
}

function formatSearchPreviewMessage(platform: PlatformId, meta: SearchMetadata): string {
  const lines = ["✅ <b>Ссылка рабочая</b> - вот что я буду отслеживать:", ""];
  if (meta.location) {
    lines.push(`📍 ${escapeBotHtml(meta.location)}`);
  }
  if (meta.categoryPath) {
    lines.push(`📂 ${escapeBotHtml(meta.categoryPath)}`);
  } else {
    lines.push(`📂 Площадка: ${escapeBotHtml(platform.toUpperCase())}`);
  }
  if (meta.filtersSummary) {
    lines.push(`⚙️ ${escapeBotHtml(meta.filtersSummary)}`);
  }
  if (typeof meta.totalCount === "number") {
    lines.push(`📊 Сейчас в выдаче: ${escapeBotHtml(formatListingCountRu(meta.totalCount))}`);
  }
  if (meta.isBroad) {
    lines.push(
      "",
      "🌊 Это вся рубрика без фильтров - новых объявлений будет очень много. Лучше сузить поиск (город, цена, модель, состояние) и прислать новую ссылку.",
    );
  }
  if (meta.priceSummary) {
    lines.push("", `💰 ${escapeBotHtml(meta.priceSummary)}`);
  }
  lines.push(
    "",
    "✏️ <b>Как назвать поиск?</b> Напишите название - это только подпись, фильтры я беру из ссылки. Или нажмите «Пропустить». Если ссылка не та - просто пришлите другую.",
  );
  return lines.join("\n");
}

function formatFilterSummary(sub: UserSubscriptionSummary): string | null {
  const parts: string[] = [];
  if (sub.filters?.onlyNew) {
    parts.push("Только новые");
  }
  if (sub.filters?.stopWords.length) {
    const shown = sub.filters.stopWords.slice(0, 6).join(", ");
    const extra = sub.filters.stopWords.length > 6 ? ` (+${sub.filters.stopWords.length - 6})` : "";
    parts.push(`Стоп-слова: ${shown}${extra}`);
  }
  return parts.length > 0 ? parts.join(" · ") : null;
}

function renderFilterMenu(
  sub: UserSubscriptionSummary,
  prefix?: string,
): {
  text: string;
  replyMarkup: { inline_keyboard: Array<Array<{ text: string; callback_data: string }>> };
} {
  const onlyNew = sub.filters?.onlyNew ?? false;
  const stopWords = sub.filters?.stopWords ?? [];
  const lines: string[] = [];
  if (prefix) lines.push(prefix, "");
  lines.push(
    `<b>⚙️ Фильтры поиска «${escapeBotHtml(sub.label)}»</b>`,
    "",
    `✨ Режим «Только новые»: <b>${onlyNew ? "ВКЛ" : "ВЫКЛ"}</b>`,
    `🛑 Стоп-слова: ${
      stopWords.length > 0 ? `<code>${escapeBotHtml(stopWords.join(", "))}</code>` : "<i>не заданы</i>"
    }`,
  );
  const buttons: Array<Array<{ text: string; callback_data: string }>> = [
    [
      {
        text: onlyNew ? "✨ Только новые: ВКЛ" : "✨ Только новые: ВЫКЛ",
        callback_data: `flt:new:${sub.subscriptionId}`,
      },
    ],
    [{ text: "🛑 Задать стоп-слова", callback_data: `flt:sw:${sub.subscriptionId}` }],
  ];
  if (stopWords.length > 0) {
    buttons.push([{ text: "🧹 Очистить стоп-слова", callback_data: `flt:swclear:${sub.subscriptionId}` }]);
  }
  buttons.push([{ text: "◀️ К списку поисков", callback_data: "searches:list" }]);
  return {
    text: lines.join("\n"),
    replyMarkup: { inline_keyboard: buttons },
  };
}

function renderBlacklistMenu(
  sellers: readonly BlockedSeller[],
  prefix?: string,
): {
  text: string;
  replyMarkup: { inline_keyboard: Array<Array<{ text: string; callback_data: string }>> };
} {
  const lines: string[] = [];
  if (prefix) lines.push(prefix, "");
  lines.push(`<b>🚫 Чёрный список продавцов (${sellers.length})</b>`, "");
  if (sellers.length === 0) {
    lines.push(
      "Список пуст. Вы можете добавить продавца кнопкой <b>«🚫 Скрыть»</b> прямо под присланной карточкой или кнопкой ниже.",
    );
  } else {
    sellers.slice(0, 20).forEach((s, idx) => {
      lines.push(`${idx + 1}. <b>${escapeBotHtml(s.sellerName)}</b>`);
    });
    if (sellers.length > 20) {
      lines.push(`<i>… и ещё ${sellers.length - 20}</i>`);
    }
  }
  const buttons: Array<Array<{ text: string; callback_data: string }>> = [];
  for (const seller of sellers.slice(0, 10)) {
    const shortName = seller.sellerName.length > 24 ? `${seller.sellerName.slice(0, 21)}...` : seller.sellerName;
    buttons.push([{ text: `✅ Убрать «${shortName}»`, callback_data: `bl:del:${seller.id}` }]);
  }
  buttons.push([{ text: "➕ Добавить продавца", callback_data: "bl:add" }]);
  buttons.push([{ text: "◀️ К списку поисков", callback_data: "searches:list" }]);
  return {
    text: lines.join("\n"),
    replyMarkup: { inline_keyboard: buttons },
  };
}

function renderSearchesMessage(
  subs: UserSubscriptionSummary[],
  maxSearches: number,
  blockedCount = 0,
): {
  text: string;
  replyMarkup?: { inline_keyboard: Array<Array<{ text: string; callback_data: string }>> };
} {
  if (subs.length === 0) {
    return {
      text: `У вас пока нет активных поисков.\n\nНажмите <b>«${MENU_BTN_ADD}»</b> или просто отправьте ссылку с Авито сюда в чат.`,
      replyMarkup: {
        inline_keyboard: [[{ text: `🚫 Чёрный список продавцов (${blockedCount})`, callback_data: "bl:list" }]],
      },
    };
  }

  const lines = [`<b>📋 Ваши активные поиски (${subs.length}/${maxSearches}):</b>`, ""];
  const buttons: Array<Array<{ text: string; callback_data: string }>> = [];

  subs.forEach((sub, idx) => {
    const countPart = sub.lastCount !== null ? ` · найдено: ${sub.lastCount}` : " · ожидает первой проверки";
    const filterLine = formatFilterSummary(sub);
    lines.push(
      `<b>${idx + 1}. ${escapeBotHtml(sub.label)}</b>`,
      `${escapeBotHtml(sub.platform.toUpperCase())} · каждые ${sub.intervalSec}с${countPart}`,
      ...(filterLine ? [`⚙️ ${escapeBotHtml(filterLine)}`] : []),
      escapeBotHtml(sub.rawUrl),
      "",
    );
    const shortLabel = sub.label.length > 18 ? `${sub.label.slice(0, 15)}...` : sub.label;
    buttons.push([
      { text: `⚙️ Фильтры «${shortLabel}»`, callback_data: `flt:${sub.subscriptionId}` },
      { text: `🗑 Удалить «${shortLabel}»`, callback_data: `del:${sub.subscriptionId}` },
    ]);
  });

  buttons.push([{ text: `🚫 Чёрный список продавцов (${blockedCount})`, callback_data: "bl:list" }]);

  return {
    text: lines.join("\n").trimEnd(),
    replyMarkup: { inline_keyboard: buttons },
  };
}
