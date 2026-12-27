"""Rendering a harmony part with a Kits AI voice."""
from __future__ import annotations

import logging
import uuid

import numpy as np
from fastapi import APIRouter, HTTPException
from pydantic import BaseModel, Field

from . import audio, jobs, kits, mix, store, studio
from .config import settings

log = logging.getLogger("harmony")
router = APIRouter()


class VoiceIn(BaseModel):
    voiceId: str = Field(pattern=r"^\d{1,12}$")
    voiceName: str = Field(min_length=1, max_length=120)
    strength: float = Field(0.5, ge=0, le=1)


@router.get("/api/voices")
def voices() -> dict:
    try:
        return {"voices": kits.list_voices()}
    except jobs.UserError as e:
        raise HTTPException(502, str(e)) from e


@router.post("/api/projects/{pid}/tracks/{tid}/voice", status_code=202)
def render_voice(pid: str, tid: str, body: VoiceIn) -> dict:
    if not settings.kits_api_key:
        raise HTTPException(409, "AI voices aren't connected. Add KITS_API_KEY to backend/.env and restart the server.")
    t = store.track(store.load(pid), tid)
    if not t["guide"] or t["guide"]["rev"] != t["rev"]:
        raise HTTPException(409, f"{t['name']} is still being sung on its new notes. Try again in a moment.")
    if t["voiceJob"] or any(j["trackId"] == tid and j["kind"] == "voice" for j in jobs.running(pid)):
        raise HTTPException(409, f"{t['name']} is already being rendered by Kits AI")
    return jobs.submit("voice", pid, lambda job: convert(job, pid, tid, body), tid, lane="voice")


def _set(pid: str, tid: str, **fields) -> None:
    store.update(pid, lambda p: store.track(p, tid).update(fields))


def convert(job: jobs.Job, pid: str, tid: str, body: VoiceIn) -> None:
    base = store.folder(pid)
    t = store.track(store.load(pid), tid)
    raw = audio.read(base / t["guide"]["raw"])
    peak = float(np.max(np.abs(raw), initial=0))
    if peak == 0:
        raise jobs.UserError("This part has no notes to sing")
    # Private copies: the guide may be re-rendered while Kits works on this one.
    source = f"kits-in-{uuid.uuid4().hex[:10]}.wav"
    audio.write(base / source, raw * (0.89 / peak), "PCM_16")
    try:
        job.step(f"Sending to {body.voiceName}", 0.1)
        kits_id = kits.create_conversion(base / source, body.voiceId, body.strength,
                                         lambda s: job.step(f"Waiting {s}s: Kits takes one part a minute", 0.05))
    except BaseException:
        studio.drop_files(pid, source)
        raise
    pending = {"id": kits_id, "rev": t["rev"], "source": source, "voiceName": body.voiceName}
    # Saved before waiting, so a restart picks up the paid render instead of losing it.
    _set(pid, tid, voiceJob=pending, voice={"id": body.voiceId, "name": body.voiceName})
    collect(job, pid, tid, pending)


def collect(job: jobs.Job, pid: str, tid: str, pending: dict) -> None:
    base = store.folder(pid)
    got = base / f"kits-out-{uuid.uuid4().hex[:10]}"
    wav = got.with_suffix(".wav")
    try:
        job.step(f"{pending['voiceName']} is singing", 0.4)
        try:
            url = kits.wait_for(pending["id"])
        except TimeoutError:
            raise jobs.UserError("Kits AI is taking unusually long. Check your Kits history for the finished vocal.") from None
        job.step("Fitting it to the song", 0.85)
        kits.download(url, got)
        audio.decode(got, wav, settings.max_minutes * 60 + 30)
        sung = mix.align(audio.read(wav), audio.read(base / pending["source"]))
        if studio.save_take(pid, tid, "ai", sung, pending["rev"], {"voiceName": pending["voiceName"]}):
            def use(p: dict) -> None:
                t = store.track(p, tid)
                if t["rev"] == pending["rev"]:  # unless the notes moved on meanwhile
                    t["source"] = "ai"
            store.update(pid, use)
    finally:
        studio.drop_files(pid, got.name, wav.name, pending["source"])
        try:
            _set(pid, tid, voiceJob=None)
        except store.NotFound:
            pass


def resume_all() -> None:
    """Collect conversions that were in progress when the server last stopped."""
    if not settings.kits_api_key:
        return
    for summary in store.list_all():
        for t in store.load(summary["id"])["tracks"]:
            if t.get("voiceJob"):
                log.info("Resuming Kits job %s", t["voiceJob"]["id"])
                jobs.submit("voice", summary["id"], lambda job, pid=summary["id"], tid=t["id"], pending=t["voiceJob"]:
                            collect(job, pid, tid, pending), t["id"], lane="voice")
