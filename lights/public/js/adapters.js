// One adapter per light system. Every adapter offers:
//   connect()            -> { lights, skipped }  (real answers from the maker, or it throws)
//   read(lights)         -> Map key -> { state, raw, online }
//   apply(items, secs)   -> [{ key, ok, error, offline }]   items: { light, patch }
// patch / state fields: on, bri (1-100), mode 'color'|'white', h (0-360), s (0-1), k (kelvin)
import { clamp, hsvToRgb, rgbToHsv, rgbToXy, xyToHsv } from './color.js';

export class ApiError extends Error {
  constructor(kind, message) { super(message); this.kind = kind; }
}

export const sleep = (ms, signal) => new Promise((ok, no) => {
  if (signal?.aborted) return no(signal.reason);
  const stop = () => { clearTimeout(t); no(signal.reason); };
  const t = setTimeout(() => { signal?.removeEventListener('abort', stop); ok(); }, ms);
  signal?.addEventListener('abort', stop, { once: true });
});

// Sliding-window limiter, so the app stays under each maker's published limits.
export class Limiter {
  constructor(max, perMs) { this.max = max; this.perMs = perMs; this.log = new Map(); }
  async take(key = '') {
    for (;;) {
      const now = Date.now();
      const log = (this.log.get(key) || []).filter((t) => now - t < this.perMs);
      this.log.set(key, log);
      if (log.length < this.max) { log.push(now); return; }
      await sleep(log[0] + this.perMs - now + 5);
    }
  }
}

export const relay = { available: false };
export async function detectRelay() {
  try {
    const r = await fetch('/relay/health');
    relay.available = r.ok && (await r.json()).relay === 'houselights';
  } catch { relay.available = false; }
  return relay.available;
}

async function call(name, url, { method = 'GET', headers = {}, body, useRelay = false, raw = false } = {}) {
  if (useRelay) url = url.replace('https://', '/relay/');
  let res;
  try {
    res = await fetch(url, {
      method, headers, body, cache: 'no-store', credentials: 'omit', referrerPolicy: 'no-referrer',
      signal: AbortSignal.timeout(20000),
    });
  } catch (e) {
    if (e.name === 'TimeoutError') throw new ApiError('network', `${name} didn’t answer within 20 seconds.`);
    throw new ApiError('network', useRelay
      ? 'Couldn’t reach your relay. Check your internet connection.'
      : `Couldn’t reach ${name}. Either you’re offline or ${name} refused a call from a web page; Safari doesn’t say which.`);
  }
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { /* handled below */ }
  if (raw) return { status: res.status, data };
  if (res.status === 401 || (res.status === 403 && !data?.relayError)) throw new ApiError('auth', `${name} rejected the sign-in or key.`);
  if (res.status === 429) throw new ApiError('rate', `${name}’s request limit was reached. Wait a minute and try again.`);
  if (!res.ok) throw new ApiError('api', data?.relayError || data?.error || data?.message || `${name} answered with error ${res.status}.`);
  if (data === null) throw new ApiError('api', `${name} sent an answer this app can’t read.`);
  return data;
}

const each = async (items, width, fn) => {
  const out = new Array(items.length);
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(width, items.length) }, async () => {
    while (i < items.length) { const n = i++; out[n] = await fn(items[n]); }
  }));
  return out;
};
const attempt = async (light, fn) => {
  try { await fn(); return { key: light.key, ok: true }; }
  catch (e) { return { key: light.key, ok: false, error: e.message, kind: e.kind, offline: e.kind === 'offline' }; }
};
const text = (v) => (typeof v === 'string' ? v.trim() : '');

// ---------------------------------------------------------------- LIFX
export class Lifx {
  static id = 'lifx';
  id = 'lifx'; name = 'LIFX'; step = 4; maxFade = 86400; maxHueStep = 45;
  limit = new Limiter(100, 60000); // published limit: 120 a minute per token
  constructor(cred) { this.token = cred.token; }

