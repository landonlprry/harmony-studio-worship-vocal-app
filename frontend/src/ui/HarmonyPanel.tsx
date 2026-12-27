import { useEffect, useState } from "react";
import type { Project } from "../api";
import { noteName, PART_COLOR } from "../music";
import { editProject, generate, useStudio } from "../store";

export function HarmonyPanel({ project }: { project: Project }) {
  const config = useStudio((s) => s.config)!;
  const job = useStudio((s) => Object.values(s.jobs).find((j) => j.kind === "generate"));
  const busy = useStudio((s) => Object.keys(s.jobs).length > 0);
  const [preset, setPreset] = useState(project.presetId);
  const [parts, setParts] = useState<string[]>([]);
  useEffect(() => {
    setPreset(project.presetId);
    setParts(project.tracks.length ? project.tracks.map((t) => t.part) : config.presets.find((p) => p.id === project.presetId)!.parts);
  }, [project.id, project.presetId, project.tracks.length]); // eslint-disable-line react-hooks/exhaustive-deps

  const go = () => {
    const edited = project.tracks.filter((t) => t.edited || t.ai).map((t) => t.name.toLowerCase());
    if (edited.length && !confirm(`This rewrites every part, including your edits and AI voices on: ${edited.join(", ")}. Continue?`)) return;
    void generate(preset, parts);
  };
  return (
    <div className="harmony-panel">
      <div className="presets" role="radiogroup" aria-label="Style">
        {config.presets.map((p) => (
          <label key={p.id} className="preset">
            <input type="radio" name="preset" checked={preset === p.id} onChange={() => { setPreset(p.id); setParts(p.parts); }} />
            <span className="preset-window" aria-hidden="true">{p.parts.map((x) => <i key={x} style={{ background: PART_COLOR[x] }} />)}</span>
            <span><b>{p.name}</b><small>{p.blurb}</small></span>
          </label>
        ))}
      </div>
      <h3>Parts</h3>
      <div className="part-picks">
        {config.parts.map((p) => (
          <label key={p.id} style={{ "--part": PART_COLOR[p.id] } as React.CSSProperties}>
            <input type="checkbox" checked={parts.includes(p.id)} onChange={(e) => setParts(e.target.checked ? [...parts, p.id] : parts.filter((x) => x !== p.id))} />
            <span className="pane" /><span>{p.name}</span><small>{p.id.startsWith("octave") ? "follows lead" : `${noteName(p.low, project.key)}–${noteName(p.high, project.key)}`}</small>
          </label>
        ))}
      </div>
      <button className="primary wide" onClick={go} disabled={!project.lead || !parts.length || busy}>
        {job ? `${job.message}…` : project.tracks.length ? "Rewrite harmonies" : "Create harmonies"}
      </button>
      {job && <div className="bar"><i style={{ transform: `scaleX(${Math.max(0.04, job.progress)})` }} /></div>}
      {!project.lead && <small className="hint">Record or upload a lead vocal first.</small>}
      {project.outdated && !job && <small className="hint">The melody, key or chords have changed since these parts were written.</small>}
      <label className="field slider"><span>Room</span>
        <input type="range" min={0} max={0.6} step={0.01} value={project.reverb} style={{ "--fill": `${(project.reverb / 0.6) * 100}%` } as React.CSSProperties} onChange={(e) => editProject({ reverb: +e.target.value })} /></label>
    </div>
  );
}
