#!/bin/bash
# Double-click to run Harmony Studio. The first run downloads what it needs; later runs start quickly.
cd "$(dirname "$0")/backend" || exit 1
export PATH="$HOME/.local/bin:$PATH"
stop() { echo; echo "Setup stopped: $1"; echo "Copy the messages above and send them to Claude."; read -r -p "Press Return to close."; exit 1; }
if ! command -v uv >/dev/null; then
  echo "Getting the installer..."
  curl -LsSf https://astral.sh/uv/install.sh | sh || stop "the installer didn't download"
fi
if [ ! -f .venv/ready ]; then
  echo "Setting up. This takes a few minutes the first time..."
  uv venv --clear --python 3.11 .venv || stop "Python didn't install"
  uv pip install --python .venv -r requirements.txt || stop "a component didn't install"
  uv pip install --python .venv --no-deps basic-pitch==0.4.0 || stop "Basic Pitch didn't install"
  touch .venv/ready
fi
echo; echo "Harmony Studio is starting at http://localhost:8000"
echo "Keep this window open while you use it. Close it to stop."; echo
( for _ in $(seq 90); do curl -sf http://localhost:8000/api/health >/dev/null && break; sleep 1; done
  if command -v open >/dev/null; then open http://localhost:8000; fi ) &
.venv/bin/python -m uvicorn app.main:app --port 8000 || stop "the studio closed unexpectedly"
