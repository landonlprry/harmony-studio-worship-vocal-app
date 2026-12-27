from __future__ import annotations

import io

import pretty_midi


def to_midi_bytes(tracks: list[tuple[str, list[dict]]], bpm: float, beats_per_bar: int) -> bytes:
    pm = pretty_midi.PrettyMIDI(initial_tempo=bpm, resolution=480)
    pm.time_signature_changes.append(pretty_midi.TimeSignature(beats_per_bar, 4, 0))
    for name, notes in tracks:
        inst = pretty_midi.Instrument(program=52, name=name)  # Choir Aahs
        for n in notes:
            inst.notes.append(pretty_midi.Note(int(round(n.get("velocity", 0.8) * 127)), n["pitch"], n["start"], n["end"]))
        pm.instruments.append(inst)
    buf = io.BytesIO()
    pm.write(buf)
    return buf.getvalue()
