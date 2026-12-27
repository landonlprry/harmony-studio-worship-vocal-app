import "@fontsource-variable/schibsted-grotesk";
import "./styles.css";
import { StrictMode, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { call } from "./api";
import { closeProject, dismiss, loadConfig, openProject, useStudio } from "./store";
import { Home } from "./ui/Home";
import { Icon } from "./ui/icons";
import { Studio } from "./ui/Studio";

function Gate() {
  const [code, setCode] = useState("");
  const [error, setError] = useState("");
  return (
    <main className="home gate"><h1>Harmony Studio</h1>
      <form onSubmit={async (e) => {
        e.preventDefault();
        try { await call("POST", "/login", { code }); await loadConfig(); } catch (x) { setError((x as Error).message); }
      }}>
        <label className="field"><span>Studio access code</span><input type="password" autoComplete="current-password" autoFocus value={code} onChange={(e) => setCode(e.target.value)} /></label>
        {error && <p className="notice bad" role="alert">{error}</p>}
        <button className="primary">Open the studio</button>
      </form></main>
  );
}

function App() {
  const { config, needCode, project, toasts } = useStudio();
  const [route, setRoute] = useState(location.hash.slice(2));
  useEffect(() => {
    const fn = () => setRoute(location.hash.slice(2));
    window.addEventListener("hashchange", fn);
    void loadConfig();
    return () => window.removeEventListener("hashchange", fn);
  }, []);
  useEffect(() => { document.title = project ? `${project.name} · Harmony Studio` : "Harmony Studio"; }, [project?.name]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (!config) return;
    if (route) void openProject(route); else closeProject();
  }, [route, !!config]); // eslint-disable-line react-hooks/exhaustive-deps
  return (
    <>
      {needCode ? <Gate /> : !config ? <main className="home" /> : !route ? <Home /> : project?.id === route ? <Studio /> : <main className="home" />}
      <div className="toasts" role="status">{toasts.map((t) => (
        <div key={t.id} className={`toast ${t.bad ? "bad" : ""}`}><span>{t.text}</span>
          {t.action && <button className="link" onClick={() => { t.action!.run(); dismiss(t.id); }}>{t.action.label}</button>}
          <button className="icon" onClick={() => dismiss(t.id)} aria-label="Dismiss"><Icon name="close" size={16} /></button></div>
      ))}</div>
    </>
  );
}

createRoot(document.getElementById("root")!).render(<StrictMode><App /></StrictMode>);
