import json
import re
import sqlite3
import time
from contextlib import closing
from pathlib import PurePosixPath
from urllib.parse import parse_qs, unquote, urlsplit, urlunsplit

from avito_monitor import (
    DEFAULT_SEARCH, RESTORE_MENU, TelegramError, TelegramTransport, plain_listing_description, telegram,
    telegram_prefix,
)


INTERVAL = 120
MENU_VERSION = 2
SEARCHES_SCHEMA = """
CREATE TABLE IF NOT EXISTS watch_searches (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    url TEXT NOT NULL UNIQUE,
    label TEXT NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 1,
    due REAL NOT NULL DEFAULT 0,
    failures INTEGER NOT NULL DEFAULT 0,
    last_count INTEGER,
    last_error TEXT,
    refresh_after_pause INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS telegram_menu_setup (
    username TEXT NOT NULL,
    chat_id INTEGER NOT NULL,
    version INTEGER NOT NULL DEFAULT 1,
    PRIMARY KEY (username, chat_id)
);
"""

MAIN_KEYBOARD = {
    "keyboard": [
        [{"text": "🔎 Мои поиски"}, {"text": "➕ Добавить поиск"}],
    ],
    "resize_keyboard": True,
    "is_persistent": True,
    "one_time_keyboard": False,
}
MENU_COMMANDS = {
    "menu": "Показать нижнюю панель",
    "searches": "Мои поиски",
    "add": "Добавить поиск",
}


def install_menu(link, db, transport):
    key = (link.username.lower(), link.chat_id)
    if db.execute(
        "SELECT 1 FROM telegram_menu_setup WHERE username = ? AND chat_id = ? AND version = ?",
        (*key, MENU_VERSION),
    ).fetchone():
        return False

    scope = {"type": "chat", "chat_id": link.chat_id}
    existing = telegram(link.token, "getMyCommands", {"scope": scope}, transport=transport)
    commands = [{"command": command, "description": label} for command, label in MENU_COMMANDS.items()]
    commands.extend(entry for entry in existing if entry["command"] not in {*MENU_COMMANDS, "status"})
    if commands != existing:
        telegram(link.token, "setMyCommands", {"scope": scope, "commands": commands[:100]}, transport=transport)
    button = telegram(link.token, "getChatMenuButton", {"chat_id": link.chat_id}, transport=transport)
    if button["type"] == "default":
        telegram(link.token, "setChatMenuButton", {
            "chat_id": link.chat_id, "menu_button": {"type": "commands"},
        }, transport=transport)
    title, keyboard = TelegramSearchMenu(db).home()
    telegram(link.token, "sendMessage", {
        "chat_id": link.chat_id, "text": title, "reply_markup": keyboard, "disable_notification": True,
    }, transport=transport)
    with db:
        db.execute(
            """INSERT INTO telegram_menu_setup (username, chat_id, version) VALUES (?, ?, ?)
               ON CONFLICT(username, chat_id) DO UPDATE SET version = excluded.version""",
            (*key, MENU_VERSION),
        )
    return True


def initialize_searches(db):
    existing = db.execute(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'watch_searches'",
    ).fetchone()
    db.executescript(SEARCHES_SCHEMA)
    if "version" not in {row[1] for row in db.execute("PRAGMA table_info(telegram_menu_setup)")}:
        db.execute("ALTER TABLE telegram_menu_setup ADD COLUMN version INTEGER NOT NULL DEFAULT 1")
    if "refresh_after_pause" not in {row[1] for row in db.execute("PRAGMA table_info(watch_searches)")}:
        db.execute("ALTER TABLE watch_searches ADD COLUMN refresh_after_pause INTEGER NOT NULL DEFAULT 0")
    if not existing:
        with db:
            db.execute(
                "INSERT INTO watch_searches (url, label, enabled) VALUES (?, ?, 0)",
                (DEFAULT_SEARCH, "RX 6800 XT"),
            )
    with db:
        db.execute(
            "UPDATE outbox SET search_url = ? WHERE search_url IS NULL AND sent = 0 AND suppressed_at IS NULL",
            (DEFAULT_SEARCH,),
        )


def clean_search_url(text):
    try:
        url = urlsplit(text.strip())
    except ValueError:
        return None
    if (url.scheme != "https" or url.netloc not in {"avito.ru", "www.avito.ru", "m.avito.ru"}
            or any(character.isspace() for character in text.strip())
            or url.path in {"", "/"} or re.search(r"_\d+/?$", url.path)):
        return None
    return urlunsplit(("https", "www.avito.ru", url.path.rstrip("/"), url.query, ""))


def search_label(url):
    parts = urlsplit(url)
    term = parse_qs(parts.query).get("q", [""])[0].strip()
    if not term:
        slug = unquote(PurePosixPath(parts.path).name)
        term = slug.removeprefix("category-").split("-ASg", 1)[0].replace("-", " ").replace("_", " ")
        term = {"mobile": "Мобильные телефоны", "rx 6800 xt": "RX 6800 XT"}.get(term.lower(), term)
    return " ".join(term.split())[:45] or "Поиск Авито"


