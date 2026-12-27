"""Re-sings the lead on harmony notes.

WORLD splits the voice into pitch, vocal-tract envelope and breath. Only the pitch curve
is rewritten, so consonants, vowels, timing and phrasing stay those of the lead singer.
Vibrato and drift ride along on top of the new notes.
"""
from __future__ import annotations

from collections.abc import Callable
from dataclasses import dataclass

import numpy as np
import pyworld as pw
from scipy.ndimage import gaussian_filter1d, uniform_filter1d
from scipy.signal import butter, sosfiltfilt

from .audio import SR
from .pitch import CPU, FRAME_MS, to_midi

HOP = int(SR * FRAME_MS / 1000)
DT = FRAME_MS / 1000
FFT = pw.get_cheaptrick_fft_size(SR, 71.0)
MAX_TAIL = 0.6  # breath/consonants further than this from a note are left out


def note_curve(notes: list[dict], n: int) -> tuple[np.ndarray, np.ndarray]:
    """Per-frame note number, held across gaps to the nearest note. Also a mask of covered frames."""
    curve = np.full(n, np.nan)
    for note in notes:
        a, b = int(round(note["start"] / DT)), int(round(note["end"] / DT))
        curve[max(a, 0): max(b, 0)] = note["pitch"]
    inside = ~np.isnan(curve)
    if not inside.any():
        return np.zeros(n), inside
    idx = np.flatnonzero(inside)
    frames = np.arange(n)
    right = np.clip(np.searchsorted(idx, frames), 0, len(idx) - 1)
    left = np.clip(right - 1, 0, len(idx) - 1)
    nearest = np.where(np.abs(idx[left] - frames) <= np.abs(idx[right] - frames), idx[left], idx[right])
    return curve[nearest], inside


def target_f0(f0: np.ndarray, melody: list[dict], harmony: list[dict], correction: float, glide_ms: float) -> np.ndarray:
    """The lead's pitch curve re-centred on the harmony notes."""
    n = len(f0)
    src, _ = note_curve(melody, n)
    dst, _ = note_curve(harmony, n)
    sigma = max(glide_ms / FRAME_MS / 2.5, 1.0)
    midi = to_midi(f0)
    # Expression = the singer's deviation from their own note. Smoothing both note curves
    # identically stops a melody jump leaking into a harmony that holds still.
    dev = midi - gaussian_filter1d(src, sigma)
    dev = np.clip(dev, -1.5, 1.5)
    v = ~np.isnan(dev)
    if v.any():
        filled = np.interp(np.arange(n), np.flatnonzero(v), dev[v])
        centre = gaussian_filter1d(filled, 0.12 / DT)      # slow drift: pull toward pitch
        dev = (filled - centre) + centre * (1 - correction)  # keep vibrato untouched
    out = gaussian_filter1d(dst, sigma) + np.nan_to_num(dev)
    return np.where(f0 > 0, 440.0 * 2 ** ((out - 69) / 12), 0.0)


def gate(melody: list[dict], harmony: list[dict], n: int) -> np.ndarray:
    """1 where the part should sound. Gaps between melody notes follow the note next to them,
    so consonants survive, but deleting a harmony note really removes that word."""
    _, in_mel = note_curve(melody, n)
    _, in_har = note_curve(harmony, n)
    open_ = in_har.copy()
    if in_mel.any():
        idx = np.flatnonzero(in_mel)
        gaps = np.flatnonzero(~in_mel)
        right = np.searchsorted(idx, gaps)
        for side in (np.clip(right - 1, 0, len(idx) - 1), np.clip(right, 0, len(idx) - 1)):
            edge = idx[side]
            near = np.abs(edge - gaps) * DT <= MAX_TAIL
            covered = in_har[edge]
            open_[gaps[near & covered]] = True
    return np.clip(gaussian_filter1d(open_.astype(float), 2.0), 0, 1)


