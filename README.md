# Harmony Studio

Record a lead vocal and get the harmony parts around it: written to the song's chords, sung with your
phrasing, editable note by note, and optionally re-sung by licensed AI voices through Kits AI.

## Run it

The double-click launchers (`Start on Mac.command`, `Start on Windows.bat`) need the interface built first, and the
build isn't stored in this repository. After `npm ci && npm run build` in `frontend`, they do the rest.

From source:

Needs Python 3.11, Node 20+ and ffmpeg.

```bash
cd backend
python3.11 -m venv .venv && . .venv/bin/activate
pip install -r requirements.txt
pip install --no-deps basic-pitch==0.4.0     # its ONNX model is used, so TensorFlow isn't needed
cp .env.example .env                         # add KITS_API_KEY for AI voices (optional)

cd ../frontend && npm ci && npm run build
cd ../backend && uvicorn app.main:app --port 8000
```

Open http://localhost:8000. For interface work, run `npm run dev` in `frontend` beside the server.

**On an iPhone or iPad** the browser only allows the microphone over https, so host the app behind an https
address (any container host will run the `Dockerfile`; mount a volume at `/data`). Set `STUDIO_ACCESS_CODE`
first: anyone who can open the studio can spend your Kits credits. Everyone with the code shares one song list.

## How it works

| Step | What does it |
| --- | --- |
| Recording | AudioWorklet, uncompressed, with browser voice processing off |
| Melody | Spotify Basic Pitch finds notes; WORLD's f0 curve removes its harmonics and leaves one line |
| Harmony | `backend/app/harmony.py`: a dynamic-programming search over singable pitches, scoring chord fit, clashes with other voices, doubling, crossing, leaps, parallel fifths and octaves |
| Guide vocals | `backend/app/render.py`: WORLD resynthesis moves only the pitch, so words, timing, vibrato and breath stay yours |
| AI voices | `backend/app/kits.py`: sends the guide vocal to Kits AI, realigns the result, swaps it into the mix |
| Playback and mix | Web Audio on one clock; exports use the same gain, pan and reverb on the server |

Songs live in `backend/data/projects/<id>`.

## Good to know

- Sing alone. Backing music in the recording will confuse the melody detection. Wrong notes can be fixed by choosing Lead in the note editor.
- Harmony notes follow the lead's words. Moving a note's edge changes *where the pitch changes*, not when the word is sung, and deleting a note silences that word.
- Kits accepts one conversion a minute per account, so four parts take at least four minutes. Editing a part's notes never spends credits by itself.
- Changing a style's sound: `backend/app/presets.py`.

## Tests

```bash
cd backend && pip install -r requirements-dev.txt && pytest
node e2e/studio.mjs http://localhost:8000/ vocal.wav ./shots    # needs Playwright; drives the whole app
```

The audio tests sing a synthetic vocal, run the real pipeline and measure the pitch of what comes out. The Kits
tests intercept HTTP and check the client against the published API format.
