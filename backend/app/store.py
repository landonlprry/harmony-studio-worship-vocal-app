"""Sessions on disk: one folder each, holding project.json and its audio."""
from __future__ import annotations

import json
import re
import shutil
import threading
import time
import uuid
from collections import defaultdict
from collections.abc import Callable
from pathlib import Path

from .config import settings

_locks: dict[str, threading.RLock] = defaultdict(threading.RLock)
_ID = re.compile(r"^[0-9a-f]{12}$")


class NotFound(Exception):
    pass


def folder(pid: str) -> Path:
    if not _ID.match(pid):
        raise NotFound(pid)
    return settings.data_dir / "projects" / pid


def create(name: str) -> dict:
    pid = uuid.uuid4().hex[:12]
    folder(pid).mkdir(parents=True)
    now = time.time()
    project = {
        "id": pid, "name": name, "createdAt": now, "updatedAt": now,
        "key": {"tonic": "G", "mode": "major"}, "keyEstimate": None, "bpm": 72.0, "beatsPerBar": 4,
        "offset": 0.0, "loopChords": True,
        "chords": [{"symbol": s, "beats": 4} for s in ("G", "D", "Em", "C")],
        "presetId": "modern", "duration": 0.0, "melody": [], "melodyRev": 0,
        "lead": None, "tracks": [], "warnings": [], "reverb": 0.2, "masterVolume": 0.8, "generatedFrom": None,
    }
    _write(project)
    return project


def _write(project: dict) -> None:
    path = folder(project["id"]) / "project.json"
    tmp = path.with_suffix(".tmp")
    tmp.write_text(json.dumps(project))
    tmp.replace(path)


def load(pid: str) -> dict:
    try:
        return json.loads((folder(pid) / "project.json").read_text())
    except FileNotFoundError:
        raise NotFound(pid) from None


def update(pid: str, change: Callable[[dict], None]) -> dict:
    """Read-modify-write under the session's lock."""
    with _locks[pid]:
        project = load(pid)
        change(project)
        project["updatedAt"] = time.time()
        _write(project)
        return project


def list_all() -> list[dict]:
    out = []
    for path in (settings.data_dir / "projects").glob("*/project.json"):
        try:
            p = json.loads(path.read_text())
        except (OSError, ValueError):
            continue
        out.append({k: p[k] for k in ("id", "name", "updatedAt", "duration", "key")} | {"parts": [t["part"] for t in p["tracks"]]})
    return sorted(out, key=lambda p: -p["updatedAt"])


def delete(pid: str) -> None:
    load(pid)
    with _locks[pid]:
        shutil.rmtree(folder(pid))


def track(project: dict, tid: str) -> dict:
    for t in project["tracks"]:
        if t["id"] == tid:
            return t
    raise NotFound(tid)
