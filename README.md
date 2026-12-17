**English** | [Русская версия](README.ru.md)

# AvitoParser Platform (Multi-User Edition)

> **⚠️ Early / Raw Prototype — Provided "As-Is"**
>
> This project is shared openly as an experimental prototype. Expect rough edges, incomplete platform adapters, and frequent anti-bot challenges from target sites. There is **no warranty, no SLA, and no support commitment** — you assume full responsibility for proxies, rate limits, and compliance with target website Terms of Service.

## About the Two Repositories

This release is split into two separate projects depending on your goal:

1. **`avitoparser` (this repository — Multi-User Platform):** Built around multi-user Telegram subscriptions, per-user filters and seller blacklists, PostgreSQL + Redis/BullMQ queue workers (with an SQLite + in-memory fallback for single-node local runs), portable Windows build packaging (`npm run pack:zip`), and an extensible adapter registry (`AvitoAdapter` is live; `cian`, `autoru`, and `youla` are skeleton stubs).
2. **[`Avitoparser-personal`](https://github.com/Raqsgg/Avitoparser-personal) (sibling repository — Personal High-Speed Fork):** Stripped down for single-owner / invite-only speed (`node:sqlite`, zero Postgres/Redis, `two_stage` instant cards + HD `1280×960` media-group upgrades, BiDi anti-detection tweaks, and fast direct-IP polling).

---

## Key Features (Implemented in TypeScript `src/`)

- **Browser Transport (`Zen Browser` WebDriver BiDi):** Drives real `zen.exe` in headless mode via WebDriver BiDi, resolves `HTTP 439` PoW redirects, keeps warm browser cookies across `HTTP 429` cooldowns, and routes authenticated SOCKS5/HTTP proxies through a local RFC 1929 proxy bridge (`LocalProxyBridge`).
- **Two-Stage or Strict Delivery (`DELIVERY_MODE`):**
  - `two_stage` (default): sends a fast Stage-1 Telegram notification from search cards, then upgrades photos/details in place once `fetchDetails` finishes.
  - `wait` / `strict`: waits for full listing details before sending.
- **Collages & Filtering:** Builds `fit: "contain"` photo collages via `sharp` without cropping edges, deduplicates clones/reposts, tracks price drops, and supports stop-words + per-user seller blacklists (`/blacklist`).
- **Dual Storage & Queue Modes:**
  - `npm run start:local` → `SqliteStorage` (`node:sqlite`, `data/platform.sqlite3`) + `InMemoryQueue`.
  - `npm run start:worker` → `PostgresStorage` + `BullMqQueue` (via `docker-compose.yml`).
- **Telegram Bot Commands:** `/start`, `/add`, `/searches`, `/blacklist`, `/menu`, `/help`.
- **Legacy Python Prototypes:** Earlier standalone `.py` scripts (`avito_monitor.py`, `desktop_check.py`, etc.) and `requirements.txt` remain in the root for reference only; the active implementation is in `src/`.

---

## Prerequisites

- **Node.js 24+** (uses built-in `node:sqlite`, native `WebSocket`, and `--env-file-if-exists`)
- **Zen Browser** installed locally (or specify `ZEN_PATH` in `.env`)
- *(Optional, for `worker` mode only)* **Docker Desktop** / PostgreSQL 17 + Redis 7

---

## Quick Start (Local SQLite Mode)

```powershell
npm install
copy .env.example .env
```

Edit `.env` and set at least `TELEGRAM_BOT_TOKEN=` (from `@BotFather`). Optionally configure `PROXY_URLS` and `TELEGRAM_PROXY_URL`.

1. **Test a single search scrape without starting the bot:**
   ```powershell
   npm run check -- "https://www.avito.ru/all/telefony?q=iphone&s=104"
   ```
2. **Start the local monitor + Telegram bot:**
   ```powershell
   npm run start:local
   ```

## Production Queue Mode (PostgreSQL + Redis)

```powershell
docker compose up -d
# Ensure DATABASE_URL and REDIS_URL are set in .env
npm run start:worker
```

---

## Important Notes on Proxies, VPNs & Anti-Bot Limits

- **Do not use a foreign VPN for Avito:** Avito aggressively blocks non-RU datacenter/VPN exit IPs with `HTTP 403` after a few dozen requests. Either turn off VPN, add `zen.exe` / Avito to your VPN client's split-tunnel bypass, or use RU proxies.
- **Cheap datacenter IPv4 proxies usually fail on Avito:** Many datacenter IPv4 proxies return `SOCKS5 code 5` (rule refused) or immediate `403/429`. Sustained multi-proxy polling requires clean **residential / ISP / mobile RU** proxies.
- **`TELEGRAM_PROXY_URL`:** If `api.telegram.org` is throttled or blocked in your region, set a dedicated working SOCKS5/HTTP proxy (e.g., US/EU) in `TELEGRAM_PROXY_URL` so Telegram polling and media uploads stay responsive independently of `PROXY_URLS`.

---

## Key `.env` Variables

| Variable | Description | Default |
| :--- | :--- | :--- |
| `TELEGRAM_BOT_TOKEN` | Bot token from `@BotFather` | *(required for bot)* |
| `TELEGRAM_CHAT_ID` | Optional seed chat ID | — |
| `ZEN_PATH` | Path to `zen.exe` | auto-detected on Windows |
| `PROXY_URLS` | Comma-separated proxy list (`socks5://...`, `ip:port:user:pass`, etc.) | empty (direct IP) |
| `TELEGRAM_PROXY_URL` | Route for Telegram Bot API (`auto`, `direct`, or proxy list) | `auto` |
| `DELIVERY_MODE` | `two_stage` or `wait` | `two_stage` |
| `POLL_INTERVAL_SEC` | Explicit poll interval override | adaptive |
| `MAX_DETAILS_PER_POLL` | Detail fetches queued per poll | adaptive |
| `LOCAL_DB_PATH` | SQLite path for `start:local` | `data/platform.sqlite3` |
| `DATABASE_URL` / `REDIS_URL` | Postgres & Redis URLs for `start:worker` | local defaults in `.env.example` |
| `LOG_DIR` / `LOG_RETENTION_DAYS` | Daily structured logs folder & retention | `logs` / `14` |

---

## Development & Verification

```powershell
npm run typecheck
npm run build
npm test
```

Portable Windows archive build helper:

```powershell
npm run pack:zip
```
