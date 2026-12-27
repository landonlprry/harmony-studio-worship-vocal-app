"""The Kits AI client against the request and response formats published at docs.kits.ai.

HTTP is intercepted here, so these prove the contract is followed, not that the live service works.
"""
import io

import httpx
import numpy as np
import pytest
import respx
import soundfile as sf
from conftest import wait

from app import kits, store, voices
from app.audio import SR, read
from app.config import settings

API = "https://arpeggi.io/api/kits/v1"
META = {"total": 1, "perPage": 100, "currentPage": 1, "lastPage": 1}


@pytest.fixture(autouse=True)
def fast(monkeypatch):
    monkeypatch.setattr(settings, "kits_api_key", "secret-key")
    monkeypatch.setattr(kits, "POST_INTERVAL", 0.3)
    monkeypatch.setattr(kits, "POLL_SECONDS", 0.02)
    monkeypatch.setattr(kits, "_next_post", 0.0)
    monkeypatch.setattr(kits, "_voices", None)


@pytest.fixture
def api():
    with respx.mock(assert_all_called=False) as r:
        yield r


def converted(client, pid, track, delay=0.08):
    """What a converter would return: the audio it was sent, a little late, as MP3-free WAV."""
    raw = read(store.folder(pid) / store.track(store.load(pid), track)["guide"]["raw"])
    buf = io.BytesIO()
    sf.write(buf, np.pad(raw * 0.5 / np.abs(raw).max(), (int(delay * SR), 0)), SR, format="WAV")
    return buf.getvalue()


def job_json(status, **extra):
    return {"id": 77, "type": "infer", "voiceModelId": 5, "status": status, "jobStartTime": None, "jobEndTime": None, **extra}


def test_gender_is_read_from_titles_and_tags():
    assert kits.gender_of("Male Pop", ["Singing"]) == "male"
    assert kits.gender_of("Female LoFi", []) == "female"
    assert kits.gender_of("Warm Choir", ["Soprano"]) == "female"
    assert kits.gender_of("Duo", ["Male", "Female"]) is None
    assert kits.gender_of("Manhattan", []) is None


def test_voice_list_pages_and_leaves_out_instruments(client, api):
    def reply(request):
        q = request.url.params
        assert request.headers["authorization"] == "Bearer secret-key"
        if q.get("instruments"):
            return httpx.Response(200, json={"data": [{"id": 9, "title": "Violin", "tags": None}], "meta": META})
        data = {"1": [{"id": 5, "title": "Male Pop", "tags": ["Singing"], "imageUrl": "https://i", "demoUrl": None}, {"id": 9, "title": "Violin", "tags": None}],
                "2": [{"id": 6, "title": "Female Soul", "tags": None, "isUsable": True}, {"id": 7, "title": "Training", "isUsable": False}]}
        return httpx.Response(200, json={"data": data[q["page"]], "meta": META | {"lastPage": 2}})
    api.get(f"{API}/voice-models").mock(side_effect=reply)
    got = client.get("/api/voices").json()["voices"]
    assert [(v["id"], v["name"], v["gender"]) for v in got] == [("6", "Female Soul", "female"), ("5", "Male Pop", "male")]
    assert "secret-key" not in client.get("/api/config").text


def test_part_is_converted_aligned_and_played(client, session, api):
    t = client.get(f"/api/projects/{session}").json()["tracks"][2]
    post = api.post(f"{API}/voice-conversions").mock(return_value=httpx.Response(201, json=job_json("running")))
    api.get(f"{API}/voice-conversions/77").mock(side_effect=[
        httpx.Response(200, json=job_json("running")), httpx.Response(503),
        httpx.Response(200, json=job_json("success", outputFileUrl="https://files.example/out.wav?sig=1"))])
    out = api.get("https://files.example/out.wav").mock(return_value=httpx.Response(200, content=converted(client, session, t["id"])))
    url = f"/api/projects/{session}/tracks/{t['id']}/voice"
    job = wait(client, client.post(url, json={"voiceId": "5", "voiceName": "Male Pop", "strength": 0.4}))
    assert job["status"] == "done", job

    sent = post.calls[0].request
    body = sent.content
    assert sent.headers["content-type"].startswith("multipart/form-data") and sent.headers["authorization"] == "Bearer secret-key"
    for name, value in (("voiceModelId", b"5"), ("conversionStrength", b"0.4"), ("pitchShift", b"0"), ("modelVolumeMix", b"0")):
        assert b'name="%s"\r\n\r\n%s\r\n' % (name.encode(), value) in body
    assert b'name="soundFile"; filename="harmony.wav"' in body and b"RIFF" in body
    assert "authorization" not in out.calls[0].request.headers  # the key never goes to storage

    now = next(x for x in client.get(f"/api/projects/{session}").json()["tracks"] if x["id"] == t["id"])
    assert now["source"] == "ai" and now["ai"]["current"] and now["ai"]["voiceName"] == "Male Pop"
    tr = store.track(store.load(session), t["id"])
    guide, ai = (read(store.folder(session) / tr[s]["raw"]) for s in ("guide", "ai"))
    assert len(ai) == len(guide)
    assert np.corrcoef(ai, guide)[0, 1] > 0.6  # the 80 ms lateness was removed
    assert not list(store.folder(session).glob("kits-*"))
    assert tr["voiceJob"] is None


