import net, { type AddressInfo, type Server, type Socket } from "node:net";

import { maskProxyForLog } from "../core/logger.js";

export interface ParsedProxy {
  raw: string;
  protocol: "socks5" | "http" | "https";
  host: string;
  port: number;
  username?: string | undefined;
  password?: string | undefined;
}

/**
 * Parses proxy strings in standard URL form (`socks5://user:pass@ip:port`, `http://...`)
 * as well as raw credentials formats commonly issued by proxy providers:
 * - `ip:port@login:pass`
 * - `ip:port:login:pass`
 * - `ip:port`
 * Bare specs without an explicit scheme default to `socks5`.
 */
export function parseProxySpec(rawInput: string): ParsedProxy {
  const raw = rawInput.trim();
  if (!raw) {
    throw new Error("Empty proxy string.");
  }

  if (/^[a-z0-9+.-]+:\/\//i.test(raw)) {
    let u: URL;
    try {
      u = new URL(raw);
    } catch {
      throw new Error(`Invalid proxy URL: ${maskProxyForLog(raw)}`);
    }
    const protoLower = u.protocol.replace(/:$/, "").toLowerCase();
    const protocol: ParsedProxy["protocol"] =
      protoLower === "socks5" || protoLower === "socks"
        ? "socks5"
        : protoLower === "https"
          ? "https"
          : "http";
    const defaultPort = protocol === "socks5" ? 1080 : protocol === "https" ? 443 : 80;
    const port = Number(u.port || defaultPort);
    if (!u.hostname || !Number.isInteger(port) || port <= 0 || port > 65535) {
      throw new Error(`Invalid proxy URL: ${maskProxyForLog(raw)}`);
    }
    const username = u.username ? decodeURIComponent(u.username) : undefined;
    const password = u.password ? decodeURIComponent(u.password) : undefined;
    return { raw, protocol, host: u.hostname, port, username, password };
  }

  // Format: `ip:port@login:pass`
  const atIndex = raw.indexOf("@");
  if (atIndex > 0) {
    const left = raw.slice(0, atIndex);
    const right = raw.slice(atIndex + 1);
    const leftMatch = left.match(/^(\[[^\]]+\]|[^:]+):(\d+)$/);
    if (leftMatch && right) {
      const host = leftMatch[1]!.replace(/^\[|\]$/g, "");
      const port = Number(leftMatch[2]);
      const colonIdx = right.indexOf(":");
      const username = colonIdx >= 0 ? right.slice(0, colonIdx) : right;
      const password = colonIdx >= 0 ? right.slice(colonIdx + 1) : "";
      if (port > 0 && port <= 65535) {
        return { raw, protocol: "socks5", host, port, username, password };
      }
    }
  }

  // Format: `ip:port:login:pass` or `ip:port`
  const parts = raw.split(":");
  if (parts.length >= 2 && /^\d+$/.test(parts[1]!)) {
    const host = parts[0]!;
    const port = Number(parts[1]);
    if (host && port > 0 && port <= 65535) {
      if (parts.length === 2) {
        return { raw, protocol: "socks5", host, port };
      }
      const username = parts[2]!;
      const password = parts.slice(3).join(":");
      return { raw, protocol: "socks5", host, port, username, password };
    }
  }

  throw new Error("Unsupported proxy format.");
}

class SocketByteReader {
  private buffer: Buffer = Buffer.alloc(0);
  private ended = false;
  private error: Error | null = null;
  private waiter: (() => void) | null = null;
  private readonly onData: (chunk: Buffer) => void;
  private readonly onEnd: () => void;
  private readonly onClose: () => void;
  private readonly onError: (err: Error) => void;

