"""The work behind the API: analysing a lead, writing parts and rendering them."""
from __future__ import annotations

import hashlib
import json
import uuid
import zlib
from pathlib import Path

import numpy as np

from . import audio, harmony, mix, pitch, render, store
from .config import settings
from .jobs import Job, UserError
from .presets import PART_ORDER, PARTS, PRESETS
from .theory import chord_timeline, estimate_key, make_key


def new_rev() -> str:
    return uuid.uuid4().hex[:10]


def signature(p: dict) -> str:
    """Everything the harmony notes were derived from."""
    basis = [[(n["start"], n["end"], n["pitch"]) for n in p["melody"]], p["key"], p["chords"], p["bpm"], p["offset"], p["loopChords"]]
    return hashlib.sha1(json.dumps(basis).encode()).hexdigest()[:12]


def drop_files(pid: str, *names: str | None) -> None:
    for name in names:
        if name:
            (store.folder(pid) / name).unlink(missing_ok=True)


def lead_arrays(pid: str, project: dict) -> tuple[np.ndarray, np.ndarray]:
    base = store.folder(pid)
    return audio.read(base / project["lead"]["file"]), np.load(base / project["lead"]["f0"])


def analyse(job: Job, pid: str, upload: Path, offset: float | None) -> None:
    base = store.folder(pid)
    rev = new_rev()
    wav, f0_path = base / f"lead-{rev}.wav", base / f"lead-{rev}.npy"
    try:
        job.step("Reading the audio", 0.1)
        seconds = audio.decode(upload, wav, settings.max_minutes * 60)
        job.step("Listening for the melody", 0.3)
        melody, f0 = pitch.detect(wav)
        if not melody:
            raise UserError("No sung melody was found. Record a single voice, close to the mic, without backing music.")
        np.save(f0_path, f0)
        rms = audio.active_rms(audio.read(wav))
    except BaseException:
        wav.unlink(missing_ok=True)
        f0_path.unlink(missing_ok=True)
        raise
    finally:
        upload.unlink(missing_ok=True)

    old: list[str] = []

    def change(p: dict) -> None:
        if p["lead"]:
            old.extend([p["lead"]["file"], p["lead"]["f0"]])
        for t in p["tracks"]:
            old.extend(f for f in track_files(t))
        channel = {k: p["lead"][k] for k in ("volume", "pan", "muted", "solo")} if p["lead"] else {
            "volume": 1.0, "pan": 0.0, "muted": False, "solo": False}
        p.update(lead={"file": wav.name, "f0": f0_path.name, "rms": rms, **channel}, duration=round(seconds, 4),
                 melody=melody, melodyRev=p["melodyRev"] + 1, keyEstimate=estimate_key(melody), tracks=[],
                 warnings=[], generatedFrom=None)
        if offset is not None:
            p["offset"] = offset

    store.update(pid, change)
    drop_files(pid, *old)


def track_files(t: dict) -> list[str]:
    return [f for a in (t["guide"], t["ai"]) if a for f in (a.get("file"), a.get("raw")) if f]


def seed_for(part: str) -> int:
    return zlib.crc32(part.encode())


