import type { Channel } from "../api";

export interface Strip extends Channel { id: string; url: string }
interface Node { gain: GainNode; pan: StereoPannerNode; url: string; source: AudioBufferSourceNode | null; fade: GainNode | null }

/** iOS mutes web audio when the ring switch is off unless the page says it is a media player. */
function audioSession(type: "playback" | "play-and-record") {
  const nav = navigator as Navigator & { audioSession?: { type: string } };
  if (nav.audioSession) nav.audioSession.type = type;
}

/**
 * Plays every stem from one clock. All sources are started at the same AudioContext time
 * with the same offset, so tracks stay locked to the sample.
 */
class Engine {
  private ctx: AudioContext | null = null;
  private bus!: GainNode;
  private wet!: GainNode;
  private master!: GainNode;
  private room!: ConvolverNode;
  private roomId = "";
  private nodes = new Map<string, Node>();
  private buffers = new Map<string, Promise<AudioBuffer>>();
  private peakCache = new Map<string, Float32Array>();
  private strips: Strip[] = [];
  private startedAt = 0;
  private from = 0;
  private generation = 0;
  private listeners = new Set<() => void>();
  duration = 0;
  playing = false;
  loading = false;

  subscribe = (fn: () => void) => { this.listeners.add(fn); return () => void this.listeners.delete(fn); };
  private emit() { this.listeners.forEach((fn) => fn()); }

  context(): AudioContext {
    if (!this.ctx) {
      const ctx = new AudioContext({ latencyHint: "interactive", sampleRate: 48000 });
      this.ctx = ctx;
      this.bus = ctx.createGain();
      this.bus.channelCount = 2;
      this.bus.channelCountMode = "explicit";
      this.wet = ctx.createGain();
      this.master = ctx.createGain();
      this.room = new ConvolverNode(ctx, { disableNormalization: true });
      this.bus.connect(this.master);
      this.bus.connect(this.room).connect(this.wet).connect(this.master);
      this.master.connect(ctx.destination);
    }
    return this.ctx;
  }

  buffer(url: string): Promise<AudioBuffer> {
    let p = this.buffers.get(url);
    if (!p) {
      p = fetch(url).then((r) => {
        if (!r.ok) throw new Error("audio missing");
        return r.arrayBuffer();
      }).then((b) => this.context().decodeAudioData(b));
      p.catch(() => this.buffers.delete(url));
      this.buffers.set(url, p);
    }
    return p;
  }

  /** Peak level per 10 ms. */
  async peaks(url: string): Promise<Float32Array> {
    const hit = this.peakCache.get(url);
    if (hit) return hit;
    const buf = await this.buffer(url);
    const x = buf.getChannelData(0);
    const hop = Math.round(buf.sampleRate / 100);
    const out = new Float32Array(Math.ceil(x.length / hop));
    for (let i = 0; i < out.length; i++) {
      let m = 0;
      for (let j = i * hop, e = Math.min(j + hop, x.length); j < e; j++) m = Math.max(m, Math.abs(x[j]));
      out[i] = m;
    }
    this.peakCache.set(url, out);
    return out;
  }

  /** Sync the mixer with the project. Safe to call on every change, including mid-playback. */
  setMix(strips: Strip[], roomId: string, reverb: number, master: number, duration: number) {
    this.duration = duration;
    const ctx = this.context();
    const now = ctx.currentTime;
    const soloing = strips.some((s) => s.solo);
    this.strips = strips;
    const live = new Set(strips.map((s) => s.id));
    for (const [id, n] of this.nodes) {
      if (live.has(id)) continue;
      n.source?.stop();
      n.gain.disconnect();
      this.nodes.delete(id);
    }
    for (const s of strips) {
      let n = this.nodes.get(s.id);
      if (!n) {
        n = { gain: ctx.createGain(), pan: ctx.createStereoPanner(), url: "", source: null, fade: null };
        n.gain.channelCount = 1;
        n.gain.channelCountMode = "explicit";
        n.gain.gain.value = 0;
        n.gain.connect(n.pan).connect(this.bus);
        this.nodes.set(s.id, n);
      }
      const on = !s.muted && (s.solo || !soloing);
      n.gain.gain.setTargetAtTime(on ? s.volume : 0, now, 0.012);
      n.pan.pan.setTargetAtTime(s.pan, now, 0.012);
      if (n.url !== s.url) {
        n.url = s.url;
        if (this.playing) void this.swap(s.id, s.url);
        else void this.buffer(s.url).catch(() => {});
      }
    }
    this.wet.gain.setTargetAtTime(reverb, now, 0.02);
    this.master.gain.setTargetAtTime(master, now, 0.02);
    if (roomId !== this.roomId) {
      this.roomId = roomId;
      void this.buffer(`/api/impulse/${roomId}.wav`).then((b) => {
        if (this.roomId === roomId) this.room.buffer = b;
      }).catch(() => { this.roomId = ""; });
    }
    const used = new Set([...strips.map((s) => s.url), `/api/impulse/${roomId}.wav`]);
    for (const url of this.buffers.keys()) if (!used.has(url)) this.buffers.delete(url);
  }

