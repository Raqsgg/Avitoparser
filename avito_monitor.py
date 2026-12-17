import argparse
import getpass
import http.client
import json
import msvcrt
import os
import re
import secrets
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing, contextmanager
from email.utils import parsedate_to_datetime
from html import escape
from html.parser import HTMLParser
from io import BytesIO
from pathlib import Path
from urllib.error import HTTPError, URLError
from urllib.parse import urlsplit
from urllib.request import Request, urlopen

from PIL import Image, ImageOps

try:
    from websocket import WebSocketException, WebSocketTimeoutException, create_connection
except ImportError:
    sys.exit("Установите зависимость: python -m pip install -r requirements.txt")


ROOT = Path(__file__).resolve().parent
DEFAULT_SEARCH = (
    "https://www.avito.ru/all/tovary_dlya_kompyutera/komplektuyuschie/"
    "videokarty-ASgBAgICAkTGB~pm7gmmZw/category-rx-6800-xt?cd=1&s=104"
)
AVITO_HOSTS = {"www.avito.ru", "avito.ru"}
PHOTO_TYPES = {"image/jpeg": "jpg", "image/png": "png", "image/webp": "webp"}
MAX_PHOTO_BYTES = 10_000_000
PHOTO_TILE_SIZE = 416
COLLAGE_GAP = 6
COLLAGE_SIZE = 2 * PHOTO_TILE_SIZE + COLLAGE_GAP
RESTORE_MENU = "menu:home"
AVITO_RATE_MESSAGE = "Авито временно ограничил частоту проверок."
AVITO_REFUSALS = {
    429: AVITO_RATE_MESSAGE,
    439: "Авито отклонил загрузку страницы (HTTP 439).",
}
AVITO_NAVIGATION_GAP = 2
AVITO_MINIMUM_COOLDOWN = 120
CARDS_SCRIPT = r"""
JSON.stringify((() => {
    const cards = [...document.querySelectorAll('[data-marker="item"]')];
    const entries = [];
    const slideMarker = 'slider-image/image-';
    const isPhoto = src => {
        try {
            const candidate = new URL(src);
            return candidate.protocol === 'https:' &&
                (candidate.hostname === 'img.avito.st' || candidate.hostname.endsWith('.img.avito.st')) &&
                candidate.pathname.startsWith('/image/');
        } catch {
            return false;
        }
    };
    for (const card of cards) {
        const heading = card.querySelector('[data-marker="item-title"]');
        const anchor = heading?.closest('a[href]') ?? heading?.querySelector('a[href]');
        if (!anchor || !heading.textContent.trim()) continue;
        const url = new URL(anchor.href);
        const id = url.pathname.match(/_(\d+)\/?$/)?.[1];
        if (url.protocol !== 'https:' ||
            !['www.avito.ru', 'avito.ru'].includes(url.hostname) || !id) continue;

        const priceMarker = card.querySelector('[data-marker="item-price"]');
        const price = card.querySelector('meta[itemprop="price"]')?.content;
        const visiblePrice = priceMarker?.textContent?.replace(/\s+/gu, ' ').trim();
        const formattedPrice = /^\d+$/.test(price ?? '') && Number(price) > 0
            ? Number(price).toLocaleString('ru-RU') + ' ₽'
            : visiblePrice || 'Цена не указана';
        const photos = [...new Set([...card.querySelectorAll('[data-marker^="slider-image/image-https://"]')]
            .map(slide => slide.getAttribute('data-marker').slice(slideMarker.length))
            .filter(isPhoto))].slice(0, 4);
        if (!photos.length) {
            const firstPhoto = [...card.querySelectorAll('img')].flatMap(img => [
                img.currentSrc, img.getAttribute('src'), img.getAttribute('data-src'),
                (img.getAttribute('srcset') || img.getAttribute('data-srcset') || '')
                    .split(',')[0].trim().split(/\s+/)[0],
            ]).find(isPhoto);
            if (firstPhoto) photos.push(firstPhoto);
        }
        url.search = '';
        url.hash = '';
        const text = selector => card.querySelector(selector)?.textContent?.trim() ?? '';
        entries.push({
            id,
            title: heading.textContent.replace(/\s+/gu, ' ').trim().slice(0, 250),
            price: formattedPrice.slice(0, 100),
            url: url.href,
            photo_url: photos[0] ?? null,
            photo_urls: photos,
            location: text('[data-marker="item-location"] p') || text('[data-marker="item-location"]'),
            rating: text('[data-marker="seller-rating/score"],[data-marker="seller-info/score"]'),
            reviews: text('[data-marker="seller-info/summary"]'),
            description: text('[data-marker="item-description"]'),
        });
    }

    const headings = [...document.querySelectorAll('h1,h2,h3,[data-marker*="empty"]')];
    const empty = headings.some(node =>
        /^(ничего не найдено|по вашему запросу ничего не найдено|объявлений не найдено|нет объявлений)[.!]?$/iu
            .test(node.textContent.trim()));
    return {
        entries, empty, loaded: document.readyState !== 'loading',
        cardCount: cards.length,
    };
})())
"""

