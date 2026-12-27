export interface Note { id: string; start: number; end: number; pitch: number; velocity: number }
export interface ChordCell { symbol: string; beats: number }
export interface SongKey { tonic: string; mode: "major" | "minor" }
export interface Channel { volume: number; pan: number; muted: boolean; solo: boolean }
export interface Take { url: string; current: boolean; voiceName: string | null }
export interface VoiceChoice { id: string; name: string }
export interface Track extends Channel {
  id: string; part: string; name: string; notes: Note[]; rev: string; edited: boolean;
  source: "guide" | "ai"; voice: VoiceChoice | null; guide: Take | null; ai: Take | null;
}
export interface Job {
  id: string; kind: string; projectId: string; trackId: string | null;
  status: "running" | "done" | "failed"; message: string; progress: number; error: string | null;
}
export interface Project {
  id: string; name: string; key: SongKey; keyEstimate: (SongKey & { confidence: number; margin: number }) | null;
  bpm: number; beatsPerBar: number; offset: number; loopChords: boolean; chords: ChordCell[]; presetId: string;
  duration: number; melody: Note[]; lead: (Channel & { url: string }) | null; tracks: Track[]; warnings: string[];
  reverb: number; masterVolume: number; outdated: boolean; jobs: Job[];
}
export interface ProjectSummary { id: string; name: string; updatedAt: number; duration: number; key: SongKey; parts: string[] }
export interface PartInfo { id: string; name: string; low: number; high: number; voice: "male" | "female" }
export interface PresetInfo { id: string; name: string; blurb: string; parts: string[] }
export interface Config { parts: PartInfo[]; presets: PresetInfo[]; voicesConfigured: boolean; maxMinutes: number }
export interface Voice { id: string; name: string; gender: "male" | "female" | null; tags: string[]; image: string | null; demo: string | null }

export class ApiError extends Error {
  constructor(message: string, public status: number) { super(message); }
}

export async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`/api${path}`, {
      method,
      body: body instanceof FormData ? body : body === undefined ? undefined : JSON.stringify(body),
      headers: body === undefined || body instanceof FormData ? undefined : { "Content-Type": "application/json" },
    });
  } catch {
    throw new ApiError("Can't reach the studio server. Check your connection and try again.", 0);
  }
  if (!res.ok) {
    const data = await res.json().catch(() => null);
    const detail = data?.detail;
    const message = typeof detail === "string" ? detail
      : Array.isArray(detail) ? String(detail[0]?.msg ?? "").replace(/^Value error, /, "")
      : `The studio server returned an error (${res.status})`;
    throw new ApiError(message, res.status);
  }
  return res.status === 204 ? (undefined as T) : res.json();
}
