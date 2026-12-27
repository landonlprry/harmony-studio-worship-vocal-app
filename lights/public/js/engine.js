// Everything that changes a light goes through Engine.send(), which enforces the rules:
//  - only identified lights the owner has approved, on a live connection
//  - the original settings are read and saved before the first change
//  - automatic colour or brightness changes to a light are at least 3 seconds apart (no strobe)
//  - on/off changes to a light are at least 1 second apart, whoever asks
import { ApiError, sleep } from './adapters.js';
import { clamp } from './color.js';

export const CALM_GAP = 3000;
export const POWER_GAP = 1000;
const FIELDS = ['on', 'bri', 'mode', 'h', 's', 'k', 'xy', 'mirek', 'rgb'];

export function merge(state, patch) {
  const s = { ...state, ...patch };
  if (patch.mode) for (const f of ['xy', 'mirek', 'rgb']) if (!(f in patch)) delete s[f];
  return s;
}
const sum = (rs) => ({ ok: rs.filter((r) => r.ok), bad: rs.filter((r) => !r.ok) });

export class Engine {
  constructor({ snapshots = {}, onChange = () => {}, saveSnapshots = () => {}, wait = sleep, now = Date.now } = {}) {
    Object.assign(this, { onChange, saveSnapshots, wait, now });
    this.conns = new Map(); // provider -> adapter
    this.lights = new Map();
    this.approved = new Set();
    this.snapshots = snapshots;
    this.job = null;
    this.queues = new Map();
    this.touched = new Map(); // key -> { auto, power }
  }

  setConnection(provider, adapter, lights) {
    for (const [k, l] of this.lights) if (l.provider === provider) this.lights.delete(k);
    if (adapter) this.conns.set(provider, adapter); else this.conns.delete(provider);
    for (const l of lights || []) {
      l.identified = !!(l.id && l.maker && l.model);
      this.lights.set(l.key, l);
    }
    this.onChange();
  }
  usable(l) { return !!l && l.identified && this.approved.has(l.key) && this.conns.has(l.provider); }

  // One request at a time per light system, in order.
  queue(provider, fn) {
    const p = (this.queues.get(provider) || Promise.resolve()).then(fn);
    this.queues.set(provider, p.catch(() => {}));
    return p;
  }

  async snapshot(adapter, lights) {
    const need = lights.filter((l) => !this.snapshots[l.key]);
    if (!need.length) return;
    let got;
    try { got = await adapter.read(need); } catch (e) {
      throw new ApiError(e.kind || 'api', `Nothing was sent: the original settings couldn’t be read. ${e.message}`);
    }
    for (const l of need) {
      const r = got.get(l.key);
      if (r?.online != null) l.online = r.online;
      if (!r || !Object.keys(r.state).length) continue; // reported per light by send()
      l.state = r.state;
      this.snapshots[l.key] = { state: { ...r.state }, raw: r.raw, name: l.name, at: this.now() };
    }
    this.saveSnapshots(this.snapshots);
  }

  // items: [{ light, patch }]
  async send(items, { secs = 0.4, auto = false, signal, restoring = false } = {}) {
    for (const { light } of items) if (!this.usable(light)) throw new ApiError('blocked', `${light?.name || 'That light'} isn’t identified and approved, so nothing was sent.`);
    const groups = Map.groupBy ? Map.groupBy(items, (i) => i.light.provider)
      : items.reduce((m, i) => m.set(i.light.provider, [...(m.get(i.light.provider) || []), i]), new Map());
    const results = await Promise.all([...groups].map(([provider, group]) => this.queue(provider, async () => {
      signal?.throwIfAborted();
      const adapter = this.conns.get(provider);
      if (!adapter) throw new ApiError('blocked', 'That system was disconnected.');
      if (!restoring) await this.snapshot(adapter, group.map((g) => g.light));
      const failed = [];
      group = group.filter(({ light }) => {
        if (restoring || this.snapshots[light.key]) return true;
        failed.push({ key: light.key, ok: false, error: 'It didn’t report its current settings, so nothing was sent.' });
        return false;
      });
      let gap = 0;
      for (const { light, patch } of group) {
        const t = this.touched.get(light.key) || {};
        if (auto && t.auto) gap = Math.max(gap, t.auto + CALM_GAP - this.now());
        if ('on' in patch && patch.on !== light.state.on && t.power) gap = Math.max(gap, t.power + POWER_GAP - this.now());
      }
      if (gap > 0) await this.wait(gap, signal);
      signal?.throwIfAborted();
      const rs = group.length ? await adapter.apply(group, secs) : [];
      for (const { light, patch } of group) {
        const r = rs.find((x) => x.key === light.key);
        const t = this.touched.get(light.key) || {};
        if (auto) t.auto = this.now();
        if ('on' in patch && patch.on !== light.state.on) t.power = this.now();
        this.touched.set(light.key, t);
        this.settle(light, r, patch);
      }
      return [...rs, ...failed];
    })));
    for (const r of results.flat()) if (!r.ok) { const l = this.lights.get(r.key); if (l) l.error = r.error; }
    this.onChange();
    return results.flat();
  }
  settle(light, r, patch) {
    if (r?.ok) { light.state = merge(light.state, patch); light.error = null; light.online = true; }
    else { light.error = r?.error || 'No confirmation.'; if (r?.offline) light.online = false; }
  }