def test_edited_notes_mark_the_ai_take_as_out_of_date(client, session, api):
    p = client.get(f"/api/projects/{session}").json()
    t = p["tracks"][2]
    notes = [dict(n) for n in t["notes"]]
    notes[0]["pitch"] += 1
    r = client.put(f"/api/projects/{session}/tracks/{t['id']}/notes", json={"notes": notes}).json()["tracks"][2]
    assert r["ai"]["current"] is False and r["source"] == "guide"
    assert client.post(f"/api/projects/{session}/tracks/{t['id']}/voice", json={"voiceId": "5", "voiceName": "x"}).status_code == 409
    wait(client, client.post(f"/api/projects/{session}/tracks/{t['id']}/render"))


@pytest.mark.parametrize("reply,words", [
    (httpx.Response(401), "rejected the API key"),
    (httpx.Response(403, json={"error": "Invalid api key format", "code": "E_FORBIDDEN_EXCEPTION"}), "rejected the API key"),
    (httpx.Response(403), "credits"),
    (httpx.Response(422, text="bad voice"), "bad voice"), (httpx.Response(200, text="<html>"), "may have changed"),
    (httpx.ConnectError("x"), "Check your Kits history")])
def test_failures_are_explained_and_never_faked(client, session, api, reply, words):
    t = client.get(f"/api/projects/{session}").json()["tracks"][0]
    post = api.post(f"{API}/voice-conversions").mock(**({"side_effect": reply} if isinstance(reply, Exception) else {"return_value": reply}))
    job = wait(client, client.post(f"/api/projects/{session}/tracks/{t['id']}/voice", json={"voiceId": "5", "voiceName": "V"}))
    assert job["status"] == "failed" and words in job["error"]
    assert post.call_count == 1  # never resent: it could be charged twice
    now = client.get(f"/api/projects/{session}").json()["tracks"][0]
    assert now["ai"] is None and now["source"] == "guide"


def test_rate_limit_is_paced_and_retried(client, session, api):
    ids = [t["id"] for t in client.get(f"/api/projects/{session}").json()["tracks"][:2]]
    times = []

    def post(request):
        times.append(kits.time.monotonic())
        return httpx.Response(429) if len(times) == 1 else httpx.Response(201, json=job_json("running"))
    api.post(f"{API}/voice-conversions").mock(side_effect=post)
    api.get(f"{API}/voice-conversions/77").mock(return_value=httpx.Response(200, json=job_json("error")))
    started = [client.post(f"/api/projects/{session}/tracks/{i}/voice", json={"voiceId": "5", "voiceName": "V"}) for i in ids]
    results = [wait(client, r) for r in started]
    assert all("couldn't convert" in r["error"] for r in results)
    assert len(times) == 3 and all(b - a >= 0.29 for a, b in zip(times, times[1:]))


def test_paid_render_survives_a_restart(client, session, api):
    p = store.load(session)
    t = p["tracks"][1]
    src = "kits-in-abc.wav"
    (store.folder(session) / src).write_bytes((store.folder(session) / t["guide"]["raw"]).read_bytes())
    voices._set(session, t["id"], voiceJob={"id": "77", "rev": t["rev"], "source": src, "voiceName": "Alto One"})
    api.get(f"{API}/voice-conversions/77").mock(return_value=httpx.Response(200, json=job_json("success", outputFileUrl="https://files.example/o")))
    api.get("https://files.example/o").mock(return_value=httpx.Response(200, content=converted(client, session, t["id"])))
    voices.resume_all()
    for _ in range(200):
        kits.time.sleep(0.05)
        if not client.get(f"/api/projects/{session}").json()["jobs"]:
            break
    now = store.track(store.load(session), t["id"])
    assert now["ai"]["voiceName"] == "Alto One" and now["source"] == "ai" and now["voiceJob"] is None
