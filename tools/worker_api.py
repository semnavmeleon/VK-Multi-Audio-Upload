import argparse
import hmac
import json
import mimetypes
import os
import re
import secrets
import socket
import sqlite3
import sys
import time
import uuid
from contextlib import closing
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

from mashups import Mashups, Refused


ID = re.compile(r"[0-9a-f]{32}")
PROFILE = re.compile(r"[A-Za-z0-9_-]{1,64}")
ACTION = re.compile(r"[a-z][a-z.]{1,63}")
TOKEN = re.compile(r"[a-zA-Z0-9_-]{32,128}")
STATE_DIR = Path.home() / ".vmu-worker-api"
# Расширение опрашивает мост раз в 750 мс, при ошибке раз в 5 с, во время команды раз в 2 с.
ONLINE_SECONDS = 15
MAX_FILES = 200
AUDIO = {".mp3", ".wav", ".flac", ".m4a", ".aac", ".ogg", ".opus", ".wma"}
IMAGES = {".jpg", ".jpeg", ".png", ".webp"}
# mimetypes в Windows читает реестр, а там этих типов может не быть.
TYPES = {".webp": "image/webp", ".flac": "audio/flac", ".m4a": "audio/mp4", ".ogg": "audio/ogg", ".opus": "audio/ogg"}


class TooLarge(Exception):
    pass


