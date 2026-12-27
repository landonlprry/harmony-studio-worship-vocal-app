"""Makes a sung test vocal with real words: flite speaks, WORLD stretches the vowels and sings them.

It is a synthetic signal for tests only. The app never uses it.
"""
from __future__ import annotations

import subprocess
from pathlib import Path

import numpy as np
import pyworld as pw
import soundfile as sf

SR = 48000


def sing(path: Path, line: list[tuple[str, int, float]], voice: str = "slt", gap: float = 0.06) -> list[dict]:
    """line: (syllable, midi, seconds). A blank syllable is a rest. Returns the true notes."""
    chunks, truth, t = [], [], 0.0
    for k, (word, midi, dur) in enumerate(line):
        if not word:
            chunks.append(np.zeros(int(dur * SR)))
            t += dur
            continue
        tmp = path.with_suffix(f".{k}.wav")
        subprocess.run(["ffmpeg", "-loglevel", "error", "-y", "-f", "lavfi", "-i",
                        f"flite=text='{word}':voice={voice}", "-ar", str(SR), str(tmp)], check=True)
        x, _ = sf.read(tmp)
        tmp.unlink()
        loud = np.flatnonzero(np.abs(x) > 0.01)
        x = np.ascontiguousarray(x[loud[0]: loud[-1]])
        f0, ft = pw.harvest(x, SR, f0_floor=70, f0_ceil=400)
        sp, ap = pw.cheaptrick(x, f0, ft, SR), pw.d4c(x, f0, ft, SR)
        voiced = np.flatnonzero(f0 > 0)
        a, b = voiced[0], voiced[-1]
        # hold the middle of the vowel
        want = int((dur - gap) / 0.005)
        mid = int(a + 0.45 * (b - a))
        extra = max(0, want - len(f0))
        idx = np.concatenate([np.arange(mid), np.full(extra, mid), np.arange(mid, len(f0))])[:want]
        v = f0[idx] > 0
        time = np.arange(len(idx)) * 0.005
        vib = 0.25 * np.sin(2 * np.pi * 5.3 * time) * np.clip((time - 0.25) / 0.3, 0, 1)
        f = np.where(v, 440 * 2 ** ((midi + vib - 69) / 12), 0.0)
        y = pw.synthesize(f, np.ascontiguousarray(sp[idx]), np.ascontiguousarray(ap[idx]), SR, 5.0)
        y *= np.minimum(1, np.minimum(np.arange(len(y)), np.arange(len(y))[::-1]) / 480)
        seg = np.zeros(int(dur * SR))
        seg[: min(len(y), len(seg))] = y[: len(seg)]
        first = np.flatnonzero(v)[0] * 0.005
        truth.append({"start": t + first, "end": t + (np.flatnonzero(v)[-1] + 1) * 0.005, "pitch": midi})
        chunks.append(seg)
        t += dur
    x = np.concatenate([np.zeros(int(0.0 * SR)), *chunks])
    x = x / np.abs(x).max() * 0.6 + np.random.default_rng(0).normal(0, 3e-4, len(x))
    sf.write(path, x, SR)
    return truth


# "Amazing grace, how sweet the sound" (public domain), key of G, 80 bpm in 3
BEAT = 0.75
AMAZING_GRACE = [
    ("ah", 62, BEAT), ("may", 67, 2 * BEAT), ("zing", 71, BEAT), ("grace", 71, 2 * BEAT), ("how", 69, BEAT),
    ("sweet", 67, 2 * BEAT), ("the", 64, BEAT), ("sound", 62, 2 * BEAT),
]
