#!/usr/bin/env node
// The lazy restore of a ready-made phone in Chrome (ADR 0078, 0105), on a
// hosted runner (phone-tests.yml `lazy`) or any host with Chrome: the app
// served without isolation headers and isolated by its service worker (as
// the live site), the phone read from the bucket (VETRO_MIRROR_QUERY). Each
// case in a fresh Chrome profile:
//
//   use      the phone restored lazily (its head only: `stats.lazy`, pieces
//            still missing), adb and the cores online while its memory
//            arrives, Settings opened and in front, a save asked for while
//            it arrives waits (no snapshot before the memory is whole), the
//            whole phone arrives and is checked, the save goes through, and
//            the page again restores the saved phone from the browser (not
//            lazily, not downloaded) and adb answers;
//   reload   the page reloaded while the memory arrives: the second load
//            resumes from what was kept (`stats.lazy.resumed`), adb answers;
//   off      `lazy=0` (with VETRO_LAZY_QUERY empty: the default): the
//            whole phone is downloaded first, no lazy restore.
//   reload-eager  the same reload of a page that downloaded the whole phone:
//            it must restore the saved or ready-made phone, not cold boot;
//   unisolated  `?lazy=1` without `threads=1`: where the page is not
//            cross-origin isolated it downloads the whole phone and says
//            why (ADR 0105); where it is isolated it restores lazily.
//
// VETRO_LAZY_ISOLATED=0: without `threads=1` (a 4-thread host's page is
// then not isolated). VETRO_LAZY_QUERY: what turns the lazy restore on (default `&lazy=1`; empty
// once it is the default). VETRO_LAZY_PHONE: `demo` (default, `&demo=1`) or
// a device profile (`tablet-light`, `phone-light`). The site's order of
// first use (ADR 0105) is checked to be used where the site ships one.
//
//   node tests/web/android-lazy.mjs [--only use|reload|off]

import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { appMounts, serve } from '../../tools/web-serve.mjs';
import { SITE_LAZY_ORDERS } from '../../web/app/prefetch/lists.mjs';
import { check, Fail, run } from './lib.mjs';
import { closeChrome, findChrome, launch, Page } from './chrome.mjs';

const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));

function within(p, ms, what) {
  let t;
  const late = new Promise((_, ko) => {
    t = setTimeout(() => ko(new Fail(`${what}: no answer in ${ms / 1000} s`)), ms);
  });
  return Promise.race([p, late]).finally(() => clearTimeout(t));
}

async function until(what, ms, pred) {
  const t0 = Date.now();
  for (;;) {
    const v = await pred().catch(() => null);
    if (v) return v;
    if (Date.now() - t0 > ms) throw new Fail(`${what}: not within ${ms / 1000} s`);
    await sleep(1000);
  }
}

const LAZY_Q = process.env.VETRO_LAZY_QUERY ?? '&lazy=1';
const PHONE = process.env.VETRO_LAZY_PHONE ?? 'demo';