  // ------------------------------------------------------------ jobs
  start(kind, label, lights, run) {
    if (!lights.length) throw new ApiError('blocked', 'Pick at least one light first.');
    if (this.job?.active) throw new ApiError('blocked', 'Stop what’s running first.');
    const ctl = new AbortController();
    const job = this.job = { kind, label, keys: lights.map((l) => l.key), active: true, status: 'Starting…', ctl, fades: new Map() };
    job.done = (async () => {
      try { await run(ctl.signal, job); job.status = job.endStatus || 'Finished.'; }
      catch (e) {
        if (ctl.signal.aborted) job.status = 'Stopped.';
        else { job.status = e.message; job.failed = true; }
      }
      job.active = false;
      this.onChange();
    })();
    this.onChange();
    return job;
  }
  say(job, status) { job.status = status; this.onChange(); }

  // Runs one loop per light system, because each has its own safe pace.
  perSystem(lights, fn) {
    const by = new Map();
    for (const l of lights) by.set(l.provider, [...(by.get(l.provider) || []), l]);
    return Promise.all([...by].map(([p, ls]) => fn(this.conns.get(p), ls)));
  }
  // Sends a step; gives up after three steps in a row where every light failed.
  stepper(signal, job, status) {
    let misses = 0;
    return async (items, secs) => {
      let rs;
      try { rs = await this.send(items, { secs, auto: true, signal }); }
      catch (e) { if (signal.aborted || e.kind === 'auth' || e.kind === 'blocked') throw e; rs = items.map((i) => ({ key: i.light.key, ok: false, error: e.message })); }
      const { ok, bad } = sum(rs);
      misses = ok.length ? 0 : misses + 1;
      if (misses >= 3) throw new ApiError('api', `Stopped: no light answered three times in a row. ${bad[0].error}`);
      this.say(job, bad.length ? `${status} ${bad.length} of ${rs.length} lights didn’t answer.` : status);
      return rs;
    };
  }

  async runRainbow(lights, { lap = 60, spread = true }, signal, job) {
    const list = this.colourOnly(lights);
    await this.perSystem(list, async (a, ls) => {
      const send = this.stepper(signal, job, 'Rainbow running.');
      const step = a.step, inc = Math.min(a.maxHueStep, 360 * step / lap);
      let h = ls[0].state.h ?? 0, first = true;
      for (;;) {
        const items = ls.map((light, i) => ({ light, patch: { ...(first && light.state.on !== true && { on: true }), mode: 'color', h: (h + (spread ? i * 360 / ls.length : 0)) % 360, s: 1 } }));
        await send(items, a.maxFade ? step : 0);
        first = false; h = (h + inc) % 360;
        await this.wait(step * 1000, signal);
      }
    });
  }
  async runRandom(lights, { every = 10 }, signal, job) {
    const list = this.colourOnly(lights);
    await this.perSystem(list, async (a, ls) => {
      const send = this.stepper(signal, job, 'Random colors running.');
      const gap = Math.max(every, a.step * 1.5);
      const last = new Map(ls.map((l) => [l.key, l.state.h ?? 0]));
      for (let first = true; ; first = false) {
        const items = ls.map((light) => {
          const h = (last.get(light.key) + 50 + Math.random() * 260) % 360; // always clearly different
          last.set(light.key, h);
          return { light, patch: { ...(first && light.state.on !== true && { on: true }), mode: 'color', h, s: 0.75 + Math.random() * 0.25 } };
        });
        await send(items, Math.min(4, gap / 2));
        await this.wait(gap * 1000, signal);
      }
    });
  }
  colourOnly(lights) {
    const list = lights.filter((l) => l.caps.color);
    if (!list.length) throw new ApiError('blocked', 'None of the chosen lights can change color.');
    return list;
  }

