import { useEffect, useMemo, useRef, useState } from "react";
import { call, type Project, type Voice } from "../api";
import { engine } from "../audio/engine";
import { PART_COLOR } from "../music";
import { editChannel, renderVoice, useStudio } from "../store";
import { Icon } from "./icons";

export function useDialog(onClose: () => void) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => { ref.current?.showModal(); }, []);
  return { ref, onClose, onClick: (e: React.MouseEvent) => { if (e.target === ref.current) ref.current?.close(); } };
}

export function VoiceDialog({ project, trackId }: { project: Project; trackId: string }) {
  const track = project.tracks.find((t) => t.id === trackId);
  const config = useStudio((s) => s.config)!;
  const natural = config.parts.find((p) => p.id === track?.part)?.voice ?? "female";
  const [voices, setVoices] = useState<Voice[] | null>(null);
  const [error, setError] = useState("");
  const [gender, setGender] = useState<"female" | "male" | "all">(natural);
  const [query, setQuery] = useState("");
  const [chosen, setChosen] = useState(track?.voice?.id ?? "");
  const [strength, setStrength] = useState(0.5);
  const dialog = useDialog(() => useStudio.setState({ voiceFor: null }));
  const player = useRef<HTMLAudioElement>(null);
  const [demo, setDemo] = useState("");

  const load = () => {
    setError("");
    call<{ voices: Voice[] }>("GET", "/voices").then((r) => setVoices(r.voices)).catch((e: Error) => setError(e.message));
  };
  useEffect(() => { if (config.voicesConfigured) load(); }, [config.voicesConfigured]);
  const labelled = voices?.some((v) => v.gender) ?? false;
  const shown = useMemo(() => (voices ?? []).filter((v) =>
    (gender === "all" || !labelled || v.gender === gender) && (!query || `${v.name} ${v.tags.join(" ")}`.toLowerCase().includes(query.toLowerCase()))), [voices, gender, query, labelled]);
  if (!track) return null;
  const voice = voices?.find((v) => v.id === chosen);

  const listen = (v: Voice) => {
    const el = player.current!;
    if (demo === v.id) { el.pause(); setDemo(""); return; }
    engine.pause();
    el.src = v.demo!;
    void el.play().then(() => setDemo(v.id)).catch(() => setDemo(""));
  };
  return (
    <dialog {...dialog} className="sheet" aria-label={`Voice for ${track.name}`} style={{ "--part": PART_COLOR[track.part] } as React.CSSProperties}>
      <header><h2><span className="pane" />{track.name} voice</h2><button className="icon" onClick={() => dialog.ref.current?.close()} aria-label="Close"><Icon name="close" /></button></header>
      {track.ai && (
        <fieldset className="segmented"><legend>Playing now</legend>
          <label><input type="radio" checked={track.source === "guide"} onChange={() => editChannel(track.id, { source: "guide" })} />Your voice, shifted</label>
          <label><input type="radio" checked={track.source === "ai"} disabled={!track.ai.current} onChange={() => editChannel(track.id, { source: "ai" })} />{track.ai.voiceName ?? "AI voice"}</label>
        </fieldset>
      )}
      {!config.voicesConfigured ? (
        <div className="setup"><h3>AI voices aren't connected</h3>
          <p>Everything else works without them: this part is already sung with your own voice. To re-sing it with a licensed AI singer, add a Kits AI key to <code>backend/.env</code> as <code>KITS_API_KEY</code> and restart the server. The key stays on the server.</p></div>
      ) : error ? (
        <div className="setup"><h3>The voice list didn't load</h3><p>{error}</p><button className="secondary" onClick={load}>Try again</button></div>
      ) : !voices ? <p className="setup" role="status">Loading voices…</p> : (
        <>
          <div className="voice-filter">
            {labelled && (["female", "male", "all"] as const).map((g) => <button key={g} className="chip" aria-pressed={gender === g} onClick={() => setGender(g)}>{g === "all" ? "All" : g === "female" ? "Female" : "Male"}</button>)}
            <input type="search" placeholder="Search voices" value={query} onChange={(e) => setQuery(e.target.value)} aria-label="Search voices" />
          </div>
          <ul className="voices">
            {shown.map((v) => (
              <li key={v.id}><label><input type="radio" name="voice" checked={chosen === v.id} onChange={() => setChosen(v.id)} />
                {v.image ? <img src={v.image} alt="" loading="lazy" /> : <span className="no-image" />}
                <span><b>{v.name}</b><small>{v.tags.slice(0, 4).join(", ")}</small></span></label>
                {v.demo && <button className="icon" onClick={() => listen(v)} aria-label={demo === v.id ? "Stop sample" : `Hear ${v.name}`}><Icon name={demo === v.id ? "pause" : "play"} /></button>}
              </li>
            ))}
            {!shown.length && <li className="empty">No voices match.{gender !== "all" && " Voices that Kits doesn't label male or female are under All."}</li>}
          </ul>
          <audio ref={player} onEnded={() => setDemo("")} />
          <label className="field slider"><span>Accent and tone of the AI singer</span>
            <input type="range" min={0} max={1} step={0.05} value={strength} style={{ "--fill": `${strength * 100}%` } as React.CSSProperties} onChange={(e) => setStrength(+e.target.value)} /></label>
          <footer>
            <small>Sends this part ({Math.ceil(project.duration)} seconds) to Kits AI and uses your Kits credits. Kits accepts one part a minute, so several parts queue up.</small>
            <button className="primary" disabled={!voice || !track.guide?.current} onClick={() => {
              void renderVoice(track.id, { voiceId: voice!.id, voiceName: voice!.name, strength });
              dialog.ref.current?.close();
            }}>Sing with {voice?.name ?? "this voice"}</button>
          </footer>
        </>
      )}
    </dialog>
  );
}
