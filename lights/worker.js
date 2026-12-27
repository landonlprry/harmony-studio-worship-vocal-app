// Serves the app and relays its calls to three light-maker clouds that don't
// document browser access. It stores and logs nothing: the keys arrive with each
// request from your phone and go only to the maker they belong to.

const TUYA = /^\/v1\.0\/(token|iot-01\/associated-users\/devices|iot-03\/devices\/[\w-]+\/(functions|status|commands))$/;

const ROUTES = {
  'openapi.api.govee.com': /^\/router\/api\/v1\/(user\/devices|device\/(state|control))$/,
  'api.meethue.com': /^\/(v2\/oauth2\/token|route\/api|route\/api\/0\/config|route\/clip\/v2\/resource\/(light|device|zigbee_connectivity)(\/[\w-]+)?)$/,
  'openapi.tuyaus.com': TUYA,
  'openapi-ueaz.tuyaus.com': TUYA,
  'openapi.tuyaeu.com': TUYA,
  'openapi-weaz.tuyaeu.com': TUYA,
  'openapi.tuyain.com': TUYA,
  'openapi.tuyacn.com': TUYA,
};

const SEND = ['authorization', 'content-type', 'accept', 'govee-api-key', 'hue-application-key',
  'client_id', 'sign', 't', 'sign_method', 'access_token'];
const RETURN = ['content-type', 'retry-after', 'x-ratelimit-remaining', 'x-ratelimit-reset',
  'api-ratelimit-remaining', 'api-ratelimit-reset'];

const json = (status, body) => new Response(JSON.stringify(body), {
  status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
});

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (!url.pathname.startsWith('/relay/')) return env.ASSETS.fetch(request);

    // Only this app's own pages may use the relay.
    const site = request.headers.get('sec-fetch-site');
    const origin = request.headers.get('origin');
    if ((site && site !== 'same-origin') || (origin && origin !== url.origin) || (!site && !origin)) {
      return json(403, { relayError: 'This relay only answers its own app.' });
    }
    if (url.pathname === '/relay/health') return json(200, { relay: 'houselights' });

    const [, , host, ...rest] = url.pathname.split('/');
    const path = '/' + rest.join('/');
    if (!Object.hasOwn(ROUTES, host) || !ROUTES[host].test(path)) {
      return json(403, { relayError: 'That address is not on the relay’s list.' });
    }
    if (!['GET', 'POST', 'PUT'].includes(request.method)) return json(405, { relayError: 'Method not allowed.' });

    const headers = new Headers();
    for (const h of SEND) if (request.headers.has(h)) headers.set(h, request.headers.get(h));
    let res;
    try {
      res = await fetch(`https://${host}${path}${url.search}`, {
        method: request.method,
        headers,
        body: request.method === 'GET' ? undefined : await request.text(),
        redirect: 'manual',
      });
    } catch {
      return json(502, { relayError: `Couldn’t reach ${host}.` });
    }
    const out = new Headers({ 'cache-control': 'no-store' });
    for (const h of RETURN) if (res.headers.has(h)) out.set(h, res.headers.get(h));
    return new Response(res.body, { status: res.status, headers: out });
  },
};
