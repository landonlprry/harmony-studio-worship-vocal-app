import test from 'node:test';
import assert from 'node:assert/strict';
import worker from '../worker.js';
import { makeCloud } from './cloud.mjs';
import { ADAPTERS, Hue, relay } from '../public/js/adapters.js';
import { Engine, CALM_GAP } from '../public/js/engine.js';
import { hsvToRgb, rgbToXy, xyToHsv } from '../public/js/color.js';

// The worker calls global fetch for upstream; the app calls it with relative relay URLs. One stub serves both.
function setup() {
  const cloud = makeCloud();
  relay.available = true;
  globalThis.fetch = async (url, o = {}) => String(url).startsWith('/relay/')
    ? worker.fetch(new Request('https://app.test' + url, { method: o.method, headers: { ...o.headers, 'sec-fetch-site': 'same-origin' }, body: o.body }), {})
    : cloud.fetch(url, o);
  // virtual clock: waits complete at once but time moves, so pacing can be measured
  let t = 1e6;
  const clock = { now: () => t, wait: async (ms, signal) => { signal?.throwIfAborted(); t += Math.max(0, ms); await new Promise((r) => setImmediate(r)); signal?.throwIfAborted(); }, jump: (ms) => { t += ms; } };
  const engine = new Engine({ now: clock.now, wait: clock.wait });
  const join = async (id, cred) => {
    const a = new ADAPTERS[id](cred); const r = await a.connect();
    for (const k of Object.keys(a)) if (a[k]?.take) a[k].take = async () => {};
    engine.setConnection(id, a, r.lights);
    for (const l of r.lights) engine.approved.add(l.key);
    return { a, ...r };
  };
  return { cloud, engine, clock, join };
}
const CRED = { lifx: { token: 'good' }, govee: { key: 'good' }, tuya: { id: 'cid', secret: 'sec', host: 'openapi.tuyaus.com' } };
const hueCred = () => Hue.pair({ clientId: 'cid', secret: 'sec' }, 'code');
const writes = (c) => c.log.filter((x) => x.m === 'PUT' || /control|commands/.test(x.path));

