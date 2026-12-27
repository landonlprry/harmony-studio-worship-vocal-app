import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Note, Project, Track } from "../api";
import { engine } from "../audio/engine";
import { chordSpans, PART_COLOR } from "../music";
import { editChannel, fit, removeTrack, setView, useStudio, zoom } from "../store";
import { Icon } from "./icons";
import { useCanvas } from "./useCanvas";

/** Drag to pan, tap to seek, pinch or ctrl-wheel to zoom. Shared by every timeline surface. */
export function useTimelineGestures(onTap: (seconds: number, e: PointerEvent) => void) {
  const ref = useRef<HTMLDivElement>(null);
  const tap = useRef(onTap);
  tap.current = onTap;
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const fingers = new Map<number, { x: number; y: number }>();
    let start = { x: 0, y: 0, scroll: 0 }, moved = false, spread = 0;
    const at = (x: number) => { const { view } = useStudio.getState(); return view.scroll + (x - el.getBoundingClientRect().left) / view.pps; };
    const down = (e: PointerEvent) => {
      if (e.button !== 0) return;
      fingers.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (fingers.size === 1) { start = { x: e.clientX, y: e.clientY, scroll: useStudio.getState().view.scroll }; moved = false; }
      else moved = true;
      spread = 0;
    };
    const move = (e: PointerEvent) => {
      if (!fingers.has(e.pointerId)) return;
      fingers.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (fingers.size === 2) {
        const [a, b] = [...fingers.values()];
        const d = Math.abs(a.x - b.x) + 20;
        if (spread) zoom(d / spread, at((a.x + b.x) / 2));
        spread = d;
        return;
      }
      if (!moved && Math.hypot(e.clientX - start.x, e.clientY - start.y) < 6) return;
      if (!moved) { moved = true; el.setPointerCapture(e.pointerId); }
      const { view } = useStudio.getState();
      setView({ scroll: start.scroll - (e.clientX - start.x) / view.pps });
    };
    const up = (e: PointerEvent) => {
      if (!fingers.delete(e.pointerId)) return;
      if (!moved && e.type === "pointerup") tap.current(at(e.clientX), e);
    };
    const wheel = (e: WheelEvent) => {
      if (e.ctrlKey || e.metaKey) { e.preventDefault(); zoom(Math.exp(-e.deltaY * 0.01), at(e.clientX)); return; }
      const dx = e.shiftKey ? e.deltaY || e.deltaX : e.deltaX;
      if (Math.abs(dx) > Math.abs(e.shiftKey ? 0 : e.deltaY)) {
        e.preventDefault();
        const { view } = useStudio.getState();
        setView({ scroll: view.scroll + dx / view.pps });
      }
    };
    el.addEventListener("pointerdown", down);
    el.addEventListener("pointermove", move);
    el.addEventListener("pointerup", up);
    el.addEventListener("pointercancel", up);
    el.addEventListener("wheel", wheel, { passive: false });
    return () => {
      el.removeEventListener("pointerdown", down);
      el.removeEventListener("pointermove", move);
      el.removeEventListener("pointerup", up);
      el.removeEventListener("pointercancel", up);
      el.removeEventListener("wheel", wheel);
    };
  }, []);
  return ref;
}

export function usePlayback() {
  const [, bump] = useState(0);
  useEffect(() => engine.subscribe(() => bump((n) => n + 1)), []);
  return engine;
}

/** A line that follows playback without re-rendering React. */
export function Playhead({ follow = false }: { follow?: boolean }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    let raf = 0;
    const tick = () => {
      const { view } = useStudio.getState();
      const t = engine.position();
      const x = (t - view.scroll) * view.pps;
      if (ref.current) {
        ref.current.style.transform = `translateX(${x}px)`;
        ref.current.style.opacity = x < -1 || x > view.width + 1 ? "0" : "1";
      }
      if (follow && engine.playing && (x > view.width * 0.92 || x < 0)) setView({ scroll: t - (view.width / view.pps) * 0.08 });
      raf = requestAnimationFrame(tick);
    };
    tick();
    return () => cancelAnimationFrame(raf);
  }, [follow]);
  return <div className="playhead" ref={ref} />;
}

export function useSpans(p: Project) {
  return useMemo(() => chordSpans(p.chords, p.bpm, p.offset, p.duration, p.loopChords), [p.chords, p.bpm, p.offset, p.duration, p.loopChords]);
}

