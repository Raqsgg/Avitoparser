import fs from "node:fs";
import path from "node:path";

export type LogLevel = "DEBUG" | "INFO" | "WARN" | "ERROR";

export type LogData = Record<string, unknown>;

export interface PlatformLogger {
  log(level: LogLevel, component: string, event: string, data?: LogData): void;
  info(component: string, event: string, data?: LogData): void;
  warn(component: string, event: string, data?: LogData): void;
  error(component: string, event: string, data?: LogData): void;
  close(): void;
}

export function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

export function formatLocalTimestamp(ms: number): { date: string; stamp: string } {
  const d = new Date(ms);
  const yyyy = d.getFullYear();
  const mm = pad2(d.getMonth() + 1);
  const dd = pad2(d.getDate());
  const hh = pad2(d.getHours());
  const min = pad2(d.getMinutes());
  const sec = pad2(d.getSeconds());
  const msec = String(d.getMilliseconds()).padStart(3, "0");
  const date = `${yyyy}-${mm}-${dd}`;
  return { date, stamp: `${date} ${hh}:${min}:${sec}.${msec}` };
}

export function redactSensitiveText(input: string): string {
  return input
    .replace(/\bbot\d+:[A-Za-z0-9_-]{16,}/g, "bot***")
    .replace(/\b\d{6,15}:[A-Za-z0-9_-]{25,}/g, "***")
    .replace(/((?:https?|socks5?):\/\/)([^:\s/]+):([^@\s/]+)@/gi, "$1***@")
    .replace(/(\d{1,3}(?:\.\d{1,3}){3}:\d+)@[^\s,;]+/g, "$1@***")
    .replace(/(\b\d{1,3}(?:\.\d{1,3}){3}:\d+):[^\s,;]+/g, "$1:***");
}

export function maskProxyForLog(rawProxy?: string): string {
  if (!rawProxy?.trim()) return "direct";
  const trimmed = rawProxy.trim();
  const schemeMatch = trimmed.match(/^(https?|socks5?):\/\/(?:[^@]+@)?([^:/]+):(\d+)/i);
  if (schemeMatch) {
    return `${schemeMatch[1]!.toLowerCase()}://${schemeMatch[2]}:${schemeMatch[3]}`;
  }
  const bareMatch = trimmed.match(/^([^:@]+):(\d+)(?:@|:|$)/);
  if (bareMatch) {
    return `socks5://${bareMatch[1]}:${bareMatch[2]}`;
  }
  return redactSensitiveText(trimmed);
}

const noopLogger: PlatformLogger = {
  log: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
  close: () => undefined,
};

let activeLogger: PlatformLogger = noopLogger;

export function setPlatformLogger(logger: PlatformLogger): void {
  activeLogger = logger;
}

export function resetPlatformLogger(): void {
  activeLogger = noopLogger;
}

export function getPlatformLogger(): PlatformLogger {
  return activeLogger;
}

export interface FileLoggerOptions {
  logDir?: string | undefined;
  retentionDays?: number | undefined;
  echoWarningsToConsole?: boolean | undefined;
  now?: (() => number) | undefined;
}

export class FileSystemLogger implements PlatformLogger {
  private readonly dir: string;
  private readonly retentionDays: number;
  private readonly echoWarnings: boolean;
  private readonly now: () => number;
  private lastPrunedDate = "";

  constructor(options: FileLoggerOptions = {}) {
    this.dir = path.resolve(options.logDir ?? "logs");
    this.retentionDays = Math.max(1, options.retentionDays ?? 14);
    this.echoWarnings = options.echoWarningsToConsole ?? false;
    this.now = options.now ?? (() => Date.now());
    fs.mkdirSync(this.dir, { recursive: true });
  }

  log(level: LogLevel, component: string, event: string, data?: LogData): void {
    const ms = this.now();
    const { date, stamp } = formatLocalTimestamp(ms);
    if (date !== this.lastPrunedDate) {
      this.lastPrunedDate = date;
      this.pruneOldLogs(ms);
    }

    const payloadJson = data ? ` ${redactSensitiveText(JSON.stringify(data))}` : "";
    const line = `[${stamp}] [${level.padEnd(5, " ")}] [${component}] ${event}${payloadJson}\n`;
    const filePath = path.join(this.dir, `platform-${date}.log`);
    try {
      fs.appendFileSync(filePath, line, "utf8");
    } catch {
      // Never crash runtime loop on transient filesystem lock.
    }

    if (this.echoWarnings && (level === "WARN" || level === "ERROR")) {
      const target = level === "ERROR" ? console.error : console.warn;
      target(`[${stamp.slice(11, 19)}] [${component}] ${event}${payloadJson}`);
    }
  }

  info(component: string, event: string, data?: LogData): void {
    this.log("INFO", component, event, data);
  }

  warn(component: string, event: string, data?: LogData): void {
    this.log("WARN", component, event, data);
  }

  error(component: string, event: string, data?: LogData): void {
    this.log("ERROR", component, event, data);
  }

  getCurrentLogPath(): string {
    const { date } = formatLocalTimestamp(this.now());
    return path.join(this.dir, `platform-${date}.log`);
  }

  close(): void {
    // Synchronous appends require no handle flush.
  }

  private pruneOldLogs(nowMs: number): void {
    const cutoffMs = nowMs - this.retentionDays * 86_400_000;
    try {
      for (const name of fs.readdirSync(this.dir)) {
        const match = name.match(/^platform-(\d{4}-\d{2}-\d{2})\.log$/);
        if (!match?.[1]) continue;
        const fileMs = Date.parse(`${match[1]}T00:00:00`);
        if (!Number.isNaN(fileMs) && fileMs < cutoffMs) {
          fs.rmSync(path.join(this.dir, name), { force: true });
        }
      }
    } catch {
      // Ignore cleanup errors.
    }
  }
}
