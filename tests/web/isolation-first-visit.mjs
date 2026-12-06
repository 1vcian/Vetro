#!/usr/bin/env node
// A first visit that asks for cores ends up cross-origin isolated even when
// the isolation worker claims the reloaded page before web/app/isolation.js
// runs (ADR 0042, 0076). The ordering is forced, not waited for:
//
//   1. the first document registers coi-serviceworker; the worker's install
//      is held (an `install` listener with a pending waitUntil, added before
//      the worker's own script runs, through the DevTools protocol), so the
//      `updatefound` reload starts while no worker is active: the reloaded
//      document's navigation is not intercepted (no isolation header);
//   2. the server holds the reloaded document's isolation.js;
//   3. the install is released: the worker activates and claims the page,
//      which is now controlled and not isolated, before isolation.js runs
//      (its `controllerchange` listener is not installed yet);
//   4. isolation.js is released and the page goes on.
//
// The page must end up isolated, start the app once (after the last reload),
// and an embedded one post `vetro:ready` once. Before the fix the page
// stayed controlled, not isolated, on one core until the next visit (VM job
// 00094-merge-check, the `app` case of android-dip-embed.mjs).
//
// Cases, each in a fresh Chrome profile: `frame`, the page in a cross-site
// frame (localhost in a host page on 127.0.0.1, Document-Isolation-Policy),
// and `top`, the page at the top level (COOP/COEP); then two where a reload
// cannot help and must not loop (the header ignored, sessionStorage refused). The page is the app's
// head (isolation.js, coi-serviceworker.js, then what start.mjs does: wait
// for `vetroIsolation`, then load the app) with a stand-in for the app: no
// wasm, no guest. The server sends no isolation headers (as GitHub Pages).
//
// Chrome: VETRO_CHROME, otherwise the usual paths (SKIP without it; with
// VETRO_REQUIRE_BROWSER=1 an error). Chrome 137+ (Document-Isolation-Policy).
//
//   node tests/web/isolation-first-visit.mjs

import { mkdtempSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { check, Fail, root, run } from './lib.mjs';
import { closeChrome, findChrome, launch, openFramed, openPage, serveHost } from './chrome.mjs';

const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));

// The app's head (web/app/index.html), then start.mjs's wait and a stand-in
// for main.mjs.
const PAGE = `<!doctype html><meta charset="utf-8"><title>isolation probe</title>
<script src="isolation.js"></script>
<script src="coi-serviceworker.js"></script>
<script type="module">
await globalThis.vetroIsolation;
await import('./app-stand-in.mjs');
</script>`;
const APP = `window.probe = {
  coi: crossOriginIsolated,
  controlled: !!navigator.serviceWorker?.controller,
  nav: performance.getEntriesByType('navigation')[0]?.type,
};
if (window.parent !== window) window.parent.postMessage({ type: 'vetro:ready' }, '*');`;

/**
 * The app's server: web/app's isolation.js and coi-serviceworker.js as they
 * are, the probe page, the app's stand-in; no isolation headers, nothing
 * cached. The second isolation.js request (the reloaded document's) is held
 * until `release()`.
 */
async function appServer() {
  const counts = { page: 0, isolation: 0, app: 0 };
  let held = null;
  let heldSeen;
  const heldSeenP = new Promise((ok) => (heldSeen = ok));
  const srv = createServer((req, res) => {
    const path = new URL(req.url, 'http://x').pathname;
    const send = (type, body) => res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-store' }).end(body);
    const js = (body) => send('text/javascript; charset=utf-8', body);
    if (path === '/app/probe.html') {
      counts.page++;
      return send('text/html; charset=utf-8', PAGE);
    }
    if (path === '/app/isolation.js') {
      const n = ++counts.isolation;
      const body = readFileSync(join(root, 'web/app/isolation.js'));
      if (n !== 2) return js(body);
      held = () => js(body);
      return heldSeen();
    }
    if (path === '/app/coi-serviceworker.js') return js(readFileSync(join(root, 'web/app/coi-serviceworker.js')));
    if (path === '/app/app-stand-in.mjs') {
      counts.app++;
      return js(APP);
    }
    res.writeHead(404).end();
  });
  await new Promise((ok) => srv.listen(0, '127.0.0.1', ok));
  return {
    port: srv.address().port,
    counts,
    heldSeen: heldSeenP,
    release: () => held?.(),
    close: () => new Promise((ok) => {
      srv.closeAllConnections();
      srv.close(ok);
    }),
  };
}

/**
 * Holds every service worker's install: before the worker's own script runs,
 * an `install` listener whose waitUntil waits for `self.vetroRelease()`.
 * Returns `{ worker, done() }`: `worker.s`, the workers' sessions.
 */
async function holdInstall(cdp) {
  const worker = { s: [] };
  const onAttach = (method, params, session) => {
    if (method !== 'Target.attachedToTarget' || session) return;
    const s = params.sessionId;
    const go = () => cdp.send('Runtime.runIfWaitingForDebugger', {}, s).catch(() => {});
    if (params.targetInfo.type !== 'service_worker') return go();
    cdp.send('Runtime.evaluate', {
      expression: `self.addEventListener('install', (e) => e.waitUntil(new Promise((ok) => (self.vetroRelease = ok))))`,
    }, s).then(() => worker.s.push(s)).finally(go);
  };
  cdp.events.add(onAttach);
  await cdp.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true });
  return { worker, done: () => cdp.events.delete(onAttach) };
}

