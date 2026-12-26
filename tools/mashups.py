"""Пачки автомэшапов для расширения: исходники, сборщик remix-tool и готовые файлы.

У каждого владельца музыки одна папка <remix-tool>/batches/<владелец>: run.json (что сводить),
state.json (ход, его пишет сборщик), src/, out/ и history.json с уже сведёнными парами.
"""
import json
import os
import re
import shutil
import subprocess
import threading
import time
import uuid
from pathlib import Path

OWNER = re.compile(r"-?\d{1,20}")
TRACK = re.compile(r"-?\d{1,20}_\d{1,20}")
SOURCES = {"mp3", "ts", "m4a", "aac"}
MAX_SOURCE = 80 * 1024 * 1024
MAX_PAIRS = 20


class Refused(Exception):
    """Понятный человеку отказ: уходит расширению текстом."""


def read(path, default):
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return default


def write(path, data):
    path.parent.mkdir(parents=True, exist_ok=True)
    temp = path.with_suffix(".tmp")
    temp.write_text(json.dumps(data, ensure_ascii=False), encoding="utf-8")
    os.replace(temp, path)


class Mashups:
    def __init__(self, tool):
        self.tool = tool
        self.lock = threading.RLock()
        self.processes = {}

    @property
    def python(self):
        return self.tool / (".venv/Scripts/python.exe" if os.name == "nt" else ".venv/bin/python")

    def problem(self):
        if not self.tool:
            return "Мост запущен без папки remix-tool. Перезапусти его с --remix-tool."
        if not (self.tool / "automashup_batch.py").is_file() or not self.python.is_file():
            return f"В папке {self.tool} нет сборщика мэшапов."
        return None

    def folder(self, owner):
        if not isinstance(owner, str) or not OWNER.fullmatch(owner):
            raise ValueError("owner: числовой ID")
        if problem := self.problem():
            raise Refused(problem)
        return self.tool / "batches" / owner

    def alive(self, owner):
        process = self.processes.get(owner)
        return process is not None and process.poll() is None

    def run(self, folder, run_id):
        run = read(folder / "run.json", None)
        if not run or run["id"] != run_id:
            raise Refused("Этой пачки больше нет.")
        return run

    def used(self, folder):
        """Пары, которые уже сведены: в прошлых пачках и в этой."""
        state = read(folder / "state.json", {})
        now = [[p["a"], p["b"]] for p in state.get("pairs", []) if p["state"] == "done"]
        return read(folder / "history.json", []) + now

    def view(self, owner):
        if problem := self.problem():
            return {"problem": problem}
        folder = self.folder(owner)
        with self.lock:
            run = read(folder / "run.json", None)
            if not run:
                return {"run": None, "used": self.used(folder)}
            state = read(folder / "state.json", {})
            alive = self.alive(owner)
            tracks = [{k: t[k] for k in ("id", "artist", "title")} | {"have": bool(t.get("file"))} for t in run["tracks"]]
            pairs = [p | {"files": [f | {"taken": not (folder / f["file"]).is_file()} for f in p.get("files", [])]}
                     for p in state.get("pairs", [])]
            return {"used": self.used(folder), "run": {
                "id": run["id"], "count": run["count"], "createdAt": run["createdAt"], "tracks": tracks, "pairs": pairs,
                "alive": alive, "stage": state.get("stage"), "text": state.get("text"),
                "percent": state.get("percent"), "error": None if alive else state.get("error"),
            }}

    def new(self, owner, count, tracks, mark=""):
        folder = self.folder(owner)
        if type(count) is not int or not 1 <= count <= MAX_PAIRS:
            raise ValueError(f"count: от 1 до {MAX_PAIRS}")
        if not isinstance(tracks, list) or not 2 <= len(tracks) <= MAX_PAIRS * 4:
            raise ValueError("tracks: список треков")
        rows = []
        for track in tracks:
            if not isinstance(track, dict) or not TRACK.fullmatch(str(track.get("id"))):
                raise ValueError("tracks: у каждого трека нужен id")
            rows.append({"id": track["id"], "artist": str(track.get("artist") or "")[:200],
                         "title": str(track.get("title") or "")[:200]})
        if len({row["id"] for row in rows}) != len(rows):
            raise ValueError("tracks: треки повторяются")
        with self.lock:
            if read(folder / "run.json", None):
                raise Refused("Прошлая пачка ещё не закончена.")
            run = {"id": uuid.uuid4().hex, "owner": owner, "count": count, "createdAt": time.time(),
                   "mark": str(mark or "")[:60], "tracks": rows, "used": self.used(folder)}
            write(folder / "run.json", run)
        return self.view(owner)

    def drop(self, owner):
        """Пачка закончена или брошена: сведённые пары остаются в истории, файлы уходят."""
        folder = self.folder(owner)
        self.stop(owner)
        with self.lock:
            history = self.used(folder)
            # сначала история и run.json: недоудалённая папка не должна воскреснуть пачкой
            write(folder / "history.json", history)
            for name in ("run.json", "state.json", "log.txt"):
                (folder / name).unlink(missing_ok=True)
            for name in ("src", "out", "work", "analysis"):
                shutil.rmtree(folder / name, ignore_errors=True)
        return self.view(owner)

    def source(self, owner, run_id, track_id, ext, offset, total, body):
        """Исходник приходит кусками по порядку; последний кладёт файл на место."""
        folder = self.folder(owner)
        if ext not in SOURCES or not 0 < total <= MAX_SOURCE or not 0 <= offset < total or not body:
            raise ValueError("неподходящий кусок файла")
        with self.lock:
            run = self.run(folder, run_id)
            index = next((i for i, t in enumerate(run["tracks"]) if t["id"] == track_id), None)
            if index is None:
                raise ValueError("такого трека в пачке нет")
            (folder / "src").mkdir(parents=True, exist_ok=True)
            part = folder / "src" / f"{index}.part"
            size = part.stat().st_size if offset and part.exists() else 0
            if size != offset or offset + len(body) > total:
                raise ValueError("куски файла пришли не по порядку")
            with part.open("ab" if offset else "wb") as stream:
                stream.write(body)
            if offset + len(body) < total:
                return {"received": offset + len(body)}
            name = f"src/{index}.{ext}"
            os.replace(part, folder / name)
            run["tracks"][index]["file"] = name
            write(folder / "run.json", run)
        return {"received": total}

    def start(self, owner, run_id):
        folder = self.folder(owner)
        with self.lock:
            run = self.run(folder, run_id)
            if any(self.alive(other) for other in self.processes):
                if self.alive(owner):
                    return self.view(owner)
                raise Refused("Сейчас сводится пачка другого сообщества.")
            if sum(bool(t.get("file")) for t in run["tracks"]) < 2:
                raise Refused("Для пачки не хватает скачанных треков.")
            # трек, который не скачался, в пары не идёт
            write(folder / "run.json", run | {"tracks": [t for t in run["tracks"] if t.get("file")]})
            with (folder / "log.txt").open("ab") as log:
                self.processes[owner] = subprocess.Popen(
                    [str(self.python), "-X", "utf8", "-B", str(self.tool / "automashup_batch.py"), str(folder)],
                    cwd=self.tool, stdin=subprocess.PIPE, stdout=log, stderr=log,
                    creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
        return self.view(owner)

    def stop(self, owner):
        """Сборщик живёт, пока открыт его stdin: закроется мост, остановится и он."""
        process = self.processes.pop(owner, None)
        if process is None:
            return
        try:
            process.stdin.close()
            process.wait(timeout=15)
        except (OSError, subprocess.TimeoutExpired):
            process.kill()
            process.wait(timeout=5)

    def file(self, owner, pair, way):
        folder = self.folder(owner)
        pairs = read(folder / "state.json", {}).get("pairs", [])
        files = pairs[pair].get("files", []) if pair < len(pairs) else []
        path = folder / files[way]["file"] if way < len(files) else None
        return path if path and path.is_file() else None

    def taken(self, owner, run_id, files):
        """Расширение сохранило копии у себя, здесь файлы больше не нужны."""
        folder = self.folder(owner)
        with self.lock:
            self.run(folder, run_id)
            for pair, way in files:
                if path := self.file(owner, int(pair), int(way)):
                    path.unlink()
        return self.view(owner)

    def handle(self, action, body):
        owner, run_id = body.get("owner"), body.get("run")
        if action == "view":
            return self.view(owner)
        if action == "new":
            return self.new(owner, body.get("count"), body.get("tracks"), body.get("mark"))
        if action == "start":
            return self.start(owner, run_id)
        if action == "stop":
            self.stop(owner)
            return self.view(owner)
        if action == "drop":
            return self.drop(owner)
        if action == "taken":
            return self.taken(owner, run_id, body.get("files") or [])
        return None
