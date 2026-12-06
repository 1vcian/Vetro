#!/usr/bin/env node
// Cross-origin isolation where the host sends no COOP/COEP headers (GitHub
// Pages, ADR 0042): the app's copy of coi-serviceworker must control the app
// page and make it isolated when cores are asked for, and the cores must then
// really run in parallel. The app's server (tools/web-serve.mjs) without its
// isolation headers stands in for Pages.
//
//   1. `/app/?cpus=2`: the page is controlled by the service worker and
//      cross-origin isolated. Served from app/vendor/ its scope was
//      app/vendor/, the page was never controlled and never isolated (the
//      live site always fell back to one core).
//   2. `/app/?os=linux&cpus=2`: the M3 kernel boots with core 1 in a Worker of
//      its own, the app says the two cores run in parallel, the guest sees two
//      processors and two busy shells finish. The core Worker's script was
//      web/node/core-worker.mjs, outside the service worker's scope app/: it
//      arrived without COEP, Chrome refused it (ERR_BLOCKED_BY_RESPONSE,
//      coep-frame-resource-needs-coep-header) and the machine waited for it
//      forever with no console output (the live site with ?cpus=2).
//
// Needs the threads build (tools/wasm-threads.sh) and target/guest-kernel.
// Chrome: VETRO_CHROME, otherwise the usual paths (SKIP without it; with
// VETRO_REQUIRE_BROWSER=1 an error).
//
//   node tests/web/browser-isolation.mjs

import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { appMounts, serve } from '../../tools/web-serve.mjs';
import { check, Fail, root, run } from './lib.mjs';
import { closeChrome, findChrome, launch, openPage } from './chrome.mjs';

run(async () => {
  const chrome = findChrome();
  if (!chrome) {
    if (process.env.VETRO_REQUIRE_BROWSER === '1') throw new Fail('Chrome not found (VETRO_CHROME)');
    console.log('SKIP: Chrome not found (VETRO_CHROME)');
    return;
  }
  const threads = join(root, 'target/wasm32-unknown-unknown/release/vetro_wasm_threads.wasm');
  check(existsSync(threads), 'the threads build is missing: tools/wasm-threads.sh');
  check(existsSync(join(root, 'target/guest-kernel/Image')), 'the guest kernel is missing: target/guest-kernel');
  const srv = await serve({ mounts: appMounts(), isolation: false });
  const profile = mkdtempSync(join(tmpdir(), 'vetro-chrome-isolation-'));
  const { proc, cdp } = await launch(chrome, profile);
  try {
    const { page, targetId } = await openPage(cdp, `${srv.url}/app/?cpus=2&autostart=0`);
    // The service worker installs, then reloads the page once under it.
    const state = await page.waitFor('the page isolated', async () => {
      const s = await page.eval('({ iso: globalThis.crossOriginIsolated === true, ctrl: !!navigator.serviceWorker?.controller })').catch(() => null);
      return s?.iso ? s : null;
    }, 30_000).catch(async () => {
      const s = await page.eval(`(async () => ({ iso: crossOriginIsolated, ctrl: !!navigator.serviceWorker?.controller, scopes: (await navigator.serviceWorker.getRegistrations()).map((r) => r.scope) }))()`);
      throw new Fail(`the app page is not cross-origin isolated without server headers: ${JSON.stringify(s)}`);
    });
    check(state.ctrl, 'the page is controlled by the service worker');
    console.log('no server headers: the app page is controlled by coi-serviceworker and cross-origin isolated');
    // The default (`cpus` absent: auto) isolates too, on a host with 6+ threads.
    const threads = await page.eval('navigator.hardwareConcurrency');
    if (threads >= 6) {
      const { page: p2, targetId: t2 } = await openPage(cdp, `${srv.url}/app/?autostart=0&fresh=1`);
      await p2.waitFor('the default page isolated', async () => ((await p2.eval('globalThis.crossOriginIsolated === true').catch(() => false)) || null), 30_000)
        .catch(() => { throw new Fail('the default page (cpus=auto) is not cross-origin isolated'); });
      console.log(`default page (auto, ${threads} threads): isolated`);
      await cdp.send('Target.closeTarget', { targetId: t2 });
    }

    // 2. Two cores in parallel under the service worker's isolation (one
    // tab of the app at a time).
    await cdp.send('Target.closeTarget', { targetId });
    const blocked = [];
    const q = new URLSearchParams({ os: 'linux', cpus: '2', cmdline: 'console=ttyAMA0 vetro.noautotest', autostart: '1' });
    const t0 = Date.now();
    const { page: linux } = await openPage(cdp, `${srv.url}/app/?${q}`);
    // Requests the page or its Workers could not load (the refused core
    // Worker script among them), for the failure message.
    const urls = new Map();
    cdp.events.add((method, params, session) => {
      if (method === 'Target.attachedToTarget') cdp.send('Network.enable', {}, params.sessionId).catch(() => {});
      if (method === 'Network.requestWillBeSent') urls.set(params.requestId, params.request.url);
      if (method === 'Network.loadingFailed') blocked.push(`${urls.get(params.requestId) ?? '?'}: ${params.errorText} ${params.blockedReason ?? ''}`);
    });
    await cdp.send('Network.enable', {}, linux.s);
    await cdp.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true }, linux.s);
    const failed = () => (blocked.length ? `; failed loads: ${blocked.join(', ')}` : '');
    check(await linux.eval('crossOriginIsolated'), 'the Linux page is not cross-origin isolated');
    check(await linux.eval('!!navigator.serviceWorker.controller'), 'the Linux page is not controlled by the service worker');
    let at = await linux.until('# ').catch((e) => {
      throw new Fail(`${e.message}${failed()}`);
    });
    console.log(`two cores, isolation from the service worker: prompt in ${((Date.now() - t0) / 1000).toFixed(1)} s`);
    await linux.waitFor('cores in parallel', async () => (await linux.state())?.stats?.parallelCores === 2 || null, 60_000)
      .catch(async (e) => {
        throw new Fail(`${e.message}: status "${await linux.eval("document.getElementById('status').textContent")}"${failed()}`);
      });
    await linux.type('echo VETRO-NPROC-$(nproc)');
    at = await linux.until('VETRO-NPROC-2', at);
    await linux.type('(i=0; while [ $i -lt 20000 ]; do i=$((i+1)); done) & (i=0; while [ $i -lt 20000 ]; do i=$((i+1)); done) & wait; echo VETRO-PAR-OK');
    await linux.until('VETRO-PAR-OK', at);
    check((await linux.state())?.stats?.parallelCores === 2, 'the cores are no longer in parallel');
    console.log('no server headers: two cores in parallel (core 1 in its Worker), the guest sees two processors, two busy shells finish');
  } finally {
    await closeChrome(proc, cdp, profile);
    await srv.close();
    rmSync(profile, { recursive: true, force: true });
  }
});
