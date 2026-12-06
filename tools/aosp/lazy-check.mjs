#!/usr/bin/env node
// The lazy restore's network scenarios in headless Chrome (ADR 0078), with
// the app and the phone served by tools/aosp/shaped-serve.mjs (whose
// /__ctl/ cuts the line):
//
//   node tools/aosp/lazy-check.mjs --url URL --ctl http://127.0.0.1:PORT --profile DIR --out DIR \
//        --scenario reload|drop|cut|cutstop [--webgl]
//
// - reload: once the phone runs and part of its memory has arrived, the page
//   is reloaded: the second load restores again from what was kept (the
//   head's chunks checked, not downloaded again: `stats.lazy.resumed`), the
//   rest arrives, the phone answers adb;
// - drop: the line is cut for 30 s while pieces arrive, then mended: the
//   download goes on and completes, the phone answers adb, the guest clock
//   moves;
// - cut: the line is cut for good: within 4 minutes the page says, in its
//   progress note or the machine's stop, that the rest of the phone could
//   not be had or that it waits for the network.
//
// - cutstop: the line cut for good, 4 cores: the page shows the machine's
//   stop within the blocking fetch's give-up time (10 min) plus a margin;
//   the line mended, a reload restores from what was kept, adb answers.
//
// Prints one VERDICT line (PASS or FAIL and why); exit status 0 only on PASS.

import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { findChrome, launch, openPage } from '../../tests/web/chrome.mjs';

const arg = (n, d = null) => (process.argv.includes(`--${n}`) ? process.argv[process.argv.indexOf(`--${n}`) + 1] : d);
const URL_ = arg('url');
const CTL = arg('ctl');
const PROFILE = arg('profile');
const OUT = arg('out', '/tmp/lazy-check');
const SCENARIO = arg('scenario', 'reload');
mkdirSync(OUT, { recursive: true });
const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));
const t0 = Date.now();
const log = (s) => console.log(`[${((Date.now() - t0) / 1000).toFixed(1)} s] ${s}`);
const result = { scenario: SCENARIO, url: URL_, events: [] };
const note = (what, extra = {}) => {
  result.events.push({ atS: (Date.now() - t0) / 1000, what, ...extra });
  log(`${what}${Object.keys(extra).length ? ` ${JSON.stringify(extra)}` : ''}`);
};
const ctl = async (path) => (await fetch(`${CTL}/__ctl/${path}`)).text();

const { proc, cdp } = await launch(findChrome(), PROFILE, { webgl: process.argv.includes('--webgl') });
const { page } = await openPage(cdp, URL_);
const ev = (e) => page.eval(e);
const lazy = () => ev('window.vetroState?.stats?.lazy ?? null').catch(() => null);

/** The page loaded, Start pressed if it has a form, the phone restored and running. */
async function ready() {
  await page.waitFor('page loaded', () => ev("document.readyState === 'complete' && document.querySelector('select[name=profile]')?.options.length > 0"), 120_000);
  await sleep(1000);
  if (!(await ev("document.getElementById('setup').hidden")) && (await ev("document.getElementById('machine').hidden"))) await ev("document.querySelector('#setup button[type=submit]').click()");
  return page.waitFor('ready', async () => {
    const st = await ev('window.vetroState');
    if (st?.stopped) throw new Error(`machine stopped: ${JSON.stringify(st.stopped)}`);
    return st?.boot;
  }, 30 * 60_000);
}

/** Waits until `pred(lazy stats)` or `ms`; the last stats. */
async function lazyUntil(what, pred, ms) {
  const end = Date.now() + ms;
  for (;;) {
    const l = await lazy();
    if (l && pred(l)) return l;
    if (Date.now() > end) throw new Error(`${what}: not within ${ms / 1000} s (lazy: ${JSON.stringify(l)})`);
    await sleep(1000);
  }
}

const adbReady = () => page.waitFor('adb', async () => (await ev('window.vetroAndroid.state().adb.state')) === 'ready', 15 * 60_000);