def next_active_searches(db, in_progress, limit):
    query = "SELECT id, url, label, due FROM watch_searches WHERE enabled = 1"
    if in_progress:
        placeholders = ", ".join("?" for _ in in_progress)
        query += f" AND id NOT IN ({placeholders})"
    return db.execute(query + " ORDER BY due, id LIMIT ?", (*in_progress, limit)).fetchall()


def watch_counts(db):
    total, running = db.execute("SELECT count(*), coalesce(sum(enabled), 0) FROM watch_searches").fetchone()
    return total, running


def pause_all(db):
    with db:
        db.execute("UPDATE watch_searches SET enabled = 0")


class TelegramSearchMenu:
    def __init__(self, db, chat_id=None):
        self.db = db
        self.chat_id = chat_id
        self.waiting_for = None

    def home(self):
        self.waiting_for = None
        return "Монитор Авито", MAIN_KEYBOARD

    def catalog(self, page=0):
        self.waiting_for = None
        total, running = watch_counts(self.db)
        page = min(page, max(0, (total - 1) // 8))
        rows = self.db.execute(
            "SELECT id, label, enabled FROM watch_searches ORDER BY id LIMIT 8 OFFSET ?", (page * 8,),
        ).fetchall()
        keyboard = [
            [{"text": ("🟢 " if enabled else "⏸ ") + label, "callback_data": f"s:{key}"}]
            for key, label, enabled in rows
        ]
        if total > 8:
            navigation = []
            if page:
                navigation.append({"text": "‹ Назад", "callback_data": f"p:{page - 1}"})
            if (page + 1) * 8 < total:
                navigation.append({"text": "Дальше ›", "callback_data": f"p:{page + 1}"})
            keyboard.append(navigation)
        keyboard.append([{"text": "➕ Добавить поиск", "callback_data": "add"}])
        return f"Мои поиски · {running} из {total} активны", {"inline_keyboard": keyboard}

    def details(self, key):
        row = self.db.execute(
            "SELECT label, enabled, last_count, last_error FROM watch_searches WHERE id = ?", (key,),
        ).fetchone()
        if not row:
            return self.catalog()
        label, enabled, count, error = row
        text = f"{label}\n{'Активен' if enabled else 'На паузе'}"
        if count is not None:
            text += f"\nНа первой странице при последней проверке: {count}"
        if error:
            text += f"\n{error}"
        keyboard = [
            [{"text": "Сменить ссылку", "callback_data": f"edit:{key}"}],
            [{"text": "⏸ Пауза" if enabled else "▶ Продолжить", "callback_data": f"toggle:{key}"}],
            [{"text": "Удалить", "callback_data": f"delete:{key}"}, {"text": "‹ Мои поиски", "callback_data": "p:0"}],
        ]
        return text, {"inline_keyboard": keyboard}

    def ask_url(self, key=0):
        self.waiting_for = key
        text = "Пришли новую ссылку на выдачу Авито." if key else "Пришли ссылку на результаты поиска Авито."
        return text, {"inline_keyboard": [[{"text": "Отмена", "callback_data": "p:0"}]]}

    def save_url(self, text):
        url = clean_search_url(text)
        if not url:
            return "Открой результаты поиска на Авито и скопируй их адрес.", None
        key = self.waiting_for or 0
        label = search_label(url)
        try:
            with self.db:
                if key:
                    changed = self.db.execute(
                        """UPDATE watch_searches SET url = ?, label = ?, due = 0, failures = 0,
                            last_count = NULL, last_error = NULL WHERE id = ?""",
                        (url, label, key),
                    ).rowcount
                    if not changed:
                        return self.catalog()
                else:
                    key = self.db.execute(
                        "INSERT INTO watch_searches (url, label) VALUES (?, ?)", (url, label),
                    ).lastrowid
        except sqlite3.IntegrityError:
            return "Этот поиск уже есть в списке. Пришли другую ссылку или вернись в «Мои поиски».", None
        self.waiting_for = None
        return self.details(key)

    def message(self, text):
        command = text.split(maxsplit=1)[0].split("@", 1)[0] if text else ""
        if command in {"/start", "/menu"}:
            return self.home()
        if command == "/searches" or text == "🔎 Мои поиски":
            return self.catalog()
        if command == "/add" or text == "➕ Добавить поиск":
            return self.ask_url()
        if command == "/status" or text == "📊 Статус":
            self.waiting_for = None
            total, running = watch_counts(self.db)
            minutes, seconds = divmod(INTERVAL, 60)
            interval = f"{minutes} мин." + (f" {seconds} сек." if seconds else "")
            status = f"Активных поисков: {running} из {total}.\nМежду началами проверок одной ссылки — {interval}"
            delivery = self.db.execute(
                """SELECT strftime('%H:%M:%S', detected_at, 'unixepoch', 'localtime'),
                          strftime('%H:%M:%S', sent_at, 'unixepoch', 'localtime')
                   FROM outbox WHERE chat_id = ? AND detected_at IS NOT NULL AND sent_at IS NOT NULL
                   ORDER BY sent_at DESC LIMIT 1""", (self.chat_id,),
            ).fetchone()
            if delivery:
                status += f"\nПоследнее уведомление: найдено в {delivery[0]}, Telegram принял в {delivery[1]}."
            return status, MAIN_KEYBOARD
        if self.waiting_for is not None or text.startswith("https://"):
            return self.save_url(text)
        return "Вставь ссылку на выдачу Авито или открой «Мои поиски».", MAIN_KEYBOARD

    def callback(self, data):
        if data == RESTORE_MENU:
            return self.home()
        if data == "add":
            return self.ask_url()
        match = re.fullmatch(r"(p|s|edit|toggle|delete|confirm):(\d{1,15})", data)
        if not match:
            return self.catalog()
        action, raw_key = match.groups()
        key = int(raw_key)
        self.waiting_for = None
        if action == "p":
            return self.catalog(key)
        if action == "s":
            return self.details(key)
        if action == "edit":
            return self.ask_url(key)
        if action == "toggle":
            with self.db:
                self.db.execute(
                    """UPDATE watch_searches SET enabled = 1 - enabled, due = 0,
                           failures = CASE WHEN enabled = 0 THEN 0 ELSE failures END,
                           last_error = CASE WHEN enabled = 0 THEN NULL ELSE last_error END
                       WHERE id = ?""", (key,),
                )
            return self.details(key)
        if action == "delete":
            return "Удалить поиск?", {"inline_keyboard": [[
                {"text": "Удалить", "callback_data": f"confirm:{key}"},
                {"text": "Отмена", "callback_data": f"s:{key}"},
            ]]}
        with self.db:
            self.db.execute("DELETE FROM watch_searches WHERE id = ?", (key,))
        return self.catalog()


def poll_menu(link, db_path, stop_event, status):
    start_time = int(time.time()) - 3
    offset = 0
    install_retry_at = 0
    with closing(sqlite3.connect(db_path)) as db:
        menu = TelegramSearchMenu(db, link.chat_id)
        while not stop_event.is_set():
            try:
                with TelegramTransport() as transport:
                    while not stop_event.is_set():
                        if time.monotonic() >= install_retry_at:
                            try:
                                install_menu(link, db, transport)
                            except TelegramError as error:
                                status(f"Настройка панели Telegram: {error}")
                                install_retry_at = time.monotonic() + max(60, error.retry_after)
                            else:
                                install_retry_at = float("inf")
                        updates = telegram(link.token, "getUpdates", {
                            "offset": offset, "timeout": 4, "allowed_updates": ["message", "callback_query"],
                        }, transport=transport)
                        for update in updates:
                            if stop_event.is_set():
                                return
                            offset = max(offset, update["update_id"] + 1)
                            query = update.get("callback_query")
                            message = query.get("message", {}) if query else update.get("message", {})
                            chat = message.get("chat", {})
                            if chat.get("type") != "private" or chat.get("id") != link.chat_id:
                                continue
                            if query:
                                if query.get("from", {}).get("id") != link.chat_id:
                                    continue
                                telegram(link.token, "answerCallbackQuery", {"callback_query_id": query["id"]},
                                         transport=transport)
                                data = query.get("data", "")
                                description = re.fullmatch(r"desc:(\d{1,20})", data)
                                if description:
                                    send_description(link, db, description[1], transport)
                                    continue
                                reply, keyboard = menu.callback(data)
                            else:
                                if message.get("date", 0) < start_time or "text" not in message:
                                    continue
                                reply, keyboard = menu.message(message["text"].strip())
                            fields = {"chat_id": link.chat_id, "text": reply}
                            if keyboard:
                                fields["reply_markup"] = keyboard
                            if query and "message_id" in message and keyboard and "inline_keyboard" in keyboard:
                                try:
                                    telegram(link.token, "editMessageText", {
                                        **fields, "message_id": message["message_id"],
                                    }, transport=transport)
                                except TelegramError as error:
                                    if error.code != 400:
                                        raise
                            else:
                                telegram(link.token, "sendMessage", fields, transport=transport)
            except TelegramError as error:
                status(f"Связь с меню Telegram: {error}")
                stop_event.wait(max(5, error.retry_after))
            except sqlite3.Error:
                status("Меню Telegram не смогло открыть базу поисков.")
                stop_event.wait(5)


def send_description(link, db, listing_id, transport):
    row = db.execute(
        "SELECT listing_data FROM outbox WHERE chat_id = ? AND listing_id = ? AND sent = 1",
        (link.chat_id, listing_id),
    ).fetchone()
    description = (json.loads(row[0]).get("description") if row and row[0] else None)
    remaining = plain_listing_description(description) or "Описание объявления недоступно."
    while remaining:
        page = telegram_prefix(remaining, 4096)
        telegram(link.token, "sendMessage", {
            "chat_id": link.chat_id, "text": page, "disable_notification": True,
            "link_preview_options": {"is_disabled": True},
        }, transport=transport)
        remaining = remaining[len(page):]
