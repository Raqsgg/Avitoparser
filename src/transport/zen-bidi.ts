import { spawn, type ChildProcess } from "node:child_process";
import fs, { type FileHandle } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import {
  AdapterError,
  AdapterRateLimitError,
  BrowserTransportError,
} from "../domain/types.js";
import { getPlatformLogger, maskProxyForLog } from "../core/logger.js";
import { LocalProxyBridge, parseProxySpec } from "./proxy-bridge.js";

export interface BiDiSocket {
  send(data: string): void;
  close(): void;
  addEventListener(type: "open", listener: () => void): void;
  addEventListener(type: "message", listener: (ev: { data: unknown }) => void): void;
  addEventListener(type: "error", listener: () => void): void;
  addEventListener(type: "close", listener: () => void): void;
}

export type ZenPriority = "high" | "low";

export interface ZenLaunchOptions {
  zenPath?: string | undefined;
  cacheDir?: string | undefined;
  proxyUrl?: string | undefined;
  headless?: boolean | undefined;
  isolated?: boolean | undefined;
  navigationGapMs?: number | undefined;
  priority?: ZenPriority | undefined;
}

export interface ZenReadOptions<T = unknown> {
  timeoutMs?: number | undefined;
  pollIntervalMs?: number | undefined;
  fallbackOnTimeout?: ((lastData: T, status: number | null) => boolean) | undefined;
}

export const DEFAULT_REFUSAL_STATUSES = new Set([403, 429, 439]);
export const DEFAULT_COOLDOWN_SEC = 120;
const DEFAULT_NAVIGATION_GAP_MS = 2_000;
const MAX_TABS_PER_SESSION = 24;
const IDLE_SESSION_TTL_MS = 1_200_000;

export function getZenExecutableCandidates(cwd = process.cwd()): string[] {
  return [
    path.join(cwd, "runtime", "zen", "zen.exe"),
    path.join(process.env.ProgramFiles ?? "C:\\Program Files", "Zen Browser", "zen.exe"),
    path.join(process.env.LOCALAPPDATA ?? "", "Programs", "Zen Browser", "zen.exe"),
    path.join(process.env.LOCALAPPDATA ?? "", "Zen Browser", "zen.exe"),
  ].filter(Boolean);
}

export function findZenExecutable(customPath?: string): string | null {
  if (customPath) {
    return path.resolve(customPath);
  }
  return getZenExecutableCandidates()[0] ?? null;
}

export async function resolveZenExecutable(customPath?: string): Promise<string> {
  if (customPath) {
    const resolved = path.resolve(customPath);
    await fs.access(resolved);
    return resolved;
  }
  const candidates = getZenExecutableCandidates();
  for (const candidate of candidates) {
    try {
      const stat = await fs.stat(candidate);
      if (stat.isFile()) return candidate;
    } catch {
      continue;
    }
  }
  throw new BrowserTransportError("Zen Browser executable not found. Set ZEN_PATH.");
}

/**
 * Generates Firefox/Zen profile prefs matching the stable pre-04:18 baseline:
 * - images remain ENABLED (no `permissions.default.image = 2` anti-bot fingerprint);
 * - explicit proxy config when proxyUrl is provided, otherwise direct (`network.proxy.type = 0`).
 */
export function buildZenUserJs(proxyUrl?: string): string {
  const basePrefs = [
    'user_pref("app.update.enabled", false);',
    'user_pref("app.update.auto", false);',
    'user_pref("app.update.background.enabled", false);',
  ];
  if (!proxyUrl?.trim()) {
    return [...basePrefs, 'user_pref("network.proxy.type", 0);', ""].join("\n");
  }
  const parsed = parseProxySpec(proxyUrl);
  const host = JSON.stringify(parsed.host);
  if (parsed.protocol === "socks5") {
    return [
      ...basePrefs,
      'user_pref("network.proxy.type", 1);',
      `user_pref("network.proxy.socks", ${host});`,
      `user_pref("network.proxy.socks_port", ${parsed.port});`,
      'user_pref("network.proxy.socks_version", 5);',
      'user_pref("network.proxy.socks_remote_dns", true);',
      'user_pref("network.proxy.no_proxies_on", "localhost, 127.0.0.1");',
      "",
    ].join("\n");
  }
  return [
    ...basePrefs,
    'user_pref("network.proxy.type", 1);',
    `user_pref("network.proxy.http", ${host});`,
    `user_pref("network.proxy.http_port", ${parsed.port});`,
    `user_pref("network.proxy.ssl", ${host});`,
    `user_pref("network.proxy.ssl_port", ${parsed.port});`,
    'user_pref("network.proxy.no_proxies_on", "localhost, 127.0.0.1");',
    "",
  ].join("\n");
}