DETAILS_SCRIPT = r"""
JSON.stringify((() => {
    const text = selector => document.querySelector(selector)?.innerText?.trim() ?? '';
    const seller = document.querySelector('[data-marker="item-view/seller-info"],[data-marker="sellerInfo"]');
    const params = document.querySelector('[data-marker="item-view/item-params"]');
    const view = window.__staticRouterHydrationData?.loaderData?.['catalog-or-main-or-item']?.buyerItem;
    const item = view?.item;
    const gallery = view?.galleryInfo?.media ?? view?.itemCardRedesign?.gallery?.media;
    const galleryPhotos = [...new Set((Array.isArray(gallery) ? gallery : [])
        .filter(media => media && !media.isVideo)
        .map(media => media.urls?.['1280x960'] || media.urls?.['640x480'])
        .filter(Boolean))].slice(0, 4);
    const condition = [...(params?.querySelectorAll('li') ?? [])]
        .map(row => row.textContent.trim().match(/^Состояние\s*:\s*(.+)$/iu)?.[1])
        .find(Boolean) || params?.innerText.match(/(?:^|\n)Состояние[ \t]*:\s*([^\n]+)/iu)?.[1] ||
        (view?.paramsBlock?.items ?? view?.paramsDto?.items ?? [])
            .find(row => row?.title?.trim() === 'Состояние')?.description || '';
    const closedCount = view?.publicProfile?.closedItemsCount;
    const completed = seller?.innerText.match(/\b\d[\d \u00a0\u202f]*\s+(?:заверш[её]нн\p{L}*|проданн\p{L}*)\s+объявлени\p{L}*/iu)?.[0] ||
        (Number.isInteger(closedCount) && closedCount >= 0 ? `Завершённые объявления · ${closedCount}` : '');
    const score = view?.rating?.scoreFloat;
    const reviewCount = view?.rating?.activeReviewsCount;
    const forms = {one: 'отзыв', few: 'отзыва', many: 'отзывов', other: 'отзывов'};
    const sellerName = [text('[data-marker="seller-info/name"]'), text('[data-marker="seller-link/link"]'),
        view?.seller?.name].find(name => typeof name === 'string' && name.trim() &&
            !/^(?:пользователь|продавец|частное лицо)$/iu.test(name.trim()));
    return {
        id: location.pathname.match(/_(\d+)\/?$/)?.[1],
        ready: Boolean(text('[data-marker="item-view/title-info"]')) &&
            (Boolean(item) || document.readyState === 'complete'),
        structured: Boolean(item),
        condition,
        seller: sellerName?.trim(),
        rating: seller?.querySelector('meta[itemprop="ratingValue"]')?.content?.replace('.', ',') ||
            (typeof score === 'number' && score > 0 ? score.toFixed(1).replace('.', ',') : ''),
        reviews: text('[data-marker="rating-caption/rating"],[data-marker="seller-info/summary"]') ||
            (Number.isInteger(reviewCount) ? `${reviewCount} ${forms[new Intl.PluralRules('ru').select(reviewCount)]}` : ''),
        location: item?.location?.name || text('[itemprop="addressLocality"]'),
        description: (typeof item?.description === 'string' ? item.description.trim() : '') ||
            text('[data-marker="item-view/item-description"]'),
        completed,
        gallery_photos: galleryPhotos,
    };
})())
"""

SCHEMA = """
CREATE TABLE IF NOT EXISTS searches (url TEXT PRIMARY KEY);
CREATE TABLE IF NOT EXISTS seen (
    search_url TEXT NOT NULL, listing_id TEXT NOT NULL,
    PRIMARY KEY (search_url, listing_id)
);
CREATE TABLE IF NOT EXISTS outbox (
    row_id INTEGER PRIMARY KEY,
    chat_id INTEGER NOT NULL,
    listing_id TEXT NOT NULL,
    message TEXT NOT NULL,
    sent INTEGER NOT NULL DEFAULT 0,
    search_url TEXT,
    listing_url TEXT,
    photo_url TEXT,
    photo_urls TEXT,
    listing_data TEXT,
    suppressed_at REAL,
    notice_retry_at REAL,
    detected_at REAL,
    sent_at REAL,
    telegram_message_id INTEGER,
    telegram_has_photo INTEGER,
    detail_due REAL,
    detail_attempts INTEGER NOT NULL DEFAULT 0,
    UNIQUE (chat_id, listing_id)
);
"""


class SourceError(Exception):
    def __init__(self, message, retry_after=0):
        super().__init__(message)
        self.retry_after = retry_after


class ZenConnectionError(SourceError):
    pass


class AvitoRateLimit(SourceError):
    pass


class AvitoCooldown(AvitoRateLimit):
    pass


class AvitoPacer:
    def __init__(self, retry_until=0):
        self.lock = threading.Lock()
        self.navigation_lock = threading.Lock()
        self.retry_until = retry_until
        self.next_navigation = 0.0

    def hold_until(self, deadline):
        with self.lock:
            self.retry_until = max(self.retry_until, deadline)

    def check_pause(self):
        pause = self.retry_until - time.time()
        if pause > 0:
            raise AvitoCooldown(AVITO_RATE_MESSAGE, max(1, int(pause + 0.999)))

    def wait(self):
        while True:
            with self.lock:
                self.check_pause()
                delay = self.next_navigation - time.monotonic()
            if delay <= 0:
                return
            time.sleep(delay)

    def navigation_started(self):
        with self.lock:
            self.check_pause()
            self.next_navigation = time.monotonic() + AVITO_NAVIGATION_GAP


class TelegramError(Exception):
    def __init__(self, message, retry_after=0, code=None):
        super().__init__(message)
        self.retry_after = retry_after
        self.code = code


class TelegramTransport:
    def __init__(self):
        self.direct = http.client.HTTPSConnection("api.telegram.org", timeout=5)
        self.use_proxy = False

    def __enter__(self):
        return self

    def __exit__(self, *_):
        self.direct.close()

    def request(self, path, body, content_type="application/json"):
        headers = {"Content-Type": content_type}
        if not self.use_proxy and self.direct.sock is None:
            try:
                self.direct.connect()
                self.direct.sock.settimeout(15)
            except OSError:
                # The request has not been sent, so a connection through Windows is safe.
                self.direct.close()
                self.use_proxy = True
        if not self.use_proxy:
            self.direct.request("POST", path, body, headers)
            response = self.direct.getresponse()
            return response.status, json.loads(response.read())

        request = Request(f"https://api.telegram.org{path}", body, headers=headers)
        try:
            with urlopen(request, timeout=15) as response:
                return response.status, json.load(response)
        except HTTPError as error:
            try:
                return error.code, json.load(error)
            except ValueError:
                raise TelegramError(f"Telegram вернул HTTP {error.code}.") from None
            finally:
                error.close()


