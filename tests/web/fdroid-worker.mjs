#!/usr/bin/env node
// The F-Droid APK Worker (tools/catalog/fdroid-worker.js, ADR 0089 amendment
// of 2026-12-19) is not an open proxy. Without the network: the Worker's own
// source is loaded as a module, the global fetch is replaced by a recorder,
// and every request checks both the answer and what was (or was not) asked
// of the upstream. Then the same checks run against loosened copies of the
// Worker (path, method, origin, redirect, size) and must fail on each.
//
//   node tests/web/fdroid-worker.mjs

import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

const SOURCE = readFileSync(join(root, 'tools/catalog/fdroid-worker.js'), 'utf8');
const SITE = 'https://1vcian.me';
const BASE = 'https://apk.1vcian.me';
const APK = 'com.example.app_12.apk';
const BODY = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 1, 2, 3, 4, 5]);
const GIB2 = 2 * 1024 * 1024 * 1024;
const SAFE_UPSTREAM = /^\/repo\/[A-Za-z0-9][A-Za-z0-9._-]*\.apk$/;

async function load(source) {
  const url = `data:text/javascript;base64,${Buffer.from(source).toString('base64')}`;
  return (await import(url)).default;
}

// Upstream answers, chosen by the test case.
const ok = (headers = {}) => (u, init) => new Response(init.method === 'HEAD' ? null : BODY, { status: 200, headers: { 'Content-Length': String(BODY.length), 'Set-Cookie': 'up=1', ...headers } });
const status = (n, headers = {}) => () => new Response(`upstream ${n}`, { status: n, headers });

let requests = 0;

/** Runs one request through the Worker with a recording fetch. */
async function call(worker, { method = 'GET', url, origin = SITE, headers = {}, raw = false, upstream = ok() }) {
  requests++;
  const calls = [];
  const saved = globalThis.fetch;
  globalThis.fetch = async (u, init) => {
    calls.push({ url: String(u), init });
    return upstream(u, init);
  };
  try {
    const h = new Headers(headers);
    if (origin !== null) h.set('Origin', origin);
    // `raw`: the method and URL exactly as given (Request refuses CONNECT,
    // TRACE, TRACK and normalizes method case); the Worker only reads
    // method, url and headers.
    const request = raw ? { method, url, headers: h } : new Request(url, { method, headers: h });
    const res = await worker.fetch(request);
    return { res, calls };
  } finally {
    globalThis.fetch = saved;
  }
}

