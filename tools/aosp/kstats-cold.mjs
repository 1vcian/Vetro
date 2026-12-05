#!/usr/bin/env node
// Research (docs/research/no-emulated-kernel.md): a cold boot of the phone in
// headless Chrome with the kernel and user counters on (`kstats=1`), sampled
// every 10 s until the home screen (`vetroAndroid.state().home`) plus
// --after seconds, or --minutes of wall time.
//
//   node tools/aosp/kstats-cold.mjs --url URL --profile DIR --out FILE [--minutes N] [--after S] [--webgl]
//
// URL is the app's address; `&cold=1&kstats=1` is appended.

import { writeFileSync } from 'node:fs';
import { findChrome, launch, openPage } from '../../tests/web/chrome.mjs';

const arg = (name, def) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : def;
};
const URL_ = `${arg('url')}&cold=1&kstats=1`;
const OUT = arg('out', 'kstats-cold.json');
const MINUTES = Number(arg('minutes', 40));
const AFTER = Number(arg('after', 60));
const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));
const t0 = Date.now();
const log = (s) => console.log(`[${((Date.now() - t0) / 1000).toFixed(0)} s] ${s}`);
const result = { url: URL_, start: new Date().toISOString(), timeline: [], homeAtS: null };
const save = () => writeFileSync(OUT, JSON.stringify(result));

const { proc, cdp } = await launch(findChrome(), arg('profile'), { webgl: process.argv.includes('--webgl') });
const { page } = await openPage(cdp, URL_);
const ev = (e) => page.eval(e);
try {
  await page.waitFor('page loaded', () => ev("document.readyState === 'complete' && document.querySelector('select[name=profile]')?.options.length > 0"), 60_000);
  await sleep(1000);
  if (!(await ev("document.getElementById('setup').hidden")) && (await ev("document.getElementById('machine').hidden"))) {
    await ev("document.querySelector('#setup button[type=submit]').click()");
  }
  let homeAt = null;
  while (Date.now() - t0 < MINUTES * 60_000) {
    await sleep(10_000);
    const s = await ev(`(() => { const s = window.vetroState?.stats; if (!s) return null;
      return { steps: s.steps, guestSecs: s.guestSecs, kstats: s.kstats ?? null, perf: s.perf ?? null, jit: s.jit ?? null,
        waitMs: s.feeder?.waitMs ?? null, home: window.vetroAndroid?.state().home ?? null, adb: window.vetroAndroid?.state().adb?.state ?? null,
        stopped: window.vetroState.stopped ?? null }; })()`).catch(() => null);
    if (!s) continue;
    if (s.stopped) throw new Error(`machine stopped: ${JSON.stringify(s.stopped)}`);
    const { home, ...rest } = s;
    result.timeline.push({ wall: (Date.now() - t0) / 1000, home: !!home, ...rest });
    if (home && homeAt === null) {
      homeAt = Date.now();
      result.homeAtS = (homeAt - t0) / 1000;
      log(`home screen at guest ${s.guestSecs.toFixed(0)} s`);
    }
    if (result.timeline.length % 6 === 0) {
      const k = s.kstats;
      log(`guest ${s.guestSecs.toFixed(0)} s, adb ${s.adb}${k ? `, EL1 share ${(100 * k[1] / (k[0] + k[1])).toFixed(1)}%` : ''}`);
      save();
    }
    if (homeAt !== null && Date.now() - homeAt > AFTER * 1000) break;
  }
} catch (e) {
  result.error = String(e.stack ?? e);
  log(`error: ${e.message ?? e}`);
} finally {
  result.end = new Date().toISOString();
  save();
  log(`measurements: ${OUT}`);
  await Promise.race([cdp.send('Browser.close').catch(() => {}), sleep(3000)]);
  cdp.close();
  try {
    process.kill(-proc.pid, 'SIGKILL');
  } catch {}
  process.exit(result.error ? 1 : 0);
}
