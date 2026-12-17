import http from "node:http";
import https from "node:https";
import type { Duplex } from "node:stream";
import tls from "node:tls";
import { setTimeout as delay } from "node:timers/promises";

import { getPlatformLogger } from "../core/logger.js";
import { openProxyTunnel, type ParsedProxy, parseProxySpec } from "../transport/proxy-bridge.js";

/** Extracts underlying cause codes (e.g., ECONNRESET / UND_ERR_CONNECT_TIMEOUT) from fetch errors. */
export function formatNetworkError(err: unknown): string {
  if (!(err instanceof Error)) return String(err);
  const cause = (err as Error & { cause?: unknown }).cause;
  if (cause instanceof Error) {
    const code = (cause as NodeJS.ErrnoException).code;
    return code ? `${err.message} (${code}: ${cause.message})` : `${err.message} (${cause.message})`;
  }
  if (cause && typeof cause === "object" && "code" in cause) {
    return `${err.message} (${String((cause as { code?: unknown }).code)})`;
  }
  return err.message;
}

export type TelegramRouteMode = "auto" | "proxy" | "direct";

export interface TelegramRouteConfig {
  mode: TelegramRouteMode;
  proxies: string[];
}

export interface TelegramFetchOptions {
  timeoutMs?: number | undefined;
  maxAttempts?: number | undefined;
  retryDelayMs?: number | undefined;
  signal?: AbortSignal | undefined;
  proxyUrl?: string | undefined;
}

const DIRECT_FAILOVER_TIMEOUT_MS = 4_000;
const DIRECT_COOLDOWN_MS = 15_000;
const PROXY_CONNECT_TIMEOUT_MS = 8_000;
const PROXY_AGENT_IDLE_TIMEOUT_MS = 45_000;
const SOCKS5_RULESET_BAN_MS = 21_600_000;
const PROXY_TRANSIENT_BAN_MS = 30_000;

let configuredTelegramMode: TelegramRouteMode = "direct";
let configuredTelegramProxies: string[] = [];
const telegramProxyBlockedUntil = new Map<string, number>();
let telegramDirectBlockedUntil = 0;
let telegramDirectWasBlocked = false;

const proxyAgents = new Map<string, http.Agent | https.Agent>();

/**
 * Resolves the Telegram Bot API proxy list:
 * - `"direct"` / `"none"` forces direct connections even when `PROXY_URLS` is set;
 * - explicit comma-separated proxy list overrides `PROXY_URLS`;
 * - empty/omitted value reuses `fallbackProxies` (so `0` proxies works directly out of the box).
 */
export function resolveTelegramProxyUrls(
  envValue: string | undefined,
  fallbackProxies: readonly string[] = [],
): string[] {
  const trimmed = envValue?.trim() ?? "";
  if (/^(direct|none)$/i.test(trimmed)) {
    return [];
  }
  if (trimmed) {
    return trimmed
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
  }
  return [...fallbackProxies];
}

/**
 * Resolves Telegram routing mode from `TELEGRAM_PROXY_URL` and `PROXY_URLS`:
 * - `"direct"` / `"none"` -> direct only;
 * - empty / `"auto"` -> direct-first with automatic fallback to `fallbackProxies` if non-empty;
 * - explicit comma-separated proxy list -> proxy-first using those proxies.
 */
export function resolveTelegramRouteConfig(
  envValue: string | undefined,
  fallbackProxies: readonly string[] = [],
): TelegramRouteConfig {
  const trimmed = envValue?.trim() ?? "";
  if (/^(direct|none)$/i.test(trimmed)) {
    return { mode: "direct", proxies: [] };
  }
  if (!trimmed || /^auto$/i.test(trimmed)) {
    const cleanFallback = fallbackProxies.map((s) => s.trim()).filter(Boolean);
    return cleanFallback.length > 0
      ? { mode: "auto", proxies: cleanFallback }
      : { mode: "direct", proxies: [] };
  }
  const explicitProxies = trimmed
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  return explicitProxies.length > 0
    ? { mode: "proxy", proxies: explicitProxies }
    : { mode: "direct", proxies: [] };
}

export function closeTelegramProxyAgents(): void {
  for (const agent of proxyAgents.values()) {
    agent.destroy();
  }
  proxyAgents.clear();
}

