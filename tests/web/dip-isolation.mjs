#!/usr/bin/env node
// Document-Isolation-Policy (DIP) in a cross-site frame (ADR 0076, proposed):
// can ONE document be cross-origin isolated, with shared memory and Workers
// that share it, inside a frame whose parent page sends no isolation headers?
// Embedded phones (`embed=1`) are stuck at one core today because COOP/COEP
// isolation needs the embedding page to be isolated too (ADR 0042, 0052).
//
// Two servers on different SITES: the host page on 127.0.0.1 (no isolation
// headers at all; it also plays the bucket: CORS + Range, an image with no
// CORP, a WebSocket echo standing in for Vetro Connect) and the frame on
// localhost. Frame modes:
//
//   none        no header (control: not isolated)
//   header      `Document-Isolation-Policy: isolate-and-require-corp` from the server
//   header-cl   `Document-Isolation-Policy: isolate-and-credentialless` from the server
//   sw          the header added by the frame's service worker to the
//               navigation response (GitHub Pages cannot send headers), only
//               when the request's destination is 'iframe': first load
//               registers the worker and reloads the frame once
//   sw-cl       the same with isolate-and-credentialless
//   sw-coep     today's coi-serviceworker headers (COOP/COEP) from the
//               service worker (control: a frame cannot be isolated this way)
//
// In five browser setups (see `variant` below): a fresh profile, third-party
// cookies blocked, an Incognito window, a DevTools off-the-record context with
// third-party cookies blocked, and Chrome with the feature switched off (as
// before Chrome 137: nothing isolated, nothing else broken). In each mode the frame reports: crossOriginIsolated, a shared
// WebAssembly.Memory posted to a Worker that blocks in Atomics.wait until the
// page notifies it and then writes into the memory, a module Worker (with an
// import), an OPFS sync access handle in a Worker, WebGL2, a CORS Range fetch
// to the other site, a no-cors image with no CORP, a WebSocket to the other
// site, and a postMessage round trip with the host page.
//
// Chrome: VETRO_CHROME, otherwise the usual paths (SKIP without it; with
// VETRO_REQUIRE_BROWSER=1 an error). `--json` prints every result.
//
//   node tests/web/dip-isolation.mjs

import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { check, Fail, run } from './lib.mjs';
import { closeChrome, findChrome, launch } from './chrome.mjs';

const DIP = { header: 'isolate-and-require-corp', 'header-cl': 'isolate-and-credentialless', sw: 'isolate-and-require-corp', 'sw-cl': 'isolate-and-credentialless' };
const MODES = ['none', 'header', 'header-cl', 'sw', 'sw-cl', 'sw-coep'];

// ---- the frame's site (localhost) ----

