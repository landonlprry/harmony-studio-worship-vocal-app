import { ADAPTERS, Hue, detectRelay, relay } from './adapters.js';
import { hsvToRgb, stateRgb } from './color.js';
import { Engine } from './engine.js';
import { SYSTEMS } from './systems.js';

const $ = (s, r = document) => r.querySelector(s);
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const load = (k, d) => { try { return JSON.parse(localStorage.getItem('hl.' + k)) ?? d; } catch { return d; } };
const save = (k, v) => { try { v == null ? localStorage.removeItem('hl.' + k) : localStorage.setItem('hl.' + k, JSON.stringify(v)); return true; } catch { return false; } };

const creds = load('creds', {});
const conn = {}; // provider -> { status: 'connecting'|'connected'|'error', msg, skipped, at }
const draft = {};
let view = 'lights', openLight = null, openSystem = null, hueScan = null, toastTimer, wake, busy = false;
let chosen = null; // Set of keys for effects; null = every ready light
const fx = { kind: 'rainbow', lap: 60, spread: true, every: 10, to: 5, mins: 5, thenOff: false, delay: 60, action: 'off', h: 300, ...load('fx', {}) };

const engine = new Engine({ snapshots: load('snapshots', {}), saveSnapshots: (s) => save('snapshots', s), onChange: () => render(true) });
engine.approved = new Set(load('approved', []));

const SPEED = [[30, 'Fast'], [60, '1 min'], [180, '3 min'], [600, '10 min']];
const MINS = [[0.5, '30 sec'], [1, '1 min'], [5, '5 min'], [15, '15 min'], [30, '30 min'], [60, '1 hour']];
const DELAYS = [[10, '10 sec'], [60, '1 min'], [300, '5 min'], [900, '15 min'], [1800, '30 min'], [3600, '1 hour']];
const EVERY = [[8, '8 sec'], [15, '15 sec'], [30, '30 sec'], [60, '1 min']];
const PRANKS = [['off', 'Lights out'], ['on', 'Lights on'], ['parade', 'Off one by one'], ['color', 'Turn one color'], ['random', 'Random colors'], ['rainbow', 'Rainbow'], ['dim', 'Slow dim']];

// ------------------------------------------------------------ helpers
const lights = () => [...engine.lights.values()].sort((a, b) => a.name.localeCompare(b.name));
const ready = () => lights().filter((l) => engine.usable(l) && l.online !== false);
const picked = () => ready().filter((l) => !chosen || chosen.has(l.key));
const css = (rgb) => `rgb(${rgb.join(' ')})`;
const count = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
function toast(msg, bad) {
  const t = $('#toast');
  t.textContent = msg; t.className = bad ? 'show bad' : 'show';
  clearTimeout(toastTimer); toastTimer = setTimeout(() => { t.className = ''; }, bad ? 6500 : 3000);
}
const statusOf = (l) => !l.identified ? ['Not identified', 'bad'] : l.online === false ? ['Offline', 'bad'] : l.online ? ['Online', 'good'] : ['Status not reported', ''];
const capsOf = (l) => [l.caps.power && 'On/off', l.caps.dim && 'Dimming', l.caps.color && 'Color', l.caps.ct && `White ${l.caps.ct[0]}–${l.caps.ct[1]} K`, l.caps.fade && 'Built-in smooth fades'].filter(Boolean);

async function act(items, opts) {
  try {
    const rs = await engine.send(items, opts);
    const bad = rs.filter((r) => !r.ok);
    if (bad.length) toast(rs.length > 1 ? `${bad.length} of ${rs.length} lights didn’t respond. ${bad[0].error}` : bad[0].error, true);
  } catch (e) { fault(e); }
  render();
}
function fault(e) { toast(e.message, true); }