class API(BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def json_reply(self, code, payload):
        raw = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(code)
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def do_GET(self):
        self.handle_api("GET")

    def do_POST(self):
        self.handle_api("POST")

    def read_body(self):
        # Тело дочитывается всегда: если закрыть сокет с непрочитанными данными,
        # Windows рвёт соединение и клиент не видит ответ.
        value = self.headers.get("Content-Length", "0")
        self.length = int(value) if value.isdigit() else 0
        left = min(self.length, 64 * 1024 * 1024)
        parts = []
        while left > 0:
            chunk = self.rfile.read(min(left, 65536))
            if not chunk:
                break
            left -= len(chunk)
            if self.length <= 8 * 1024 * 1024:
                parts.append(chunk)
        self.body = b"".join(parts)

    def handle_api(self, method):
        self.read_body()
        if self.headers.get("Host") not in {"127.0.0.1:8765", "localhost:8765"}:
            self.json_reply(403, {"error": "invalid_host"})
            return
        provided = self.headers.get("Authorization", "").encode()
        if not hmac.compare_digest(provided, self.server.authorization):
            self.json_reply(401, {"error": "unauthorized"})
            return
        try:
            path = urlsplit(self.path).path
            # Второй db в with фиксирует транзакцию, closing закрывает соединение.
            with closing(sqlite3.connect(self.server.database, timeout=10)) as db, db:
                db.row_factory = sqlite3.Row
                code, payload = self.dispatch(db, method, path)
            if code is not None:
                self.json_reply(code, payload)
        except Refused as error:
            self.json_reply(409, {"error": str(error)})
        except TooLarge:
            self.json_reply(413, {"error": "body_too_large"})
        except (ValueError, KeyError, TypeError) as error:
            self.json_reply(400, {"error": "invalid_request", "detail": str(error)})
        except sqlite3.Error as error:
            self.json_reply(503, {"error": "storage_unavailable", "detail": str(error)})
        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
            return

    def body_json(self, limit=1024 * 1024):
        if self.length > limit:
            raise TooLarge
        if not self.body:
            raise ValueError("пустое тело запроса")
        payload = json.loads(self.body)
        if not isinstance(payload, dict):
            raise ValueError("тело должно быть JSON-объектом")
        return payload

    def checked_file(self, name):
        root = self.server.files_root
        try:
            path = (root / name).resolve(strict=True)
        except OSError as error:
            raise ValueError(f"файл не найден: {name}") from error
        if not path.is_relative_to(root) or not path.is_file():
            raise ValueError(f"файл вне --files-root: {name}")
        if path.stat().st_size > 200 * 1024 * 1024:
            raise ValueError(f"файл больше 200 МБ: {name}")
        return path

    def folder_files(self, name):
        """Музыка и картинки из папки со всеми вложенными. None: это не папка."""
        root = self.server.files_root
        folder = (root / name).resolve()
        if not folder.is_relative_to(root) or not folder.is_dir():
            return None
        found = sorted(item for item in folder.rglob("*")
                       if item.suffix.lower() in AUDIO | IMAGES and not item.name.startswith("."))
        if not found:
            raise ValueError(f"в папке нет музыки: {name}")
        return [self.checked_file(item) for item in found]

    def attach_files(self, command_id, action, args):
        # Файлы принимает любая команда с paths; подходит ли ей paths, решает страница.
        if "files" in args or "_paths" in args:
            raise ValueError("файлы передаются через paths")
        if "paths" not in args and action not in {"input.files", "upload.submit"}:
            return args
        names = args.get("paths")
        if not isinstance(names, list) or not names or not all(isinstance(n, str) and n.strip() for n in names):
            raise ValueError("paths: список путей к файлам и папкам")
        paths = [item for name in names for item in self.folder_files(name) or [self.checked_file(name)]]
        if len(paths) > MAX_FILES:
            raise ValueError(f"paths: {len(paths)} файлов, за один раз можно до {MAX_FILES}")
        args = {k: v for k, v in args.items() if k != "paths"}
        args["files"] = [
            {"url": f"/extension/files/{command_id}/{i}", "name": item.name,
             "path": item.relative_to(self.server.files_root).as_posix(),
             "type": TYPES.get(item.suffix.lower()) or mimetypes.guess_type(item.name)[0] or ""}
            for i, item in enumerate(paths)
        ]
        args["_paths"] = [str(item) for item in paths]
        return args

    def submit(self, db):
        body = self.body_json()
        profile, action, args = body.get("profile"), body.get("action"), body.get("args", {})
        if not isinstance(profile, str) or not PROFILE.fullmatch(profile):
            raise ValueError("profile: латиница, цифры, - и _, до 64 символов")
        if not isinstance(action, str) or not ACTION.fullmatch(action):
            raise ValueError("action: имя команды из tools.list")
        if not isinstance(args, dict):
            raise ValueError("args должен быть объектом")
        command_id = body.get("id") or uuid.uuid4().hex
        if not isinstance(command_id, str) or not ID.fullmatch(command_id):
            raise ValueError("id: 32 шестнадцатеричных символа")
        request = json.dumps(args, sort_keys=True)
        existing = "SELECT profile, action, request FROM commands WHERE id = ?"
        row = db.execute(existing, (command_id,)).fetchone()
        if row is None:
            # Файлы проверяются только у новой команды: повтор с тем же ID
            # не должен падать оттого, что воркер уже убрал обработанный файл.
            stored = json.dumps(self.attach_files(command_id, action, args), sort_keys=True)
            db.execute("INSERT OR IGNORE INTO commands (id, profile, action, args, state, request, created_at) "
                       "VALUES (?, ?, ?, ?, 'queued', ?, ?)",
                       (command_id, profile, action, stored, request, time.time()))
            row = db.execute(existing, (command_id,)).fetchone()
        if (row["profile"], row["action"]) != (profile, action) or row["request"] not in (None, request):
            return 409, {"error": "command_id_conflict"}
        return 202, {"id": command_id}

    def status(self, db):
        now = time.time()
        active = db.execute("SELECT profile, id, action, state, started_at FROM commands "
                            "WHERE state IN ('queued', 'running')").fetchall()
        profiles = {}
        for name in sorted(set(self.server.seen) | {row["profile"] for row in active}):
            seen = self.server.seen.get(name)
            running = next((r for r in active if r["profile"] == name and r["state"] == "running"), None)
            profiles[name] = {
                "extensionOnline": seen is not None and now - seen < ONLINE_SECONDS,
                "extensionSeenSecondsAgo": None if seen is None else round(now - seen),
                "queued": sum(r["profile"] == name and r["state"] == "queued" for r in active),
                "running": None if running is None else {
                    "id": running["id"],
                    "action": running["action"],
                    "seconds": None if running["started_at"] is None else round(now - running["started_at"]),
                    "progress": self.server.progress.get(running["id"]),
                    # Расширение пришло за новой командой, не отдав результат этой, и ищет её на странице.
                    "interrupted": self.server.blocked.get(name) == running["id"],
                },
            }
        return 200, {"profiles": profiles}

    def dispatch(self, db, method, path):
        if method == "POST" and path == "/commands":
            return self.submit(db)
        if method == "GET" and path == "/status":
            return self.status(db)

        match = re.fullmatch(r"/commands/([0-9a-f]{32})", path)
        if method == "GET" and match:
            row = db.execute("SELECT * FROM commands WHERE id = ?", (match[1],)).fetchone()
            if not row:
                return 404, {"error": "unknown_command"}
            return 200, {"state": row["state"], "result": json.loads(row["result"] or "null"),
                         "profile": row["profile"], "action": row["action"], "createdAt": row["created_at"],
                         "startedAt": row["started_at"], "finishedAt": row["finished_at"],
                         "progress": self.server.progress.get(row["id"]) if row["state"] == "running" else None}
        match = re.fullmatch(r"/commands/([0-9a-f]{32})/abandon", path)
        if method == "POST" and match:
            changed = db.execute("UPDATE commands SET state = 'abandoned', finished_at = ? "
                                 "WHERE id = ? AND state IN ('queued', 'running')",
                                 (time.time(), match[1])).rowcount
            return (200, {"ok": True}) if changed else (409, {"error": "cannot_abandon"})

        if not path.startswith("/extension/"):
            return 404, {"error": "unknown_route"}
        profile = self.headers.get("X-VMU-Profile", "")
        if not PROFILE.fullmatch(profile):
            return 400, {"error": "invalid_profile"}
        self.server.seen[profile] = time.time()
        if path.startswith("/extension/mash/"):
            return self.mashups(method, path)
        if method == "POST" and path == "/extension/next":
            db.execute("BEGIN IMMEDIATE")
            running = db.execute("SELECT id, started_at FROM commands WHERE profile = ? AND state = 'running' LIMIT 1",
                                 (profile,)).fetchone()
            if running:
                self.server.blocked[profile] = running["id"]
                heard = self.server.beats.get(running["id"]) or max(running["started_at"] or 0, self.server.started)
                return 200, {"command": None, "blockedBy": running["id"], "silent": round(time.time() - heard)}
            job = db.execute("SELECT id, action, args FROM commands WHERE profile = ? AND state = 'queued' "
                             "ORDER BY rowid LIMIT 1", (profile,)).fetchone()
            if not job:
                return 200, {"command": None}
            db.execute("UPDATE commands SET state = 'running', started_at = ? WHERE id = ?",
                       (time.time(), job["id"]))
            args = json.loads(job["args"])
            args.pop("_paths", None)
            return 200, {"command": {"id": job["id"], "action": job["action"], "args": args}}
        if method == "POST" and path == "/extension/beat":
            body = self.body_json()
            command_id, progress = body["id"], body.get("progress")
            row = db.execute("SELECT state FROM commands WHERE id = ? AND profile = ?",
                             (command_id, profile)).fetchone()
            alive = bool(row) and row["state"] == "running"
            if alive:
                self.server.beats[command_id] = time.time()
                self.server.progress[command_id] = progress if isinstance(progress, dict) else None
                if self.server.blocked.get(profile) == command_id:
                    del self.server.blocked[profile]
            return 200, {"abandoned": not alive}
        if method == "POST" and path == "/extension/result":
            body = self.body_json(8 * 1024 * 1024)
            command_id = body["id"]
            if not ID.fullmatch(command_id) or not isinstance(body.get("ok"), bool):
                raise ValueError("нужны id и ok")
            encoded = json.dumps(body, sort_keys=True)
            changed = db.execute("UPDATE commands SET state = 'done', result = ?, finished_at = ? "
                                 "WHERE id = ? AND profile = ? AND state = 'running'",
                                 (encoded, time.time(), command_id, profile)).rowcount
            row = db.execute("SELECT action, result, state FROM commands WHERE id = ? AND profile = ?",
                             (command_id, profile)).fetchone()
            self.server.beats.pop(command_id, None)
            self.server.progress.pop(command_id, None)
            if changed:
                outcome = "готово" if body["ok"] else "ошибка: " + str(body.get("error"))
                print(f"{time.strftime('%H:%M:%S')} {profile} {row['action']} {command_id[:8]} {outcome}", flush=True)
            return (200, {"ok": True}) if row and (row["result"] == encoded or row["state"] == "abandoned") \
                else (409, {"error": "result_conflict"})
        match = re.fullmatch(r"/extension/files/([0-9a-f]{32})/(\d{1,3})", path)
        if method == "GET" and match:
            row = db.execute("SELECT args FROM commands WHERE id = ? AND profile = ? AND state = 'running'",
                             (match[1], profile)).fetchone()
            files = json.loads(row["args"]).get("_paths", []) if row else []
            index = int(match[2])
            if index >= len(files):
                return 404, {"error": "file_not_found"}
            item = self.checked_file(files[index])
            return self.send_part(item)
        return 404, {"error": "unknown_route"}

    def send_part(self, item):
        with item.open("rb") as stream:
            size = os.fstat(stream.fileno()).st_size
            requested = re.fullmatch(r"bytes=(\d{1,10})-(\d{1,10})", self.headers.get("Range", ""))
            if not requested:
                return 400, {"error": "range_required"}
            start, end = map(int, requested.groups())
            if start >= size or end < start or end - start >= 512 * 1024:
                return 416, {"error": "invalid_range"}
            end = min(end, size - 1)
            stream.seek(start)
            raw = stream.read(end - start + 1)
            self.send_response(206)
            self.send_header("Cache-Control", "no-store")
            self.send_header("Content-Type", "application/octet-stream")
            self.send_header("Content-Range", f"bytes {start}-{end}/{size}")
            self.send_header("Content-Length", str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)
        return None, None

    def mashups(self, method, path):
        mash = self.server.mashups
        match = re.fullmatch(r"/extension/mash/file/(-?\d{1,20})/(\d{1,2})/([01])", path)
        if method == "GET" and match:
            item = mash.file(match[1], int(match[2]), int(match[3]))
            return self.send_part(item) if item else (404, {"error": "file_not_found"})
        if method == "POST" and path == "/extension/mash/source":
            query = {k: v[0] for k, v in parse_qs(urlsplit(self.path).query).items()}
            return 200, mash.source(query["owner"], query["run"], query["track"], query["ext"],
                                    int(query["offset"]), int(query["total"]), self.body)
        reply = mash.handle(path.rsplit("/", 1)[1], self.body_json()) if method == "POST" else None
        return (404, {"error": "unknown_route"}) if reply is None else (200, reply)


class Server(ThreadingHTTPServer):
    # Очередь по умолчанию (5) обрывает соединения при пачке команд.
    request_queue_size = 128
    # В Windows SO_REUSEADDR позволяет двум мостам занять один порт.
    allow_reuse_address = os.name != "nt"

    def server_bind(self):
        if os.name == "nt":
            self.socket.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
        super().server_bind()


def prepare_database(path):
    with closing(sqlite3.connect(path)) as db, db:
        # Без WAL: с коротким соединением на каждый запрос он в Windows даёт "database is locked".
        db.execute("""CREATE TABLE IF NOT EXISTS commands (
            id TEXT PRIMARY KEY, profile TEXT, action TEXT, args TEXT, state TEXT, result TEXT
        )""")
        columns = {row[1] for row in db.execute("PRAGMA table_info(commands)")}
        for name, kind in (("request", "TEXT"), ("created_at", "REAL"),
                           ("started_at", "REAL"), ("finished_at", "REAL")):
            if name not in columns:
                db.execute(f"ALTER TABLE commands ADD COLUMN {name} {kind}")


def load_token(path):
    token = os.environ.get("VMU_WORKER_API_TOKEN", "")
    if token:
        return token, "переменная VMU_WORKER_API_TOKEN"
    if not path.exists():
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(secrets.token_urlsafe(32), encoding="ascii")
    return path.read_text(encoding="ascii").strip(), str(path)


def remix_tool(path, parser):
    """Папка remix-tool: из --remix-tool, дальше из памяти."""
    kept = STATE_DIR / "remix-tool"
    if path is None:
        path = Path(kept.read_text(encoding="utf-8").strip()) if kept.exists() else None
        return path if path and path.is_dir() else None
    path = path.resolve()
    if not (path / "automashup_batch.py").is_file():
        parser.error("remix-tool: в этой папке нет automashup_batch.py")
    kept.parent.mkdir(parents=True, exist_ok=True)
    kept.write_text(str(path), encoding="utf-8")
    return path


def main():
    for stream in (sys.stdout, sys.stderr):
        if stream:
            stream.reconfigure(errors="replace")
    parser = argparse.ArgumentParser(description="Локальный API для VK Multi Audio Upload")
    parser.add_argument("--files-root", type=Path, required=True, help="Каталог с файлами, доступными для выбора в ВК")
    parser.add_argument("--db", type=Path, default=STATE_DIR / "queue.sqlite", help="SQLite-файл очереди команд")
    parser.add_argument("--token-file", type=Path, default=STATE_DIR / "token",
                        help="Файл с ключом; создаётся при первом запуске. VMU_WORKER_API_TOKEN главнее")
    parser.add_argument("--remix-tool", type=Path, help="Папка remix-tool для автомэшапов; запоминается")
    args = parser.parse_args()
    token, source = load_token(args.token_file)
    if not TOKEN.fullmatch(token):
        parser.error(f"Ключ API должен быть длиной 32-128 символов (источник: {source})")
    root = args.files_root.resolve(strict=True)
    if not root.is_dir():
        parser.error("files-root должен быть каталогом")
    args.db.parent.mkdir(parents=True, exist_ok=True)
    try:
        server = Server(("127.0.0.1", 8765), API)
    except OSError as error:
        parser.error(f"Порт 8765 занят, возможно мост уже запущен ({error})")
    prepare_database(args.db)
    with server:
        server.authorization = ("Bearer " + token).encode()
        server.database = args.db
        server.files_root = root
        server.seen = {}
        server.blocked = {}
        server.beats = {}
        server.progress = {}
        server.started = time.time()
        server.mashups = Mashups(remix_tool(args.remix_tool, parser))
        print("VK Multi Audio Upload API доступен на http://127.0.0.1:8765", flush=True)
        print(f"Ключ: {source} · файлы: {root}", flush=True)
        server.serve_forever()


if __name__ == "__main__":
    main()