export function setTelegramTransportConfig(config: TelegramRouteConfig): void {
  configuredTelegramProxies = config.proxies.map((p) => p.trim()).filter(Boolean);
  configuredTelegramMode = config.mode;
  telegramProxyBlockedUntil.clear();
  telegramDirectBlockedUntil = 0;
  telegramDirectWasBlocked = false;
  closeTelegramProxyAgents();
}

export function setTelegramProxyUrls(proxies: readonly string[]): void {
  const clean = proxies.map((p) => p.trim()).filter(Boolean);
  setTelegramTransportConfig({
    mode: clean.length > 0 ? "proxy" : "direct",
    proxies: clean,
  });
}

export function getTelegramTransportMode(): TelegramRouteMode {
  return configuredTelegramMode;
}

export function getTelegramProxyUrls(): readonly string[] {
  return configuredTelegramProxies;
}

type ProxyConnectionOptions = http.ClientRequestArgs & {
  servername?: string;
  _connectSignal?: AbortSignal;
  _connectTimeoutMs?: number;
};

function openAgentTunnelSocket(
  parsedProxy: ParsedProxy,
  isHttps: boolean,
  options: ProxyConnectionOptions,
  callback: (err: Error | null, stream: Duplex) => void,
): void {
  const host = String(options.host || options.hostname || "");
  const port = Number(options.port || (isHttps ? 443 : 80));
  const connectTimeoutMs = options._connectTimeoutMs ?? PROXY_CONNECT_TIMEOUT_MS;
  const connectSignal = options._connectSignal;
  const fail = callback as (err: Error | null, stream?: Duplex) => void;

  openProxyTunnel(parsedProxy, host, port, connectTimeoutMs, connectSignal)
    .then((tunnelSocket) => {
      if (connectSignal?.aborted) {
        tunnelSocket.destroy();
        const err =
          connectSignal.reason instanceof Error ? connectSignal.reason : new Error("Request aborted");
        fail(err);
        return;
      }
      if (isHttps) {
        const tlsSock = tls.connect({
          socket: tunnelSocket,
          servername: options.servername || host,
        });
        tunnelSocket.resume();
        callback(null, tlsSock);
      } else {
        tunnelSocket.resume();
        callback(null, tunnelSocket);
      }
    })
    .catch((err: unknown) => {
      fail(err instanceof Error ? err : new Error(String(err)));
    });
}

class ProxyHttpAgent extends http.Agent {
  constructor(private readonly parsedProxy: ParsedProxy) {
    super({
      keepAlive: true,
      keepAliveMsecs: 15_000,
      maxSockets: 6,
      maxFreeSockets: 4,
      timeout: PROXY_AGENT_IDLE_TIMEOUT_MS,
    });
  }

  override createConnection(
    options: http.ClientRequestArgs,
    callback?: (err: Error | null, stream: Duplex) => void,
  ): Duplex | null | undefined {
    openAgentTunnelSocket(
      this.parsedProxy,
      false,
      options as ProxyConnectionOptions,
      callback ?? (() => undefined),
    );
    return undefined;
  }
}

class ProxyHttpsAgent extends https.Agent {
  constructor(private readonly parsedProxy: ParsedProxy) {
    super({
      keepAlive: true,
      keepAliveMsecs: 15_000,
      maxSockets: 6,
      maxFreeSockets: 4,
      timeout: PROXY_AGENT_IDLE_TIMEOUT_MS,
    });
  }

  override createConnection(
    options: https.RequestOptions,
    callback?: (err: Error | null, stream: Duplex) => void,
  ): Duplex | null | undefined {
    openAgentTunnelSocket(
      this.parsedProxy,
      true,
      options as ProxyConnectionOptions,
      callback ?? (() => undefined),
    );
    return undefined;
  }
}

function getOrCreateProxyAgent(rawProxy: string, parsedProxy: ParsedProxy, isHttps: boolean): http.Agent | https.Agent {
  const key = `${isHttps ? "https" : "http"}|${rawProxy}`;
  const existing = proxyAgents.get(key);
  if (existing) {
    return existing;
  }
  const agent: http.Agent | https.Agent = isHttps
    ? new ProxyHttpsAgent(parsedProxy)
    : new ProxyHttpAgent(parsedProxy);
  proxyAgents.set(key, agent);
  return agent;
}