  async req(path, opts = {}) {
    await this.limit.take();
    return call('LIFX', 'https://api.lifx.com/v1' + path, {
      ...opts, headers: { Authorization: 'Bearer ' + this.token, ...(opts.body && { 'Content-Type': 'application/json' }) },
    });
  }
  parse(d) {
    const c = d.product?.capabilities || {};
    const colour = (d.color?.saturation ?? 0) > 0;
    return {
      key: 'lifx:' + d.id, provider: 'lifx', id: d.id, name: text(d.label) || 'LIFX light',
      room: text(d.group?.name), maker: text(d.product?.company), model: text(d.product?.name),
      online: d.connected === true,
      caps: {
        power: true, dim: true, color: !!c.has_color, fade: true,
        ct: c.has_variable_color_temp || c.has_color ? [c.min_kelvin || 2500, c.max_kelvin || 9000] : null,
      },
      state: {
        on: d.power === 'on', bri: Math.round((d.brightness ?? 1) * 100), mode: colour ? 'color' : 'white',
        h: d.color?.hue ?? 0, s: d.color?.saturation ?? 0, k: d.color?.kelvin ?? 3500,
      },
    };
  }
  async connect() {
    const list = await this.req('/lights/all');
    if (!Array.isArray(list)) throw new ApiError('api', 'LIFX sent an answer this app can’t read.');
    return { lights: list.filter((d) => d?.id).map((d) => this.parse(d)), skipped: 0 };
  }
  async read() {
    const { lights } = await this.connect();
    return new Map(lights.map((l) => [l.key, { state: l.state, online: l.online }]));
  }
  body(patch) {
    const o = {};
    if ('on' in patch) o.power = patch.on ? 'on' : 'off';
    if ('bri' in patch) o.brightness = clamp(patch.bri, 0, 100) / 100;
    if (patch.mode === 'color') o.color = `hue:${(((patch.h % 360) + 360) % 360).toFixed(1)} saturation:${clamp(patch.s, 0, 1).toFixed(3)}`;
    if (patch.mode === 'white') o.color = `saturation:0 kelvin:${Math.round(patch.k)}`;
    return o;
  }
  async apply(items, secs) {
    const out = [];
    for (let i = 0; i < items.length; i += 50) {
      const part = items.slice(i, i + 50);
      try {
        const r = await this.req('/lights/states', {
          method: 'PUT',
          body: JSON.stringify({
            states: part.map(({ light, patch }) => ({ selector: 'id:' + light.id, ...this.body(patch) })),
            defaults: { duration: secs },
          }),
        });
        const seen = new Map();
        for (const x of r.results || []) for (const y of x.results || [x]) seen.set(y.id, y.status);
        for (const { light } of part) {
          const s = seen.get(light.id);
          out.push(s === 'ok' ? { key: light.key, ok: true }
            : { key: light.key, ok: false, offline: s === 'offline', error: s === 'offline' ? 'The light is offline.' : s === 'timed_out' ? 'The light didn’t confirm in time.' : 'LIFX didn’t confirm this light.' });
        }
      } catch (e) { for (const { light } of part) out.push({ key: light.key, ok: false, error: e.message, kind: e.kind }); }
    }
    return out;
  }
}

// ---------------------------------------------------------------- Govee
export class Govee {
  static id = 'govee';
  id = 'govee'; name = 'Govee'; step = 10; maxFade = 0; maxHueStep = 15;
  lists = new Limiter(10, 60000);
  states = new Limiter(10, 60000);
  controls = new Limiter(10, 60000); // per light; kept as low as the published read limit
  constructor(cred) { this.key = cred.key; }

