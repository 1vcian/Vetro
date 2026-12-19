#!/usr/bin/env node
// The page lifecycle with Vetro's AOSP image in headless Chrome (ADR 0091),
// on GitHub's hosted runners (nightly.yml, `android-lifecycle`). Long: runs
// only with VETRO_ANDROID=1.
//
//   VETRO_ANDROID=1 VETRO_WEB_PORT=8080 node tests/web/android-lifecycle.mjs
//
// One fresh Chrome profile, the default page (`/app/?manifest=...`: the
// default device profile, the ready-made phone from R2), the test app
// (tests/apps/tocco, target/apps/tocco.apk) installed and in front. Then:
//
// 1. measure: what a save costs on this phone. Taps at rest; taps right
//    after Save state is clicked (while the save runs); a quiet save. For
//    each save: bytes written, wall time, time on the machine's thread.
//    These numbers choose ADR 0091's defaults.
// 2. hidden: a tap, then the window minimised (the page hidden) for
//    HIDDEN_S: a `page hidden` save follows; shown again, `running`.
// 3. frozen: `Page.setWebLifecycleState` frozen for FREEZE_S, then active
//    and shown again: the states went through `frozen`, the phone answers.
// 4. crash: a tap, then the tab's renderer crashed (`Page.crash`, as an
//    out-of-memory kill or a discard ends a page without `pagehide`), the
//    page opened again in a new tab: the visitor's save is resumed and the
//    page says the last visit ended without closing.
// 5. core: one core's Worker throws (an uncaught error after its core
//    started, as a crash of that Worker would be): `stopped`, the resume
//    button; clicked, the saved phone is back.
// 6. worker: the machine's own Worker ends without an error (`close()`, as
//    a Worker the browser stops does): within WORKER_GONE_S the page is
//    `silent` and says so.
//
// Results on stdout and in target/aosp/lifecycle.json.

import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { appMounts, serve } from '../../tools/web-serve.mjs';
import { check, Fail, root, run } from './lib.mjs';
import { closeChrome, findChrome, launch, Page } from './chrome.mjs';
import { colorSeen, DEFAULT_MANIFEST } from '../../web/node/android.mjs';
import { BLU, CENTRE, measureTaps, median } from './taps.mjs';

if (process.env.VETRO_ANDROID !== '1') {
  console.log('SKIP: the page lifecycle with Android in Chrome (VETRO_ANDROID=1 to run it)');
  process.exit(0);
}

const out = join(root, 'target/aosp');
const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));
const secs = (ms) => (ms / 1000).toFixed(1);
const ANDROID_STATE = "window.vetroAndroid ? window.vetroAndroid.state() : { phases: [], adb: { state: 'none' } }";
const HIDDEN_S = Number(process.env.VETRO_HIDDEN_S ?? 60);
const FREEZE_S = Number(process.env.VETRO_FREEZE_S ?? 30);
const WORKER_GONE_S = Number(process.env.VETRO_WORKER_GONE_S ?? 75);
const res = { start: new Date().toISOString() };

/** Every lifecycle event the page sees, in `window.__lc` (installed before the page's scripts). */
const LC_HOOK = `(() => {
  const l = (window.__lc = []);
  const t = () => Math.round(performance.now());
  for (const ev of ['visibilitychange', 'freeze', 'resume', 'pagehide', 'pageshow']) {
    addEventListener(ev, (e) => l.push({ ev, t: t(), vis: document.visibilityState, persisted: e.persisted }), true);
  }
  l.push({ ev: 'load', t: t(), vis: document.visibilityState, wasDiscarded: document.wasDiscarded ?? null });
})()`;

/** A new tab on `url`, with LC_HOOK; its Worker targets followed (`workers`: url -> sessionId). */
async function open(cdp, url) {
  const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
  const page = new Page(cdp, sessionId);
  await cdp.send('Page.enable', {}, sessionId);
  await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: LC_HOOK }, sessionId);
  const workers = new Map();
  const sessions = new Set([sessionId]);
  cdp.events.add((method, params, session) => {
    if (method === 'Target.attachedToTarget' && sessions.has(session) && params.targetInfo.type === 'worker') {
      const s = params.sessionId;
      sessions.add(s);
      workers.set(s, params.targetInfo.url);
      // Nested Workers (the cores' Workers are the machine Worker's own).
      cdp.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true }, s).catch(() => {});
    }
    if (method === 'Target.detachedFromTarget' && workers.has(params.sessionId)) workers.delete(params.sessionId);
  });
  await cdp.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true }, sessionId);
  await cdp.send('Page.navigate', { url }, sessionId);
  return { page, targetId, workers };
}

