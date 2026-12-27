from __future__ import annotations

import hashlib
import hmac
import io
import logging
import re
import threading
import uuid
import zipfile
from contextlib import asynccontextmanager
from typing import Annotated, Literal
from urllib.parse import quote

import soundfile as sf
from fastapi import FastAPI, File, Form, HTTPException, Request, Response, UploadFile
from fastapi.responses import FileResponse, JSONResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field, field_validator, model_validator

from . import audio, jobs, midi, mix, pitch, store, studio, voices
from .config import settings
from .presets import PART_ORDER, PARTS, PRESETS
from .theory import parse_chord, parse_note_name

logging.basicConfig(level=logging.INFO)
log = logging.getLogger("harmony")


@asynccontextmanager
async def lifespan(_: FastAPI):
    (settings.data_dir / "projects").mkdir(parents=True, exist_ok=True)
    threading.Thread(target=_warm, daemon=True).start()
    voices.resume_all()
    yield


def _warm() -> None:
    try:
        pitch.warm_up()
        log.info("Basic Pitch is ready")
    except Exception:
        log.exception("Warm-up failed; the first analysis will be slower or fail")


app = FastAPI(title="Harmony Studio", lifespan=lifespan, docs_url="/api/docs", openapi_url="/api/openapi.json")
app.include_router(voices.router)


# ---------------------------------------------------------------- access

def _token() -> str:
    return hmac.new(settings.studio_access_code.encode(), b"harmony-studio", hashlib.sha256).hexdigest()


@app.middleware("http")
async def require_access(request: Request, call_next):
    path = request.url.path
    if settings.studio_access_code and path.startswith("/api") and path not in ("/api/login", "/api/health"):
        if not hmac.compare_digest(request.cookies.get("studio", ""), _token()):
            return JSONResponse({"detail": "Enter the studio access code"}, 401)
    return await call_next(request)


class Login(BaseModel):
    code: str


@app.post("/api/login")
def login(body: Login, request: Request, response: Response) -> dict:
    if not hmac.compare_digest(body.code.encode(), settings.studio_access_code.encode()):
        raise HTTPException(403, "That code isn't right")
    secure = request.url.scheme == "https" or request.headers.get("x-forwarded-proto") == "https"
    response.set_cookie("studio", _token(), httponly=True, samesite="strict", secure=secure, max_age=60 * 60 * 24 * 60)
    return {"ok": True}


@app.exception_handler(store.NotFound)
async def not_found(_: Request, __: store.NotFound):
    return JSONResponse({"detail": "That session or track no longer exists"}, 404)


# ---------------------------------------------------------------- models

class KeyIn(BaseModel):
    tonic: str
    mode: Literal["major", "minor"]

    @field_validator("tonic")
    @classmethod
    def _tonic(cls, v: str) -> str:
        parse_note_name(v)
        return v


class ChordIn(BaseModel):
    symbol: str = Field(max_length=16)
    beats: float = Field(gt=0, le=64)

    @field_validator("symbol")
    @classmethod
    def _symbol(cls, v: str) -> str:
        parse_chord(v)
        return v.strip()


class NoteIn(BaseModel):
    id: str = Field(max_length=32)
    start: float = Field(ge=0)
    end: float
    pitch: int = Field(ge=24, le=96)
    velocity: float = Field(0.8, ge=0, le=1)

    @model_validator(mode="after")
    def _length(self):
        if self.end - self.start < 0.03:
            raise ValueError("A note is too short")
        return self


class NotesIn(BaseModel):
    notes: list[NoteIn] = Field(max_length=5000)

    def one_voice(self, duration: float) -> list[dict]:
        """A singer has one note at a time: a later note cuts off the one before it."""
        notes = sorted((n.model_dump() for n in self.notes), key=lambda n: n["start"])
        for a, b in zip(notes, notes[1:]):
            a["end"] = min(a["end"], b["start"])
        for n in notes:
            n["end"] = min(n["end"], duration)
        return [n for n in notes if n["end"] - n["start"] >= 0.03]


class ProjectIn(BaseModel):
    name: str = Field("Untitled song", min_length=1, max_length=120)