class ZenSession:
    def __init__(self, socket, pacer=None):
        self.socket = socket
        self.command_id = 0
        self.lock = threading.RLock()
        self.navigation_lock = pacer.navigation_lock if pacer else threading.Lock()
        self.pacer = pacer
        self.tabs = {}
        self.broken = False

    def new_tab(self):
        with self.lock:
            if not self.tabs:
                session = self.call("session.new", {"capabilities": {}})
                if not session["capabilities"].get("moz:headless"):
                    raise ZenConnectionError("Zen не запустился без окна.")
                context = self.call("browsingContext.getTree")["contexts"][0]["context"]
                self.call("session.subscribe", {"events": ["network.responseStarted"]})
            else:
                context = self.call("browsingContext.create", {
                    "type": "tab", "background": True, "referenceContext": next(iter(self.tabs)),
                })["context"]
            tab = ZenTab(self, context)
            self.tabs[context] = tab
            return tab

    def call(self, method, params=None):
        with self.lock:
            if self.broken:
                raise ZenConnectionError("Потеряно локальное соединение с Zen.")
            self.command_id += 1
            command_id = self.command_id
            navigation = method in {"browsingContext.navigate", "browsingContext.reload"}
            timeout = 20 if navigation else (1 if method == "browser.close" else None)
            previous_timeout = self.socket.gettimeout() if timeout is not None else None
            deadline = time.monotonic() + timeout if timeout is not None else None
            if timeout is not None:
                self.socket.settimeout(min(timeout, 10))
            try:
                self.socket.send(json.dumps({"id": command_id, "method": method, "params": params or {}}))
                while True:
                    if deadline is not None:
                        remaining = deadline - time.monotonic()
                        if remaining <= 0:
                            raise WebSocketTimeoutException()
                        self.socket.settimeout(remaining)
                    response = json.loads(self.socket.recv())
                    if response.get("method") == "network.responseStarted":
                        event = response["params"]
                        tab = self.tabs.get(event.get("context"))
                        if tab is not None:
                            tab.record_response(event)
                    if response.get("id") == command_id:
                        break
            except WebSocketTimeoutException as error:
                self.broken = True
                if navigation:
                    message = "Zen не подтвердил открытие страницы вовремя."
                elif method == "script.evaluate":
                    message = "Zen не ответил вовремя при чтении страницы."
                else:
                    message = "Zen не ответил вовремя на команду проверки."
                raise ZenConnectionError(message) from error
            except (OSError, WebSocketException, json.JSONDecodeError) as error:
                self.broken = True
                raise ZenConnectionError("Потеряно локальное соединение с Zen.") from error
            finally:
                if timeout is not None and not self.broken:
                    self.socket.settimeout(previous_timeout)
            if "error" in response:
                code = response["error"]
                if code in {"invalid session id", "no such frame", "no such window"}:
                    self.broken = True
                    raise ZenConnectionError("Zen закрыл вкладку или сеанс проверки.")
                raise SourceError(f"Zen не выполнил {method} ({code}).")
            return response["result"]


class ZenTab:
    def __init__(self, session, context):
        self.session = session
        self.context = context
        self.navigations = {}
        self.navigation = None
        self.url = None

    @property
    def status(self):
        return self.navigations.get(self.navigation, (None, 0))[0]

    @property
    def retry_after(self):
        return self.navigations.get(self.navigation, (None, 0))[1]

    def record_response(self, event):
        navigation = event.get("navigation")
        document = event["response"]
        destination = event.get("request", {}).get("destination")
        if (not navigation or destination not in {None, "document"}
                or urlsplit(document["url"]).hostname not in AVITO_HOSTS):
            return
        previous_status, delay = self.navigations.get(navigation, (None, 0))
        for header in document.get("headers", []):
            value = header["value"].get("value", "")
            if header["name"].lower() != "retry-after" or not isinstance(value, str):
                continue
            if value.isdecimal():
                delay = max(delay, int(value))
            else:
                try:
                    deadline = parsedate_to_datetime(value).timestamp()
                except (TypeError, ValueError, OverflowError):
                    continue
                delay = max(delay, int(deadline - time.time() + 0.999))
        status = previous_status if previous_status in AVITO_REFUSALS else document["status"]
        self.navigations[navigation] = status, delay
        if navigation == self.navigation:
            self.apply_source_pause()

    def apply_source_pause(self):
        if self.session.pacer and self.status in AVITO_REFUSALS:
            self.session.pacer.hold_until(time.time() + max(AVITO_MINIMUM_COOLDOWN, self.retry_after))

    def navigate(self, url):
        pacer = self.session.pacer if urlsplit(url).hostname in AVITO_HOSTS else None
        with self.session.navigation_lock:
            if pacer:
                pacer.wait()
            with self.session.lock:
                if pacer:
                    pacer.navigation_started()
                self.navigations.clear()
                self.navigation = None
                params = {"context": self.context, "wait": "none"}
                if self.url == url:
                    response = self.session.call("browsingContext.reload", params)
                else:
                    response = self.session.call("browsingContext.navigate", {**params, "url": url})
                self.url = url
                self.navigation = response.get("navigation")
                self.apply_source_pause()

    def evaluate(self, expression):
        page = self.session.call("script.evaluate", {
            "target": {"context": self.context}, "awaitPromise": False, "expression": expression,
        })
        return json.loads(page["result"]["value"]) if page.get("type") == "success" else {}

    def raise_on_source_refusal(self):
        if self.status in AVITO_REFUSALS:
            raise AvitoRateLimit(AVITO_REFUSALS[self.status], max(AVITO_MINIMUM_COOLDOWN, self.retry_after))

    def read_page(self, expression):
        self.raise_on_source_refusal()
        try:
            result = self.evaluate(expression)
        except ZenConnectionError:
            self.raise_on_source_refusal()
            raise
        self.raise_on_source_refusal()
        return result

    def get_listings(self, search_url):
        self.navigate(search_url)
        deadline = time.monotonic() + 20
        result = {}
        while time.monotonic() < deadline:
            time.sleep(0.35)
            result = self.read_page(CARDS_SCRIPT)
            if self.status == 200 and (result.get("entries") or (result.get("loaded") and result.get("empty"))):
                return result.get("entries", [])
        code = f" HTTP {self.status}." if self.status is not None else ""
        details = f" Найдено элементов карточек: {result.get('cardCount', 0)}."
        raise SourceError(f"Zen не получил читаемую выдачу Авито.{code}{details}", self.retry_after)

    def get_details(self, listing_url, listing_id, *, timeout=10):
        self.navigate(listing_url)
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            time.sleep(0.35)
            result = self.read_page(DETAILS_SCRIPT)
            if self.status == 200 and result.get("ready") and result.get("id") == listing_id:
                return {key: value for key, value in result.items() if key not in {"id", "ready"} and value}
            if self.status in {404, 410}:
                return {}
        raise SourceError("Не удалось прочитать подробности объявления.", self.retry_after)


def connect_zen(browser, log_path):
    deadline = time.monotonic() + 10
    while time.monotonic() < deadline and browser.poll() is None:
        log = log_path.read_text(encoding="utf-8", errors="replace")
        endpoint = re.search(r"WebDriver BiDi listening on (ws://(?:127\.0\.0\.1|localhost):\d+)", log)
        if endpoint:
            return create_connection(
                endpoint.group(1) + "/session", timeout=5, suppress_origin=True,
                http_no_proxy=["127.0.0.1", "localhost"],
            )
        time.sleep(0.1)
    raise SourceError("Временный Zen не открыл локальное соединение для проверки.")