const FRAME_HTML = `<!doctype html><meta charset="utf-8"><title>dip frame</title><body>
<script>
const q = new URLSearchParams(location.search);
const mode = q.get('mode');
const bucket = q.get('bucket');
const out = { mode, reloads: Number(window.name || 0) };
const post = (m) => parent.postMessage(m, '*');
const fail = (e) => String(e && e.message || e);
const worker = (url, opts, msg, transfer) => new Promise((ok) => {
  let w;
  try { w = new Worker(url, opts); } catch (e) { return ok({ error: fail(e) }); }
  const t = setTimeout(() => ok({ error: 'timeout' }), 15000);
  w.onerror = (e) => { clearTimeout(t); ok({ error: 'worker error ' + (e.message || '') }); };
  w.onmessage = (e) => { if (e.data && e.data.final) { clearTimeout(t); w.terminate(); ok(e.data); } else if (msg && msg.onStep) msg.onStep(e.data); };
  if (msg) { try { w.postMessage(msg.data); } catch (e) { clearTimeout(t); w.terminate(); ok({ error: fail(e) }); } }
});
async function tests() {
  out.coi = self.crossOriginIsolated === true;
  out.sab = typeof SharedArrayBuffer === 'function';
  out.controlled = !!(navigator.serviceWorker && navigator.serviceWorker.controller);
  out.cookie = document.cookie.includes('third=1');
  // Shared WebAssembly.Memory, a Worker blocked in Atomics.wait, woken by us.
  try {
    const mem = new WebAssembly.Memory({ initial: 1, maximum: 1, shared: true });
    const a = new Int32Array(mem.buffer);
    out.sharedMemory = mem.buffer instanceof SharedArrayBuffer;
    const r = await worker('atomics-worker.js', undefined, { data: mem, onStep: () => setTimeout(() => { Atomics.store(a, 0, 1); Atomics.notify(a, 0); }, 200) });
    out.atomics = { ...r, seen: Atomics.load(a, 1) };
  } catch (e) { out.atomics = { error: fail(e) }; }
  out.moduleWorker = await worker('mod-worker.mjs', { type: 'module' }, { data: 'go' });
  out.opfs = await worker('opfs-worker.js', undefined, { data: 'go' });
  try {
    const gl = document.createElement('canvas').getContext('webgl2');
    out.webgl2 = !!gl && gl.getParameter(gl.VERSION);
  } catch (e) { out.webgl2 = 'error ' + fail(e); }
  try {
    const r = await fetch(bucket + '/bucket/data.bin', { headers: { Range: 'bytes=2-5' } });
    out.corsRange = { status: r.status, bytes: [...new Uint8Array(await r.arrayBuffer())].join(',') };
  } catch (e) { out.corsRange = { error: fail(e) }; }
  out.imgNoCorp = await new Promise((ok) => { const i = new Image(); i.onload = () => ok('loaded'); i.onerror = () => ok('blocked'); i.src = bucket + '/bucket/pixel.svg'; });
  out.websocket = await new Promise((ok) => {
    let ws; try { ws = new WebSocket(bucket.replace('http', 'ws') + '/ws'); } catch (e) { return ok('error ' + fail(e)); }
    const t = setTimeout(() => ok('timeout'), 5000);
    ws.onmessage = (e) => { clearTimeout(t); ws.close(); ok(String(e.data)); };
    ws.onerror = () => { clearTimeout(t); ok('error'); };
  });
  out.pong = await new Promise((ok) => {
    const t = setTimeout(() => ok(false), 5000);
    addEventListener('message', (e) => { if (e.data && e.data.type === 'pong') { clearTimeout(t); ok(e.origin); } });
    post({ type: 'ping' });
  });
  post({ type: 'result', result: out });
}
(async () => {
  if (mode.startsWith('sw') && !(navigator.serviceWorker && navigator.serviceWorker.controller)) {
    if (out.reloads >= 1) { out.error = 'not controlled after the reload'; return post({ type: 'result', result: out }); }
    try {
      if (!navigator.serviceWorker) throw new Error('no navigator.serviceWorker');
      await navigator.serviceWorker.register('sw.js?mode=' + mode);
      await navigator.serviceWorker.ready;
      window.name = String(out.reloads + 1);
      location.reload();
    } catch (e) { out.error = 'register: ' + fail(e); post({ type: 'result', result: out }); }
    return;
  }
  try { await tests(); } catch (e) { out.error = fail(e); post({ type: 'result', result: out }); }
})();
</script>`;

const SW_JS = `
const mode = new URL(location.href).searchParams.get('mode');
const DIP = ${JSON.stringify(DIP)};
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));
self.addEventListener('fetch', (e) => {
  const r = e.request;
  if (r.mode !== 'navigate' && mode !== 'sw-coep') return;
  if (r.cache === 'only-if-cached' && r.mode !== 'same-origin') return;
  e.respondWith(fetch(r).then((res) => {
    if (res.status === 0) return res;
    const h = new Headers(res.headers);
    if (mode === 'sw-coep') {
      h.set('Cross-Origin-Embedder-Policy', 'require-corp');
      h.set('Cross-Origin-Resource-Policy', 'cross-origin');
      h.set('Cross-Origin-Opener-Policy', 'same-origin');
    } else if (mode === 'sw-cl' || r.destination === 'iframe') {
      // 'sw' adds it only to a navigation whose destination is a frame (what
      // the app's worker could do without a flag: frames get DIP, top-level
      // pages COOP/COEP); that the frame ends up isolated proves the
      // destination is 'iframe' for a partitioned frame's navigation and reload.
      h.set('Document-Isolation-Policy', DIP[mode]);
    }
    return new Response(res.body, { status: res.status, statusText: res.statusText, headers: h });
  }));
});`;

