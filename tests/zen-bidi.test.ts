import assert from "node:assert/strict";
import test from "node:test";

import { createAvitoCardsReadiness } from "../src/adapters/avito/avito-adapter.js";
import { AVITO_CARDS_SCRIPT, AVITO_DETAILS_SCRIPT } from "../src/adapters/avito/scripts.js";
import { AdapterError, AdapterRateLimitError } from "../src/domain/types.js";
import {
  BiDiSession,
  buildZenUserJs,
  parseRetryAfterSeconds,
  WarmZenPool,
  type BiDiSocket,
} from "../src/transport/zen-bidi.js";

class MockBiDiSocket implements BiDiSocket {
  private readonly listeners = new Map<string, Array<(ev: { data: unknown }) => void>>();
  sent: Array<Record<string, unknown>> = [];
  closed = false;

  constructor(private readonly onCommand: (msg: Record<string, unknown>, socket: MockBiDiSocket) => void) {}

  addEventListener(type: string, listener: (ev: { data: unknown }) => void): void {
    const arr = this.listeners.get(type) ?? [];
    arr.push(listener);
    this.listeners.set(type, arr);
  }

  emit(type: string, data: { data: unknown } = { data: null }): void {
    for (const listener of this.listeners.get(type) ?? []) {
      listener(data);
    }
  }

  send(raw: string): void {
    const msg = JSON.parse(raw) as Record<string, unknown>;
    this.sent.push(msg);
    this.onCommand(msg, this);
  }

  close(): void {
    this.closed = true;
  }
}