def remove_zen_profile(path, cache_root, *, retries=0):
    if not path.name.startswith("avito-monitor-") or path.is_symlink() or path.resolve().parent != cache_root:
        return
    for attempt in range(retries + 1):
        try:
            shutil.rmtree(path)
            return
        except FileNotFoundError:
            return
        except OSError:
            if attempt < retries:
                time.sleep(0.25)


@contextmanager
def open_zen_session(zen_path, *, cache_dir=None, pacer=None):
    workspace = (cache_dir or (ROOT / "data" / "zen-cache")).resolve()
    workspace.mkdir(parents=True, exist_ok=True)
    if cache_dir is not None:
        for stale in workspace.glob("avito-monitor-*"):
            try:
                if stale.is_dir() and time.time() - stale.stat().st_mtime > 300:
                    remove_zen_profile(stale, workspace)
            except OSError:
                continue
    run_directory = Path(tempfile.mkdtemp(prefix="avito-monitor-", dir=workspace))
    browser = None
    zen = None
    try:
        profile = run_directory / "profile"
        profile.mkdir()
        (profile / "user.js").write_text(
            'user_pref("network.proxy.type", 0);\nuser_pref("permissions.default.image", 2);\n',
            encoding="utf-8",
        )
        log_path = run_directory / "zen.log"
        with log_path.open("wb") as browser_log:
            browser = subprocess.Popen(
                [
                    str(zen_path), "--headless", "--no-remote", "--profile", str(profile),
                    "--remote-debugging-port", "0", "about:blank",
                ],
                cwd=run_directory,
                env={**os.environ, "MOZ_HEADLESS": "1"},
                stdout=browser_log,
                stderr=subprocess.STDOUT,
                creationflags=subprocess.CREATE_NO_WINDOW,
            )
        zen = ZenSession(connect_zen(browser, log_path), pacer)
        yield zen
    except (OSError, WebSocketException) as error:
        raise ZenConnectionError("Потеряно локальное соединение с Zen.") from error
    finally:
        if zen is not None:
            if not zen.broken:
                try:
                    zen.call("browser.close")
                except (OSError, SourceError, WebSocketException):
                    pass
            try:
                zen.socket.close(timeout=1)
            except (OSError, WebSocketException):
                pass
        if browser is not None and browser.poll() is None:
            try:
                browser.wait(timeout=1)
            except subprocess.TimeoutExpired:
                browser.terminate()
                browser.wait(timeout=3)
        remove_zen_profile(run_directory, workspace, retries=8)


@contextmanager
def open_zen(zen_path, *, cache_dir=None):
    with open_zen_session(zen_path, cache_dir=cache_dir) as session:
        yield session.new_tab()


class MonitorBrowser:
    def __init__(self, zen_path, cache_dir, retry_until=0):
        self.zen_path = zen_path
        self.cache_dir = cache_dir
        self.pacer = AvitoPacer(retry_until)

    @contextmanager
    def tab(self):
        self.pacer.check_pause()
        with open_zen_session(self.zen_path, cache_dir=self.cache_dir, pacer=self.pacer) as session:
            yield session.new_tab()


def read_avito(zen_path, search_url, *, cache_dir=None, on_listings=None):
    with open_zen(zen_path, cache_dir=cache_dir) as zen:
        listings = zen.get_listings(search_url)
    return on_listings(listings) if on_listings else listings


def multipart_photo(fields, photo):
    content, media_type = photo
    boundary = secrets.token_hex(18)
    parts = []
    for key, value in fields.items():
        if not isinstance(value, str):
            value = json.dumps(value, ensure_ascii=False)
        parts.append(f'--{boundary}\r\nContent-Disposition: form-data; name="{key}"\r\n\r\n{value}\r\n'.encode("utf-8"))
    parts.append((
        f'--{boundary}\r\nContent-Disposition: form-data; name="photo"; filename="listing.{PHOTO_TYPES[media_type]}"'
        f"\r\nContent-Type: {media_type}\r\n\r\n"
    ).encode("ascii"))
    parts.extend((content, f"\r\n--{boundary}--\r\n".encode("ascii")))
    return b"".join(parts), f"multipart/form-data; boundary={boundary}"


def telegram(token, method, fields, *, transport=None, photo=None):
    if transport is None:
        with TelegramTransport() as session:
            return telegram(token, method, fields, transport=session, photo=photo)
    try:
        path = f"/bot{token}/{method}"
        if photo is None:
            status, payload = transport.request(path, json.dumps(fields).encode("utf-8"))
        else:
            body, content_type = multipart_photo(fields, photo)
            status, payload = transport.request(path, body, content_type)
    except (URLError, OSError, ValueError, http.client.HTTPException):
        raise TelegramError("Ответ Telegram не получен. Проверьте подключение.") from None
    if not isinstance(payload, dict):
        raise TelegramError(f"Telegram вернул неверный ответ (HTTP {status}).")
    if not payload.get("ok"):
        code = payload.get("error_code", status)
        delay = payload.get("parameters", {}).get("retry_after", 0)
        raise TelegramError(f"Telegram не принял запрос (код {code}).", delay, code)
    return payload["result"]


def get_chat_id(token, chosen_chat):
    if chosen_chat is not None:
        return chosen_chat
    updates = telegram(token, "getUpdates", {"allowed_updates": ["message"], "limit": 100})
    chats = {}
    for update in updates:
        chat = update.get("message", {}).get("chat", {})
        if chat.get("type") == "private":
            chats[chat["id"]] = chat.get("first_name", "")
    if len(chats) == 1:
        chat_id, name = next(iter(chats.items()))
        print(f"Чат Telegram: {name} ({chat_id}).", flush=True)
        return chat_id
    if chats:
        for chat_id, name in chats.items():
            print(f"{chat_id} — {name}", flush=True)
        raise TelegramError("У бота несколько личных чатов. Укажите свой через --chat-id.")
    raise TelegramError("Отправьте своему боту /start и запустите программу снова.")


def format_listing(listing):
    return f"{listing['title']}\n{listing['price']}\n{listing['url']}"