test('every system lists real details and ignores non-lights', async () => {
  const s = setup();
  const x = await s.join('lifx', CRED.lifx); assert.equal(x.lights[0].model, 'LIFX Color'); assert.equal(x.lights[0].state.bri, 60);
  const g = await s.join('govee', CRED.govee); assert.equal(g.skipped, 1); assert.equal(g.lights[0].model, 'H6008'); assert.equal(g.lights[0].online, true);
  const h = await s.join('hue', await hueCred()); assert.match(h.lights[0].model, /LCA001/); assert.equal(h.lights[0].online, true);
  const t = await s.join('tuya', CRED.tuya); assert.equal(t.skipped, 1); assert.equal(t.lights[0].caps.color, true);
});
test('a wrong key never yields a connection', async () => {
  setup();
  await assert.rejects(new ADAPTERS.lifx({ token: 'bad' }).connect(), /rejected/);
  await assert.rejects(new ADAPTERS.govee({ key: 'bad' }).connect(), /rejected/);
  await assert.rejects(new ADAPTERS.tuya({ ...CRED.tuya, secret: 'no' }).connect(), /refused access/);
  await assert.rejects(Hue.pair({ clientId: 'cid', secret: 'no' }, 'code'), /rejected/);
});
test('unidentified or unapproved lights get no commands', async () => {
  const s = setup(); await s.join('lifx', CRED.lifx);
  await assert.rejects(s.engine.send([{ light: s.engine.lights.get('lifx:d9'), patch: { on: false } }]), /isn’t identified/);
  s.engine.approved.clear();
  await assert.rejects(s.engine.send([{ light: s.engine.lights.get('lifx:d1'), patch: { on: false } }]), /approved/);
  assert.equal(writes(s.cloud).length, 0);
});
test('failures are reported, not hidden, and state is unchanged', async () => {
  const s = setup(); await s.join('lifx', CRED.lifx); await s.join('govee', CRED.govee);
  s.cloud.offline.add('d1');
  const l = s.engine.lights.get('lifx:d1');
  const [r] = await s.engine.send([{ light: l, patch: { on: false } }]);
  assert.equal(r.ok, false); assert.equal(l.state.on, true); assert.equal(l.online, false);
  s.cloud.govRefuse = true;
  const g = s.engine.lights.get('govee:AA:BB');
  const [q] = await s.engine.send([{ light: g, patch: { on: false } }]);
  assert.equal(q.ok, false); assert.match(q.error, /device busy/); assert.equal(g.state.on, true);
});
test('restore returns every system to its exact original settings', async () => {
  const s = setup();
  await s.join('lifx', CRED.lifx); await s.join('govee', CRED.govee); await s.join('tuya', CRED.tuya); await s.join('hue', await hueCred());
  const pic = () => JSON.stringify([s.cloud.lifx.map((l) => ({ ...l, color: l.color.saturation ? l.color : { ...l.color, hue: 'n/a for white' } })), s.cloud.gov, s.cloud.hue.on, s.cloud.hue.color, s.cloud.tuya.map((x) => [x.code, x.value]).filter(([c]) => c !== 'colour_data_v2')]);
  const before = pic(), all = [...s.engine.lights.values()].filter((l) => l.identified);
  await s.engine.send(all.map((light) => ({ light, patch: { on: true, mode: 'color', h: 120, s: 1, bri: 90 } })));
  s.clock.jump(2000);
  await s.engine.send(all.map((light) => ({ light, patch: { bri: 15 } })));
  assert.notEqual(pic(), before);
  const rs = await s.engine.restore();
  assert.deepEqual(rs.filter((r) => !r.ok), []);
  assert.equal(pic(), before);
  assert.equal(Math.round(s.cloud.hue.dimming.brightness), 73);
  assert.deepEqual(s.engine.snapshots, {});
});
test('a failed restore keeps the saved settings', async () => {
  const s = setup(); await s.join('lifx', CRED.lifx);
  await s.engine.send([{ light: s.engine.lights.get('lifx:d1'), patch: { bri: 5 } }]);
  s.cloud.offline.add('d1');
  assert.equal((await s.engine.restore())[0].ok, false);
  assert.ok(s.engine.snapshots['lifx:d1']);
  s.cloud.offline.clear();
  assert.equal((await s.engine.restore())[0].ok, true);
  assert.equal(s.cloud.lifx[0].brightness, 0.6);
});
for (const [name, opt] of [['rainbow', { lap: 1 }], ['random', { every: 0 }]]) {
  test(`${name} never strobes, even with hostile settings`, async () => {
    const s = setup(); await s.join('lifx', CRED.lifx); await s.join('govee', CRED.govee);
    const times = {}, hues = [];
    for (const a of s.engine.conns.values()) { const f = a.apply.bind(a); a.apply = (items, secs) => { for (const i of items) { (times[i.light.key] ||= []).push(s.clock.now()); if (i.light.key === 'lifx:d1') hues.push(i.patch.h); } return f(items, secs); }; }
    const job = s.engine[name]([...s.engine.lights.values()].filter((l) => l.identified), opt);
    while ((times['govee:AA:BB']?.length || 0) < 12) await new Promise((r) => setImmediate(r));
    await s.engine.stop(); assert.equal(job.status, 'Stopped.');
    const t = times['lifx:d1'];
    for (let i = 1; i < t.length; i++) assert.ok(t[i] - t[i - 1] >= CALM_GAP);
    if (name === 'rainbow') for (let i = 1; i < hues.length; i++) assert.ok((hues[i] - hues[i - 1] + 360) % 360 <= 45);
    const n = writes(s.cloud).length;
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(writes(s.cloud).length, n, 'nothing is sent after stop');
  });
}
test('dimming reaches the target: one long fade for LIFX, small steps for Govee', async () => {
  const s = setup(); await s.join('lifx', CRED.lifx); await s.join('govee', CRED.govee);
  const job = s.engine.dim(['lifx:d1', 'lifx:d3', 'govee:AA:BB'].map((k) => s.engine.lights.get(k)), { to: 5, secs: 300, thenOff: false });
  await job.done; assert.equal(job.failed, undefined, job.status);
  assert.equal(s.cloud.lifx[0].brightness, 0.05); assert.equal(s.cloud.gov.brightness, 5);
  assert.equal(s.cloud.lifx[2].brightness, 0.6, 'a light that is off is left alone');
  assert.equal(writes(s.cloud).filter((x) => x.host.includes('lifx')).length, 1);
  assert.ok(writes(s.cloud).filter((x) => x.host.includes('govee')).length >= 25);
});
test('prank waits, fires, and restores', async () => {
  const s = setup(); await s.join('lifx', CRED.lifx);
  const t0 = s.clock.now(), ls = [s.engine.lights.get('lifx:d1'), s.engine.lights.get('lifx:d2')];
  const job = s.engine.prank(ls, { delay: 60, action: 'parade' });
  await job.done; assert.match(job.status, /2 of 2 lights confirmed off/);
  assert.ok(s.clock.now() - t0 >= 60000); assert.equal(s.cloud.lifx[0].power, 'off');
  await s.engine.restore(); assert.equal(s.cloud.lifx[1].power, 'on');
});
test('a prank that comes due while the phone sleeps is reported as missed', async () => {
  const s = setup(); await s.join('lifx', CRED.lifx);
  const job = s.engine.prank([s.engine.lights.get('lifx:d1')], { delay: 60, action: 'off' });
  await new Promise((r) => setImmediate(r)); s.clock.jump(600000);
  await job.done; assert.match(job.status, /Missed/); assert.equal(writes(s.cloud).length, 0);
});
test('Home Assistant: identified lights work, groups without a maker do not', async () => {
  const s = setup();
  await s.join('ha', { url: 'https://ha.test/', token: 'good' });
  const l = s.engine.lights.get('light.desk') || s.engine.lights.get('ha:light.desk');
  assert.equal(l.maker, 'WiZ'); assert.equal(s.engine.lights.get('ha:light.group').identified, false);
  await s.engine.send([{ light: l, patch: { mode: 'color', h: 120, s: 1 } }]);
  assert.deepEqual(s.cloud.ha.hs_color, [120, 100]);
  await s.engine.restore();
  assert.equal(s.cloud.ha.color_temp_kelvin, 3000); assert.equal(s.cloud.ha.brightness_pct, 50);
});
test('Hue refreshes an expired sign-in once', async () => {
  const s = setup(); const { a } = await s.join('hue', await hueCred());
  s.cloud.access = 'A50';
  await a.connect(); assert.equal(a.cred.access, 'A51');
});
test('the relay refuses other sites, hosts, paths and methods', async () => {
  const s = setup();
  const hit = async (p, headers = { 'sec-fetch-site': 'same-origin' }, method = 'GET') => (await worker.fetch(new Request('https://app.test' + p, { headers, method }), {})).status;
  assert.equal(await hit('/relay/health'), 200);
  assert.equal(await hit('/relay/health', {}), 403);
  assert.equal(await hit('/relay/health', { 'sec-fetch-site': 'cross-site' }), 403);
  assert.equal(await hit('/relay/health', { 'sec-fetch-site': 'same-origin', origin: 'https://evil.test' }), 403);
  for (const p of ['example.com/', '192.168.1.1/api', 'constructor/x', 'openapi.tuyaus.com/v1.0/devices/x/reset-factory', 'api.meethue.com/route/api/0/lights', 'openapi.api.govee.com/router/api/v1/user/devices', 'api.meethue.com/route/api/../../x']) assert.equal(await hit('/relay/' + p), 403, p);
  assert.equal(await hit('/relay/api.meethue.com/route/clip/v2/resource/light', undefined, 'DELETE'), 405);
  assert.equal(s.cloud.log.length, 0);
});
test('Hue colour conversion round-trips', () => {
  for (const h of [0, 60, 120, 200, 300]) { const { x, y } = rgbToXy(...hsvToRgb(h, 1)); assert.ok(Math.abs(xyToHsv(x, y).h - h) < 4 || h === 0, String(h)); }
});