export function parseRetryAfterSeconds(headers: Array<{ name?: string; value?: { value?: string } }>): number {
  let maxDelay = 0;
  for (const header of headers) {
    if ((header.name ?? "").toLowerCase() !== "retry-after") continue;
    const raw = header.value?.value;
    if (typeof raw !== "string") continue;
    if (/^\d+$/.test(raw)) {
      maxDelay = Math.max(maxDelay, Number(raw));
      continue;
    }
    const parsedMs = Date.parse(raw);
    if (!Number.isNaN(parsedMs)) {
      const deltaSec = Math.ceil((parsedMs - Date.now()) / 1000);
      maxDelay = Math.max(maxDelay, deltaSec);
    }
  }
  return maxDelay;
}

interface PendingCommand {
  resolve: (result: Record<string, unknown>) => void;
  reject: (err: Error) => void;
  timer?: NodeJS.Timeout | undefined;
}

interface NavigationStatus {
  status: number | null;
  retryAfterSec: number;
}

export class BiDiTab {
  private readonly navigations = new Map<string, NavigationStatus>();
  private currentNavigation: string | null = null;
  private currentUrl: string | null = null;

  constructor(
    private readonly session: BiDiSession,
    readonly contextId: string,
    private readonly trackedHosts: ReadonlySet<string>,
  ) {}

  get status(): number | null {
    if (!this.currentNavigation) return null;
    return this.navigations.get(this.currentNavigation)?.status ?? null;
  }

  get retryAfterSec(): number {
    if (!this.currentNavigation) return 0;
    return this.navigations.get(this.currentNavigation)?.retryAfterSec ?? 0;
  }

  recordResponse(params: Record<string, unknown>): void {
    const navigation = typeof params.navigation === "string" ? params.navigation : null;
    const response = params.response as Record<string, unknown> | undefined;
    const request = params.request as Record<string, unknown> | undefined;
    const destination = request?.destination as string | null | undefined;
    const urlStr = typeof response?.url === "string" ? response.url : "";

    if (!navigation || (destination !== undefined && destination !== null && destination !== "document")) {
      return;
    }
    let host = "";
    try {
      host = new URL(urlStr).hostname.toLowerCase();
    } catch {
      return;
    }
    if (!this.trackedHosts.has(host)) {
      return;
    }

    const prev = this.navigations.get(navigation) ?? { status: null, retryAfterSec: 0 };
    const headers = Array.isArray(response?.headers)
      ? (response.headers as Array<{ name?: string; value?: { value?: string } }>)
      : [];
    const retrySec = Math.max(prev.retryAfterSec, parseRetryAfterSeconds(headers));
    const rawStatus = typeof response?.status === "number" ? response.status : null;
    // Do not sticky-lock 439: Zen resolves Avito's firewallPow JS challenge and
    // redirects (usually under a new navigation ID) to HTTP 200.
    const status = rawStatus ?? prev.status;
    this.navigations.set(navigation, { status, retryAfterSec: retrySec });
    this.currentNavigation = navigation;
  }

  throwIfRefused(): void {
    if (this.status !== null && DEFAULT_REFUSAL_STATUSES.has(this.status)) {
      const baseCooldown = this.status === 439 ? 90 : DEFAULT_COOLDOWN_SEC;
      const waitSec = Math.max(baseCooldown, this.retryAfterSec);
      const message =
        this.status === 403
          ? "Site blocked page load (HTTP 403)."
          : this.status === 439
            ? "Site rejected page load (HTTP 439)."
            : `Site temporarily rate-limited checks (HTTP ${this.status}).`;
      throw new AdapterRateLimitError(message, this.status, waitSec);
    }
  }

  async navigate(url: string, timeoutMs = 20_000): Promise<void> {
    this.navigations.clear();
    this.currentNavigation = null;
    this.currentUrl = url;
    const result = await this.session.call(
      "browsingContext.navigate",
      { context: this.contextId, url, wait: "none" },
      timeoutMs,
    );
    const navId = typeof result.navigation === "string" ? result.navigation : null;
    if (!this.currentNavigation && navId) {
      this.currentNavigation = navId;
    }
  }

