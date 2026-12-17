import assert from "node:assert/strict";
import http from "node:http";
import net, { type AddressInfo } from "node:net";
import test from "node:test";

import {
  closeTelegramProxyAgents,
  getTelegramTransportMode,
  proxiedFetch,
  resolveTelegramProxyUrls,
  resolveTelegramRouteConfig,
  setTelegramProxyUrls,
  setTelegramTransportConfig,
  telegramFetchWithRetry,
} from "../src/bot/telegram-fetch.js";
import { redactSensitiveText } from "../src/core/logger.js";
import { LocalProxyBridge, openProxyTunnel, parseProxySpec } from "../src/transport/proxy-bridge.js";
import { buildZenUserJs } from "../src/transport/zen-bidi.js";

test("parseProxySpec parses URL, ip:port@login:pass, and ip:port:login:pass formats", () => {
  const atForm = parseProxySpec("198.51.100.10:10000@3INPLogin:tPass123");
  assert.equal(atForm.protocol, "socks5");
  assert.equal(atForm.host, "198.51.100.10");
  assert.equal(atForm.port, 10000);
  assert.equal(atForm.username, "3INPLogin");
  assert.equal(atForm.password, "tPass123");

  const colonForm = parseProxySpec("198.51.100.10:10000:userOne:pass:withColon");
  assert.equal(colonForm.protocol, "socks5");
  assert.equal(colonForm.host, "198.51.100.10");
  assert.equal(colonForm.port, 10000);
  assert.equal(colonForm.username, "userOne");
  assert.equal(colonForm.password, "pass:withColon");

  const urlForm = parseProxySpec("socks5://alice:s%40cret@1.2.3.4:1080");
  assert.equal(urlForm.protocol, "socks5");
  assert.equal(urlForm.username, "alice");
  assert.equal(urlForm.password, "s@cret");

  const rawJs = buildZenUserJs("198.51.100.10:10000@u:p");
  assert.match(rawJs, /network\.proxy\.socks",\s*"198\.51\.100\.10"/);
  assert.match(rawJs, /network\.proxy\.socks_port",\s*10000/);
});

test("LocalProxyBridge authenticates RFC 1929 SOCKS5 upstream and tunnels traffic", async () => {
  // 1. Echo target server
  const echoServer = net.createServer((sock) => {
    sock.on("data", (chunk) => sock.write(Buffer.from(`ECHO:${chunk.toString("utf8")}`)));
  });
  await new Promise<void>((r) => echoServer.listen(0, "127.0.0.1", r));
  const echoPort = (echoServer.address() as AddressInfo).port;

  // 2. Fake upstream SOCKS5 server requiring RFC 1929 username/password
  const seenAuths: Array<{ user: string; pass: string }> = [];
  const fakeUpstream = net.createServer((client) => {
    let stage = 0;
    let buf: Buffer = Buffer.alloc(0);
    let peer: net.Socket | null = null;

    client.on("data", (chunk) => {
      if (stage === 3 && peer) {
        peer.write(chunk);
        return;
      }
      buf = Buffer.concat([buf, chunk]);
      if (stage === 0 && buf.length >= 2) {
        const n = buf[1]!;
        if (buf.length < 2 + n) return;
        const methods = [...buf.subarray(2, 2 + n)];
        assert.ok(methods.includes(0x02));
        buf = buf.subarray(2 + n);
        client.write(Buffer.from([0x05, 0x02]));
        stage = 1;
      }
      if (stage === 1 && buf.length >= 2) {
        const uLen = buf[1]!;
        if (buf.length < 3 + uLen) return;
        const pLen = buf[2 + uLen]!;
        if (buf.length < 3 + uLen + pLen) return;
        const user = buf.subarray(2, 2 + uLen).toString("utf8");
        const pass = buf.subarray(3 + uLen, 3 + uLen + pLen).toString("utf8");
        seenAuths.push({ user, pass });
        buf = buf.subarray(3 + uLen + pLen);
        if (user === "u_test" && pass === "p_test") {
          client.write(Buffer.from([0x01, 0x00]));
          stage = 2;
        } else {
          client.write(Buffer.from([0x01, 0x01]));
          client.destroy();
          return;
        }
      }
      if (stage === 2 && buf.length >= 10) {
        const atyp = buf[3]!;
        let port = 0;
        if (atyp === 0x01) {
          port = buf.readUInt16BE(8);
        }
        peer = net.createConnection({ host: "127.0.0.1", port }, () => {
          client.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 0]));
          stage = 3;
        });
        peer.on("data", (d) => client.write(d));
        peer.on("close", () => client.destroy());
      }
    });
    client.on("close", () => peer?.destroy());
  });
  await new Promise<void>((r) => fakeUpstream.listen(0, "127.0.0.1", r));
  const upstreamPort = (fakeUpstream.address() as AddressInfo).port;

  const bridge = new LocalProxyBridge(parseProxySpec(`127.0.0.1:${upstreamPort}@u_test:p_test`));
  await bridge.start();

  // 3. Connect as Firefox/Zen would (unauthenticated local SOCKS5)
  const localConn = net.createConnection({ host: "127.0.0.1", port: bridge.localPort });
  const response = await new Promise<string>((resolve, reject) => {
    let phase = 0;
    let buf: Buffer = Buffer.alloc(0);
    localConn.on("error", reject);
    localConn.once("connect", () => {
      localConn.write(Buffer.from([0x05, 0x01, 0x00]));
    });
    localConn.on("data", (d) => {
      buf = Buffer.concat([buf, d]);
      if (phase === 0 && buf.length >= 2) {
        assert.deepEqual([...buf.subarray(0, 2)], [0x05, 0x00]);
        buf = buf.subarray(2);
        phase = 1;
        const portBytes = Buffer.alloc(2);
        portBytes.writeUInt16BE(echoPort, 0);
        localConn.write(Buffer.concat([Buffer.from([0x05, 0x01, 0x00, 0x01, 127, 0, 0, 1]), portBytes]));
      } else if (phase === 1 && buf.length >= 10) {
        assert.equal(buf[1], 0x00);
        phase = 2;
        localConn.write(Buffer.from("hello-avito"));
      } else if (phase === 2 && d.toString("utf8").includes("ECHO:")) {
        resolve(d.toString("utf8"));
      }
    });
  });

  assert.deepEqual(seenAuths, [{ user: "u_test", pass: "p_test" }]);
  assert.equal(response, "ECHO:hello-avito");

  localConn.destroy();
  await bridge.close();
  await new Promise<void>((r) => fakeUpstream.close(() => r()));
  await new Promise<void>((r) => echoServer.close(() => r()));
});

