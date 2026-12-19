#!/usr/bin/env node
// The diagnostic report (ADR 0095) in headless Chrome, with the Linux demo
// and two cores (a core Worker of its own), in the pages job.
//
//   1. healthy (offline: no gateway traffic): the shell answers; a line typed into the guest. The footer's
//      "Diagnostic report" shows the report: the JIT counters, the lifecycle
//      (`running`), the build (`dev`), the cores are in it; the typed line,
//      the console and the address's query string are not. Copy puts the
//      shown text on the clipboard, Download saves the same text, and no
//      request leaves the page while the report is made, copied and saved.
//   2. stopped: core 1's Worker throws (as in browser-lifecycle.mjs): the
//      progress line is an error and has its own "Diagnostic report"
//      button; the report says `stopped`, with the error.
//   3. unsupported: a browser without WebAssembly SIMD (WebAssembly.validate
//      answers false before the page's scripts): the notice, no machine,
//      and the report reachable from the progress line, with the problem's id.
//   4. unloadable: report.mjs answered with text that does not parse (as a
//      browser without a syntax it uses would see it): the app still starts
//      (the shell answers), the unsupported notice still shows, and the
//      report's footer button stays hidden (no dead button).
//   5. embedded (ADR 0052) at Vetro Live's size, 360 x 680, in a cross-site
//      frame of a host page: a missing image makes the line an error; its
//      button opens the dialog inside the frame, which fits the frame; the
//      host page receives no message with the report.
//
// Needs the threads build (tools/wasm-threads.sh) and target/guest-kernel.
// Chrome: VETRO_CHROME, otherwise the usual paths (SKIP without it; with
// VETRO_REQUIRE_BROWSER=1 an error).
//
//   node tests/web/browser-report.mjs

import { existsSync, mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { appMounts, serve } from '../../tools/web-serve.mjs';
import { check, Fail, root, run } from './lib.mjs';
import { closeChrome, findChrome, launch, openFramed, openPage, Page, serveHost } from './chrome.mjs';

const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));

/** A new tab on `url`; its Workers (nested ones too) followed: `workers` sessionId -> url. */
async function open(cdp, url) {
  const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
  const page = new Page(cdp, sessionId);
  await cdp.send('Page.enable', {}, sessionId);
  const workers = new Map();
  const sessions = new Set([sessionId]);
  cdp.events.add((method, params, session) => {
    if (method === 'Target.attachedToTarget' && sessions.has(session) && params.targetInfo.type === 'worker') {
      sessions.add(params.sessionId);
      workers.set(params.sessionId, params.targetInfo.url);
      cdp.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true }, params.sessionId).catch(() => {});
    }
    if (method === 'Target.detachedFromTarget') workers.delete(params.sessionId);
  });
  await cdp.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true }, sessionId);
  await cdp.send('Page.navigate', { url }, sessionId);
  return { page, targetId, workers };
}

/** Clicks `button` (an id) and waits for the dialog's report; returns its text. */
async function openReport(page, button) {
  const shown = await page.eval(`document.getElementById(${JSON.stringify(button)})?.checkVisibility() ?? false`);
  check(shown, `#${button} is not visible`);
  await page.eval(`document.getElementById(${JSON.stringify(button)}).click()`);
  return page.waitFor('the report shown', () => page.eval(`(() => { const d = document.getElementById('report');
    const t = document.getElementById('report-text').value;
    return d.open && d.checkVisibility() && t.startsWith('Vetro diagnostic report') ? t : null; })()`), 15_000);
}

/**
 * A new tab on `url` where report.mjs answers with text that does not parse;
 * `before`: a script run before the page's own (as openPage).
 */
async function openBrokenReport(cdp, url, before = null) {
  const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
  const page = new Page(cdp, sessionId);
  await cdp.send('Page.enable', {}, sessionId);
  let served = 0;
  cdp.events.add((method, params, session) => {
    if (method !== 'Fetch.requestPaused' || session !== sessionId) return;
    served++;
    cdp.send('Fetch.fulfillRequest', {
      requestId: params.requestId, responseCode: 200, responseHeaders: [{ name: 'Content-Type', value: 'text/javascript' }],
      body: Buffer.from('export const broken = (?<!x)y; this is not JavaScript\n').toString('base64'),
    }, sessionId).catch(() => {});
  });
  await cdp.send('Fetch.enable', { patterns: [{ urlPattern: '*/app/report.mjs*' }] }, sessionId);
  if (before) await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: before }, sessionId);
  await cdp.send('Page.navigate', { url }, sessionId);
  return { page, targetId, served: () => served };
}