class ProjectPatch(BaseModel):
    name: str | None = Field(None, min_length=1, max_length=120)
    key: KeyIn | None = None
    bpm: float | None = Field(None, ge=30, le=240)
    beatsPerBar: int | None = Field(None, ge=2, le=12)
    offset: float | None = Field(None, ge=0, le=60)
    loopChords: bool | None = None
    chords: list[ChordIn] | None = Field(None, max_length=400)
    reverb: float | None = Field(None, ge=0, le=1)
    masterVolume: float | None = Field(None, ge=0, le=1.5)


class ChannelPatch(BaseModel):
    volume: float | None = Field(None, ge=0, le=2)
    pan: float | None = Field(None, ge=-1, le=1)
    muted: bool | None = None
    solo: bool | None = None


class TrackPatch(ChannelPatch):
    source: Literal["guide", "ai"] | None = None


class GenerateIn(BaseModel):
    presetId: str
    parts: list[str] = Field(min_length=1)

    @model_validator(mode="after")
    def _known(self):
        if self.presetId not in PRESETS or any(p not in PARTS for p in self.parts):
            raise ValueError("Unknown preset or part")
        return self


def view(p: dict) -> dict:
    """What the browser sees. Files become versioned URLs."""
    base = f"/api/projects/{p['id']}/audio"

    def take(t: dict, slot: str) -> dict | None:
        a = t[slot]
        return a and {"url": f"{base}/{a['file']}", "current": a["rev"] == t["rev"], "voiceName": a.get("voiceName")}

    out = {k: v for k, v in p.items() if k not in ("lead", "tracks", "generatedFrom")}
    out["lead"] = p["lead"] and {k: p["lead"][k] for k in ("volume", "pan", "muted", "solo")} | {"url": f"{base}/{p['lead']['file']}"}
    out["tracks"] = [{k: t[k] for k in ("id", "part", "name", "notes", "rev", "edited", "volume", "pan", "muted", "solo", "source", "voice")}
                     | {"guide": take(t, "guide"), "ai": take(t, "ai")} for t in p["tracks"]]
    out["outdated"] = bool(p["tracks"]) and p["generatedFrom"] != studio.signature(p)
    out["jobs"] = jobs.running(p["id"])
    return out


# ---------------------------------------------------------------- setup

@app.get("/api/health")
def health() -> dict:
    return {"ok": True}


@app.get("/api/config")
def config() -> dict:
    return {
        "parts": [{"id": k, "name": PARTS[k]["name"], "low": PARTS[k]["low"], "high": PARTS[k]["high"], "voice": PARTS[k]["voice"]}
                  for k in PART_ORDER],
        "presets": [{"id": p.id, "name": p.name, "blurb": p.blurb, "parts": p.parts} for p in PRESETS.values()],
        "voicesConfigured": bool(settings.kits_api_key),
        "maxMinutes": settings.max_minutes,
    }


@app.get("/api/impulse/{preset_id}.wav")
def impulse(preset_id: str) -> Response:
    if preset_id not in PRESETS:
        raise HTTPException(404)
    buf = io.BytesIO()
    sf.write(buf, mix.impulse(preset_id), audio.SR, format="WAV", subtype="FLOAT")
    return Response(buf.getvalue(), media_type="audio/wav", headers={"Cache-Control": "max-age=3600"})


# ---------------------------------------------------------------- sessions

@app.get("/api/projects")
def list_projects() -> list[dict]:
    return store.list_all()


@app.post("/api/projects", status_code=201)
def create_project(body: ProjectIn) -> dict:
    return view(store.create(body.name.strip() or "Untitled song"))


@app.get("/api/projects/{pid}")
def get_project(pid: str) -> dict:
    return view(store.load(pid))


@app.patch("/api/projects/{pid}")
def patch_project(pid: str, body: ProjectPatch) -> dict:
    changes = body.model_dump(exclude_none=True)
    return view(store.update(pid, lambda p: p.update(changes)))


@app.delete("/api/projects/{pid}", status_code=204)
def delete_project(pid: str) -> None:
    if jobs.running(pid):
        raise HTTPException(409, "This session is still processing. Delete it when that finishes.")
    store.delete(pid)


@app.get("/api/jobs/{job_id}")
def get_job(job_id: str) -> dict:
    job = jobs.get(job_id)
    if not job:
        raise HTTPException(404, "The server restarted before this finished. Try it again.")
    return job


