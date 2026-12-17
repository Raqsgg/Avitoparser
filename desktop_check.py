import msvcrt
import os
import queue
import sqlite3
import sys
import threading
import time
import tkinter as tk
import webbrowser
from contextlib import closing
from dataclasses import dataclass
from pathlib import Path
from tkinter import messagebox, simpledialog, ttk

from avito_monitor import (
    AVITO_REFUSALS, AvitoCooldown, AvitoRateLimit, MonitorBrowser, SourceError, TelegramError,
    enrich_pending, find_zen, initialize_db,
    queue_listings,
    read_avito, remember_listings, send_pending,
)
from desktop_telegram import load_link, pair_bot, save_link, send_test
from search_controls import INTERVAL, initialize_searches, next_active_searches, pause_all, poll_menu, watch_counts


PARALLEL_CHECKS = 2
LONG_PAUSE = 2.5 * 60 * 60
ACTIVITY_INTERVAL = 30

CHECKS_SCHEMA = """
CREATE TABLE IF NOT EXISTS checks (
    started_at REAL NOT NULL,
    finished_at REAL NOT NULL,
    card_count INTEGER,
    new_count INTEGER,
    baseline INTEGER NOT NULL,
    error TEXT
);
CREATE TABLE IF NOT EXISTS monitor_activity (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
    last_active REAL NOT NULL
);
CREATE TABLE IF NOT EXISTS avito_retry_state (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
    retry_until REAL NOT NULL
);
"""


@dataclass
class CheckResult:
    started_at: float
    finished_at: float
    card_count: int | None = None
    new_count: int | None = None
    baseline: bool = False
    example: str = ""
    error: str | None = None
    retry_after: int = 0
    label: str = ""
    discarded: bool = False
    resumed: bool = False


def record_activity(db, now, retry_until=0):
    db.execute(
        """INSERT INTO monitor_activity VALUES (1, ?)
           ON CONFLICT(singleton) DO UPDATE SET last_active = excluded.last_active""",
        (now,),
    )
    if retry_until:
        db.execute(
            """INSERT INTO avito_retry_state VALUES (1, ?)
               ON CONFLICT(singleton) DO UPDATE SET
                   retry_until = max(avito_retry_state.retry_until, excluded.retry_until)""",
            (retry_until,),
        )


def begin_monitor_run(db, now):
    previous = db.execute("SELECT last_active FROM monitor_activity WHERE singleton = 1").fetchone()
    last_active = previous[0] if previous else db.execute("SELECT max(finished_at) FROM checks").fetchone()[0]
    legacy_retry = db.execute(
        "SELECT coalesce(max(due), 0) FROM watch_searches WHERE enabled = 1 AND last_error IN (?, ?)",
        tuple(AVITO_REFUSALS.values()),
    ).fetchone()[0]
    persisted = db.execute("SELECT retry_until FROM avito_retry_state WHERE singleton = 1").fetchone()
    retry_until = max(persisted[0] if persisted else 0, legacy_retry)
    with db:
        if last_active is not None and now - last_active >= LONG_PAUSE:
            db.execute("UPDATE watch_searches SET refresh_after_pause = 1")
            db.execute("UPDATE outbox SET suppressed_at = ? WHERE sent = 0 AND suppressed_at IS NULL", (now,))
        record_activity(db, now, retry_until)
    return retry_until


def check_once(zen_path, db_path, search, link=None, *, on_new=None, browser=None):
    started_at = time.time()

    def record_listings(listings):
        result = record_check(db_path, search, link, started_at, listings)
        if result.new_count and link and on_new:
            on_new()
        return result

    try:
        if browser:
            with browser.tab() as zen:
                listings = zen.get_listings(search[1])
            return record_listings(listings)
        return read_avito(zen_path, search[1], cache_dir=db_path.parent / "zen-cache", on_listings=record_listings)
    except SourceError as error:
        return record_check(db_path, search, link, started_at, None, error)