  async evaluateJson<T>(expression: string, timeoutMs = 15_000): Promise<T | null> {
    const res = await this.session.call(
      "script.evaluate",
      {
        target: { context: this.contextId },
        awaitPromise: false,
        expression,
      },
      timeoutMs,
    );
    if (res.type !== "success") return null;
    const inner = res.result as { value?: unknown } | undefined;
    if (typeof inner?.value !== "string") return null;
    return JSON.parse(inner.value) as T;
  }

  async readUntil<T>(
    url: string,
    expression: string,
    isReady: (data: T, status: number | null) => boolean,
    options: ZenReadOptions<T> = {},
  ): Promise<T> {
    const timeoutMs = options.timeoutMs ?? 20_000;
    const pollIntervalMs = options.pollIntervalMs ?? 1_000; // Matches 03:57 stable baseline (1s).
    await this.navigate(url, timeoutMs);

    const deadline = Date.now() + timeoutMs;
    let first439At: number | null = null;
    let lastData: T | null = null;
    let lastDataStatus: number | null = null;
    while (Date.now() < deadline) {
      await delay(pollIntervalMs);
      if (this.status === 439 && first439At === null) {
        first439At = Date.now();
      }
      if (this.status === 403 || this.status === 429) {
        this.throwIfRefused();
      }
      const remainingMs = Math.max(1_000, deadline - Date.now());
      let data: T | null = null;
      try {
        data = await this.evaluateJson<T>(expression, Math.min(15_000, remainingMs));
      } catch (err) {
        if (this.status === 403 || this.status === 429) {
          this.throwIfRefused();
        }
        // Mid-challenge redirect (HTTP 439 firewallPow -> HTTP 200) swaps the document context;
        // retry polling unless the WebSocket session itself died.
        if (this.session.isClosed || !(err instanceof BrowserTransportError) || !err.message.startsWith("Zen BiDi error:")) {
          throw err;
        }
        continue;
      }
      if (this.status === 403 || this.status === 429) {
        this.throwIfRefused();
      }
      if (data !== null) {
        lastData = data;
        lastDataStatus = this.status;
      }
      if (data && isReady(data, this.status)) {
        if (first439At !== null) {
          getPlatformLogger().info("zen", "pow.resolved", {
            url: this.currentUrl,
            resolvedMs: Date.now() - first439At,
          });
        }
        return data;
      }
    }
    this.throwIfRefused();
    if (
      lastData !== null &&
      lastDataStatus === this.status &&
      options.fallbackOnTimeout?.(lastData, this.status)
    ) {
      getPlatformLogger().warn("zen", "read_partial_fallback", {
        url: this.currentUrl,
        status: this.status,
        timeoutMs,
      });
      return lastData;
    }
    const statusNote = this.status !== null ? ` (HTTP ${this.status})` : "";
    getPlatformLogger().warn("zen", "read_timeout", {
      url: this.currentUrl,
      status: this.status,
      timeoutMs,
    });
    throw new AdapterError(`Zen timed out waiting for page readiness${statusNote}.`, this.retryAfterSec);
  }
}

export class BiDiSession {
  private commandId = 0;
  private readonly pending = new Map<number, PendingCommand>();
  private readonly tabs = new Map<string, BiDiTab>();
  private closed = false;

  get isClosed(): boolean {
    return this.closed;
  }

  constructor(private readonly socket: BiDiSocket) {
    socket.addEventListener("message", (ev) => this.handleMessage(String(ev.data)));
    socket.addEventListener("error", () => this.failAll(new BrowserTransportError("Zen BiDi socket error.")));
    socket.addEventListener("close", () => this.failAll(new BrowserTransportError("Zen BiDi socket closed.")));
  }