  constructor(private readonly socket: Socket) {
    this.onData = (chunk: Buffer) => {
      this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk]);
      this.wake();
    };
    this.onEnd = () => {
      this.ended = true;
      this.wake();
    };
    this.onClose = () => {
      this.ended = true;
      this.wake();
    };
    this.onError = (err: Error) => {
      this.error = err;
      this.wake();
    };
    socket.on("data", this.onData);
    socket.once("end", this.onEnd);
    socket.once("close", this.onClose);
    socket.once("error", this.onError);
  }

  private wake(): void {
    const fn = this.waiter;
    if (fn) {
      this.waiter = null;
      fn();
    }
  }

  private async waitMore(): Promise<void> {
    if (this.error) throw this.error;
    if (this.ended) throw new Error("Socket closed unexpectedly during proxy handshake.");
    await new Promise<void>((resolve) => {
      this.waiter = resolve;
    });
    if (this.error) throw this.error;
  }

  async readExact(bytes: number): Promise<Buffer> {
    while (this.buffer.length < bytes) {
      await this.waitMore();
    }
    const out = this.buffer.subarray(0, bytes);
    this.buffer = this.buffer.subarray(bytes);
    return out;
  }

  async readUntil(delimiter: Buffer, maxBytes = 16_384): Promise<Buffer> {
    while (true) {
      const idx = this.buffer.indexOf(delimiter);
      if (idx >= 0) {
        const end = idx + delimiter.length;
        const out = this.buffer.subarray(0, end);
        this.buffer = this.buffer.subarray(end);
        return out;
      }
      if (this.buffer.length > maxBytes) {
        throw new Error("Upstream proxy header exceeded limit.");
      }
      await this.waitMore();
    }
  }

  drainLeftover(): Buffer {
    const rest = this.buffer;
    this.buffer = Buffer.alloc(0);
    return rest;
  }

  detach(): Buffer {
    this.socket.off("data", this.onData);
    this.socket.off("end", this.onEnd);
    this.socket.off("close", this.onClose);
    this.socket.off("error", this.onError);
    this.socket.pause();
    return this.drainLeftover();
  }
}

async function authenticateSocks5Upstream(
  upstream: Socket,
  upstreamReader: SocketByteReader,
  proxy: ParsedProxy,
): Promise<void> {
  const hasAuth = Boolean(proxy.username || proxy.password);
  upstream.write(Buffer.from(hasAuth ? [0x05, 0x02, 0x00, 0x02] : [0x05, 0x01, 0x00]));
  const methodChoice = await upstreamReader.readExact(2);
  if (methodChoice[0] !== 0x05) {
    throw new Error("Invalid upstream SOCKS5 greeting reply.");
  }

  const chosenMethod = methodChoice[1]!;
  if (chosenMethod === 0x02) {
    const userBuf = Buffer.from(proxy.username ?? "", "utf8");
    const passBuf = Buffer.from(proxy.password ?? "", "utf8");
    if (userBuf.length > 255 || passBuf.length > 255) {
      throw new Error("SOCKS5 username/password exceeds 255 bytes.");
    }
    upstream.write(
      Buffer.concat([Buffer.from([0x01, userBuf.length]), userBuf, Buffer.from([passBuf.length]), passBuf]),
    );
    const authReply = await upstreamReader.readExact(2);
    if (authReply[1] !== 0x00) {
      throw new Error("Upstream SOCKS5 authentication failed.");
    }
  } else if (chosenMethod !== 0x00) {
    throw new Error(`Unsupported upstream SOCKS5 auth method: ${chosenMethod}`);
  }
}

async function readSocks5ConnectReply(upstreamReader: SocketByteReader): Promise<Buffer> {
  const replyHead = await upstreamReader.readExact(4);
  let replyAddr: Buffer;
  if (replyHead[3] === 0x01) {
    replyAddr = await upstreamReader.readExact(4);
  } else if (replyHead[3] === 0x03) {
    const len = await upstreamReader.readExact(1);
    replyAddr = Buffer.concat([len, await upstreamReader.readExact(len[0]!)]);
  } else if (replyHead[3] === 0x04) {
    replyAddr = await upstreamReader.readExact(16);
  } else if (replyHead[1] !== 0x00) {
    return Buffer.concat([replyHead, Buffer.alloc(6)]);
  } else {
    throw new Error(`Invalid upstream SOCKS5 reply ATYP: ${replyHead[3]}`);
  }
  const replyPort = await upstreamReader.readExact(2);
  return Buffer.concat([replyHead, replyAddr, replyPort]);
}