  async req(path, payload) {
    const r = await call('Govee', 'https://openapi.api.govee.com/router/api/v1' + path, {
      method: payload ? 'POST' : 'GET', useRelay: relay.available,
      headers: { 'Govee-API-Key': this.key, 'Content-Type': 'application/json' },
      body: payload && JSON.stringify({ requestId: crypto.randomUUID(), payload }),
    });
    const code = Number(r.code ?? 200);
    if (code === 401) throw new ApiError('auth', 'Govee rejected the API key.');
    if (code === 429) throw new ApiError('rate', 'Govee’s request limit was reached. Wait a minute and try again.');
    if (code !== 200) throw new ApiError('api', r.message || r.msg || `Govee answered with code ${code}.`);
    return r;
  }
  parse(d) {
    const cap = (i) => d.capabilities?.find((c) => c.instance === i);
    const range = cap('colorTemperatureK')?.parameters?.range;
    const bri = cap('brightness')?.parameters?.range;
    return {
      key: 'govee:' + d.device, provider: 'govee', id: d.device, name: text(d.deviceName) || d.sku, room: '',
      maker: 'Govee', model: text(d.sku), online: null, raw: { bri: bri || { min: 1, max: 100 } },
      caps: { power: !!cap('powerSwitch'), dim: !!bri, color: !!cap('colorRgb'), ct: range ? [range.min, range.max] : null, fade: false },
      state: {},
    };
  }
  async connect() {
    await this.lists.take();
    const r = await this.req('/user/devices');
    const all = Array.isArray(r.data) ? r.data : [];
    const found = all.filter((d) => d.type === 'devices.types.light' && d.sku && d.device);
    const lights = found.map((d) => this.parse(d));
    const states = await this.read(lights, true);
    for (const l of lights) Object.assign(l, states.get(l.key));
    return { lights, skipped: all.length - found.length };
  }
  async read(lights, lenient = false) {
    const pairs = await each(lights, 4, async (l) => {
      try {
        await this.states.take(l.id);
        const r = await this.req('/device/state', { sku: l.model, device: l.id });
        const v = (i) => r.payload?.capabilities?.find((c) => c.instance === i)?.state?.value;
        const num = (i) => { const x = v(i); return x === '' || x == null || Number.isNaN(Number(x)) ? undefined : Number(x); };
        const s = {};
        if (num('powerSwitch') !== undefined) s.on = num('powerSwitch') === 1;
        if (num('brightness') !== undefined) s.bri = num('brightness');
        if (num('colorTemperatureK') > 0) Object.assign(s, { mode: 'white', k: num('colorTemperatureK') });
        else if (num('colorRgb') !== undefined) {
          const n = num('colorRgb'), c = rgbToHsv(n >> 16 & 255, n >> 8 & 255, n & 255);
          Object.assign(s, { mode: 'color', h: c.h, s: c.s, rgb: n });
        }
        const on = v('online');
        return [l.key, { state: s, online: on === undefined ? null : on === true || on === 'true' }];
      } catch (e) {
        if (lenient && e.kind !== 'auth') return [l.key, { state: {}, online: null, error: e.message }];
        throw e;
      }
    });
    return new Map(pairs);
  }
  async apply(items) {
    return each(items, 4, ({ light, patch }) => attempt(light, async () => {
      const send = async (type, instance, value) => {
        await this.controls.take(light.id);
        const r = await this.req('/device/control', { sku: light.model, device: light.id, capability: { type: 'devices.capabilities.' + type, instance, value } });
        const st = r.capability?.state; // Govee can answer 200 and still refuse the command here
        if (st?.status && st.status !== 'success') throw new ApiError('api', st.errorMsg || 'Govee refused that command.');
      };
      if (patch.on === false) return send('on_off', 'powerSwitch', 0);
      if (patch.on === true && light.state.on !== true) await send('on_off', 'powerSwitch', 1);
      if (patch.mode === 'color') {
        const [r, g, b] = hsvToRgb(patch.h, patch.s);
        await send('color_setting', 'colorRgb', patch.rgb ?? (r << 16) + (g << 8) + b);
      }
      if (patch.mode === 'white') await send('color_setting', 'colorTemperatureK', Math.round(patch.k));
      if ('bri' in patch) await send('range', 'brightness', Math.round(clamp(patch.bri, light.raw.bri.min, light.raw.bri.max)));
    }));
  }
}