async function waitRestored(page, what, ms = 15 * 60_000) {
  return page.waitFor(what, async () => {
    const st = await page.state().catch(() => null);
    if (st?.stopped) throw new Fail(`${what}: machine stopped: ${JSON.stringify(st.stopped)}`);
    return st?.boot;
  }, ms);
}

async function waitAdb(page, ms = 10 * 60_000) {
  await page.waitFor('adb ready', async () => (await page.eval(ANDROID_STATE)).adb.state === 'ready', ms);
}

/** Guest seconds now (from the last stats), or null. */
const guestSecs = async (page) => (await page.eval('window.vetroState.stats?.guestSecs ?? null'));

/** Clicks Save state and waits for the snapshot posted after it: { snap, wallMs }. */
async function saveNow(page, label) {
  const n = await page.eval('window.vetroState.snapshots.length');
  const t = Date.now();
  await page.eval("document.getElementById('save').click()");
  const snap = await page.waitFor(`${label}: the snapshot`, async () => (await page.state()).snapshots[n], 10 * 60_000);
  return { snap, wallMs: Date.now() - t };
}

function describeSave(label, { snap, wallMs }) {
  const s = snap.background
    ? `in the background: machine thread ${snap.beginMs.toFixed(0)} ms to start + ${snap.pumpMs.toFixed(0)} ms of copies, saver ${secs(snap.writeMs)} s`
    : `in the foreground: machine stopped ${secs(snap.saveMs + snap.writeMs)} s`;
  console.log(`${label}: ${(snap.size / 2 ** 20).toFixed(0)} MiB written (${((snap.raw ?? 0) / 2 ** 20).toFixed(0)} MiB raw), ${secs(wallMs)} s from the click, ${s}`);
  return { size: snap.size, raw: snap.raw ?? null, wall_ms: wallMs, background: !!snap.background, begin_ms: snap.beginMs ?? null, pump_ms: snap.pumpMs ?? null, write_ms: snap.writeMs, save_ms: snap.saveMs, why: snap.why };
}

async function firstSession(cdp, url) {
  const t0 = Date.now();
  const { page, targetId, workers } = await open(cdp, url);
  const boot = await waitRestored(page, 'first start');
  console.log(`first start: ${boot.mode} (${boot.prebuilt ? 'ready-made phone' : 'saved phone'}) ready ${secs(boot.ms)} s after the page opened`);
  res.first = { mode: boot.mode, ms: boot.ms, size: boot.size };
  await waitAdb(page);
  console.log(`adb ready ${secs(Date.now() - t0)} s after the page opened`);
  const apk = join(root, 'target/apps/tocco.apk');
  check(existsSync(apk), 'target/apps/tocco.apk missing: tests/apps/tocco/build.sh');
  const b64 = readFileSync(apk).toString('base64');
  const inst = await page.eval(`window.vetroAndroid.install(Uint8Array.from(atob('${b64}'), (c) => c.charCodeAt(0)).buffer, 'tocco.apk')`);
  check(inst.component === 'it.vetro.tocco/it.vetro.tocco.Main', `install: ${JSON.stringify(inst)}`);
  await page.waitFor('the test app on screen', async () => colorSeen(await page.eval(CENTRE), BLU), 5 * 60_000);
  const installed = await page.waitFor('the save after the install', async () => (await page.state()).snapshots.find((x) => x.why === 'app installed'), 10 * 60_000);
  res.save_installed = describeSave('save after the install', { snap: installed, wallMs: 0 });
  return { page, targetId, workers };
}