async function negotiateHttpConnectTunnel(
  upstream: Socket,
  upstreamReader: SocketByteReader,
  proxy: ParsedProxy,
  targetHost: string,
  targetPort: number,
): Promise<void> {
  const authLines =
    proxy.username || proxy.password
      ? [
          `Proxy-Authorization: Basic ${Buffer.from(
            `${proxy.username ?? ""}:${proxy.password ?? ""}`,
            "utf8",
          ).toString("base64")}`,
        ]
      : [];
  const req = [
    `CONNECT ${targetHost}:${targetPort} HTTP/1.1`,
    `Host: ${targetHost}:${targetPort}`,
    ...authLines,
    "Connection: keep-alive",
    "",
    "",
  ].join("\r\n");
  upstream.write(req);

  const headerRaw = await upstreamReader.readUntil(Buffer.from("\r\n\r\n"));
  const statusLine = headerRaw.toString("ascii").split("\r\n")[0] ?? "";
  if (!/^HTTP\/\d\.\d\s+200\b/i.test(statusLine)) {
    throw new Error(`Upstream HTTP proxy rejected CONNECT: ${statusLine}`);
  }
}

/**
 * Opens a raw TCP tunnel through an upstream SOCKS5 (RFC 1929) or HTTP CONNECT proxy
 * to `targetHost:targetPort` for direct Node HTTP/TLS clients.
 */
export async function openProxyTunnel(
  proxy: ParsedProxy,
  targetHost: string,
  targetPort: number,
  timeoutMs = 8_000,
  signal?: AbortSignal,
): Promise<Socket> {
  if (signal?.aborted) {
    throw signal.reason instanceof Error ? signal.reason : new Error("Proxy tunnel aborted");
  }

  const socket = net.createConnection({ host: proxy.host, port: proxy.port });
  socket.setNoDelay(true);
  const swallowError = () => undefined;
  socket.on("error", swallowError);

  let timer: NodeJS.Timeout | undefined;
  let onAbort: (() => void) | undefined;

  try {
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const fail = (err: Error) => {
        if (settled) return;
        settled = true;
        socket.removeListener("connect", onConnect);
        socket.removeListener("error", onErr);
        reject(err);
      };
      const onConnect = () => {
        if (settled) return;
        settled = true;
        socket.removeListener("error", onErr);
        resolve();
      };
      const onErr = (err: Error) => fail(err);

      timer = setTimeout(() => {
        const err = new Error(`Proxy connect timeout after ${timeoutMs}ms`);
        fail(err);
        socket.destroy();
      }, timeoutMs);

      if (signal) {
        onAbort = () => {
          const err = signal.reason instanceof Error ? signal.reason : new Error("Proxy tunnel aborted");
          fail(err);
          socket.destroy();
        };
        signal.addEventListener("abort", onAbort, { once: true });
      }

      socket.once("connect", onConnect);
      socket.once("error", onErr);
    });

    const reader = new SocketByteReader(socket);
    if (proxy.protocol === "socks5") {
      await authenticateSocks5Upstream(socket, reader, proxy);
      const hostBuf = Buffer.from(targetHost, "utf8");
      if (hostBuf.length === 0 || hostBuf.length > 255) {
        throw new Error(`Invalid SOCKS5 target host length: ${targetHost}`);
      }
      const portBuf = Buffer.alloc(2);
      portBuf.writeUInt16BE(targetPort, 0);
      socket.write(Buffer.concat([Buffer.from([0x05, 0x01, 0x00, 0x03, hostBuf.length]), hostBuf, portBuf]));
      const reply = await readSocks5ConnectReply(reader);
      if (reply[1] !== 0x00) {
        throw new Error(`Upstream SOCKS5 CONNECT rejected with code ${reply[1]}`);
      }
    } else {
      await negotiateHttpConnectTunnel(socket, reader, proxy, targetHost, targetPort);
    }

    const leftover = reader.detach();
    if (leftover.length > 0) {
      socket.unshift(leftover);
    }
    socket.off("error", swallowError);
    return socket;
  } catch (err) {
    socket.destroy();
    throw err;
  } finally {
    if (timer) clearTimeout(timer);
    if (onAbort && signal) signal.removeEventListener("abort", onAbort);
  }
}