  async runDim(lights, { to = 5, secs = 60, thenOff = false }, signal, job) {
    // make sure "from" is the real brightness, not a guess
    await this.perSystem(lights, (a, ls) => this.queue(ls[0].provider, () => this.snapshot(a, ls)));
    signal.throwIfAborted();
    const list = lights.filter((l) => l.caps.dim && l.state.on !== false && l.state.bri != null);
    if (!list.length) throw new ApiError('blocked', 'None of the chosen lights is on and able to dim.');
    const t0 = this.now();
    await this.perSystem(list, async (a, ls) => {
      const fading = ls.filter((l) => l.caps.fade), stepped = ls.filter((l) => !l.caps.fade);
      const send = this.stepper(signal, job, `Dimming to ${to}%.`);
      const run = async (group, segMax, native) => {
        if (!group.length) return;
        const from = new Map(group.map((l) => [l.key, l.state.bri]));
        const most = Math.max(...group.map((l) => Math.abs(from.get(l.key) - to)));
        const n = Math.max(1, native ? Math.ceil(secs / segMax) : Math.min(Math.floor(secs / a.step), Math.ceil(most)));
        const seg = secs / n;
        for (let i = 1; i <= n; i++) {
          if (!native) await this.wait(seg * 1000, signal);
          const items = group.map((light) => ({ light, patch: { bri: Math.max(1, Math.round(from.get(light.key) + (to - from.get(light.key)) * i / n)) } }));
          if (native) for (const { light, patch } of items) job.fades.set(light.key, { from: from.get(light.key) + (to - from.get(light.key)) * (i - 1) / n, to: patch.bri, at: this.now(), secs: seg });
          const rs = await send(items, native ? seg : 0);
          if (native && n === 1) { const { bad } = sum(rs); if (bad.length === rs.length) throw new ApiError('api', bad[0].error); }
          if (native) await this.wait(Math.max(0, seg * 1000), signal);
        }
      };
      await Promise.all([run(fading, a.maxFade || 1, true), run(stepped, 0, false)]);
      if (thenOff) await send(ls.map((light) => ({ light, patch: { on: false } })), 2);
    });
    job.fades.clear();
    job.endStatus = `Dimmed in ${Math.max(1, Math.round((this.now() - t0) / 60000))} min.`;
  }

  async runPrank(lights, opts, signal, job) {
    // Read everything now, so a dead connection shows up before the big moment.
    await this.perSystem(lights, (a, ls) => this.queue(ls[0].provider, () => this.snapshot(a, ls)));
    const lost = lights.filter((l) => !this.snapshots[l.key]);
    if (lost.length) throw new ApiError('api', `${lost[0].name} didn’t report its settings, so the prank wasn’t armed.`);
    job.due = this.now() + opts.delay * 1000;
    this.say(job, 'Armed.');
    while (this.now() < job.due) await this.wait(Math.min(500, job.due - this.now()), signal);
    if (this.now() - job.due > 15000) {
      job.missed = true;
      throw new ApiError('missed', 'Missed: your iPhone was locked or in another app when the time came, so nothing was sent.');
    }
    job.due = null;
    if (opts.action === 'random') return this.runRandom(lights, opts, signal, job);
    if (opts.action === 'rainbow') return this.runRainbow(lights, opts, signal, job);
    if (opts.action === 'dim') return this.runDim(lights, { to: 5, secs: 60 }, signal, job);
    if (opts.action === 'parade') {
      let hits = 0, err;
      for (const [i, light] of lights.entries()) {
        this.say(job, `Turning off ${light.name} (${i + 1} of ${lights.length}).`);
        const [r] = await this.send([{ light, patch: { on: false } }], { secs: 1, auto: true, signal });
        if (r.ok) hits++; else err = r.error;
        if (i < lights.length - 1) await this.wait(5000, signal);
      }
      if (!hits) throw new ApiError('api', err);
      job.endStatus = `${hits} of ${lights.length} lights confirmed off.`;
      return;
    }
    const list = opts.action === 'color' ? this.colourOnly(lights) : lights;
    const patch = opts.action === 'color' ? { on: true, mode: 'color', h: opts.h, s: 1 } : { on: opts.action === 'on' };
    const { ok, bad } = sum(await this.send(list.map((light) => ({ light, patch })), { secs: 1, auto: true, signal }));
    if (!ok.length) throw new ApiError('api', bad[0].error);
    job.endStatus = `Prank delivered: ${ok.length} of ${list.length} lights confirmed.`;
  }