def _chunks(f0: np.ndarray, target: int = 1600) -> list[tuple[int, int]]:
    """Cut long audio at unvoiced frames so memory stays flat on full songs."""
    cuts, a, n = [0], 0, len(f0)
    while n - a > target * 1.5:
        window = np.flatnonzero(f0[a + target // 2: a + target] == 0)
        a = a + target // 2 + (int(window[-1]) if len(window) else target // 2)
        cuts.append(a)
    return list(zip(cuts, cuts[1:] + [n]))


def _warp(env: np.ndarray, ratio: float) -> np.ndarray:
    if abs(ratio - 1) < 1e-3:
        return env
    bins = env.shape[1]
    pos = np.clip(np.arange(bins) / ratio, 0, bins - 1)
    lo = np.floor(pos).astype(int)
    hi = np.minimum(lo + 1, bins - 1)
    frac = pos - lo
    return np.ascontiguousarray(env[:, lo] * (1 - frac) + env[:, hi] * frac)


@dataclass
class Part:
    """One line to sing. With `previous` = (audio, its notes), only phrases that differ are redone."""
    notes: list[dict]
    correction: float = 0.5
    glide_ms: float = 60
    formant: float = 1.0
    previous: tuple[np.ndarray, list[dict]] | None = None


def resing(x: np.ndarray, f0: np.ndarray, melody: list[dict], parts: list[Part],
           progress: Callable[[float], None] = lambda _: None) -> list[np.ndarray]:
    n = len(f0)
    chunks = _chunks(f0)
    pad = 60  # frames of context either side of a chunk
    curves = [target_f0(f0, melody, p.notes, p.correction, p.glide_ms) for p in parts]
    gates = [gate(melody, p.notes, n) for p in parts]
    changed = []
    for p, curve, g in zip(parts, curves, gates):
        if p.previous is None:
            changed.append([True] * len(chunks))
            continue
        old = p.previous[1]
        moved = (np.abs(target_f0(f0, melody, old, p.correction, p.glide_ms) - curve) > 0.01) | (
            np.abs(gate(melody, old, n) - g) > 1e-3)
        changed.append([bool(moved[max(0, a - pad): b + pad].any()) for a, b in chunks])
    outs = [np.zeros(len(x) + HOP) for _ in parts]

    def sing(c: int) -> list[tuple[int, int, np.ndarray]]:
        a, b = chunks[c]
        todo = [i for i in range(len(parts)) if changed[i][c] and gates[i][a:b].max(initial=0) >= 1e-3]
        if not todo:
            return []
        lo, hi = max(0, a - pad), min(n, b + pad)
        seg = x[lo * HOP: hi * HOP]
        t = np.arange(hi - lo) * DT
        sf0 = f0[lo:hi].astype(np.float64)
        sp = pw.cheaptrick(seg, sf0, t, SR, fft_size=FFT)  # the slow part, shared by every line
        ap = pw.d4c(seg, sf0, t, SR, fft_size=FFT)
        # Trapezoid overlap: unity inside the chunk, 20 ms crossfade at each cut.
        w = np.ones(len(seg))
        fade = 2 * HOP
        s0, s1 = (a - lo) * HOP, (b - lo) * HOP
        if a > 0:
            w[: s0 - fade] = 0
            w[s0 - fade: s0 + fade] = np.linspace(0, 1, 2 * fade)
        if b < n:
            w[s1 + fade:] = 0
            w[s1 - fade: s1 + fade] = np.linspace(1, 0, 2 * fade)
        done = []
        for i in todo:
            y = pw.synthesize(curves[i][lo:hi].astype(np.float64), _warp(sp, parts[i].formant),
                              _warp(ap, parts[i].formant), SR, FRAME_MS)
            y = np.pad(y, (0, max(0, len(seg) - len(y))))[: len(seg)]
            done.append((i, lo * HOP, y * w))
        return done

    for k, done in enumerate(CPU.map(sing, range(len(chunks)))):
        for i, at, y in done:
            outs[i][at: at + len(y)] += y
        progress((k + 1) / len(chunks))

    sib = _sibilance(x, f0)
    at_sample = np.arange(len(x)) / HOP
    results = []
    for i, p in enumerate(parts):
        out = _follow_dynamics(outs[i][: len(x)], x, f0)
        # Sibilants carry no pitch, so the singer's own "s", "sh" and "t" are used untouched.
        out = (out * (1 - sib) + x * sib) * np.interp(at_sample, np.arange(n), gates[i])
        if p.previous is not None:
            fresh = np.zeros(n)
            for (a, b), redo in zip(chunks, changed[i]):
                fresh[a:b] = redo
            m = np.interp(at_sample, np.arange(n), gaussian_filter1d(fresh, 2.0))
            out = out * m + p.previous[0] * (1 - m)
        results.append(out)
    return results


def _energy(s: np.ndarray, width: int, n: int) -> np.ndarray:
    """Mean square per frame over a sliding window."""
    e = np.maximum(uniform_filter1d(s**2, width, mode="constant")[::HOP][:n], 0)
    return np.pad(e, (0, n - len(e)))


def _follow_dynamics(y: np.ndarray, x: np.ndarray, f0: np.ndarray) -> np.ndarray:
    """Moving the pitch moves harmonics against the vocal tract and shifts the level note by
    note. Ride the gain so the part swells and falls where the lead does."""
    n = len(f0)
    ex, ey = (_energy(s, 8 * HOP, n) for s in (x, y))
    use = (f0 > 0) & (ey > ey.max(initial=0) * 1e-4) & (ex > ex.max(initial=0) * 1e-4)
    if use.sum() < 10:
        return y
    db = 10 * np.log10(ex[use] / ey[use])
    curve = np.interp(np.arange(n), np.flatnonzero(use), np.clip(db, -9, 9))
    curve = gaussian_filter1d(curve, 0.08 / DT)
    return y * np.interp(np.arange(len(y)) / HOP, np.arange(n), 10 ** (curve / 20))


def _sibilance(x: np.ndarray, f0: np.ndarray) -> np.ndarray:
    hi = sosfiltfilt(butter(4, 3500, "hp", fs=SR, output="sos"), x)
    lo = sosfiltfilt(butter(4, 1800, "lp", fs=SR, output="sos"), x)
    n = len(f0)
    eh, el = (_energy(s, 2 * HOP, n) for s in (hi, lo))
    mask = (f0 == 0) & (eh > 3 * el) & (eh > eh.max(initial=0) * 1e-4)
    return np.interp(np.arange(len(x)) / HOP, np.arange(n), np.clip(gaussian_filter1d(mask.astype(float), 1.2), 0, 1))


def layer(x: np.ndarray, singers: int, spread_ms: float, detune_cents: float, seed: int) -> np.ndarray:
    """Several singers from one take: each layer gets its own slow timing and tuning wander."""
    if singers <= 1:
        return x
    rng = np.random.default_rng(seed)
    n = len(x)
    pos = np.arange(n, dtype=np.float64)
    out = x.copy()
    for _ in range(singers - 1):
        knots = max(int(n / SR / 0.7) + 2, 3)
        at = np.linspace(0, n - 1, knots)
        # Delay slope is a resampling ratio, so bounding it bounds the detune.
        base = rng.uniform(0.35, 1.0) * spread_ms * SR / 1000
        limit = (2 ** (detune_cents / 1200) - 1) * (at[1] - at[0])
        wander = np.clip(np.cumsum(rng.uniform(-limit, limit, knots)), -0.35 * base, 0.35 * base)
        delay = np.interp(pos, at, gaussian_filter1d(wander, 0.8, mode="nearest")) + base
        out += np.interp(pos - delay, pos, x, left=0, right=0) * rng.uniform(0.6, 0.85)
    return out / np.sqrt(1 + 0.55 * (singers - 1))