# ---------------------------------------------------------------- lead vocal

@app.post("/api/projects/{pid}/lead", status_code=202)
def upload_lead(pid: str, file: Annotated[UploadFile, File()], offset: Annotated[float | None, Form(ge=0, le=60)] = None) -> dict:
    store.load(pid)
    if jobs.running(pid):
        raise HTTPException(409, "This session is still processing. Try again when that finishes.")
    path = store.folder(pid) / f"upload-{uuid.uuid4().hex}"
    limit, size = settings.max_upload_mb * 1024 * 1024, 0
    with path.open("wb") as f:
        while chunk := file.file.read(1 << 20):
            size += len(chunk)
            if size > limit:
                break
            f.write(chunk)
    if size > limit:
        path.unlink()
        raise HTTPException(413, f"That file is larger than {settings.max_upload_mb} MB")
    return jobs.submit("analyse", pid, lambda job: studio.analyse(job, pid, path, offset))


@app.patch("/api/projects/{pid}/lead")
def patch_lead(pid: str, body: ChannelPatch) -> dict:
    def change(p: dict) -> None:
        if not p["lead"]:
            raise HTTPException(409, "There is no lead vocal yet")
        p["lead"].update(body.model_dump(exclude_none=True))
    return view(store.update(pid, change))


@app.put("/api/projects/{pid}/melody")
def put_melody(pid: str, body: NotesIn) -> dict:
    """Correct the detected melody. Rendered parts depend on it, so they need singing again."""
    def change(p: dict) -> None:
        p["melody"] = body.one_voice(p["duration"])
        p["melodyRev"] += 1
        for t in p["tracks"]:
            t.update(rev=studio.new_rev(), source="guide")
    return view(store.update(pid, change))


# ---------------------------------------------------------------- harmonies

@app.post("/api/projects/{pid}/harmonies", status_code=202)
def generate(pid: str, body: GenerateIn) -> dict:
    p = store.load(pid)
    if not p["lead"]:
        raise HTTPException(409, "Record or upload a lead vocal first")
    if jobs.running(pid):
        raise HTTPException(409, "This session is still processing. Try again when that finishes.")
    return jobs.submit("generate", pid, lambda job: studio.write_harmonies(job, pid, body.presetId, body.parts))


@app.patch("/api/projects/{pid}/tracks/{tid}")
def patch_track(pid: str, tid: str, body: TrackPatch) -> dict:
    return view(store.update(pid, lambda p: store.track(p, tid).update(body.model_dump(exclude_none=True))))


@app.delete("/api/projects/{pid}/tracks/{tid}")
def delete_track(pid: str, tid: str) -> dict:
    old: list[str] = []

    def change(p: dict) -> None:
        old.extend(studio.track_files(store.track(p, tid)))
        p["tracks"] = [t for t in p["tracks"] if t["id"] != tid]
    p = store.update(pid, change)
    studio.drop_files(pid, *old)
    return view(p)


@app.put("/api/projects/{pid}/tracks/{tid}/notes")
def put_notes(pid: str, tid: str, body: NotesIn) -> dict:
    def change(p: dict) -> None:
        store.track(p, tid).update(notes=body.one_voice(p["duration"]), rev=studio.new_rev(), edited=True, source="guide")
    return view(store.update(pid, change))


@app.post("/api/projects/{pid}/tracks/{tid}/render", status_code=202)
def render_track(pid: str, tid: str) -> dict:
    name = store.track(store.load(pid), tid)["name"]

    def work(job: jobs.Job) -> None:
        job.step(f"Singing {name.lower()}", 0.2)
        studio.render_guide(pid, tid)
    return jobs.submit("render", pid, work, tid)


# ---------------------------------------------------------------- audio and exports

@app.get("/api/projects/{pid}/audio/{name}")
def get_audio(pid: str, name: str) -> FileResponse:
    path = store.folder(pid) / name
    if not re.fullmatch(r"[a-z0-9-]+\.wav", name) or not path.exists():
        raise HTTPException(404, "That audio has been replaced. Reload the session.")
    return FileResponse(path, media_type="audio/wav", headers={"Cache-Control": "private, max-age=31536000, immutable"})


