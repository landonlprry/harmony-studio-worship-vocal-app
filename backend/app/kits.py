"""Client for the Kits AI voice conversion API (https://docs.kits.ai/api-reference).

The key is read from server settings and only ever sent to Kits.
"""
from __future__ import annotations

import re
import threading
import time
from collections.abc import Callable
from pathlib import Path

import httpx

from .config import settings
from .jobs import UserError

POST_INTERVAL = 61.0  # Kits allows one conversion request per account per minute
POLL_SECONDS = 4.0
CACHE_SECONDS = 900
_post_lock = threading.Lock()
_next_post = 0.0
_voices: tuple[float, list[dict]] | None = None


def _client(timeout: float = 30) -> httpx.Client:
    if not settings.kits_api_key:
        raise UserError("AI voices aren't connected. Add KITS_API_KEY to backend/.env and restart the server.")
    return httpx.Client(base_url=settings.kits_base_url, timeout=timeout,
                        headers={"Authorization": f"Bearer {settings.kits_api_key}"})


def _check(res: httpx.Response) -> dict:
    # The docs promise 401 for a bad key; the live service answers 403 "Invalid api key format".
    if res.status_code == 401 or (res.status_code == 403 and "api key" in res.text.lower()):
        raise UserError("Kits AI rejected the API key. Check KITS_API_KEY on the server.")
    if res.status_code in (402, 403):
        raise UserError("Kits AI refused this request. Check that your Kits plan includes API access and has credits left.")
    if res.status_code == 422:
        raise UserError(f"Kits AI couldn't use this request: {res.text[:200]}")
    if res.status_code == 429:
        raise UserError("Kits AI's rate limit was reached. Wait a minute and try again.")
    if res.is_error:
        raise UserError(f"Kits AI returned an error ({res.status_code}). Try again in a few minutes.")
    try:
        data = res.json()
    except ValueError:
        data = None
    if not isinstance(data, dict):
        raise UserError("Kits AI sent a reply this app doesn't understand. Its API may have changed.")
    return data


def _get(client: httpx.Client, path: str, params: dict | None = None) -> dict:
    """GETs are free to repeat, so ride out brief trouble."""
    for attempt in range(4):
        try:
            res = client.get(path, params=params)
            if res.status_code != 429 and res.status_code < 500 or attempt == 3:
                return _check(res)
        except httpx.TransportError as e:
            if attempt == 3:
                raise UserError("Kits AI can't be reached right now. Check the server's internet connection.") from e
        time.sleep(POLL_SECONDS * (attempt + 1) / 2)
    raise AssertionError


def gender_of(title: str, tags: list[str]) -> str | None:
    """Kits has no gender field; its own voices say it in the title or tags ("Male Pop")."""
    words = set(re.findall(r"[a-z]+", " ".join([title, *tags]).lower()))
    female = bool(words & {"female", "woman", "soprano", "alto", "mezzo"})
    male = bool(words & {"male", "man", "tenor", "baritone", "bass"})
    return None if female == male else "female" if female else "male"


def list_voices() -> list[dict]:
    global _voices
    if _voices and time.time() - _voices[0] < CACHE_SECONDS:
        return _voices[1]
    with _client() as client:
        def pages(**extra: str) -> list[dict]:
            out, page = [], 1
            while page <= 30:
                body = _get(client, "/voice-models", {"order": "asc", "page": page, "perPage": 100, **extra})
                out += body.get("data") or []
                if page >= int((body.get("meta") or {}).get("lastPage") or 1):
                    break
                page += 1
            return out

        instruments = {m["id"] for m in pages(instruments="true")}
        voices = []
        for m in pages():
            if m["id"] in instruments or m.get("isUsable") is False:
                continue
            tags = [str(t) for t in m.get("tags") or []]
            voices.append({"id": str(m["id"]), "name": m.get("title") or f"Voice {m['id']}", "tags": tags,
                           "gender": gender_of(m.get("title") or "", tags), "image": m.get("imageUrl"), "demo": m.get("demoUrl")})
    voices.sort(key=lambda v: v["name"].lower())
    _voices = (time.time(), voices)
    return voices


def create_conversion(wav: Path, voice_id: str, strength: float, waiting: Callable[[int], None]) -> str:
    """Queue a conversion and return its Kits job id. Calls `waiting(seconds)` while holding for the rate limit."""
    global _next_post
    with _post_lock, _client(timeout=300) as client:
        for attempt in range(3):
            while (left := _next_post - time.monotonic()) > 0:
                waiting(int(left) + 1)
                time.sleep(min(left, 1.0))
            _next_post = time.monotonic() + POST_INTERVAL
            try:
                with wav.open("rb") as f:
                    res = client.post("/voice-conversions", files={"soundFile": ("harmony.wav", f, "audio/wav")}, data={
                        "voiceModelId": voice_id, "conversionStrength": str(strength),
                        "modelVolumeMix": "0",  # keep the lead's dynamics
                        "pitchShift": "0",      # the notes are already right
                    })
            except httpx.TransportError as e:
                # The request may have arrived, and retrying could be charged twice.
                raise UserError("The connection to Kits AI dropped while sending. Check your Kits history before trying again.") from e
            if res.status_code == 429 and attempt < 2:
                continue  # refused, not charged
            job = _check(res)
            if "id" not in job:
                raise UserError("Kits AI sent a reply this app doesn't understand. Its API may have changed.")
            return str(job["id"])
    raise AssertionError


def wait_for(job_id: str) -> str:
    """Poll until the conversion ends. Returns the signed URL of its output."""
    deadline = time.monotonic() + settings.kits_timeout_minutes * 60
    with _client() as client:
        while time.monotonic() < deadline:
            job = _get(client, f"/voice-conversions/{job_id}")
            status = job.get("status")
            if status == "success":
                url = job.get("outputFileUrl") or job.get("lossyOutputFileUrl")
                if not url:
                    raise UserError("Kits AI finished but didn't return any audio. Check your Kits history.")
                return url
            if status in ("error", "cancelled"):
                raise UserError("Kits AI couldn't convert this part. Try another voice, or try again later.")
            time.sleep(POLL_SECONDS)
    raise TimeoutError


def download(url: str, dst: Path) -> None:
    """The URL is pre-signed for storage, so the API key is deliberately not sent with it."""
    try:
        with httpx.stream("GET", url, timeout=120, follow_redirects=True) as res:
            res.raise_for_status()
            with dst.open("wb") as f:
                for chunk in res.iter_bytes():
                    f.write(chunk)
    except httpx.HTTPError as e:
        raise UserError("The finished AI vocal couldn't be downloaded. Open the voice panel and try again.") from e
