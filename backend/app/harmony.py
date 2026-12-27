"""Chord-aware harmony writing.

Each part is one path through a lattice of singable pitches, found with dynamic
programming (Viterbi). The cost of a path combines, for every slice of the melody:

  * how well a pitch fits the sounding chord and key
  * the interval it makes with the lead and with parts already written
  * whether voices cross, double the third, or leave the chord without one
  * melodic motion: steps before leaps, no parallel fifths/octaves, leading tones resolve

Octave parts are exact transpositions of the lead and skip the search.
"""
from __future__ import annotations

import uuid
from dataclasses import dataclass

import numpy as np

from .presets import PARTS, Preset
from .theory import Chord, ChordSpan, Key

REST_RESET = 0.8  # seconds of silence after which a voice may re-enter more freely
MIN_SLICE = 0.18


@dataclass
class Slice:
    start: float
    end: float
    pitch: int
    velocity: float
    source: int          # index of the melody note
    chord: Chord | None
    new_chord: bool

    @property
    def dur(self) -> float:
        return self.end - self.start


def slice_melody(melody: list[dict], spans: list[ChordSpan]) -> list[Slice]:
    """Split held melody notes where the chord changes under them."""
    out: list[Slice] = []
    prev_span = None
    for idx, n in enumerate(melody):
        cuts = [n["start"]]
        for s in spans:
            if n["start"] + MIN_SLICE <= s.start <= n["end"] - MIN_SLICE and s.start - cuts[-1] >= MIN_SLICE:
                cuts.append(s.start)
        cuts.append(n["end"])
        for a, b in zip(cuts, cuts[1:]):
            # The chord that owns most of the slice; early/late singing shouldn't pick the wrong one.
            span = max(spans, key=lambda s: min(b, s.end) - max(a, s.start), default=None)
            out.append(Slice(a, b, n["pitch"], n.get("velocity", 0.8), idx,
                             span.chord if span else None, span is not prev_span))
            prev_span = span
    return out


def _target_offsets(parts: list[str], ranges: dict[str, tuple[int, int]], lead_median: float) -> dict[str, float]:
    """Close-position target distance from the lead, by which side of it each part naturally sits."""
    centre = {p: sum(ranges[p]) / 2 for p in parts}
    above = sorted((p for p in parts if centre[p] >= lead_median), key=centre.get)
    below = sorted((p for p in parts if centre[p] < lead_median), key=centre.get, reverse=True)
    out = {p: 4.0 * (i + 1) for i, p in enumerate(above)}
    out |= {p: -4.0 * (i + 1) for i, p in enumerate(below)}
    return out


def _emission(sl: Slice, cand: np.ndarray, key: Key, preset: Preset, part: str, target: float | None,
              others: list[tuple[int, int]], side: int) -> np.ndarray:
    """others: (pitch, relation) where relation is +1 if this part belongs above that voice."""
    info = PARTS[part]
    weight = float(np.clip(sl.dur / 0.45, 0.35, 1.6))
    chord = sl.chord
    cost = np.zeros(len(cand))
    sung = {sl.pitch % 12} | {p % 12 for p, _ in others}
    mel_in_chord = chord is not None and (sl.pitch % 12) in (chord.core | chord.colour)

    for i, p in enumerate(cand):
        p = int(p)
        pc = p % 12
        c = 0.0
        if chord:
            if pc in chord.core or pc == chord.bass:
                pass
            elif pc in chord.colour:
                c += preset.colour_cost
            else:
                # Passing tones may shadow a passing melody; on held notes stay in the chord.
                c += (5.5 if mel_in_chord else 2.6) * weight
            if part == "bass":
                if pc == chord.bass:
                    c -= 4.0 if sl.new_chord else 1.0
                elif pc == chord.third and chord.bass != chord.third:
                    c += 0.8
            elif chord.third is not None:
                if pc == chord.third:
                    c += 1.6 if chord.third in sung else -1.2
        if pc not in key.scale and not (chord and pc in chord.core | chord.colour):
            c += 8.0
        if pc in sung and not (chord and pc == chord.third):
            c += 1.1

        gap = abs(p - sl.pitch)
        ic = gap % 12
        both = mel_in_chord and chord is not None and pc in (chord.core | chord.colour)
        c += {0: 0.6, 1: 7.0, 11: 5.0 if not both else 1.5, 2: 1.2 if both else 3.0,
              10: 0.6 if both else 2.2, 6: 0.8 if both else 2.6, 5: 0.35, 7: 0.35}.get(ic, 0.0) * (0.5 + 0.5 * weight)
        if gap == 0:
            c += 3.0
        if side and (p - sl.pitch) * side < 0:
            c += 4.0 + 0.3 * gap

        for q, rel in others:
            d = p - q
            if d == 0:
                c += 4.0
            elif rel and d * rel < 0:
                c += 6.0
            if abs(d) % 12 == 1:
                c += 3.5
            elif abs(d) % 12 == 2:
                c += 0.6
            if part != "bass" and abs(d) > 14:
                c += 0.15 * (abs(d) - 14)

        if target is not None:
            c += preset.closeness * abs(p - (sl.pitch + target))
        lo, hi = info["inner_low"], info["inner_high"]
        c += 0.35 * max(0, lo - p, p - hi)
        if part == "bass":
            c += 0.05 * abs(p - 49)
        cost[i] = c
    return cost