def telegram_prefix(text, limit):
    return text.encode("utf-16-le")[:2 * max(0, limit)].decode("utf-16-le", errors="ignore")


def compact_location(value):
    parts = [part.strip() for part in value.split(",") if part.strip()]
    if not parts:
        return ""
    administrative = re.compile(
        r"республик|область|автономн|край$|\bр-н\b|муниципальн|городской округ", re.I,
    )
    if len(parts) > 1:
        return next((part for part in parts if not administrative.search(part)), parts[0])
    return parts[0]


class ListingDescriptionParser(HTMLParser):
    BLOCKS = {"p", "div", "ul", "ol", "li", "blockquote", "h1", "h2", "h3"}

    def __init__(self):
        super().__init__()
        self.parts = []

    def handle_starttag(self, tag, attrs):
        if tag in self.BLOCKS or tag == "br":
            self.parts.append("\n")
        if tag == "li":
            self.parts.append("• ")

    def handle_endtag(self, tag):
        if tag in self.BLOCKS:
            self.parts.append("\n")

    def handle_data(self, data):
        self.parts.append(data)


def plain_listing_description(value):
    value = (value or "").strip()
    if not re.search(r"</?(?:p|div|br|span|ul|ol|li|blockquote|h[1-3]|[biu]|strong|em)\b", value, re.I):
        return value
    parser = ListingDescriptionParser()
    parser.feed(value)
    parser.close()
    lines = (line.strip() for line in "".join(parser.parts).splitlines())
    return re.sub(r"\n{3,}", "\n\n", "\n".join(lines)).strip()


def format_notice(listing, limit):
    def field(name, size):
        value = " ".join((listing.get(name) or "").split())
        short = telegram_prefix(value, size)
        return short + ("…" if short != value else "")

    title, price = f"🆕 {field('title', 220)}", f"💰 {field('price', 90)}"
    lines = [title, price]
    search, city, condition = field("search_label", 45), compact_location(field("location", 150)), field("condition", 40)
    seller, rating, reviews = field("seller", 65), field("rating", 15), field("reviews", 45)
    if seller.casefold() in {"пользователь", "продавец", "частное лицо"}:
        seller = ""
    completed = field("completed", 60)
    if search:
        lines.append(f"🔎 {search}")
    if city:
        lines.append(f"📍 {city}")
    if condition:
        lines.append(f"📋 Состояние · {condition}")
    if seller or rating or reviews:
        rating_text = f"⭐ {rating}" if rating else ""
        if reviews:
            rating_text += f" ({reviews})" if rating_text else reviews
        lines.append("👤 " + " · ".join(filter(None, (seller, rating_text))))
    if completed:
        lines.append(f"🤝 {completed}")

    plain = "\n".join(lines)
    formatted = "\n".join(f"<b>{escape(line)}</b>" if index < 2 else escape(line)
                           for index, line in enumerate(lines))
    description = plain_listing_description(listing.get("description"))
    full_description = f"\n\n📝 {description}" if description else ""
    capacity = limit - len(plain.encode("utf-16-le")) // 2
    fitted = telegram_prefix(full_description, capacity)
    if fitted != full_description:
        fitted = telegram_prefix(full_description, capacity - 1).rstrip() + "…"
    return formatted + escape(fitted), fitted != full_description


def listing_markup(listing_url):
    return {"inline_keyboard": [[{"text": "Открыть на Авито", "url": listing_url}]]}


def rich_notice(listing, photo=None):
    content, _ = format_notice(listing, 32768)
    html = "<p>" + content.replace("\n\n", "</p><p>").replace("\n", "<br/>") + "</p>"
    fields = {"html": html, "skip_entity_detection": True}
    if photo:
        fields["html"] = '<img src="tg://photo?id=photo"/>' + html
        fields["media"] = [{"id": "photo", "media": {"type": "photo", "media": photo}}]
    return fields


def remember_rich_result(listing, message):
    rich = message.get("rich_message")
    if not rich:
        return False
    listing["telegram_rich"] = True
    for block in rich.get("blocks", ()):
        if block.get("type") == "photo" and block.get("photo"):
            listing["telegram_photo_file"] = block["photo"][-1]["file_id"]
            return True
    return False


def initialize_db(db):
    db.executescript(SCHEMA)
    columns = {row[1] for row in db.execute("PRAGMA table_info(outbox)")}
    for column, definition in (
        ("search_url", "TEXT"), ("listing_url", "TEXT"), ("photo_url", "TEXT"),
        ("photo_urls", "TEXT"), ("listing_data", "TEXT"), ("telegram_message_id", "INTEGER"),
        ("telegram_has_photo", "INTEGER"), ("detail_due", "REAL"),
        ("detail_attempts", "INTEGER NOT NULL DEFAULT 0"), ("suppressed_at", "REAL"),
        ("notice_retry_at", "REAL"), ("detected_at", "REAL"), ("sent_at", "REAL"),
    ):
        if column not in columns:
            db.execute(f"ALTER TABLE outbox ADD COLUMN {column} {definition}")
    db.execute(
        "CREATE INDEX IF NOT EXISTS outbox_detail_due ON outbox (chat_id, detail_due) "
        "WHERE detail_due IS NOT NULL",
    )


def remember_listings(db, search_url, listings, *, refresh_baseline=False):
    first_scan = db.execute(
        "INSERT OR IGNORE INTO searches (url) VALUES (?)", (search_url,),
    ).rowcount == 1
    baseline = first_scan or refresh_baseline
    new_listings = []
    for listing in listings:
        added = db.execute(
            "INSERT OR IGNORE INTO seen (search_url, listing_id) VALUES (?, ?)",
            (search_url, listing["id"]),
        ).rowcount
        if not baseline and added:
            new_listings.append(listing)
    return baseline, new_listings


def record_scan(db, search_url, listings, chat_id):
    with db:
        first_scan, new_listings = remember_listings(db, search_url, listings)
        queued = queue_listings(db, new_listings, chat_id)
    return first_scan, queued