  rainbow(lights, o) { return this.start('rainbow', 'Rainbow', lights, (s, j) => this.runRainbow(lights, o, s, j)); }
  random(lights, o) { return this.start('random', 'Random colors', lights, (s, j) => this.runRandom(lights, o, s, j)); }
  dim(lights, o) { return this.start('dim', 'Gradual dim', lights, (s, j) => this.runDim(lights, o, s, j)); }
  prank(lights, o) { return this.start('prank', 'Prank', lights, (s, j) => this.runPrank(lights, o, s, j)); }

  async stop() {
    const job = this.job;
    if (!job?.active) return;
    job.ctl.abort(new DOMException('Stopped', 'AbortError'));
    await job.done;
  }
  // Leaves lights as they look now. A fade the light is running by itself must be told to hold.
  async stopHere() {
    const job = this.job;
    await this.stop();
    const items = [...(job?.fades || [])].map(([key, f]) => ({
      light: this.lights.get(key),
      patch: { bri: Math.round(f.from + (f.to - f.from) * clamp((this.now() - f.at) / 1000 / f.secs, 0, 1)) },
    })).filter((i) => this.usable(i.light));
    job?.fades.clear();
    return items.length ? this.send(items, { secs: 0.5 }) : [];
  }

  // Puts back what was saved. A snapshot is only forgotten once its light confirms.
  async restore(keys = Object.keys(this.snapshots)) {
    if (this.job?.active) await this.stop();
    this.job?.fades.clear();
    const out = [];
    const ready = [];
    for (const key of keys) {
      const light = this.lights.get(key), snap = this.snapshots[key];
      if (!snap) continue;
      if (!this.usable(light)) out.push({ key, ok: false, name: snap.name, error: 'Not connected.' });
      else ready.push({ light, snap });
    }
    await Promise.all(Object.values(Object.groupBy ? Object.groupBy(ready, (r) => r.light.provider) : ready.map((r) => [r])).map(async (group) => {
      const a = this.conns.get(group[0].light.provider);
      try {
        if (a.restore) {
          out.push(...await this.queue(a.id, async () => Promise.all(group.map(async ({ light, snap }) => {
            const r = await a.restore(light, snap);
            this.settle(light, r, snap.state);
            return { ...r, name: light.name };
          }))));
          return;
        }
        const want = (s) => Object.fromEntries(FIELDS.filter((f) => s[f] !== undefined).map((f) => [f, s[f]]));
        const first = [], later = [];
        for (const { light, snap } of group) {
          const patch = want(snap.state);
          if (patch.on === false && a.id !== 'lifx') {
            const { on, ...look } = patch;
            if (light.state.on !== false && Object.keys(look).length) first.push({ light, patch: look });
            later.push({ light, patch: { on } });
          } else first.push({ light, patch });
        }
        const rs = new Map();
        for (const items of [first, later]) {
          if (!items.length) continue;
          for (const r of await this.send(items, { secs: 1, restoring: true })) if (!rs.has(r.key) || rs.get(r.key).ok) rs.set(r.key, r);
        }
        for (const r of rs.values()) out.push({ ...r, name: this.lights.get(r.key)?.name });
      } catch (e) {
        for (const { light } of group) out.push({ key: light.key, ok: false, name: light.name, error: e.message });
      }
    }));
    for (const r of out) if (r.ok) delete this.snapshots[r.key];
    this.saveSnapshots(this.snapshots);
    this.onChange();
    return out;
  }
  keepLook() {
    this.snapshots = {};
    this.saveSnapshots(this.snapshots);
    this.onChange();
  }
}
