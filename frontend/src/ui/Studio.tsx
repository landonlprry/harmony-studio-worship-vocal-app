import { useEffect, useRef, useState } from "react";
import { engine, type Strip } from "../audio/engine";
import { clock } from "../music";
import { editProject, type Tab, toast, useStudio } from "../store";
import { ExportDialog } from "./ExportDialog";
import { HarmonyPanel } from "./HarmonyPanel";
import { Icon, type IconName } from "./icons";
import { LeadPanel } from "./LeadPanel";
import { PianoRoll } from "./PianoRoll";
import { SongPanel } from "./SongPanel";
import { Arrangement, Fader, usePlayback } from "./Timeline";
import { VoiceDialog } from "./VoiceDialog";

const TABS: { id: Tab; label: string; icon: IconName }[] = [
  { id: "lead", label: "Lead", icon: "mic" }, { id: "song", label: "Song", icon: "song" }, { id: "harmony", label: "Parts", icon: "parts" },
  { id: "mix", label: "Mix", icon: "mix" }, { id: "edit", label: "Notes", icon: "edit" },
];

function useWide() {
  const q = "(min-width: 960px)";
  const [wide, set] = useState(() => matchMedia(q).matches);
  useEffect(() => {
    const m = matchMedia(q), fn = () => set(m.matches);
    m.addEventListener("change", fn);
    return () => m.removeEventListener("change", fn);
  }, []);
  return wide;
}

function toggle() {
  if (engine.playing || engine.loading) engine.pause();
  else engine.play().catch(() => toast("The audio didn't load. Check your connection and press play again.", { bad: true }));
}

function Transport() {
  const player = usePlayback();
  const time = useRef<HTMLOutputElement>(null);
  const p = useStudio((s) => s.project)!;
  useEffect(() => {
    let raf = 0;
    const tick = () => { if (time.current) time.current.textContent = clock(engine.position()); raf = requestAnimationFrame(tick); };
    tick();
    return () => cancelAnimationFrame(raf);
  }, []);
  return (
    <div className="transport">
      <button className="icon" onClick={() => engine.seek(0)} disabled={!p.lead} aria-label="Back to start"><Icon name="start" /></button>
      <button className="play" onClick={toggle} disabled={!p.lead} aria-label={player.playing || player.loading ? "Pause" : "Play"}><Icon name={player.playing || player.loading ? "pause" : "play"} size={26} /></button>
      <div className="time"><output ref={time} /><span>{clock(p.duration)}</span></div>
      <Fader name="Main" value={p.masterVolume} onChange={(masterVolume) => editProject({ masterVolume })} />
    </div>
  );
}

export function Studio() {
  const project = useStudio((s) => s.project)!;
  const tab = useStudio((s) => s.tab);
  const voiceFor = useStudio((s) => s.voiceFor);
  const [exporting, setExporting] = useState(false);
  const wide = useWide();

  useEffect(() => {
    if (!project.lead) return;
    const strips: Strip[] = [{ id: "lead", ...project.lead }];
    for (const t of project.tracks) {
      const take = (t.source === "ai" && t.ai) || t.guide;
      if (take) strips.push({ id: t.id, url: take.url, volume: t.volume, pan: t.pan, muted: t.muted, solo: t.solo });
    }
    engine.setMix(strips, project.presetId, project.reverb, project.masterVolume, project.duration);
  }, [project.lead, project.tracks, project.presetId, project.reverb, project.masterVolume, project.duration]);

  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      const el = e.target as HTMLElement;
      if (e.code !== "Space" || el.closest("input:not([type=range]),select,textarea,button,summary,dialog") || !useStudio.getState().project?.lead) return;
      e.preventDefault();
      toggle();
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, []);

  const first = !project.lead;
  const panel = { lead: <LeadPanel project={project} hero={first} />, song: <SongPanel project={project} />, harmony: <HarmonyPanel project={project} /> };
  const needLead = <div className="blank"><h2>Nothing to show yet</h2><p>Record or upload a lead vocal first.</p><button className="primary" onClick={() => useStudio.setState({ tab: "lead" })}>Go to lead</button></div>;
  return (
    <div className={`studio ${wide ? "wide" : "narrow"}`}>
      <header className="top">
        <a className="icon" href="#" aria-label="All songs"><Icon name="back" /></a>
        <input className="title" value={project.name} aria-label="Song name" maxLength={120} onChange={(e) => editProject({ name: e.target.value })}
          onFocus={(e) => project.name === "Untitled song" && e.target.select()} onKeyDown={(e) => e.key === "Enter" && (e.target as HTMLInputElement).blur()} />
        {wide && <Transport />}
        <button className="secondary export" onClick={() => setExporting(true)} disabled={first}><Icon name="download" size={18} />Export</button>
      </header>
      {wide ? (
        <div className="desk">
          <aside>
            {!first && <section><h2>Lead vocal</h2>{panel.lead}</section>}
            <section><h2>Song</h2>{panel.song}</section>
            <section><h2>Harmonies</h2>{panel.harmony}</section>
          </aside>
          <main>{first ? <div className="hero">{panel.lead}</div> : <><Arrangement project={project} /><PianoRoll project={project} /></>}</main>
        </div>
      ) : (
        <main className={`tab tab-${tab}`}>
          {tab === "mix" ? (first ? needLead : <Arrangement project={project} />)
            : tab === "edit" ? (first ? needLead : <PianoRoll project={project} />)
            : <><h2 className={tab === "lead" && first ? "sr" : ""}>{{ lead: "Lead vocal", song: "Song", harmony: "Harmonies" }[tab]}</h2>{panel[tab]}
              {tab === "song" && project.lead && <button className="primary wide" onClick={() => useStudio.setState({ tab: "harmony" })}>Choose harmonies</button>}</>}
        </main>
      )}
      {!wide && <footer className="bottom">{project.lead && <Transport />}
        <nav aria-label="Studio">{TABS.map((t) => <button key={t.id} aria-current={tab === t.id ? "page" : undefined} onClick={() => useStudio.setState({ tab: t.id })}><Icon name={t.icon} size={22} />{t.label}</button>)}</nav></footer>}
      {exporting && <ExportDialog project={project} onClose={() => setExporting(false)} />}
      {voiceFor && project.tracks.some((t) => t.id === voiceFor) && <VoiceDialog key={voiceFor} project={project} trackId={voiceFor} />}
    </div>
  );
}