def queue_listings(db, listings, chat_id, *, search_url=None, search_label=None):
    detected_at = time.time()
    if search_url is not None:
        return sum(
            db.execute(
                """
                INSERT INTO outbox
                    (chat_id, listing_id, message, search_url, listing_url, photo_url, photo_urls,
                     listing_data, detected_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(chat_id, listing_id) DO UPDATE SET
                    message = excluded.message, search_url = excluded.search_url,
                    listing_url = excluded.listing_url, photo_url = excluded.photo_url,
                    photo_urls = excluded.photo_urls, listing_data = excluded.listing_data,
                    detected_at = coalesce(outbox.detected_at, excluded.detected_at)
                WHERE outbox.sent = 0 AND outbox.suppressed_at IS NULL
                """,
                (chat_id, row["id"], f"{row['title']}\n{row['price']}\n\nПоиск · {search_label}",
                 search_url, row["url"], row.get("photo_url"), json.dumps(row.get("photo_urls") or []),
                 json.dumps({
                     **{field: row[field] for field in ("id", "title", "price", "location", "rating", "reviews",
                                                        "description") if field in row},
                     "search_label": search_label,
                 }, ensure_ascii=False), detected_at),
            ).rowcount
            for row in listings
        )
    return sum(
        db.execute(
            "INSERT OR IGNORE INTO outbox (chat_id, listing_id, message, detected_at) VALUES (?, ?, ?, ?)",
            (chat_id, listing["id"], format_listing(listing), detected_at),
        ).rowcount
        for listing in listings
    )


def download_photo(url, *, timeout=6):
    try:
        source = urlsplit(url)
        host = source.hostname or ""
        if (source.scheme != "https" or source.netloc != host
                or not (host == "img.avito.st" or host.endswith(".img.avito.st"))
                or not source.path.startswith("/image/")):
            return None
        path = source.path + (f"?{source.query}" if source.query else "")
        with closing(http.client.HTTPSConnection(host, timeout=timeout)) as connection:
            connection.request("GET", path)
            response = connection.getresponse()
            media_type = response.getheader("Content-Type", "").partition(";")[0].strip().lower()
            length = response.getheader("Content-Length", "")
            if (response.status != 200 or media_type not in PHOTO_TYPES
                    or (length.isdecimal() and int(length) > MAX_PHOTO_BYTES)):
                return None
            content = response.read(MAX_PHOTO_BYTES + 1)
            if 0 < len(content) <= MAX_PHOTO_BYTES:
                return content, media_type
    except (OSError, ValueError, http.client.HTTPException):
        pass
    return None


def make_photo_preview(urls, *, require_all=False):
    def load_tile(url):
        photo = download_photo(url, timeout=2.5)
        if photo is None:
            return None
        try:
            with Image.open(BytesIO(photo[0])) as source:
                if source.width * source.height > 20_000_000:
                    return None
                source.draft("RGB", (COLLAGE_SIZE, COLLAGE_SIZE))
                return ImageOps.exif_transpose(source).convert("RGB")
        except (OSError, ValueError, Image.DecompressionBombError):
            return None

    urls = urls[:4]
    if len(urls) == 1:
        image = load_tile(urls[0])
        images = [image] if image is not None else []
    else:
        with ThreadPoolExecutor(max_workers=4) as pool:
            images = [tile for tile in pool.map(load_tile, urls) if tile is not None]
    if not images or (require_all and len(images) != len(urls)):
        return None

    if len(images) == 1:
        canvas = ImageOps.pad(images[0], (PHOTO_TILE_SIZE, PHOTO_TILE_SIZE),
                              Image.Resampling.LANCZOS, color="#eeeeee")
    else:
        canvas = Image.new("RGB", (COLLAGE_SIZE, COLLAGE_SIZE), "white")
        for index, tile in enumerate(images):
            row, column = divmod(index, 2)
            full_width = len(images) == 2 or (len(images) == 3 and index == 2)
            if len(images) == 2:
                row, column = index, 0
            x, y = column * (PHOTO_TILE_SIZE + COLLAGE_GAP), row * (PHOTO_TILE_SIZE + COLLAGE_GAP)
            size = (COLLAGE_SIZE if full_width else PHOTO_TILE_SIZE, PHOTO_TILE_SIZE)
            fitted = (ImageOps.pad(tile, size, Image.Resampling.LANCZOS, color="#eeeeee")
                      if full_width else ImageOps.fit(tile, size, Image.Resampling.LANCZOS))
            canvas.paste(fitted, (x, y))
    with BytesIO() as output:
        canvas.save(output, "JPEG", quality=93, subsampling=0)
        return output.getvalue(), "image/jpeg"


def send_listing(token, chat_id, message, listing_url, photo_url, transport, *,
                 photo_urls=(), listing=None, preview=None):
    fields = {"chat_id": chat_id}
    if listing_url:
        if not listing:
            lines = message.split("\n")
            message = "\n".join(f"<b>{escape(line)}</b>" if index < 2 else escape(line)
                                for index, line in enumerate(lines))
        fields["parse_mode"] = "HTML"
        fields["reply_markup"] = listing_markup(listing_url)
    if photo_url or preview:
        photo_fields = {**fields, "caption": message}
        if listing:
            photo_fields["caption"], truncated = format_notice(listing, 1024)
        if preview is None and photo_urls:
            preview = make_photo_preview(photo_urls)
        if listing and (truncated or not plain_listing_description(listing.get("description"))):
            try:
                return telegram(token, "sendRichMessage", {
                    "chat_id": chat_id, "reply_markup": fields["reply_markup"],
                    "rich_message": rich_notice(listing, "attach://photo" if preview else photo_url),
                }, transport=transport, photo=preview)
            except TelegramError as error:
                if error.code not in {400, 404}:
                    raise
        if preview:
            try:
                return telegram(token, "sendPhoto", photo_fields, transport=transport, photo=preview)
            except TelegramError as error:
                if error.code != 400:
                    raise
    if photo_url:
        try:
            return telegram(
                token, "sendPhoto", {**photo_fields, "photo": photo_url}, transport=transport,
            )
        except TelegramError as error:
            if error.code != 400:
                raise
        photo = download_photo(photo_url)
        if photo:
            try:
                return telegram(token, "sendPhoto", photo_fields, transport=transport, photo=photo)
            except TelegramError as error:
                if error.code != 400:
                    raise
    if listing:
        message, truncated = format_notice(listing, 4096)
        if truncated:
            try:
                return telegram(token, "sendRichMessage", {
                    "chat_id": chat_id, "reply_markup": fields["reply_markup"],
                    "rich_message": rich_notice(listing),
                }, transport=transport)
            except TelegramError as error:
                if error.code not in {400, 404}:
                    raise
    fields.update(text=message, link_preview_options={"is_disabled": True})
    return telegram(token, "sendMessage", fields, transport=transport)


