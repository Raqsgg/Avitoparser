[English](README.md) | **Русская версия**

# AvitoParser Platform (многопользовательская версия)

> **⚠️ Сырой / экспериментальный прототип — предоставляется «как есть» (As-Is)**
>
> Проект выложен в открытый доступ как есть: возможны шероховатости, нестабильность при изменении вёрстки или антибота Avito и недописанные заглушки других площадок. **Никаких гарантий, SLA и обязательств по поддержке нет** — настройка прокси, лимитов запросов и соблюдение правил площадок полностью на стороне пользователя.

## Чем отличаются два проекта

Релиз разделён на два отдельных репозитория под разные задачи:

1. **`avitoparser` (этот репозиторий — многопользовательская платформа):** рассчитан на нескольких пользователей в Telegram-боте, персональные фильтры и ЧС продавцов, работу через PostgreSQL + Redis/BullMQ (или локально через SQLite + in-memory очередь), сборку портативного Windows-архива (`npm run pack:zip`) и реестр адаптеров (`AvitoAdapter` рабочий; `cian`, `autoru`, `youla` — заготовки).
2. **[`Avitoparser-personal`](https://github.com/Raqsgg/Avitoparser-personal) (соседний репозиторий — личный быстрый форк):** максимально облегчённая однопользовательская версия на `node:sqlite` без Postgres/Redis, с приоритетной двухэтапной доставкой (`two_stage` + HD-альбомы `1280×960`), дополнительной маскировкой `Zen BiDi`, jitter опросов и минимальной задержкой выдачи.

---

## Основные возможности (`src/`)

- **Браузерный транспорт (`Zen Browser` WebDriver BiDi):** запускает реальный `zen.exe` в `--headless`, проходит `HTTP 439` PoW-проверки, сохраняет тёплые куки на `429` и проксирует SOCKS5/HTTP с авторизацией через встроенный локальный мост (`LocalProxyBridge`).
- **Режимы доставки (`DELIVERY_MODE`):**
  - `two_stage` *(по умолчанию)*: мгновенная карточка Stage-1 по данным выдачи + фоновое дообогащение и обновление сообщения/фото после `fetchDetails`.
  - `wait` / `strict`: ожидание полной карточки деталей перед отправкой.
- **Коллажи и фильтрация:** сборка коллажей через `sharp` (`fit: "contain"` без обрезки краёв), дедупликация клонов, фиксация снижений цены, стоп-слова и пользовательский ЧС продавцов (`/blacklist`).
- **Два режима хранения и очередей:**
  - `npm run start:local` — `SqliteStorage` (`node:sqlite`, `data/platform.sqlite3`) + `InMemoryQueue`.
  - `npm run start:worker` — `PostgresStorage` + `BullMqQueue` (инфраструктура в `docker-compose.yml`).
- **Команды бота:** `/start`, `/add`, `/searches`, `/blacklist`, `/menu`, `/help`.
- **Устаревшие Python-файлы:** скрипты `*.py` и `requirements.txt` в корне остались от ранних экспериментов; актуальный код — на TypeScript в `src/`.

---

## Требования

- **Node.js 24+** (встроенные `node:sqlite`, `WebSocket`, `--env-file-if-exists`)
- **Zen Browser** (автопоиск `zen.exe` на Windows или явный путь в `ZEN_PATH`)
- *(Опционально, только для режима `worker`)* **Docker Desktop** или PostgreSQL 17 + Redis 7

---

## Быстрый старт (локально на SQLite)

```powershell
npm install
copy .env.example .env
```

Откройте `.env` и укажите `TELEGRAM_BOT_TOKEN=` от `@BotFather`. При необходимости задайте `PROXY_URLS` и `TELEGRAM_PROXY_URL`.

1. **Проверить парсинг одной ссылки без запуска бота:**
   ```powershell
   npm run check -- "https://www.avito.ru/all/telefony?q=iphone&s=104"
   ```
2. **Запустить локальный мониторинг и Telegram-бота:**
   ```powershell
   npm run start:local
   ```

## Режим воркера (PostgreSQL + Redis)

```powershell
docker compose up -d
# Убедитесь, что DATABASE_URL и REDIS_URL заданы в .env
npm run start:worker
```

---

## Важное про прокси, VPN и антибот Avito

- **Зарубежный VPN ломает парсинг Avito:** при выходе через европейские/американские VPN-серверы антифрод Avito обычно пропускает первые ~20–25 запросов и далее жёстко режет `HTTP 403`. На время работы парсера выключайте VPN (или настраивайте обход домена/браузера) и используйте чистый домашний РФ IP или качественные РФ-прокси.
- **Дешёвые датацентровые IPv4-прокси на Avito часто не работают:** отдают `SOCKS5 code 5` или мгновенный `403`. Для пула `PROXY_URLS` нужны **резидентские / ISP / мобильные РФ-прокси**.
- **Прокси отдельно для Telegram (`TELEGRAM_PROXY_URL`):** если Telegram API в вашей сети тормозит или блокируется, пропишите отдельный стабильный прокси в `TELEGRAM_PROXY_URL`, оставив `PROXY_URLS=` пустым для прямого парсинга Avito с домашнего IP.

---

## Основные переменные `.env`

| Переменная | Назначение | По умолчанию |
| :--- | :--- | :--- |
| `TELEGRAM_BOT_TOKEN` | Токен бота от `@BotFather` | *(нужен для бота)* |
| `TELEGRAM_CHAT_ID` | Стартовый chat ID (опционально) | — |
| `ZEN_PATH` | Путь к `zen.exe` | автопоиск на Windows |
| `PROXY_URLS` | Пул прокси для парсинга через запятую | пусто (прямой IP) |
| `TELEGRAM_PROXY_URL` | Маршрут Telegram API (`auto`, `direct`, или список прокси) | `auto` |
| `DELIVERY_MODE` | `two_stage` или `wait` | `two_stage` |
| `POLL_INTERVAL_SEC` | Принудительный интервал опроса (сек) | адаптивный |
| `MAX_DETAILS_PER_POLL` | Макс. доборов деталей за цикл | адаптивный |
| `LOCAL_DB_PATH` | Файл SQLite для `start:local` | `data/platform.sqlite3` |
| `DATABASE_URL` / `REDIS_URL` | Подключения Postgres и Redis для `worker` | шаблоны в `.env.example` |
| `LOG_DIR` / `LOG_RETENTION_DAYS` | Папка логов и срок хранения (дни) | `logs` / `14` |

---

## Проверка и тесты

```powershell
npm run typecheck
npm run build
npm test
```

Сборка переносимого Windows ZIP-архива:

```powershell
npm run pack:zip
```