// ------------------------------------------------------------ connections
async function connect(id, cred, { remember = true } = {}) {
  conn[id] = { status: 'connecting', msg: 'Contacting…' }; render();
  const persist = () => { if (remember) { creds[id] = cred; if (!save('creds', creds)) toast('Safari didn’t let the app save this sign-in.', true); } };
  try {
    const a = new ADAPTERS[id](cred, persist);
    const { lights: found, skipped } = await a.connect();
    engine.setConnection(id, a, found);
    conn[id] = { status: 'connected', skipped, at: Date.now() };
    persist();
    for (const k of Object.keys(draft)) if (k.startsWith(id + '-')) delete draft[k];
    render();
    return true;
  } catch (e) {
    engine.setConnection(id, null, []);
    conn[id] = { status: 'error', msg: e.message }; render();
    return false;
  }
}
function disconnect(id) {
  if (engine.job?.active) return toast('Stop what’s running first.', true);
  delete creds[id]; save('creds', creds); delete conn[id];
  engine.setConnection(id, null, []);
  toast('Disconnected. The sign-in was deleted from this iPhone.');
}
const refreshAll = () => Promise.all(Object.keys(conn).filter((id) => conn[id].status === 'connected').map(async (id) => {
  const a = engine.conns.get(id);
  try { const r = await a.connect(); if (!engine.job?.active) engine.setConnection(id, a, r.lights); conn[id].at = Date.now(); }
  catch (e) { conn[id] = { status: 'error', msg: e.message }; engine.setConnection(id, null, []); }
})).then(() => render());

const callback = () => location.origin + location.pathname;
async function finishHue() {
  const q = new URLSearchParams(location.search);
  if (!q.has('state')) return;
  history.replaceState(null, '', location.pathname);
  const p = load('huePending'); save('huePending', null);
  view = 'setup'; openSystem = 'hue';
  if (!p || p.state !== q.get('state') || Date.now() - p.at > 15 * 60000) { conn.hue = { status: 'error', msg: 'That approval didn’t match a request from this app. Start again below.' }; return; }
  if (!q.get('code')) { conn.hue = { status: 'error', msg: 'Philips Hue access wasn’t approved.' }; return; }
  conn.hue = { status: 'connecting', msg: 'Finishing sign-in…' }; render();
  try { await connect('hue', await Hue.pair({ clientId: p.clientId, secret: p.secret }, q.get('code')), p); }
  catch (e) { conn.hue = { status: 'error', msg: e.message }; }
}