test("buildZenUserJs keeps images enabled (pre-04:18 baseline) and supports proxy prefs", () => {
  const direct = buildZenUserJs();
  assert.match(direct, /network\.proxy\.type",\s*0/);
  assert.doesNotMatch(direct, /permissions\.default\.image/);

  const proxied = buildZenUserJs("http://user:pass@10.20.30.40:8085");
  assert.match(proxied, /network\.proxy\.type",\s*1/);
  assert.match(proxied, /network\.proxy\.http",\s*"10\.20\.30\.40"/);
  assert.match(proxied, /network\.proxy\.http_port",\s*8085/);
  assert.doesNotMatch(proxied, /permissions\.default\.image/);

  const socks = buildZenUserJs("socks5://10.20.30.40:1080");
  assert.match(socks, /network\.proxy\.socks",\s*"10\.20\.30\.40"/);
  assert.match(socks, /network\.proxy\.socks_port",\s*1080/);
  assert.match(socks, /network\.proxy\.socks_version",\s*5/);
});

test("AVITO_CARDS_SCRIPT requires readyState === complete and scripts parse cleanly", () => {
  assert.match(AVITO_CARDS_SCRIPT, /document\.readyState === 'complete'/);
  assert.doesNotMatch(AVITO_CARDS_SCRIPT, /document\.readyState !== 'loading'/);
  assert.match(AVITO_CARDS_SCRIPT, /blocked/);
  assert.match(AVITO_DETAILS_SCRIPT, /blocked/);
  assert.match(AVITO_DETAILS_SCRIPT, /\.slice\(0,\s*8\)/);
  assert.doesNotThrow(() => new Function(AVITO_CARDS_SCRIPT));
  assert.doesNotThrow(() => new Function(AVITO_DETAILS_SCRIPT));
});

test("parseRetryAfterSeconds parses integer seconds", () => {
  assert.equal(parseRetryAfterSeconds([{ name: "Retry-After", value: { value: "240" } }]), 240);
  assert.equal(parseRetryAfterSeconds([]), 0);
});

test("BiDiTab ignores subresource 439 and raises AdapterRateLimitError on persistent document 439", async () => {
  const socket = new MockBiDiSocket((msg, sock) => {
    const id = msg.id as number;
    const method = msg.method as string;
    if (method === "session.new" || method === "session.subscribe" || method === "browser.close") {
      sock.emit("message", { data: JSON.stringify({ id, result: {} }) });
      return;
    }
    if (method === "browsingContext.getTree") {
      sock.emit("message", { data: JSON.stringify({ id, result: { contexts: [{ context: "tab-1" }] } }) });
      return;
    }
    if (method === "browsingContext.navigate") {
      sock.emit("message", {
        data: JSON.stringify({
          method: "network.responseStarted",
          params: {
            context: "tab-1",
            navigation: "nav-1",
            request: { destination: "script" },
            response: { url: "https://www.avito.ru/static/app.js", status: 439, headers: [] },
          },
        }),
      });
      sock.emit("message", {
        data: JSON.stringify({
          method: "network.responseStarted",
          params: {
            context: "tab-1",
            navigation: "nav-1",
            request: { destination: "document" },
            response: {
              url: "https://www.avito.ru/all/telefony",
              status: 439,
              headers: [{ name: "Retry-After", value: { value: "180" } }],
            },
          },
        }),
      });
      sock.emit("message", { data: JSON.stringify({ id, result: { navigation: "nav-1" } }) });
      return;
    }
    if (method === "script.evaluate") {
      sock.emit("message", {
        data: JSON.stringify({
          id,
          result: { type: "success", result: { value: JSON.stringify({ entries: [], empty: false, loaded: false }) } },
        }),
      });
    }
  });

  const session = new BiDiSession(socket);
  const tab = await session.openTab(new Set(["www.avito.ru"]));

  await assert.rejects(
    () =>
      tab.readUntil<{ entries: unknown[]; empty: boolean; loaded: boolean }>(
        "https://www.avito.ru/all/telefony",
        "...",
        (data, status) => status === 200 && (data.entries.length > 0 || (data.loaded && data.empty)),
        { timeoutMs: 45, pollIntervalMs: 10 },
      ),
    (err: unknown) => {
      assert.ok(err instanceof AdapterRateLimitError);
      assert.equal(err.statusCode, 439);
      assert.equal(err.retryAfterSec, 180);
      return true;
    },
  );
  await session.close();
});

test("BiDiTab recovers when transient 439 resolves to 200 on new navigation ID and tolerates interactive cards", async () => {
  let evalCount = 0;
  const socket = new MockBiDiSocket((msg, sock) => {
    const id = msg.id as number;
    const method = msg.method as string;
    if (method === "session.new" || method === "session.subscribe" || method === "browser.close") {
      sock.emit("message", { data: JSON.stringify({ id, result: {} }) });
      return;
    }
    if (method === "browsingContext.getTree") {
      sock.emit("message", { data: JSON.stringify({ id, result: { contexts: [{ context: "tab-1" }] } }) });
      return;
    }
    if (method === "browsingContext.navigate") {
      // Subresource 439 plus initial PoW challenge HTTP 439 on nav-1:
      sock.emit("message", {
        data: JSON.stringify({
          method: "network.responseStarted",
          params: {
            context: "tab-1",
            navigation: "nav-1",
            request: { destination: "document" },
            response: { url: "https://www.avito.ru/all/telefony", status: 439, headers: [] },
          },
        }),
      });
      sock.emit("message", { data: JSON.stringify({ id, result: { navigation: "nav-1" } }) });
      return;
    }
    if (method === "script.evaluate") {
      evalCount += 1;
      if (evalCount === 1) {
        sock.emit("message", {
          data: JSON.stringify({
            id,
            result: { type: "success", result: { value: JSON.stringify({ entries: [], empty: false, loaded: true }) } },
          }),
        });
        return;
      }
      if (evalCount === 2) {
        // Simulate mid-redirect context replacement + new HTTP 200 navigation nav-2:
        sock.emit("message", {
          data: JSON.stringify({
            method: "network.responseStarted",
            params: {
              context: "tab-1",
              navigation: "nav-2",
              request: { destination: "document" },
              response: { url: "https://www.avito.ru/all/telefony", status: 200, headers: [] },
            },
          }),
        });
        sock.emit("message", { data: JSON.stringify({ id, error: "no such frame" }) });
        return;
      }
      // Subresource 439 later must not clobber document 200:
      sock.emit("message", {
        data: JSON.stringify({
          method: "network.responseStarted",
          params: {
            context: "tab-1",
            navigation: "nav-2",
            request: { destination: "image" },
            response: { url: "https://www.avito.ru/pixel.gif", status: 439, headers: [] },
          },
        }),
      });
      sock.emit("message", {
        data: JSON.stringify({
          id,
          result: {
            type: "success",
            result: { value: JSON.stringify({ entries: [{ id: "42" }], empty: false, loaded: false }) },
          },
        }),
      });
    }
  });

  const session = new BiDiSession(socket);
  const tab = await session.openTab(new Set(["www.avito.ru"]));

  const page = await tab.readUntil<{ entries: Array<{ id: string }>; empty: boolean; loaded: boolean }>(
    "https://www.avito.ru/all/telefony",
    "...",
    (data, status) => status === 200 && (data.entries.length > 0 || (data.loaded && data.empty)),
    { timeoutMs: 2_000, pollIntervalMs: 10 },
  );

  assert.equal(tab.status, 200);
  assert.equal(page.entries.length, 1);
  assert.equal(page.entries[0]?.id, "42");
  await session.close();
});

test("BiDiTab fails fast on HTTP 429 rate limit", async () => {
  let evalCalls = 0;
  const socket = new MockBiDiSocket((msg, sock) => {
    const id = msg.id as number;
    const method = msg.method as string;
    if (method === "session.new" || method === "session.subscribe" || method === "browser.close") {
      sock.emit("message", { data: JSON.stringify({ id, result: {} }) });
      return;
    }
    if (method === "browsingContext.getTree") {
      sock.emit("message", { data: JSON.stringify({ id, result: { contexts: [{ context: "tab-1" }] } }) });
      return;
    }
    if (method === "browsingContext.navigate") {
      sock.emit("message", {
        data: JSON.stringify({
          method: "network.responseStarted",
          params: {
            context: "tab-1",
            navigation: "nav-1",
            request: { destination: "document" },
            response: {
              url: "https://www.avito.ru/all/telefony",
              status: 429,
              headers: [{ name: "Retry-After", value: { value: "240" } }],
            },
          },
        }),
      });
      sock.emit("message", { data: JSON.stringify({ id, result: { navigation: "nav-1" } }) });
      return;
    }
    if (method === "script.evaluate") {
      evalCalls += 1;
      sock.emit("message", { data: JSON.stringify({ id, result: { type: "success", result: { value: "{}" } } }) });
    }
  });

  const session = new BiDiSession(socket);
  const tab = await session.openTab(new Set(["www.avito.ru"]));

  await assert.rejects(
    () => tab.readUntil("https://www.avito.ru/all/telefony", "...", () => false, { timeoutMs: 3_000, pollIntervalMs: 10 }),
    (err: unknown) => {
      assert.ok(err instanceof AdapterRateLimitError);
      assert.equal(err.statusCode, 429);
      assert.equal(err.retryAfterSec, 240);
      return true;
    },
  );
  assert.equal(evalCalls, 0);
  await session.close();
});

test("BiDiTab fails fast on HTTP 403 IP block without waiting for readiness timeout", async () => {
  let evalCalls = 0;
  const socket = new MockBiDiSocket((msg, sock) => {
    const id = msg.id as number;
    const method = msg.method as string;
    if (method === "session.new" || method === "session.subscribe" || method === "browser.close") {
      sock.emit("message", { data: JSON.stringify({ id, result: {} }) });
      return;
    }
    if (method === "browsingContext.getTree") {
      sock.emit("message", { data: JSON.stringify({ id, result: { contexts: [{ context: "tab-1" }] } }) });
      return;
    }
    if (method === "browsingContext.navigate") {
      sock.emit("message", {
        data: JSON.stringify({
          method: "network.responseStarted",
          params: {
            context: "tab-1",
            navigation: "nav-1",
            request: { destination: "document" },
            response: { url: "https://www.avito.ru/all/telefony", status: 403, headers: [] },
          },
        }),
      });
      sock.emit("message", { data: JSON.stringify({ id, result: { navigation: "nav-1" } }) });
      return;
    }
    if (method === "script.evaluate") {
      evalCalls += 1;
      sock.emit("message", { data: JSON.stringify({ id, result: { type: "success", result: { value: "{}" } } }) });
    }
  });

  const session = new BiDiSession(socket);
  const tab = await session.openTab(new Set(["www.avito.ru"]));

  await assert.rejects(
    () => tab.readUntil("https://www.avito.ru/all/telefony", "...", () => false, { timeoutMs: 5_000, pollIntervalMs: 10 }),
    (err: unknown) => {
      assert.ok(err instanceof AdapterRateLimitError);
      assert.equal(err.statusCode, 403);
      return true;
    },
  );
  assert.equal(evalCalls, 0);
  await session.close();
});

test("BiDiTab.readUntil returns fallbackOnTimeout data on HTTP 200 timeout, but still rejects empty or 439", async () => {
  let docStatus = 200;
  let evalPayload: { entries: Array<{ id: string }>; empty: boolean; loaded: boolean } = {
    entries: [{ id: "1" }],
    empty: false,
    loaded: false,
  };
  const socket = new MockBiDiSocket((msg, sock) => {
    const id = msg.id as number;
    const method = msg.method as string;
    if (method === "session.new" || method === "session.subscribe" || method === "browser.close") {
      sock.emit("message", { data: JSON.stringify({ id, result: {} }) });
      return;
    }
    if (method === "browsingContext.getTree") {
      sock.emit("message", { data: JSON.stringify({ id, result: { contexts: [{ context: "tab-1" }] } }) });
      return;
    }
    if (method === "browsingContext.navigate") {
      sock.emit("message", {
        data: JSON.stringify({
          method: "network.responseStarted",
          params: {
            context: "tab-1",
            navigation: `nav-${id}`,
            request: { destination: "document" },
            response: { url: "https://www.avito.ru/all/telefony", status: docStatus, headers: [] },
          },
        }),
      });
      sock.emit("message", { data: JSON.stringify({ id, result: { navigation: `nav-${id}` } }) });
      return;
    }
    if (method === "script.evaluate") {
      sock.emit("message", {
        data: JSON.stringify({
          id,
          result: { type: "success", result: { value: JSON.stringify(evalPayload) } },
        }),
      });
    }
  });

  const session = new BiDiSession(socket);
  const tab = await session.openTab(new Set(["www.avito.ru"]));

  const fallbackPage = await tab.readUntil<typeof evalPayload>(
    "https://www.avito.ru/all/telefony",
    "...",
    (data, status) => status === 200 && Boolean(data.loaded),
    {
      timeoutMs: 40,
      pollIntervalMs: 10,
      fallbackOnTimeout: (data, status) => status === 200 && data.entries.length > 0,
    },
  );
  assert.equal(fallbackPage.entries[0]?.id, "1");

  evalPayload = { entries: [], empty: false, loaded: false };
  await assert.rejects(
    () =>
      tab.readUntil<typeof evalPayload>(
        "https://www.avito.ru/all/telefony",
        "...",
        (data, status) => status === 200 && Boolean(data.loaded),
        {
          timeoutMs: 40,
          pollIntervalMs: 10,
          fallbackOnTimeout: (data, status) => status === 200 && data.entries.length > 0,
        },
      ),
    (err: unknown) => err instanceof AdapterError && !(err instanceof AdapterRateLimitError),
  );

  docStatus = 439;
  evalPayload = { entries: [{ id: "1" }], empty: false, loaded: false };
  await assert.rejects(
    () =>
      tab.readUntil<typeof evalPayload>(
        "https://www.avito.ru/all/telefony",
        "...",
        (data, status) => status === 200 && Boolean(data.loaded),
        {
          timeoutMs: 40,
          pollIntervalMs: 10,
          fallbackOnTimeout: (data, status) => status === 200 && data.entries.length > 0,
        },
      ),
    (err: unknown) => err instanceof AdapterRateLimitError && err.statusCode === 439,
  );

  await session.close();
});

test("createAvitoCardsReadiness(true) stabilizes DOM counts and accepts blocked or loaded immediately", () => {
  const mkEntries = (n: number) => Array.from({ length: n }, (_, i) => ({ id: String(i), title: "", price: "", url: "" }));

  const wide = createAvitoCardsReadiness(true);
  assert.equal(wide({ entries: mkEntries(10), empty: false, loaded: false }, 200), false);
  assert.equal(wide({ entries: mkEntries(48), empty: false, loaded: false }, 200), false);
  assert.equal(wide({ entries: mkEntries(48), empty: false, loaded: false }, 200), true);

  const narrow = createAvitoCardsReadiness(true);
  assert.equal(narrow({ entries: mkEntries(7), empty: false, loaded: false }, 200), false);
  assert.equal(narrow({ entries: mkEntries(7), empty: false, loaded: false }, 200), false);
  assert.equal(narrow({ entries: mkEntries(7), empty: false, loaded: false }, 200), false);
  assert.equal(narrow({ entries: mkEntries(7), empty: false, loaded: false }, 200), true);

  const instant = createAvitoCardsReadiness(true);
  assert.equal(instant({ entries: [], empty: true, loaded: true }, 200), true);
  assert.equal(createAvitoCardsReadiness(true)({ blocked: true, entries: [], empty: false, loaded: false }, 200), true);
});

test("buildZenUserJs disables auto-updates without disabling images", () => {
  const userJs = buildZenUserJs("http://127.0.0.1:8888");
  assert.match(userJs, /user_pref\("app\.update\.enabled",\s*false\)/);
  assert.match(userJs, /user_pref\("app\.update\.auto",\s*false\)/);
  assert.match(userJs, /user_pref\("app\.update\.background\.enabled",\s*false\)/);
  assert.doesNotMatch(userJs, /permissions\.default\.image/);
});

test("WarmZenPool.runPrioritized preempts queued low-priority tasks with high-priority work", async () => {
  const pool = new WarmZenPool();
  const executionOrder: string[] = [];
  let releaseBlocker!: () => void;
  const blockerGate = new Promise<void>((resolve) => {
    releaseBlocker = resolve;
  });

  const pBlocker = pool.runPrioritized("lane-1", "low", 0, async () => {
    executionOrder.push("blocker:start");
    await blockerGate;
    executionOrder.push("blocker:end");
  });

  await new Promise((r) => setTimeout(r, 15));

  const pLow = pool.runPrioritized("lane-1", "low", 0, async () => {
    executionOrder.push("low");
  });
  const pHigh = pool.runPrioritized("lane-1", "high", 0, async () => {
    executionOrder.push("high");
  });

  releaseBlocker();
  await Promise.all([pBlocker, pLow, pHigh]);
  assert.deepEqual(executionOrder, ["blocker:start", "blocker:end", "high", "low"]);
});

test("createAvitoCardsReadiness(false) returns immediately for >= 40 cards and stabilizes smaller counts in 2 ticks", () => {
  const mkEntries = (n: number) => Array.from({ length: n }, (_, i) => ({ id: String(i), title: "", price: "", url: "" }));

  const fast = createAvitoCardsReadiness(false);
  assert.equal(fast({ entries: mkEntries(40), empty: false, loaded: false }, 200), true);

  const mid = createAvitoCardsReadiness(false);
  assert.equal(mid({ entries: mkEntries(15), empty: false, loaded: true }, 200), false);
  assert.equal(mid({ entries: mkEntries(15), empty: false, loaded: true }, 200), true);

  const small = createAvitoCardsReadiness(false);
  assert.equal(small({ entries: mkEntries(5), empty: false, loaded: false }, 200), false);
  assert.equal(small({ entries: mkEntries(8), empty: false, loaded: false }, 200), false);
  assert.equal(small({ entries: mkEntries(8), empty: false, loaded: false }, 200), true);

  const zeroLoaded = createAvitoCardsReadiness(false);
  assert.equal(zeroLoaded({ entries: [], empty: true, loaded: true }, 200), true);
});