const ATOMICS_WORKER = `onmessage = (e) => {
  const a = new Int32Array(e.data.buffer);
  postMessage('waiting');
  const r = Atomics.wait(a, 0, 0, 10000);
  Atomics.store(a, 1, 42);
  postMessage({ final: true, wait: r, workerCoi: self.crossOriginIsolated === true });
};`;
const MOD_WORKER = `import { value } from './mod-dep.mjs';
onmessage = () => postMessage({ final: true, value, workerCoi: self.crossOriginIsolated === true });`;
const MOD_DEP = 'export const value = 7;';
const OPFS_WORKER = `onmessage = async () => {
  try {
    const dir = await navigator.storage.getDirectory();
    const f = await dir.getFileHandle('dip-test', { create: true });
    const h = await f.createSyncAccessHandle();
    h.write(new Uint8Array([1, 2, 3]), { at: 0 });
    const b = new Uint8Array(3); h.read(b, { at: 0 }); h.close();
    postMessage({ final: true, ok: b.join(',') === '1,2,3' });
  } catch (e) { postMessage({ final: true, error: String(e.message || e) }); }
};`;

function frameServer() {
  return createServer((req, res) => {
    // /<mode>/<file>: each mode in a folder of its own, so that each service
    // worker has its own scope.
    const u = new URL(req.url, 'http://x');
    const [, mode, file] = /^\/([a-z-]+)(\/.*)$/.exec(u.pathname) ?? [];
    if (!MODES.includes(mode)) return res.writeHead(404).end();
    u.pathname = file;
    const js = (body) => res.writeHead(200, { 'Content-Type': 'text/javascript' }).end(body);
    if (u.pathname === '/frame.html') {
      const h = { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Set-Cookie': 'third=1; SameSite=None; Secure; Path=/' };
      if (mode.startsWith('header')) h['Document-Isolation-Policy'] = DIP[mode];
      return res.writeHead(200, h).end(FRAME_HTML);
    }
    if (u.pathname === '/sw.js') return js(SW_JS);
    if (u.pathname === '/atomics-worker.js') return js(ATOMICS_WORKER);
    if (u.pathname === '/mod-worker.mjs') return js(MOD_WORKER);
    if (u.pathname === '/mod-dep.mjs') return js(MOD_DEP);
    if (u.pathname === '/opfs-worker.js') return js(OPFS_WORKER);
    res.writeHead(404).end();
  });
}

// ---- the host page's site (127.0.0.1), also the bucket and Connect ----

const HOST_HTML = `<!doctype html><meta charset="utf-8"><title>dip host</title><body>
<iframe id="f" allow="fullscreen" style="width:300px;height:200px"></iframe>
<script>
const q = new URLSearchParams(location.search);
window.result = null;
addEventListener('message', (e) => {
  if (e.data && e.data.type === 'ping') e.source.postMessage({ type: 'pong' }, e.origin);
  if (e.data && e.data.type === 'result') window.result = e.data.result;
});
window.hostCoi = self.crossOriginIsolated;
document.getElementById('f').src = q.get('frame');
</script>`;

const DATA = Buffer.from([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
const PIXEL = '<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>';

function hostServer() {
  const srv = createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    if (u.pathname === '/host.html') return res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(HOST_HTML);
    if (u.pathname === '/bucket/data.bin') {
      const cors = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'Range', 'Access-Control-Expose-Headers': 'Content-Range' };
      if (req.method === 'OPTIONS') return res.writeHead(204, cors).end();
      const m = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range ?? '');
      if (!m) return res.writeHead(200, { ...cors, 'Content-Type': 'application/octet-stream' }).end(DATA);
      const [s, e] = [Number(m[1]), Number(m[2])];
      return res.writeHead(206, { ...cors, 'Content-Type': 'application/octet-stream', 'Content-Range': `bytes ${s}-${e}/${DATA.length}` }).end(DATA.subarray(s, e + 1));
    }
    if (u.pathname === '/bucket/pixel.svg') return res.writeHead(200, { 'Content-Type': 'image/svg+xml' }).end(PIXEL);
    res.writeHead(404).end();
  });
  // A WebSocket that sends one text message and closes (RFC 6455 handshake,
  // one unmasked server frame): Vetro Connect's socket stands in.
  srv.on('upgrade', (req, sock) => {
    const accept = createHash('sha1').update(`${req.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
    sock.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    const msg = Buffer.from('hello');
    sock.write(Buffer.concat([Buffer.from([0x81, msg.length]), msg]));
    sock.on('error', () => {});
    setTimeout(() => sock.destroy(), 1000);
  });
  return srv;
}

const listen = (srv) => new Promise((ok) => srv.listen(0, '127.0.0.1', () => ok(srv.address().port)));

/**
 * Runs every mode, each in a new tab of the browser context `ctx` (a
 * browserContextId, or undefined for the default one), or, with `tab`, in
 * that existing tab (the Incognito window's own: closing it would end the
 * Incognito session).
 */
async function runModes(cdp, { ctx, tab }, hostPort, framePort) {
  const results = {};
  for (const mode of MODES) {
    const frame = `http://localhost:${framePort}/${mode}/frame.html?mode=${mode}&bucket=${encodeURIComponent(`http://127.0.0.1:${hostPort}`)}`;
    const url = `http://127.0.0.1:${hostPort}/host.html?frame=${encodeURIComponent(frame)}`;
    const targetId = tab ?? (await cdp.send('Target.createTarget', { url: 'about:blank', ...(ctx ? { browserContextId: ctx } : {}) })).targetId;
    const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
    await cdp.send('Page.navigate', { url }, sessionId);
    const ev = async (expression) => (await cdp.send('Runtime.evaluate', { expression, returnByValue: true }, sessionId)).result.value;
    const t0 = Date.now();
    let r = null;
    while (!r && Date.now() - t0 < 40_000) {
      await new Promise((ok) => setTimeout(ok, 200));
      r = await ev('window.result').catch(() => null);
    }
    check(r, `${mode}: no result from the frame in 40 s`);
    r.hostCoi = await ev('window.hostCoi');
    results[mode] = r;
    if (tab) await cdp.send('Target.detachFromTarget', { sessionId });
    else await cdp.send('Target.closeTarget', { targetId });
  }
  return results;
}

/** What each mode must give: isolation and shared memory with DIP, not without. */
function verify(label, results, { dip = true } = {}) {
  for (const [mode, r] of Object.entries(results)) {
    const where = `${label}, ${mode}`;
    check(r.hostCoi === false, `${where}: the host page is isolated, the test is wrong`);
    check(!r.error, `${where}: ${r.error}`);
    const isolated = dip && mode !== 'none' && mode !== 'sw-coep';
    check(r.coi === isolated, `${where}: crossOriginIsolated is ${r.coi}, expected ${isolated}`);
    if (isolated) {
      check(r.sharedMemory, `${where}: no shared WebAssembly.Memory`);
      check(r.atomics.wait === 'ok' && r.atomics.seen === 42 && r.atomics.workerCoi, `${where}: Atomics round trip ${JSON.stringify(r.atomics)}`);
      check(r.moduleWorker.value === 7 && r.moduleWorker.workerCoi, `${where}: module Worker ${JSON.stringify(r.moduleWorker)}`);
    } else {
      check(r.atomics.error, `${where}: shared memory reached a Worker without isolation`);
    }
    check(r.opfs.ok, `${where}: OPFS sync access handle ${JSON.stringify(r.opfs)}`);
    check(r.corsRange.status === 206 && r.corsRange.bytes === '2,3,4,5', `${where}: CORS Range fetch ${JSON.stringify(r.corsRange)}`);
    check(r.websocket === 'hello', `${where}: WebSocket ${r.websocket}`);
    check(typeof r.pong === 'string' && r.pong.startsWith('http://127.0.0.1'), `${where}: postMessage with the host ${r.pong}`);
    const wantImg = mode === 'sw-coep' || (dip && (mode === 'header' || mode === 'sw')) ? 'blocked' : 'loaded';
    check(r.imgNoCorp === wantImg, `${where}: no-cors image without CORP ${r.imgNoCorp}, expected ${wantImg}`);
    if (mode.startsWith('sw')) check(r.controlled && r.reloads === 1, `${where}: controlled after exactly one reload (${r.reloads})`);
  }
}

const summary = (r) => r.error ? `error: ${r.error}` :
  `coi=${r.coi} atomics=${r.atomics.wait ?? r.atomics.error} module=${r.moduleWorker.value ?? r.moduleWorker.error} opfs=${r.opfs.ok ?? r.opfs.error} webgl2=${!!r.webgl2} range=${r.corsRange.status} img=${r.imgNoCorp} ws=${r.websocket} pong=${!!r.pong} 3p-cookie=${r.cookie} reloads=${r.reloads}`;

run(async () => {
  const chrome = findChrome();
  if (!chrome) {
    if (process.env.VETRO_REQUIRE_BROWSER === '1') throw new Fail('Chrome not found (VETRO_CHROME)');
    console.log('SKIP: Chrome not found (VETRO_CHROME)');
    return;
  }
  const host = hostServer();
  const frame = frameServer();
  const [hostPort, framePort] = [await listen(host), await listen(frame)];
  const all = {};
  try {
    // default: a fresh profile. third-party-cookies-blocked: Chrome's
    // setting "Third-party cookies: block" (`profile.cookie_controls_mode` 1).
    // incognito: `--incognito`, the tab of the Incognito window it opens;
    // Chrome's default setting blocks third-party cookies there (mode 2).
    // off-the-record: a DevTools browser context (off the record, but not
    // Chrome's Incognito profile: mode 2 does not reach it) with mode 1.
    // without-dip: the feature switched off (`--disable-features=
    // DocumentIsolationPolicy`), standing in for Chrome before 137 and for
    // other browsers: nothing is isolated, everything else still works.
    for (const variant of (process.env.DIP_VARIANTS ?? 'default,third-party-cookies-blocked,incognito,off-the-record,without-dip').split(',')) {
      const profile = mkdtempSync(join(tmpdir(), 'vetro-chrome-dip-'));
      const mode = { 'third-party-cookies-blocked': 1, incognito: 2, 'off-the-record': 1 }[variant];
      if (mode) {
        mkdirSync(join(profile, 'Default'));
        writeFileSync(join(profile, 'Default/Preferences'), JSON.stringify({ profile: { cookie_controls_mode: mode } }));
      }
      const saved = process.env.VETRO_CHROME_ARGS;
      const extra = { incognito: '--incognito', 'without-dip': '--disable-features=DocumentIsolationPolicy' }[variant];
      if (extra) process.env.VETRO_CHROME_ARGS = `${saved ?? ''} ${extra}`;
      const { proc, cdp } = await launch(chrome, profile, { webgl: true });
      if (saved === undefined) delete process.env.VETRO_CHROME_ARGS;
      else process.env.VETRO_CHROME_ARGS = saved;
      try {
        const { product } = await cdp.send('Browser.getVersion');
        const where = {};
        if (variant === 'off-the-record') where.ctx = (await cdp.send('Target.createBrowserContext', { disposeOnDetach: true })).browserContextId;
        if (variant === 'incognito') {
          const { targetInfos } = await cdp.send('Target.getTargets');
          where.tab = targetInfos.find((t) => t.type === 'page')?.targetId;
          check(where.tab, 'incognito: no tab in the Incognito window');
        }
        const results = await runModes(cdp, where, hostPort, framePort);
        all[variant] = results;
        console.log(`${product}, ${variant}:`);
        for (const [mode, r] of Object.entries(results)) console.log(`  ${mode.padEnd(9)} ${summary(r)}`);
        if (variant !== 'default' && variant !== 'without-dip') check(Object.values(results).every((r) => r.error || !r.cookie), `${variant}: a third-party cookie reached the frame, the setting did not apply`);
        else check(results.none.cookie, 'default profile: the frame did not get its third-party cookie (is the test right?)');
        verify(variant, results, { dip: variant !== 'without-dip' });
      } finally {
        await closeChrome(proc, cdp, profile);
      }
    }
  } finally {
    host.close();
    frame.close();
  }
  if (process.argv.includes('--json')) console.log(JSON.stringify(all, null, 1));
  console.log('Document-Isolation-Policy: a cross-site frame in a page with no isolation headers is cross-origin isolated (server header and service worker), its Workers share memory and Atomics.wait');
});
