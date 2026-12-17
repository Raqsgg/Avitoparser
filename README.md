**English** | [Русская версия](README.ru.md)

# AvitoParser (multi-user build)

Raw working prototype shared as-is. Code was written fast for real use, so expect rough edges, breaking changes if Avito updates its layout or anti-bot checks, and zero guarantees or support. You handle proxies, intervals, and site rules on your own.

There are two separate repos:
1. **Avitoparser (this repo):** multi-user Telegram bot setup with per-user filters, seller blacklists, SQLite local mode or PostgreSQL + Redis/BullMQ workers, a Windows portable zip builder (`npm run pack:zip`), and placeholder adapters for other sites (`cian`, `autoru`, `youla` are stubs, only Avito works).
2. **[Avitoparser-personal](https://github.com/Raqsgg/Avitoparser-personal):** stripped-down single-owner fork focused on minimum latency (SQLite only, HD photo upgrades for reading GPU benchmarks, invite-only access).

## What works

- Scrapes Avito via headless **Zen Browser** (WebDriver BiDi), waits through `HTTP 439` JS challenges, keeps session cookies across `429` cooldowns, and proxies SOCKS5/HTTP auth through a local bridge (`LocalProxyBridge`).
- **Delivery modes (`DELIVERY_MODE`):** `two_stage` (default: sends a quick message from search cards, then edits it with HD photos and full details) or `wait` (waits for full details before sending).
- Builds uncropped collages with `sharp` (`fit: "contain"`), filters clones and stop-words, tracks price drops, and lets users blacklist sellers (`/blacklist`).
- Two run modes: `npm run start:local` (SQLite + in-memory queue) or `npm run start:worker` (PostgreSQL + BullMQ via `docker-compose.yml`).
- Legacy `.py` files and `requirements.txt` in root are old early scripts left for reference; the working code is in `src/`.

## Requirements

- **Node.js 24+** (`node:sqlite`, native `WebSocket`, `--env-file-if-exists`)
- **Zen Browser** (`zen.exe` is auto-detected on Windows, or set `ZEN_PATH` in `.env`)
- **Docker** (only if you want Postgres + Redis `worker` mode)

## Quick start (local SQLite)

```powershell
npm install
copy .env.example .env
```

Put your bot token from `@BotFather` into `TELEGRAM_BOT_TOKEN` in `.env`.

Test a single search URL without running the bot:
```powershell
npm run check -- "https://www.avito.ru/all/telefony?q=iphone&s=104"
```

Run the monitor + Telegram bot:
```powershell
npm run start:local
```

Bot commands: `/start`, `/add`, `/searches`, `/blacklist`, `/menu`, `/help`.

For Postgres + Redis mode:
```powershell
docker compose up -d
npm run start:worker
```

## Notes on VPNs and proxies

- **Turn off foreign VPNs.** Avito passes ~20-25 requests through foreign VPNs (EU/US) and then hits you with `HTTP 403`. Use a clean residential RU IP or proper RU proxies.
- **Cheap datacenter IPv4 proxies usually fail on Avito** (`SOCKS5 code 5` or instant `403`). Multi-proxy polling realistically needs residential, ISP, or mobile RU proxies.
- **Separate Telegram proxy (`TELEGRAM_PROXY_URL`):** if `api.telegram.org` is blocked or unstable in your network, put a working proxy in `TELEGRAM_PROXY_URL` and leave `PROXY_URLS=` empty so Avito traffic stays on your home IP.

## Main `.env` options

| Key | What it does | Default |
| :--- | :--- | :--- |
| `TELEGRAM_BOT_TOKEN` | Token from `@BotFather` | required for bot |
| `TELEGRAM_CHAT_ID` | Optional seed chat ID | empty |
| `ZEN_PATH` | Path to `zen.exe` | auto on Windows |
| `PROXY_URLS` | Comma-separated proxies for Avito (`socks5://...`, `ip:port:user:pass`) | empty (direct IP) |
| `TELEGRAM_PROXY_URL` | `auto`, `direct`, or proxy list for Telegram API | `auto` |
| `DELIVERY_MODE` | `two_stage` or `wait` | `two_stage` |
| `POLL_INTERVAL_SEC` | Manual poll interval in seconds | adaptive |
| `MAX_DETAILS_PER_POLL` | Max detail fetches queued per cycle | adaptive |
| `LOCAL_DB_PATH` | SQLite file for `start:local` | `data/platform.sqlite3` |
| `DATABASE_URL`, `REDIS_URL` | Postgres and Redis URLs for `worker` | see `.env.example` |
| `LOG_DIR`, `LOG_RETENTION_DAYS` | Log folder and cleanup days | `logs`, `14` |

## Build and tests

```powershell
npm run typecheck
npm run build
npm test
npm run pack:zip
```

## License

GNU AGPLv3, see [LICENSE](LICENSE). Copyright (c) 2026 Raqsgg.