async function lazyCase(cdp, url, label) {
  const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
  const page = new Page(cdp, sessionId);
  const logs = [];
  const onEvent = (method, params, session) => {
    if (session !== page.s) return;
    if (method === 'Runtime.exceptionThrown') logs.push(`exception: ${params.exceptionDetails.exception?.description ?? params.exceptionDetails.text}`.slice(0, 300));
    if (logs.length > 50) logs.splice(10, 1);
  };
  cdp.events.add(onEvent);
  await cdp.send('Page.enable', {}, page.s);
  await cdp.send('Runtime.enable', {}, page.s).catch(() => {});
  await cdp.send('Page.navigate', { url }, page.s);
  const ev = (e) => within(page.eval(e), 30_000, e.slice(0, 60));
  const sh = async (cmd, ms = 120_000) => (await within(page.eval(`window.vetroAndroid.shell(${JSON.stringify(cmd)})`), ms, `adb shell ${cmd}`))?.stdout ?? '';
  const lazy = () => ev('(() => { const l = window.vetroState?.stats?.lazy; if (!l) return null; const { trace, ...rest } = l; return rest; })()');
  const statusLog = () => ev('(window.vetroState.statusLog ?? []).slice(-12)').catch(() => []);
  const t0 = Date.now();
  const secs = () => +((Date.now() - t0) / 1000).toFixed(1);
  const r = { label, url };
  try {
    r.boot = await until('restored', 15 * 60_000, () => ev('window.vetroState?.boot ?? null'));
    r.readyS = secs();
    r.gpu = await ev('window.vetroState.gpu?.mode ?? null').catch(() => null);
    r.isolated = await ev('crossOriginIsolated').catch(() => null);
    if (label === 'unisolated') {
      // ADR 0105: a page without cross-origin isolation (one core on a host
      // under 6 threads) downloads the whole phone and says why; a host that
      // isolates the page restores lazily.
      await sleep(5000);
      r.lazy = await lazy();
      r.said = (await statusLog()).some((l) => /lazy restore not used: this page is not cross-origin isolated/.test(l));
      r.after = (await until('adb', 10 * 60_000, async () => (await ev('window.vetroAndroid.state().adb.state')) === 'ready' && sh('echo ok'))).trim();
      r.ok = r.after === 'ok' && (r.isolated ? r.lazy !== null : r.lazy === null && r.said && r.boot.prebuilt === true);
      return r;
    }
    if (label === 'reload-eager') {
      // The same reload as `reload`, of a page that downloaded the whole
      // phone (run 50530634162's lazy reload came up on canvas 2D and cold
      // booted: lazy-only, or any reload on that runner?).
      r.after = (await until('adb', 10 * 60_000, async () => (await ev('window.vetroAndroid.state().adb.state')) === 'ready' && sh('echo ok'))).trim();
      await cdp.send('Page.reload', {}, page.s);
      await sleep(3000);
      r.boot2 = await until('restored again', 15 * 60_000, () => ev('window.vetroState?.boot ?? null'));
      r.gpu2 = await ev('window.vetroState.gpu?.mode ?? null').catch(() => null);
      r.ok = r.after === 'ok' && r.boot2.mode === 'snapshot';
      return r;
    }
    if (label === 'off') {
      await sleep(5000);
      r.lazy = await lazy();
      r.after = (await until('adb', 10 * 60_000, async () => (await ev('window.vetroAndroid.state().adb.state')) === 'ready' && sh('echo ok'))).trim();
      r.ok = r.lazy === null && r.boot.prebuilt === true && r.after === 'ok';
      return r;
    }
    r.lazyAtReady = await until('lazy stats', 60_000, lazy);
    r.missingAtReady = r.lazyAtReady.pagesLeft ?? null;
    if (label === 'reload') {
      await until('some memory kept', 5 * 60_000, async () => (await lazy())?.background > 200);
      check(!(await lazy()).done, 'the memory arrived before the reload: nothing to resume (a faster line than expected)');
      await cdp.send('Page.reload', {}, page.s);
      await sleep(3000);
      r.boot2 = await until('restored again', 15 * 60_000, () => ev('window.vetroState?.boot ?? null'));
      r.gpu2 = await ev('window.vetroState.gpu?.mode ?? null').catch(() => null);
      check(r.boot2.mode === 'snapshot', `the reload booted ${r.boot2.mode} (graphics ${r.gpu2})`);
      r.lazy2 = await until('lazy stats again', 60_000, lazy);
      r.after = (await until('adb', 10 * 60_000, async () => (await ev('window.vetroAndroid.state().adb.state')) === 'ready' && sh('echo ok'))).trim();
      await until('the whole phone', 20 * 60_000, async () => (await lazy())?.done);
      r.ok = r.lazy2.resumed > 0 && r.after === 'ok';
      return r;
    }
    // use: while the memory arrives.
    r.adb = (await until('adb', 10 * 60_000, async () => (await ev('window.vetroAndroid.state().adb.state')) === 'ready' && sh('echo ok'))).trim();
    r.adbS = secs();
    r.cores = await until('cores', 5 * 60_000, () => ev('window.vetroState.stats?.coresOnline ?? null'));
    await sh('am start -W -a android.settings.SETTINGS >/dev/null 2>&1; echo started', 180_000);
    r.focus = (await until('Settings in front', 120_000, async () => {
      const f = await sh("dumpsys window | grep -m1 mCurrentFocus");
      return /settings/i.test(f) && f.trim();
    }));
    r.lazyAfterSettings = await lazy();
    // A save asked for now waits for the whole phone (ADR 0078).
    const n0 = await ev('window.vetroState.snapshots.length');
    await ev("document.getElementById('save')?.click()");
    await sleep(3000);
    const l = await lazy();
    // (null: the memory had already arrived, nothing to wait for.)
    r.savedBeforeWhole = l && !l.done ? (await ev('window.vetroState.snapshots.length')) - n0 : null;
    r.isolated = await ev('crossOriginIsolated');
    r.lazyDone = await until('the whole phone', 25 * 60_000, async () => {
      const x = await lazy();
      if (x?.failed) throw new Fail(`the rest of the phone failed: ${x.failed}`);
      return x?.done && x;
    });
    r.wholeS = secs();
    await until('the save', 5 * 60_000, async () => (await ev('window.vetroState.snapshots.length')) > n0);
    r.snapshot = await ev('(({ why, size, background }) => ({ why, size, background }))(window.vetroState.snapshots.at(-1))');
    // The page again, same profile: the saved phone, from the browser.
    await cdp.send('Page.reload', {}, page.s);
    await sleep(3000);
    r.boot2 = await until('restored again', 10 * 60_000, () => ev('window.vetroState?.boot ?? null'));
    r.lazy2 = await lazy();
    r.after = (await until('adb again', 10 * 60_000, async () => (await ev('window.vetroAndroid.state().adb.state')) === 'ready' && sh('echo ok'))).trim();
    const key = await ev('window.vetroState.snapshotKey?.key ?? null');
    const wantOrder = !!key && SITE_LAZY_ORDERS.some((p) => (PHONE === 'demo' ? p.includes('/apps/demo/') : !p.includes('/apps/')) && p.endsWith(`/${key}.lazy-order.json`));
    r.order = { used: r.lazyAtReady.firstUse ?? 0 };
    r.ok = r.missingAtReady > 0 && /settings/i.test(r.focus) && r.savedBeforeWhole !== 1 && r.lazyDone.done && !r.lazyDone.failed
      && r.boot2.prebuilt === false && r.lazy2 === null && r.after === 'ok' && (!wantOrder || r.order.used > 0);
    return r;
  } catch (e) {
    r.error = String(e.message ?? e);
    return r;
  } finally {
    r.status = await statusLog();
    r.stopped = await ev('window.vetroState?.stopped ?? null').catch(() => null);
    r.logs = logs.slice(-10);
    cdp.events.delete(onEvent);
    await within(cdp.send('Target.closeTarget', { targetId }), 20_000, 'closing').catch(() => {});
  }
}