async function measure(page, cdp) {
  // Taps at rest, then taps right after a Save click, then a quiet save.
  await sleep(5000);
  const rest = await measureTaps(page, cdp, 5, { limitMs: 60_000 });
  const n = await page.eval('window.vetroState.snapshots.length');
  const t = Date.now();
  await page.eval("document.getElementById('save').click()");
  await sleep(200);
  const during = await measureTaps(page, cdp, 5, { limitMs: 60_000, pauseMs: 300 });
  const busy = await page.eval('window.vetroState.stats?.save ?? null');
  const snap = await page.waitFor('the save with taps', async () => (await page.state()).snapshots[n], 10 * 60_000);
  const withTaps = describeSave('save with taps', { snap, wallMs: Date.now() - t });
  await sleep(10_000);
  const quiet = describeSave('quiet save', await saveNow(page, 'quiet save'));
  await sleep(10_000);
  const quiet2 = describeSave('quiet save (again)', await saveNow(page, 'quiet save again'));
  const med = (taps) => median(taps.map((x) => x.centre_ms ?? x.polled_ms));
  res.measure = { taps_rest: rest, taps_during_save: during, save_busy_after_taps: busy, save_with_taps: withTaps, save_quiet: quiet, save_quiet_again: quiet2,
    tap_median_rest_ms: med(rest), tap_median_during_save_ms: med(during), tap_max_during_save_ms: Math.max(...during.map((x) => x.polled_ms ?? Infinity)) };
  console.log(`taps: median ${med(rest)} ms at rest, ${med(during)} ms right after a Save click (max ${res.measure.tap_max_during_save_ms} ms); the save was ${busy ? 'still running' : 'done'} after the taps`);
}

async function hidden(page, cdp, targetId) {
  const { windowId } = await cdp.send('Browser.getWindowForTarget', { targetId });
  // A tap first: a save when hidden is taken only if something changed.
  const tap = await measureTaps(page, cdp, 1, { limitMs: 60_000 });
  check(tap[0]?.polled_ms != null, 'the tap before hiding did not reach the app');
  const g0 = await guestSecs(page);
  const n0 = await page.eval('window.vetroState.snapshots.length');
  const t0 = Date.now();
  let how = 'minimized';
  try {
    await cdp.send('Browser.setWindowBounds', { windowId, bounds: { windowState: 'minimized' } });
  } catch (e) {
    how = `minimize failed: ${e.message}`;
  }
  await sleep(2000);
  const vis = await page.eval('document.visibilityState');
  await sleep(HIDDEN_S * 1000);
  const g1 = await guestSecs(page);
  const lc = await page.eval('window.__lc');
  await cdp.send('Browser.setWindowBounds', { windowId, bounds: { windowState: 'normal' } }).catch(() => {});
  await sleep(3000);
  const snaps = (await page.state()).snapshots.slice(n0);
  res.hidden = { how, visibility_while_hidden: vis, visibility_after: await page.eval('document.visibilityState'), guest_secs: g1 - g0, wall_secs: (Date.now() - t0) / 1000, events: lc, saves: snaps.map((s) => ({ why: s.why, size: s.size })) };
  console.log(`hidden (${how}): visibility ${vis}, guest ran ${(g1 - g0).toFixed(1)} s in ${HIDDEN_S + 2} s, ${snaps.length} save(s) ${JSON.stringify(snaps.map((s) => s.why))}; events ${JSON.stringify(lc.slice(-6))}`);
  check(vis === 'hidden', `the minimised page is ${vis}`);
  const save = snaps.find((x) => x.why === 'page hidden');
  check(save, 'no save while the page was hidden');
  console.log(`hidden save: ${(save.size / 2 ** 20).toFixed(0)} MiB, ${save.background ? `in the background, saver ${secs(save.writeMs)} s` : `in the foreground, ${secs(save.saveMs + save.writeMs)} s`}`);
  check((await page.eval('window.vetroState.lifecycle.state')) === 'running', 'shown again: not running');
}