test("resolveTelegramProxyUrls supports explicit proxies, direct override, and fallback to PROXY_URLS", () => {
  const pool = ["socks5://1.1.1.1:1080", "socks5://2.2.2.2:1080"];
  assert.deepEqual(resolveTelegramProxyUrls(undefined, pool), pool);
  assert.deepEqual(resolveTelegramProxyUrls("", pool), pool);
  assert.deepEqual(resolveTelegramProxyUrls("direct", pool), []);
  assert.deepEqual(resolveTelegramProxyUrls("NONE", pool), []);
  assert.deepEqual(resolveTelegramProxyUrls("http://3.3.3.3:8080, socks5://4.4.4.4:1080", pool), [
    "http://3.3.3.3:8080",
    "socks5://4.4.4.4:1080",
  ]);
  assert.deepEqual(resolveTelegramProxyUrls(undefined, []), []);
});

test("telegramFetchWithRetry sends JSON and multipart FormData through RFC 1929 SOCKS5 proxy via openProxyTunnel", async () => {
  const received: Array<{ path: string; contentType: string; body: string }> = [];
  const targetServer = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      received.push({
        path: req.url ?? "",
        contentType: String(req.headers["content-type"] ?? ""),
        body: Buffer.concat(chunks).toString("utf8"),
      });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, result: { message_id: received.length } }));
    });
  });
  await new Promise<void>((r) => targetServer.listen(0, "127.0.0.1", r));
  const targetPort = (targetServer.address() as AddressInfo).port;

  const seenAuths: Array<{ user: string; pass: string }> = [];
  const socksSockets = new Set<net.Socket>();
  const fakeSocks = net.createServer((client) => {
    socksSockets.add(client);
    client.once("close", () => socksSockets.delete(client));
    let stage = 0;
    let buf: Buffer = Buffer.alloc(0);
    let peer: net.Socket | null = null;

    client.on("data", (chunk) => {
      if (stage === 3 && peer) {
        peer.write(chunk);
        return;
      }
      buf = Buffer.concat([buf, chunk]);
      if (stage === 0 && buf.length >= 2) {
        const n = buf[1]!;
        if (buf.length < 2 + n) return;
        buf = buf.subarray(2 + n);
        client.write(Buffer.from([0x05, 0x02]));
        stage = 1;
      }
      if (stage === 1 && buf.length >= 2) {
        const uLen = buf[1]!;
        if (buf.length < 3 + uLen) return;
        const pLen = buf[2 + uLen]!;
        if (buf.length < 3 + uLen + pLen) return;
        const user = buf.subarray(2, 2 + uLen).toString("utf8");
        const pass = buf.subarray(3 + uLen, 3 + uLen + pLen).toString("utf8");
        seenAuths.push({ user, pass });
        buf = buf.subarray(3 + uLen + pLen);
        if (user === "u_tg" && pass === "p_tg") {
          client.write(Buffer.from([0x01, 0x00]));
          stage = 2;
        } else {
          client.write(Buffer.from([0x01, 0x01]));
          client.destroy();
          return;
        }
      }
      if (stage === 2 && buf.length >= 5) {
        const atyp = buf[3]!;
        let host = "";
        let headerLen = 0;
        if (atyp === 0x01 && buf.length >= 10) {
          host = `${buf[4]}.${buf[5]}.${buf[6]}.${buf[7]}`;
          headerLen = 10;
        } else if (atyp === 0x03) {
          const domLen = buf[4]!;
          if (buf.length < 7 + domLen) return;
          host = buf.subarray(5, 5 + domLen).toString("utf8");
          headerLen = 7 + domLen;
        } else {
          return;
        }
        const port = buf.readUInt16BE(headerLen - 2);
        const leftover = buf.subarray(headerLen);
        buf = Buffer.alloc(0);
        peer = net.createConnection({ host: host === "localhost" ? "127.0.0.1" : host, port }, () => {
          client.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 0]));
          stage = 3;
          if (leftover.length > 0) peer!.write(leftover);
        });
        socksSockets.add(peer);
        peer.once("close", () => socksSockets.delete(peer!));
        peer.on("data", (d) => client.write(d));
        peer.on("close", () => client.destroy());
        peer.on("error", () => client.destroy());
      }
    });
    client.on("close", () => peer?.destroy());
  });
  await new Promise<void>((r) => fakeSocks.listen(0, "127.0.0.1", r));
  const socksPort = (fakeSocks.address() as AddressInfo).port;
  const proxyUrl = `socks5://u_tg:p_tg@127.0.0.1:${socksPort}`;

  try {
    const resJson = await telegramFetchWithRetry(
      `http://localhost:${targetPort}/sendMessage`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ chat_id: 101, text: "hello" }),
      },
      { proxyUrl, maxAttempts: 1, timeoutMs: 5_000 },
    );
    assert.equal(resJson.status, 200);
    const jsonBody = (await resJson.json()) as { ok: boolean; result: { message_id: number } };
    assert.equal(jsonBody.ok, true);
    assert.equal(jsonBody.result.message_id, 1);

    const form = new FormData();
    form.append("chat_id", "101");
    form.append("photo", new Blob([Buffer.from("jpeg-bytes")], { type: "image/jpeg" }), "listing.jpg");
    const resForm = await telegramFetchWithRetry(
      `http://localhost:${targetPort}/sendPhoto`,
      { method: "POST", body: form },
      { proxyUrl, maxAttempts: 1, timeoutMs: 5_000 },
    );
    assert.equal(resForm.status, 200);
    const formJson = (await resForm.json()) as { ok: boolean; result: { message_id: number } };
    assert.equal(formJson.ok, true);
    assert.equal(formJson.result.message_id, 2);

    assert.equal(seenAuths.length, 1);
    assert.equal(received.length, 2);
    assert.equal(received[0]!.path, "/sendMessage");
    assert.match(received[0]!.contentType, /application\/json/);
    assert.match(received[0]!.body, /"text":"hello"/);
    assert.equal(received[1]!.path, "/sendPhoto");
    assert.match(received[1]!.contentType, /multipart\/form-data/);
    assert.match(received[1]!.body, /jpeg-bytes/);
  } finally {
    closeTelegramProxyAgents();
    for (const s of socksSockets) s.destroy();
    await new Promise<void>((r) => fakeSocks.close(() => r()));
    await new Promise<void>((r) => targetServer.close(() => r()));
  }
});

