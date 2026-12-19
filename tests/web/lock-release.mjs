#!/usr/bin/env node
// A measurement, not a check (ADR 0091 amendment of 2026-12-19): how long
// the machine lock (`vetro-machine`, web/app/launch.mjs) and the saved
// data's OPFS files stay held after a page with a running machine goes away,
// for each way of leaving it:
//
//   reload    Page.reload (the visitor presses F5);
//   navigate  Page.navigate to another site (about:blank);
//   close     Target.closeTarget (the tab closed).
//
// A probe tab of the same origin queues for the lock before the page is
// left; when it gets the lock, a Worker of the probe opens every file under
// the origin's OPFS with an exclusive sync access handle (and closes it at
// once), again every 50 ms while any is still open elsewhere: the files busy
// when the lock came, and when the last came free. Times from the moment the
// page was left.
//
// VETRO_LOCK_OS=linux (default): the Linux demo served here (needs
// target/guest-kernel). VETRO_LOCK_OS=android: the phone at VETRO_APP_URL
// (phone-tests.yml). VETRO_LOCK_N: rounds per way of leaving (default 8).
// VETRO_LOCK_MODE=app: no probe; the next page is the app itself (the same
// tab reloaded, or a new tab), and what is measured is how long it waited
// for the machine lock (vetroState.machineLock.waitedMs).
//
//   node tests/web/lock-release.mjs

import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { appMounts, serve } from '../../tools/web-serve.mjs';
import { Fail, run } from './lib.mjs';
import { closeChrome, findChrome, launch, Page } from './chrome.mjs';

const WAYS = ['reload', 'navigate', 'navigate-site', 'close'];

const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));

const PROBE = `(() => {
  const worker = () => {
    onmessage = async () => {
      const t0 = Date.now();
      const first = [];
      let rounds = 0;
      for (;;) {
        const busy = [];
        const walk = async (d, p) => {
          for await (const [n, h] of d.entries()) {
            if (h.kind === 'directory') await walk(h, p + n + '/');
            else {
              try { (await h.createSyncAccessHandle()).close(); } catch (e) { if (e.name === 'NoModificationAllowedError') busy.push(p + n); }
            }
          }
        };
        await walk(await navigator.storage.getDirectory(), '').catch(() => {});
        if (rounds++ === 0) first.push(...busy);
        if (!busy.length || Date.now() - t0 > 120000) { postMessage({ free: Date.now(), first, still: busy }); return; }
        await new Promise((ok) => setTimeout(ok, 50));
      }
    };
  };
  window.__probe = null;
  navigator.locks.request('vetro-machine', async () => {
    const got = Date.now();
    const w = new Worker(URL.createObjectURL(new Blob(['(' + worker + ')()'], { type: 'text/javascript' })));
    const files = await new Promise((ok) => { w.onmessage = (e) => ok(e.data); w.postMessage(0); });
    w.terminate();
    window.__probe = { got, ...files };
  });
  return Date.now();
})()`;

async function tab(cdp, url) {
  const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
  const page = new Page(cdp, sessionId);
  await cdp.send('Page.enable', {}, sessionId);
  await cdp.send('Page.navigate', { url }, sessionId);
  return { page, targetId };
}

const pct = (xs, p) => {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(p * s.length))];
};