  static async connect(wsUrl: string, timeoutMs = 5_000): Promise<BiDiSession> {
    const ws = new WebSocket(wsUrl);
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        ws.close();
        reject(new BrowserTransportError("Timed out connecting to Zen BiDi WebSocket."));
      }, timeoutMs);
      ws.addEventListener("open", () => {
        clearTimeout(timer);
        resolve();
      });
      ws.addEventListener("error", () => {
        clearTimeout(timer);
        reject(new BrowserTransportError("Failed to connect to Zen BiDi WebSocket."));
      });
    });
    return new BiDiSession(ws as unknown as BiDiSocket);
  }

  private handleMessage(raw: string): void {
    let payload: Record<string, unknown>;
    try {
      payload = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      return;
    }

    if (payload.method === "network.responseStarted" && payload.params) {
      const params = payload.params as Record<string, unknown>;
      const ctx = typeof params.context === "string" ? params.context : "";
      this.tabs.get(ctx)?.recordResponse(params);
      return;
    }

    const id = typeof payload.id === "number" ? payload.id : null;
    if (id === null) return;
    const entry = this.pending.get(id);
    if (!entry) return;
    this.pending.delete(id);
    if (entry.timer) clearTimeout(entry.timer);

    if (payload.error) {
      entry.reject(new BrowserTransportError(`Zen BiDi error: ${String(payload.error)}`));
      return;
    }
    entry.resolve((payload.result as Record<string, unknown>) ?? {});
  }

  private failAll(err: Error): void {
    this.closed = true;
    for (const [id, entry] of this.pending) {
      this.pending.delete(id);
      if (entry.timer) clearTimeout(entry.timer);
      entry.reject(err);
    }
  }

  call(method: string, params: Record<string, unknown> = {}, timeoutMs = 20_000): Promise<Record<string, unknown>> {
    if (this.closed) {
      return Promise.reject(new BrowserTransportError("Zen BiDi session already closed."));
    }
    const id = ++this.commandId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new BrowserTransportError(`Zen BiDi timeout on ${method}.`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.socket.send(JSON.stringify({ id, method, params }));
    });
  }

  async openTab(trackedHosts: ReadonlySet<string>): Promise<BiDiTab> {
    if (this.tabs.size === 0) {
      await this.call("session.new", { capabilities: {} });
      const tree = await this.call("browsingContext.getTree");
      const contexts = tree.contexts as Array<{ context?: string }> | undefined;
      const contextId = contexts?.[0]?.context;
      if (!contextId) {
        throw new BrowserTransportError("Zen did not expose a browsing context.");
      }
      await this.call("session.subscribe", { events: ["network.responseStarted"] });
      const tab = new BiDiTab(this, contextId, trackedHosts);
      this.tabs.set(contextId, tab);
      return tab;
    }
    const firstContext = this.tabs.keys().next().value;
    const created = await this.call("browsingContext.create", {
      type: "tab",
      background: true,
      referenceContext: firstContext,
    });
    const contextId = typeof created.context === "string" ? created.context : "";
    if (!contextId) {
      throw new BrowserTransportError("Failed to create background tab in Zen.");
    }
    const tab = new BiDiTab(this, contextId, trackedHosts);
    this.tabs.set(contextId, tab);
    return tab;
  }

  async closeTab(tab: BiDiTab): Promise<void> {
    this.tabs.delete(tab.contextId);
    if (this.closed) return;
    try {
      await this.call("browsingContext.close", { context: tab.contextId }, 3_000);
    } catch {
      // Tab may already be closing or discarded.
    }
  }

  async close(): Promise<void> {
    if (this.closed) return;
    try {
      await this.call("browser.close", {}, 1_500);
    } catch {
      // Ignore shutdown errors on closing socket.
    } finally {
      this.closed = true;
      this.socket.close();
    }
  }
}

async function waitForBiDiEndpoint(proc: ChildProcess, logPath: string, timeoutMs = 12_000): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline && proc.exitCode === null) {
    try {
      const log = await fs.readFile(logPath, "utf8");
      const match = log.match(/WebDriver BiDi listening on (ws:\/\/(?:127\.0\.0\.1|localhost):\d+)/);
      if (match?.[1]) {
        return `${match[1]}/session`;
      }
    } catch {
      // Log file may not exist yet.
    }
    await delay(100);
  }
  throw new BrowserTransportError("Temporary Zen process did not open WebDriver BiDi endpoint.");
}

async function cleanupTempProfile(runDir: string, retries = 8): Promise<void> {
  for (let i = 0; i <= retries; i++) {
    try {
      await fs.rm(runDir, { recursive: true, force: true });
      return;
    } catch {
      if (i < retries) await delay(250);
    }
  }
}

interface LaunchedZenSession {
  proc: ChildProcess;
  session: BiDiSession;
  runDir: string;
  logHandle: FileHandle;
  proxyBridge?: LocalProxyBridge | undefined;
}

interface WarmBrowserHandle extends LaunchedZenSession {
  key: string;
  uses: number;
  idleTimer?: NodeJS.Timeout | undefined;
}