def record_check(db_path, search, link, started_at, listings, error=None):
    key, url, label, _ = search
    with closing(sqlite3.connect(db_path)) as db, db:
        db.execute("BEGIN IMMEDIATE")
        current = db.execute(
            """SELECT failures, refresh_after_pause, last_error
               FROM watch_searches WHERE id = ? AND url = ? AND enabled = 1""",
            (key, url),
        ).fetchone()
        if current is None:
            return CheckResult(started_at, time.time(), label=label, discarded=True)
        failures = 0
        delay = INTERVAL
        last_error = None
        if listings is not None:
            resumed = bool(current[1])
            baseline, new_listings = remember_listings(db, url, listings, refresh_baseline=resumed)
            if resumed:
                db.execute("UPDATE watch_searches SET refresh_after_pause = 0 WHERE id = ?", (key,))
            if link:
                queue_listings(db, new_listings, link.chat_id, search_url=url, search_label=label)
            sample = next(iter(new_listings or listings), None)
            example = f"{sample['title']}  ·  {sample['price']}" if sample else ""
            result = CheckResult(started_at, time.time(), len(listings), len(new_listings), baseline, example,
                                 resumed=resumed)
        else:
            result = CheckResult(started_at, time.time(), error=str(error), retry_after=error.retry_after)
            if isinstance(error, AvitoCooldown):
                failures = current[0]
                last_error = current[2]
            else:
                failures = current[0] + 1
                last_error = str(error)
            delay = max(result.retry_after, min(900, INTERVAL * 2 ** min(failures, 3)))
            if isinstance(error, AvitoRateLimit):
                record_activity(db, result.finished_at, result.finished_at + result.retry_after)
                result.error += " Следующая попытка по расписанию."
        next_due = (result.started_at if listings is not None else result.finished_at) + delay
        db.execute(
            """UPDATE watch_searches SET due = ?, failures = ?, last_count = ?, last_error = ?
               WHERE id = ?""",
            (next_due, failures, result.card_count, last_error, key),
        )
        db.execute(
            "INSERT INTO checks VALUES (?, ?, ?, ?, ?, ?)",
            (result.started_at, result.finished_at, result.card_count, result.new_count, result.baseline, result.error),
        )
    result.label = label
    return result