test("telegramFetchWithRetry skips SOCKS5 code 2 rejected proxy and succeeds on next healthy proxy", async () => {
  let rejectedHits = 0;
  let healthyHits = 0;
  let targetHits = 0;

  const targetServer = http.createServer((_req, res) => {
    targetHits += 1;
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true, result: [] }));
  });
  await new Promise<void>((r) => targetServer.listen(0, "127.0.0.1", r));
  const targetPort = (targetServer.address() as AddressInfo).port;

  const socketsToDestroy = new Set<net.Socket>();
  const rejectingSocks = net.createServer((client) => {
    socketsToDestroy.add(client);
    client.once("close", () => socketsToDestroy.delete(client));
    let stage = 0;
    let buf: Buffer = Buffer.alloc(0);
    client.on("data", (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      if (stage === 0 && buf.length >= 2) {
        const n = buf[1]!;
        if (buf.length < 2 + n) return;
        buf = buf.subarray(2 + n);
        client.write(Buffer.from([0x05, 0x00]));
        stage = 1;
      }
      if (stage === 1 && buf.length >= 5) {
        rejectedHits += 1;
        // Reply with SOCKS5 status 0x02 (connection not allowed by ruleset).
        client.write(Buffer.from([0x05, 0x02, 0x00, 0x01, 0, 0, 0, 0, 0, 0]));
        client.destroy();
      }
    });
  });
  await new Promise<void>((r) => rejectingSocks.listen(0, "127.0.0.1", r));
  const rejectPort = (rejectingSocks.address() as AddressInfo).port;

  const healthySocks = net.createServer((client) => {
    socketsToDestroy.add(client);
    client.once("close", () => socketsToDestroy.delete(client));
    let stage = 0;
    let buf: Buffer = Buffer.alloc(0);
    let peer: net.Socket | null = null;
    client.on("data", (chunk) => {
      if (stage === 2 && peer) {
        peer.write(chunk);
        return;
      }
      buf = Buffer.concat([buf, chunk]);
      if (stage === 0 && buf.length >= 2) {
        const n = buf[1]!;
        if (buf.length < 2 + n) return;
        buf = buf.subarray(2 + n);
        client.write(Buffer.from([0x05, 0x00]));
        stage = 1;
      }
      if (stage === 1 && buf.length >= 5) {
        const atyp = buf[3]!;
        let host = "";
        let headerLen = 0;
        if (atyp === 0x03) {
          const domLen = buf[4]!;
          if (buf.length < 7 + domLen) return;
          host = buf.subarray(5, 5 + domLen).toString("utf8");
          headerLen = 7 + domLen;
        } else {
          return;
        }
        const port = buf.readUInt16BE(headerLen - 2);
        const leftover = buf.subarray(headerLen);
        buf = Buffer.alloc(0);
        healthyHits += 1;
        peer = net.createConnection({ host: host === "localhost" ? "127.0.0.1" : host, port }, () => {
          client.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 0]));
          stage = 2;
          if (leftover.length > 0) peer!.write(leftover);
        });
        socketsToDestroy.add(peer);
        peer.once("close", () => socketsToDestroy.delete(peer!));
        peer.on("data", (d) => client.write(d));
        peer.on("close", () => client.destroy());
        peer.on("error", () => client.destroy());
      }
    });
    client.on("close", () => peer?.destroy());
  });
  await new Promise<void>((r) => healthySocks.listen(0, "127.0.0.1", r));
  const healthyPort = (healthySocks.address() as AddressInfo).port;

  setTelegramProxyUrls([`socks5://127.0.0.1:${rejectPort}`, `socks5://127.0.0.1:${healthyPort}`]);
  try {
    // First call hits rejecting proxy (code 2), bans it, and retries immediately on healthy proxy.
    const r1 = await telegramFetchWithRetry(
      `http://localhost:${targetPort}/getUpdates`,
      { method: "POST", body: "{}" },
      { maxAttempts: 2, retryDelayMs: 1, timeoutMs: 5_000 },
    );
    assert.equal(r1.status, 200);
    assert.equal(rejectedHits, 1);
    assert.equal(healthyHits, 1);

    // Second call skips the banned proxy completely and reuses the healthy proxy keep-alive tunnel.
    const r2 = await telegramFetchWithRetry(
      `http://localhost:${targetPort}/getUpdates`,
      { method: "POST", body: "{}" },
      { maxAttempts: 1, retryDelayMs: 1, timeoutMs: 5_000 },
    );
    assert.equal(r2.status, 200);
    assert.equal(rejectedHits, 1);
    assert.equal(healthyHits, 1);
    assert.equal(targetHits, 2);
  } finally {
    setTelegramProxyUrls([]);
    closeTelegramProxyAgents();
    for (const s of socketsToDestroy) s.destroy();
    await new Promise<void>((r) => rejectingSocks.close(() => r()));
    await new Promise<void>((r) => healthySocks.close(() => r()));
    await new Promise<void>((r) => targetServer.close(() => r()));
  }
});