run(async () => {
  const chrome = findChrome();
  if (!chrome) throw new Fail('Chrome not found (VETRO_CHROME)');
  const os = process.env.VETRO_LOCK_OS ?? 'linux';
  const n = Number(process.env.VETRO_LOCK_N ?? 8);
  let srv = null;
  let url;
  if (os === 'linux') {
    srv = await serve({ mounts: appMounts() });
    url = `${srv.url}/app/?${new URLSearchParams({ os: 'linux', cpus: '1', cmdline: 'console=ttyAMA0 vetro.noautotest', autostart: '1' })}`;
  } else {
    if (!process.env.VETRO_APP_URL) throw new Fail('VETRO_APP_URL');
    url = process.env.VETRO_APP_URL;
  }
  const origin = new URL(url).origin;
  const profile = mkdtempSync(join(tmpdir(), 'vetro-lock-'));
  const { proc, cdp } = await launch(chrome, profile);
  const rows = [];
  try {
    const probe = await tab(cdp, `${origin}/lock-probe`);
    await sleep(1000);
    for (let i = 0; i < n; i++) {
      for (const how of WAYS) {
        const a = await tab(cdp, url);
        const ready = os === 'linux'
          ? "(() => { const s = window.vetroState; return s?.boot && s.lifecycle?.state === 'running' && (document.getElementById('console')?.textContent ?? '').includes('# ') ? s.boot.mode : null; })()"
          : "(() => { const s = window.vetroState; return s?.boot && s.lifecycle?.state === 'running' && window.vetroAndroid?.state().adb.state === 'ready' ? s.boot.mode : null; })()";
        const mode = await a.page.waitFor('the machine running', () => a.page.eval(ready).catch(() => null), 15 * 60_000);
        // A few seconds of running, as a visitor's phone would be.
        await sleep(os === 'linux' ? 3000 : 10_000);
        // What the page does when it goes: kept in the back/forward cache or not.
        await a.page.eval("localStorage.removeItem('lock-probe-hide'); addEventListener('pagehide', (e) => localStorage.setItem('lock-probe-hide', JSON.stringify({ persisted: e.persisted }))); window.__bc = new BroadcastChannel('lock-probe-nudge'); window.__bc.onmessage = () => {}; 1");
        const notCached = [];
        const onEv = (method, params, session) => { if (session === a.page.s && method === 'Page.backForwardCacheNotUsed') notCached.push(params.notRestoredExplanations?.map((x) => x.reason).join(',') ?? '?'); };
        cdp.events.add(onEv);
        if (process.env.VETRO_LOCK_MODE === 'app') {
          // The page itself as the next one (ADR 0091 amendment): how long a
          // new tab of the app waits for the machine lock after the page is left.
          // The old page's own record out of the way (a reload keeps the tab).
          await a.page.eval('window.vetroState.machineLock = null; 1');
          const t0 = Date.now();
          if (how === 'reload') await cdp.send('Page.reload', {}, a.page.s);
          else if (how === 'navigate') await cdp.send('Page.navigate', { url: 'about:blank' }, a.page.s);
          else if (how === 'navigate-site') await cdp.send('Page.navigate', { url: `${origin}/lock-elsewhere` }, a.page.s);
          else await cdp.send('Target.closeTarget', { targetId: a.targetId });
          const b = how === 'reload' ? a : await tab(cdp, url);
          const lock = await b.page.waitFor('the next page holds the machine lock', async () => {
            const l = await b.page.eval('window.vetroState?.machineLock ?? null').catch(() => null);
            return l && !l.waiting && l.waitedMs !== null ? l : null;
          }, 300_000);
          cdp.events.delete(onEv);
          const hide = await b.page.eval("localStorage.getItem('lock-probe-hide')");
          const row = { os, how, round: i, mode: 'app', start: mode, waitedMs: lock.waitedMs, sinceLeftMs: Date.now() - t0, pagehide: hide && JSON.parse(hide) };
          rows.push(row);
          console.log(`ROW ${JSON.stringify(row)}`);
          for (const t of new Set([a.targetId, b.targetId])) await cdp.send('Target.closeTarget', { targetId: t }).catch(() => {});
          await probe.page.waitFor('the lock free', () => probe.page.eval("navigator.locks.query().then((q) => q.held.length === 0 && q.pending.length === 0)"), 300_000);
          continue;
        }
        await probe.page.eval(PROBE);
        const t0 = Date.now();
        if (how === 'reload') await cdp.send('Page.reload', {}, a.page.s);
        else if (how === 'navigate') await cdp.send('Page.navigate', { url: 'about:blank' }, a.page.s);
        else if (how === 'navigate-site') await cdp.send('Page.navigate', { url: `${origin}/lock-elsewhere` }, a.page.s);
        else await cdp.send('Target.closeTarget', { targetId: a.targetId });
        // 20 s for the lock; then a message on a BroadcastChannel the page
        // listens to (a page in the back/forward cache that gets one is
        // evicted), 20 s more; then the tab closed.
        let r = await probe.page.waitFor('the probe', () => probe.page.eval('window.__probe'), 20_000).catch(() => null);
        let nudged = null;
        let closedAt = null;
        if (!r) {
          nudged = Date.now() - t0;
          await probe.page.eval("new BroadcastChannel('lock-probe-nudge').postMessage(1); 1");
          r = await probe.page.waitFor('the probe after the nudge', () => probe.page.eval('window.__probe'), 20_000).catch(() => null);
        }
        if (!r) {
          closedAt = Date.now() - t0;
          await cdp.send('Target.closeTarget', { targetId: a.targetId }).catch(() => {});
          r = await probe.page.waitFor('the probe after the close', () => probe.page.eval('window.__probe'), 300_000);
        }
        cdp.events.delete(onEv);
        const hide = await probe.page.eval("localStorage.getItem('lock-probe-hide')");
        const row = { os, how, round: i, start: mode, lockMs: r.got - t0, filesMs: r.free - t0, busyAtLock: r.first, stillBusy: r.still, nudgedMs: nudged, closedMs: closedAt, pagehide: hide && JSON.parse(hide), bfcacheNotUsed: notCached };
        rows.push(row);
        console.log(`ROW ${JSON.stringify(row)}`);
        if (how !== 'close' && closedAt === null) await cdp.send('Target.closeTarget', { targetId: a.targetId }).catch(() => {});
        // The lock free again before the next round.
        await probe.page.waitFor('the lock free', () => probe.page.eval("navigator.locks.query().then((q) => q.held.length === 0 && q.pending.length === 0)"), 300_000);
      }
    }
  } finally {
    await closeChrome(proc, cdp, profile);
    await srv?.close();
  }
  if (process.env.VETRO_LOCK_MODE === 'app') {
    for (const how of WAYS) {
      const w = rows.filter((x) => x.how === how).map((x) => x.waitedMs);
      console.log(`SUMMARY ${os} ${how} (the app as the next page): n=${w.length} waited ms min ${Math.min(...w)} median ${pct(w, 0.5)} max ${Math.max(...w)}`);
    }
    return;
  }
  for (const how of WAYS) {
    const r = rows.filter((x) => x.how === how);
    const l = r.map((x) => x.lockMs);
    const f = r.map((x) => x.filesMs);
    const gap = r.filter((x) => x.busyAtLock.length).length;
    console.log(`SUMMARY ${os} ${how}: n=${r.length} lock ms min ${Math.min(...l)} median ${pct(l, 0.5)} p90 ${pct(l, 0.9)} max ${Math.max(...l)}; files free ms median ${pct(f, 0.5)} max ${Math.max(...f)}; files still open when the lock came: ${gap}/${r.length}; released only after the nudge: ${r.filter((x) => x.nudgedMs !== null && x.closedMs === null).length}, only when the tab was closed: ${r.filter((x) => x.closedMs !== null).length}`);
  }
});