async function firstVisit(chrome, { label, framed, chromeArgs = '', before = null }) {
  const profile = mkdtempSync(join(tmpdir(), 'vetro-chrome-first-visit-'));
  const saved = process.env.VETRO_CHROME_ARGS;
  process.env.VETRO_CHROME_ARGS = `${saved ?? ''} ${chromeArgs}`;
  const { proc, cdp } = await launch(chrome, profile);
  if (saved === undefined) delete process.env.VETRO_CHROME_ARGS;
  else process.env.VETRO_CHROME_ARGS = saved;
  const app = await appServer();
  const host = framed ? await serveHost() : null;
  const r = { label };
  try {
    const { worker, done } = await holdInstall(cdp);
    const url = `http://localhost:${app.port}/app/probe.html?cpus=2${framed ? '&embed=1' : ''}`;
    const { frame, host: hostPage } = framed
      ? await openFramed(cdp, host.url, url)
      : await openPage(cdp, url, { before }).then(({ page }) => ({ frame: page, host: null }));
    // 1 and 2: the reloaded document waits for isolation.js, the worker for
    // its install.
    await Promise.race([app.heldSeen, sleep(30_000).then(() => { throw new Fail(`${label}: the page never reloaded`); })]);
    const t0 = Date.now();
    while (!worker.s.length && Date.now() - t0 < 10_000) await sleep(50);
    check(worker.s.length, `${label}: no service worker attached`);
    // 3: install, activation, claim.
    const release = () => Promise.all(worker.s.map((ws) => cdp.send('Runtime.evaluate', { expression: 'self.vetroRelease?.(); 1' }, ws).catch(() => {})));
    r.held = await frame.waitFor(`${label}: the reloaded page controlled`, async () => {
      await release();
      const s = await frame.eval(`({ controlled: !!navigator.serviceWorker?.controller, coi: crossOriginIsolated, nav: performance.getEntriesByType('navigation')[0]?.type })`).catch(() => null);
      return s?.controlled ? s : null;
    }, 20_000);
    // 4.
    app.release();
    done();
    // The app started, and nothing more for a while (no reload after it).
    await frame.waitFor(`${label}: the app started`, async () => frame.eval('window.probe ?? null').catch(() => null), 30_000);
    await sleep(3000);
    r.final = await frame.eval('window.probe ?? null');
    r.counts = { ...app.counts };
    r.ready = hostPage ? await hostPage.eval('window.vetroReady') : null;
  } finally {
    await closeChrome(proc, cdp, profile);
    await app.close();
    await host?.close();
  }
  console.log(`${label}: ${JSON.stringify(r)}`);
  return r;
}

run(async () => {
  const chrome = findChrome();
  if (!chrome) {
    if (process.env.VETRO_REQUIRE_BROWSER === '1') throw new Fail('Chrome not found (VETRO_CHROME)');
    console.log('SKIP: Chrome not found (VETRO_CHROME)');
    return;
  }
  // `isolated`: what the page must end up as; `pages`: how many document
  // loads (the first, the worker's reload, and the one more the fix costs).
  const CASES = [
    { label: 'frame', framed: true, isolated: true, pages: 3 },
    { label: 'top', framed: false, isolated: true, pages: 3 },
    // Where the header has no effect (Chrome without Document-Isolation-
    // Policy standing in for a browser that ignores it): one more reload,
    // never a loop, and the app starts on one core.
    { label: 'frame, header ignored', framed: true, isolated: false, pages: 3, chromeArgs: '--disable-features=DocumentIsolationPolicy' },
    // Where sessionStorage throws (it cannot stop a loop): no more reload.
    { label: 'top, sessionStorage refused', framed: false, isolated: false, pages: 2,
      before: `Object.defineProperty(window, 'sessionStorage', { get() { throw new DOMException('refused', 'SecurityError'); } });` },
  ];
  const failures = [];
  for (const c of CASES) {
    const r = await firstVisit(chrome, c);
    const { label, framed } = c;
    // The ordering was forced: the page was controlled before isolation.js
    // ran, and not isolated (otherwise this test proves nothing).
    check(r.held.controlled && r.held.coi === false && r.held.nav === 'reload',
      `${label}: the forced ordering did not happen (${JSON.stringify(r.held)})`);
    const want = [
      [r.final?.coi === c.isolated, `crossOriginIsolated is ${r.final?.coi} after the first visit, expected ${c.isolated}`],
      [r.final?.controlled === true, 'not controlled by the worker'],
      [r.counts.app === 1, `the app started ${r.counts.app} times (once, after the last reload)`],
      [r.counts.page === c.pages, `${r.counts.page} document loads, expected ${c.pages}`],
      [!framed || r.ready === 1, `vetro:ready posted ${r.ready} times`],
    ];
    for (const [ok, msg] of want) if (!ok) failures.push(`${label}: ${msg}`);
  }
  check(failures.length === 0, failures.join('\n'));
  console.log('isolation on a first visit: a page claimed by the worker before isolation.js runs is reloaded once and isolated, framed (Document-Isolation-Policy) and top-level (COOP/COEP); no loop where the header is ignored or sessionStorage refused');
});
