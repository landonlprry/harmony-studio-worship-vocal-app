import sys
import time
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).parent))
sys.path.insert(0, str(Path(__file__).parent.parent))

from singer import AMAZING_GRACE, sing  # noqa: E402


@pytest.fixture(scope="session")
def lead(tmp_path_factory):
    """(path, true notes) of a sung test vocal."""
    path = tmp_path_factory.mktemp("lead") / "lead.wav"
    return path, sing(path, AMAZING_GRACE)


@pytest.fixture(scope="session")
def client(tmp_path_factory):
    from fastapi.testclient import TestClient

    from app import config

    config.settings.data_dir = tmp_path_factory.mktemp("data")
    config.settings.studio_access_code = ""
    config.settings.kits_api_key = ""
    from app.main import app

    with TestClient(app) as c:
        yield c


def wait(client, res, timeout=90):
    assert res.status_code == 202, res.text
    job = res.json()
    end = time.time() + timeout
    while job["status"] == "running" and time.time() < end:
        time.sleep(0.05)
        job = client.get(f"/api/jobs/{job['id']}").json()
    return job


@pytest.fixture(scope="session")
def session(client, lead):
    """A session with a real analysed lead and generated harmonies."""
    pid = client.post("/api/projects", json={"name": "Amazing Grace"}).json()["id"]
    client.patch(f"/api/projects/{pid}", json={"key": {"tonic": "G", "mode": "major"}, "bpm": 80, "beatsPerBar": 3, "offset": 0.75,
                                               "chords": [{"symbol": s, "beats": 3} for s in ("G", "G", "C", "G")]})
    with lead[0].open("rb") as f:
        job = wait(client, client.post(f"/api/projects/{pid}/lead", files={"file": ("lead.wav", f)}))
    assert job["status"] == "done", job
    job = wait(client, client.post(f"/api/projects/{pid}/harmonies", json={"presetId": "choir", "parts": ["soprano", "alto", "tenor", "bass", "octave_down"]}))
    assert job["status"] == "done", job
    return pid