def write_harmonies(job: Job, pid: str, preset_id: str, parts: list[str]) -> None:
    project = store.load(pid)
    if not project["lead"]:
        raise UserError("Record or upload a lead vocal first")
    preset = PRESETS[preset_id]
    parts = [p for p in PART_ORDER if p in parts]
    job.step("Writing the parts", 0.05)
    spans = chord_timeline(project["chords"], project["bpm"], project["offset"], project["duration"], project["loopChords"])
    notes, warnings = harmony.generate(project["melody"], spans, make_key(**project["key"]), preset, parts)

    previous = {t["part"]: t for t in project["tracks"]}
    sig = signature(project)
    pans = _pans(parts, preset.width)
    tracks = []
    for part in parts:
        keep = previous.get(part, {})
        tracks.append({
            "id": uuid.uuid4().hex[:10], "part": part, "name": PARTS[part]["name"], "presetId": preset_id,
            "notes": notes[part], "rev": new_rev(), "edited": False,
            "volume": round(10 ** (preset.level_db / 20), 3), "pan": pans[part], "muted": False, "solo": False,
            "guide": None, "ai": None, "source": "guide", "voice": keep.get("voice"), "voiceJob": None,
        })
    old: list[str] = []

    def change(p: dict) -> None:
        for t in p["tracks"]:
            old.extend(track_files(t))
        p.update(tracks=tracks, warnings=warnings, presetId=preset_id, reverb=preset.reverb_mix, generatedFrom=sig)

    store.update(pid, change)
    drop_files(pid, *old)
    x, f0 = lead_arrays(pid, project)
    takes = render.resing(x, f0, project["melody"], [_part(t) for t in tracks],
                          lambda done: job.step("Singing the parts", 0.1 + 0.75 * done))
    for i, (t, raw) in enumerate(zip(tracks, takes)):
        job.step(f"Finishing {t['name'].lower()}", 0.85 + 0.15 * i / len(tracks))
        save_take(pid, t["id"], "guide", raw, t["rev"], {"notes": t["notes"], "melodyRev": project["melodyRev"]})


def _part(t: dict) -> render.Part:
    preset = PRESETS[t["presetId"]]
    return render.Part(t["notes"], preset.correction, preset.glide_ms, PARTS[t["part"]]["formant"])


def _pans(parts: list[str], width: float) -> dict[str, float]:
    """Octave doubles stay central, harmonies fan out alternately."""
    sides = [p for p in parts if "octave" not in PARTS[p] and p != "bass"]
    spots = {1: [0.35], 2: [-0.6, 0.6], 3: [-0.7, 0.7, 0.2]}.get(len(sides), [])
    out = {p: 0.0 for p in parts}
    out.update({p: round(s * width, 2) for p, s in zip(sides, spots)})
    return out


def render_guide(pid: str, tid: str) -> None:
    """Re-sing the lead on this track's current notes. Does nothing if the audio is already current."""
    project = store.load(pid)
    try:
        t = store.track(project, tid)
    except store.NotFound:
        return  # replaced while this was queued
    if t["guide"] and t["guide"]["rev"] == t["rev"]:
        return
    x, f0 = lead_arrays(pid, project)
    part, old = _part(t), t["guide"]
    if old and old.get("melodyRev") == project["melodyRev"]:
        part.previous = (audio.read(store.folder(pid) / old["raw"]), old["notes"])
    raw = render.resing(x, f0, project["melody"], [part])[0]
    save_take(pid, tid, "guide", raw, t["rev"], {"notes": t["notes"], "melodyRev": project["melodyRev"]})


def save_take(pid: str, tid: str, slot: str, raw: np.ndarray, rev: str, extra: dict) -> bool:
    """Store a take in the guide or ai slot. Returns False if its track is gone."""
    project = store.load(pid)
    try:
        t = store.track(project, tid)
    except store.NotFound:
        return False
    base = store.folder(pid)
    name = f"{slot}-{tid}-{new_rev()}"
    peak = float(np.max(np.abs(raw), initial=0))
    audio.write(base / f"{name}-raw.wav", raw, "FLOAT")
    stem = mix.finish(raw, project["lead"]["rms"], PRESETS[t["presetId"]], seed_for(t["part"])) if peak > 0 else raw
    audio.write(base / f"{name}.wav", stem)
    old: list[str] = []
    saved = False

    def change(p: dict) -> None:
        nonlocal saved
        for tr in p["tracks"]:
            if tr["id"] == tid:
                if tr[slot]:
                    old.extend([tr[slot]["file"], tr[slot]["raw"]])
                tr[slot] = {"file": f"{name}.wav", "raw": f"{name}-raw.wav", "rev": rev, **extra}
                saved = True

    store.update(pid, change)
    drop_files(pid, *(old if saved else [f"{name}.wav", f"{name}-raw.wav"]))
    return saved


def active_take(t: dict) -> dict | None:
    return (t["ai"] if t["source"] == "ai" else None) or t["guide"]