export function Ruler({ project }: { project: Project }) {
  const view = useStudio((s) => s.view);
  const spans = useSpans(project);
  const draw = useCallback((g: CanvasRenderingContext2D, w: number, h: number) => {
    const spb = 60 / project.bpm;
    const bar = spb * project.beatsPerBar;
    const x = (t: number) => (t - view.scroll) * view.pps;
    g.font = "500 11px 'Schibsted Grotesk Variable', sans-serif";
    g.textBaseline = "middle";
    const every = Math.max(1, 2 ** Math.ceil(Math.log2(44 / (bar * view.pps))));
    for (let i = Math.max(0, Math.floor((view.scroll - project.offset) / bar)); project.offset + i * bar < view.scroll + w / view.pps; i++) {
      if (i % every) continue;
      const px = x(project.offset + i * bar);
      g.fillStyle = "#2c393e";
      g.fillRect(px, 4, 1, 12);
      g.fillStyle = "#8fa09f";
      g.fillText(String(i + 1), px + 5, 10);
    }
    g.font = "650 13px 'Schibsted Grotesk Variable', sans-serif";
    let labelEnd = -1;
    for (const s of spans) {
      const a = x(s.start), b = x(s.end);
      if (b < 0 || a > w) continue;
      g.fillStyle = "#1e282c";
      g.fillRect(a + 1, 22, Math.max(1, b - a - 2), h - 24);
      const tx = Math.max(a, 0) + 8;
      const tw = g.measureText(s.symbol).width;
      if (tx + tw < b - 3 && tx > labelEnd) { g.fillStyle = "#e9f0ee"; g.fillText(s.symbol, tx, 22 + (h - 24) / 2 + 1); labelEnd = tx + tw; }
    }
  }, [view, spans, project.bpm, project.beatsPerBar, project.offset]);
  const { ref } = useCanvas(draw);
  return <canvas ref={ref} className="ruler-canvas" />;
}

export function usePeaks(url: string | undefined) {
  const [state, set] = useState<{ url: string; peaks: Float32Array } | null>(null);
  useEffect(() => {
    if (!url) return;
    let live = true;
    engine.peaks(url).then((peaks) => live && set({ url, peaks })).catch(() => {});
    return () => { live = false; };
  }, [url]);
  return url ? state?.peaks ?? null : null; // keep showing the old take while a new one loads
}

function Lane({ url, notes, color, dim }: { url?: string; notes: Note[]; color: string; dim: boolean }) {
  const view = useStudio((s) => s.view);
  const peaks = usePeaks(url);
  const draw = useCallback((g: CanvasRenderingContext2D, w: number, h: number) => {
    const mid = h / 2;
    g.globalAlpha = dim ? 0.3 : 1;
    // Sung notes sit behind the waveform as panes, so a lane reads as melody and as sound.
    if (notes.length) {
      let lo = Infinity, hi = -Infinity;
      for (const n of notes) { lo = Math.min(lo, n.pitch); hi = Math.max(hi, n.pitch); }
      const range = Math.max(hi - lo, 7);
      const ph = Math.max(4, (h - 14) / (range + 1));
      g.fillStyle = color;
      const base = g.globalAlpha;
      for (const n of notes) {
        const a = (n.start - view.scroll) * view.pps, b = (n.end - view.scroll) * view.pps;
        if (b < 0 || a > w) continue;
        g.globalAlpha = base * 0.26;
        g.fillRect(a, 7 + (1 - (n.pitch - lo + 0.5) / (range + 1)) * (h - 14) - ph / 2, Math.max(1, b - a - 1), ph);
      }
      g.globalAlpha = base;
    }
    if (!peaks) return;
    g.fillStyle = color;
    g.beginPath();
    g.moveTo(0, mid);
    const step = 100 / view.pps;
    const amp: number[] = [];
    for (let px = 0; px <= w; px++) {
      const a = Math.floor((view.scroll + px / view.pps) * 100);
      let m = 0;
      for (let i = Math.max(0, a); i < Math.min(peaks.length, a + Math.max(1, step)); i++) m = Math.max(m, peaks[i]);
      amp.push(Math.max(0.6, Math.pow(m, 0.8) * (mid - 5)));
    }
    amp.forEach((v, px) => g.lineTo(px, mid - v));
    for (let px = amp.length - 1; px >= 0; px--) g.lineTo(px, mid + amp[px]);
    g.fill();
  }, [peaks, notes, color, dim, view]);
  const { ref } = useCanvas(draw);
  return <canvas ref={ref} className="lane-canvas" />;
}

