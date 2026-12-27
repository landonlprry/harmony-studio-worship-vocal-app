"""Voice parts and arrangement styles."""
from __future__ import annotations

from dataclasses import dataclass

# low/high are the singable limits, inner_low/inner_high the comfortable tessitura.
# `formant` nudges the vocal-tract size of the guide render toward that voice type.
PARTS: dict[str, dict] = {
    "octave_up": {"name": "Octave up", "low": 57, "high": 86, "octave": 12, "formant": 1.10, "voice": "female"},
    "soprano": {"name": "Soprano", "low": 60, "high": 81, "inner_low": 64, "inner_high": 76, "formant": 1.08, "voice": "female"},
    "alto": {"name": "Alto", "low": 55, "high": 74, "inner_low": 57, "inner_high": 70, "formant": 1.03, "voice": "female"},
    "tenor": {"name": "Tenor", "low": 48, "high": 69, "inner_low": 52, "inner_high": 67, "formant": 0.94, "voice": "male"},
    "bass": {"name": "Bass", "low": 40, "high": 62, "inner_low": 43, "inner_high": 57, "formant": 0.88, "voice": "male"},
    "octave_down": {"name": "Octave down", "low": 38, "high": 67, "octave": -12, "formant": 0.90, "voice": "male"},
}
PART_ORDER = list(PARTS)


@dataclass(frozen=True)
class Preset:
    id: str
    name: str
    blurb: str
    parts: tuple[str, ...]
    # harmony-engine weights
    colour_cost: float      # singing 7ths/9ths/2nds that the chord symbol offers
    parallel_cost: float    # parallel fifths and octaves
    leap_scale: float       # how strongly to prefer stepwise motion
    closeness: float        # pull toward a close position under/over the lead
    # performance
    correction: float       # 0 keeps every drift of the lead, 1 locks to the note
    glide_ms: float
    singers: int            # layered takes per part
    spread_ms: float
    detune_cents: float
    # mix
    width: float
    level_db: float
    reverb_mix: float
    reverb_seconds: float
    reverb_predelay_ms: float
    reverb_damping: float


PRESETS: dict[str, Preset] = {p.id: p for p in (
    Preset("acoustic", "Acoustic", "Two close voices tucked under the lead. Dry, intimate, small room.",
           ("alto", "tenor"), 2.6, 0.8, 1.0, 0.22, 0.35, 70, 1, 0, 0, 0.35, -5.0, 0.10, 0.9, 8, 0.55),
    Preset("modern", "Modern worship", "Wide stacked parts with an octave underneath. Tight and polished.",
           ("soprano", "alto", "tenor", "octave_down"), 1.6, 0.5, 0.9, 0.20, 0.65, 45, 2, 16, 7, 0.9, -7.0, 0.20, 2.4, 28, 0.35),
    Preset("gospel", "Gospel", "Close three-part block that moves with the lead and sings the sevenths.",
           ("soprano", "alto", "tenor"), 0.0, 0.15, 0.7, 0.30, 0.45, 60, 2, 20, 8, 0.65, -4.0, 0.14, 1.5, 16, 0.4),
    Preset("choir", "Choir", "Full SATB with independent lines, several singers a part, long hall.",
           ("soprano", "alto", "tenor", "bass"), 2.2, 3.5, 1.3, 0.07, 0.5, 85, 4, 34, 11, 0.8, -7.0, 0.32, 3.4, 34, 0.45),
)}
