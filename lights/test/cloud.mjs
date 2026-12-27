// TEST ONLY: stand-ins for the makers' clouds, speaking their wire formats. Never shipped or loaded by the app.
import { createHmac, createHash } from 'node:crypto';

export function makeCloud() {
  const J = (b, status = 200) => new Response(JSON.stringify(b), { status, headers: { 'content-type': 'application/json' } });
  const c = {
    log: [], offline: new Set(), govRefuse: false, access: 'A1',
    lifx: [1, 2, 3].map((i) => ({ id: 'd' + i, label: ['Sofa lamp', 'Bookshelf', 'Hall'][i - 1], connected: true, power: i === 3 ? 'off' : 'on', color: { hue: i === 2 ? 210 : 0, saturation: i === 2 ? 0.8 : 0, kelvin: 2700 }, brightness: 0.6, group: { name: 'Lounge' }, product: { name: 'LIFX Color', company: 'LIFX', capabilities: { has_color: true, has_variable_color_temp: true, min_kelvin: 1500, max_kelvin: 9000 } } }))
      .concat({ id: 'd9', label: 'Mystery bulb', connected: true, power: 'on', color: { hue: 0, saturation: 0, kelvin: 2700 }, brightness: 1 }),
    gov: { powerSwitch: 1, brightness: 40, colorRgb: 0x3366ff, colorTemperatureK: 0 },
    hue: { on: { on: true }, dimming: { brightness: 72.5 }, color: { xy: { x: 0.2, y: 0.3 } }, color_temperature: { mirek: null, mirek_valid: false, mirek_schema: { mirek_minimum: 153, mirek_maximum: 500 } } },
    tuya: [{ code: 'switch_led', value: true }, { code: 'work_mode', value: 'scene' }, { code: 'bright_value_v2', value: 500 }, { code: 'temp_value_v2', value: 100 }, { code: 'colour_data_v2', value: '{"h":10,"s":1000,"v":1000}' }, { code: 'scene_data_v2', value: '{"scene_num":3}' }],
  };
  c.fetch = async (url, o = {}) => {
    const u = new URL(url), h = new Headers(o.headers), body = o.body || '', m = o.method || 'GET';
    c.log.push({ at: Date.now(), m, host: u.host, path: u.pathname, body });
    if (u.host === 'api.lifx.com') {
      if (h.get('authorization') !== 'Bearer good') return J({ error: 'Invalid token' }, 401);
      if (m === 'GET') return J(c.lifx);
      const b = JSON.parse(body);
      return J({ results: b.states.map((s) => {
        const l = c.lifx.find((x) => 'id:' + x.id === s.selector);
        if (c.offline.has(l.id)) return { id: l.id, label: l.label, status: 'offline' };
        if (s.power) l.power = s.power;
        if (s.brightness != null) l.brightness = s.brightness;
        for (const p of (s.color || '').split(' ').filter(Boolean)) { const [k, v] = p.split(':'); l.color[k] = +v; }
        return { id: l.id, label: l.label, status: 'ok' };
      }) }, 207);
    }
    if (u.host === 'ha.test') {
      if (h.get('authorization') !== 'Bearer good') return J({ message: 'no' }, 401);
      if (u.pathname === '/api/template') return J([{ id: 'light.desk', maker: 'WiZ', model: 'SHRGBC' }, { id: 'light.group', maker: null, model: null }]);
      if (u.pathname === '/api/states') return J([{ entity_id: 'sensor.x', state: '1' }, ...['desk', 'group'].map((n) => ({ entity_id: 'light.' + n, state: 'on', attributes: { friendly_name: n, brightness: 128, color_mode: 'color_temp', color_temp_kelvin: 3000, supported_color_modes: ['color_temp', 'rgbww'], supported_features: 32 } }))]);
      c.ha = JSON.parse(body); return J([]);
    }
    if (u.host === 'openapi.api.govee.com') {
      if (h.get('govee-api-key') !== 'good') return J({ code: 401, message: 'Unauthorized' }, 401);
      if (u.pathname.endsWith('/user/devices')) return J({ code: 200, data: [
        { sku: 'H6008', device: 'AA:BB', deviceName: 'Desk', type: 'devices.types.light', capabilities: [{ instance: 'powerSwitch' }, { instance: 'brightness', parameters: { range: { min: 1, max: 100 } } }, { instance: 'colorRgb' }, { instance: 'colorTemperatureK', parameters: { range: { min: 2700, max: 6500 } } }] },
        { sku: 'H7122', device: 'CC', deviceName: 'Purifier', type: 'devices.types.air_purifier', capabilities: [] }] });
      const { payload } = JSON.parse(body);
      if (u.pathname.endsWith('/state')) return J({ code: 200, payload: { capabilities: [{ instance: 'online', state: { value: true } }, ...Object.entries(c.gov).map(([instance, value]) => ({ instance, state: { value } }))] } });
      if (c.govRefuse) return J({ code: 200, capability: { state: { status: 'failure', errorMsg: 'device busy' } } });
      c.gov[payload.capability.instance] = payload.capability.value;
      if (payload.capability.instance === 'colorRgb') c.gov.colorTemperatureK = 0;
      return J({ code: 200, capability: { state: { status: 'success' } } });
    }
    if (u.host === 'api.meethue.com') {
      if (u.pathname === '/v2/oauth2/token') {
        if (h.get('authorization') !== 'Basic ' + btoa('cid:sec')) return J({}, 401);
        c.access = 'A' + (+c.access.slice(1) + 1);
        return J({ access_token: c.access, refresh_token: 'R' });
      }
      if (h.get('authorization') !== 'Bearer ' + c.access) return J({}, 401);
      if (u.pathname === '/route/api/0/config') { c.link = true; return J([{ success: {} }]); }
      if (u.pathname === '/route/api') return J(c.link ? [{ success: { username: 'U' } }] : [{ error: { description: 'link button not pressed' } }]);
      if (h.get('hue-application-key') !== 'U') return J({}, 403);
      const r = u.pathname.split('/resource/')[1];
      if (m === 'PUT') { const b = JSON.parse(body); delete b.dynamics; if (b.color) c.hue.color_temperature.mirek_valid = false; if (b.color_temperature) c.hue.color_temperature.mirek_valid = true; for (const k in b) Object.assign(c.hue[k], b[k]); return J({ errors: [], data: [{ rid: 'L1' }] }); }
      return J({ errors: [], data: { light: [{ id: 'L1', owner: { rid: 'D1' }, metadata: { name: 'Porch' }, ...c.hue }], device: [{ id: 'D1', product_data: { manufacturer_name: 'Signify Netherlands B.V.', product_name: 'Hue color lamp', model_id: 'LCA001' } }], zigbee_connectivity: [{ owner: { rid: 'D1' }, status: 'connected' }] }[r] });
    }
    if (u.host.startsWith('openapi') && u.host.includes('tuya')) {
      const t = h.get('t'), tok = h.get('access_token') || '';
      const content = `${m}\n${createHash('sha256').update(body).digest('hex')}\n\n${u.pathname}${u.search}`;
      const want = createHmac('sha256', 'sec').update('cid' + tok + t + content).digest('hex').toUpperCase();
      if (h.get('sign') !== want) return J({ success: false, code: 1004, msg: 'sign invalid' });
      if (u.pathname === '/v1.0/token') return J({ success: true, result: { access_token: 'T', expire_time: 7200 } });
      if (tok !== 'T') return J({ success: false, code: 1010, msg: 'token invalid' });
      if (u.pathname.endsWith('/associated-users/devices')) return J({ success: true, result: { devices: [{ id: 'tl', name: 'Kitchen', category: 'dj', product_name: 'RGBCW Bulb', model: 'A19', online: true, status: c.tuya }, { id: 'plug', category: 'cz', name: 'Plug' }], has_more: false } });
      if (u.pathname.endsWith('/functions')) return J({ success: true, result: { functions: c.tuya.map((s) => ({ code: s.code, values: s.code.includes('value') ? '{"min":' + (s.code[0] === 'b' ? 10 : 0) + ',"max":1000}' : '{}' })) } });
      if (u.pathname.endsWith('/status')) return J({ success: true, result: c.tuya });
      for (const x of JSON.parse(body).commands) { const s = c.tuya.find((y) => y.code === x.code); s.value = typeof x.value === 'object' ? JSON.stringify(x.value) : x.value; }
      return J({ success: true, result: true });
    }
    throw new TypeError('unexpected ' + url);
  };
  return c;
}