function parseTargetHost(atyp: number, addrBuf: Buffer): string {
  if (atyp === 0x01 && addrBuf.length === 4) {
    return `${addrBuf[0]}.${addrBuf[1]}.${addrBuf[2]}.${addrBuf[3]}`;
  }
  if (atyp === 0x03) {
    return addrBuf.toString("utf8");
  }
  if (atyp === 0x04 && addrBuf.length === 16) {
    const groups: string[] = [];
    for (let i = 0; i < 16; i += 2) {
      groups.push(addrBuf.readUInt16BE(i).toString(16));
    }
    return groups.join(":");
  }
  throw new Error(`Unsupported SOCKS5 address type: ${atyp}`);
}

/**
 * Local unauthenticated SOCKS5 loopback relay that transparently authenticates
 * to upstream SOCKS5 (RFC 1929 username/password) or HTTP CONNECT proxies so
 * headless Zen Browser can use authenticated proxy credentials cleanly.
 */
export class LocalProxyBridge {
  private server: Server | null = null;
  private readonly connections = new Set<Socket>();
  localPort = 0;

  constructor(readonly upstream: ParsedProxy) {}

  get localProxyUrl(): string {
    return `socks5://127.0.0.1:${this.localPort}`;
  }

  async start(): Promise<void> {
    if (this.server) return;
    this.server = net.createServer((clientSocket) => {
      this.connections.add(clientSocket);
      clientSocket.once("close", () => this.connections.delete(clientSocket));
      void this.handleClient(clientSocket).catch(() => {
        clientSocket.destroy();
      });
    });

    await new Promise<void>((resolve, reject) => {
      this.server!.once("error", reject);
      this.server!.listen(0, "127.0.0.1", () => {
        this.server!.removeListener("error", reject);
        const addr = this.server!.address() as AddressInfo;
        this.localPort = addr.port;
        resolve();
      });
    });
  }

  async close(): Promise<void> {
    for (const sock of this.connections) {
      sock.destroy();
    }
    this.connections.clear();
    if (!this.server) return;
    const srv = this.server;
    this.server = null;
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }

