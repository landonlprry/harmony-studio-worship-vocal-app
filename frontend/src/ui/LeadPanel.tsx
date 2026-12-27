import { useEffect, useRef, useState } from "react";
import type { Project } from "../api";
import { engine } from "../audio/engine";
import { micProblem, Recorder, type RecorderOptions } from "../audio/recorder";
import { clock } from "../music";
import { sendLead, sendRecording, toast, useStudio } from "../store";
import { Icon } from "./icons";
import { useCanvas } from "./useCanvas";

export function LeadPanel({ project, hero = false }: { project: Project; hero?: boolean }) {
  const [rec, setRec] = useState<Recorder | null>(null);
  const [starting, setStarting] = useState(false);
  const [click, setClick] = useState<RecorderOptions["click"]>("count");
  const [over, setOver] = useState(false);
  const file = useRef<HTMLInputElement>(null);
  const unsent = useStudio((s) => s.unsent);
  const maxMinutes = useStudio((s) => s.config?.maxMinutes ?? 8);
  const job = useStudio((s) => Object.values(s.jobs).find((j) => j.kind === "analyse"));
  const busy = useStudio((s) => Object.keys(s.jobs).length > 0);
  const recRef = useRef<Recorder | null>(null);
  recRef.current = rec;
  useEffect(() => () => recRef.current?.cancel(), []);

  const replaceOk = () => !project.lead || !project.tracks.length || confirm("This replaces the lead vocal and removes its harmonies. Continue?");

  const start = async () => {
    if (!replaceOk()) return;
    engine.pause();
    setStarting(true);
    try { setRec(await Recorder.start({ click, bpm: project.bpm, beatsPerBar: project.beatsPerBar })); }
    catch (e) { toast(micProblem(e), { bad: true }); }
    finally { setStarting(false); }
  };
  const stop = async () => {
    const r = rec!;
    setRec(null);
    const take = await r.stop();
    if (take.seconds < 1) return toast("That take was too short to use. Record at least a line of the song.", { bad: true });
    await sendRecording(take);
  };
  const pick = (f: File | undefined) => { if (f && replaceOk()) void sendLead(f, f.name, null); };

  if (rec) return <LiveTake rec={rec} beats={click === "off" ? 0 : project.beatsPerBar} bpm={project.bpm} maxMinutes={maxMinutes} onStop={stop} onCancel={() => { rec.cancel(); setRec(null); }} />;
  if (job) return (
    <div className="lead-panel working" role="status">
      <p className="working-text">{job.message}…</p>
      <div className="bar"><i style={{ transform: `scaleX(${Math.max(0.04, job.progress)})` }} /></div>
    </div>
  );
  return (
    <div className={`lead-panel ${over ? "over" : ""}`}
      onDragOver={(e) => { e.preventDefault(); setOver(true); }} onDragLeave={() => setOver(false)}
      onDrop={(e) => { e.preventDefault(); setOver(false); pick(e.dataTransfer.files[0]); }}>
      {hero && <div className="hero-words"><h1>Sing the melody</h1>
        <p>One voice, close to the mic, nothing else playing. Harmony Studio listens for the notes and builds the other parts from your own performance.</p></div>}
      {unsent && (
        <div className="notice"><p>Your last take hasn't been processed. It's still on this device.</p>
          <div className="button-row">
            <button className="primary small" onClick={() => void sendLead(unsent.blob, unsent.name, unsent.offset)}>Try again</button>
            <button className="quiet small" onClick={() => save(unsent.blob, unsent.name)}>Save the file</button>
          </div></div>
      )}
      <div className="capture">
        <button className="record" onClick={start} disabled={starting || busy} aria-label={project.lead ? "Record a new take" : "Record"}><Icon name="mic" size={hero ? 34 : 24} /></button>
        <div className="capture-side">
          <button className="secondary" onClick={() => file.current!.click()} disabled={busy}><Icon name="upload" />Upload audio</button>
          <small>WAV, MP3, M4A, FLAC. Up to {maxMinutes} minutes.</small>
        </div>
        <input ref={file} type="file" accept="audio/*,.wav,.mp3,.m4a,.flac,.ogg,.webm,video/mp4" hidden onChange={(e) => { pick(e.target.files?.[0]); e.target.value = ""; }} />
      </div>
      <fieldset className="segmented"><legend>Metronome at {Math.round(project.bpm)} bpm</legend>
        {([["off", "Off"], ["count", "Count-in"], ["always", "All through"]] as const).map(([v, label]) => (
          <label key={v}><input type="radio" name="click" checked={click === v} onChange={() => setClick(v)} />{label}</label>
        ))}
      </fieldset>
      {click !== "off" && <small className="hint">Wear headphones so the mic doesn't pick up the click. Set the tempo first: the chords start on the beat after the count-in.</small>}
    </div>
  );
}

function save(blob: Blob, name: string) {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}

function LiveTake({ rec, beats, bpm, maxMinutes, onStop, onCancel }: { rec: Recorder; beats: number; bpm: number; maxMinutes: number; onStop: () => void; onCancel: () => void }) {
  const time = useRef<HTMLOutputElement>(null);
  const [clipped, setClipped] = useState(false);
  const [quiet, setQuiet] = useState(false);
  const stop = useRef(onStop);
  stop.current = onStop;
  const { ref, paint } = useCanvas((g, w, h) => {
    const bars = Math.floor(w / 4);
    const hist = rec.history.slice(-bars);
    hist.forEach((v, i) => {
      const a = Math.max(1, Math.sqrt(v) * (h / 2));
      g.fillStyle = v > 0.985 ? "#ff5a4f" : "#f6ead0";
      g.fillRect(w - (hist.length - i) * 4, h / 2 - a, 3, a * 2);
    });
  });
  useEffect(() => {
    let raf = 0, ended = false;
    const tick = () => {
      const t = rec.elapsed;
      if (time.current) time.current.textContent = t < 0 ? String(Math.min(beats, Math.max(1, beats + Math.floor((t * bpm) / 60) + 1))) : clock(t);
      setClipped(rec.clipped);
      setQuiet(t > 4 && Math.max(...rec.history.slice(-90)) < 0.02);
      paint();
      if (t > maxMinutes * 60 - 5 && !ended) { ended = true; stop.current(); return; }
      raf = requestAnimationFrame(tick);
    };
    tick();
    return () => cancelAnimationFrame(raf);
  }, [rec, beats, bpm, maxMinutes, paint]);
  return (
    <div className="lead-panel live">
      <output className="live-time" ref={time} />
      <canvas className="live-wave" ref={ref} />
      <p className="live-note" role="status">{clipped ? "Too loud: back away from the mic or lower the input" : quiet ? "Very quiet: move closer to the mic" : "Recording"}</p>
      <div className="button-row"><button className="stop" onClick={onStop} aria-label="Stop and use this take"><i /></button><button className="quiet" onClick={onCancel}>Discard</button></div>
    </div>
  );
}