async function spawnZenSession(options: ZenLaunchOptions): Promise<LaunchedZenSession> {
  const zenPath = await resolveZenExecutable(options.zenPath);
  const workspace = path.resolve(options.cacheDir ?? path.join(os.tmpdir(), "avitoparser-zen"));
  await fs.mkdir(workspace, { recursive: true });
  const runDir = await fs.mkdtemp(path.join(workspace, "avito-monitor-"));
  const profileDir = path.join(runDir, "profile");
  await fs.mkdir(profileDir, { recursive: true });

  let proxyBridge: LocalProxyBridge | undefined;
  let effectiveProxyUrl = options.proxyUrl;
  if (options.proxyUrl?.trim()) {
    const parsedProxy = parseProxySpec(options.proxyUrl);
    if (parsedProxy.username || parsedProxy.password) {
      proxyBridge = new LocalProxyBridge(parsedProxy);
      await proxyBridge.start();
      effectiveProxyUrl = proxyBridge.localProxyUrl;
    }
  }

  await fs.writeFile(path.join(profileDir, "user.js"), buildZenUserJs(effectiveProxyUrl), "utf8");

  const logPath = path.join(runDir, "zen.log");
  const logHandle = await fs.open(logPath, "w");
  const headless = options.headless ?? true;
  const args = [
    ...(headless ? ["--headless"] : []),
    "--no-remote",
    "--profile",
    profileDir,
    "--remote-debugging-port",
    "0",
    "about:blank",
  ];

  const proc = spawn(zenPath, args, {
    cwd: runDir,
    env: { ...process.env, ...(headless ? { MOZ_HEADLESS: "1" } : {}) },
    stdio: ["ignore", logHandle.fd, logHandle.fd],
    windowsHide: true,
  });

  try {
    const wsUrl = await waitForBiDiEndpoint(proc, logPath);
    const session = await BiDiSession.connect(wsUrl);
    return { proc, session, runDir, logHandle, proxyBridge };
  } catch (err) {
    if (proc.exitCode === null) proc.kill();
    await logHandle.close().catch(() => undefined);
    await proxyBridge?.close().catch(() => undefined);
    await cleanupTempProfile(runDir);
    throw err;
  }
}

async function teardownZenSession(handle: LaunchedZenSession): Promise<void> {
  await handle.session.close();
  if (handle.proc.exitCode === null) {
    handle.proc.kill();
  }
  await handle.logHandle.close().catch(() => undefined);
  await handle.proxyBridge?.close().catch(() => undefined);
  await cleanupTempProfile(handle.runDir);
}

interface PriorityLaneState {
  running: boolean;
  high: Array<() => void>;
  low: Array<() => void>;
}

export class WarmZenPool {
  private readonly browsers = new Map<string, WarmBrowserHandle>();
  private readonly lanes = new Map<string, PriorityLaneState>();
  private readonly lastNavAt = new Map<string, number>();

  private getLane(key: string): PriorityLaneState {
    let lane = this.lanes.get(key);
    if (!lane) {
      lane = { running: false, high: [], low: [] };
      this.lanes.set(key, lane);
    }
    return lane;
  }

  private async destroyBrowser(key: string): Promise<void> {
    const handle = this.browsers.get(key);
    if (!handle) return;
    this.browsers.delete(key);
    if (handle.idleTimer) {
      clearTimeout(handle.idleTimer);
    }
    await teardownZenSession(handle);
  }

  private refreshIdleTimer(handle: WarmBrowserHandle): void {
    if (handle.idleTimer) clearTimeout(handle.idleTimer);
    handle.idleTimer = setTimeout(() => {
      void this.destroyBrowser(handle.key);
    }, IDLE_SESSION_TTL_MS);
    handle.idleTimer.unref();
  }

  async runPrioritized<T>(
    key: string,
    priority: ZenPriority,
    navGapMs: number,
    task: () => Promise<T>,
  ): Promise<T> {
    const lane = this.getLane(key);
    if (lane.running) {
      await new Promise<void>((resolve) => {
        if (priority === "high") {
          lane.high.push(resolve);
        } else {
          lane.low.push(resolve);
        }
      });
    } else {
      lane.running = true;
    }

    try {
      const jitterCap = priority === "high" ? 300 : 600;
      const jitterMs = navGapMs > 0 ? Math.floor(Math.random() * jitterCap) : 0;
      const targetGapMs = navGapMs + jitterMs;
      const elapsed = Date.now() - (this.lastNavAt.get(key) ?? 0);
      if (elapsed < targetGapMs) {
        await delay(targetGapMs - elapsed);
      }
      try {
        return await task();
      } finally {
        this.lastNavAt.set(key, Date.now());
      }
    } finally {
      const next = lane.high.shift() ?? lane.low.shift();
      if (next) {
        next();
      } else {
        lane.running = false;
      }
    }
  }