// ---------------------------------------------------------------- Philips Hue (remote API)
const HUE = 'https://api.meethue.com';
export class Hue {
  static id = 'hue';
  id = 'hue'; name = 'Philips Hue'; maxFade = 3600; maxHueStep = 45;
  limit = new Limiter(5, 1000); // Hue asks apps to stay under about 10 light commands a second
  constructor(cred, save) { this.cred = cred; this.save = save; }
  get step() { return Math.max(4, Math.ceil((this.count || 1) * 0.5)); }

  static authorizeUrl(clientId, state) {
    return `${HUE}/v2/oauth2/authorize?${new URLSearchParams({ client_id: clientId, response_type: 'code', state })}`;
  }
  static async token(cred, params) {
    const r = await call('Philips Hue', HUE + '/v2/oauth2/token', {
      method: 'POST', useRelay: true, body: new URLSearchParams(params).toString(),
      headers: { Authorization: 'Basic ' + btoa(`${cred.clientId}:${cred.secret}`), 'Content-Type': 'application/x-www-form-urlencoded' },
    });
    if (!r.access_token) throw new ApiError('auth', 'Philips Hue didn’t return a sign-in.');
    return { access: r.access_token, refresh: r.refresh_token || cred.refresh };
  }
  // Called once, after the owner has approved this app on the Philips Hue page.
  static async pair(cred, code) {
    const c = { ...cred, ...(await Hue.token(cred, { grant_type: 'authorization_code', code })) };
    const h = { Authorization: 'Bearer ' + c.access, 'Content-Type': 'application/json' };
    await call('Philips Hue', HUE + '/route/api/0/config', { method: 'PUT', useRelay: true, headers: h, body: '{"linkbutton":true}' });
    const r = await call('Philips Hue', HUE + '/route/api', { method: 'POST', useRelay: true, headers: h, body: '{"devicetype":"houselights#iphone"}' });
    c.user = r?.[0]?.success?.username;
    if (!c.user) throw new ApiError('auth', r?.[0]?.error?.description || 'The Hue Bridge didn’t issue a key.');
    return c;
  }
  async req(path, opts = {}, retried = false) {
    await this.limit.take();
    const { status, data } = await call('Philips Hue', HUE + '/route/clip/v2/resource' + path, {
      ...opts, useRelay: true, raw: true,
      headers: { Authorization: 'Bearer ' + this.cred.access, 'hue-application-key': this.cred.user, ...(opts.body && { 'Content-Type': 'application/json' }) },
    });
    if (status === 401 && !retried) {
      // one refresh at a time: Hue retires the old refresh token when it is used
      this.refreshing ??= Hue.token(this.cred, { grant_type: 'refresh_token', refresh_token: this.cred.refresh })
        .then((t) => { Object.assign(this.cred, t); this.save?.(this.cred); }).finally(() => { this.refreshing = null; });
      await this.refreshing;
      return this.req(path, opts, true);
    }
    if (status === 401 || (status === 403 && !data?.relayError)) throw new ApiError('auth', 'Philips Hue rejected the sign-in. Connect it again.');
    if (status === 429) throw new ApiError('rate', 'Philips Hue’s request limit was reached. Wait a minute and try again.');
    const problem = data?.relayError || data?.errors?.[0]?.description;
    if (status >= 300 || !data || problem) throw new ApiError('api', problem || `Philips Hue answered with error ${status}.`);
    return data.data;
  }
  state(d) {
    const ct = d.color_temperature, white = !d.color || ct?.mirek_valid;
    const hsv = d.color ? xyToHsv(d.color.xy.x, d.color.xy.y) : {};
    return {
      on: d.on?.on, ...(d.dimming && { bri: Math.max(1, Math.round(d.dimming.brightness)) }),
      ...(white ? (ct?.mirek ? { mode: 'white', k: Math.round(1e6 / ct.mirek), mirek: ct.mirek } : {})
        : { mode: 'color', h: hsv.h, s: hsv.s, xy: d.color.xy }),
    };
  }
  async connect() {
    const [lights, devices, links] = await Promise.all([this.req('/light'), this.req('/device'), this.req('/zigbee_connectivity')]);
    const link = new Map(links.map((z) => [z.owner?.rid, z.status]));
    const dev = new Map(devices.map((d) => [d.id, d]));
    const out = lights.map((d) => {
      const o = dev.get(d.owner?.rid), p = o?.product_data || {}, m = d.color_temperature?.mirek_schema;
      const z = link.get(d.owner?.rid);
      return {
        key: 'hue:' + d.id, provider: 'hue', id: d.id, name: text(d.metadata?.name) || text(o?.metadata?.name) || 'Hue light', room: '',
        maker: text(p.manufacturer_name), model: [text(p.product_name), text(p.model_id)].filter(Boolean).join(' · '),
        online: z === undefined ? null : z === 'connected',
        caps: {
          power: true, dim: !!d.dimming, color: !!d.color, fade: true,
          ct: d.color_temperature ? [Math.round(1e6 / (m?.mirek_maximum || 500)), Math.round(1e6 / (m?.mirek_minimum || 153))] : null,
        },
        state: this.state(d),
      };
    });
    this.count = out.length;
    return { lights: out, skipped: 0 };
  }
  async read() {
    const list = await this.req('/light');
    return new Map(list.map((d) => ['hue:' + d.id, { state: this.state(d) }]));
  }
  async apply(items, secs) {
    return each(items, 4, ({ light, patch }) => attempt(light, async () => {
      const b = {};
      if ('on' in patch) b.on = { on: patch.on };
      if (patch.on !== false) {
        if ('bri' in patch) b.dimming = { brightness: clamp(patch.bri, 1, 100) };
        if (patch.mode === 'color') b.color = { xy: patch.xy || rgbToXy(...hsvToRgb(patch.h, patch.s)) };
        if (patch.mode === 'white') b.color_temperature = { mirek: patch.mirek || clamp(Math.round(1e6 / patch.k), 153, 500) };
      }
      if (secs) b.dynamics = { duration: Math.round(secs * 1000) };
      await this.req('/light/' + light.id, { method: 'PUT', body: JSON.stringify(b) });
    }));
  }
}

