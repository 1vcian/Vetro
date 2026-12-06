#!/usr/bin/env node
// First-release criterion B7 (docs/PLAN.md): a 30-minute session without a
// freeze, verifying that every periodic tap is answered, adb responds, and
// the phone's clock keeps moving over the whole session.
//
//   node tools/aosp/soak-session.mjs --url URL --profile DIR --out DIR \
//        [--minutes 30] [--interval 30] [--min-cores 1] [--webgl] [--deadline 45]
//
// Exits 0 only when sessionVerdict passes.

import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { findChrome, launch, openPage } from '../../tests/web/chrome.mjs';
import { sessionVerdict } from './soak-verdict.mjs';
import { watchdog } from './watchdog.mjs';

const arg = (name, def) => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : def;
};
const URL_ = arg('url', null);
if (!URL_) throw new Error('--url URL is required');
const PROFILE = arg('profile', '/tmp/vetro-b7');
const OUT = arg('out', '/tmp/vetro-b7-out');
const MINUTES = Number(arg('minutes', 30));
const INTERVAL_S = Number(arg('interval', 30));
const MIN_CORES = Number(arg('min-cores', 1));
const WEBGL = process.argv.includes('--webgl');
const DEADLINE_MIN = Number(arg('deadline', Math.max(MINUTES + 15, 20)));

mkdirSync(OUT, { recursive: true });
const t0 = Date.now();
const secs = () => ((Date.now() - t0) / 1000).toFixed(1);
const log = (s) => console.log(`[${secs()} s] ${s}`);
const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));

const result = {
  criterion: 'B7',
  url: URL_,
  minutes: MINUTES,
  intervalS: INTERVAL_S,
  minCores: MIN_CORES,
  start: new Date().toISOString(),
  ticks: [],
};
const save = () => writeFileSync(join(OUT, 'soak-session.json'), JSON.stringify(result, null, 2));

const chrome = findChrome();
if (!chrome) throw new Error('Chrome not found (VETRO_CHROME)');
const { proc, cdp } = await launch(chrome, PROFILE, { webgl: WEBGL });

const dog = watchdog({
  deadlineMs: DEADLINE_MIN * 60_000,
  onHang: (msg) => {
    log(msg);
    result.error = msg;
    result.end = new Date().toISOString();
    try { save(); } catch {}
    try { process.kill(-proc.pid, 'SIGKILL'); } catch {}
    process.exit(3);
  },
});

const EVAL_MS = 120_000;
const ev = (e) => dog.limit(page.eval(e), EVAL_MS, `page eval ${e.slice(0, 80)}`);
const waitFor = (what, pred, ms) => {
  dog.waitingFor(what);
  return page.waitFor(what, pred, ms);
};

const { page } = await openPage(cdp, URL_);

async function sh(cmd, ms = 60_000) {
  dog.waitingFor(`adb shell ${cmd}`);
  return dog.limit(
    page.eval(`window.vetroAndroid.shell(${JSON.stringify(cmd)}).then((r) => r?.stdout ?? '')`),
    ms,
    `adb shell ${cmd}`,
  );
}

async function tapCenter() {
  const pt = await ev(`(() => {
    const r = document.getElementById('screen').getBoundingClientRect();
    return { x: r.left + r.width * 0.5, y: r.top + r.height * 0.5 };
  })()`);
  await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: pt.x, y: pt.y, button: 'left', buttons: 1, clickCount: 1 }, page.s);
  await sleep(100);
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: pt.x, y: pt.y, button: 'left', buttons: 0, clickCount: 1 }, page.s);
}

async function sample(doTap) {
  const tick = { atS: Number(((Date.now() - t0) / 1000).toFixed(1)) };
  try {
    if (doTap) {
      const n0 = await ev('window.vetroState?.perf?.taps?.length ?? 0');
      await tapCenter();
      const got = await waitFor('tap recorded', async () => {
        const n = await ev('window.vetroState?.perf?.taps?.length ?? 0');
        return n > n0 ? n : null;
      }, 30_000).catch(() => null);
      tick.tapAnswered = got !== null;
    } else {
      tick.tapAnswered = true;
    }
    const echo = (await sh('echo ok')).trim();
    tick.adbOk = echo === 'ok';
    const st = await ev('({ stats: window.vetroState?.stats ?? null, stopped: window.vetroState?.stopped ?? null })');
    tick.guestNs = st.stats?.guestNs ?? null;
    tick.parallelCores = st.stats?.parallelCores ?? null;
    tick.memory = st.stats?.memory ?? null;
    tick.stopped = st.stopped;
  } catch (e) {
    tick.error = String(e.message ?? e);
    tick.adbOk = false;
    tick.tapAnswered = false;
  }
  result.ticks.push(tick);
  save();
  log(`tick ${result.ticks.length}: tap=${tick.tapAnswered}, adb=${tick.adbOk}, cores=${tick.parallelCores}, guest=${((tick.guestNs ?? 0) / 1e9).toFixed(1)} s, mem=${((tick.memory ?? 0) / 1048576).toFixed(0)} MiB${tick.error ? `, ERROR=${tick.error}` : ''}`);
  return tick;
}

try {
  await waitFor('phone ready', () => ev('window.vetroState?.boot ?? null'), 10 * 60_000);
  log('phone restored');
  await waitFor('adb ready', async () => (await ev('window.vetroAndroid?.state()?.adb?.state')) === 'ready', 8 * 60_000);
  if (MIN_CORES > 1) {
    await waitFor(`${MIN_CORES} cores online`, async () => {
      const n = await ev('window.vetroState?.stats?.parallelCores ?? 0');
      return n >= MIN_CORES ? n : null;
    }, 5 * 60_000);
  }
  const sessionStart = Date.now();
  await sample(false);
  while (Date.now() - sessionStart < MINUTES * 60_000) {
    await sleep(INTERVAL_S * 1000);
    const tick = await sample(true);
    if (tick.stopped || tick.error) break;
  }
} catch (e) {
  result.error = String(e.stack ?? e);
  log(`ERROR: ${e.message ?? e}`);
} finally {
  dog.stop();
  const minSpan = Math.max(0, MINUTES * 60 - INTERVAL_S);
  const verdict = sessionVerdict(result.ticks, { minDurationS: minSpan, minCores: MIN_CORES });
  result.verdict = verdict;
  result.end = new Date().toISOString();
  save();
  log(`VERDICT ${verdict.ok ? 'PASS' : 'FAIL'}${verdict.reasons.length ? `: ${verdict.reasons.join('; ')}` : ''}`);
  await Promise.race([cdp.send('Browser.close').catch(() => {}), sleep(3000)]);
  cdp.close();
  try { process.kill(-proc.pid, 'SIGKILL'); } catch {}
  process.exit(verdict.ok && !result.error ? 0 : 1);
}