  private async handleClient(client: Socket): Promise<void> {
    client.setNoDelay(true);
    const clientReader = new SocketByteReader(client);

    // 1. Local SOCKS5 greeting (expect NO_AUTH).
    const greetingHeader = await clientReader.readExact(2);
    if (greetingHeader[0] !== 0x05) {
      client.destroy();
      return;
    }
    const nMethods = greetingHeader[1]!;
    await clientReader.readExact(nMethods);
    client.write(Buffer.from([0x05, 0x00]));

    // 2. Local SOCKS5 CONNECT request.
    const reqHead = await clientReader.readExact(4);
    if (reqHead[0] !== 0x05 || reqHead[1] !== 0x01) {
      client.write(Buffer.from([0x05, 0x07, 0x00, 0x01, 0, 0, 0, 0, 0, 0]));
      client.destroy();
      return;
    }

    const atyp = reqHead[3]!;
    let addrRaw: Buffer;
    let host: string;
    if (atyp === 0x01) {
      addrRaw = await clientReader.readExact(4);
      host = parseTargetHost(atyp, addrRaw);
    } else if (atyp === 0x03) {
      const lenBuf = await clientReader.readExact(1);
      const domainBuf = await clientReader.readExact(lenBuf[0]!);
      addrRaw = Buffer.concat([lenBuf, domainBuf]);
      host = parseTargetHost(atyp, domainBuf);
    } else if (atyp === 0x04) {
      addrRaw = await clientReader.readExact(16);
      host = parseTargetHost(atyp, addrRaw);
    } else {
      client.write(Buffer.from([0x05, 0x08, 0x00, 0x01, 0, 0, 0, 0, 0, 0]));
      client.destroy();
      return;
    }
    const portBuf = await clientReader.readExact(2);
    const targetPort = portBuf.readUInt16BE(0);
    const connectFrame = Buffer.concat([reqHead, addrRaw, portBuf]);

    // 3. Connect upstream.
    const upstreamSocket = net.createConnection({ host: this.upstream.host, port: this.upstream.port });
    this.connections.add(upstreamSocket);
    upstreamSocket.once("close", () => this.connections.delete(upstreamSocket));
    upstreamSocket.setNoDelay(true);

    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        upstreamSocket.destroy();
        reject(new Error("Upstream proxy TCP connect timeout"));
      }, 10_000);
      const onConnect = () => {
        clearTimeout(timer);
        upstreamSocket.removeListener("error", onErr);
        resolve();
      };
      const onErr = (err: Error) => {
        clearTimeout(timer);
        reject(err);
      };
      upstreamSocket.once("connect", onConnect);
      upstreamSocket.once("error", onErr);
    });

    const upstreamReader = new SocketByteReader(upstreamSocket);

    try {
      if (this.upstream.protocol === "socks5") {
        await this.tunnelUpstreamSocks5(upstreamSocket, upstreamReader, client, connectFrame);
      } else {
        await this.tunnelUpstreamHttpConnect(upstreamSocket, upstreamReader, client, host, targetPort);
      }
    } catch (err) {
      if (!client.destroyed) {
        client.write(Buffer.from([0x05, 0x01, 0x00, 0x01, 0, 0, 0, 0, 0, 0]));
      }
      client.destroy();
      upstreamSocket.destroy();
      throw err;
    }

    // Detach handshake readers before piping streams so they stop buffering forwarded bytes.
    const cLeft = clientReader.detach();
    const uLeft = upstreamReader.detach();
    if (cLeft.length > 0) upstreamSocket.write(cLeft);
    if (uLeft.length > 0) client.write(uLeft);

    client.pipe(upstreamSocket);
    upstreamSocket.pipe(client);
    client.once("error", () => upstreamSocket.destroy());
    client.once("close", () => upstreamSocket.destroy());
    upstreamSocket.once("error", () => client.destroy());
    upstreamSocket.once("close", () => client.destroy());
  }

  private async tunnelUpstreamSocks5(
    upstream: Socket,
    upstreamReader: SocketByteReader,
    client: Socket,
    connectFrame: Buffer,
  ): Promise<void> {
    await authenticateSocks5Upstream(upstream, upstreamReader, this.upstream);
    upstream.write(connectFrame);
    const fullReply = await readSocks5ConnectReply(upstreamReader);
    client.write(fullReply);
    if (fullReply[1] !== 0x00) {
      throw new Error(`Upstream SOCKS5 CONNECT rejected with code ${fullReply[1]}`);
    }
  }

  private async tunnelUpstreamHttpConnect(
    upstream: Socket,
    upstreamReader: SocketByteReader,
    client: Socket,
    targetHost: string,
    targetPort: number,
  ): Promise<void> {
    await negotiateHttpConnectTunnel(upstream, upstreamReader, this.upstream, targetHost, targetPort);
    client.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 0, 0, 0, 0, 0, 0]));
  }
}
