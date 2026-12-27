import { audioSession } from "./engine";

export interface RecorderOptions { click: "off" | "count" | "always"; bpm: number; beatsPerBar: number }
export interface Recording { blob: Blob; seconds: number; offset: number | null }

export function micProblem(e: unknown): string {
  if (!window.isSecureContext || !navigator.mediaDevices)
    return "Browsers only allow the microphone on a secure (https) address. Open the studio over https, or upload a file instead.";
  const name = (e as DOMException)?.name;
  if (name === "NotAllowedError") return "Microphone access is blocked. Allow it for this site in your browser settings, then record again.";
  if (name === "NotFoundError") return "No microphone was found. Plug one in, or upload a file instead.";
  if (name === "NotReadableError") return "Another app is using the microphone. Close it and record again.";
  return "The microphone couldn't start. Reload the page and try again.";
}

/** Uncompressed microphone capture. Browser voice processing is off: it smears pitch and gates soft phrases. */
export class Recorder {
  private chunks: { samples: Float32Array; frame: number }[] = [];
  private timer = 0;
  private lock: { release(): Promise<void> } | null = null;
  level = 0;
  clipped = false;
  history: number[] = [];

  private constructor(private ctx: AudioContext, private stream: MediaStream, private node: AudioWorkletNode,
    private downbeat: number | null, private latency: number) {}

  static async start(opts: RecorderOptions): Promise<Recorder> {
    audioSession("play-and-record");
    if (!navigator.mediaDevices) throw new DOMException("", "SecurityError");
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: 1 },
    });
    const ctx = new AudioContext({ latencyHint: "interactive" });
    try {
      await ctx.resume();
      await ctx.audioWorklet.addModule("/recorder-worklet.js");
      const node = new AudioWorkletNode(ctx, "recorder", { numberOfOutputs: 1, channelCount: 1, channelCountMode: "explicit" });
      ctx.createMediaStreamSource(stream).connect(node);
      node.connect(ctx.destination); // silent, but keeps the graph pulling on Safari

      const spb = 60 / opts.bpm;
      const input = stream.getAudioTracks()[0].getSettings() as MediaTrackSettings & { latency?: number };
      const latency = (ctx.outputLatency || ctx.baseLatency || 0) + (input.latency ?? 0);
      const first = ctx.currentTime + 0.25;
      const downbeat = opts.click === "off" ? null : first + spb * opts.beatsPerBar;
      const rec = new Recorder(ctx, stream, node, downbeat, latency);
      node.port.onmessage = (e) => rec.take(e.data);

      if (downbeat !== null) {
        let beat = 0;
        const total = opts.click === "count" ? opts.beatsPerBar : Infinity;
        const schedule = () => {
          while (beat < total && first + beat * spb < ctx.currentTime + 0.4) {
            rec.tick(first + beat * spb, beat % opts.beatsPerBar === 0);
            beat++;
          }
        };
        schedule();
        rec.timer = window.setInterval(schedule, 100);
      }
      const wl = (navigator as Navigator & { wakeLock?: { request(t: "screen"): Promise<{ release(): Promise<void> }> } }).wakeLock;
      rec.lock = (await wl?.request("screen").catch(() => null)) ?? null;
      return rec;
    } catch (e) {
      stream.getTracks().forEach((t) => t.stop());
      void ctx.close();
      throw e;
    }
  }

  private tick(at: number, accent: boolean) {
    const osc = new OscillatorNode(this.ctx, { frequency: accent ? 1600 : 1100 });
    const g = new GainNode(this.ctx, { gain: 0 });
    g.gain.setValueAtTime(accent ? 0.35 : 0.2, at);
    g.gain.exponentialRampToValueAtTime(0.001, at + 0.04);
    osc.connect(g).connect(this.ctx.destination);
    osc.start(at);
    osc.stop(at + 0.05);
  }

  private take(data: { samples?: Float32Array; frame?: number }) {
    if (!data.samples) return;
    this.chunks.push({ samples: data.samples, frame: data.frame! });
    let peak = 0;
    for (const v of data.samples) peak = Math.max(peak, Math.abs(v));
    this.level = Math.max(peak, this.level * 0.8);
    this.clipped ||= peak > 0.985;
    this.history.push(peak);
  }

  /** Negative while counting in. */
  get elapsed(): number {
    if (this.downbeat !== null) return this.ctx.currentTime - this.downbeat;
    return this.chunks.reduce((n, c) => n + c.samples.length, 0) / this.ctx.sampleRate;
  }

  async stop(): Promise<Recording> {
    clearInterval(this.timer);
    await new Promise<void>((resolve) => {
      const previous = this.node.port.onmessage!;
      this.node.port.onmessage = (e) => { if (e.data.done) resolve(); else previous.call(this.node.port, e); };
      this.node.port.postMessage("stop");
      setTimeout(resolve, 400);
    });
    this.release();
    const rate = this.ctx.sampleRate;
    const length = this.chunks.reduce((n, c) => n + c.samples.length, 0);
    const all = new Float32Array(length);
    let at = 0;
    for (const c of this.chunks) { all.set(c.samples, at); at += c.samples.length; }
    // The count-in bar is kept so pickup words survive. The chords begin at the downbeat as
    // the singer heard it, which is later than scheduled by the round trip through the device.
    const offset = this.downbeat === null || !this.chunks.length ? null
      : Math.max(0, this.downbeat + this.latency - this.chunks[0].frame / rate);
    return { blob: wav(all, rate), seconds: length / rate, offset };
  }

  cancel() {
    clearInterval(this.timer);
    this.release();
  }

  private release() {
    this.stream.getTracks().forEach((t) => t.stop());
    void this.ctx.close();
    void this.lock?.release();
    audioSession("playback");
  }
}

function wav(x: Float32Array, rate: number): Blob {
  const data = new Int16Array(x.length);
  for (let i = 0; i < x.length; i++) data[i] = Math.max(-1, Math.min(1, x[i])) * 32767;
  const h = new DataView(new ArrayBuffer(44));
  const text = (o: number, s: string) => [...s].forEach((c, i) => h.setUint8(o + i, c.charCodeAt(0)));
  text(0, "RIFF"); h.setUint32(4, 36 + data.byteLength, true); text(8, "WAVEfmt ");
  h.setUint32(16, 16, true); h.setUint16(20, 1, true); h.setUint16(22, 1, true);
  h.setUint32(24, rate, true); h.setUint32(28, rate * 2, true); h.setUint16(32, 2, true); h.setUint16(34, 16, true);
  text(36, "data"); h.setUint32(40, data.byteLength, true);
  return new Blob([h, data], { type: "audio/wav" });
}