function sendProxiedRequestOnce(
  parsedUrl: URL,
  isHttps: boolean,
  port: number,
  method: string,
  headers: Record<string, string>,
  bodyBuf: Buffer | null,
  agent: http.Agent | https.Agent,
  signal: AbortSignal,
  timeoutMs: number,
): Promise<{ response: Response; retryableStaleSocket: false } | { retryableStaleSocket: true; error: Error }> {
  return new Promise((resolve, reject) => {
    let settled = false;
    let gotResponse = false;

    const finishErr = (err: unknown) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", onAbort);
      const error = err instanceof Error ? err : new Error(String(err));
      if (!gotResponse && req.reusedSocket && !signal.aborted) {
        resolve({ retryableStaleSocket: true, error });
        return;
      }
      reject(error);
    };

    const onAbort = () => {
      const err = signal.reason instanceof Error ? signal.reason : new Error("Request aborted");
      req.destroy();
      if (settled) return;
      settled = true;
      reject(err);
    };

    const reqOpts: https.RequestOptions & {
      _connectSignal?: AbortSignal;
      _connectTimeoutMs?: number;
    } = {
      protocol: parsedUrl.protocol,
      hostname: parsedUrl.hostname,
      port,
      path: `${parsedUrl.pathname}${parsedUrl.search}`,
      method,
      headers,
      agent,
      _connectSignal: signal,
      _connectTimeoutMs: Math.min(timeoutMs, PROXY_CONNECT_TIMEOUT_MS),
    };

    const req = (isHttps ? https.request : http.request)(reqOpts, (res) => {
      gotResponse = true;
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("end", () => {
        if (settled) return;
        settled = true;
        signal.removeEventListener("abort", onAbort);
        const resHeaders = new Headers();
        for (const [key, val] of Object.entries(res.headers)) {
          if (Array.isArray(val)) {
            for (const item of val) resHeaders.append(key, item);
          } else if (typeof val === "string") {
            resHeaders.set(key, val);
          }
        }
        const status = res.statusCode ?? 500;
        const bodyBytes = Buffer.concat(chunks);
        const nullBody = status === 204 || status === 205 || status === 304;
        resolve({
          retryableStaleSocket: false,
          response: new Response(nullBody ? null : bodyBytes, {
            status,
            statusText: res.statusMessage ?? "",
            headers: resHeaders,
          }),
        });
      });
      res.on("error", (err) => {
        req.destroy();
        finishErr(err);
      });
    });

    req.on("error", (err) => {
      req.destroy();
      finishErr(err);
    });

    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener("abort", onAbort, { once: true });
    if (bodyBuf && bodyBuf.length > 0) {
      req.write(bodyBuf);
    }
    req.end();
  });
}

export async function proxiedFetch(
  url: string,
  init: RequestInit,
  rawProxy: string,
  signal: AbortSignal,
  timeoutMs: number,
): Promise<Response> {
  const parsedUrl = new URL(url);
  const parsedProxy = parseProxySpec(rawProxy);
  const tempReq = new Request(url, {
    method: init.method ?? "GET",
    ...(init.headers !== undefined ? { headers: init.headers } : {}),
    ...(init.body !== undefined ? { body: init.body } : {}),
  });
  const bodyBuf = init.body != null ? Buffer.from(await tempReq.arrayBuffer()) : null;
  const headers: Record<string, string> = {};
  tempReq.headers.forEach((value, key) => {
    headers[key] = value;
  });
  if (bodyBuf) {
    headers["content-length"] = String(bodyBuf.byteLength);
  }
  if (!headers.connection) {
    headers.connection = "keep-alive";
  }

  const isHttps = parsedUrl.protocol === "https:";
  const port = Number(parsedUrl.port || (isHttps ? 443 : 80));
  const agent = getOrCreateProxyAgent(rawProxy, parsedProxy, isHttps);

  const first = await sendProxiedRequestOnce(
    parsedUrl,
    isHttps,
    port,
    tempReq.method,
    headers,
    bodyBuf,
    agent,
    signal,
    timeoutMs,
  );
  if (!first.retryableStaleSocket) {
    return first.response;
  }

  const retry = await sendProxiedRequestOnce(
    parsedUrl,
    isHttps,
    port,
    tempReq.method,
    headers,
    bodyBuf,
    agent,
    signal,
    timeoutMs,
  );
  if (retry.retryableStaleSocket) {
    throw retry.error;
  }
  return retry.response;
}

/**
 * Executes a Telegram Bot API request with bounded per-attempt timeouts,
 * direct-first auto-failover or sticky keep-alive SOCKS5/HTTP proxy pooling,
 * and automatic retries on transient drops or 5xx responses while passing 4xx through.
 */