/** All the checks; returns the list of failures (empty when all pass). */
async function suite(worker) {
  const fails = [];
  const expect = (cond, what) => { if (!cond) fails.push(what); };
  const refusedNoFetch = async (what, req, code) => {
    let r;
    try { r = await call(worker, req); } catch (e) { fails.push(`${what}: threw ${e.message}`); return; }
    expect(r.res.status === code, `${what}: status ${r.res.status} instead of ${code}`);
    expect(r.calls.length === 0, `${what}: fetched ${r.calls.map((c) => c.url).join(', ')}`);
  };
  /** An allowed request: the upstream is exactly f-droid.org/repo/<name>. */
  const allowed = async (what, req, name) => {
    let r;
    try { r = await call(worker, req); } catch (e) { fails.push(`${what}: threw ${e.message}`); return; }
    expect(r.res.status === 200, `${what}: status ${r.res.status} instead of 200`);
    expect(r.calls.length === 1, `${what}: ${r.calls.length} upstream fetches`);
    const c = r.calls[0];
    if (!c) return;
    const u = new URL(c.url);
    expect(c.url === `https://f-droid.org/repo/${name}`, `${what}: upstream ${c.url}`);
    expect(u.protocol === 'https:' && u.host === 'f-droid.org' && u.search === '' && u.hash === '' && SAFE_UPSTREAM.test(u.pathname),
      `${what}: upstream ${c.url} is not a plain f-droid.org/repo APK`);
  };

  // --- Paths: other hosts in every form a URL allows, traversals, names.
  const notFound = [
    ['absolute URL in the path', `${BASE}/apk/https://example.org/x.apk`],
    ['absolute URL, encoded', `${BASE}/apk/https:%2F%2Fexample.org%2Fx.apk`],
    ['//host at the start', `${BASE}//example.org/apk/x.apk`],
    ['//host after /apk', `${BASE}/apk//example.org/x.apk`],
    ['userinfo @ in the name', `${BASE}/apk/user@example.org.apk`],
    ['@host after /apk', `${BASE}/apk/@example.org/x.apk`],
    ['encoded slash', `${BASE}/apk/..%2fx.apk`],
    ['encoded slash, upper case', `${BASE}/apk/..%2Frepo%2Fx.apk`],
    ['encoded dots and slash', `${BASE}/apk/%2e%2e%2fx.apk`],
    ['encoded dot segment (normalized out of /apk)', `${BASE}/apk/%2e%2e/x.apk`],
    ['encoded backslash', `${BASE}/apk/..%5cx.apk`],
    ['backslash traversal (normalized)', `${BASE}/apk\\..\\..\\etc\\x.apk`],
    ['encoded dot in the extension', `${BASE}/apk/x%2eapk`],
    ['port in the name', `${BASE}/apk/example.org:443.apk`],
    ['encoded colon', `${BASE}/apk/example.org%3A8080.apk`],
    ['a sub-folder', `${BASE}/apk/sub/x.apk`],
    ['traversal to the root', `${BASE}/apk/../x.apk`],
    ['traversal ending in .apk', `${BASE}/apk/../../repo/x.apk`],
    ['.. alone', `${BASE}/apk/..`],
    ['..apk (a name made of dots)', `${BASE}/apk/..apk`],
    ['...apk', `${BASE}/apk/...apk`],
    ['a name starting with a dot', `${BASE}/apk/.hidden.apk`],
    ['a name starting with a dash', `${BASE}/apk/-x.apk`],
    ['NUL, encoded', `${BASE}/apk/x%00.apk`],
    ['CR LF header injection', `${BASE}/apk/x%0d%0aHost:%20example.org.apk`],
    ['raw NUL (the URL parser encodes it)', `${BASE}/apk/x\u0000.apk`],
    ['Unicode letter', `${BASE}/apk/é.apk`],
    ['Unicode division slash', `${BASE}/apk/x∕y.apk`],
    ['fullwidth solidus', `${BASE}/apk/x／y.apk`],
    ['fullwidth full stop', `${BASE}/apk/x．apk`],
    ['201-character name', `${BASE}/apk/${'a'.repeat(201)}.apk`],
    ['100000-character name', `${BASE}/apk/${'a'.repeat(100000)}.apk`],
    ['upper-case extension', `${BASE}/apk/x.APK`],
    ['.apks', `${BASE}/apk/x.apks`],
    ['.apk.json', `${BASE}/apk/x.apk.json`],
    ['F-Droid index jar', `${BASE}/apk/index-v1.jar`],
    ['F-Droid index json', `${BASE}/apk/index-v2.json`],
    ['matrix parameter', `${BASE}/apk/x.apk;y`],
    ['trailing slash', `${BASE}/apk/x.apk/`],
    ['empty name', `${BASE}/apk/`],
    ['/apk alone', `${BASE}/apk`],
    ['root', `${BASE}/`],
    ['/repo/ path', `${BASE}/repo/x.apk`],
    ['upper-case /APK/', `${BASE}/APK/x.apk`],
  ];
  for (const [what, url] of notFound) {
    await refusedNoFetch(`path: ${what}`, { url, raw: true }, 404);
  }
  // Forms the URL parser turns back into /apk/<name>.apk: the upstream is
  // still f-droid.org/repo/<name> and nothing else.
  const fine = [
    ['plain', `${BASE}/apk/${APK}`, APK],
    ['200-character name', `${BASE}/apk/${'a'.repeat(200)}.apk`, `${'a'.repeat(200)}.apk`],
    ['query string not forwarded', `${BASE}/apk/${APK}?url=https://example.org/x.apk`, APK],
    ['query with a traversal', `${BASE}/apk/${APK}?/../../etc`, APK],
    ['fragment not forwarded', `${BASE}/apk/${APK}#https://example.org/`, APK],
    ['a port on the Worker\'s host', `https://apk.1vcian.me:8443/apk/${APK}`, APK],
    ['userinfo on the Worker\'s URL', `https://user:pw@apk.1vcian.me/apk/${APK}`, APK],
    ['another Host: the Worker ignores it', `https://example.org/apk/${APK}`, APK],
    ['dot segment inside /apk', `${BASE}/apk/sub/../${APK}`, APK],
    ['encoded dot segment inside /apk', `${BASE}/apk/sub/%2e%2e/${APK}`, APK],
    ['backslash as a slash', `${BASE}/apk\\${APK}`, APK],
    ['tab and newline dropped by the parser', `${BASE}/apk/com.exa\tmple.app\n_12.apk`, APK],
  ];
  for (const [what, url, name] of fine) {
    await allowed(`path: ${what}`, { url, raw: true }, name);
  }
  // The same through a real Request.
  await allowed('Request: plain', { url: `${BASE}/apk/${APK}` }, APK);
  await refusedNoFetch('Request: encoded slash', { url: `${BASE}/apk/..%2fx.apk` }, 404);
  await refusedNoFetch('Request: sub-folder', { url: `${BASE}/apk/a/b.apk` }, 404);

  // --- Methods.
  for (const method of ['POST', 'PUT', 'DELETE', 'PATCH', 'PROPFIND', 'MKCOL', 'FOO']) {
    const what = `method ${method}`;
    await refusedNoFetch(what, { method, url: `${BASE}/apk/${APK}` }, 405);
    const r = await call(worker, { method, url: `${BASE}/apk/${APK}` }).catch(() => null);
    expect(r?.res.headers.get('Allow') === 'GET, HEAD, OPTIONS', `${what}: Allow header ${r?.res.headers.get('Allow')}`);
  }
  for (const method of ['CONNECT', 'TRACE', 'TRACK', 'get', 'head', '']) {
    await refusedNoFetch(`method ${JSON.stringify(method)} (raw)`, { method, url: `${BASE}/apk/${APK}`, raw: true }, 405);
  }
  {
    const r = await call(worker, { method: 'OPTIONS', url: `${BASE}/apk/${APK}` });
    expect(r.res.status === 204 && r.calls.length === 0, `OPTIONS: ${r.res.status}, ${r.calls.length} fetches`);
    expect(r.res.headers.get('Access-Control-Allow-Origin') === SITE, 'OPTIONS: allow origin');
    expect(r.res.headers.get('Access-Control-Allow-Methods') === 'GET, HEAD, OPTIONS', 'OPTIONS: allow methods');
    const r2 = await call(worker, { method: 'OPTIONS', url: `${BASE}/anything/at/all` });
    expect(r2.res.status === 204 && r2.calls.length === 0, 'OPTIONS on any path: 204, nothing fetched');
  }
  {
    const r = await call(worker, { method: 'HEAD', url: `${BASE}/apk/${APK}` });
    expect(r.res.status === 200 && r.calls.length === 1 && r.calls[0].init.method === 'HEAD', `HEAD: ${r.res.status}, upstream ${r.calls[0]?.init.method}`);
    expect(r.res.body === null, 'HEAD: no body');
    expect(r.res.headers.get('Content-Length') === String(BODY.length), 'HEAD: the upstream length');
  }

  // --- A good GET: what the page receives and what was asked upstream.
  {
    const r = await call(worker, {
      url: `${BASE}/apk/${APK}`,
      headers: { Range: 'bytes=0-1', Cookie: 'a=b', Authorization: 'Bearer x', 'X-Forwarded-Host': 'example.org', 'User-Agent': 'someone' },
    });
    expect(r.res.status === 200, `GET: status ${r.res.status}`);
    const got = new Uint8Array(await r.res.arrayBuffer());
    expect(Buffer.from(got).equals(Buffer.from(BODY)), 'GET: the body is the upstream body');
    const h = r.res.headers;
    expect(h.get('Content-Type') === 'application/vnd.android.package-archive', `GET: content type ${h.get('Content-Type')}`);
    expect(h.get('Content-Length') === String(BODY.length), 'GET: content length');
    expect(h.get('Access-Control-Allow-Origin') === SITE, 'GET: allow origin');
    expect(h.get('Cross-Origin-Resource-Policy') === 'cross-origin', 'GET: CORP');
    expect(h.get('Vary') === 'Origin', 'GET: Vary');
    expect(h.get('Set-Cookie') === null, 'GET: no upstream header passed on');
    const init = r.calls[0]?.init ?? {};
    const up = new Headers(init.headers);
    expect([...up.keys()].join() === 'user-agent', `GET: upstream headers ${[...up.keys()].join()}`);
    expect(up.get('User-Agent')?.startsWith('Vetro-FDroid-Proxy/'), 'GET: our User-Agent upstream');
    expect(init.method === 'GET', 'GET: upstream method');
    expect(init.redirect === 'manual', `GET: upstream redirect mode ${init.redirect}`);
    expect(init.body === undefined, 'GET: no upstream body');
  }

  // --- Origins.
  for (const origin of ['https://1vcian.me', 'http://127.0.0.1:8080', 'http://localhost:8080', 'http://127.0.0.1:8787', 'http://127.0.0.1:49152', 'http://[::1]:8787']) {
    const r = await call(worker, { url: `${BASE}/apk/${APK}`, origin });
    expect(r.res.status === 200 && r.calls.length === 1, `origin ${origin}: ${r.res.status}`);
    expect(r.res.headers.get('Access-Control-Allow-Origin') === origin, `origin ${origin}: allow origin ${r.res.headers.get('Access-Control-Allow-Origin')}`);
  }
  const foreign = [null, '', 'null', 'https://example.org', 'https://1vcian.me.example.org', 'https://evil.1vcian.me', 'https://apk.1vcian.me',
    'http://1vcian.me', 'https://1vcian.me:443', 'https://1vcian.me/', 'https://1vcian.me:8443', 'https://1vcian.github.io', 'http://127.0.0.1.example.org:8080',
    'http://127.0.0.1:8080/x', 'http://127.0.0.1', 'https://127.0.0.1:8787', 'http://127.0.0.2:8080', 'file://'];
  for (const origin of foreign) {
    for (const method of ['GET', 'HEAD', 'OPTIONS', 'POST']) {
      const what = `origin ${JSON.stringify(origin)} ${method}`;
      await refusedNoFetch(what, { method, url: `${BASE}/apk/${APK}`, origin }, 403);
      const r = await call(worker, { method, url: `${BASE}/apk/${APK}`, origin }).catch(() => null);
      expect(r && r.res.headers.get('Access-Control-Allow-Origin') === null, `${what}: allow origin ${r?.res.headers.get('Access-Control-Allow-Origin')}`);
    }
  }

  // --- Upstream errors, redirects, size.
  const upstreamCases = [
    ['404', status(404), 404],
    ['410', status(410), 410],
    ['500', status(500), 500],
    ['503', status(503), 503],
    ['unreachable (fetch throws)', () => { throw new TypeError('fetch failed'); }, 502],
    ['301 to another host', status(301, { Location: 'https://example.org/x.apk' }), 502],
    ['302 to another host', status(302, { Location: 'https://example.org/x.apk' }), 502],
    ['307 to another host', status(307, { Location: 'http://169.254.169.254/latest' }), 502],
    ['308 to another host', status(308, { Location: 'https://example.org/x.apk' }), 502],
    ['302 to f-droid.org itself', status(302, { Location: 'https://f-droid.org/repo/other.apk' }), 502],
    ['opaque redirect', () => ({ type: 'opaqueredirect', status: 0, ok: false, headers: new Headers(), body: null }), 502],
    ['Content-Length over 2 GiB', ok({ 'Content-Length': String(GIB2 + 1) }), 502],
    ['Content-Length not a number', ok({ 'Content-Length': 'lots' }), 502],
  ];
  for (const [what, upstream, code] of upstreamCases) {
    let r;
    try { r = await call(worker, { url: `${BASE}/apk/${APK}`, upstream }); } catch (e) { fails.push(`upstream ${what}: threw ${e.message}`); continue; }
    expect(r.res.status === code, `upstream ${what}: status ${r.res.status} instead of ${code}`);
    expect(r.calls.length === 1, `upstream ${what}: ${r.calls.length} fetches (a redirect must not be followed)`);
    expect(r.res.headers.get('Access-Control-Allow-Origin') === SITE, `upstream ${what}: CORS on the error`);
    expect(r.res.headers.get('Location') === null, `upstream ${what}: no Location passed on`);
    const text = await r.res.text();
    expect(!text.includes('example.org') && !text.includes('169.254'), `upstream ${what}: body ${text}`);
  }
  for (const [what, upstream] of [['exactly 2 GiB', ok({ 'Content-Length': String(GIB2) })], ['no Content-Length', () => new Response(BODY, { status: 200 })]]) {
    const r = await call(worker, { url: `${BASE}/apk/${APK}`, upstream });
    expect(r.res.status === 200, `upstream ${what}: status ${r.res.status}`);
  }
  return fails;
}