// ------------------------------------------------------------ views
function lightCard(l) {
  const s = l.state, off = s.on === false, open = openLight === l.key;
  const rgb = stateRgb(s), [st, cls] = statusOf(l), dead = l.online === false;
  const id = esc(l.key);
  return `<article class="light ${off ? 'off' : ''} ${dead ? 'dead' : ''}" style="--c:${css(rgb)};--b:${(s.bri ?? 100) / 100}">
    <div class="row">
      <button class="who" data-act="open" data-k="${id}" aria-expanded="${open}">
        <b>${esc(l.name)}</b><small>${esc(l.model.startsWith(l.maker) ? l.model : `${l.maker} ${l.model}`)}</small><small class="${cls}">${st}${s.on == null ? '' : off ? ', off' : `, on${s.bri == null ? '' : ` at ${s.bri}%`}`}</small>
      </button>
      <button class="sw" role="switch" aria-checked="${!off}" aria-label="${esc(l.name)} power" data-act="power" data-k="${id}" ${dead ? 'disabled' : ''}></button>
    </div>
    ${l.caps.dim ? `<input type="range" class="bri" id="b-${id}" data-in="bri" data-k="${id}" min="1" max="100" value="${s.bri ?? 100}" style="--v:${s.bri ?? 100}%" aria-label="${esc(l.name)} brightness" ${dead ? 'disabled' : ''}>` : ''}
    ${l.error ? `<p class="err">${esc(l.error)}</p>` : ''}
    ${open ? detail(l) : ''}
  </article>`;
}
function detail(l) {
  const id = esc(l.key), s = l.state, dis = l.online === false ? 'disabled' : '';
  return `<div class="detail">
    ${l.caps.color ? `<div class="pad" data-pad="${id}" tabindex="0" role="slider" aria-label="Color. Left and right change hue, up and down change strength." aria-valuemin="0" aria-valuemax="360" aria-valuenow="${Math.round(s.h ?? 0)}" aria-valuetext="Hue ${Math.round(s.h ?? 0)}, strength ${Math.round((s.s ?? 0) * 100)}%"><i style="left:${(s.h ?? 0) / 3.6}%;top:${100 - (s.mode === 'color' ? s.s ?? 0 : 0) * 100}%;background:${css(hsvToRgb(s.h ?? 0, s.mode === 'color' ? s.s ?? 0 : 0))}"></i></div>
    <div class="sws">${[[0, 1, 'Red'], [28, 1, 'Orange'], [52, 0.95, 'Yellow'], [130, 1, 'Green'], [185, 1, 'Teal'], [230, 1, 'Blue'], [275, 0.9, 'Violet'], [325, 0.85, 'Pink']].map(([h, a, n]) => `<button aria-label="${n}" data-act="sw" data-k="${id}" data-h="${h}" data-s="${a}" style="background:${css(hsvToRgb(h, a))}" ${dis}></button>`).join('')}</div>` : ''}
    ${l.caps.ct ? `<label class="lab" for="t-${id}">White, warm to cool</label><input type="range" class="ct" id="t-${id}" data-in="ct" data-k="${id}" min="${l.caps.ct[0]}" max="${l.caps.ct[1]}" step="50" value="${s.k ?? 2900}" ${dis}>` : ''}
    <p class="caps">${capsOf(l).join(' · ')}</p>
    ${engine.snapshots[l.key] ? `<button class="quiet" data-act="restore1" data-k="${id}">Restore this light</button>` : ''}
  </div>`;
}
function lightsView() {
  const list = lights().filter((l) => engine.approved.has(l.key) && l.identified);
  const live = Object.values(conn);
  if (!list.length) {
    const waiting = lights().length;
    return `<h1>Lights</h1><section class="empty"><div class="lamp" aria-hidden="true"></div>
      <h2>${waiting ? `${count(waiting, 'light')} found` : live.some((c) => c.status === 'connecting') ? 'Connecting…' : 'No lights connected'}</h2>
      <p>${waiting ? 'Choose which ones this app may control.' : 'Connect a system you own. Lights show up here only after their maker confirms them.'}</p>
      <button class="main" data-act="tab" data-v="setup">${waiting ? 'Choose lights' : 'Connect lights'}</button></section>`;
  }
  const r = ready(), anyOn = r.some((l) => l.state.on);
  return `<header class="top"><h1>Lights</h1><button class="quiet" data-act="refresh">${busy ? 'Refreshing…' : 'Refresh'}</button></header>
    ${r.length > 1 ? `<div class="all"><span>${count(r.length, 'light')}</span><button data-act="allon">All on</button><button data-act="alloff" ${anyOn ? '' : 'disabled'}>All off</button></div>` : ''}
    ${list.map(lightCard).join('')}`;
}
const chips = (name, opts, cur) => `<div class="chips" role="group">${opts.map(([v, t]) => `<button aria-pressed="${v === cur}" data-act="fx" data-n="${name}" data-v="${v}">${t}</button>`).join('')}</div>`;
function effectNotes(ls) {
  const names = [...new Set(ls.filter((l) => !engine.conns.get(l.provider).maxFade || !l.caps.fade).map((l) => engine.conns.get(l.provider).name))];
  const k = fx.kind === 'prank' ? fx.action : fx.kind, out = [];
  if (names.length && k === 'rainbow') out.push(`${names.join(' and ')} can’t fade by itself, so its colors move in small steps${ls.some((l) => ['govee', 'tuya'].includes(l.provider)) ? ' every 10 seconds and a full lap takes at least 4 minutes' : ''}.`);
  if (names.length && k === 'dim') out.push(`${names.join(' and ')} dims in small steps.`);
  if (['rainbow', 'random'].includes(k) && ls.some((l) => l.provider === 'tuya')) out.push('Long effects use up Tuya’s monthly free calls.');
  if (['rainbow', 'random'].includes(k) && ls.some((l) => !l.caps.color)) out.push('Lights without color will be left alone.');
  if (fx.kind === 'dim' && !names.length && !fx.thenOff && ls.length && ls.every((l) => l.provider !== 'ha')) out.push('These lights run the fade themselves, so it continues if you lock your iPhone.');
  else out.push('Keep this app open. iPhone pauses web apps when the screen locks or you switch away. The app keeps the screen on while it runs.');
  return out.map((t) => `<p class="note">${t}</p>`).join('');
}
function effectsView() {
  const r = ready(), p = picked();
  if (!r.length) return `<h1>Effects</h1><section class="empty"><div class="lamp" aria-hidden="true"></div><h2>Effects need a light</h2><p>Connect and approve at least one light that’s online.</p><button class="main" data-act="tab" data-v="setup">Connect lights</button></section>`;
  const k = fx.kind, on = engine.job?.active;
  const color = `<label class="lab" for="fxh">Color</label><input type="range" id="fxh" class="hue" data-in="fxh" min="0" max="359" value="${fx.h}" style="--t:hsl(${fx.h} 100% 50%)">`;
  return `<h1>Effects</h1>
    ${chips('kind', [['rainbow', 'Rainbow'], ['random', 'Random'], ['dim', 'Dim'], ['prank', 'Prank']], k)}
    <section class="panel ${k}">
      ${k === 'rainbow' ? `<p>Glides through every color.</p><span class="lab">One full lap</span>${chips('lap', SPEED, fx.lap)}<label class="check"><input type="checkbox" data-in="spread" id="spread" ${fx.spread ? 'checked' : ''}> Spread the rainbow across lights</label>` : ''}
      ${k === 'random' ? `<p>Fades each light to a new surprise color.</p><span class="lab">New color every</span>${chips('every', EVERY, fx.every)}` : ''}
      ${k === 'dim' ? `<p>Lowers brightness so slowly it’s easy to miss.</p><label class="lab" for="to">Down to <output>${fx.to}%</output></label><input type="range" id="to" data-in="to" class="bri" min="1" max="100" value="${fx.to}" style="--v:${fx.to}%"><span class="lab">Over</span>${chips('mins', MINS, fx.mins)}<label class="check"><input type="checkbox" data-in="thenOff" id="thenOff" ${fx.thenOff ? 'checked' : ''}> Turn off at the end</label>` : ''}
      ${k === 'prank' ? `<p>Arm it, act natural, and wait.</p><span class="lab">What happens</span>${chips('action', PRANKS, fx.action)}${fx.action === 'color' ? color : ''}<span class="lab">After</span>${chips('delay', DELAYS, fx.delay)}` : ''}
    </section>
    <span class="lab">Lights</span>
    <div class="chips">${r.map((l) => `<button aria-pressed="${!chosen || chosen.has(l.key)}" data-act="pick" data-k="${esc(l.key)}">${esc(l.name)}</button>`).join('')}</div>
    <button class="main" data-act="go" ${on || !p.length ? 'disabled' : ''}>${on ? 'Something is running' : !p.length ? 'Pick a light' : k === 'prank' ? `Arm prank on ${count(p.length, 'light')}` : `Start on ${count(p.length, 'light')}`}</button>
    ${effectNotes(p)}`;
}
function verdict(s) {
  const c = conn[s.id];
  if (c?.status === 'connected') return ['Connected', 'good'];
  if (c?.status === 'connecting') return ['Connecting…', ''];
  if (c?.status === 'error') return ['Not connected', 'bad'];
  if (s.reach === 'local') return ['Not from a browser', 'mute'];
  if (s.reach === 'server') return ['Needs a home server', 'mute'];
  if (s.reach === 'relay' && !relay.available && !s.softRelay) return ['Needs the relay', 'mute'];
  return ['Ready to connect', ''];
}
function foundLight(l) {
  const [st, cls] = statusOf(l), id = esc(l.key);
  return `<li><div><b>${esc(l.name)}</b><small>${esc(l.maker) || 'Unknown maker'}, ${esc(l.model) || 'unknown model'}</small><small class="${cls}">${st}</small><small>${capsOf(l).join(' · ')}</small>
    ${l.identified ? '' : '<small>This app won’t control a light it can’t identify.</small>'}</div>
    <button class="sw" role="switch" aria-checked="${engine.approved.has(l.key) && l.identified}" aria-label="Allow control of ${esc(l.name)}" data-act="approve" data-k="${id}" ${l.identified ? '' : 'disabled'}></button></li>`;
}
function systemBody(s) {
  const c = conn[s.id];
  if (c?.status === 'connected') {
    const ls = lights().filter((l) => l.provider === s.id);
    return `<p>${ls.length ? 'Turn on the lights this app may control.' : `${s.name} accepted the sign-in but reported no lights on this account.`}${c.skipped ? ` ${count(c.skipped, 'other device')} ignored because ${c.skipped === 1 ? 'it isn’t a supported light' : 'they aren’t supported lights'}.` : ''}</p>
      <ul>${ls.map(foundLight).join('')}</ul>
      <div class="pair">${ls.length > 1 ? `<button class="quiet" data-act="approveall" data-s="${s.id}">Allow all</button>` : ''}<button class="quiet danger" data-act="disconnect" data-s="${s.id}">Disconnect</button></div>`;
  }
  if (!s.connect) return `<p>${s.why}</p><p class="alt"><b>Free alternative</b> ${s.instead}</p>`;
  const blocked = s.reach === 'relay' && !relay.available && !s.softRelay;
  return `<p>${s.why}</p>
    ${c?.status === 'error' ? `<p class="err" role="alert">${esc(c.msg)}</p>` : ''}
    ${s.id === 'hue' ? `<button class="quiet" data-act="huescan">Look for a Hue Bridge on this Wi-Fi</button>${hueScan ? `<p class="note">${esc(hueScan)}</p>` : ''}` : ''}
    ${blocked ? '<p class="alt"><b>Relay not found</b> This copy of the app is on a plain web host. Host it on your own free Cloudflare account to connect this system; the setup guide has the steps.</p>' : `
    ${s.softRelay && !relay.available ? '<p class="note">No relay found, so this will call Govee directly. It may be refused.</p>' : ''}
    <ol>${s.steps.map((t) => `<li>${t}</li>`).join('')}</ol>
    <form data-s="${s.id}" autocomplete="off">${s.fields.map((f) => { const id = `${s.id}-${f.id}`; return `<label class="lab" for="${id}">${f.label}</label>${f.options ? `<select id="${id}" name="${f.id}">${f.options.map(([v, t]) => `<option value="${v}" ${draft[id] === v ? 'selected' : ''}>${t}</option>`).join('')}</select>` : `<input id="${id}" name="${f.id}" type="${f.secret ? 'password' : 'text'}" value="${esc(draft[id])}" placeholder="${f.placeholder || ''}" required autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false">`}`; }).join('')}
      <label class="check"><input type="checkbox" id="${s.id}-keep" ${draft[s.id + '-keep'] === false ? '' : 'checked'}> Remember on this iPhone</label>
      <button class="main" ${c?.status === 'connecting' ? 'disabled' : ''}>${c?.status === 'connecting' ? esc(c.msg) : s.submit || `Connect ${s.name}`}</button></form>`}`;
}
function setupView() {
  const group = (title, note, list) => `<h2>${title}</h2>${note ? `<p class="sub">${note}</p>` : ''}<div class="systems">${list.map((s) => {
    const [t, c] = verdict(s), open = openSystem === s.id;
    return `<section class="${open ? 'open' : ''}"><button class="sys" data-act="system" data-s="${s.id}" aria-expanded="${open}"><b>${s.name}</b><small class="${c}">${t}</small></button>${open ? `<div class="body">${systemBody(s)}</div>` : ''}</section>`;
  }).join('')}</div>`;
  const by = (...r) => SYSTEMS.filter((s) => r.includes(s.reach));
  return `<h1>Connect lights</h1><p class="sub">You sign in, the maker lists your lights, and you choose which ones this app may touch.</p>
    ${group('Works on your iPhone', relay.available ? 'Relay found.' : '', by('web', 'relay'))}
    ${group('Can’t work from Safari', 'These speak only over your home network, which web pages can’t reach. Tap for a free alternative.', by('local'))}
    ${group('With a home server', '', by('server'))}
    <p class="note">Sign-ins are saved in this app’s storage on your iPhone, readable by anyone who can unlock it. The relay passes them to the light’s maker and stores nothing.</p>`;
}

function jobBar() {
  const j = engine.job, saved = Object.keys(engine.snapshots).length;
  if (!j?.active && !saved) return '';
  const left = j?.active && j.due ? Math.max(0, Math.ceil((j.due - Date.now()) / 1000)) : null;
  const clock = left == null ? '' : `${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')}`;
  return `<div class="bar ${j?.failed && !j.active ? 'failed' : ''}"><div><b>${j ? esc(j.label) : 'Lights changed'}${clock ? ` in <span id="clock">${clock}</span>` : ''}</b><small>${j ? esc(j.status) : `Original settings saved for ${count(saved, 'light')}.`}</small></div>
    <div class="acts">${j?.active ? '<button data-act="stop">Stop</button>' : '<button data-act="keep">Keep</button>'}<button class="stop" data-act="restore">${j?.active ? 'Stop and restore' : 'Restore'}</button></div></div>`;
}

let dragging = false, pending = false;
// background: the change came from a light, not a tap, so don't disturb someone typing
function render(background = false) {
  if (dragging) { pending = true; return; }
  const f = document.activeElement, typing = background === true && f?.closest?.('form'), fid = f?.id || null, sel = f?.selectionStart ?? null;
  const pad = f?.dataset?.pad;
  if (!typing) $('#view').innerHTML = { lights: lightsView, effects: effectsView, setup: setupView }[view]();
  $('#job').innerHTML = jobBar();
  document.querySelectorAll('nav button').forEach((b) => b.setAttribute('aria-current', b.dataset.v === view ? 'page' : 'false'));
  if ($('#cb')) $('#cb').textContent = callback();
  if ($('#origin')) $('#origin').textContent = location.origin;
  const back = pad ? document.querySelector(`[data-pad="${CSS.escape(pad)}"]`) : fid && document.getElementById(fid);
  if (back && back !== document.activeElement) { back.focus({ preventScroll: true }); try { if (sel != null) back.setSelectionRange(sel, sel); } catch { /* not a text field */ } }
  document.body.classList.toggle('hasbar', !!$('#job').innerHTML);
  keepAwake();
}
async function keepAwake() {
  const want = !!engine.job?.active && document.visibilityState === 'visible';
  if (want && !wake) {
    wake = 'asking';
    try { const w = await navigator.wakeLock.request('screen'); w.addEventListener('release', () => { wake = null; }); wake = w; if (!engine.job?.active) w.release(); }
    catch { wake = null; if (!keepAwake.told) { keepAwake.told = true; toast('This iPhone won’t let the app keep the screen on. Set Auto-Lock to Never while it runs.', true); } }
  } else if (!want && wake?.release) wake.release();
}

// ------------------------------------------------------------ actions
const L = (el) => engine.lights.get(el.dataset.k);
const turnOn = (l) => (l.state.on === false ? { on: true } : {});
const ACTS = {
  tab: (el) => { view = el.dataset.v; scrollTo(0, 0); },
  open: (el) => { openLight = openLight === el.dataset.k ? null : el.dataset.k; },
  power: (el) => act([{ light: L(el), patch: { on: L(el).state.on === false } }]),
  allon: () => act(ready().map((light) => ({ light, patch: { on: true } })), { secs: 1 }),
  alloff: () => act(ready().map((light) => ({ light, patch: { on: false } })), { secs: 1 }),
  sw: (el) => act([{ light: L(el), patch: { ...turnOn(L(el)), mode: 'color', h: +el.dataset.h, s: +el.dataset.s } }]),
  refresh: async () => { busy = true; render(); await refreshAll(); busy = false; },
  system: (el) => { openSystem = openSystem === el.dataset.s ? null : el.dataset.s; },
  approve: (el) => {
    const k = el.dataset.k;
    if (engine.approved.has(k)) {
      if (engine.job?.active && engine.job.keys.includes(k)) return toast('Stop what’s running first.', true);
      engine.approved.delete(k);
    } else if (L(el)?.identified) engine.approved.add(k);
    save('approved', [...engine.approved]);
  },
  approveall: (el) => { for (const l of lights()) if (l.provider === el.dataset.s && l.identified) engine.approved.add(l.key); save('approved', [...engine.approved]); },
  disconnect: (el) => disconnect(el.dataset.s),
  copycb: async () => { try { await navigator.clipboard.writeText(callback()); toast('Copied.'); } catch { toast('Couldn’t copy. Press and hold the address instead.', true); } },
  huescan: async () => {
    hueScan = 'Asking Philips’ discovery service…'; render();
    try {
      const r = await fetch('https://discovery.meethue.com/', { credentials: 'omit', signal: AbortSignal.timeout(15000) });
      if (r.status === 429) hueScan = 'Philips limits how often this can be used. Try again in 15 minutes.';
      else {
        const l = await r.json();
        hueScan = !r.ok || !Array.isArray(l) ? 'Philips’ discovery service returned an error.' : l.length ? `Found ${count(l.length, 'Hue Bridge')}: ${l.map((b) => `…${String(b.id).slice(-6)} at ${b.internalipaddress}`).join(', ')}. It isn’t connected yet; finish the steps below.` : 'Philips reports no Hue Bridge on this internet connection. Turn off cellular data or a VPN and try again.';
      }
    } catch { hueScan = 'Couldn’t reach Philips’ discovery service from this browser.'; }
  },
  fx: (el) => { const { n, v } = el.dataset; fx[n] = typeof fx[n] === 'number' ? +v : v; save('fx', fx); },
  pick: (el) => { chosen ??= new Set(ready().map((l) => l.key)); chosen.has(el.dataset.k) ? chosen.delete(el.dataset.k) : chosen.add(el.dataset.k); },
  go: () => {
    const ls = picked(), o = { ...fx, secs: fx.mins * 60 };
    engine[fx.kind](ls, o).done.then(() => { const j = engine.job; if (j?.failed) toast(j.status, true); });
  },
  stop: async () => { const r = await engine.stopHere(); const b = r.filter((x) => !x.ok); if (b.length) toast(`Couldn’t hold every light: ${b[0].error}`, true); },
  keep: () => { engine.keepLook(); if (!engine.job?.active) engine.job = null; toast('Keeping the current look.'); },
  restore: () => doRestore(),
  restore1: (el) => doRestore([el.dataset.k]),
};
async function doRestore(keys) {
  toast('Restoring…');
  if (keys && engine.job?.active) return toast('Stop what’s running first.', true);
  const rs = await engine.restore(keys), bad = rs.filter((r) => !r.ok);
  if (bad.length) toast(`${bad[0].name || 'A light'} wasn’t restored: ${bad[0].error} Its settings are still saved, so you can try again.`, true);
  else { if (!keys) engine.job = null; toast(rs.length ? `${count(rs.length, 'light')} restored.` : 'Nothing to restore.'); }
}
document.addEventListener('click', async (e) => {
  const el = e.target.closest('[data-act]');
  if (!el || el.disabled) return;
  try { await ACTS[el.dataset.act](el); } catch (err) { fault(err); }
  render();
});
document.addEventListener('submit', async (e) => {
  e.preventDefault();
  const id = e.target.dataset.s, cred = Object.fromEntries([...new FormData(e.target)].map(([k, v]) => [k, v.trim()]));
  const remember = $(`#${id}-keep`).checked;
  if (id === 'ha') {
    let u; try { u = new URL(cred.url); } catch { /* reported below */ }
    if (u?.protocol !== 'https:') { conn.ha = { status: 'error', msg: 'Enter the full https:// address. Safari blocks plain http from a secure page.' }; return render(); }
    cred.url = u.origin;
  }
  if (id === 'hue') {
    const state = crypto.randomUUID();
    if (!save('huePending', { ...cred, state, remember, at: Date.now() })) return toast('Safari is blocking storage, which this sign-in needs. Turn off Private Browsing.', true);
    location.href = Hue.authorizeUrl(cred.clientId, state);
    return;
  }
  document.activeElement?.blur();
  if (await connect(id, cred, { remember })) toast('Connected. Now choose your lights.');
});

// sliders: move live on screen, send once on release
document.addEventListener('input', (e) => {
  const el = e.target, k = el.dataset.in;
  if (el.id && el.closest('form')) draft[el.id] = el.type === 'checkbox' ? el.checked : el.value;
  if (el.classList.contains('bri')) el.style.setProperty('--v', el.value + '%');
  if (k === 'to') $('label[for=to] output').textContent = el.value + '%';
  if (k === 'fxh') el.style.setProperty('--t', `hsl(${el.value} 100% 50%)`);
});
document.addEventListener('change', (e) => {
  const el = e.target, k = el.dataset.in, l = L(el);
  if (k === 'bri') act([{ light: l, patch: { ...turnOn(l), bri: +el.value } }]);
  if (k === 'ct') act([{ light: l, patch: { ...turnOn(l), mode: 'white', k: +el.value } }]);
  if (k === 'to') fx.to = +el.value;
  if (k === 'fxh') fx.h = +el.value;
  if (k === 'spread' || k === 'thenOff') fx[k] = el.checked;
  save('fx', fx);
  if (k) render();
});
const drop = () => { dragging = false; if (pending) { pending = false; render(); } };
document.addEventListener('pointerdown', (e) => {
  if (e.target.matches('input[type=range]')) { dragging = true; return; }
  const pad = e.target.closest('[data-pad]');
  if (!pad) return;
  const l = engine.lights.get(pad.dataset.pad);
  if (l.online === false) return;
  dragging = true; pad.setPointerCapture(e.pointerId);
  let h, s;
  const move = (ev) => {
    const r = pad.getBoundingClientRect(), x = Math.min(1, Math.max(0, (ev.clientX - r.left) / r.width)), y = Math.min(1, Math.max(0, (ev.clientY - r.top) / r.height));
    h = Math.min(359.9, x * 360); s = 1 - y;
    const i = pad.firstElementChild; i.style.left = x * 100 + '%'; i.style.top = y * 100 + '%'; i.style.background = css(hsvToRgb(h, s));
  };
  move(e);
  const end = (ev) => {
    pad.removeEventListener('pointermove', move); pad.removeEventListener('pointerup', end); pad.removeEventListener('pointercancel', end);
    drop();
    if (ev.type === 'pointerup') act([{ light: engine.lights.get(l.key), patch: { ...turnOn(l), mode: 'color', h, s } }]); else render();
  };
  pad.addEventListener('pointermove', move); pad.addEventListener('pointerup', end); pad.addEventListener('pointercancel', end);
});
for (const t of ['pointerup', 'pointercancel']) document.addEventListener(t, (e) => { if (!e.target.closest?.('[data-pad]')) setTimeout(drop, 0); });
let padTimer;
document.addEventListener('keydown', (e) => {
  const pad = e.target.closest?.('[data-pad]'), d = { ArrowLeft: [-10, 0], ArrowRight: [10, 0], ArrowUp: [0, 0.1], ArrowDown: [0, -0.1] }[e.key];
  if (!pad || !d) return;
  e.preventDefault();
  const l = engine.lights.get(pad.dataset.pad), n = pad._n ||= { h: l.state.h ?? 0, s: l.state.mode === 'color' ? l.state.s : 0 };
  n.h = (n.h + d[0] + 360) % 360; n.s = Math.min(1, Math.max(0, n.s + d[1]));
  const i = pad.firstElementChild; i.style.left = n.h / 3.6 + '%'; i.style.top = 100 - n.s * 100 + '%'; i.style.background = css(hsvToRgb(n.h, n.s));
  clearTimeout(padTimer); padTimer = setTimeout(() => act([{ light: l, patch: { ...turnOn(l), mode: 'color', ...n } }]), 500);
});

setInterval(() => {
  const j = engine.job, c = $('#clock');
  if (c && j?.due) { const s = Math.max(0, Math.ceil((j.due - Date.now()) / 1000)); c.textContent = `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; }
}, 500);
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible') return;
  keepAwake();
  const old = Object.values(conn).some((c) => c.at && Date.now() - c.at > 60000);
  if (old && !engine.job?.active) refreshAll();
});

render();
await detectRelay();
await finishHue();
if (!Object.keys(creds).length && !Object.keys(conn).length) view = 'lights';
render();
for (const [id, c] of Object.entries(creds)) if (ADAPTERS[id] && !conn[id]) connect(id, c);
