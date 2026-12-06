#!/usr/bin/env node
// An embedded phone with its cores in parallel by default (ADR 0076): the app
// in a cross-site frame (`localhost`) on a host page (`127.0.0.1`) that sends
// no isolation headers, the app's server without COOP/COEP (as GitHub Pages).
//
//   1. `?os=linux&embed=1` (the default `cpus=auto`; `&cpus=2` on a host
//      with fewer than 6 threads, where auto runs one core unisolated): the app's service worker
//      adds Document-Isolation-Policy to the frame's navigation, the frame
//      reloads once before the app starts (main.mjs loaded once, by the
//      reloaded page: nothing heavy fetched, no machine started before), it is cross-origin isolated, auto picks
//      the cores the standalone page would (navigator.hardwareConcurrency),
//      the M3 kernel boots with them in Workers of their own, the guest sees
//      them and they run in parallel.
//   2. The same with `&dip=0`: no worker, no reload, not isolated, one core,
//      as before ADR 0076.
//   3. For comparison, the standalone page isolated by COOP/COEP from the
//      server with the same core count: two busy shells take as long as in
//      the embedded phone (DIP's cores run as COOP/COEP's do).
//
// Needs the threads build (tools/wasm-threads.sh) and target/guest-kernel.
// Chrome: VETRO_CHROME, otherwise the usual paths (SKIP without it; with
// VETRO_REQUIRE_BROWSER=1 an error).
//
//   node tests/web/browser-dip-embed.mjs

import { existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import os from 'node:os';
import { appMounts, serve } from '../../tools/web-serve.mjs';
import { autoCpus } from '../../web/app/launch.mjs';
import { check, Fail, root, run } from './lib.mjs';
import { closeChrome, findChrome, launch, openFramed, openPage, serveHost } from './chrome.mjs';

// The app's module loaded by the frame (the server sees each load): once,
// after the isolation reload; twice if the page started before it.
let appLoads = 0;

const BUSY = '(i=0; while [ $i -lt 30000 ]; do i=$((i+1)); done) & (i=0; while [ $i -lt 30000 ]; do i=$((i+1)); done) & wait';

/**
 * Types a line into the frame's console. The embedded phone hides the console
 * (only the screen shows), so the line goes in as a paste on it: the app's
 * own handler sends it to the serial port.
 */
async function type(_host, frame, line) {
  await frame.eval(`(() => {
    const dt = new DataTransfer();
    dt.setData('text/plain', ${JSON.stringify(`${line}\n`)});
    document.getElementById('console').dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
  })()`);
}

/**
 * Boots the Linux phone at `url`, in a frame of the host page (`hostUrl`) or
 * at the top level (no `hostUrl`), and times two busy shells.
 */
async function phoneRun(cdp, hostUrl, url, cores) {
  let host, frame, targetId, done = () => {};
  if (hostUrl) {
    ({ host, frame, targetId, done } = await openFramed(cdp, hostUrl, url));
    check(await host.eval('crossOriginIsolated') === false, 'the host page is isolated: the test is wrong');
  } else {
    ({ page: frame, targetId } = await openPage(cdp, url));
  }
  const t0 = Date.now();
  // Through the worker's reload: wait for a document with the console.
  await frame.waitFor('the app in the frame', async () => (await frame.eval("!!document.getElementById('console') && !!window.vetroState").catch(() => false)) || null, 60_000);
  let at = await frame.until('# ');
  const prompt = (Date.now() - t0) / 1000;
  const state = await frame.eval(`({ coi: crossOriginIsolated, ctrl: !!navigator.serviceWorker?.controller, nav: performance.getEntriesByType('navigation')[0]?.type,
    threads: navigator.hardwareConcurrency, status: document.getElementById('status').textContent })`);
  await type(host, frame, 'echo VETRO-NPROC-$(nproc)');
  // The M3 kernel is built for two processors at most (CONFIG_NR_CPUS=2).
  at = await frame.until(`VETRO-NPROC-${Math.min(cores, 2)}`, at);
  // After the snapshot at the prompt (saved in the background), warm the
  // shell once, then time the two busy loops three times; the median.
  // (The needles are computed by the shell: the echoed command line must not match.)
  await frame.waitFor('snapshot at the prompt', async () => (await frame.state())?.snapshots?.[0], 120_000);
  // The snapshot is saved with the cores in turns; then they go parallel again.
  if (cores > 1) {
    await frame.waitFor('cores in parallel', async () => (await frame.state())?.stats?.parallelCores === cores || null, 120_000)
      .catch(async (e) => {
        throw new Fail(`${e.message}: status "${await frame.eval("document.getElementById('status').textContent")}"`);
      });
  }
  await type(host, frame, `${BUSY}; echo VETRO-WARM-$((40+2))`);
  at = await frame.until('VETRO-WARM-42', at);
  const times = [];
  for (let i = 0; i < 3; i++) {
    const t1 = Date.now();
    await type(host, frame, `${BUSY}; echo VETRO-PAR${i}-$((40+2))`);
    at = await frame.until(`VETRO-PAR${i}-42`, at);
    times.push((Date.now() - t1) / 1000);
  }
  const busy = times.sort((a, b) => a - b)[1];
  const parallel = (await frame.state())?.stats?.parallelCores ?? 0;
  await cdp.send('Target.closeTarget', { targetId });
  done();
  return { ...state, prompt, busy, parallel };
}

run(async () => {
  const chrome = findChrome();
  if (!chrome) {
    if (process.env.VETRO_REQUIRE_BROWSER === '1') throw new Fail('Chrome not found (VETRO_CHROME)');
    console.log('SKIP: Chrome not found (VETRO_CHROME)');
    return;
  }
  check(existsSync(join(root, 'target/wasm32-unknown-unknown/release/vetro_wasm_threads.wasm')), 'the threads build is missing: tools/wasm-threads.sh');
  check(existsSync(join(root, 'target/guest-kernel/Image')), 'the guest kernel is missing: target/guest-kernel');
  const app = await serve({ mounts: appMounts(), isolation: false, onRequest: (r) => { if (r.path === '/app/main.mjs' && r.method === 'GET') appLoads++; } });
  const appPort = new URL(app.url).port;
  const hostSrv = await serveHost();
  const hostUrl = hostSrv.url;
  const q = new URLSearchParams({ os: 'linux', embed: '1', cmdline: 'console=ttyAMA0 vetro.noautotest', autostart: '1' });
  const frameUrl = (extra) => `http://localhost:${appPort}/app/?${q}${extra}`;
  // Each case in a fresh profile: nothing saved by the other one.
  const fresh = async (fn) => {
    const profile = mkdtempSync(join(tmpdir(), 'vetro-chrome-dip-embed-'));
    const { proc, cdp } = await launch(chrome, profile);
    try {
      const { product } = await cdp.send('Browser.getVersion');
      return { product, ...(await fn(cdp)) };
    } finally {
      await closeChrome(proc, cdp, profile);
    }
  };
  // auto's rule (launch.mjs autoCpus): 4 from 8 threads, 2 from 6, else 1
  // (unisolated, as cpus=1): below 6 threads the test asks for 2 cores.
  const threads = os.availableParallelism();
  const auto = autoCpus(threads) > 1 ? autoCpus(threads) : 2;
  const ask = autoCpus(threads) > 1 ? '' : '&cpus=2';
  try {
    appLoads = 0;
    const emb = await fresh((cdp) => phoneRun(cdp, hostUrl, frameUrl(ask), auto));
    const product = emb.product;
    console.log(`${product}, embedded, default: isolated ${emb.coi}, controlled ${emb.ctrl}, navigation "${emb.nav}", ${emb.parallel} cores in parallel (${ask ? 'cpus=2' : 'auto'}, ${emb.threads} threads), app loaded ${appLoads}x, prompt in ${emb.prompt.toFixed(1)} s, two busy shells ${emb.busy.toFixed(1)} s`);
    check(emb.coi && emb.ctrl, 'the embedded phone is not cross-origin isolated by the service worker');
    check(emb.nav === 'reload', `the embedded phone was not reloaded once (navigation "${emb.nav}")`);
    check(appLoads === 1, `the app was loaded ${appLoads} times: it started before the isolation reload`);
    check(emb.parallel === auto, `${emb.parallel} cores in parallel, auto picks ${auto}`);

    appLoads = 0;
    const off = await fresh((cdp) => phoneRun(cdp, hostUrl, frameUrl('&dip=0'), 1));
    console.log(`${product}, embedded, dip=0: isolated ${off.coi}, controlled ${off.ctrl}, navigation "${off.nav}", ${off.parallel || 1} core, app loaded ${appLoads}x, two busy shells ${off.busy.toFixed(1)} s`);
    check(!off.coi && !off.ctrl && off.nav === 'navigate', 'dip=0: a worker, a reload or isolation');

    const iso = await serve({ mounts: appMounts() });
    let top;
    try {
      const tq = new URLSearchParams({ os: 'linux', cmdline: 'console=ttyAMA0 vetro.noautotest', autostart: '1', ...(ask ? { cpus: '2' } : {}) });
      top = await fresh((cdp) => phoneRun(cdp, null, `${iso.url}/app/?${tq}`, auto));
    } finally {
      await iso.close();
    }
    console.log(`${product}, standalone with COOP/COEP, default: ${top.parallel} cores in parallel, two busy shells ${top.busy.toFixed(1)} s`);
    check(emb.busy < 1.5 * top.busy, `two busy shells: embedded ${emb.busy} s, standalone ${top.busy} s`);
    console.log(`embedded phone: ${auto} cores in parallel by default (Document-Isolation-Policy from the service worker, one reload before the start), one with dip=0`);
  } finally {
    await app.close();
    await hostSrv.close();
  }
});
