import { useEffect, useState } from "react";
import { call, type Project, type ProjectSummary } from "../api";
import { clock, PART_COLOR } from "../music";
import { fail } from "../store";
import { Icon } from "./icons";

export function Home() {
  const [list, setList] = useState<ProjectSummary[] | null>(null);
  const [making, setMaking] = useState(false);
  const load = () => call<ProjectSummary[]>("GET", "/projects").then(setList).catch(fail);
  useEffect(() => { void load(); }, []);
  const make = async () => {
    setMaking(true);
    try { location.hash = `#/${(await call<Project>("POST", "/projects", { name: "Untitled song" })).id}`; } catch (e) { fail(e); setMaking(false); }
  };
  const remove = async (p: ProjectSummary) => {
    if (!confirm(`Delete “${p.name}” and all its recordings? This can't be undone.`)) return;
    try { await call("DELETE", `/projects/${p.id}`); await load(); } catch (e) { fail(e); }
  };
  return (
    <main className="home">
      <div className="window" aria-hidden="true">{["octave_up", "soprano", "alto", "lead", "tenor", "bass", "octave_down"].map((p) => <i key={p} style={{ background: PART_COLOR[p] }} />)}</div>
      <h1>Harmony Studio</h1>
      <p className="lede">Sing the melody once. Get every part around it, written to your chords and sung with your phrasing.</p>
      <button className="primary big" onClick={make} disabled={making}>New song</button>
      {list && list.length > 0 && (
        <section><h2>Your songs</h2>
          <ul className="songs">{list.map((p) => (
            <li key={p.id}><a href={`#/${p.id}`}>
              <span className="panes">{["lead", ...p.parts].map((x) => <i key={x} style={{ background: PART_COLOR[x], opacity: p.duration ? 1 : 0.25 }} />)}</span>
              <span><b>{p.name}</b><small>{p.duration ? `${p.key.tonic} ${p.key.mode}, ${clock(p.duration).replace(/\..*/, "")}` : "Nothing recorded yet"}</small></span>
              <time dateTime={new Date(p.updatedAt * 1000).toISOString()}>{new Date(p.updatedAt * 1000).toLocaleDateString(undefined, { month: "short", day: "numeric" })}</time></a>
              <button className="icon" onClick={() => void remove(p)} aria-label={`Delete ${p.name}`}><Icon name="trash" /></button></li>
          ))}</ul></section>
      )}
    </main>
  );
}