  async withTab<T>(
    trackedHosts: ReadonlySet<string>,
    options: ZenLaunchOptions,
    fn: (tab: BiDiTab) => Promise<T>,
  ): Promise<T> {
    const key = `${options.zenPath ?? ""}|${options.proxyUrl ?? "direct"}|${options.headless ?? true}`;
    const priority = options.priority ?? "high";
    const navGapMs = options.navigationGapMs ?? DEFAULT_NAVIGATION_GAP_MS;

    return await this.runPrioritized(key, priority, navGapMs, async () => {
      let handle = this.browsers.get(key);
      if (handle && (handle.session.isClosed || handle.proc.exitCode !== null || handle.uses >= MAX_TABS_PER_SESSION)) {
        await this.destroyBrowser(key);
        handle = undefined;
      }

      if (!handle) {
        const launchStart = Date.now();
        const launched = await spawnZenSession(options);
        // Keep initial tab anchored on about:blank so PoW/session cookies stay warm across requests.
        await launched.session.openTab(trackedHosts);
        handle = { ...launched, key, uses: 0 };
        this.browsers.set(key, handle);
        getPlatformLogger().info("zen", "session.launch", {
          proxy: maskProxyForLog(options.proxyUrl),
          bridgePort: launched.proxyBridge?.localPort ?? null,
          launchMs: Date.now() - launchStart,
        });
      }

      if (handle.idleTimer) {
        clearTimeout(handle.idleTimer);
        handle.idleTimer = undefined;
      }

      const tab = await handle.session.openTab(trackedHosts);
      handle.uses += 1;
      let shouldResetBrowser = false;
      let resetReason = "";
      try {
        return await fn(tab);
      } catch (err) {
        if (err instanceof AdapterRateLimitError) {
          // Preserve warm browser session & PoW cookies on temporary HTTP 429; only reset on hard 403/439 blocks.
          shouldResetBrowser = err.statusCode === 403 || err.statusCode === 439;
          resetReason = `rate_limit_${err.statusCode}`;
          getPlatformLogger().warn("zen", "http.refusal", {
            statusCode: err.statusCode,
            retryAfterSec: err.retryAfterSec,
            proxy: maskProxyForLog(options.proxyUrl),
            uses: handle.uses,
          });
        } else if (err instanceof BrowserTransportError) {
          shouldResetBrowser = true;
          resetReason = "transport_error";
          getPlatformLogger().error("zen", "transport.error", {
            message: err.message,
            proxy: maskProxyForLog(options.proxyUrl),
            uses: handle.uses,
          });
        } else if (err instanceof AdapterError && /timed out waiting for page readiness/i.test(err.message)) {
          shouldResetBrowser = true;
          resetReason = "read_timeout";
        }
        throw err;
      } finally {
        await handle.session.closeTab(tab).catch(() => undefined);
        if (shouldResetBrowser || handle.uses >= MAX_TABS_PER_SESSION || handle.session.isClosed) {
          getPlatformLogger().info("zen", "session.reset", {
            reason: resetReason || (handle.session.isClosed ? "closed" : "max_tabs"),
            uses: handle.uses,
            proxy: maskProxyForLog(options.proxyUrl),
          });
          await this.destroyBrowser(key);
        } else {
          this.refreshIdleTimer(handle);
        }
      }
    });
  }

  async closeAll(): Promise<void> {
    const keys = [...this.browsers.keys()];
    await Promise.all(keys.map((k) => this.destroyBrowser(k)));
  }
}

const defaultZenPool = new WarmZenPool();

export async function closeAllZenSessions(): Promise<void> {
  await defaultZenPool.closeAll();
}

/**
 * Acquires a clean tab on a warm session-pooled (or disposable when `isolated: true`)
 * headless Zen Browser process, paced serially per IP/proxy slot.
 */
export async function withZenTab<T>(
  trackedHosts: ReadonlySet<string>,
  options: ZenLaunchOptions,
  fn: (tab: BiDiTab) => Promise<T>,
): Promise<T> {
  if (!options.isolated) {
    return await defaultZenPool.withTab(trackedHosts, options, fn);
  }

  const launched = await spawnZenSession(options);
  try {
    const tab = await launched.session.openTab(trackedHosts);
    return await fn(tab);
  } finally {
    await teardownZenSession(launched);
  }
}
