"""Real audio through the real pipeline. Pitch is measured back from the rendered sound."""
import io
import zipfile

import mido
import numpy as np
import soundfile as sf
from conftest import wait

from app import mix, pitch, render, store
from app.audio import SR, read


def cents_off(y, notes):
    midi = pitch.to_midi(pitch.f0_curve(y))
    errs = []
    for n in notes:
        a, b = int(n["start"] / 0.005) + 20, int(n["end"] / 0.005) - 16
        seg = midi[a:b]
        seg = seg[~np.isnan(seg)]
        if len(seg) > 10:
            errs.append(100 * abs(np.median(seg) - n["pitch"]))
    return errs


def test_melody_is_detected(client, session, lead):
    got = client.get(f"/api/projects/{session}").json()["melody"]
    truth = lead[1]
    assert [n["pitch"] for n in got] == [n["pitch"] for n in truth]
    for g, t in zip(got, truth):
        assert abs(g["start"] - t["start"]) < 0.12
        assert abs(g["end"] - t["end"]) < 0.25


def test_stems_sing_the_written_notes_in_time(client, session):
    p = client.get(f"/api/projects/{session}").json()
    x = read(store.folder(session) / store.load(session)["lead"]["file"])
    env = lambda s: np.sqrt(np.convolve(s**2, np.ones(2400) / 2400, "same"))[::480]
    for t in store.load(session)["tracks"]:
        y = read(store.folder(session) / t["guide"]["raw"])
        assert len(y) == len(x)
        errs = cents_off(y, t["notes"])
        assert len(errs) >= 6 and max(errs) < 35, (t["name"], errs)
        # same phrasing: loudness contours line up
        assert np.corrcoef(env(x), env(y))[0, 1] > 0.9, t["name"]
        assert np.abs(read(store.folder(session) / t["guide"]["file"])).max() < 1
    assert p["outdated"] is False and p["jobs"] == []


def test_editing_and_deleting_notes_changes_the_audio(client, session):
    p = client.get(f"/api/projects/{session}").json()
    t = next(t for t in p["tracks"] if t["part"] == "alto")
    before = store.track(store.load(session), t["id"])["guide"]["file"]
    notes = [dict(n) for n in t["notes"]]
    gone = notes.pop(4)
    notes[0]["pitch"] = 60
    r = client.put(f"/api/projects/{session}/tracks/{t['id']}/notes", json={"notes": notes}).json()
    edited = next(x for x in r["tracks"] if x["id"] == t["id"])
    assert edited["guide"]["current"] is False
    assert client.get(f"/api/projects/{session}/export/{t['id']}.wav").status_code == 409  # never export stale audio
    assert wait(client, client.post(f"/api/projects/{session}/tracks/{t['id']}/render"))["status"] == "done"
    tr = store.track(store.load(session), t["id"])
    y = read(store.folder(session) / tr["guide"]["raw"])
    assert max(cents_off(y, tr["notes"])) < 35
    a, b = int((gone["start"] + 0.06) * SR), int((gone["end"] - 0.06) * SR)
    assert np.abs(y[a:b]).max() < 0.02
    assert not (store.folder(session) / before).exists()


def test_exports(client, session):
    base = f"/api/projects/{session}/export"
    p = client.get(f"/api/projects/{session}").json()
    r = client.get(f"{base}/mix.wav")
    y, sr = sf.read(io.BytesIO(r.content))
    assert sr == SR and y.shape[1] == 2 and 0.05 < np.abs(y).max() <= 0.892
    assert len(y) > p["duration"] * SR  # reverb tail kept
    tid = p["tracks"][0]["id"]
    stem, _ = sf.read(io.BytesIO(client.get(f"{base}/{tid}.wav").content))
    assert abs(len(stem) / SR - p["duration"]) < 0.01
    m = mido.MidiFile(file=io.BytesIO(client.get(f"{base}/{tid}.mid").content))
    assert [x.note for tr in m.tracks for x in tr if x.type == "note_on" and x.velocity] == [n["pitch"] for n in p["tracks"][0]["notes"]]
    assert [x.tempo for tr in m.tracks for x in tr if x.type == "set_tempo"] == [750000]
    names = zipfile.ZipFile(io.BytesIO(client.get(f"{base}/stems.zip").content)).namelist()
    assert len(names) == 2 * (1 + len(p["tracks"])) and "Lead.wav" in names