// ---------------------------------------------------------------- Tuya / Smart Life
const enc = new TextEncoder();
const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
export async function tuyaSign({ id, secret, token = '', t, method, path, body = '' }) {
  const content = `${method}\n${hex(await crypto.subtle.digest('SHA-256', enc.encode(body)))}\n\n${path}`;
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return hex(await crypto.subtle.sign('HMAC', key, enc.encode(id + token + t + content))).toUpperCase();
}
const TUYA_LIGHTS = new Set(['dj', 'dd', 'fwd', 'dc', 'xdd', 'fsd', 'gyd', 'tyndj', 'mbd', 'hxd', 'tgq', 'tgkg']);

export class Tuya {
  static id = 'tuya';
  id = 'tuya'; name = 'Tuya / Smart Life'; step = 10; maxFade = 0; maxHueStep = 15;
  limit = new Limiter(5, 1000);
  constructor(cred) { this.cred = cred; }

  async raw(method, path, token, body) {
    await this.limit.take();
    const t = String(Date.now()), b = body ? JSON.stringify(body) : '';
    return call('Tuya', `https://${this.cred.host}${path}`, {
      method, body: b || undefined, useRelay: true,
      headers: {
        client_id: this.cred.id, t, sign_method: 'HMAC-SHA256',
        sign: await tuyaSign({ id: this.cred.id, secret: this.cred.secret, token, t, method, path, body: b }),
        ...(token && { access_token: token }), ...(b && { 'Content-Type': 'application/json' }),
      },
    });
  }
  fail(r) {
    const c = Number(r.code);
    if ([1004, 1005, 1010, 1011, 1106].includes(c)) return new ApiError('auth', `Tuya refused access: ${r.msg} (${c}). Check the ID, secret, data center and linked app account.`);
    if (c === 2001) return new ApiError('offline', 'The light is offline.');
    return new ApiError('api', `Tuya: ${r.msg || 'unknown error'} (${r.code}).`);
  }
  async req(method, path, body, retried = false) {
    if (!this.token || Date.now() > this.expires) {
      this.signing ??= this.raw('GET', '/v1.0/token?grant_type=1').then((r) => {
        if (!r.success) throw this.fail(r);
        this.token = r.result.access_token; this.expires = Date.now() + (r.result.expire_time - 60) * 1000;
      }).finally(() => { this.signing = null; });
      await this.signing;
    }
    const r = await this.raw(method, path, this.token, body);
    if (!r.success && Number(r.code) === 1010 && !retried) { this.token = null; return this.req(method, path, body, true); }
    if (!r.success) throw this.fail(r);
    return r.result;
  }
  async connect() {
    const all = [];
    let last = '';
    for (let more = true; more && all.length < 1000;) {
      const r = await this.req('GET', `/v1.0/iot-01/associated-users/devices?${last ? `last_row_key=${last}&` : ''}size=50`);
      all.push(...(r.devices || []));
      more = !!r.has_more && r.last_row_key !== last; last = r.last_row_key;
    }
    const lights = [];
    let skipped = 0;
    await each(all, 3, async (d) => {
      const fns = TUYA_LIGHTS.has(d.category) ? (await this.req('GET', `/v1.0/iot-03/devices/${d.id}/functions`)).functions || [] : [];
      const pick = (...codes) => {
        for (const c of codes) { const f = fns.find((x) => x.code === c); if (f) { let v = {}; try { v = JSON.parse(f.values); } catch { /* defaults */ } return { code: c, v }; } }
      };
      const map = {
        sw: pick('switch_led', 'switch_led_1'), bri: pick('bright_value_v2', 'bright_value', 'bright_value_1'),
        ct: pick('temp_value_v2', 'temp_value'), col: pick('colour_data_v2', 'colour_data'), mode: pick('work_mode'), scene: pick('scene_data_v2', 'scene_data'),
      };
      if (!map.sw) { skipped++; return; }
      const l = {
        key: 'tuya:' + d.id, provider: 'tuya', id: d.id, name: text(d.name) || 'Tuya light', room: '',
        maker: 'Tuya platform', model: [text(d.product_name), text(d.model)].filter(Boolean).join(' · '),
        online: typeof d.online === 'boolean' ? d.online : null, raw: map,
        caps: { power: true, dim: !!(map.bri || map.col), color: !!map.col, ct: map.ct ? [2700, 6500] : null, fade: false },
      };
      l.state = this.state(l, d.status || []);
      lights.push(l);
    });
    return { lights, skipped };
  }
  state(l, status) {
    const m = l.raw, get = (f) => f && status.find((x) => x.code === f.code)?.value;
    const s = {};
    if (typeof get(m.sw) === 'boolean') s.on = get(m.sw);
    const span = (f, d) => [f.v.min ?? d[0], f.v.max ?? d[1]];
    let col = get(m.col);
    if (typeof col === 'string') { try { col = JSON.parse(col); } catch { col = null; } }
    if (get(m.mode) === 'colour' && col) {
      const M = this.colMax(m.col);
      Object.assign(s, { mode: 'color', h: col.h, s: col.s / M, bri: Math.max(1, Math.round(col.v / M * 100)) });
    } else {
      if (m.bri && get(m.bri) !== undefined) { const [a, b] = span(m.bri, [10, 1000]); s.bri = Math.max(1, Math.round((get(m.bri) - a) / (b - a) * 99 + 1)); }
      if (m.ct && get(m.ct) !== undefined) { const [a, b] = span(m.ct, [0, 1000]); Object.assign(s, { mode: 'white', k: Math.round(2700 + (get(m.ct) - a) / (b - a) * 3800) }); }
    }
    return s;
  }
  colMax(f) { return f.v.s?.max || (f.code.endsWith('v2') ? 1000 : 255); }
  async read(lights) {
    return new Map(await each(lights, 4, async (l) => {
      const status = await this.req('GET', `/v1.0/iot-03/devices/${l.id}/status`);
      const known = Object.values(l.raw).filter(Boolean).map((f) => f.code);
      return [l.key, { state: this.state(l, status), raw: status.filter((x) => known.includes(x.code)) }];
    }));
  }
  commands(l, p) {
    const m = l.raw, out = [];
    if (p.on === false) return [{ code: m.sw.code, value: false }];
    if (p.on) out.push({ code: m.sw.code, value: true });
    const colour = p.mode ? p.mode === 'color' : l.state.mode === 'color';
    if (colour && m.col) {
      const M = this.colMax(m.col), c = { ...l.state, ...p };
      if (p.mode || 'bri' in p) {
        if (m.mode && l.state.mode !== 'color') out.push({ code: m.mode.code, value: 'colour' });
        out.push({ code: m.col.code, value: { h: Math.round(((c.h ?? 0) % 360 + 360) % 360), s: Math.round((c.s ?? 1) * M), v: Math.max(Math.ceil(M / 100), Math.round((c.bri ?? 100) / 100 * M)) } });
      }
      return out;
    }
    if (p.mode === 'white') {
      if (m.mode) out.push({ code: m.mode.code, value: 'white' });
      if (m.ct) { const a = m.ct.v.min ?? 0, b = m.ct.v.max ?? 1000; out.push({ code: m.ct.code, value: Math.round(a + (clamp(p.k, 2700, 6500) - 2700) / 3800 * (b - a)) }); }
    }
    const bri = p.bri ?? (p.mode === 'white' && l.state.mode === 'color' ? l.state.bri : undefined);
    if (bri !== undefined && m.bri) { const a = m.bri.v.min ?? 10, b = m.bri.v.max ?? 1000; out.push({ code: m.bri.code, value: Math.round(a + (clamp(bri, 1, 100) - 1) / 99 * (b - a)) }); }
    return out;
  }
  async apply(items) {
    return each(items, 4, ({ light, patch }) => attempt(light, () => this.send(light, this.commands(light, patch))));
  }
  async send(light, commands) {
    if (!commands.length) return;
    if (await this.req('POST', `/v1.0/iot-03/devices/${light.id}/commands`, { commands }) !== true) throw new ApiError('api', 'Tuya didn’t accept that command.');
  }
  // Tuya reports exact raw settings, scenes included, so those are what go back.
  async restore(light, snap) {
    const parse = (v) => { try { return typeof v === 'string' && v[0] === '{' ? JSON.parse(v) : v; } catch { return v; } };
    const m = light.raw, val = (f) => f && snap.raw.find((x) => x.code === f.code)?.value;
    const mode = val(m.mode);
    const want = mode === 'colour' ? [m.mode, m.col] : mode?.startsWith('scene') ? [m.mode, m.scene] : [m.mode, m.bri, m.ct];
    return attempt(light, async () => {
      const cmds = want.filter((f) => f && val(f) !== undefined && val(f) !== '').map((f) => ({ code: f.code, value: parse(val(f)) }));
      if (light.state.on !== false || val(m.sw)) await this.send(light, cmds);
      if (val(m.sw) !== undefined) await this.send(light, [{ code: m.sw.code, value: val(m.sw) }]);
    });
  }
}