  private start(n: Node, buf: AudioBuffer, when: number, offset: number) {
    const ctx = this.context();
    const source = ctx.createBufferSource();
    source.buffer = buf;
    const fade = ctx.createGain();
    fade.gain.setValueAtTime(0, when);
    fade.gain.linearRampToValueAtTime(1, when + 0.008);
    source.connect(fade).connect(n.gain);
    if (offset < buf.duration) source.start(when, offset);
    n.source = source;
    n.fade = fade;
  }

  private halt(n: Node, at: number) {
    if (!n.source || !n.fade) return;
    n.fade.gain.cancelScheduledValues(at);
    n.fade.gain.setValueAtTime(1, at);
    n.fade.gain.linearRampToValueAtTime(0, at + 0.012);
    try { n.source.stop(at + 0.015); } catch { /* never started */ }
    n.source = n.fade = null;
  }

  /** Replace one stem while the rest keep playing. */
  private async swap(id: string, url: string) {
    const gen = this.generation;
    const buf = await this.buffer(url).catch(() => null);
    const n = this.nodes.get(id);
    if (!buf || !n || n.url !== url || !this.playing || gen !== this.generation) return;
    const when = this.context().currentTime + 0.05;
    this.halt(n, when);
    this.start(n, buf, when, this.from + when - this.startedAt);
  }

  async play(from = this.position()) {
    const ctx = this.context();
    audioSession("playback");
    void ctx.resume(); // must happen inside the tap, before any await
    const gen = ++this.generation;
    this.stopSources();
    if (from >= this.duration - 0.05) from = 0;
    this.from = from;
    this.loading = true;
    this.emit();
    try {
      const strips = this.strips;
      const buffers = await Promise.all(strips.map((s) => this.buffer(s.url)));
      if (gen !== this.generation) return;
      const when = ctx.currentTime + 0.06;
      strips.forEach((s, i) => {
        const n = this.nodes.get(s.id);
        if (n) this.start(n, buffers[i], when, from);
      });
      this.startedAt = when;
      this.playing = true;
      this.watchEnd(gen);
    } finally {
      if (gen === this.generation) { this.loading = false; this.emit(); }
    }
  }

  private watchEnd(gen: number) {
    const tick = () => {
      if (gen !== this.generation || !this.playing) return;
      if (this.position() >= this.duration) { this.pause(); this.from = 0; this.emit(); return; }
      setTimeout(tick, 50);
    };
    tick();
  }

  private stopSources() {
    const now = this.ctx?.currentTime ?? 0;
    for (const n of this.nodes.values()) this.halt(n, now);
    this.playing = false;
  }

  pause() {
    this.from = this.position();
    this.generation++;
    this.stopSources();
    this.loading = false;
    this.emit();
  }

  seek(t: number) {
    const to = Math.min(Math.max(0, t), this.duration);
    if (this.playing || this.loading) void this.play(to);
    else { this.from = to; this.emit(); }
  }

  /** What the listener is hearing right now, in song time. */
  position(): number {
    if (!this.playing || !this.ctx) return this.from;
    const heard = this.ctx.currentTime - (this.ctx.outputLatency || 0) - this.startedAt;
    return Math.min(this.from + Math.max(0, heard), this.duration);
  }

  /** Short tone so an edited note can be heard as it moves. */
  audition(midi: number) {
    const ctx = this.context();
    audioSession("playback");
    void ctx.resume();
    const t = ctx.currentTime;
    const osc = new OscillatorNode(ctx, { type: "triangle", frequency: 440 * 2 ** ((midi - 69) / 12) });
    const g = new GainNode(ctx, { gain: 0 });
    g.gain.linearRampToValueAtTime(0.16, t + 0.01);
    g.gain.setTargetAtTime(0, t + 0.12, 0.08);
    osc.connect(g).connect(ctx.destination);
    osc.start(t);
    osc.stop(t + 0.6);
  }

  reset() {
    this.pause();
    this.from = 0;
    this.strips = [];
    for (const n of this.nodes.values()) n.gain.disconnect();
    this.nodes.clear();
    this.buffers.clear();
    this.peakCache.clear();
    this.roomId = "";
  }
}

export const engine = new Engine();
export { audioSession };
