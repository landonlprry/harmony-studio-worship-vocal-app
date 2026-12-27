import { useEffect, useRef, useState } from "react";
import type { Project } from "../api";
import { engine } from "../audio/engine";
import { diatonic, PROGRESSIONS, TONICS } from "../music";
import { editProject, setKey, setProgression } from "../store";
import { Icon } from "./icons";

const CHORD = /^[A-G][#b]?(maj13|maj9|maj7|maj|madd9|mmaj7|m7b5|min7|min|m11|m9|m7|m6|m|M9|M7|M|7sus4|7sus|sus2|sus4|sus|add9|add4|add2|dim7|dim|aug|13|11|9|7|6|5|4|2)?(\/[A-G][#b]?)?$/;

export function NumberField({ label, value, min, max, step = 1, onCommit }: { label: string; value: number; min: number; max: number; step?: number; onCommit: (v: number) => void }) {
  const [text, setText] = useState(String(value));
  useEffect(() => setText(String(Math.round(value * 100) / 100)), [value]);
  const commit = () => {
    const v = parseFloat(text);
    if (Number.isFinite(v)) { const c = Math.min(max, Math.max(min, v)); if (c !== value) onCommit(c); setText(String(Math.round(c * 100) / 100)); }
    else setText(String(value));
  };
  return <label className="field"><span>{label}</span>
    <input inputMode="decimal" type="number" min={min} max={max} step={step} value={text} onChange={(e) => setText(e.target.value)} onBlur={commit}
      onKeyDown={(e) => e.key === "Enter" && (e.target as HTMLInputElement).blur()} /></label>;
}

export function SongPanel({ project }: { project: Project }) {
  const { key, keyEstimate: est, chords } = project;
  const taps = useRef<number[]>([]);
  const [focus, setFocus] = useState<number | null>(null);
  const tap = () => {
    const now = performance.now();
    taps.current = [...taps.current.filter((t) => now - t < 8000), now].slice(-8);
    if (taps.current.length > 1 && now - taps.current[taps.current.length - 2] > 2200) taps.current = [now];
    if (taps.current.length < 3) return;
    const span = (now - taps.current[0]) / (taps.current.length - 1);
    editProject({ bpm: Math.round(Math.min(240, Math.max(30, 60000 / span))) });
  };
  const setChord = (i: number, change: Partial<Project["chords"][number]>) => editProject({ chords: chords.map((c, j) => (j === i ? { ...c, ...change } : c)) });
  const estimateDiffers = est && (est.tonic !== key.tonic || est.mode !== key.mode);
  return (
    <div className="song-panel">
      <div className="fields">
        <label className="field"><span>Key</span>
          <select value={key.tonic} onChange={(e) => setKey({ ...key, tonic: e.target.value })}>
            {TONICS[key.mode].map((t) => <option key={t}>{t}</option>)}
          </select></label>
        <label className="field"><span>Mode</span>
          <select value={key.mode} onChange={(e) => {
            const mode = e.target.value as "major" | "minor";
            const same = { Db: "C#", "C#": "Db", Ab: "G#", "G#": "Ab" }[key.tonic];
            setKey({ mode, tonic: TONICS[mode].includes(key.tonic) ? key.tonic : same ?? key.tonic });
          }}><option value="major">Major</option><option value="minor">Minor</option></select></label>
        <label className="field"><span>Meter</span>
          <select value={project.beatsPerBar} onChange={(e) => {
            const beats = +e.target.value;
            editProject({ beatsPerBar: beats, chords: chords.map((c) => (c.beats === project.beatsPerBar ? { ...c, beats } : c)) });
          }}>{[2, 3, 4, 6].map((n) => <option key={n} value={n}>{n === 6 ? "6/8" : `${n}/4`}</option>)}</select></label>
      </div>
      {estimateDiffers && est.confidence > 0.6 && (
        <p className="notice inline">Your melody sounds like {est.tonic} {est.mode}.
          <button className="link" onClick={() => setKey({ tonic: est.tonic, mode: est.mode })}>Use {est.tonic} {est.mode}</button></p>
      )}
      <div className="fields">
        <NumberField label="Tempo (bpm)" value={project.bpm} min={30} max={240} onCommit={(bpm) => editProject({ bpm })} />
        <button className="secondary tap" onClick={tap}>Tap tempo</button>
      </div>

      <h3>Chords</h3>
      <ol className="chords">
        {chords.map((c, i) => (
          <ChordCellEditor key={i} symbol={c.symbol} beats={c.beats} active={focus === i} onFocus={() => setFocus(i)}
            onSymbol={(symbol) => setChord(i, { symbol })} onBeats={(beats) => setChord(i, { beats })}
            onRemove={() => { editProject({ chords: chords.filter((_, j) => j !== i) }); setFocus(null); }} />
        ))}
        {!chords.length && <li className="empty">No chords yet. Parts will follow the key alone until you add some.</li>}
      </ol>
      <div className="palette" aria-label="Add a chord">
        {diatonic(key).map((s) => <button key={s} className="chip" onClick={() => editProject({ chords: [...chords, { symbol: s, beats: project.beatsPerBar }] })}><Icon name="plus" size={13} />{s}</button>)}
      </div>
      <details className="more"><summary>Start from a common progression</summary>
        <div className="palette">
          {PROGRESSIONS[key.mode].map((d) => <button key={d.join()} className="chip" onClick={() => setProgression(d)}>{d.join("  ")}</button>)}
        </div></details>
      <label className="check"><input type="checkbox" checked={project.loopChords} onChange={(e) => editProject({ loopChords: e.target.checked })} />Repeat these chords to the end of the song</label>
      <div className="fields">
        <NumberField label="First downbeat (seconds)" value={project.offset} min={0} max={60} step={0.05} onCommit={(offset) => editProject({ offset })} />
        {project.lead && <button className="secondary tap" onClick={() => editProject({ offset: Math.round(engine.position() * 1000) / 1000 })}>Use playhead</button>}
      </div>
    </div>
  );
}

function ChordCellEditor({ symbol, beats, active, onFocus, onSymbol, onBeats, onRemove }: {
  symbol: string; beats: number; active: boolean; onFocus: () => void; onSymbol: (s: string) => void; onBeats: (b: number) => void; onRemove: () => void;
}) {
  const [text, setText] = useState(symbol);
  useEffect(() => setText(symbol), [symbol]);
  const clean = text.trim().replace(/^[a-g]/, (c) => c.toUpperCase());
  const ok = CHORD.test(clean) && !/maj13/.test(clean);
  const commit = () => { if (ok) { if (clean !== symbol) onSymbol(clean); setText(clean); } else setText(symbol); };
  return (
    <li className={active ? "active" : ""}>
      <input value={text} aria-label="Chord" aria-invalid={!ok} spellCheck={false} autoCapitalize="characters" autoComplete="off" onFocus={(e) => { onFocus(); e.target.select(); }}
        onChange={(e) => setText(e.target.value)} onBlur={commit} onKeyDown={(e) => e.key === "Enter" && (e.target as HTMLInputElement).blur()} />
      <div className="beats">
        <button aria-label="Fewer beats" disabled={beats <= 1} onClick={() => onBeats(beats - 1)}><Icon name="minus" size={14} /></button>
        <span>{beats} {beats === 1 ? "beat" : "beats"}</span>
        <button aria-label="More beats" disabled={beats >= 64} onClick={() => onBeats(beats + 1)}><Icon name="plus" size={14} /></button>
      </div>
      <button className="remove" aria-label={`Remove ${symbol}`} onClick={onRemove}><Icon name="close" size={14} /></button>
    </li>
  );
}