test("openProxyTunnel aborts and times out without emitting unhandled socket errors", async () => {
  const uncaughtErrors: unknown[] = [];
  const onUncaught = (err: unknown) => {
    uncaughtErrors.push(err);
  };
  process.on("uncaughtException", onUncaught);

  const silentSockets = new Set<net.Socket>();
  const silentServer = net.createServer((socket) => {
    silentSockets.add(socket);
    socket.once("close", () => silentSockets.delete(socket));
  });
  await new Promise<void>((r) => silentServer.listen(0, "127.0.0.1", r));
  const silentPort = (silentServer.address() as AddressInfo).port;

  try {
    // 1. Pre-connect AbortSignal cancellation must not trigger unhandled async 'error' events.
    const immediateAc = new AbortController();
    const pendingConnect = openProxyTunnel(
      parseProxySpec(`socks5://127.0.0.1:${silentPort}`),
      "example.com",
      443,
      500,
      immediateAc.signal,
    );
    immediateAc.abort(new Error("abort-during-connect"));
    await assert.rejects(pendingConnect, /abort-during-connect/i);

    // 2. Post-connect handshake abort via AbortSignal settles cleanly.
    const handshakeAc = new AbortController();
    setTimeout(() => handshakeAc.abort(new Error("abort-during-handshake")), 20);
    await assert.rejects(
      openProxyTunnel(
        parseProxySpec(`socks5://127.0.0.1:${silentPort}`),
        "example.com",
        443,
        500,
        handshakeAc.signal,
      ),
      /abort-during-handshake|aborted|closed/i,
    );

    // 3. Connect timeout teardown (TEST-NET-1 non-routable IP) settles without uncaughtException.
    await assert.rejects(
      openProxyTunnel(parseProxySpec("socks5://192.0.2.1:1080"), "example.com", 443, 35),
      (err: unknown) => err instanceof Error,
    );

    // Allow nextTick emitErrorNT callbacks to flush.
    await new Promise((r) => setTimeout(r, 25));
    assert.deepEqual(uncaughtErrors, []);
  } finally {
    process.off("uncaughtException", onUncaught);
    for (const s of silentSockets) s.destroy();
    await new Promise<void>((r) => silentServer.close(() => r()));
  }
});

