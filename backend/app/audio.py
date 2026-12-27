"""Decoding, WAV output and level helpers. Everything internal is mono float at 48 kHz."""
from __future__ import annotations

import shutil
import subprocess
from pathlib import Path

import numpy as np
import soundfile as sf

SR = 48000


def _ffmpeg() -> str:
    """The system's ffmpeg, or the copy that comes with imageio-ffmpeg."""
    found = shutil.which("ffmpeg")
    if found:
        return found
    import imageio_ffmpeg
    return imageio_ffmpeg.get_ffmpeg_exe()


class AudioError(ValueError):
    """The audio itself is the problem; the message is safe to show to the user."""


def decode(src: Path, dst: Path, max_seconds: float) -> float:
    """Convert any uploaded audio to 48 kHz mono WAV with ffmpeg. Returns its duration."""
    cmd = [_ffmpeg(), "-hide_banner", "-loglevel", "error", "-nostdin", "-y",
           "-protocol_whitelist", "file,pipe", "-i", str(src), "-map", "0:a:0", "-vn",
           "-t", str(max_seconds + 1), "-ac", "1", "-ar", str(SR), "-c:a", "pcm_f32le", str(dst)]
    proc = subprocess.run(cmd, capture_output=True, text=True, timeout=300)
    if proc.returncode != 0 or not dst.exists():
        raise AudioError("That file couldn't be read as audio. Try WAV, MP3, M4A, FLAC or OGG.")
    x, _ = sf.read(dst, dtype="float32")
    seconds = len(x) / SR
    if seconds > max_seconds:
        raise AudioError(f"That recording is longer than {max_seconds / 60:.0f} minutes. Trim it and try again.")
    if seconds < 0.5:
        raise AudioError("That recording is shorter than half a second.")
    if float(np.max(np.abs(x))) < 1e-3:
        raise AudioError("That recording is silent. Check the microphone or the file.")
    x = x - float(np.mean(x))
    peak = float(np.max(np.abs(x)))
    sf.write(dst, x * (0.89 / peak), SR, subtype="PCM_24")
    return seconds


def read(path: Path) -> np.ndarray:
    x, sr = sf.read(path, dtype="float64", always_2d=True)
    x = x.mean(axis=1)
    if sr != SR:
        import librosa
        x = librosa.resample(x, orig_sr=sr, target_sr=SR)
    return x


def write(path: Path, x: np.ndarray, subtype: str = "PCM_24") -> None:
    """Written via a temp file so a reader never sees half of it."""
    tmp = path.with_suffix(".tmp.wav")
    sf.write(tmp, x, SR, subtype=subtype)
    tmp.replace(path)


def active_rms(x: np.ndarray) -> float:
    """RMS of the parts that are actually singing."""
    n = len(x) // 1024
    if n == 0:
        return float(np.sqrt(np.mean(x**2)) + 1e-12)
    e = np.mean(x[: n * 1024].reshape(n, 1024) ** 2, axis=1)
    loud = e[e > e.max() * 1e-3]
    return float(np.sqrt(loud.mean()) + 1e-12) if len(loud) else 1e-12
