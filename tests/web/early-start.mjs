#!/usr/bin/env node
// Click to usable machine, measured on the GitHub Pages site as Pages serves
// it (tools/pages/build.sh; under /Vetro/, no COOP/COEP, `max-age=600` and
// 304 revalidation: `serve({ pages: true })`), in headless Chrome, ADR 0079.
//
//   node tests/web/early-start.mjs [--site target/pages] [--runs 3]
//        [--os linux|android] [--port 0] [--json out.json]
//
// Each run: a fresh Chrome profile, the landing page, a real click (mouse
// moved over the link, then pressed) on the Linux demo link (`--os linux`)
// or on "Launch Vetro" (`--os android`), and the time until the machine is
// usable: the shell's prompt for Linux, "Ready" on the progress line for
// Android. That is the first visit; then Chrome is closed and started again
// on the same profile (the HTTP cache, the WebAssembly code cache, the
// service worker and OPFS kept) and the same click is the repeat visit.
// Printed per visit: click to usable, the document loads it took (2 = the
// isolation reload), the emulator module's fetch and compile (the Worker's
// `times.wasm`) and, with `VETRO_EARLY_TRACE=1`, the page's own milestones.
//
// The Android phone comes from R2, whose CORS allows the origin
// http://127.0.0.1:8080 only: `--os android` needs `--port 8080`.

import { existsSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { serve } from '../../tools/web-serve.mjs';
import { findChrome, launch, openPage } from './chrome.mjs';
import { Fail, root, run } from './lib.mjs';

const args = process.argv.slice(2);
const opt = (n, d) => (args.includes(n) ? args[args.indexOf(n) + 1] : d);

/** Closes Chrome and keeps its profile (the repeat visit starts it again). */
async function quit(proc, cdp) {
  const exited = proc.exitCode !== null ? Promise.resolve() : new Promise((ok) => proc.once('exit', ok));
  await Promise.race([cdp.send('Browser.close').catch(() => {}), new Promise((ok) => setTimeout(ok, 5000))]);
  cdp.close();
  await Promise.race([exited, new Promise((ok) => setTimeout(ok, 10_000))]);
  try {
    process.kill(-proc.pid, 'SIGKILL');
  } catch {}
  await new Promise((ok) => setTimeout(ok, 500));
}

/** Bytes in Chrome's WebAssembly code cache of `profile` (its files under Default/Code Cache/wasm). */
function wasmCacheBytes(profile) {
  const dir = join(profile, 'Default', 'Code Cache', 'wasm');
  if (!existsSync(dir)) return 0;
  let n = 0;
  for (const f of readdirSync(dir, { recursive: true })) {
    const st = statSync(join(dir, f));
    if (st.isFile()) n += st.size;
  }
  return n;
}

/** A real click on the first element matching `selector`: mouse over it, a pause, press and release. */
async function click(page, selector, hoverMs) {
  const box = await page.eval(`(() => { const e = document.querySelector(${JSON.stringify(selector)}); e.scrollIntoView({ block: 'center', behavior: 'instant' });
    const r = e.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
  const send = (type, extra = {}) => page.cdp.send('Input.dispatchMouseEvent', { type, x: box.x, y: box.y, button: 'left', ...extra }, page.s);
  await send('mouseMoved', { button: 'none' });
  if (hoverMs) await new Promise((ok) => setTimeout(ok, hoverMs));
  const t0 = Date.now();
  await send('mousePressed', { clickCount: 1 });
  await send('mouseReleased', { clickCount: 1 });
  return t0;
}

/** One visit: landing page, click, until usable. */
async function visit({ cdp, base, os, hoverMs }) {
  // `--landing ?early=0`: the landing page's own query (ADR 0079 off).
  const { page, targetId } = await openPage(cdp, `${base}/Vetro/${opt('--landing', '')}`);
  await page.waitFor('the landing page', () => page.eval("document.readyState === 'complete' && !!document.querySelector('a.button')"), 30_000);
  // What the visitor does before the click: reads the page for a moment.
  await new Promise((ok) => setTimeout(ok, Number(opt('--dwell', '1500'))));
  let loads = 0;
  const onNav = (method, params, s) => {
    if (s === page.s && method === 'Page.frameNavigated' && !params.frame.parentId && params.frame.url.includes('/app/')) loads++;
  };
  cdp.events.add(onNav);
  // The requests' start times (wall clock), the page's and its Workers'.
  const reqs = [];
  const onNet = (method, params, s) => {
    if (method === 'Target.attachedToTarget' && params.targetInfo.type === 'worker') {
      cdp.send('Network.enable', {}, params.sessionId).catch(() => {});
      cdp.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true }, params.sessionId).catch(() => {});
    }
    if (method === 'Network.requestWillBeSent') reqs.push({ url: params.request.url, at: params.wallTime * 1000, s });
  };
  cdp.events.add(onNet);
  await cdp.send('Network.enable', {}, page.s);
  await cdp.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true }, page.s);
  // `--href app/?...`: a link of the landing page's own to another address of the app.
  if (opt('--href')) await page.eval(`document.querySelector('.hero, main, body').prepend(Object.assign(document.createElement('a'), { id: 'early-link', href: ${JSON.stringify(opt('--href'))}, textContent: 'link' }))`);
  const t0 = await click(page, opt('--href') ? '#early-link' : os === 'linux' ? 'a.demo' : 'a.button', hoverMs);
  // `--until download`: until the phone's download has begun (Android), not until it is usable.
  const failed = "(document.getElementById('progress-line')?.dataset.kind === 'error' && 'error: ' + window.vetroState.progress)";
  const usable = os === 'linux' ? "(document.getElementById('console')?.textContent ?? '').includes('# ')"
    : `/^${opt('--until') === 'download' ? '(Downloading the phone|Ready)' : 'Ready'}/.test(window.vetroState?.progress ?? '') || ${failed}`;
  // Polled every 25 ms (Page.waitFor's 200 ms would round every time up to it).
  let ok = false;
  for (const end = Date.now() + (os === 'linux' ? 120_000 : 900_000); !ok; await new Promise((r) => setTimeout(r, 25))) {
    if (Date.now() > end) throw new Fail(`no usable machine in time (progress: ${await page.eval('window.vetroState?.progress').catch(() => '?')})`);
    ok = await page.eval(`(() => { try { return ${usable}; } catch { return false; } })()`).catch(() => false);
    if (process.env.VETRO_EARLY_TRACE === '1' && Math.random() < 0.01) console.log(`  … ${await page.eval('window.vetroState?.progress').catch(() => '?')}`);
  }
  const t1 = Date.now();
  if (typeof ok === 'string') throw new Fail(ok);
  cdp.events.delete(onNav);
  cdp.events.delete(onNet);
  // When each step's first request left, from the click.
  const STEPS = [['app', /\/app\/(\?|$)/], ['sw', /coi-serviceworker\.js/], ['main', /\/app\/main\.mjs/], ['worker', /\/app\/worker\.mjs/],
    ['wasm', /\.wasm$/], ['kernel', /\/guest\/Image$/], ['manifest', /manifest\.json$/], ['lookup', /snapshots\/[0-9a-f]+\.json$/],
    ['hint', /\.jithint|jit-hint|hint/], ['snap', /\.snap($|\?)/]];
  const steps = {};
  for (const [name, re] of STEPS) {
    const r = reqs.find((x) => re.test(x.url) && x.at >= t0);
    if (r) steps[name] = Math.round(r.at - t0);
  }
  const info = await page.eval(`(() => { const n = performance.getEntriesByType('navigation')[0];
    return { type: n?.type, origin: performance.timeOrigin, isolated: crossOriginIsolated, controlled: !!navigator.serviceWorker?.controller,
      prerendered: n?.activationStart > 0, boot: window.vetroState?.boot ?? null, trace: window.vetroEarly ?? null,
      cpus: window.vetroState?.stats?.parallelCores ?? null }; })()`);
  // `--stay ms`: the page kept open after it is usable (the code cache is written in the background).
  await new Promise((ok) => setTimeout(ok, Number(opt('--stay', '0'))));
  // `--histograms Wasm`: Chrome's own counters (the code cache's hits and misses).
  const hist = opt('--histograms') ? (await cdp.send('Browser.getHistograms', { query: opt('--histograms') })).histograms
    .map((h) => `${h.name}: ${h.buckets.map((b) => `${b.low}x${b.count}`).join(' ')}`) : null;
  await cdp.send('Target.closeTarget', { targetId });
  return { hist, ms: t1 - t0, loads, steps, docStart: info.origin - t0, wasm: info.boot?.times?.wasm ?? null, ...info };
}

run(async () => {
  const site = opt('--site', join(root, 'target/pages'));
  const runs = Number(opt('--runs', '3'));
  const os = opt('--os', 'linux');
  const hoverMs = Number(opt('--hover', '0'));
  const chrome = findChrome();
  if (!chrome) throw new Fail('Chrome not found (VETRO_CHROME)');
  // `--base URL`: another copy of the site (the live one, as a reference).
  const srv = opt('--base') ? { url: opt('--base').replace(/\/Vetro\/?$/, ''), close: async () => {} }
    : await serve({ mounts: [['/Vetro/', site]], isolation: false, pages: true, port: Number(opt('--port', '0')), latencyMs: Number(opt('--latency', '0')) });
  const results = [];
  try {
    for (let i = 0; i < runs; i++) {
      const profile = mkdtempSync(join(tmpdir(), 'vetro-early-'));
      try {
        for (const kind of ['first', 'repeat']) {
          const { proc, cdp } = await launch(chrome, profile, { webgl: os === 'android' });
          let r;
          try {
            if (i === 0 && kind === 'first') console.log((await cdp.send('Browser.getVersion')).product);
            r = { run: i + 1, kind, ...(await visit({ cdp, base: srv.url, os, hoverMs })) };
          } finally {
            await quit(proc, cdp);
          }
          r.codeCache = wasmCacheBytes(profile);
          results.push(r);
          console.log(`run ${r.run} ${kind.padEnd(6)}: click to usable ${(r.ms / 1000).toFixed(2)} s, ${r.loads} load(s) of the app, final document at +${r.docStart.toFixed(0)} ms` +
            `${r.prerendered ? ' (prerendered)' : ''}, wasm ${r.wasm?.toFixed(0)} ms, isolated ${r.isolated}, cores ${r.cpus ?? '?'}, wasm code cache after it ${(r.codeCache / 2 ** 20).toFixed(1)} MiB` +
            `\n  requests from the click (ms): ${JSON.stringify(r.steps)}` +
            (r.hist ? `\n  ${r.hist.join('\n  ')}` : '') +
            (process.env.VETRO_EARLY_TRACE === '1' ? `\n  ${JSON.stringify({ boot: r.boot?.times, trace: r.trace })}` : ''));
        }
      } finally {
        rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
      }
    }
  } finally {
    await srv.close();
  }
  const med = (xs) => {
    const s = [...xs].sort((a, b) => a - b);
    return s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2;
  };
  for (const kind of ['first', 'repeat']) {
    const xs = results.filter((r) => r.kind === kind);
    const ms = xs.map((r) => r.ms);
    const w = xs.map((r) => r.wasm ?? NaN);
    console.log(`${kind}: click to usable median ${(med(ms) / 1000).toFixed(2)} s (min ${(Math.min(...ms) / 1000).toFixed(2)}, max ${(Math.max(...ms) / 1000).toFixed(2)}, n=${ms.length});` +
      ` final document at median +${med(xs.map((r) => r.docStart)).toFixed(0)} ms; wasm median ${med(w).toFixed(0)} ms (${w.map((x) => x.toFixed(0)).join(', ')})`);
  }
  if (opt('--json')) writeFileSync(opt('--json'), JSON.stringify(results, null, 1));
});