def test_mix_respects_mute_and_solo(client, session):
    p = client.get(f"/api/projects/{session}").json()
    base = f"/api/projects/{session}"
    a, b = p["tracks"][0]["id"], p["tracks"][1]["id"]
    get = lambda: sf.read(io.BytesIO(client.get(f"{base}/export/mix.wav").content))[0]
    full = get()
    client.patch(f"{base}/tracks/{a}", json={"solo": True})
    solo = get()
    client.patch(f"{base}/tracks/{a}", json={"muted": True})
    assert client.get(f"{base}/export/mix.wav").status_code == 409
    client.patch(f"{base}/tracks/{a}", json={"muted": False, "solo": False})
    client.patch(f"{base}/tracks/{b}", json={"muted": True})
    assert not np.allclose(get(), full) and not np.allclose(solo, full)
    client.patch(f"{base}/tracks/{b}", json={"muted": False})
    assert np.allclose(get(), full)


def test_pan_law_matches_web_audio():
    x = np.ones(1000) * 0.1
    y = mix.mixdown([(x, {"volume": 1.0, "pan": 0.0})], "acoustic", 0, 1)
    assert np.allclose(y, 0.1 * np.sqrt(0.5))


def test_align_recovers_a_late_conversion(session):
    raw = read(store.folder(session) / store.load(session)["tracks"][0]["guide"]["raw"])
    late = np.pad(raw, (int(0.09 * SR), 0))
    fixed = mix.align(late, raw)
    assert len(fixed) == len(raw)
    assert np.corrcoef(fixed, raw)[0, 1] > 0.6


def test_long_audio_joins_without_clicks(lead):
    x, _ = sf.read(lead[0])
    x = np.tile(x, 4)
    notes = [{**n, "start": n["start"] + 9 * k, "end": n["end"] + 9 * k} for k in range(4) for n in lead[1]]
    f0 = pitch.f0_curve(x)
    up = [{**n, "pitch": n["pitch"] - 5} for n in notes]
    y = render.resing(x, f0, notes, [render.Part(up)])[0]
    assert len(render._chunks(f0)) >= 3
    assert max(cents_off(y, up)) < 35
    assert np.abs(np.diff(y)).max() < 3 * np.abs(np.diff(y[: 9 * SR])).max()


    # An edit in the last verse redoes that phrase and leaves the rest bit-for-bit alone.
    edited = [dict(n) for n in up]
    edited[-3]["pitch"] += 2
    z = render.resing(x, f0, notes, [render.Part(edited, previous=(y, up))])[0]
    assert np.array_equal(z[: 12 * SR], y[: 12 * SR])
    assert max(cents_off(z, edited)) < 35


def test_bad_uploads_are_explained(client, tmp_path):
    pid = client.post("/api/projects", json={"name": "x"}).json()["id"]
    j = wait(client, client.post(f"/api/projects/{pid}/lead", files={"file": ("a.wav", b"not audio")}))
    assert j["status"] == "failed" and "couldn't be read" in j["error"]
    sf.write(tmp_path / "s.wav", np.zeros(SR), SR)
    j = wait(client, client.post(f"/api/projects/{pid}/lead", files={"file": ("a.wav", (tmp_path / "s.wav").read_bytes())}))
    assert "silent" in j["error"]
    assert client.post(f"/api/projects/{pid}/harmonies", json={"presetId": "choir", "parts": ["alto"]}).status_code == 409
    assert client.get("/api/projects/nope").status_code == 404
    assert client.get(f"/api/projects/{pid}/audio/project.json").status_code == 404
    assert client.patch(f"/api/projects/{pid}", json={"chords": [{"symbol": "H7", "beats": 4}]}).status_code == 422


def test_access_code(client):
    from app.config import settings
    settings.studio_access_code = "sing"
    try:
        client.cookies.clear()
        assert client.get("/api/projects").status_code == 401
        assert client.post("/api/login", json={"code": "nope"}).status_code == 403
        client.post("/api/login", json={"code": "sing"})
        assert client.get("/api/projects").status_code == 200
    finally:
        settings.studio_access_code = ""
        client.cookies.clear()