def _write_part(slices: list[Slice], part: str, low: int, high: int, key: Key, preset: Preset,
                target: float | None, side: int, written: dict[str, list[int]], relation: dict[str, int]) -> list[int]:
    allowed = set(key.scale)
    for s in slices:
        if s.chord:
            allowed |= s.chord.core | s.chord.colour | {s.chord.bass}
    cand = np.array([p for p in range(low, high + 1) if p % 12 in allowed])
    if len(cand) == 0:
        raise ValueError(f"The {PARTS[part]['name']} range is too narrow to write a part in")

    voices = [[s.pitch for s in slices]] + [written[p] for p in written]
    delta = cand[None, :] - cand[:, None]            # [prev, next]
    step = np.abs(delta)
    motion = np.select([step == 0, step <= 2, step <= 4, step <= 7, step <= 12],
                       [0.0, 0.15, 0.8, 2.0, 4.5], 9.0) * preset.leap_scale
    if part == "bass":  # fourths and fifths are home ground for a bass line
        motion = np.where((step == 5) | (step == 7), 0.6, motion)
    motion = motion + np.where(step == 6, 1.2, 0.0)

    best = _emission(slices[0], cand, key, preset, part, target,
                     [(written[p][0], relation[p]) for p in written], side)
    back: list[np.ndarray] = []
    for i in range(1, len(slices)):
        a, b = slices[i - 1], slices[i]
        rested = b.start - a.end > REST_RESET
        trans = motion * (0.35 if rested else 1.0)
        if a.source == b.source:
            # Under a held lead note, only move if the new chord really asks for it.
            trans = trans + np.where(step > 0, 0.9, 0.0)
        if not rested:
            for v in voices:
                dv = v[i] - v[i - 1]
                if dv == 0:
                    continue
                i0 = np.abs(cand - v[i - 1]) % 12
                i1 = np.abs(cand - v[i]) % 12
                same_dir = np.sign(delta) == np.sign(dv)
                perfect = (i0[:, None] == i1[None, :]) & np.isin(i1, (0, 7))[None, :]
                trans = trans + preset.parallel_cost * (same_dir & perfect)
            lt = key.leading_tone
            if a.chord and b.chord and b.chord.root == key.tonic and a.chord is not b.chord and lt in a.chord.core:
                resolves = (delta == 1) | (step == 0)
                trans = trans + 1.2 * ((cand % 12 == lt)[:, None] & ~resolves)
        total = best[:, None] + trans
        back.append(np.argmin(total, axis=0))
        best = np.min(total, axis=0) + _emission(
            b, cand, key, preset, part, target, [(written[p][i], relation[p]) for p in written], side)

    path = [int(np.argmin(best))]
    for bp in reversed(back):
        path.append(int(bp[path[-1]]))
    return [int(cand[j]) for j in reversed(path)]


def _to_notes(slices: list[Slice], pitches: list[int]) -> list[dict]:
    notes: list[dict] = []
    last_source = None
    for s, p in zip(slices, pitches):
        if notes and s.source == last_source and notes[-1]["pitch"] == p:
            notes[-1]["end"] = round(s.end, 4)
        else:
            notes.append({"id": uuid.uuid4().hex[:10], "start": round(s.start, 4), "end": round(s.end, 4),
                          "pitch": p, "velocity": round(s.velocity, 3)})
        last_source = s.source
    return notes


def generate(melody: list[dict], spans: list[ChordSpan], key: Key, preset: Preset, parts: list[str],
             ranges: dict[str, tuple[int, int]] | None = None) -> tuple[dict[str, list[dict]], list[str]]:
    """Write every requested part. Returns ({part: notes}, warnings)."""
    melody = sorted(melody, key=lambda n: n["start"])
    if not melody:
        raise ValueError("There are no melody notes to harmonise")
    limits = {p: tuple((ranges or {}).get(p) or (PARTS[p]["low"], PARTS[p]["high"])) for p in parts}
    slices = slice_melody(melody, spans)
    result: dict[str, list[dict]] = {}
    warnings: list[str] = []

    durs = np.array([n["end"] - n["start"] for n in melody])
    order = np.argsort([n["pitch"] for n in melody])
    cum = np.cumsum(durs[order])
    lead_median = float(np.array([n["pitch"] for n in melody])[order][np.searchsorted(cum, cum[-1] / 2)])

    sung = [p for p in parts if "octave" not in PARTS[p]]
    close = [p for p in sung if p != "bass"]
    target = _target_offsets(close, limits, lead_median)
    height = {"soprano": 3, "alto": 2, "tenor": 1, "bass": 0}
    written: dict[str, list[int]] = {}
    # Bass first, so it keeps the roots and the others avoid moving in parallel with it. Then the
    # voice nearest the lead, which carries the clearest harmony; the rest fill in around them.
    for part in [p for p in sung if p == "bass"] + sorted(close, key=lambda p: (abs(target[p]), -target[p])):
        t = None if part == "bass" else target[part]
        side = -1 if part == "bass" else int(np.sign(target[part]))
        relation = {q: (1 if height[part] > height[q] else -1) for q in written}
        written[part] = _write_part(slices, part, *limits[part], key, preset, t, side, written, relation)

    for part in parts:
        if part in written:
            result[part] = _to_notes(slices, written[part])
            continue
        shift = PARTS[part]["octave"]
        result[part] = [{"id": uuid.uuid4().hex[:10], "start": n["start"], "end": n["end"],
                         "pitch": n["pitch"] + shift, "velocity": n.get("velocity", 0.8)} for n in melody]
        lo, hi = limits[part]
        outside = sum(not lo <= n["pitch"] <= hi for n in result[part])
        if outside:
            warnings.append(f"{PARTS[part]['name']}: {outside} of {len(melody)} notes sit outside a comfortable range")
    return result, warnings