/** Clicks `id` as a visitor does (a user gesture: the clipboard and downloads ask for one). */
async function click(cdp, page, id) {
  const r = await cdp.send('Runtime.evaluate', { expression: `document.getElementById(${JSON.stringify(id)}).click()`, userGesture: true }, page.s);
  if (r.exceptionDetails) throw new Fail(`click #${id}: ${r.exceptionDetails.exception?.description ?? r.exceptionDetails.text}`);
}

/** A section's lines (`[name]` up to the blank line after it), or null. */
const section = (text, name) => {
  const at = text.indexOf(`\n[${name}]\n`);
  if (at < 0) return null;
  const body = text.slice(at + name.length + 4);
  const end = body.indexOf('\n\n');
  return (end < 0 ? body : body.slice(0, end)).trim();
};

run(async () => {
  const chrome = findChrome();
  if (!chrome) {
    if (process.env.VETRO_REQUIRE_BROWSER === '1') throw new Fail('Chrome not found (VETRO_CHROME)');
    console.log('SKIP: Chrome not found (VETRO_CHROME)');
    return;
  }
  check(existsSync(join(root, 'target/wasm32-unknown-unknown/release/vetro_wasm_threads.wasm')), 'the threads build is missing: tools/wasm-threads.sh');
  check(existsSync(join(root, 'target/guest-kernel/Image')), 'the guest kernel is missing: target/guest-kernel');
  const srv = await serve({ mounts: appMounts() });
  const profile = mkdtempSync(join(tmpdir(), 'vetro-chrome-report-'));
  const downloads = mkdtempSync(join(tmpdir(), 'vetro-report-downloads-'));
  const { proc, cdp } = await launch(chrome, profile);
  // `marker`: a parameter of the address, which must not reach the report.
  const q = new URLSearchParams({ os: 'linux', cpus: '2', persist: '0', cmdline: 'console=ttyAMA0 vetro.noautotest', autostart: '1', net: 'offline', marker: 'ADDRESS-SECRET-31' });
  try {
    // 1. Healthy.
    const s = await open(cdp, `${srv.url}/app/?${q}`);
    let at = await s.page.until('# ');
    await s.page.type('echo GUEST-TYPED-$((6*7))');
    at = await s.page.until('GUEST-TYPED-42', at);
    await s.page.waitFor('the machine running, its JIT counted', async () => {
      const st = await s.page.state();
      return st?.lifecycle?.state === 'running' && st.stats?.jit && st.stats.parallelCores === 2 ? true : null;
    }, 60_000);
    // The save at rest done: the machine's own work (the saver Worker, its
    // scripts) is not the report's (CI run 50424529274 saw them load).
    await s.page.waitFor('the save at rest', async () => ((await s.page.state()).snapshots.length > 0 ? true : null), 120_000);
    // The clipboard and the downloads, as a visitor's browser allows them.
    await cdp.send('Browser.grantPermissions', { origin: srv.url, permissions: ['clipboardReadWrite', 'clipboardSanitizedWrite'] });
    await cdp.send('Emulation.setFocusEmulationEnabled', { enabled: true }, s.page.s);
    await cdp.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: downloads, eventsEnabled: true });
    // Every request the page and its Workers make from here until the report is saved.
    const requests = [];
    cdp.events.add((method, params, session) => {
      if (method === 'Network.requestWillBeSent' && (session === s.page.s || s.workers.has(session))) {
        requests.push(`${params.request.url} (${session === s.page.s ? 'page' : s.workers.get(session)}, ${params.type})`);
      }
    });
    await cdp.send('Network.enable', {}, s.page.s);
    for (const w of s.workers.keys()) await cdp.send('Network.enable', {}, w).catch(() => {});
    await sleep(1000);
    const before = requests.length;
    const text = await openReport(s.page, 'report-open');
    await click(cdp, s.page, 'report-copy');
    const said = await s.page.waitFor('Copy', () => s.page.eval("document.getElementById('report-said').textContent || null"), 10_000);
    check(said === 'Copied.', `Copy said: ${said}`);
    const clip = await s.page.eval('navigator.clipboard.readText()');
    check(clip === text, `the clipboard holds ${clip.length} characters, the report ${text.length}`);
    await click(cdp, s.page, 'report-download');
    const file = await s.page.waitFor('the downloaded report', () => {
      const f = readdirSync(downloads).find((n) => /^vetro-report-.*\.txt$/.test(n));
      return f ? f : null;
    }, 20_000);
    await sleep(500);
    check(readFileSync(join(downloads, file), 'utf8') === text, `${file} differs from the report shown`);
    const sent = requests.slice(before).filter((u) => !/^(blob|data):/.test(u));
    check(sent.length === 0, `requests while the report was made, copied and saved: ${JSON.stringify(sent)}`);
    // What is in it, and what is not.
    for (const want of ['build: dev', 'appLoaded: true', 'os: linux', 'cores: 2', 'threadsBuild: true', 'jit: true', 'crossOriginIsolated: true',
      'sharedArrayBuffer: true', 'state: running', 'parallelCores: 2', 'userAgent: ', 'threads: ']) {
      check(text.includes(want), `the healthy report lacks "${want}":\n${text}`);
    }
    const jit = section(text, 'jit');
    check(jit && /^calls: \d+$/m.test(jit) && /^blocks: \d+$/m.test(jit), `the JIT counters:\n${jit}`);
    for (const never of ['GUEST-TYPED', 'ADDRESS-SECRET', 'echo ']) check(!text.includes(never), `the report holds "${never}":\n${text}`);
    check(!/[?&][A-Za-z_]+=/.test(text), `a query string in the report:\n${text}`);
    console.log(`healthy: the report (${text.length} characters, ${text.split('\n').length} lines) shown, copied and downloaded with no request; JIT counters, lifecycle, build in it; the typed line and the address's query not`);
    await s.page.eval("document.getElementById('report-close').click()");

    // 2. Core 1's Worker dies: stopped, and the report from the progress line.
    const core = await s.page.waitFor('the core Worker attached', async () => [...s.workers].find(([, u]) => u.includes('core-worker'))?.[0] ?? null, 30_000);
    await cdp.send('Runtime.evaluate', { expression: "setTimeout(() => { throw new Error('test: the core Worker dies'); }, 0); 1" }, core);
    await s.page.waitFor('the machine stopped', async () => ((await s.page.state())?.lifecycle?.state === 'stopped' ? true : null), 60_000);
    await s.page.waitFor('the progress line an error', () => s.page.eval("document.getElementById('progress-line').dataset.kind === 'error' || null"), 10_000);
    const stopped = await openReport(s.page, 'report-error');
    const errors = section(stopped, 'errors');
    check(stopped.includes('state: stopped') && stopped.includes('kind: error') && errors && errors !== '(none)', `the stopped report:\n${stopped}`);
    check(!stopped.includes('GUEST-TYPED') && !stopped.includes('ADDRESS-SECRET'), `the stopped report holds guest or address data:\n${stopped}`);
    console.log(`stopped: the progress line's button shows the report, state stopped, errors: ${JSON.stringify(errors.split('\n'))}`);
    await cdp.send('Target.closeTarget', { targetId: s.targetId }).catch(() => {});

    // 3. A browser without WebAssembly SIMD: the notice, and the report.
    const u = await openPage(cdp, `${srv.url}/app/?os=linux`, { before: 'WebAssembly.validate = () => false;' });
    const blocked = await u.page.waitFor('the unsupported notice', () => u.page.eval(`(() => { const s = window.vetroState;
      return s?.support?.some((i) => i.fatal) && document.getElementById('unsupported').checkVisibility()
        && document.getElementById('progress-line').dataset.kind === 'error' ? { support: s.support, run: s.run ?? null } : null; })()`), 30_000);
    check(blocked.run === null, `an unsupported browser started a machine: ${JSON.stringify(blocked.run)}`);
    check(await u.page.eval("document.getElementById('report-open').checkVisibility()"), 'unsupported: the footer\'s button is not visible');
    const unsup = await openReport(u.page, 'report-error');
    check(unsup.includes('support: id=simd, fatal=true') && unsup.includes('text: Vetro cannot run in this browser') && !unsup.includes('[run]'), `the unsupported report:\n${unsup}`);
    console.log(`unsupported (no WebAssembly SIMD): the notice, no machine, the report with ${JSON.stringify(blocked.support.map((i) => i.id))}`);
    await cdp.send('Target.closeTarget', { targetId: u.targetId }).catch(() => {});

    // 4. report.mjs cannot load: the app and the notice do not depend on it.
    const b = await openBrokenReport(cdp, `${srv.url}/app/?${new URLSearchParams({ os: 'linux', cpus: '1', persist: '0', net: 'offline', cmdline: 'console=ttyAMA0 vetro.noautotest', autostart: '1' })}`);
    await b.page.until('# ');
    await b.page.type('echo STILL-$((6*7))');
    await b.page.until('STILL-42');
    check(b.served() > 0, 'report.mjs was never asked for: the broken answer was not tried');
    const dead = await b.page.eval("({ footer: document.getElementById('report-open').checkVisibility(), api: !!window.vetroReport })");
    check(!dead.footer && !dead.api, `with report.mjs broken: ${JSON.stringify(dead)}`);
    await cdp.send('Target.closeTarget', { targetId: b.targetId }).catch(() => {});
    const bu = await openBrokenReport(cdp, `${srv.url}/app/?os=linux`, 'WebAssembly.validate = () => false;');
    await bu.page.waitFor('the unsupported notice with report.mjs broken', () => bu.page.eval(`document.getElementById('unsupported')?.checkVisibility()
      && document.getElementById('progress-line').dataset.kind === 'error' && !document.getElementById('report-open').checkVisibility() || null`), 30_000);
    check(bu.served() > 0, 'unsupported: report.mjs was never asked for');
    console.log('report.mjs broken: the Linux demo starts and answers, the unsupported notice shows, the report\'s buttons stay hidden');
    await cdp.send('Target.closeTarget', { targetId: bu.targetId }).catch(() => {});

    // 5. Embedded at Vetro Live's size, cross-site: the dialog in the frame, nothing to the host.
    const host = await serveHost();
    try {
      const port = new URL(srv.url).port;
      const frameUrl = `http://localhost:${port}/app/?embed=1&cpus=1&manifest=${encodeURIComponent(`http://localhost:${port}/none/manifest.json`)}`;
      const f = await openFramed(cdp, host.url, frameUrl);
      await cdp.send('Emulation.setDeviceMetricsOverride', { width: 360, height: 680, deviceScaleFactor: 1, mobile: false }, f.host.s);
      await f.host.eval("window.seen = []; addEventListener('message', (e) => { try { window.seen.push(JSON.stringify(e.data)); } catch { window.seen.push(String(e.data)); } }); 1");
      await f.frame.waitFor('the embedded error line', () => f.frame.eval(`document.documentElement.classList.contains('embed')
        && document.getElementById('progress-line')?.dataset.kind === 'error' && document.getElementById('report-error').checkVisibility() || null`), 120_000);
      const embText = await openReport(f.frame, 'report-error');
      const box = await f.frame.eval(`(() => { const d = document.getElementById('report').getBoundingClientRect(); const t = document.getElementById('report-text');
        const r = t.getBoundingClientRect(); const v = (id) => document.getElementById(id).checkVisibility();
        return { w: innerWidth, h: innerHeight, dialog: [d.left, d.top, d.width, d.height].map(Math.round), text: [Math.round(r.width), Math.round(r.height)],
          wraps: getComputedStyle(t).whiteSpace, wide: t.scrollWidth > t.clientWidth + 1, buttons: ['report-copy', 'report-download', 'report-close'].every(v) }; })()`);
      check(box.w === 360 && box.h === 680, `the frame is ${box.w} x ${box.h}`);
      check(box.dialog[0] >= 0 && box.dialog[1] >= 0 && box.dialog[0] + box.dialog[2] <= box.w && box.dialog[1] + box.dialog[3] <= box.h, `the dialog leaves the frame: ${JSON.stringify(box)}`);
      check(box.dialog[2] >= 340 && box.dialog[3] >= 650 && box.text[1] >= 300 && !box.wide && box.buttons, `the dialog in the frame: ${JSON.stringify(box)}`);
      check(embText.includes('embedded: true') && embText.includes('kind: error'), `the embedded report:\n${embText}`);
      await click(cdp, f.frame, 'report-copy');
      const embSaid = await f.frame.waitFor('Copy in the frame', () => f.frame.eval("document.getElementById('report-said').textContent || null"), 10_000);
      await sleep(1000);
      const seen = await f.host.eval('window.seen');
      check(!seen.some((m) => /diagnostic|vetro-report/i.test(m)), `the host page received the report: ${JSON.stringify(seen)}`);
      console.log(`embedded 360 x 680 (cross-site frame): the error line's button opens the dialog at ${box.dialog.join(', ')} (left, top, width, height), text box ${box.text.join(' x ')}, wrapped; Copy: "${embSaid}"; host page messages after it: ${seen.length}, none with the report`);
      f.done();
      await cdp.send('Target.closeTarget', { targetId: f.targetId }).catch(() => {});
    } finally {
      await host.close();
    }
  } finally {
    await closeChrome(proc, cdp, profile);
    await srv.close();
  }
});