/** The guest clock moves over `ms`. */
async function clockMoves(ms = 20_000) {
  const q = '({ g: window.vetroState.stats?.guestSecs ?? null, mips: window.vetroState.stats?.mips ?? null, stopped: window.vetroState.stopped ?? null, progress: window.vetroState.progress ?? null, note: window.vetroState.progressNote ?? null, lazy: window.vetroState.stats?.lazy ? (({ trace, ...l }) => l)(window.vetroState.stats.lazy) : null, status: (window.vetroState.statusLog ?? []).slice(-8) })';
  const a = await ev(q);
  await sleep(ms);
  const b = await ev(q);
  return { from: a.g, to: b.g, moves: b.g > a.g + 1, ...(b.g > a.g + 1 ? {} : { before: a, after: b }) };
}

let verdict = 'FAIL: did not finish';
try {
  const boot = await ready();
  note('ready', { prebuilt: boot.prebuilt, mode: boot.mode });
  // The page's stats come every 500 ms: the first with the lazy restore's.
  const first = await lazyUntil('the lazy restore\'s stats', () => true, 60_000);
  if (first.done) throw new Error(`not a lazy restore in progress: ${JSON.stringify(first)}`);
  note('lazy restore in progress', { pagesLeft: first.pagesLeft });
  if (SCENARIO === 'reload') {
    // Some of the memory here, not all.
    const l = await lazyUntil('a third of the pieces', (x) => x.pagesLeft < first.pagesLeft * 0.7 || x.done, 10 * 60_000);
    if (l.done) throw new Error('the whole phone arrived before the reload: use a slower line');
    note('reloading', { pagesLeft: l.pagesLeft, background: l.background });
    await cdp.send('Page.reload', { ignoreCache: false }, page.s);
    const boot2 = await ready();
    const l2 = await lazyUntil('the lazy restore\'s stats after the reload', () => true, 60_000);
    note('ready again', { prebuilt: boot2.prebuilt, resumed: l2?.resumed, pagesLeft: l2?.pagesLeft });
    if (!(l2?.resumed > 0)) throw new Error(`the reload did not use what was kept: ${JSON.stringify(l2)}`);
    await adbReady();
    note('adb ready');
    const done = await lazyUntil('the whole phone', (x) => x.done || x.failed, 30 * 60_000);
    if (done.failed) throw new Error(`the rest failed: ${done.failed}`);
    note('all arrived', { completeMs: done.completeMs, waits: done.waits });
    const c = await clockMoves();
    note('guest clock', c);
    if (!c.moves) throw new Error('the guest clock stopped');
    verdict = `PASS: reload resumed from ${(l2.resumed / 2 ** 20).toFixed(0)} MiB kept, completed, adb ready, clock moving`;
  } else if (SCENARIO === 'drop') {
    await lazyUntil('a few pieces', (x) => x.background > 50 || x.done, 10 * 60_000);
    note('cutting the line for 30 s', { said: await ctl('drop?ms=30000') });
    let waitNote = false;
    for (let i = 0; i < 30; i++) {
      const n = await ev('window.vetroState.progressNote ?? ""');
      if (/Waiting for the network/.test(n)) waitNote = true;
      await sleep(1000);
    }
    note('line mended', { said: await ctl('up'), waitNoteShown: waitNote });
    const done = await lazyUntil('the whole phone', (x) => x.done || x.failed, 30 * 60_000);
    if (done.failed) throw new Error(`the rest failed after a 30 s cut: ${done.failed}`);
    note('all arrived', { completeMs: done.completeMs, waits: done.waits });
    await adbReady();
    const c = await clockMoves();
    note('guest clock', c);
    if (!c.moves) throw new Error('the guest clock stopped');
    verdict = `PASS: a 30 s cut survived (network note shown: ${waitNote}), completed, adb ready, clock moving`;
  } else if (SCENARIO === 'cut') {
    await lazyUntil('a few pieces', (x) => x.background > 50 || x.done, 10 * 60_000);
    note('cutting the line for good', { said: await ctl('drop?ms=-1') });
    let said = null;
    const end = Date.now() + 4 * 60_000;
    while (Date.now() < end && !said) {
      const st = await ev('({ note: window.vetroState.progressNote ?? "", stopped: window.vetroState.stopped ?? null, status: document.getElementById("status")?.textContent ?? "" })');
      if (/could not be downloaded|Waiting for the network/.test(st.note)) said = st.note;
      else if (st.stopped) said = `stopped: ${JSON.stringify(st.stopped)}`;
      await sleep(1000);
    }
    note('what the page says', { said });
    verdict = said ? `PASS: with the line cut for good the page says: ${said.slice(0, 160)}` : 'FAIL: nothing said within 4 minutes of the line cut';
  } else if (SCENARIO === 'cutstop') {
    // The line cut for good with 4 cores online: within the blocking
    // fetch's give-up time (10 min) plus a margin, the page shows the stop
    // (its progress line), then, the line mended, a reload restores from
    // what was kept and the phone answers adb.
    await lazyUntil('a few pieces', (x) => x.background > 50 || x.done, 10 * 60_000);
    const cores = await ev('window.vetroState.stats?.coresOnline ?? null');
    note('cutting the line for good', { said: await ctl('drop?ms=-1'), cores });
    const tc = Date.now();
    let stop = null;
    const seen = new Set();
    while (Date.now() - tc < 12 * 60_000 && !stop) {
      const st = await ev('({ progress: window.vetroState.progress ?? "", note: window.vetroState.progressNote ?? "", stopped: window.vetroState.stopped ?? null })');
      for (const t of [st.progress, st.note]) if (t && !seen.has(t)) { seen.add(t); note('the page says', { text: t }); }
      if (st.stopped || /Something went wrong|Vetro stopped/.test(st.progress)) stop = st;
      else await sleep(2000);
    }
    if (!stop) throw new Error('no stop shown within 12 minutes of the line cut');
    note('stop shown', { afterS: (Date.now() - tc) / 1000, progress: stop.progress, stopped: stop.stopped });
    note('line mended, reloading', { said: await ctl('up') });
    await cdp.send('Page.reload', { ignoreCache: false }, page.s);
    const boot2 = await ready();
    const l2 = await lazyUntil('the lazy restore\'s stats after the reload', () => true, 60_000);
    note('ready again', { mode: boot2.mode, resumed: l2?.resumed, pagesLeft: l2?.pagesLeft });
    if (!(l2?.resumed > 0)) throw new Error(`the reload did not use what was kept: ${JSON.stringify(l2)}`);
    await adbReady();
    note('adb ready');
    // While the rest arrives at a slow line the cores wait for pieces most of
    // the time (00152: 13 s of waits in 20 s, guest 0.2 s): the clock is
    // judged once the whole phone is here, as in `reload`.
    const done = await lazyUntil('the whole phone', (x) => x.done || x.failed, 30 * 60_000);
    if (done.failed) throw new Error(`the rest failed after the reload: ${done.failed}`);
    note('all arrived', { completeMs: done.completeMs, waits: done.waits });
    const c = await clockMoves();
    note('guest clock', c);
    if (!c.moves) throw new Error('the guest clock stopped');
    verdict = `PASS: the stop shown ${((Date.now() - tc) / 1000).toFixed(0)} s after the cut ("${stop.progress.slice(0, 200)}"), the reload resumed from ${(l2.resumed / 2 ** 20).toFixed(0)} MiB kept, adb ready, clock moving`;
  } else throw new Error(`unknown scenario ${SCENARIO}`);
} catch (e) {
  verdict = `FAIL: ${e.message ?? e}`;
} finally {
  result.verdict = verdict;
  result.lazy = await lazy();
  writeFileSync(join(OUT, 'lazy-check.json'), JSON.stringify(result, null, 2));
  console.log(`VERDICT ${SCENARIO}: ${verdict}`);
  await Promise.race([cdp.send('Browser.close').catch(() => {}), sleep(3000)]);
  cdp.close();
  try {
    process.kill(-proc.pid, 'SIGKILL');
  } catch {}
  process.exit(verdict.startsWith('PASS') ? 0 : 1);
}