async function frozen(page, cdp, targetId) {
  const g0 = await guestSecs(page);
  const t0 = Date.now();
  await cdp.send('Page.setWebLifecycleState', { state: 'frozen' }, page.s);
  await sleep(FREEZE_S * 1000);
  await cdp.send('Page.setWebLifecycleState', { state: 'active' }, page.s);
  const tBack = Date.now();
  // Chrome leaves a page it froze hidden: shown again, as a visitor coming back.
  const { windowId } = await cdp.send('Browser.getWindowForTarget', { targetId });
  await cdp.send('Browser.setWindowBounds', { windowId, bounds: { windowState: 'minimized' } });
  await sleep(500);
  await cdp.send('Browser.setWindowBounds', { windowId, bounds: { windowState: 'normal' } });
  await sleep(3000);
  const g1 = await guestSecs(page);
  const sh = await page.eval("window.vetroAndroid.shell('echo alive')");
  const lc = await page.eval('window.__lc');
  res.frozen = { guest_secs: g1 - g0, wall_secs: (Date.now() - t0) / 1000, shell_ms: Date.now() - tBack, shell: sh.stdout, events: lc.slice(-6), visibility: await page.eval('document.visibilityState'), progress: await page.eval('window.vetroState.progress') };
  console.log(`frozen ${FREEZE_S} s: guest ran ${(g1 - g0).toFixed(1)} s in ${secs(Date.now() - t0)} s wall; adb shell ${JSON.stringify(sh.stdout)} ${secs(Date.now() - tBack)} s after the resume; events ${JSON.stringify(lc.slice(-4))}`);
  check(sh.stdout.includes('alive'), 'the phone does not answer after the freeze');
  const lcState = await page.eval('window.vetroState.lifecycle');
  res.frozen.lifecycle = lcState;
  check(lcState.log.some((x) => x.to === 'frozen') && lcState.state === 'running', `the machine's states: ${JSON.stringify(lcState.log.slice(-4))}, now ${lcState.state}`);
}

async function crash(cdp, url, page, targetId) {
  const last = (await page.state()).snapshots.at(-1);
  // A tap after the last save: what a crash loses.
  const tap = await measureTaps(page, cdp, 1, { limitMs: 60_000 });
  check(tap[0]?.polled_ms != null, 'the tap before the crash did not reach the app');
  // The renderer dies: no answer comes.
  cdp.send('Page.crash', {}, page.s).catch(() => {});
  await sleep(3000);
  await cdp.send('Target.closeTarget', { targetId }).catch(() => {});
  const again = await open(cdp, url);
  const boot = await waitRestored(again.page, 'start after the crash');
  const st = await again.page.state();
  res.crash = { mode: boot.mode, prebuilt: boot.prebuilt, last_save_why: last?.why ?? null, progress: st.progress, note: st.progressNote ?? null, events: await again.page.eval('window.__lc') };
  console.log(`after the crash: ${boot.mode} (${boot.prebuilt ? 'ready-made' : 'saved'} phone), the page says ${JSON.stringify(st.progress)} / ${JSON.stringify(st.progressNote ?? null)}`);
  check(boot.mode === 'snapshot' && !boot.prebuilt, 'after the crash the saved phone was not resumed');
  check(st.lifecycle?.previous === 'ended' && /ended without closing/.test(st.progressNote ?? ''), `after the crash the page does not say the last visit ended: ${JSON.stringify(st.lifecycle?.previous)}, ${JSON.stringify(st.progressNote)}`);
  await waitAdb(again.page);
  return again;
}

async function coreDies(cdp, url, s) {
  // The precondition: a core in its own Worker (a phase that cannot run fails, it is not skipped).
  await s.page.waitFor('cores in parallel', async () => ((await s.page.state())?.stats?.parallelCores ?? 0) >= 2 || null, 5 * 60_000);
  const core = await s.page.waitFor('a core Worker attached', async () => [...s.workers].find(([, u]) => u.includes('core-worker'))?.[0] ?? null, 60_000)
    .catch(() => { throw new Fail(`no core Worker to kill (Workers: ${JSON.stringify([...s.workers.values()])})`); });
  res.core = { workers: [...s.workers.values()] };
  await cdp.send('Runtime.evaluate', { expression: "setTimeout(() => { throw new Error('lifecycle test: the core Worker dies'); }, 0); 1" }, core);
  const t = Date.now();
  const stopped = await s.page.waitFor('the page says the machine stopped', async () => {
    const st = await s.page.state();
    return st.stopped || (st.progress && /stopped|went wrong/i.test(st.progress) ? { progress: st.progress } : null);
  }, 120_000).catch((e) => ({ timeout: e.message }));
  const st = await s.page.state();
  res.core = { ...res.core, attached: true, stopped, after_ms: Date.now() - t, progress: st.progress, note: st.progressNote ?? null,
    resume_button: await s.page.eval("(() => { const b = document.getElementById('resume'); return b ? !b.hidden : null; })()") };
  console.log(`core Worker died: after ${secs(Date.now() - t)} s the page says ${JSON.stringify(st.progress)}; stopped ${JSON.stringify(stopped)}`);
  check(st.lifecycle?.state === 'stopped' && res.core.resume_button, `after the core died: state ${st.lifecycle?.state}, resume button ${res.core.resume_button}`);
  // The page's own way back.
  await s.page.eval("document.getElementById('resume').click()");
  await sleep(3000);
  const boot = await waitRestored(s.page, 'start after Resume');
  res.core.resumed = { mode: boot.mode, prebuilt: boot.prebuilt };
  check(boot.mode === 'snapshot' && !boot.prebuilt, 'after Resume the saved phone was not resumed');
  await waitAdb(s.page);
  return s;
}