run(async () => {
  const chrome = findChrome();
  if (!chrome) throw new Fail('Chrome not found (VETRO_CHROME)');
  check(process.env.VETRO_MIRROR_QUERY, 'no VETRO_MIRROR_QUERY (the bucket or a mirror: manifest=…&catalog=…)');
  const port = Number((process.env.VETRO_RUN_PORTS ?? process.env.VETRO_RUN_PORT ?? '0').split('-')[0]);
  // Without isolation headers, as GitHub Pages: the service worker isolates the page.
  const app = await serve({ mounts: appMounts(), port, isolation: false });
  // `threads=1`: cross-origin isolated (the service worker) even where `auto`
  // runs one core unisolated (a 4-thread runner): the lazy restore needs the
  // fetcher Worker's shared pool; without it (ADR 0105) adb took 398 s and
  // more on these runners, which is a finding, not what this test checks.
  const phone = `${PHONE === 'demo' ? '&embed=1&demo=1' : `&profile=${PHONE}`}${process.env.VETRO_LAZY_ISOLATED === '0' ? '' : '&threads=1'}`;
  const base = `${app.url.replace('127.0.0.1', 'localhost')}/app/?os=android&${process.env.VETRO_MIRROR_QUERY}${phone}`;
  const tmp = process.env.VETRO_RUN_TMP ?? mkdtempSync(join(tmpdir(), 'android-lazy-'));
  const cases = [
    { label: 'use', url: `${base}${LAZY_Q}` },
    { label: 'reload', url: `${base}${LAZY_Q}` },
    { label: 'off', url: `${base}&lazy=0` },
    { label: 'reload-eager', url: `${base}&lazy=0` },
    // Without threads=1: isolated only where `auto` runs several cores.
    { label: 'unisolated', url: `${base.replace('&threads=1', '')}${LAZY_Q}` },
  ];
  const only = process.argv.includes('--only') ? process.argv[process.argv.indexOf('--only') + 1] : null;
  const results = [];
  try {
    for (const c of cases.filter((x) => !only || x.label === only)) {
      const profile = join(tmp, `chrome-lazy-${c.label}`);
      const { proc, cdp } = await launch(chrome, profile, { webgl: true });
      try {
        const r = await lazyCase(cdp, c.url, c.label);
        results.push(r);
        console.log(JSON.stringify(r));
      } finally {
        await closeChrome(proc, cdp, profile);
      }
    }
  } finally {
    await app.close();
  }
  check(results.every((r) => r.ok), `a case failed:\n${results.filter((r) => !r.ok).map((r) => JSON.stringify(r)).join('\n')}`);
  console.log(`lazy restore in Chrome (${PHONE}${LAZY_Q || ', the default'}): used while arriving, saved once whole, resumed after a reload, off with lazy=0 (ADR 0078, 0105)`);
});