test("parseProxySpec errors and redactSensitiveText do not expose proxy credentials", () => {
  assert.throws(
    () => parseProxySpec("socks5://uSecret:pSecret@:notaport"),
    (err: unknown) =>
      err instanceof Error && !err.message.includes("uSecret") && !err.message.includes("pSecret"),
  );
  assert.throws(
    () => parseProxySpec("badformat-with-uSecret:pSecret"),
    (err: unknown) => err instanceof Error && !err.message.includes("pSecret"),
  );
  assert.equal(
    redactSensitiveText("proxy=198.51.100.10:10000:userOne:passSecret123 ok"),
    "proxy=198.51.100.10:10000:*** ok",
  );
});

test("LocalProxyBridge detaches handshake readers and forwards large multi-chunk streams intact", async () => {
  const socksSockets = new Set<net.Socket>();
  const echoServer = net.createServer((sock) => {
    socksSockets.add(sock);
    sock.once("close", () => socksSockets.delete(sock));
    sock.on("error", () => undefined);
    sock.pipe(sock);
  });
  await new Promise<void>((r) => echoServer.listen(0, "127.0.0.1", r));
  const echoPort = (echoServer.address() as AddressInfo).port;

  const upstreamSocks = net.createServer((client) => {
    socksSockets.add(client);
    client.once("close", () => socksSockets.delete(client));
    let stage = 0;
    let buf: Buffer = Buffer.alloc(0);
    let peer: net.Socket | null = null;
    client.on("data", (chunk) => {
      if (stage === 2 && peer) {
        peer.write(chunk);
        return;
      }
      buf = Buffer.concat([buf, chunk]);
      if (stage === 0 && buf.length >= 2) {
        const n = buf[1]!;
        if (buf.length < 2 + n) return;
        buf = buf.subarray(2 + n);
        client.write(Buffer.from([0x05, 0x00]));
        stage = 1;
      }
      if (stage === 1 && buf.length >= 5) {
        const atyp = buf[3]!;
        const headerLen = atyp === 0x03 ? 7 + buf[4]! : 10;
        if (buf.length < headerLen) return;
        const port = buf.readUInt16BE(headerLen - 2);
        const leftover = buf.subarray(headerLen);
        buf = Buffer.alloc(0);
        peer = net.createConnection({ host: "127.0.0.1", port }, () => {
          client.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 0]));
          stage = 2;
          if (leftover.length > 0) peer!.write(leftover);
        });
        socksSockets.add(peer);
        peer.once("close", () => socksSockets.delete(peer!));
        peer.on("data", (d) => client.write(d));
        peer.on("close", () => client.destroy());
        peer.on("error", () => client.destroy());
      }
    });
    client.on("close", () => peer?.destroy());
  });
  await new Promise<void>((r) => upstreamSocks.listen(0, "127.0.0.1", r));
  const upstreamPort = (upstreamSocks.address() as AddressInfo).port;

  const bridge = new LocalProxyBridge(parseProxySpec(`socks5://127.0.0.1:${upstreamPort}`));
  await bridge.start();
  const parsedLocal = parseProxySpec(bridge.localProxyUrl);

  try {
    const tunnel = await openProxyTunnel(parsedLocal, "127.0.0.1", echoPort, 5_000);
    const payload = Buffer.alloc(128 * 1024, 0x42);
    const received = await new Promise<Buffer>((resolve, reject) => {
      const chunks: Buffer[] = [];
      let total = 0;
      tunnel.on("data", (chunk: Buffer) => {
        chunks.push(chunk);
        total += chunk.length;
        if (total >= payload.length) {
          tunnel.destroy();
          resolve(Buffer.concat(chunks));
        }
      });
      tunnel.resume();
      tunnel.once("error", reject);
      tunnel.write(payload);
    });
    assert.equal(received.length, payload.length);
    assert.equal(received.equals(payload), true);
  } finally {
    await bridge.close();
    for (const s of socksSockets) s.destroy();
    await new Promise<void>((r) => upstreamSocks.close(() => r()));
    await new Promise<void>((r) => echoServer.close(() => r()));
  }
});