async function workerGone(cdp, s) {
  await sleep(5000);
  const machine = [...s.workers].find(([, u]) => /\/worker\.mjs/.test(u));
  if (!machine) throw new Fail(`the machine Worker is not attached (${JSON.stringify([...s.workers.values()])})`);
  await cdp.send('Runtime.evaluate', { expression: 'setTimeout(() => close(), 0); 1' }, machine[0]).catch(() => {});
  await sleep(WORKER_GONE_S * 1000);
  const st = await s.page.state();
  res.worker = { attached: true, progress: st.progress, note: st.progressNote ?? null, stopped: st.stopped, lifecycle: st.lifecycle ?? null };
  console.log(`machine Worker closed: ${WORKER_GONE_S} s later the page says ${JSON.stringify(st.progress)} / ${JSON.stringify(st.progressNote ?? null)}`);
  check(st.lifecycle?.state === 'silent' && /has not answered/.test(st.progressNote ?? ''), `the closed Worker is not noticed: ${st.lifecycle?.state}`);
}

run(async () => {
  const chrome = findChrome();
  if (!chrome) throw new Fail('Chrome not found (VETRO_CHROME)');
  mkdirSync(out, { recursive: true });
  const srv = await serve({ mounts: appMounts(), port: Number(process.env.VETRO_WEB_PORT ?? 8080) });
  const manifest = process.env.VETRO_ANDROID_MANIFEST ?? DEFAULT_MANIFEST;
  // `automin=5` (ADR 0091): the ceiling between the page's own saves cut to
  // 5 s, so the hidden save does not wait ten minutes after the saves of
  // the measurements.
  // `cpus=2`: a core in a Worker of its own even on a 4-thread runner
  // (where the page would bring one core online), for the dead-core phase.
  const url = `${srv.url}/app/?manifest=${encodeURIComponent(manifest)}&automin=5&cpus=2${process.env.VETRO_APP_QUERY ?? ''}`;
  res.manifest = manifest;
  const profile = mkdtempSync(join(tmpdir(), 'vetro-lifecycle-'));
  const { proc, cdp } = await launch(chrome, profile);
  const phases = (process.env.VETRO_LIFECYCLE_PHASES ?? 'measure,hidden,frozen,crash,core,worker').split(',');
  const errors = [];
  /** A phase that fails is reported and the next one runs (they are independent findings). */
  const phase = async (name, f) => {
    if (!phases.includes(name)) return;
    console.log(`-- ${name}`);
    try {
      await f();
    } catch (e) {
      errors.push(`${name}: ${e.message}`);
      console.log(`${name} FAILED: ${e.message}`);
    }
  };
  try {
    let s = await firstSession(cdp, url);
    await phase('measure', () => measure(s.page, cdp));
    await phase('hidden', () => hidden(s.page, cdp, s.targetId));
    await phase('frozen', () => frozen(s.page, cdp, s.targetId));
    await phase('crash', async () => {
      s = await crash(cdp, url, s.page, s.targetId);
    });
    await phase('core', async () => {
      s = await coreDies(cdp, url, s);
    });
    await phase('worker', () => workerGone(cdp, s));
    if (errors.length) throw new Fail(errors.join('\n'));
  } finally {
    res.end = new Date().toISOString();
    writeFileSync(join(out, 'lifecycle.json'), JSON.stringify(res, null, 2));
    console.log('measurements: target/aosp/lifecycle.json');
    await closeChrome(proc, cdp, profile);
    await srv.close();
  }
});