def _attachment(filename: str) -> dict[str, str]:
    ascii_name = re.sub(r"[^A-Za-z0-9 ._()-]", "_", filename)
    return {"Content-Disposition": f"attachment; filename=\"{ascii_name}\"; filename*=UTF-8''{quote(filename)}"}


def _title(p: dict) -> str:
    return re.sub(r"[\\/:*?\"<>|\r\n]+", " ", p["name"]).strip() or "Harmony Studio"


def _stem(p: dict, t: dict) -> tuple[str, str]:
    """(file on disk, label) for a track, refusing to export audio that no longer matches its notes."""
    take = studio.active_take(t)
    if not take or take["rev"] != t["rev"]:
        raise HTTPException(409, f"{t['name']} has changed since it was last sung. Render it again before exporting.")
    return take["file"], f"{t['name']} ({take['voiceName']})" if take.get("voiceName") else t["name"]


@app.get("/api/projects/{pid}/export/mix.wav")
def export_mix(pid: str, lead: bool = True) -> Response:
    p = store.load(pid)
    if not p["lead"]:
        raise HTTPException(409, "There is nothing to export yet")
    channels = [p["lead"], *p["tracks"]]
    chosen = [c for c, on in zip(channels, mix.audible(channels)) if on and (lead or c is not p["lead"])]
    if not chosen:
        raise HTTPException(409, "Every track is muted, so the mix would be silent")
    base = store.folder(pid)
    stems = [(audio.read(base / (c["file"] if c is p["lead"] else _stem(p, c)[0])), c) for c in chosen]
    y = mix.mixdown(stems, p["presetId"], p["reverb"], p["masterVolume"])
    buf = io.BytesIO()
    sf.write(buf, y, audio.SR, format="WAV", subtype="PCM_24")
    name = f"{_title(p)} - {'Vocal mix' if lead else 'Harmony mix'}.wav"
    return Response(buf.getvalue(), media_type="audio/wav", headers=_attachment(name))


@app.get("/api/projects/{pid}/export/parts.mid")
def export_all_midi(pid: str) -> Response:
    p = store.load(pid)
    data = midi.to_midi_bytes([("Lead", p["melody"])] + [(t["name"], t["notes"]) for t in p["tracks"]], p["bpm"], p["beatsPerBar"])
    return Response(data, media_type="audio/midi", headers=_attachment(f"{_title(p)} - All parts.mid"))


@app.get("/api/projects/{pid}/export/stems.zip")
def export_stems(pid: str) -> Response:
    p = store.load(pid)
    if not p["lead"]:
        raise HTTPException(409, "There is nothing to export yet")
    base = store.folder(pid)
    files = [(p["lead"]["file"], "Lead", p["melody"])] + [(*_stem(p, t), t["notes"]) for t in p["tracks"]]
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_STORED) as z:
        for file, label, notes in files:
            z.write(base / file, f"{label}.wav")
            z.writestr(f"{label}.mid", midi.to_midi_bytes([(label, notes)], p["bpm"], p["beatsPerBar"]))
    return Response(buf.getvalue(), media_type="application/zip", headers=_attachment(f"{_title(p)} - Stems.zip"))


@app.get("/api/projects/{pid}/export/{which}.{ext}")
def export_track(pid: str, which: str, ext: Literal["wav", "mid"]) -> Response:
    """`which` is a track id, or "lead"."""
    p = store.load(pid)
    if not p["lead"]:
        raise HTTPException(409, "There is nothing to export yet")
    t = None if which == "lead" else store.track(p, which)
    if ext == "mid":
        name, notes = (t["name"], t["notes"]) if t else ("Lead", p["melody"])
        return Response(midi.to_midi_bytes([(name, notes)], p["bpm"], p["beatsPerBar"]), media_type="audio/midi",
                        headers=_attachment(f"{_title(p)} - {name}.mid"))
    file, label = _stem(p, t) if t else (p["lead"]["file"], "Lead")
    return FileResponse(store.folder(pid) / file, media_type="audio/wav", headers=_attachment(f"{_title(p)} - {label}.wav"))


if settings.frontend_dir.exists():
    app.mount("/", StaticFiles(directory=settings.frontend_dir, html=True), name="frontend")
