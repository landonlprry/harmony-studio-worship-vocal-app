"""Keys, chord symbols and the chord timeline."""
from __future__ import annotations

import re
from dataclasses import dataclass, field
from functools import lru_cache

NOTE_PC = {"C": 0, "D": 2, "E": 4, "F": 5, "G": 7, "A": 9, "B": 11}
MAJOR = (0, 2, 4, 5, 7, 9, 11)
MINOR = (0, 2, 3, 5, 7, 8, 10)

# quality -> (core intervals, colour intervals). Core tones are always welcome in a
# harmony part; colour tones are only welcome when the arrangement style asks for them.
QUALITIES: dict[str, tuple[tuple[int, ...], tuple[int, ...]]] = {
    "": ((0, 4, 7), ()),
    "m": ((0, 3, 7), ()),
    "5": ((0, 7), ()),
    "sus": ((0, 5, 7), ()),
    "sus4": ((0, 5, 7), ()),
    "sus2": ((0, 2, 7), ()),
    "2": ((0, 4, 7), (2,)),
    "add9": ((0, 4, 7), (2,)),
    "madd9": ((0, 3, 7), (2,)),
    "4": ((0, 4, 7), (5,)),
    "add4": ((0, 4, 7), (5,)),
    "6": ((0, 4, 7), (9,)),
    "m6": ((0, 3, 7), (9,)),
    "7": ((0, 4, 7), (10,)),
    "maj7": ((0, 4, 7), (11,)),
    "m7": ((0, 3, 7), (10,)),
    "mmaj7": ((0, 3, 7), (11,)),
    "7sus4": ((0, 5, 7), (10,)),
    "9": ((0, 4, 7), (10, 2)),
    "maj9": ((0, 4, 7), (11, 2)),
    "m9": ((0, 3, 7), (10, 2)),
    "11": ((0, 5, 7), (10, 2)),
    "m11": ((0, 3, 7), (10, 5)),
    "13": ((0, 4, 7), (10, 9)),
    "dim": ((0, 3, 6), ()),
    "dim7": ((0, 3, 6, 9), ()),
    "m7b5": ((0, 3, 6), (10,)),
    "aug": ((0, 4, 8), ()),
}
ALIASES = {
    "maj": "", "M": "", "min": "m", "-": "m", "M7": "maj7", "Maj7": "maj7", "min7": "m7", "-7": "m7",
    "M9": "maj9", "°": "dim", "o": "dim", "o7": "dim7", "°7": "dim7", "ø": "m7b5", "+": "aug",
    "7sus": "7sus4", "add2": "2", "mM7": "mmaj7",
}
CHORD_RE = re.compile(r"^([A-G])([#b♯♭]?)([^/]*)(?:/([A-G])([#b♯♭]?))?$")


def _pc(letter: str, acc: str) -> int:
    return (NOTE_PC[letter] + {"#": 1, "♯": 1, "b": -1, "♭": -1}.get(acc, 0)) % 12


def parse_note_name(name: str) -> int:
    m = re.match(r"^([A-G])([#b♯♭]?)$", name.strip())
    if not m:
        raise ValueError(f"“{name}” is not a note name")
    return _pc(m[1], m[2])


@dataclass(frozen=True)
class Chord:
    symbol: str
    root: int
    core: frozenset[int]
    colour: frozenset[int]
    bass: int
    third: int | None


@lru_cache(maxsize=512)
def parse_chord(symbol: str) -> Chord:
    m = CHORD_RE.match(symbol.strip())
    if not m:
        raise ValueError(f"“{symbol}” is not a chord I can read")
    quality = m[3].strip().replace("(", "").replace(")", "")
    quality = ALIASES.get(quality, quality)
    if quality not in QUALITIES:
        raise ValueError(f"“{symbol}” uses a chord type that isn't supported")
    root = _pc(m[1], m[2])
    core, colour = QUALITIES[quality]
    third = next(((root + i) % 12 for i in core if i in (3, 4)), None)
    return Chord(
        symbol=symbol.strip(),
        root=root,
        core=frozenset((root + i) % 12 for i in core),
        colour=frozenset((root + i) % 12 for i in colour),
        bass=_pc(m[4], m[5]) if m[4] else root,
        third=third,
    )


@dataclass(frozen=True)
class Key:
    tonic: int
    mode: str  # "major" | "minor"
    scale: frozenset[int] = field(init=False)

    def __post_init__(self) -> None:
        steps = MAJOR if self.mode == "major" else MINOR
        object.__setattr__(self, "scale", frozenset((self.tonic + s) % 12 for s in steps))

    @property
    def leading_tone(self) -> int:
        return (self.tonic + 11) % 12


def make_key(tonic: str, mode: str) -> Key:
    return Key(parse_note_name(tonic), mode)


@dataclass(frozen=True)
class ChordSpan:
    start: float
    end: float
    chord: Chord


def chord_timeline(
    chords: list[dict], bpm: float, offset: float, duration: float, loop: bool = True
) -> list[ChordSpan]:
    """Lay [{symbol, beats}] out in seconds, repeating to cover `duration` when looping."""
    if not chords:
        return []
    spb = 60.0 / bpm
    parsed = [(parse_chord(c["symbol"]), float(c["beats"]) * spb) for c in chords]
    total = sum(d for _, d in parsed)
    if total <= 0:
        return []
    t = offset
    spans: list[ChordSpan] = []
    while t < duration:
        for chord, d in parsed:
            if t >= duration:
                break
            spans.append(ChordSpan(t, t + d, chord))
            t += d
        if not loop:
            break
    if spans:  # pickup notes before the first downbeat, and any tail, borrow the nearest chord
        spans[0] = ChordSpan(min(0.0, spans[0].start), spans[0].end, spans[0].chord)
        if spans[-1].end < duration:
            spans[-1] = ChordSpan(spans[-1].start, duration, spans[-1].chord)
    return spans


# Krumhansl-Kessler key profiles
_KK_MAJ = (6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88)
_KK_MIN = (6.33, 2.68, 3.52, 5.38, 2.60, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17)
_NAMES_MAJ = ("C", "Db", "D", "Eb", "E", "F", "Gb", "G", "Ab", "A", "Bb", "B")
_NAMES_MIN = ("C", "C#", "D", "Eb", "E", "F", "F#", "G", "G#", "A", "Bb", "B")


def estimate_key(notes: list[dict]) -> dict | None:
    """Best-fitting key for a melody, by duration-weighted pitch-class correlation."""
    import numpy as np

    hist = np.zeros(12)
    for n in notes:
        hist[n["pitch"] % 12] += n["end"] - n["start"]
    if np.count_nonzero(hist) < 3:
        return None
    scores = []
    for tonic in range(12):
        for mode, prof in (("major", _KK_MAJ), ("minor", _KK_MIN)):
            r = float(np.corrcoef(hist, np.roll(prof, tonic))[0, 1])
            scores.append((r, tonic, mode))
    scores.sort(reverse=True)
    r, tonic, mode = scores[0]
    names = _NAMES_MAJ if mode == "major" else _NAMES_MIN
    return {"tonic": names[tonic], "mode": mode, "confidence": round(max(0.0, r), 3),
            "margin": round(r - scores[1][0], 3)}