// ---------------------------------------------------------------- Home Assistant (optional home server)
const HA_LIST = '{% set ns = namespace(l=[]) %}{% for s in states.light %}{% set ns.l = ns.l + [{"id": s.entity_id, "maker": device_attr(s.entity_id, "manufacturer"), "model": device_attr(s.entity_id, "model")}] %}{% endfor %}{{ ns.l | to_json }}';
export class HomeAssistant {
  static id = 'ha';
  id = 'ha'; name = 'Home Assistant'; step = 5; maxFade = 60; maxHueStep = 15;
  limit = new Limiter(8, 1000);
  constructor(cred) { this.base = cred.url.replace(/\/+$/, ''); this.token = cred.token; }
  async req(path, body) {
    await this.limit.take();
    return call('Home Assistant', this.base + '/api' + path, {
      method: body ? 'POST' : 'GET', body: body && JSON.stringify(body),
      headers: { Authorization: 'Bearer ' + this.token, 'Content-Type': 'application/json' },
    });
  }
  parse(e, info = {}) {
    const a = e.attributes || {}, modes = a.supported_color_modes || [];
    const colour = modes.some((m) => ['hs', 'xy', 'rgb', 'rgbw', 'rgbww'].includes(m));
    const s = { on: e.state === 'on' };
    if (a.brightness != null) s.bri = Math.max(1, Math.round(a.brightness / 2.55));
    if (a.color_mode === 'color_temp' && a.color_temp_kelvin) Object.assign(s, { mode: 'white', k: a.color_temp_kelvin });
    else if (a.hs_color) Object.assign(s, { mode: 'color', h: a.hs_color[0], s: a.hs_color[1] / 100 });
    return {
      key: 'ha:' + e.entity_id, provider: 'ha', id: e.entity_id, name: text(a.friendly_name) || e.entity_id, room: '',
      maker: text(info.maker), model: text(info.model), online: !['unavailable', 'unknown'].includes(e.state),
      caps: { power: true, dim: modes.some((m) => m !== 'onoff'), color: colour, fade: !!((a.supported_features || 0) & 32), ct: modes.includes('color_temp') ? [a.min_color_temp_kelvin || 2000, a.max_color_temp_kelvin || 6500] : null },
      state: s,
    };
  }
  async connect() {
    const [states, info] = await Promise.all([this.req('/states'), this.req('/template', { template: HA_LIST })]);
    const by = new Map(info.map((i) => [i.id, i]));
    return { lights: states.filter((e) => e.entity_id.startsWith('light.')).map((e) => this.parse(e, by.get(e.entity_id))), skipped: 0 };
  }
  async read() {
    return new Map((await this.req('/states')).filter((e) => e.entity_id.startsWith('light.')).map((e) => { const l = this.parse(e); return [l.key, { state: l.state, online: l.online }]; }));
  }
  async apply(items, secs) {
    return each(items, 4, ({ light, patch }) => attempt(light, async () => {
      const b = { entity_id: light.id };
      if (light.caps.fade && secs) b.transition = secs;
      if (patch.on === false) return void await this.req('/services/light/turn_off', b);
      if ('bri' in patch) b.brightness_pct = clamp(Math.round(patch.bri), 1, 100);
      if (patch.mode === 'color') b.hs_color = [+(((patch.h % 360) + 360) % 360).toFixed(1), +(patch.s * 100).toFixed(1)];
      if (patch.mode === 'white') b.color_temp_kelvin = Math.round(patch.k);
      await this.req('/services/light/turn_on', b);
    }));
  }
}

export const ADAPTERS = { lifx: Lifx, govee: Govee, hue: Hue, tuya: Tuya, ha: HomeAssistant };
