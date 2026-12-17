import ctypes
import json
import re
import secrets
import time
from ctypes import wintypes
from dataclasses import asdict, dataclass

from avito_monitor import TelegramError, telegram


@dataclass(frozen=True)
class TelegramLink:
    token: str
    username: str
    chat_id: int


class DataBlob(ctypes.Structure):
    _fields_ = [("size", wintypes.DWORD), ("data", ctypes.POINTER(ctypes.c_ubyte))]


def dpapi(data, *, decrypt=False):
    crypt32 = ctypes.WinDLL("crypt32", use_last_error=True)
    kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    action = crypt32.CryptUnprotectData if decrypt else crypt32.CryptProtectData
    action.argtypes = (
        ctypes.POINTER(DataBlob), ctypes.c_void_p, ctypes.c_void_p, ctypes.c_void_p,
        ctypes.c_void_p, wintypes.DWORD, ctypes.POINTER(DataBlob),
    )
    action.restype = wintypes.BOOL
    kernel32.LocalFree.argtypes = (ctypes.c_void_p,)
    kernel32.LocalFree.restype = ctypes.c_void_p
    buffer = (ctypes.c_ubyte * len(data)).from_buffer_copy(data)
    incoming = DataBlob(len(data), buffer)
    outgoing = DataBlob()
    if not action(ctypes.byref(incoming), None, None, None, None, 1, ctypes.byref(outgoing)):
        raise ctypes.WinError(ctypes.get_last_error())
    try:
        return ctypes.string_at(outgoing.data, outgoing.size)
    finally:
        kernel32.LocalFree(outgoing.data)


def load_link(path):
    if not path.is_file():
        return None
    return TelegramLink(**json.loads(dpapi(path.read_bytes(), decrypt=True)))


def save_link(path, link):
    temporary = path.with_suffix(".tmp")
    temporary.write_bytes(dpapi(json.dumps(asdict(link)).encode("utf-8")))
    temporary.replace(path)


def pair_bot(token, publish_link, stop_event, wait_seconds=240):
    token = token.strip()
    if not re.fullmatch(r"[0-9]+:[A-Za-z0-9_-]+", token):
        raise TelegramError("Формат токена не распознан.")
    identity = telegram(token, "getMe", {})
    username = identity.get("username", "")
    if not re.fullmatch(r"[A-Za-z0-9_]{5,32}", username):
        raise TelegramError("Telegram не вернул имя бота.")

    pairing_code = secrets.token_urlsafe(18)
    publish_link(f"https://t.me/{username}?start={pairing_code}")
    offset = 0
    deadline = time.monotonic() + wait_seconds
    while not stop_event.is_set() and time.monotonic() < deadline:
        updates = telegram(token, "getUpdates", {
            "offset": offset,
            "allowed_updates": ["message"],
            "timeout": 4,
        })
        for update in updates:
            if stop_event.is_set():
                return None
            offset = max(offset, update["update_id"] + 1)
            message = update.get("message", {})
            chat = message.get("chat", {})
            if chat.get("type") == "private" and message.get("text") == f"/start {pairing_code}":
                return TelegramLink(token, username, chat["id"])
        if not updates:
            stop_event.wait(0.1)
    return None


def send_test(link):
    telegram(link.token, "sendMessage", {
        "chat_id": link.chat_id,
        "text": "Тест связи: монитор Авито подключён к этому чату.",
    })
