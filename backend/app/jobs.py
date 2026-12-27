"""Background work with progress the browser can poll."""
from __future__ import annotations

import logging
import threading
import time
import uuid
from collections.abc import Callable
from concurrent.futures import ThreadPoolExecutor

from .audio import AudioError

log = logging.getLogger("harmony")
_jobs: dict[str, dict] = {}
_lock = threading.Lock()
# Local DSP is CPU bound; voice conversion mostly waits on the network, so it gets its own lane.
_pools = {"dsp": ThreadPoolExecutor(2, "dsp"), "voice": ThreadPoolExecutor(6, "voice")}


class UserError(Exception):
    """An error whose message is written for the person using the app."""


class Job:
    def __init__(self, record: dict):
        self._r = record

    def step(self, message: str, progress: float) -> None:
        self._r.update(message=message, progress=round(progress, 3))


def submit(kind: str, project_id: str, work: Callable[[Job], None], track_id: str | None = None, lane: str = "dsp") -> dict:
    record = {"id": uuid.uuid4().hex, "kind": kind, "projectId": project_id, "trackId": track_id,
              "status": "running", "message": "Waiting to start", "progress": 0.0, "error": None, "at": time.time()}
    with _lock:
        for old in [k for k, r in _jobs.items() if r["status"] != "running" and time.time() - r["at"] > 3600]:
            del _jobs[old]
        _jobs[record["id"]] = record

    def run() -> None:
        try:
            work(Job(record))
            record.update(status="done", progress=1.0)
        except (UserError, AudioError, ValueError) as e:
            log.warning("%s job failed: %s", kind, e)
            record.update(status="failed", error=str(e))
        except Exception:
            log.exception("%s job crashed", kind)
            record.update(status="failed", error="Something went wrong while processing the audio. The server log has details.")

    _pools[lane].submit(run)
    return dict(record)


def get(job_id: str) -> dict | None:
    r = _jobs.get(job_id)
    return dict(r) if r else None


def running(project_id: str) -> list[dict]:
    return [dict(r) for r in list(_jobs.values()) if r["projectId"] == project_id and r["status"] == "running"]
