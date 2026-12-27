import type { ChordCell, SongKey } from "./api";

export const PART_COLOR: Record<string, string> = {
  lead: "#f6ead0", octave_up: "#c39bff", soprano: "#ff7a93", alto: "#ffb03b",
  tenor: "#4fd08f", bass: "#5b9bff", octave_down: "#38c6d9",
};

const SHARP = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"];
const FLAT = ["C", "Db", "D", "Eb", "E", "F", "Gb", "G", "Ab", "A", "Bb", "B"];
export const TONICS = {
  major: ["C", "Db", "D", "Eb", "E", "F", "F#", "G", "Ab", "A", "Bb", "B"],
  minor: ["C", "C#", "D", "Eb", "E", "F", "F#", "G", "G#", "A", "Bb", "B"],
};
const LETTER: Record<string, number> = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 };

export function pc(name: string): number {
  return (LETTER[name[0]] + (name[1] === "#" ? 1 : name[1] === "b" ? -1 : 0) + 12) % 12;
}

function useFlats(key: SongKey): boolean {
  const relativeMajor = (pc(key.tonic) + (key.mode === "minor" ? 3 : 0)) % 12;
  return key.tonic.includes("b") || (!key.tonic.includes("#") && [5, 10, 3, 8, 1].includes(relativeMajor));
}

export function spell(pitchClass: number, key: SongKey): string {
  return (useFlats(key) ? FLAT : SHARP)[((pitchClass % 12) + 12) % 12];
}

export function noteName(midi: number, key: SongKey): string {
  return `${spell(midi, key)}${Math.floor(midi / 12) - 1}`;
}

export function scale(key: SongKey): Set<number> {
  const steps = key.mode === "major" ? [0, 2, 4, 5, 7, 9, 11] : [0, 2, 3, 5, 7, 8, 10];
  return new Set(steps.map((s) => (pc(key.tonic) + s) % 12));
}

/** The seven chords of the key, in order. */
export function diatonic(key: SongKey): string[] {
  const [steps, quality] = key.mode === "major"
    ? [[0, 2, 4, 5, 7, 9, 11], ["", "m", "m", "", "", "m", "dim"]]
    : [[0, 2, 3, 5, 7, 8, 10], ["m", "dim", "", "m", "m", "", ""]];
  return steps.map((s, i) => spell(pc(key.tonic) + s, key) + quality[i]);
}

/** Scale degrees, 1-based, one bar each. */
export const PROGRESSIONS: Record<SongKey["mode"], number[][]> = {
  major: [[1, 5, 6, 4], [1, 4, 6, 5], [6, 4, 1, 5], [4, 1, 5, 6], [1, 1, 4, 5]],
  minor: [[1, 6, 3, 7], [1, 7, 6, 7], [1, 4, 6, 5], [6, 7, 1, 1]],
};

export function transposeChord(symbol: string, by: number, key: SongKey): string {
  return symbol.replace(/(^|\/)([A-G][#b]?)/g, (_, lead: string, root: string) => lead + spell(pc(root) + by, key));
}

export interface ChordSpan { start: number; end: number; symbol: string }

/** Mirrors chord_timeline() on the server. */
export function chordSpans(chords: ChordCell[], bpm: number, offset: number, duration: number, loop: boolean): ChordSpan[] {
  const spb = 60 / bpm;
  const out: ChordSpan[] = [];
  if (!chords.length) return out;
  let t = offset;
  while (t < duration) {
    for (const c of chords) {
      if (t >= duration) break;
      out.push({ start: t, end: t + c.beats * spb, symbol: c.symbol });
      t += c.beats * spb;
    }
    if (!loop) break;
  }
  return out;
}

export function clock(seconds: number): string {
  const s = Math.max(0, seconds);
  return `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, "0")}.${Math.floor((s * 10) % 10)}`;
}
