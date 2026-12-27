import type { Project } from "../api";
import { PART_COLOR } from "../music";
import { flush } from "../store";
import { Icon } from "./icons";
import { useDialog } from "./VoiceDialog";
import { call } from "../api";
import { useState } from "react";

export function ExportDialog({ project, onClose }: { project: Project; onClose: () => void }) {
  const dialog = useDialog(onClose);
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const base = `/api/projects/${project.id}/export`;

  /** Fetched rather than linked, so a refusal ("render it again first") is shown instead of downloaded. */
  const download = async (path: string) => {
    setBusy(path);
    setError("");
    try {
      await flush();
      await call("GET", `/projects/${project.id}`);
      const res = await fetch(`${base}/${path}`);
      if (!res.ok) throw new Error((await res.json().catch(() => null))?.detail ?? "The export didn't finish. Try again.");
      const named = /filename\*=UTF-8''([^;]+)/.exec(res.headers.get("Content-Disposition") ?? "");
      const a = document.createElement("a");
      a.href = URL.createObjectURL(await res.blob());
      a.download = named ? decodeURIComponent(named[1]) : path;
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 60000);
    } catch (e) { setError((e as Error).message); } finally { setBusy(""); }
  };
  const Get = ({ path, label, name }: { path: string; label: string; name: string }) => (
    <button className="secondary small" disabled={!!busy} onClick={() => void download(path)} aria-label={`${name} ${label}`}>{busy === path ? "Preparing" : label}</button>
  );
  const rows = [{ id: "lead", part: "lead", name: "Lead", detail: "As recorded" },
    ...project.tracks.map((t) => ({ id: t.id, part: t.part, name: t.name, detail: t.source === "ai" ? t.ai?.voiceName ?? "AI voice" : "Your voice, shifted" }))];
  return (
    <dialog {...dialog} className="sheet" aria-label="Export">
      <header><h2>Export</h2><button className="icon" onClick={() => dialog.ref.current?.close()} aria-label="Close"><Icon name="close" /></button></header>
      <div className="export-main">
        <button className="primary" disabled={!!busy} onClick={() => void download("mix.wav")}><Icon name="download" />{busy === "mix.wav" ? "Mixing" : "Full vocal mix"}</button>
        <button className="secondary" disabled={!!busy || !project.tracks.length} onClick={() => void download("mix.wav?lead=false")}>Harmonies only</button>
        <button className="secondary" disabled={!!busy} onClick={() => void download("stems.zip")}>All stems and MIDI</button>
      </div>
      <small>The mix uses your levels, pans, mutes, solos and room. Tracks export dry at full level, all starting at zero so they line up in any DAW.</small>
      {error && <p className="notice bad" role="alert">{error}</p>}
      <ul className="export-rows">
        {rows.map((r) => (
          <li key={r.id} style={{ "--part": PART_COLOR[r.part] } as React.CSSProperties}><span className="pane" /><span><b>{r.name}</b><small>{r.detail}</small></span>
            <Get path={`${r.id}.wav`} label="WAV" name={r.name} /><Get path={`${r.id}.mid`} label="MIDI" name={r.name} /></li>
        ))}
      </ul>
      <Get path="parts.mid" label="All parts as one MIDI file" name="" />
    </dialog>
  );
}