test("resolveTelegramRouteConfig supports auto (direct-first with proxy fallback), direct, and explicit proxy modes", () => {
  const pool = ["socks5://1.1.1.1:1080", "socks5://2.2.2.2:1080"];
  assert.deepEqual(resolveTelegramRouteConfig(undefined, pool), { mode: "auto", proxies: pool });
  assert.deepEqual(resolveTelegramRouteConfig("", pool), { mode: "auto", proxies: pool });
  assert.deepEqual(resolveTelegramRouteConfig("auto", pool), { mode: "auto", proxies: pool });
  assert.deepEqual(resolveTelegramRouteConfig(undefined, []), { mode: "direct", proxies: [] });
  assert.deepEqual(resolveTelegramRouteConfig("direct", pool), { mode: "direct", proxies: [] });
  assert.deepEqual(resolveTelegramRouteConfig("NONE", pool), { mode: "direct", proxies: [] });
  assert.deepEqual(resolveTelegramRouteConfig("http://3.3.3.3:8080, socks5://4.4.4.4:1080", pool), {
    mode: "proxy",
    proxies: ["http://3.3.3.3:8080", "socks5://4.4.4.4:1080"],
  });
});

test("telegramFetchWithRetry auto mode tries direct first and falls back to proxy with cooldown on direct failure", async () => {
  let proxyTunnels = 0;
  let targetHits = 0;
  const sockets = new Set<net.Socket>();

  const targetServer = http.createServer((_req, res) => {
    targetHits += 1;
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true, result: targetHits }));
  });
  await new Promise<void>((r) => targetServer.listen(0, "127.0.0.1", r));
  const targetPort = (targetServer.address() as AddressInfo).port;

  const socksServer = net.createServer((client) => {
    sockets.add(client);
    client.once("close", () => sockets.delete(client));
    let stage = 0;
    let buf: Buffer = Buffer.alloc(0);
    let peer: net.Socket | null = null;
    client.on("data", (chunk) => {
      if (stage === 2 && peer) {
        peer.write(chunk);
        return;
      }
      buf = Buffer.concat([buf, chunk]);
      if (stage === 0 && buf.length >= 2) {
        const n = buf[1]!;
        if (buf.length < 2 + n) return;
        buf = buf.subarray(2 + n);
        client.write(Buffer.from([0x05, 0x00]));
        stage = 1;
      }
      if (stage === 1 && buf.length >= 5) {
        const atyp = buf[3]!;
        let host = "";
        let headerLen = 0;
        if (atyp === 0x03) {
          const domLen = buf[4]!;
          if (buf.length < 7 + domLen) return;
          host = buf.subarray(5, 5 + domLen).toString("utf8");
          headerLen = 7 + domLen;
        } else {
          return;
        }
        const port = buf.readUInt16BE(headerLen - 2);
        const leftover = buf.subarray(headerLen);
        buf = Buffer.alloc(0);
        proxyTunnels += 1;
        peer = net.createConnection({ host: host === "localhost" ? "127.0.0.1" : host, port }, () => {
          client.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 0]));
          stage = 2;
          if (leftover.length > 0) peer!.write(leftover);
        });
        sockets.add(peer);
        peer.once("close", () => sockets.delete(peer!));
        peer.on("data", (d) => client.write(d));
        peer.on("close", () => client.destroy());
        peer.on("error", () => client.destroy());
      }
    });
    client.on("close", () => peer?.destroy());
  });
  await new Promise<void>((r) => socksServer.listen(0, "127.0.0.1", r));
  const socksPort = (socksServer.address() as AddressInfo).port;

  const realFetch = globalThis.fetch;
  let directAttempts = 0;
  let directShouldFail = false;
  globalThis.fetch = (async () => {
    directAttempts += 1;
    if (directShouldFail) {
      throw new TypeError("fetch failed", { cause: Object.assign(new Error("connect timeout"), { code: "UND_ERR_CONNECT_TIMEOUT" }) });
    }
    return new Response(JSON.stringify({ ok: true, result: "direct" }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;

  setTelegramTransportConfig({ mode: "auto", proxies: [`socks5://127.0.0.1:${socksPort}`] });
  try {
    assert.equal(getTelegramTransportMode(), "auto");

    // 1. Direct healthy -> goes direct without touching proxy.
    const r1 = await telegramFetchWithRetry(`http://localhost:${targetPort}/getMe`, { method: "GET" }, { maxAttempts: 2 });
    assert.equal(r1.status, 200);
    assert.equal(directAttempts, 1);
    assert.equal(proxyTunnels, 0);

    // 2. Direct fails -> immediately falls back to proxy within the same call.
    directShouldFail = true;
    const r2 = await telegramFetchWithRetry(`http://localhost:${targetPort}/getMe`, { method: "GET" }, { maxAttempts: 2, retryDelayMs: 1 });
    assert.equal(r2.status, 200);
    assert.equal(directAttempts, 2);
    assert.equal(proxyTunnels, 1);
    assert.equal(targetHits, 1);

    // 3. Direct is now in cooldown -> skips direct and reuses pooled proxy tunnel.
    const r3 = await telegramFetchWithRetry(`http://localhost:${targetPort}/getMe`, { method: "GET" }, { maxAttempts: 2, retryDelayMs: 1 });
    assert.equal(r3.status, 200);
    assert.equal(directAttempts, 2);
    assert.equal(proxyTunnels, 1);
    assert.equal(targetHits, 2);
  } finally {
    globalThis.fetch = realFetch;
    setTelegramTransportConfig({ mode: "direct", proxies: [] });
    for (const s of sockets) s.destroy();
    await new Promise<void>((r) => socksServer.close(() => r()));
    await new Promise<void>((r) => targetServer.close(() => r()));
  }
});

test("proxiedFetch transparently retries once when a reused keep-alive tunnel closes mid-idle", async () => {
  let targetHits = 0;
  let proxyTunnels = 0;
  const sockets = new Set<net.Socket>();
  const targetSockets = new Set<net.Socket>();

  const targetServer = http.createServer((_req, res) => {
    targetHits += 1;
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true, hit: targetHits }));
  });
  targetServer.on("connection", (sock) => {
    targetSockets.add(sock);
    sock.once("close", () => targetSockets.delete(sock));
  });
  await new Promise<void>((r) => targetServer.listen(0, "127.0.0.1", r));
  const targetPort = (targetServer.address() as AddressInfo).port;

  const socksServer = net.createServer((client) => {
    sockets.add(client);
    client.once("close", () => sockets.delete(client));
    let stage = 0;
    let buf: Buffer = Buffer.alloc(0);
    let peer: net.Socket | null = null;
    client.on("data", (chunk) => {
      if (stage === 2 && peer) {
        peer.write(chunk);
        return;
      }
      buf = Buffer.concat([buf, chunk]);
      if (stage === 0 && buf.length >= 2) {
        const n = buf[1]!;
        if (buf.length < 2 + n) return;
        buf = buf.subarray(2 + n);
        client.write(Buffer.from([0x05, 0x00]));
        stage = 1;
      }
      if (stage === 1 && buf.length >= 5) {
        const atyp = buf[3]!;
        const headerLen = atyp === 0x03 ? 7 + buf[4]! : 10;
        if (buf.length < headerLen) return;
        const port = buf.readUInt16BE(headerLen - 2);
        const leftover = buf.subarray(headerLen);
        buf = Buffer.alloc(0);
        proxyTunnels += 1;
        peer = net.createConnection({ host: "127.0.0.1", port }, () => {
          client.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 0]));
          stage = 2;
          if (leftover.length > 0) peer!.write(leftover);
        });
        sockets.add(peer);
        peer.once("close", () => sockets.delete(peer!));
        peer.on("data", (d) => client.write(d));
        peer.on("close", () => client.destroy());
        peer.on("error", () => client.destroy());
      }
    });
    client.on("close", () => peer?.destroy());
  });
  await new Promise<void>((r) => socksServer.listen(0, "127.0.0.1", r));
  const socksPort = (socksServer.address() as AddressInfo).port;
  const proxyUrl = `socks5://127.0.0.1:${socksPort}`;

  try {
    const r1 = await proxiedFetch(
      `http://localhost:${targetPort}/getMe`,
      { method: "GET" },
      proxyUrl,
      AbortSignal.timeout(5_000),
      5_000,
    );
    assert.equal(r1.status, 200);
    assert.equal(proxyTunnels, 1);

    // Abruptly reset the idle tunnel from the proxy/server side so the pooled socket goes stale.
    for (const s of sockets) s.resetAndDestroy();
    sockets.clear();
    await new Promise((r) => setTimeout(r, 20));

    const r2 = await proxiedFetch(
      `http://localhost:${targetPort}/getMe`,
      { method: "GET" },
      proxyUrl,
      AbortSignal.timeout(5_000),
      5_000,
    );
    assert.equal(r2.status, 200);
    assert.equal(targetHits, 2);
    assert.equal(proxyTunnels, 2);
  } finally {
    closeTelegramProxyAgents();
    for (const s of sockets) s.destroy();
    for (const s of targetSockets) s.destroy();
    await new Promise<void>((r) => socksServer.close(() => r()));
    await new Promise<void>((r) => targetServer.close(() => r()));
  }
});

