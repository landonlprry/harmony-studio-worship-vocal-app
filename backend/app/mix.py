"""Finishing stems and rendering the mix.

The browser plays the same stems through Web Audio with the same gain law, pan law and
reverb impulse, so what is exported is what was heard.
"""
from __future__ import annotations

from functools import lru_cache

import numpy as np
from scipy.signal import butter, fftconvolve, sosfilt

from .audio import SR, active_rms
from .presets import PRESETS, Preset
from .render import layer


def finish(raw: np.ndarray, lead_rms: float, preset: Preset, seed: int) -> np.ndarray:
    """Clean take -> playable stem: low cut, layered singers, matched to the lead's loudness."""
    y = sosfilt(butter(2, 70, "hp", fs=SR, output="sos"), raw)
    y = layer(y, preset.singers, preset.spread_ms, preset.detune_cents, seed)
    y = y * (lead_rms / active_rms(y))
    peak = float(np.max(np.abs(y), initial=0))
    return y * (0.97 / peak) if peak > 0.97 else y


def align(converted: np.ndarray, reference: np.ndarray, max_ms: float = 250) -> np.ndarray:
    """Line a converted take up with the audio it was made from, and match its length."""
    hop = SR // 500  # 2 ms
    n = min(len(converted), len(reference)) // hop
    if n > 50:
        env = [np.sqrt(np.mean(s[: n * hop].reshape(n, hop) ** 2, axis=1)) for s in (converted, reference)]
        a, b = (e - e.mean() for e in env)
        corr = fftconvolve(a, b[::-1])
        lags = np.arange(-n + 1, n)
        ok = np.abs(lags) <= max_ms / 2
        lag = int(lags[ok][np.argmax(corr[ok])]) * hop
        converted = converted[lag:] if lag > 0 else np.pad(converted, (-lag, 0))
    return np.pad(converted, (0, max(0, len(reference) - len(converted))))[: len(reference)]


@lru_cache(maxsize=8)
def impulse(preset_id: str) -> np.ndarray:
    """Stereo room impulse for a preset, unit energy per channel. Shape (samples, 2)."""
    p = PRESETS[preset_id]
    rng = np.random.default_rng(7)
    n = int(p.reverb_seconds * 1.15 * SR)
    t = np.arange(n) / SR
    noise = rng.normal(size=(n, 2))
    dark = sosfilt(butter(1, 2200, "lp", fs=SR, output="sos"), noise, axis=0)
    # High frequencies die sooner, as air and soft furnishings make them.
    bright_decay = np.exp(-6.9 * t / (p.reverb_seconds * (1 - 0.75 * p.reverb_damping)))[:, None]
    dark_decay = np.exp(-6.9 * t / p.reverb_seconds)[:, None]
    ir = noise * bright_decay * 0.35 + dark * dark_decay
    ir *= np.clip(t / 0.012, 0, 1)[:, None]
    ir = sosfilt(butter(2, 180, "hp", fs=SR, output="sos"), ir, axis=0)
    ir = np.vstack([np.zeros((int(p.reverb_predelay_ms * SR / 1000), 2)), ir])
    return (ir / np.sqrt(np.sum(ir**2, axis=0))).astype(np.float32)


def audible(channels: list[dict]) -> list[bool]:
    solo = any(c["solo"] for c in channels)
    return [not c["muted"] and (c["solo"] or not solo) for c in channels]


def mixdown(stems: list[tuple[np.ndarray, dict]], preset_id: str, reverb: float, master: float) -> np.ndarray:
    """stems: (mono audio, {volume, pan}). Equal-power pan, as in Web Audio's StereoPannerNode."""
    n = max(len(x) for x, _ in stems)
    bus = np.zeros((n, 2))
    for x, ch in stems:
        angle = (np.clip(ch["pan"], -1, 1) + 1) / 2 * np.pi / 2
        bus[: len(x), 0] += x * ch["volume"] * np.cos(angle)
        bus[: len(x), 1] += x * ch["volume"] * np.sin(angle)
    if reverb > 0:
        wet = fftconvolve(bus, impulse(preset_id), axes=0) * reverb
        wet[:n] += bus
        bus = wet
    bus *= master
    peak = float(np.max(np.abs(bus), initial=0))
    ceiling = 10 ** (-1 / 20)
    return bus * (ceiling / peak) if peak > ceiling else bus
