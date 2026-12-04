#!/usr/bin/env node
// An embedded phone with two cores in parallel (ADR 0076, proposed): the app
// in a cross-site frame (`localhost`) on a host page (`127.0.0.1`) that sends
// no isolation headers, the app's server without COOP/COEP (as GitHub Pages).
//
//   1. `?os=linux&embed=1&cpus=2` (today): the frame is never isolated (the
//      worker's COOP/COEP cannot isolate a frame in a page that is not), so
//      the phone starts with one core and says so.
//   2. The same with `&dip=1`: the service worker adds
//      Document-Isolation-Policy to the frame's navigation, the frame reloads
//      once and is cross-origin isolated, the M3 kernel boots with core 1 in
//      a Worker of its own, the guest sees two processors and the cores run
//      in parallel. Two busy shells are timed in both cases (one core in 1,
//      two in 2).
//   3. For comparison, the standalone page with two cores and one, isolated
//      by COOP/COEP from the server, and with `dip=1` on the server without
//      headers (DIP instead of COOP/COEP at the top level). (The embed API's `vetro:ready` is Android's: the Android
//      run checks it, tools/aosp/dip-embed.mjs.)
//
// Needs the threads build (tools/wasm-threads.sh) and target/guest-kernel.
// Chrome: VETRO_CHROME, otherwise the usual paths (SKIP without it; with
// VETRO_REQUIRE_BROWSER=1 an error).
//
//   node tests/web/browser-dip-embed.mjs

import { existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { appMounts, serve } from '../../tools/web-serve.mjs';
import { check, Fail, root, run } from './lib.mjs';
import { closeChrome, findChrome, launch, openFramed, openPage, serveHost } from './chrome.mjs';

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
  const state = await frame.eval('({ coi: crossOriginIsolated, ctrl: !!navigator.serviceWorker?.controller, status: document.getElementById("status").textContent })');
  await type(host, frame, 'echo VETRO-NPROC-$(nproc)');
  at = await frame.until(`VETRO-NPROC-${cores}`, at);
  // After the snapshot at the prompt (saved in the background), warm the
  // shell once, then time the two busy loops three times; the median.
  // (The needles are computed by the shell: the echoed command line must not match.)
  await frame.waitFor('snapshot at the prompt', async () => (await frame.state())?.snapshots?.[0], 120_000);
  // The snapshot is saved with the cores in turns; then they go parallel again.
  if (cores === 2) {
    await frame.waitFor('cores in parallel', async () => (await frame.state())?.stats?.parallelCores === 2 || null, 120_000)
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
  const app = await serve({ mounts: appMounts(), isolation: false });
  const appPort = new URL(app.url).port;
  const hostSrv = await serveHost();
  const hostUrl = hostSrv.url;
  const q = new URLSearchParams({ os: 'linux', embed: '1', cpus: '2', cmdline: 'console=ttyAMA0 vetro.noautotest', autostart: '1' });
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
  try {
    const one = await fresh((cdp) => phoneRun(cdp, hostUrl, frameUrl(''), 1));
    const product = one.product;
    console.log(`${product}, embedded, cpus=2 without dip: isolated ${one.coi}, ${one.parallel || 1} core, prompt in ${one.prompt.toFixed(1)} s, two busy shells ${one.busy.toFixed(1)} s`);
    check(!one.coi, 'without dip=1 the frame is isolated: the control is wrong');

    const two = await fresh((cdp) => phoneRun(cdp, hostUrl, frameUrl('&dip=1'), 2));
    console.log(`${product}, embedded, cpus=2 with dip=1: isolated ${two.coi}, controlled ${two.ctrl}, ${two.parallel} cores in parallel, prompt in ${two.prompt.toFixed(1)} s, two busy shells ${two.busy.toFixed(1)} s`);
    check(two.coi && two.ctrl, 'with dip=1 the frame is not cross-origin isolated by the service worker');
    check(two.parallel === 2, 'with dip=1 the cores are not in parallel');
    // For comparison: the standalone page isolated by COOP/COEP from the
    // server, the same machine with two cores, then with one. The embedded
    // phone with DIP must run its two cores as the standalone one does.
    const iso = await serve({ mounts: appMounts() });
    const standalone = {};
    try {
      for (const cpus of ['2', '1']) {
        const top = new URLSearchParams({ os: 'linux', cpus, cmdline: 'console=ttyAMA0 vetro.noautotest', autostart: '1' });
        const r = await fresh((cdp) => phoneRun(cdp, null, `${iso.url}/app/?${top}`, Number(cpus)));
        standalone[cpus] = r.busy;
        console.log(`${product}, standalone with COOP/COEP, cpus=${cpus}: ${r.parallel || 1} core(s), two busy shells ${r.busy.toFixed(1)} s`);
      }
    } finally {
      await iso.close();
    }
    // The standalone page on a server without headers (GitHub Pages) with
    // dip=1: isolated by DIP instead of COOP/COEP, same single reload.
    const topDip = new URLSearchParams({ os: 'linux', cpus: '2', cmdline: 'console=ttyAMA0 vetro.noautotest', autostart: '1', dip: '1' });
    const td = await fresh((cdp) => phoneRun(cdp, null, `${app.url}/app/?${topDip}`, 2));
    console.log(`${product}, standalone without server headers, cpus=2 with dip=1: isolated ${td.coi}, controlled ${td.ctrl}, ${td.parallel} cores in parallel, two busy shells ${td.busy.toFixed(1)} s`);
    check(td.coi && td.ctrl && td.parallel === 2, 'standalone with dip=1: not isolated or not in parallel');
    check(two.busy < 1.5 * standalone['2'], `two busy shells: embedded with DIP ${two.busy} s, standalone with COOP/COEP ${standalone['2']} s`);
    console.log(`embedded phone: two cores in parallel with Document-Isolation-Policy from the service worker, two busy shells in ${two.busy.toFixed(1)} s (standalone with COOP/COEP: ${standalone['2'].toFixed(1)} s)`);
  } finally {
    await app.close();
    await hostSrv.close();
  }
});