const fails = await suite(await load(SOURCE));
const perSuite = requests;
for (const f of fails) console.error(`FAIL: ${f}`);
if (fails.length) {
  console.error(`fdroid-worker: ${fails.length} failures`);
  process.exit(1);
}
console.log(`ok: ${perSuite} requests: the Worker refuses other hosts, paths, methods, origins, redirects and oversized answers`);

// Loosened copies of the Worker: each must make the suite fail, so the
// tests above really guard each check.
const mutants = [
  ['path check: any name', /const APK_RE = .*;/, 'const APK_RE = /^\\/apk\\/(.+\\.apk)$/;'],
  ['path check: slashes allowed', /const APK_RE = .*;/, 'const APK_RE = /^\\/apk\\/([A-Za-z0-9][A-Za-z0-9._\\/-]{0,199}\\.apk)$/;'],
  ['path check: % allowed', /const APK_RE = .*;/, 'const APK_RE = /^\\/apk\\/([A-Za-z0-9][A-Za-z0-9._%-]{0,199}\\.apk)$/;'],
  ['path check: no length bound', /const APK_RE = .*;/, 'const APK_RE = /^\\/apk\\/([A-Za-z0-9][A-Za-z0-9._-]*\\.apk)$/;'],
  ['path check: names starting with a dot', /const APK_RE = .*;/, 'const APK_RE = /^\\/apk\\/([A-Za-z0-9._-]{1,200}\\.apk)$/;'],
  ['method check removed', "if (request.method !== 'GET' && request.method !== 'HEAD')", 'if (false)'],
  ['POST allowed', "request.method !== 'HEAD')", "request.method !== 'HEAD' && request.method !== 'POST')"],
  ['origin check removed', '!ALLOWED_ORIGINS.has(origin) && !LOOPBACK_ORIGIN_RE.test(origin)', 'false'],
  ['loopback on any host', 'const LOOPBACK_ORIGIN_RE = ', 'const LOOPBACK_ORIGIN_RE = /^http:\\/\\//; const _unused = '],
  ['redirects followed', "redirect: 'manual'", "redirect: 'follow'"],
  ['redirect status passed on', 'upstream.status >= 400 && upstream.status <= 599 ? upstream.status : 502', 'upstream.status || 502'],
  ['size cap removed', 'else if (len && !(Number(len) <= MAX_APK_BYTES))', 'else if (false)'],
  ['query forwarded', '`https://f-droid.org/repo/${m[1]}`', '`https://f-droid.org/repo/${m[1]}${url.search}`'],
  ['request headers forwarded', "headers: { 'User-Agent': 'Vetro-FDroid-Proxy/0.3' },", 'headers: request.headers,'],
];
let caught = 0;
for (const [what, from, to] of mutants) {
  const src = SOURCE.replace(from, to);
  if (src === SOURCE) {
    console.error(`FAIL: mutant "${what}" did not apply: the Worker's source changed, update the mutant`);
    process.exit(1);
  }
  const f = await suite(await load(src));
  if (f.length === 0) {
    console.error(`FAIL: the loosened Worker "${what}" passes every check`);
    process.exit(1);
  }
  caught++;
  console.log(`ok: loosened "${what}" caught (${f.length} failures, e.g. ${f[0]})`);
}
console.log(`fdroid-worker: all checks pass, ${caught} loosened copies caught`);