def send_pending(db, token, chat_id, should_stop=lambda: False, *,
                 active_only=False, zen_path=None, cache_dir=None, browser=None):
    query = ("SELECT row_id, message, search_url, listing_url, photo_url, photo_urls, listing_data, notice_retry_at "
             "FROM outbox WHERE chat_id = ? AND sent = 0 AND suppressed_at IS NULL "
             "AND (notice_retry_at IS NULL OR notice_retry_at <= ?)")
    if active_only:
        query += " AND search_url IN (SELECT url FROM watch_searches WHERE enabled = 1)"
    pending = db.execute(query + " ORDER BY row_id", (chat_id, time.time())).fetchall()
    if not pending:
        return 0
    sent = 0
    last_sent_at = 0
    details_unavailable = False
    details_rate_limited = False
    details_retry_delay = 45
    with TelegramTransport() as transport:
        for row_id, message, search_url, listing_url, photo_url, photo_urls, listing_data, notice_retry_at in pending:
            if should_stop():
                break
            if active_only and not db.execute(
                "SELECT 1 FROM watch_searches WHERE url = ? AND enabled = 1", (search_url,),
            ).fetchone():
                continue
            listing = json.loads(listing_data) if listing_data else None
            preview = None
            retry_details = False
            reads_details = browser is not None or zen_path is not None
            expects_photo = bool(reads_details and photo_url)
            if reads_details:
                # The desktop sends only photos obtained from the full-size gallery.
                photo_url = None
                photo_urls = None
                retry_details = bool(listing)
                if listing and not details_unavailable:
                    zen = None
                    try:
                        scope = browser.tab() if browser else open_zen(zen_path, cache_dir=cache_dir)
                        with scope as zen:
                            details = zen.get_details(listing_url, listing["id"], timeout=8)
                    except (SourceError, OSError, WebSocketException) as error:
                        limited = isinstance(error, AvitoRateLimit) or (zen is not None and zen.status in {403, 429})
                        details_unavailable = limited or zen is None or zen.status is None
                        if limited:
                            details_rate_limited = True
                            details_retry_delay = max(180, getattr(error, "retry_after", 0))
                    else:
                        gallery = details.pop("gallery_photos", [])
                        expects_photo = expects_photo or bool(gallery)
                        retry_details = not (details.pop("structured", False) or details.get("description"))
                        listing = {**listing, **details}
                        if gallery:
                            preview = make_photo_preview(gallery)
                if listing and notice_retry_at is None and not details_rate_limited and (
                    retry_details or (expects_photo and not preview)
                ):
                    with db:
                        db.execute("UPDATE outbox SET notice_retry_at = ?, listing_data = ? WHERE row_id = ?",
                                   (time.time() + 8, json.dumps(listing, ensure_ascii=False), row_id))
                    continue
            remaining = last_sent_at + 1.05 - time.monotonic()
            if remaining > 0:
                time.sleep(remaining)
            if should_stop():
                break
            delivery = send_listing(token, chat_id, message, listing_url, photo_url, transport,
                                    photo_urls=json.loads(photo_urls) if photo_urls else (),
                                    listing=listing, preview=preview)
            last_sent_at = time.monotonic()
            sent_at = time.time()
            message_id = delivery.get("message_id") if listing else None
            has_photo = bool(delivery.get("photo") or remember_rich_result(listing, delivery)) if message_id else None
            incomplete = bool(reads_details and listing and not listing.get("description"))
            retry_enrichment = message_id and (retry_details or incomplete or (expects_photo and not has_photo))
            enrichment_delay = details_retry_delay if retry_details else 8
            with db:
                db.execute(
                    """UPDATE outbox SET sent = 1, telegram_message_id = ?, telegram_has_photo = ?,
                              detail_due = ?, listing_data = ?, sent_at = ? WHERE row_id = ?""",
                    (message_id, has_photo, sent_at + enrichment_delay if retry_enrichment else None,
                     json.dumps(listing, ensure_ascii=False) if listing else listing_data, sent_at, row_id),
                )
            sent += 1
    return sent


def edit_notice(token, chat_id, message_id, listing, url, has_photo, transport, *,
                preview=None, caption_changed=True):
    if not caption_changed and not (preview and not has_photo):
        return has_photo
    fields = {"chat_id": chat_id, "message_id": message_id, "reply_markup": listing_markup(url)}
    content, truncated = format_notice(listing, 1024 if has_photo or preview else 4096)
    if listing.get("telegram_rich") or (truncated and not has_photo):
        photo = preview if not has_photo else None
        photo_reference = "attach://photo" if photo else listing.get("telegram_photo_file")
        try:
            edited = telegram(token, "editMessageText", {
                **fields, "rich_message": rich_notice(listing, photo_reference),
            }, transport=transport, photo=photo)
            return remember_rich_result(listing, edited) or has_photo
        except TelegramError as error:
            if error.code not in {400, 403, 404}:
                raise
            if listing.get("telegram_rich"):
                return has_photo
    if preview and not has_photo:
        try:
            telegram(token, "editMessageMedia", {
                **fields,
                "media": {"type": "photo", "media": "attach://photo", "caption": content, "parse_mode": "HTML"},
            }, transport=transport, photo=preview)
            return True
        except TelegramError as error:
            if error.code not in {400, 403}:
                raise
    if not caption_changed:
        return has_photo

    if preview and not has_photo:
        content, _ = format_notice(listing, 4096)
    fields["parse_mode"] = "HTML"
    if has_photo:
        method = "editMessageCaption"
        fields["caption"] = content
    else:
        method = "editMessageText"
        fields.update(text=content, link_preview_options={"is_disabled": True})
    try:
        telegram(token, method, fields, transport=transport)
    except TelegramError as error:
        if error.code not in {400, 403}:
            raise
    return has_photo


