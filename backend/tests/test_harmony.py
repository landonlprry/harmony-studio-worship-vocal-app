import itertools

import pytest

from app import harmony
from app.presets import PARTS, PRESETS
from app.theory import chord_timeline, estimate_key, make_key, parse_chord


def tune(pitches, dur=0.75, start=0.0):
    return [{"id": str(i), "start": start + i * dur, "end": start + (i + 1) * dur - 0.02, "pitch": p, "velocity": 0.8}
            for i, p in enumerate(pitches)]


FEMALE = [67, 69, 71, 71, 69, 67, 66, 67, 72, 71, 69, 67, 69, 69, 67, 67]
MALE = [p - 12 for p in FEMALE]
CHORDS = [{"symbol": s, "beats": 4} for s in ("G", "D/F#", "Em7", "Cadd9")]
KEY = make_key("G", "major")


def write(mel, preset="modern", parts=("soprano", "alto", "tenor", "bass"), chords=CHORDS):
    spans = chord_timeline(chords, 80, 0, mel[-1]["end"])
    return harmony.generate(mel, spans, KEY, PRESETS[preset], list(parts))[0], spans


def at(notes, t):
    return next((n["pitch"] for n in notes if n["start"] <= t < n["end"]), None)


def test_chord_symbols():
    assert parse_chord("G").core == {7, 11, 2}
    assert parse_chord("D/F#").bass == 6
    assert parse_chord("Bbmaj7").colour == {9}
    assert parse_chord("F#m7b5").core == {6, 9, 0}
    for bad in ("H", "Gx", "", "G/", "major"):
        with pytest.raises(ValueError):
            parse_chord(bad)


def test_timeline_loops_covers_pickup_and_tail():
    spans = chord_timeline(CHORDS[:2], 60, 1.0, 20)
    assert spans[0].start == 0 and spans[-1].end >= 20
    assert [s.chord.symbol for s in spans[:3]] == ["G", "D/F#", "G"]
    once = chord_timeline(CHORDS[:2], 60, 0, 20, loop=False)
    assert len(once) == 2 and once[-1].end == 20


@pytest.mark.parametrize("mel", [FEMALE, MALE], ids=["female", "male"])
@pytest.mark.parametrize("preset", list(PRESETS))
def test_parts_are_singable_and_fit_the_chords(mel, preset):
    parts, spans = write(tune(mel), preset)
    for part, notes in parts.items():
        assert all(PARTS[part]["low"] <= n["pitch"] <= PARTS[part]["high"] for n in notes), part
        leaps = [abs(b["pitch"] - a["pitch"]) for a, b in itertools.pairwise(notes)]
        assert max(leaps) <= 12 and sum(leaps) / len(leaps) <= 3.5, (part, leaps)
        fits = held = 0
        for n in notes:
            chord = max(spans, key=lambda s: min(n["end"], s.end) - max(n["start"], s.start)).chord
            held += 1
            fits += n["pitch"] % 12 in chord.core | chord.colour | {chord.bass}
            assert n["pitch"] % 12 in KEY.scale | chord.core
        assert fits / held >= 0.8, part


@pytest.mark.parametrize("mel", [FEMALE, MALE], ids=["female", "male"])
def test_voices_do_not_cross_or_clash(mel):
    parts, _ = write(tune(mel), "choir")
    for n in tune(mel):
        t = (n["start"] + n["end"]) / 2
        s, a, te, b = (at(parts[p], t) for p in ("soprano", "alto", "tenor", "bass"))
        assert s >= a >= te >= b
        for x, y in itertools.combinations([s, a, te, b, n["pitch"]], 2):
            assert abs(x - y) % 12 != 1, (t, s, a, te, b, n["pitch"])


def test_bass_carries_slash_chords():
    parts, _ = write(tune([69] * 4), chords=[{"symbol": "D/F#", "beats": 4}])
    assert parts["bass"][0]["pitch"] % 12 == 6


@pytest.mark.parametrize("mel", [FEMALE, MALE], ids=["female", "male"])
def test_bass_sings_the_chord_bass_on_every_change(mel):
    parts, spans = write(tune(mel), "choir")
    for s in spans:
        first = next(n for n in parts["bass"] if min(n["end"], s.end) - max(n["start"], s.start) > 0.3)
        assert first["pitch"] % 12 == s.chord.bass, s


def test_choir_avoids_parallel_perfects_more_than_gospel():
    def parallels(preset):
        mel = tune(FEMALE)
        voices = [[at(ns, n["start"] + 0.3) for n in mel] for ns in write(mel, preset)[0].values()] + [FEMALE]
        return sum(b1 != a1 and (b1 - a1) * (b2 - a2) > 0 and abs(a1 - a2) % 12 == abs(b1 - b2) % 12 and abs(b1 - b2) % 12 in (0, 7)
                   for u, v in itertools.combinations(voices, 2) for a1, b1, a2, b2 in zip(u, u[1:], v, v[1:]))
    assert parallels("choir") <= parallels("gospel")
    assert parallels("choir") <= 2


def test_held_note_moves_when_the_chord_demands_it():
    # G held over G -> C: a B in the harmony has to leave.
    mel = [{"id": "a", "start": 0, "end": 6, "pitch": 67, "velocity": 0.8}]
    parts, _ = write(mel, "acoustic", ["soprano"], [{"symbol": "G", "beats": 4}, {"symbol": "C", "beats": 4}])
    assert [n["pitch"] % 12 for n in parts["soprano"]] == [11, 0]


def test_octaves_are_exact_and_warn_out_of_range():
    mel = tune(FEMALE)
    parts, warnings = harmony.generate(mel, [], KEY, PRESETS["modern"], ["octave_up", "octave_down"])
    assert [n["pitch"] for n in parts["octave_up"]] == [p + 12 for p in FEMALE]
    assert [n["pitch"] for n in parts["octave_down"]] == [p - 12 for p in FEMALE]
    assert not warnings
    assert harmony.generate(tune([80, 81]), [], KEY, PRESETS["modern"], ["octave_up"])[1]


def test_works_without_chords():
    parts, _ = harmony.generate(tune(FEMALE), [], KEY, PRESETS["acoustic"], ["alto"])
    assert all(n["pitch"] % 12 in KEY.scale for n in parts["alto"])


def test_key_estimate():
    k = estimate_key(tune(FEMALE))
    assert (k["tonic"], k["mode"]) == ("G", "major")
