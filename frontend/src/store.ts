import { create } from "zustand";
import { ApiError, call, type Channel, type ChordCell, type Config, type Job, type Note, type Project, type SongKey, type Track } from "./api";
import { engine } from "./audio/engine";
import type { Recording } from "./audio/recorder";
import { diatonic, pc, spell, transposeChord } from "./music";

export type Tab = "lead" | "song" | "harmony" | "mix" | "edit";
export interface Toast { id: number; text: string; bad?: boolean; action?: { label: string; run: () => void } }
interface History { undo: Note[][]; redo: Note[][] }

interface State {
  config: Config | null;
  needCode: boolean;
  project: Project | null;
  jobs: Record<string, Job>;
  selected: string; // "lead" or a track id
  tab: Tab;
  view: { pps: number; scroll: number; width: number };
  toasts: Toast[];
  /** A take that hasn't safely reached the server yet. */
  unsent: { blob: Blob; name: string; offset: number | null } | null;
  history: Record<string, History>;
  voiceFor: string | null;
}

export const useStudio = create<State>(() => ({
  config: null, needCode: false, project: null, jobs: {}, selected: "lead", tab: "lead",
  view: { pps: 60, scroll: 0, width: 800 }, toasts: [], unsent: null, history: {}, voiceFor: null,
}));
const { getState: get, setState: set } = useStudio;

let toastId = 0;
export function toast(text: string, opts: Omit<Toast, "id" | "text"> = {}) {
  const id = ++toastId;
  set((s) => ({ toasts: [...s.toasts.filter((t) => t.text !== text).slice(-2), { id, text, ...opts }] }));
  setTimeout(() => dismiss(id), opts.action || opts.bad ? 9000 : 4500);
}
export const dismiss = (id: number) => set((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) }));

export function fail(e: unknown) {
  if (e instanceof ApiError && e.status === 401) set({ needCode: true });
  else toast(e instanceof Error ? e.message : "Something went wrong", { bad: true });
}

export async function loadConfig() {
  try { set({ config: await call<Config>("GET", "/config"), needCode: false }); } catch (e) { fail(e); }
}

// ------------------------------------------------------------ project sync

/** Apply locally at once; send after a pause, merging repeated changes to the same path. */
const pending = new Map<string, { body: object; timer: number }>();
const inflight = new Set<Promise<unknown>>();

function patch(path: string, body: object, wait = 250) {
  const old = pending.get(path);
  if (old) clearTimeout(old.timer);
  const timer = window.setTimeout(() => send(path), wait);
  pending.set(path, { body: { ...old?.body, ...body }, timer });
}

function send(path: string) {
  const p = pending.get(path);
  if (!p) return;
  clearTimeout(p.timer);
  pending.delete(path);
  const req = call<Project>("PATCH", path, p.body).then((server) => {
    const cur = get().project;
    if (cur?.id === server.id) set({ project: { ...cur, outdated: server.outdated } });
  }).catch(fail).finally(() => inflight.delete(req));
  inflight.add(req);
}

export async function flush() {
  for (const path of [...pending.keys()]) send(path);
  for (const id of [...noteTimers.keys()]) pushNotes(id);
  while (inflight.size) await Promise.all(inflight);
}

/** Mixer and song changes that haven't been saved must survive a refetch. */
async function refresh() {
  const id = get().project?.id;
  if (!id) return;
  await flush();
  const p = await call<Project>("GET", `/projects/${id}`);
  if (get().project?.id !== id || pending.size || noteTimers.size) return;
  adopt(p);
}

function adopt(p: Project) {
  set((s) => ({
    project: p,
    selected: s.selected === "lead" || p.tracks.some((t) => t.id === s.selected) ? s.selected : p.tracks[0]?.id ?? "lead",
  }));
  for (const j of p.jobs) follow(j);
}

export async function openProject(id: string) {
  closeProject();
  try {
    const p = await call<Project>("GET", `/projects/${id}`);
    set({ selected: p.tracks[0]?.id ?? "lead", tab: p.tracks.length ? "mix" : p.lead ? "song" : "lead", history: {} });
    adopt(p);
    fit();
  } catch (e) {
    fail(e);
    if (e instanceof ApiError && e.status === 404) location.hash = "";
  }
}

export function closeProject() {
  void flush();
  engine.reset();
  set({ project: null, jobs: {}, unsent: null, voiceFor: null, view: { ...get().view, scroll: 0 } });
}

export function editProject(change: Partial<Pick<Project, "name" | "key" | "bpm" | "beatsPerBar" | "offset" | "loopChords" | "chords" | "reverb" | "masterVolume">>) {
  const p = get().project;
  if (!p) return;
  set({ project: { ...p, ...change } });
  if (change.name !== undefined && !change.name.trim()) return;
  patch(`/projects/${p.id}`, change);
}