test("telegramFetchWithRetry auto mode resets direct cooldown after SOCKS5 code 2 ruleset rejection", async () => {
  const socksSockets = new Set<net.Socket>();
  let socksConnections = 0;

  const socksRejectServer = net.createServer((client) => {
    socksSockets.add(client);
    socksConnections += 1;
    client.once("close", () => socksSockets.delete(client));
    let stage = 0;
    let buf: Buffer = Buffer.alloc(0);
    client.on("data", (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      if (stage === 0 && buf.length >= 2) {
        const n = buf[1]!;
        if (buf.length < 2 + n) return;
        buf = buf.subarray(2 + n);
        client.write(Buffer.from([0x05, 0x00]));
        stage = 1;
      }
      if (stage === 1 && buf.length >= 4) {
        // Reply REP=0x02 (connection not allowed by ruleset)
        client.write(Buffer.from([0x05, 0x02, 0x00, 0x01, 0, 0, 0, 0, 0, 0]));
        client.end();
      }
    });
  });
  await new Promise<void>((r) => socksRejectServer.listen(0, "127.0.0.1", r));
  const socksPort = (socksRejectServer.address() as AddressInfo).port;

  const realFetch = globalThis.fetch;
  let directCalls = 0;
  globalThis.fetch = (async () => {
    directCalls += 1;
    if (directCalls === 1) {
      throw new TypeError("fetch failed", {
        cause: Object.assign(new Error("connect timeout"), { code: "UND_ERR_CONNECT_TIMEOUT" }),
      });
    }
    return new Response(JSON.stringify({ ok: true, result: "direct-recovered" }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;

  setTelegramTransportConfig({ mode: "auto", proxies: [`socks5://127.0.0.1:${socksPort}`] });
  try {
    const res = await telegramFetchWithRetry(
      "https://api.telegram.org/botTEST/getUpdates",
      { method: "GET" },
      { maxAttempts: 3, retryDelayMs: 1, timeoutMs: 2_000 },
    );
    const body = (await res.json()) as { ok: boolean; result: string };
    assert.equal(body.ok, true);
    assert.equal(body.result, "direct-recovered");
    assert.equal(socksConnections, 1);
    assert.equal(directCalls, 2);
  } finally {
    globalThis.fetch = realFetch;
    setTelegramTransportConfig({ mode: "direct", proxies: [] });
    closeTelegramProxyAgents();
    for (const s of socksSockets) s.destroy();
    await new Promise<void>((r) => socksRejectServer.close(() => r()));
  }
});