class MonitorWindow:
    def __init__(self, root, zen_path, db_path, retry_until=0):
        self.root = root
        self.zen_path = zen_path
        self.db_path = db_path
        self.browser = MonitorBrowser(zen_path, db_path.parent / "zen-cache" / "monitor", retry_until)
        self.startup_ready_at = time.time() + INTERVAL
        self.link_path = db_path.with_name("telegram.dat")
        self.results = queue.SimpleQueue()
        self.telegram_events = queue.SimpleQueue()
        self.stop_event = threading.Event()
        self.telegram_busy = False
        self.pairing_url = None
        self.checks_in_progress = {}
        self.closing = False
        self.next_state_read = 0.0
        self.next_activity_at = time.monotonic() + ACTIVITY_INTERVAL
        self.saved_source_retry = retry_until
        self.menu_thread = None
        self.menu_stop = None
        self.delivery_busy = False
        self.delivery_wake_pending = False
        self.next_delivery_at = 0.0
        self.delivery_retry_at = 0.0
        self.enrichment_busy = False
        self.next_enrichment_at = 0.0

        root.title("Монитор Авито")
        root.geometry("735x510")
        root.minsize(620, 435)
        root.protocol("WM_DELETE_WINDOW", self.close)

        panel = ttk.Frame(root, padding=22)
        panel.pack(fill="both", expand=True)
        ttk.Label(panel, text="Монитор Авито", font=("Segoe UI", 19, "bold")).pack(anchor="w")
        ttk.Label(panel, text="Управление поисками в Telegram").pack(anchor="w", pady=(3, 18))
        top = ttk.Frame(panel)
        top.pack(fill="x")
        self.status = tk.StringVar(value="Подготовка к проверке")
        ttk.Label(top, textvariable=self.status, font=("Segoe UI", 11, "bold")).pack(side="left")
        self.pause_button = ttk.Button(top, text="Пауза всех", command=self.pause_searches)
        self.pause_button.pack(side="right")

        self.example = tk.StringVar()
        ttk.Label(panel, textvariable=self.example, wraplength=530).pack(anchor="w", pady=(8, 12))

        self.history = ttk.Treeview(panel, columns=("time", "outcome"), show="headings", height=7)
        self.history.heading("time", text="Время")
        self.history.heading("outcome", text="Результат проверки", anchor="w")
        self.history.column("time", width=82, stretch=False, anchor="center")
        self.history.column("outcome", width=500, minwidth=360)
        self.history.pack(fill="both", expand=True)
        ttk.Label(panel, text="Сверни окно, чтобы проверки продолжались в фоне.").pack(anchor="w", pady=(12, 0))

        credentials = ttk.Frame(panel)
        credentials.pack(fill="x", pady=(16, 0))
        self.telegram_status = tk.StringVar(value="Уведомления в Telegram")
        self.link = None
        try:
            self.link = load_link(self.link_path)
        except (OSError, ValueError, TypeError):
            self.telegram_status.set("Подключи Telegram заново.")
        if self.link:
            self.telegram_status.set(f"Бот @{self.link.username} подключён")
        ttk.Label(credentials, textvariable=self.telegram_status, wraplength=480).pack(anchor="w")
        controls = ttk.Frame(credentials)
        controls.pack(anchor="w", pady=(5, 0))
        self.connect_button = ttk.Button(controls, text="Подключить Telegram", command=self.configure_telegram)
        self.connect_button.pack(side="left")
        self.telegram_button = ttk.Button(controls, command=self.telegram_action)
        self.telegram_button.pack(side="left", padx=(8, 0))
        self.menu_button = ttk.Button(controls, text="Открыть управление", command=self.open_menu)
        self.menu_button.pack(side="left")
        self.update_telegram_buttons()

        self.start_menu()
        root.after(100, self.tick)

    def start_check(self, search):
        self.checks_in_progress[search[0]] = search[2]
        self.show_running_checks()
        threading.Thread(target=self.worker, args=(search, self.link), name="avito-check").start()

    def show_running_checks(self):
        labels = self.checks_in_progress.values()
        if len(labels) == 1:
            self.status.set(f"Проверяю {next(iter(labels))} в фоновом Zen…")
        else:
            self.status.set(f"Проверяю параллельно: {len(labels)} поиска…")

    def worker(self, search, link):
        try:
            result = check_once(
                self.zen_path, self.db_path, search, link,
                on_new=lambda: self.telegram_events.put(("alerts_pending", None)), browser=self.browser,
            )
        except (OSError, sqlite3.Error) as error:
            now = time.time()
            result = CheckResult(now, now, label=search[2], error=f"Ошибка локального файла: {error}")
        except Exception as error:
            now = time.time()
            result = CheckResult(now, now, label=search[2], error=f"Проверка прервалась: {type(error).__name__}.")
        self.results.put((search[0], result))

    def deliver(self, link):
        sent = 0
        error = None
        try:
            with closing(sqlite3.connect(self.db_path)) as db:
                sent = send_pending(
                    db, link.token, link.chat_id,
                    should_stop=lambda: self.stop_event.is_set() or self.link != link,
                    active_only=True, browser=self.browser,
                )
        except TelegramError as exc:
            error = exc
        except (OSError, sqlite3.Error):
            error = TelegramError("Не удалось открыть очередь уведомлений.")
        finally:
            self.telegram_events.put(("delivery", (link, sent, error)))

    def enrich(self, link):
        delay = 8
        try:
            with closing(sqlite3.connect(self.db_path)) as db:
                delay = max(delay, enrich_pending(
                    db, self.zen_path, self.db_path.parent / "zen-cache", link.token, link.chat_id,
                    should_stop=lambda: self.stop_event.is_set() or self.link != link, browser=self.browser,
                ))
        except (SourceError, TelegramError) as error:
            delay = max(60, error.retry_after)
        except (OSError, sqlite3.Error):
            delay = 60
        finally:
            self.telegram_events.put(("enrichment", delay))

    def update_telegram_buttons(self):
        state = "disabled" if self.telegram_busy or self.closing else "normal"
        self.connect_button.configure(state=state, text="Сменить бота" if self.link else "Подключить Telegram")
        enabled = not self.closing and (self.pairing_url or (self.link and not self.telegram_busy))
        label = "Открыть бота" if self.pairing_url else "Тестовое сообщение"
        self.telegram_button.configure(state="normal" if enabled else "disabled", text=label)
        self.menu_button.configure(state="normal" if self.link and not self.closing else "disabled")

    def configure_telegram(self):
        token = simpledialog.askstring("Подключить Telegram", "Вставь токен своего бота.", show="*", parent=self.root)
        if not token:
            return
        self.telegram_busy = True
        if self.menu_stop:
            self.menu_stop.set()
        self.telegram_status.set("Проверяю токен…")
        self.update_telegram_buttons()
        threading.Thread(target=self.connect_worker, args=(token,), name="telegram-setup").start()

    def connect_worker(self, token):
        try:
            if self.menu_thread:
                self.menu_thread.join()
            link = pair_bot(
                token, lambda url: self.telegram_events.put(("open", url)), self.stop_event,
            )
            if link and not self.stop_event.is_set():
                save_link(self.link_path, link)
                self.telegram_events.put(("linked", link))
                send_test(link)
                self.telegram_events.put(("status", "Telegram подтвердил отправку тестового сообщения."))
            elif not self.stop_event.is_set():
                self.telegram_events.put(("status", "Время подключения истекло. Попробуй ещё раз."))
        except TelegramError as error:
            self.telegram_events.put(("status", str(error)))
        except (OSError, ValueError):
            self.telegram_events.put(("status", "Не удалось сохранить подключение в Windows."))
        finally:
            self.telegram_events.put(("finished", None))

    def telegram_action(self):
        if self.pairing_url:
            webbrowser.open(self.pairing_url)
        elif self.link:
            self.telegram_busy = True
            self.telegram_status.set("Отправляю тестовое сообщение…")
            self.update_telegram_buttons()
            threading.Thread(target=self.test_worker, args=(self.link,), name="telegram-test").start()

    def test_worker(self, link):
        try:
            send_test(link)
            self.telegram_events.put(("status", "Telegram подтвердил отправку тестового сообщения."))
        except TelegramError as error:
            self.telegram_events.put(("status", str(error)))
        finally:
            self.telegram_events.put(("finished", None))

    def read_telegram_events(self):
        while True:
            try:
                event, value = self.telegram_events.get_nowait()
            except queue.Empty:
                return
            if event == "open":
                self.pairing_url = value
                self.telegram_status.set("Нажми «Открыть бота», затем «Запустить» в Telegram.")
            elif event == "linked":
                self.link = value
                self.pairing_url = None
                self.delivery_retry_at = 0.0
                self.next_delivery_at = 0.0
                self.telegram_status.set(f"Бот @{self.link.username} подключён")
            elif event == "alerts_pending":
                self.next_delivery_at = 0.0
                self.delivery_wake_pending = self.delivery_busy
            elif event == "delivery":
                link, sent, error = value
                self.delivery_busy = False
                if link == self.link:
                    self.next_delivery_at = 0.0 if self.delivery_wake_pending else time.monotonic() + 5
                    if error:
                        self.delivery_retry_at = time.monotonic() + max(error.retry_after, 15)
                        self.telegram_status.set(f"{error} Сообщения в очереди.")
                    elif sent:
                        self.telegram_status.set(f"Уведомления доставлены в Telegram: {sent}")
                self.delivery_wake_pending = False
            elif event == "enrichment":
                self.enrichment_busy = False
                self.next_enrichment_at = time.monotonic() + value
            elif event == "finished":
                self.telegram_busy = False
                self.pairing_url = None
                self.start_menu()
            else:
                self.telegram_status.set(value)
            self.update_telegram_buttons()

    def open_menu(self):
        if self.link:
            webbrowser.open(f"https://t.me/{self.link.username}?start=menu")

    def start_menu(self):
        if not self.link or self.closing or (self.menu_thread and self.menu_thread.is_alive()):
            return
        self.menu_stop = threading.Event()
        self.menu_thread = threading.Thread(
            target=poll_menu, args=(self.link, self.db_path, self.menu_stop,
                                   lambda message: self.telegram_events.put(("status", message))),
            name="telegram-menu", daemon=True,
        )
        self.menu_thread.start()

    def record_result(self, result):
        if result.retry_after:
            self.browser.pacer.hold_until(result.finished_at + result.retry_after)
        if result.discarded:
            return
        duration = round(result.finished_at - result.started_at)
        if result.error:
            summary = result.error
        else:
            summary = f"На первой странице: {result.card_count}  ·  {duration} сек."
            if result.resumed:
                summary += "  ·  Выдача сохранена после простоя"
            elif result.baseline:
                summary += "  ·  Первая выдача сохранена"
            else:
                summary += f"  ·  Новых: {result.new_count}"
            if result.example:
                self.example.set(result.example)
        finished = time.strftime("%H:%M:%S", time.localtime(result.finished_at))
        self.history.insert("", 0, values=(finished, f"{result.label} · {summary}"))
        rows = self.history.get_children()
        if len(rows) > 40:
            self.history.delete(rows[-1])
    def tick(self):
        self.read_telegram_events()
        while True:
            try:
                search_id, result = self.results.get_nowait()
            except queue.Empty:
                break
            self.checks_in_progress.pop(search_id, None)
            self.record_result(result)

        if self.closing and not (
            self.checks_in_progress or self.telegram_busy or self.delivery_busy or self.enrichment_busy
        ):
            self.save_activity()
            self.root.destroy()
            return
        if not self.closing and (time.monotonic() >= self.next_activity_at
                                 or self.browser.pacer.retry_until > self.saved_source_retry):
            self.next_activity_at = time.monotonic() + (ACTIVITY_INTERVAL if self.save_activity() else 1)
        source_ready = time.time() >= max(self.startup_ready_at, self.browser.pacer.retry_until)
        if (self.link and not self.closing and source_ready and not self.delivery_busy
                and time.monotonic() >= max(self.next_delivery_at, self.delivery_retry_at)):
            self.delivery_busy = True
            threading.Thread(target=self.deliver, args=(self.link,), name="telegram-delivery").start()
        if (self.link and not self.closing and not self.enrichment_busy
                and time.monotonic() >= self.next_enrichment_at and source_ready):
            self.enrichment_busy = True
            threading.Thread(target=self.enrich, args=(self.link,), name="telegram-enrichment").start()
        if (len(self.checks_in_progress) < PARALLEL_CHECKS and not self.closing
                and time.monotonic() >= self.next_state_read):
            self.next_state_read = time.monotonic() + 1
            self.schedule_check()
        self.root.after(200, self.tick)

    def save_activity(self):
        retry_until = self.browser.pacer.retry_until
        try:
            with closing(sqlite3.connect(self.db_path, timeout=0.25)) as db, db:
                record_activity(db, time.time(), retry_until)
        except sqlite3.Error:
            return False
        self.saved_source_retry = retry_until
        return True

    def schedule_check(self):
        slots = PARALLEL_CHECKS - len(self.checks_in_progress)
        try:
            with closing(sqlite3.connect(self.db_path, timeout=0.25)) as db:
                searches = next_active_searches(db, self.checks_in_progress, slots)
                _, active = watch_counts(db)
        except sqlite3.Error:
            self.status.set("Ожидаю доступ к базе…")
            return
        self.pause_button.configure(state="normal" if active else "disabled")
        now = time.time()
        ready_at = max(self.startup_ready_at, self.browser.pacer.retry_until)
        for search in searches:
            if max(search[3], ready_at) > now:
                break
            self.start_check(search)
        if self.checks_in_progress:
            self.show_running_checks()
        elif not searches:
            self.status.set("Нет активных поисков")
        else:
            remaining = max(searches[0][3], ready_at) - now
            minutes, seconds = divmod(int(remaining + 0.99), 60)
            self.status.set(f"Активных: {active} · следующая проверка через {minutes}:{seconds:02d}")

    def pause_searches(self):
        with closing(sqlite3.connect(self.db_path)) as db:
            pause_all(db)
        self.status.set("Все поиски на паузе")

    def close(self):
        self.closing = True
        self.stop_event.set()
        if self.menu_stop:
            self.menu_stop.set()
        self.pause_button.configure(state="disabled")
        self.update_telegram_buttons()
        if self.checks_in_progress:
            self.status.set("Завершаю текущие проверки…")


