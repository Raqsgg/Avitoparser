[English](README.md) | **Русская версия**

# AvitoParser (многопользовательская версия)

Сырой рабочий проект, выложенный как есть. Писался под реальную задачу в спешке, поэтому местами код и UX шероховатые, а при смене вёрстки или антибота Avito что-то может отвалиться. Гарантий и поддержки нет, выбор прокси и интервалов на вашей совести.

Проекта два:
1. **Avitoparser (этот репозиторий):** вариант под нескольких пользователей в одном боте, личные фильтры, ЧС продавцов, выбор между локальным SQLite и связкой PostgreSQL + Redis/BullMQ, сборка портативного архива под Windows (`npm run pack:zip`). В коде есть заготовки под CIAN, Auto.ru и Юлу, но реально работает только Авито.
2. **[Avitoparser-personal](https://github.com/Raqsgg/Avitoparser-personal):** урезанный и переделанный под одного владельца форк без Postgres/Redis, с акцентом на скорость, HD-альбомы под чтение бенчмарков видеокарт и инвайты.

## Что умеет (`src/`)

- Открывает Авито через headless **Zen Browser** (WebDriver BiDi), пережидает JS-проверку (`HTTP 439`), держит куки при `429` и умеет пускать авторизованные SOCKS5/HTTP прокси через встроенный локальный мост (`LocalProxyBridge`).
- **Режимы отправки (`DELIVERY_MODE`):** `two_stage` (по умолчанию: шлёт карточку сразу по выдаче и потом дописывает детали/HD-фото) или `wait` (сначала открывает объявление целиком, потом шлёт).
- Собирает коллажи через `sharp` (`fit: "contain"`, без обрезки краёв), отсекает повторы, ловит снижения цены, поддерживает стоп-слова и ЧС продавцов (`/blacklist`).
- Режимы запуска: `npm run start:local` (SQLite + очередь в памяти) или `npm run start:worker` (PostgreSQL + BullMQ через `docker-compose.yml`).
- Скрипты `*.py` и `requirements.txt` в корне остались от первых набросков; весь рабочий код в `src/`.

## Что нужно для запуска

- **Node.js 24+** (`node:sqlite`, встроенный `WebSocket`, `--env-file-if-exists`)
- **Zen Browser** (на Windows `zen.exe` ищется сам, либо путь задаётся через `ZEN_PATH`)
- **Docker** (только если нужен `worker` на Postgres + Redis)

## Быстрый старт (локально на SQLite)

```powershell
npm install
copy .env.example .env
```

В `.env` пропишите токен бота от `@BotFather` в `TELEGRAM_BOT_TOKEN`.

Разовая проверка парсинга одной ссылки в консоли:
```powershell
npm run check -- "https://www.avito.ru/all/telefony?q=iphone&s=104"
```

Запуск монитора и бота:
```powershell
npm run start:local
```

Команды в боте: `/start`, `/add`, `/searches`, `/blacklist`, `/menu`, `/help`.

Запуск с Postgres + Redis:
```powershell
docker compose up -d
npm run start:worker
```

## Про VPN и прокси

- **Выключайте зарубежный VPN.** Через европейские/американские IP Авито даёт ~20-25 запросов и рубит всё в `HTTP 403`. Нужен обычный домашний РФ IP или нормальные РФ прокси.
- **Дешёвые серверные IPv4-прокси обычно не работают** (отдают `SOCKS5 code 5` или `403` почти сразу). Для пула прокси нужны резидентские, ISP или мобильные РФ.
- **Отдельный прокси под Telegram (`TELEGRAM_PROXY_URL`):** если Telegram API в вашей сети тормозит или не открывается, впишите рабочий прокси туда, а `PROXY_URLS` оставьте пустым. Тогда бот пойдёт через прокси, а парсер с домашнего IP.

## Основные настройки `.env`

| Ключ | Назначение | По умолчанию |
| :--- | :--- | :--- |
| `TELEGRAM_BOT_TOKEN` | Токен от `@BotFather` | нужен для бота |
| `TELEGRAM_CHAT_ID` | Стартовый chat ID (если нужен) | пусто |
| `ZEN_PATH` | Путь до `zen.exe` | автопоиск на Windows |
| `PROXY_URLS` | Прокси для парсинга через запятую (`socks5://...`, `ip:port:user:pass`) | пусто (прямой IP) |
| `TELEGRAM_PROXY_URL` | `auto`, `direct` или список прокси для Telegram API | `auto` |
| `DELIVERY_MODE` | `two_stage` или `wait` | `two_stage` |
| `POLL_INTERVAL_SEC` | Свой интервал опроса в секундах | авто |
| `MAX_DETAILS_PER_POLL` | Сколько деталей добирать за один цикл | авто |
| `LOCAL_DB_PATH` | Путь к SQLite для `start:local` | `data/platform.sqlite3` |
| `DATABASE_URL`, `REDIS_URL` | Доступы к Postgres и Redis для `worker` | см. `.env.example` |
| `LOG_DIR`, `LOG_RETENTION_DAYS` | Папка логов и сколько дней хранить | `logs`, `14` |

## Проверка и сборка

```powershell
npm run typecheck
npm run build
npm test
npm run pack:zip
```

## Лицензия

GNU AGPLv3, см. [LICENSE](LICENSE). Copyright (c) 2026 Raqsgg.
