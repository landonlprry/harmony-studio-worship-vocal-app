import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Note, Project } from "../api";
import { engine } from "../audio/engine";
import { noteName, PART_COLOR, pc, scale } from "../music";
import { editNotes, newId, notesOf, resolveOverlaps, setView, timeTravel, useStudio, zoom } from "../store";
import { Icon } from "./icons";
import { useCanvas } from "./useCanvas";

const LOW = 33, HIGH = 91;
const BLACK = new Set([1, 3, 6, 8, 10]);
type Grip = "move" | "start" | "end";
interface Drag { ids: Set<string>; grip: Grip; x: number; y: number; origin: Note[]; pitch: number; draft: Note[] | null }

export function PianoRoll({ project }: { project: Project }) {
  const target = useStudio((s) => s.selected);
  const view = useStudio((s) => s.view);
  const history = useStudio((s) => s.history[target]);
  const [row, setRow] = useState(16);
  const [top, setTop] = useState(72); // highest visible pitch, fractional
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [drag, setDrag] = useState<Drag | null>(null);
  const [snap, setSnap] = useState(false);
  const [adding, setAdding] = useState(false);
  const track = project.tracks.find((t) => t.id === target);
  const part = track?.part ?? "lead";
  const notes = drag?.draft ?? notesOf(project, target);
  const inKey = useMemo(() => scale(project.key), [project.key]);
  const info = useStudio((s) => s.config?.parts.find((p) => p.id === part));

  // Bring the part into view when switching to it.
  const boxRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const ns = notesOf(useStudio.getState().project!, target);
    setPicked(new Set());
    if (!ns.length) return;
    const pitches = ns.map((n) => n.pitch);
    const mid = (Math.min(...pitches) + Math.max(...pitches)) / 2;
    setTop(clampTop(mid + (boxRef.current?.clientHeight ?? 260) / row / 2, row, boxRef.current?.clientHeight ?? 260));
  }, [target, project.id]); // eslint-disable-line react-hooks/exhaustive-deps

  const draw = useCallback((g: CanvasRenderingContext2D, w: number, h: number) => {
    const x = (t: number) => (t - view.scroll) * view.pps;
    const y = (p: number) => (top - p) * row;
    for (let p = Math.floor(top); y(p) < h; p--) {
      const k = ((p % 12) + 12) % 12;
      g.fillStyle = k === pc(project.key.tonic) ? "#1a2427" : inKey.has(k) ? "#151d20" : "#101719";
      g.fillRect(0, y(p), w, row - 1);
    }
    if (info) { // outside this voice's range
      g.fillStyle = "rgba(14,20,22,.62)";
      const a = y(info.high), b = y(info.low - 1);
      if (a > 0) g.fillRect(0, 0, w, a);
      if (b < h) g.fillRect(0, b, w, h - b);
    }
    const spb = 60 / project.bpm;
    const beatPx = spb * view.pps;
    for (let i = Math.max(0, Math.floor((view.scroll - project.offset) / spb)); ; i++) {
      const px = x(project.offset + i * spb);
      if (px > w) break;
      const isBar = i % project.beatsPerBar === 0;
      if (!isBar && beatPx < 12) continue;
      g.fillStyle = isBar ? "#34444a" : "#1f2a2e";
      g.fillRect(px, 0, 1, h);
    }
    g.textBaseline = "middle";
    const now = engine.position();
    const layers = [{ id: "lead", part: "lead", notes: project.melody }, ...project.tracks].filter((l) => l.id !== target);
    for (const l of layers) {
      g.fillStyle = PART_COLOR[l.part];
      for (const n of l.notes) {
        const a = x(n.start), b = x(n.end);
        if (b < 0 || a > w) continue;
        const lit = engine.playing && now >= n.start && now < n.end;
        g.globalAlpha = lit ? 0.5 : 0.17;
        g.fillRect(a, y(n.pitch) + row * 0.28, Math.max(2, b - a - 1), row * 0.44);
      }
    }
    g.globalAlpha = 1;
    g.font = `650 ${Math.min(12, row - 4)}px 'Schibsted Grotesk Variable', sans-serif`;
    for (const n of notes) {
      const a = x(n.start), b = x(n.end), ny = y(n.pitch);
      if (b < 0 || a > w) continue;
      const lit = engine.playing && now >= n.start && now < n.end;
      const on = picked.has(n.id);
      const wide = Math.max(3, b - a - 1);
      if (lit) { g.shadowColor = PART_COLOR[part]; g.shadowBlur = 18; }
      g.fillStyle = PART_COLOR[part];
      g.globalAlpha = lit || on ? 1 : 0.8;
      g.beginPath();
      g.roundRect(a, ny, wide, row - 1, 3);
      g.fill();
      g.shadowBlur = 0;
      g.globalAlpha = 1;
      if (on) { g.strokeStyle = "#fff"; g.lineWidth = 2; g.stroke(); }
      if (wide > 34 && row >= 13) { g.fillStyle = "#0e1416"; g.fillText(noteName(n.pitch, project.key), Math.max(a, 0) + 6, ny + row / 2); }
    }
  }, [view, top, row, notes, picked, project, part, target, inKey, info]);
  const { ref: canvas, paint } = useCanvas(draw);

  // Light notes as they are sung.
  const head = useRef<HTMLDivElement>(null);
  useEffect(() => {
    let raf = 0, was = false;
    const tick = () => {
      const v = useStudio.getState().view;
      if (head.current) head.current.style.transform = `translateX(${(engine.position() - v.scroll) * v.pps}px)`;
      if (engine.playing || was) paint();
      was = engine.playing;
      raf = requestAnimationFrame(tick);
    };
    tick();
    return () => cancelAnimationFrame(raf);
  }, [paint]);

  const keys = useCanvas(useCallback((g: CanvasRenderingContext2D, w: number, h: number) => {
    g.textBaseline = "middle";
    g.font = "500 10px 'Schibsted Grotesk Variable', sans-serif";
    for (let p = Math.floor(top); (top - p) * row < h; p--) {
      const black = BLACK.has(((p % 12) + 12) % 12);
      const ky = (top - p) * row;
      g.fillStyle = black ? "#0e1416" : "#c9d3d0";
      g.fillRect(0, ky, black ? w * 0.62 : w, row - 1);
      if (p % 12 === 0) { g.fillStyle = "#0e1416"; g.fillText(`C${p / 12 - 1}`, w - 18, ky + row / 2); }
    }
  }, [top, row]));

  // ---------------------------------------------------------- pointer editing
  const quantum = 60 / project.bpm / 4;
  const snapped = (t: number) => (snap ? project.offset + Math.round((t - project.offset) / quantum) * quantum : t);
  const live = useRef({ top, row, notes, picked, snapped, target, adding, project, view });
  live.current = { top, row, notes, picked, snapped, target, adding, project, view };

  useEffect(() => {
    const el = boxRef.current!;
    const fingers = new Map<number, { x: number; y: number }>();
    let mode: "none" | "note" | "pan" | "pinch" = "none";
    let d: Drag | null = null, pan = { x: 0, y: 0, scroll: 0, top: 0 }, moved = false, spread = 0, lastTap = { t: 0, x: 0, y: 0 };
    const where = (e: { clientX: number; clientY: number }) => {
      const r = el.getBoundingClientRect(), s = live.current;
      return { t: s.view.scroll + (e.clientX - r.left) / s.view.pps, p: Math.ceil(s.top - (e.clientY - r.top) / s.row) };
    };
    const hit = (e: PointerEvent) => {
      const { t, p } = where(e), s = live.current;
      const reach = e.pointerType === "touch" ? 1 : 0; // fingers are wider than a row
      const near = s.notes.filter((n) => Math.abs(n.pitch - p) <= reach && t >= n.start - 0.02 && t <= n.end + 0.02);
      return near.sort((a, b) => Math.abs(a.pitch - p) - Math.abs(b.pitch - p))[0];
    };
    const add = (e: PointerEvent) => {
      const { t, p } = where(e), s = live.current;
      const beat = 60 / s.project.bpm;
      const start = Math.max(0, s.snapped(t));
      const n: Note = { id: newId(), start, end: Math.min(start + beat, s.project.duration), pitch: p, velocity: 0.8 };
      if (n.end - n.start < 0.06) return;
      editNotes(s.target, resolveOverlaps([...s.notes, n], new Set([n.id])));
      setPicked(new Set([n.id]));
      engine.audition(p);
    };
    const down = (e: PointerEvent) => {
      if (e.button !== 0) return;
      el.focus({ preventScroll: true });
      el.setPointerCapture(e.pointerId);
      fingers.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (fingers.size > 1) { mode = "pinch"; d = null; setDrag(null); spread = 0; return; }
      moved = false;
      const s = live.current;
      const n = hit(e);
      if (n) {
        mode = "note";
        const multi = e.shiftKey || e.metaKey || e.ctrlKey;
        let ids = s.picked;
        if (multi) { ids = new Set(s.picked); if (ids.has(n.id)) ids.delete(n.id); else ids.add(n.id); }
        else if (!s.picked.has(n.id)) ids = new Set([n.id]);
        setPicked(ids);
        const { t } = where(e);
        const edge = Math.min((e.pointerType === "touch" ? 14 : 7) / s.view.pps, (n.end - n.start) / 4);
        const grip: Grip = t < n.start + edge ? "start" : t > n.end - edge ? "end" : "move";
        d = { ids: ids.has(n.id) ? ids : new Set([n.id]), grip, x: e.clientX, y: e.clientY, origin: s.notes, pitch: n.pitch, draft: null };
        engine.audition(n.pitch);
      } else {
        mode = "pan";
        pan = { x: e.clientX, y: e.clientY, scroll: s.view.scroll, top: s.top };
      }
    };
    const move = (e: PointerEvent) => {
      const s = live.current;
      if (!fingers.has(e.pointerId)) {
        if (e.pointerType === "mouse") {
          const n = hit(e), { t } = where(e);
          const edge = n ? Math.min(7 / s.view.pps, (n.end - n.start) / 4) : 0;
          el.style.cursor = !n ? (s.adding ? "crosshair" : "default") : t < n.start + edge || t > n.end - edge ? "ew-resize" : "grab";
        }
        return;
      }
      const prev = fingers.get(e.pointerId)!;
      fingers.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (mode === "pinch" && fingers.size === 2) {
        const [a, b] = [...fingers.values()];
        const dist = Math.hypot(a.x - b.x, a.y - b.y);
        if (spread) zoom(dist / spread, where({ clientX: (a.x + b.x) / 2, clientY: 0 }).t);
        spread = dist;
        setTop((v) => clampTop(v + (e.clientY - prev.y) / 2 / s.row, s.row, el.clientHeight));
        return;
      }
      const from = mode === "note" && d ? d : pan;
      if (!moved && Math.hypot(e.clientX - from.x, e.clientY - from.y) < 5) return;
      moved = true;
      if (mode === "pan") {
        setView({ scroll: pan.scroll - (e.clientX - pan.x) / s.view.pps });
        setTop(clampTop(pan.top + (e.clientY - pan.y) / s.row, s.row, el.clientHeight));
      } else if (mode === "note" && d) {
        const dt = (e.clientX - d.x) / s.view.pps, dp = -Math.round((e.clientY - d.y) / s.row);
        const { ids, grip } = d;
        const draft = d.origin.map((n) => {
          if (!ids.has(n.id)) return n;
          if (grip === "start") return { ...n, start: Math.max(0, Math.min(s.snapped(n.start + dt), n.end - 0.08)) };
          if (grip === "end") return { ...n, end: Math.min(s.project.duration, Math.max(s.snapped(n.end + dt), n.start + 0.08)) };
          const len = n.end - n.start;
          // Small sideways wobble while changing pitch shouldn't nudge the timing.
          const start = Math.abs(e.clientX - d!.x) < 10 ? n.start : Math.max(0, Math.min(s.snapped(n.start + dt), s.project.duration - len));
          return { ...n, start, end: start + len, pitch: Math.max(LOW, Math.min(HIGH, n.pitch + dp)) };
        });
        if (grip === "move" && d.pitch + dp !== (d as Drag & { heard?: number }).heard) {
          (d as Drag & { heard?: number }).heard = d.pitch + dp;
          if (dp) engine.audition(d.pitch + dp);
        }
        d = Object.assign(d, { draft });
        setDrag({ ...d });
      }
    };
    const up = (e: PointerEvent) => {
      if (!fingers.delete(e.pointerId)) return;
      if (mode === "note" && d?.draft && e.type === "pointerup") editNotes(live.current.target, resolveOverlaps(d.draft, d.ids));
      else if (mode === "pan" && !moved && e.type === "pointerup") {
        const twice = e.timeStamp - lastTap.t < 350 && Math.hypot(e.clientX - lastTap.x, e.clientY - lastTap.y) < 20;
        if (live.current.adding || twice) add(e);
        else { setPicked(new Set()); engine.seek(where(e).t); }
        lastTap = { t: twice ? 0 : e.timeStamp, x: e.clientX, y: e.clientY };
      }
      if (!fingers.size) { mode = "none"; d = null; setDrag(null); }
    };
    const wheel = (e: WheelEvent) => {
      e.preventDefault();
      const s = live.current;
      if (e.ctrlKey || e.metaKey) return zoom(Math.exp(-e.deltaY * 0.01), where(e).t);
      setView({ scroll: s.view.scroll + (e.shiftKey ? e.deltaY : e.deltaX) / s.view.pps });
      if (!e.shiftKey) setTop((v) => clampTop(v - e.deltaY / s.row, s.row, el.clientHeight));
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

  const shift = (by: number) => {
    const ns = notesOf(project, target);
    const next = ns.map((n) => (picked.has(n.id) ? { ...n, pitch: Math.max(LOW, Math.min(HIGH, n.pitch + by)) } : n));
    editNotes(target, next);
    if (picked.size === 1) engine.audition(next.find((n) => picked.has(n.id))!.pitch);
  };
  const remove = () => { editNotes(target, notesOf(project, target).filter((n) => !picked.has(n.id))); setPicked(new Set()); };
  const count = notes.filter((n) => picked.has(n.id)).length;

  const onKey = (e: React.KeyboardEvent) => {
    const mod = e.metaKey || e.ctrlKey;
    if (mod && e.key.toLowerCase() === "z") timeTravel(target, e.shiftKey ? "redo" : "undo");
    else if (mod && e.key.toLowerCase() === "a") setPicked(new Set(notes.map((n) => n.id)));
    else if (count && (e.key === "Delete" || e.key === "Backspace")) remove();
    else if (count && e.key === "ArrowUp") shift(e.shiftKey ? 12 : 1);
    else if (count && e.key === "ArrowDown") shift(e.shiftKey ? -12 : -1);
    else if (e.key === "Escape") setPicked(new Set());
    else if ((e.key === "ArrowRight" || e.key === "ArrowLeft") && notes.length) {
      const i = notes.findIndex((n) => picked.has(n.id));
      const next = notes[Math.max(0, Math.min(notes.length - 1, i < 0 ? 0 : i + (e.key === "ArrowRight" ? 1 : -1)))];
      setPicked(new Set([next.id]));
      engine.audition(next.pitch);
      if (next.start < view.scroll || next.end > view.scroll + view.width / view.pps) setView({ scroll: next.start - 0.5 });
    } else return;
    e.preventDefault();
  };

  return (
    <section className="roll" aria-label="Note editor" style={{ "--part": PART_COLOR[part] } as React.CSSProperties}>
      <div className="roll-tools">
        <label className="roll-part"><span className="pane" />
          <select value={target} onChange={(e) => useStudio.setState({ selected: e.target.value })} aria-label="Part to edit">
            <option value="lead">Lead</option>
            {project.tracks.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
          </select>
        </label>
        <div className="tool-set">
          <button className="icon" onClick={() => timeTravel(target, "undo")} disabled={!history?.undo.length} aria-label="Undo"><Icon name="undo" /></button>
          <button className="icon" onClick={() => timeTravel(target, "redo")} disabled={!history?.redo.length} aria-label="Redo"><Icon name="redo" /></button>
        </div>
        <div className="tool-set">
          <button className="chip" aria-pressed={adding} onClick={() => setAdding(!adding)}><Icon name="plus" size={16} />Add notes</button>
          <button className="chip" aria-pressed={snap} onClick={() => setSnap(!snap)} title="Snap edits to sixteenth notes">Snap</button>
        </div>
        <div className="tool-set selection">
          <button className="icon" disabled={!count} onClick={() => shift(1)} aria-label="Up a semitone"><Icon name="up" /></button>
          <button className="icon" disabled={!count} onClick={() => shift(-1)} aria-label="Down a semitone"><Icon name="down" /></button>
          <button className="icon" disabled={!count} onClick={remove} aria-label="Delete selected notes"><Icon name="trash" /></button>
          <span className="hint">{count ? `${count} selected` : target === "lead" ? "Fix any note that was heard wrong" : "Drag a note to change its pitch"}</span>
        </div>
      </div>
      <canvas className="keys" ref={keys.ref} aria-hidden="true" onPointerDown={(e) => {
        const r = e.currentTarget.getBoundingClientRect();
        engine.audition(Math.ceil(top - (e.clientY - r.top) / row));
      }} />
      <div className="roll-grid" ref={boxRef} tabIndex={0} onKeyDown={onKey} role="application"
        aria-label={`${track?.name ?? "Lead"} notes. Left and right arrows choose a note, up and down change its pitch, Delete removes it.`}>
        <canvas ref={canvas} />
        <div className="playhead" ref={head} />
        <span className="sr" aria-live="polite">{count === 1 ? noteName(notes.find((n) => picked.has(n.id))!.pitch, project.key) : ""}</span>
      </div>
      <input className="row-zoom" type="range" min={10} max={28} value={row} aria-label="Note height" onChange={(e) => {
        const r = +e.target.value, h = boxRef.current!.clientHeight, mid = top - h / row / 2;
        setRow(r); setTop(clampTop(mid + h / r / 2, r, h));
      }} />
    </section>
  );
}

function clampTop(top: number, row: number, height: number): number {
  return Math.max(LOW + height / row, Math.min(HIGH + 1, top));
}