export function setKey(key: SongKey) {
  const p = get().project;
  if (!p) return;
  const before = { key: p.key, chords: p.chords };
  const by = (pc(key.tonic) - pc(p.key.tonic) + 12) % 12;
  // Default I-V-vi-IV style chords follow the key; changing only major/minor leaves chords alone.
  const chords = by ? p.chords.map((c) => ({ ...c, symbol: transposeChord(c.symbol, by, key) })) : p.chords;
  editProject({ key, chords });
  if (by && chords.length)
    toast(`Chords moved to ${key.tonic} ${key.mode}`, { action: { label: "Keep the old chords", run: () => editProject({ chords: before.chords }) } });
}

export function setProgression(degrees: number[]) {
  const p = get().project;
  if (!p) return;
  const names = diatonic(p.key);
  // In minor worship writing the dominant is usually major.
  const symbol = (d: number) => p.key.mode === "minor" && d === 5 ? spell(pc(p.key.tonic) + 7, p.key) : names[d - 1];
  editProject({ chords: degrees.map((d): ChordCell => ({ symbol: symbol(d), beats: p.beatsPerBar })) });
}

export function editChannel(id: string, change: Partial<Channel> & { source?: Track["source"] }) {
  const p = get().project;
  if (!p?.lead) return;
  if (id === "lead") set({ project: { ...p, lead: { ...p.lead, ...change } } });
  else set({ project: { ...p, tracks: p.tracks.map((t) => (t.id === id ? { ...t, ...change } : t)) } });
  patch(id === "lead" ? `/projects/${p.id}/lead` : `/projects/${p.id}/tracks/${id}`, change);
}

export async function removeTrack(id: string) {
  const p = get().project;
  if (!p) return;
  await flush();
  try { adopt(await call<Project>("DELETE", `/projects/${p.id}/tracks/${id}`)); } catch (e) { fail(e); }
}

// ------------------------------------------------------------ jobs

const following = new Set<string>();

export function follow(job: Job) {
  set((s) => ({ jobs: { ...s.jobs, [job.id]: job } }));
  if (following.has(job.id)) return;
  following.add(job.id);
  let misses = 0;
  const poll = async () => {
    if (get().project?.id !== job.projectId) return void following.delete(job.id);
    try {
      const j = await call<Job>("GET", `/jobs/${job.id}`);
      misses = 0;
      if (j.status === "running") {
        set((s) => ({ jobs: { ...s.jobs, [j.id]: j } }));
        setTimeout(poll, 500);
        return;
      }
      finish(j);
      if (j.status === "failed") toast(j.error ?? "That didn't finish", { bad: true });
      await refresh();
      if (j.status === "done" && j.kind === "analyse") { set({ unsent: null, selected: "lead", tab: "song", history: {} }); fit(); }
      if (j.status === "done" && j.kind === "generate") {
        set({ tab: "mix", history: {}, selected: get().project?.tracks[0]?.id ?? "lead" });
        get().project?.warnings.forEach((w) => toast(w));
      }
    } catch (e) {
      if (e instanceof ApiError && e.status === 0 && ++misses < 40) return void setTimeout(poll, 1500);
      finish(job);
      fail(e);
    }
  };
  setTimeout(poll, 350);
}

function finish(job: Job) {
  following.delete(job.id);
  set((s) => { const jobs = { ...s.jobs }; delete jobs[job.id]; return { jobs }; });
}

async function startJob(path: string, body?: object) {
  await flush();
  const job = await call<Job>("POST", path, body);
  follow(job);
}

export async function sendLead(blob: Blob, name: string, offset: number | null) {
  const p = get().project;
  if (!p) return;
  engine.pause();
  set({ unsent: { blob, name, offset } });
  const form = new FormData();
  form.append("file", blob, name);
  if (offset !== null) form.append("offset", offset.toFixed(4));
  const placeholder: Job = { id: "upload", kind: "analyse", projectId: p.id, trackId: null, status: "running", message: "Uploading", progress: 0.02, error: null };
  set((s) => ({ jobs: { ...s.jobs, upload: placeholder } }));
  try {
    await flush();
    follow(await call<Job>("POST", `/projects/${p.id}/lead`, form));
  } catch (e) { fail(e); } finally { finish(placeholder); }
}

export const sendRecording = (r: Recording) => sendLead(r.blob, "Recording.wav", r.offset);

export async function generate(presetId: string, parts: string[]) {
  const p = get().project;
  if (!p) return;
  engine.pause();
  try { await startJob(`/projects/${p.id}/harmonies`, { presetId, parts }); } catch (e) { fail(e); }
}