export async function telegramFetchWithRetry(
  url: string,
  init: RequestInit,
  options: TelegramFetchOptions = {},
): Promise<Response> {
  const timeoutMs = options.timeoutMs ?? 10_000;
  const maxAttempts = Math.max(1, options.maxAttempts ?? 3);
  const retryDelayMs = options.retryDelayMs ?? 250;
  const explicitProxy = options.proxyUrl;
  const proxyPool = explicitProxy ? [explicitProxy] : configuredTelegramProxies;
  const routeMode: TelegramRouteMode = explicitProxy
    ? "proxy"
    : configuredTelegramMode === "auto" && proxyPool.length === 0
      ? "direct"
      : configuredTelegramMode;

  let lastError: unknown;
  let proxyAttemptIdx = 0;

  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    if (options.signal?.aborted) {
      throw options.signal.reason instanceof Error ? options.signal.reason : new Error("Request aborted");
    }

    const nowMs = Date.now();
    const healthyProxies = proxyPool.filter((p) => (telegramProxyBlockedUntil.get(p) ?? 0) <= nowMs);
    const canTryDirectFirst =
      routeMode === "auto" &&
      ((attempt === 0 && telegramDirectBlockedUntil <= nowMs) || healthyProxies.length === 0);

    let chosenProxy: string | undefined;
    let attemptTimeoutMs = timeoutMs;

    if (routeMode === "direct" || canTryDirectFirst) {
      chosenProxy = undefined;
      if (canTryDirectFirst && healthyProxies.length > 0 && timeoutMs <= 15_000) {
        attemptTimeoutMs = Math.min(timeoutMs, DIRECT_FAILOVER_TIMEOUT_MS);
      }
    } else if (healthyProxies.length > 0) {
      chosenProxy = healthyProxies[proxyAttemptIdx % healthyProxies.length];
      proxyAttemptIdx += 1;
    } else {
      chosenProxy = undefined;
    }

    const timeoutSignal = AbortSignal.timeout(attemptTimeoutMs);
    const signal = options.signal ? AbortSignal.any([options.signal, timeoutSignal]) : timeoutSignal;

    try {
      const res = chosenProxy
        ? await proxiedFetch(url, init, chosenProxy, signal, attemptTimeoutMs)
        : await fetch(url, { ...init, signal });

      if (!chosenProxy && telegramDirectWasBlocked) {
        telegramDirectWasBlocked = false;
        telegramDirectBlockedUntil = 0;
        getPlatformLogger().info("telegram", "direct.recovered", {});
      }

      if (res.status >= 500 && attempt + 1 < maxAttempts) {
        if (retryDelayMs > 0) await delay(retryDelayMs * (attempt + 1));
        continue;
      }
      return res;
    } catch (err) {
      lastError = err;
      const callerAborted = Boolean(options.signal?.aborted);

      if (chosenProxy && !callerAborted) {
        const msg = err instanceof Error ? err.message : String(err);
        const blockMs = msg.includes("rejected with code 2") ? SOCKS5_RULESET_BAN_MS : PROXY_TRANSIENT_BAN_MS;
        telegramProxyBlockedUntil.set(chosenProxy, Date.now() + blockMs);
        const remainingHealthy = proxyPool.filter((p) => (telegramProxyBlockedUntil.get(p) ?? 0) <= Date.now());
        if (routeMode === "auto" && remainingHealthy.length === 0) {
          telegramDirectBlockedUntil = 0;
        }
      } else if (!chosenProxy && routeMode === "auto" && !callerAborted) {
        telegramDirectBlockedUntil = Date.now() + DIRECT_COOLDOWN_MS;
        telegramDirectWasBlocked = true;
        if (healthyProxies.length > 0) {
          getPlatformLogger().warn("telegram", "direct.fallback_proxy", {
            cooldownSec: Math.round(DIRECT_COOLDOWN_MS / 1000),
            error: formatNetworkError(err),
          });
          if (attempt + 1 < maxAttempts) {
            continue;
          }
        }
      }

      if (callerAborted || attempt + 1 >= maxAttempts) {
        throw new Error(formatNetworkError(err), { cause: err });
      }
      if (retryDelayMs > 0) {
        await delay(retryDelayMs * (attempt + 1));
      }
    }
  }

  throw new Error(formatNetworkError(lastError), { cause: lastError });
}
