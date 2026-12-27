"""Melody detection: Spotify Basic Pitch for notes, WORLD Harvest for the fine pitch curve.

Basic Pitch is polyphonic, so a solo voice can produce overlapping harmonics. The f0
curve (which the renderer needs anyway) arbitrates between them to leave one melody line.
"""
from __future__ import annotations

import logging
import os
import threading
import uuid
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import numpy as np
import pyworld as pw
from scipy.ndimage import uniform_filter1d

from .audio import SR, read

FRAME_MS = 5.0
F0_FLOOR, F0_CEIL = 65.0, 1100.0
_model = None
_lock = threading.Lock()
# WORLD releases the GIL, so its work spreads across cores with plain threads.
CPU = ThreadPoolExecutor(max_workers=os.cpu_count() or 2, thread_name_prefix="world")


def _basic_pitch():
    global _model
    with _lock:
        if _model is None:
            logging.getLogger().setLevel(logging.ERROR)  # it warns about every runtime it doesn't find
            from basic_pitch import FilenameSuffix, build_icassp_2022_model_path
            from basic_pitch.inference import Model
            logging.getLogger().setLevel(logging.INFO)
            _model = Model(build_icassp_2022_model_path(FilenameSuffix.onnx))
        return _model


def f0_curve(x: np.ndarray) -> np.ndarray:
    hop = int(SR * FRAME_MS / 1000)
    n = len(x) // hop + 1
    size, pad = 2000, 100  # 10 s blocks with 0.5 s of context

    def block(a: int) -> np.ndarray:
        lo, hi = max(0, a - pad), min(n, a + size + pad)
        seg = x[lo * hop: hi * hop]
        f0, t = pw.harvest(seg, SR, f0_floor=F0_FLOOR, f0_ceil=F0_CEIL, frame_period=FRAME_MS)
        return pw.stonemask(seg, f0, t, SR)[a - lo: min(a + size, n) - lo]

    out = np.concatenate(list(CPU.map(block, range(0, n, size))))
    return np.pad(out, (0, max(0, n - len(out))))[:n]


def to_midi(f0: np.ndarray) -> np.ndarray:
    out = np.full(len(f0), np.nan)
    v = f0 > 0
    out[v] = 69 + 12 * np.log2(f0[v] / 440.0)
    return out


def detect(wav: Path) -> tuple[list[dict], np.ndarray]:
    from basic_pitch.inference import predict

    x = read(wav)
    f0 = f0_curve(x)
    _, _, events = predict(str(wav), _basic_pitch(), onset_threshold=0.5, frame_threshold=0.3,
                           minimum_note_length=80, minimum_frequency=F0_FLOOR, maximum_frequency=F0_CEIL)
    rms = np.sqrt(np.maximum(uniform_filter1d(x**2, 960), 0))[:: int(SR * FRAME_MS / 1000)]
    return reduce_to_melody([(float(s), float(e), int(p), float(a)) for s, e, p, a, _ in events], f0, rms), f0


def reduce_to_melody(events: list[tuple[float, float, int, float]], f0: np.ndarray,
                     rms: np.ndarray | None = None) -> list[dict]:
    """One note at a time from Basic Pitch's polyphonic events."""
    dt = FRAME_MS / 1000
    midi = to_midi(f0)
    kept = []
    for s, e, p, a in events:
        seg = midi[int(s / dt): max(int(e / dt), int(s / dt) + 1)]
        seg = seg[~np.isnan(seg)]
        if len(seg) == 0:
            continue
        # A real sung note agrees with f0 for a good part of its life; harmonics never do.
        agree = float(np.mean(np.abs(seg - p) < 0.9))
        if agree >= 0.3:
            kept.append((s, e, p, a, agree))
    if not kept:
        return []

    n = int(max(e for _, e, *_ in kept) / dt) + 2
    owner = np.full(n, -1)
    score = np.full(n, -np.inf)
    for i, (s, e, p, a, agree) in enumerate(kept):
        lo, hi = int(s / dt), int(e / dt)
        m = np.full(hi - lo, np.nan)
        src = midi[lo:hi]
        m[: len(src)] = src
        dist = np.where(np.isnan(m), 1.0, np.abs(m - p))
        sc = a + agree - np.minimum(dist, 4.0)
        better = sc > score[lo:hi]
        owner[lo:hi][better] = i
        score[lo:hi][better] = sc[better]

    runs: list[list[int]] = []  # [first frame, last frame + 1, event index]
    for f, o in enumerate(owner):
        if o < 0:
            continue
        if runs and runs[-1][2] == o and runs[-1][1] == f:
            runs[-1][1] = f + 1
        else:
            runs.append([f, f + 1, int(o)])

    # Scoops and flips shorter than a real syllable belong to the note they lead into.
    min_frames = int(0.09 / dt)
    i = 0
    while i < len(runs):
        a, b, _ = runs[i]
        if b - a < min_frames and len(runs) > 1:
            if i + 1 < len(runs) and runs[i + 1][0] - b <= 4:
                runs[i + 1][0] = a
            elif i > 0 and a - runs[i - 1][1] <= 4:
                runs[i - 1][1] = b
            runs.pop(i)
            i = max(0, i - 1)
            continue
        i += 1

    peak = float(np.max(rms)) if rms is not None and len(rms) else 1.0
    out: list[dict] = []
    for a, b, o in runs:
        p = kept[o][2]
        if out and out[-1]["pitch"] == p and a * dt - out[-1]["end"] < 0.03:
            # Same pitch again: a new syllable shows as a dip in level or a break in voicing.
            around = slice(max(0, a - 8), a + 8)
            unbroken = not np.isnan(midi[around]).any()
            if unbroken and rms is not None and len(rms[around]):
                unbroken = rms[around].min() > 0.45 * min(rms[max(0, a - 30): a].max(initial=0), rms[a: a + 30].max(initial=0))
            if out[-1]["_o"] == o or unbroken:
                out[-1]["end"] = round(b * dt, 4)
                continue
        level = float(np.mean(rms[a:b]) / peak) if rms is not None and len(rms[a:b]) else kept[o][3]
        out.append({"id": uuid.uuid4().hex[:10], "start": round(a * dt, 4), "end": round(b * dt, 4), "pitch": p,
                    "velocity": round(float(np.clip(0.35 + 0.65 * np.sqrt(level), 0.2, 1.0)), 3), "_o": o})
    for n_ in out:
        n_.pop("_o")
    return out


def warm_up() -> None:
    """Load the model and compile librosa's kernels before the first real request."""
    import tempfile

    import soundfile as sf

    t = np.arange(SR * 2) / SR
    with tempfile.TemporaryDirectory() as d:
        wav = Path(d) / "warm.wav"
        sf.write(wav, 0.3 * np.sin(2 * np.pi * 220 * t), SR)
        detect(wav)