export async function renderVoice(trackId: string, body: object) {
  const p = get().project;
  if (!p) return;
  try { await startJob(`/projects/${p.id}/tracks/${trackId}/voice`, body); } catch (e) { fail(e); }
}

// ------------------------------------------------------------ note editing

const noteTimers = new Map<string, number>();

export const notesOf = (p: Project, id: string): Note[] => id === "lead" ? p.melody : p.tracks.find((t) => t.id === id)?.notes ?? [];

function place(id: string, notes: Note[]) {
  const p = get().project;
  if (!p) return;
  const dim = (t: Track): Track => ({ ...t, guide: t.guide && { ...t.guide, current: false }, ai: t.ai && { ...t.ai, current: false }, source: "guide" });
  set({ project: id === "lead" ? { ...p, melody: notes, tracks: p.tracks.map(dim) }
    : { ...p, tracks: p.tracks.map((t) => (t.id === id ? { ...dim(t), notes, edited: true } : t)) } });
  clearTimeout(noteTimers.get(id));
  noteTimers.set(id, window.setTimeout(() => pushNotes(id), 900));
}

/** One singer, one note: an edited note trims whatever it lands on. */
export function resolveOverlaps(notes: Note[], priority: Set<string>): Note[] {
  const kept = notes.filter((n) => priority.has(n.id));
  const out = [...kept];
  for (const n of notes) {
    if (priority.has(n.id)) continue;
    let pieces = [n];
    for (const k of kept) {
      pieces = pieces.flatMap((q) => {
        if (k.end <= q.start || k.start >= q.end) return [q];
        const left = { ...q, end: k.start };
        const right = { ...q, id: left.end - left.start >= 0.05 ? newId() : q.id, start: k.end };
        return [left, right].filter((r) => r.end - r.start >= 0.05);
      });
    }
    out.push(...pieces);
  }
  return out.sort((a, b) => a.start - b.start);
}

export const newId = () => Math.random().toString(16).slice(2, 12);

export function editNotes(id: string, notes: Note[]) {
  const p = get().project;
  if (!p) return;
  const h = get().history[id] ?? { undo: [], redo: [] };
  set((s) => ({ history: { ...s.history, [id]: { undo: [...h.undo.slice(-80), notesOf(p, id)], redo: [] } } }));
  place(id, notes);
}

export function timeTravel(id: string, dir: "undo" | "redo") {
  const p = get().project;
  const h = get().history[id];
  if (!p || !h?.[dir].length) return;
  const back = dir === "undo" ? "redo" : "undo";
  const notes = h[dir][h[dir].length - 1];
  set((s) => ({ history: { ...s.history, [id]: { ...h, [dir]: h[dir].slice(0, -1), [back]: [...h[back], notesOf(p, id)] } as History } }));
  place(id, notes);
}

function pushNotes(id: string) {
  clearTimeout(noteTimers.get(id));
  noteTimers.delete(id);
  const p = get().project;
  if (!p) return;
  const path = id === "lead" ? `/projects/${p.id}/melody` : `/projects/${p.id}/tracks/${id}/notes`;
  const req = (async () => {
    const server = await call<Project>("PUT", path, { notes: notesOf(p, id) });
    const cur = get().project;
    if (cur?.id === p.id) set({ project: { ...cur, outdated: server.outdated } });
    // The lead feeds every part; an edited part only needs itself sung again.
    const stale = id === "lead" ? server.tracks.map((t) => t.id) : [id];
    for (const t of stale) follow(await call<Job>("POST", `/projects/${p.id}/tracks/${t}/render`));
  })().catch(fail).finally(() => inflight.delete(req));
  inflight.add(req);
}

// ------------------------------------------------------------ timeline view

export function setView(change: Partial<State["view"]>) {
  const { view, project } = get();
  const v = { ...view, ...change };
  const dur = (project?.duration || 10) + 1;
  v.pps = Math.min(400, Math.max(Math.min(v.width / dur, 60), v.pps));
  v.scroll = Math.max(0, Math.min(v.scroll, dur - v.width / v.pps));
  set({ view: v });
}

export function zoom(factor: number, at?: number) {
  const { view } = get();
  const anchor = at ?? view.scroll + view.width / view.pps / 2;
  const pps = Math.min(400, Math.max(1, view.pps * factor));
  setView({ pps, scroll: anchor - ((anchor - view.scroll) * view.pps) / pps });
}

export function fit() {
  const { view, project } = get();
  setView({ pps: Math.max(12, view.width / ((project?.duration || 10) + 0.5)), scroll: 0 });
}