function TrackRow({ id, name, part, project, track, audible }: { id: string; name: string; part: string; project: Project; track: Track | null; audible: boolean }) {
  const channel = track ?? project.lead!;
  const selected = useStudio((s) => s.selected === id);
  const job = useStudio((s) => Object.values(s.jobs).find((j) => j.trackId === id));
  const take = track ? (track.source === "ai" && track.ai) || track.guide : null;
  const color = PART_COLOR[part];
  const gestures = useTimelineGestures((t) => { useStudio.setState({ selected: id }); engine.seek(t); });
  const status = job ? job.message
    : track && !take ? "Not sung yet"
    : track?.source === "ai" ? track.ai?.voiceName ?? "AI voice"
    : track?.ai && !track.ai.current ? "Edited since AI render"
    : track ? "Your voice, shifted" : "As recorded";
  return (
    <div className={`row ${selected ? "selected" : ""}`} style={{ "--part": color } as React.CSSProperties}>
      <div className="row-head">
        <button className="row-name" aria-pressed={selected} onClick={() => useStudio.setState({ selected: id })}>
          <span className="pane" /><span className="row-label"><b>{name}</b><small className={job ? "busy" : ""}>{status}</small></span>
        </button>
        <div className="row-buttons">
          <button className="ms mute" aria-pressed={channel.muted} aria-label={`Mute ${name}`} onClick={() => editChannel(id, { muted: !channel.muted })}>M</button>
          <button className="ms solo" aria-pressed={channel.solo} aria-label={`Solo ${name}`} onClick={() => editChannel(id, { solo: !channel.solo })}>S</button>
        </div>
        <Fader value={channel.volume} name={name} onChange={(volume) => editChannel(id, { volume })} />
        {track && (
          <button className="voice-button" onClick={() => useStudio.setState({ voiceFor: id, selected: id })} disabled={!!job}>
            <Icon name="voice" size={16} />Voice
          </button>
        )}
      </div>
      <div className="lane" ref={gestures}>
        <Lane url={take?.url ?? (track ? undefined : project.lead!.url)} notes={track ? track.notes : project.melody} color={color}
          dim={!audible || (!!track && !!take && !take.current)} />
        <Playhead />
        {job && <div className="lane-progress" style={{ transform: `scaleX(${Math.max(0.03, job.progress)})` }} />}
      </div>
    </div>
  );
}

/** Fader position is perceptual: 75% of travel is unity gain. */
export function Fader({ value, name, onChange }: { value: number; name: string; onChange: (v: number) => void }) {
  const pos = Math.min(1, Math.sqrt(value) * 0.75);
  const db = value < 0.001 ? "off" : `${(20 * Math.log10(value)).toFixed(1).replace("-", "−")} dB`;
  return (
    <label className="fader" title={`${name} volume: ${db}. Double-click for 0 dB.`}>
      <input type="range" min={0} max={1} step={0.005} value={pos} aria-label={`${name} volume`} aria-valuetext={db}
        style={{ "--fill": `${pos * 100}%` } as React.CSSProperties}
        onChange={(e) => onChange(Math.round((+e.target.value / 0.75) ** 2 * 1000) / 1000)} onDoubleClick={() => onChange(1)} />
      <span>{db}</span>
    </label>
  );
}

export function Arrangement({ project }: { project: Project }) {
  const gestures = useTimelineGestures((t) => engine.seek(t));
  const width = useRef<HTMLDivElement>(null);
  const selected = useStudio((s) => s.selected);
  useEffect(() => {
    const el = width.current;
    if (!el) return;
    let first = true;
    const ro = new ResizeObserver(() => {
      if (!el.clientWidth) return;
      const wasFit = first;
      first = false;
      setView({ width: el.clientWidth });
      if (wasFit) fit();
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const strips = [project.lead!, ...project.tracks];
  const soloing = strips.some((s) => s.solo);
  const on = (s: { muted: boolean; solo: boolean }) => !s.muted && (s.solo || !soloing);
  const track = project.tracks.find((t) => t.id === selected);
  return (
    <section className="arrangement" aria-label="Tracks">
      <div className="ruler">
        <div className="ruler-tools">
          <button className="icon" onClick={() => zoom(1 / 1.5)} aria-label="Zoom out"><Icon name="minus" /></button>
          <button className="icon" onClick={() => zoom(1.5)} aria-label="Zoom in"><Icon name="plus" /></button>
          <button className="icon" onClick={fit} aria-label="Fit the whole song"><Icon name="fit" /></button>
          {track && (
            <button className="icon push" aria-label={`Remove ${track.name}`} onClick={() => confirm(`Remove the ${track.name.toLowerCase()} part?`) && void removeTrack(track.id)}><Icon name="trash" /></button>
          )}
        </div>
        <div className="ruler-lane" ref={gestures}>
          <div ref={width} className="measure" />
          <Ruler project={project} /><Playhead follow />
        </div>
      </div>
      <div className="rows">
        <TrackRow id="lead" name="Lead" part="lead" project={project} track={null} audible={on(project.lead!)} />
        {project.tracks.map((t) => <TrackRow key={t.id} id={t.id} name={t.name} part={t.part} project={project} track={t} audible={on(t)} />)}
      </div>
    </section>
  );
}