def enrich_pending(db, zen_path, cache_dir, token, chat_id, should_stop, *, browser=None):
    pending = db.execute(
        """SELECT row_id, listing_id, listing_url, listing_data, telegram_message_id,
                  telegram_has_photo, detail_attempts, search_url, photo_url
           FROM outbox WHERE chat_id = ? AND detail_due <= ?
             AND search_url IN (SELECT url FROM watch_searches WHERE enabled = 1)
           ORDER BY detail_due, row_id LIMIT 4""",
        (chat_id, time.time()),
    ).fetchall()
    if not pending or should_stop():
        return 0

    with TelegramTransport() as transport:
        for row_id, listing_id, url, data, message_id, has_photo, attempts, search_url, photo_url in pending:
            if should_stop():
                break
            active = db.execute("SELECT enabled FROM watch_searches WHERE url = ?", (search_url,)).fetchone()
            if not active or not active[0]:
                continue
            zen = None
            try:
                scope = browser.tab() if browser else open_zen(zen_path, cache_dir=cache_dir)
                with scope as zen:
                    details = zen.get_details(url, listing_id)
            except SourceError as error:
                limited = isinstance(error, AvitoRateLimit) or (zen is not None and zen.status in {403, 429})
                if limited:
                    return max(180, error.retry_after)
                due = time.time() + 120 if attempts < 1 else None
                with db:
                    db.execute("UPDATE outbox SET detail_due = ?, detail_attempts = ? WHERE row_id = ?",
                               (due, attempts + 1, row_id))
                continue
            if should_stop():
                break

            gallery = details.pop("gallery_photos", [])
            structured = details.pop("structured", False)
            listing = json.loads(data)
            updated = {**listing, **details}
            preview = make_photo_preview(gallery) if gallery and not has_photo else None
            if should_stop():
                break
            has_photo = edit_notice(
                token, chat_id, message_id, updated, url, has_photo, transport,
                preview=preview, caption_changed=updated != listing,
            )
            need_more = not (structured or details.get("description")) or ((photo_url or gallery) and not has_photo)
            due = time.time() + 120 if need_more and attempts < 1 else None
            with db:
                db.execute(
                    """UPDATE outbox SET listing_data = ?, telegram_has_photo = ?, detail_due = ?,
                              detail_attempts = ? WHERE row_id = ?""",
                    (json.dumps(updated, ensure_ascii=False), has_photo, due, attempts + 1, row_id),
                )
    return 0


def log(message):
    print(f"[{time.strftime('%H:%M:%S')}] {message}", flush=True)


def monitor(args, zen_path, token, chat_id):
    with closing(sqlite3.connect(ROOT / "monitor.sqlite3")) as db:
        initialize_db(db)
        failures = 0
        telegram_retry_at = 0.0
        while True:
            delay = args.interval
            try:
                listings = read_avito(zen_path, args.url)
                first_scan, queued = record_scan(db, args.url, listings, chat_id)
                if first_scan:
                    log(f"Стартовая выдача сохранена. Карточек: {len(listings)}.")
                else:
                    log(f"Проверено: {len(listings)}. Новых к отправке: {queued}.")
                failures = 0
            except SourceError as error:
                base_pause = max(args.interval, 120)
                delay = max(args.interval, error.retry_after, min(900, base_pause * 2 ** failures))
                failures = min(failures + 1, 4)
                log(f"{error} Следующая проверка через {delay} сек.")
            if time.monotonic() >= telegram_retry_at:
                try:
                    sent = send_pending(db, token, chat_id)
                    if sent:
                        log(f"Отправлено в Telegram: {sent}.")
                except TelegramError as error:
                    telegram_retry_at = time.monotonic() + max(error.retry_after, 15)
                    log(f"{error} Сообщения остались в очереди.")
            time.sleep(delay)


def find_zen(custom_path):
    if custom_path:
        return Path(custom_path).resolve()
    path_locations = (
        Path(os.getenv("ProgramFiles", r"C:\Program Files")) / "Zen Browser" / "zen.exe",
        Path(os.getenv("LocalAppData", "")) / "Programs" / "Zen Browser" / "zen.exe",
    )
    return next((path for path in path_locations if path.is_file()), None)


def main():
    parser = argparse.ArgumentParser(description="Слежение за поиском Авито с уведомлениями в Telegram.")
    parser.add_argument("--url", default=DEFAULT_SEARCH, help="Ссылка на поисковую выдачу Авито.")
    parser.add_argument("--zen", help="Путь к zen.exe, если он установлен отдельно.")
    parser.add_argument("--interval", type=int, default=60, help="Пауза между проверками, в секундах.")
    parser.add_argument("--chat-id", type=int, help="Явно задать личный чат Telegram.")
    modes = parser.add_mutually_exclusive_group()
    modes.add_argument("--check", action="store_true", help="Один раз проверить выдачу без регистрации карточек.")
    modes.add_argument("--telegram-test", action="store_true", help="Отправить одно тестовое сообщение в выбранный чат.")
    args = parser.parse_args()
    try:
        search_url = urlsplit(args.url)
    except ValueError:
        parser.error("--url должен быть HTTPS-ссылкой на Авито.")
    if search_url.scheme != "https" or search_url.netloc not in AVITO_HOSTS:
        parser.error("--url должен быть HTTPS-ссылкой на Авито.")
    if args.interval <= 0:
        parser.error("--interval должен быть больше нуля.")
    zen_path = None if args.telegram_test else find_zen(args.zen)
    if not args.telegram_test and (zen_path is None or not zen_path.is_file()):
        parser.error("Zen не найден. Передайте путь к zen.exe через --zen.")

    if args.check:
        listings = read_avito(zen_path, args.url)
        print(f"Прочитано карточек: {len(listings)}.")
        for listing in listings[:3]:
            print(f"\n{format_listing(listing)}")
        return

    token = os.environ.get("TELEGRAM_BOT_TOKEN") or getpass.getpass("Токен своего бота Telegram: ")
    if not re.fullmatch(r"[0-9]+:[A-Za-z0-9_-]+", token.strip()):
        raise TelegramError("Формат токена Telegram не распознан.")
    chat_id = get_chat_id(token.strip(), args.chat_id)
    if args.telegram_test:
        telegram(token.strip(), "sendMessage", {"chat_id": chat_id, "text": "Тест: уведомления Авито подключены."})
        print("Telegram подтвердил отправку.")
    else:
        with (ROOT / "monitor.lock").open("a+b") as lock:
            lock.seek(0)
            try:
                msvcrt.locking(lock.fileno(), msvcrt.LK_NBLCK, 1)
            except OSError:
                sys.exit("Мониторинг из этой папки уже запущен.")
            monitor(args, zen_path, token.strip(), chat_id)


if __name__ == "__main__":
    try:
        main()
    except KeyboardInterrupt:
        print("\nМониторинг остановлен.")
    except (SourceError, TelegramError, sqlite3.Error) as error:
        sys.exit(str(error))