def main():
    root = tk.Tk()
    root.withdraw()
    try:
        zen_path = find_zen(None)
        if zen_path is None:
            messagebox.showerror("Авито", "Установленный Zen Browser не найден.", parent=root)
            return
        app_dir = Path(sys.executable if getattr(sys, "frozen", False) else __file__).resolve().parent
        data_dir = Path(os.environ.get("AVITO_MONITOR_DATA_DIR", app_dir / "data"))
        data_dir.mkdir(parents=True, exist_ok=True)
        db_path = data_dir / "validation.sqlite3"
        with (data_dir / "validation.lock").open("a+b") as lock:
            try:
                msvcrt.locking(lock.fileno(), msvcrt.LK_NBLCK, 1)
            except OSError:
                messagebox.showinfo("Авито", "Окно проверки уже открыто.", parent=root)
                return
            with closing(sqlite3.connect(db_path)) as db:
                initialize_db(db)
                initialize_searches(db)
                db.executescript(CHECKS_SCHEMA)
                retry_until = begin_monitor_run(db, time.time())
            MonitorWindow(root, zen_path, db_path, retry_until)
            root.deiconify()
            root.mainloop()
    except (OSError, sqlite3.Error) as error:
        messagebox.showerror("Авито", f"Не удалось открыть файлы проверки.\n{error}", parent=root)


if __name__ == "__main__":
    main()
