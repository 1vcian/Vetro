#!/usr/bin/env node
// First-release criterion B5 (docs/PLAN.md): several catalog apps installed
// and opened in a row with 4 cores, for several rounds, with the phone's clock
// moving and no stall.
//
//   node tools/aosp/soak-installs.mjs --url URL --profile DIR --out DIR \
//        [--apps minesweeper,flowit,chromium] [--rounds 3] [--min-cores 4] \
//        [--webgl] [--deadline 55]
//
// Between rounds, already-installed apps are uninstalled via adb and the
// catalog panel is refreshed so every step exercises the full install -> open
// -> home -> guest-clock path. Exits 0 only when installsVerdict passes.

import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { findChrome, launch, openPage } from '../../tests/web/chrome.mjs';
import { installsVerdict } from './soak-verdict.mjs';
import { watchdog } from './watchdog.mjs';

const arg = (name, def) => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : def;
};
const URL_ = arg('url', null);
if (!URL_) throw new Error('--url URL is required');
const PROFILE = arg('profile', '/tmp/vetro-b5');
const OUT = arg('out', '/tmp/vetro-b5-out');
const APPS = arg('apps', 'minesweeper,flowit,chromium').split(',').map((s) => s.trim()).filter(Boolean);
const ROUNDS = Number(arg('rounds', 3));
const MIN_CORES = Number(arg('min-cores', 4));
const WEBGL = process.argv.includes('--webgl');
const DEADLINE_MIN = Number(arg('deadline', 55));

mkdirSync(OUT, { recursive: true });
const t0 = Date.now();
const secs = () => ((Date.now() - t0) / 1000).toFixed(1);
const log = (s) => console.log(`[${secs()} s] ${s}`);
const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));

const result = {
  criterion: 'B5',
  url: URL_,
  apps: APPS,
  rounds: ROUNDS,
  minCores: MIN_CORES,
  start: new Date().toISOString(),
  steps: [],
};
const save = () => writeFileSync(join(OUT, 'soak-installs.json'), JSON.stringify(result, null, 2));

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

const EVAL_MS = 180_000;
const ev = (e) => dog.limit(page.eval(e), EVAL_MS, `page eval ${e.slice(0, 80)}`);
const waitFor = (what, pred, ms) => {
  dog.waitingFor(what);
  return page.waitFor(what, pred, ms);
};

const { page } = await openPage(cdp, URL_);

async function sh(cmd, ms = 120_000) {
  dog.waitingFor(`adb shell ${cmd}`);
  return dog.limit(
    page.eval(`window.vetroAndroid.shell(${JSON.stringify(cmd)}).then((r) => r?.stdout ?? '')`),
    ms,
    `adb shell ${cmd}`,
  );
}

async function readFocus() {
  const out = await sh('dumpsys window | grep -E "mCurrentFocus|mFocusedApp" | head -n 4');
  return out.trim().split('\n')[0] ?? '';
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
  await waitFor('catalog loaded', async () => (await ev('window.vetroCatalog?.state()?.apps?.length ?? 0')) > 0, 2 * 60_000);
  const catalog = await ev('window.vetroCatalog.state()');
  const byId = new Map(catalog.apps.map((a) => [a.id, a]));
  for (const id of APPS) {
    if (!byId.has(id)) throw new Error(`catalog app "${id}" not found (have: ${[...byId.keys()].join(', ')})`);
  }

  for (let round = 1; round <= ROUNDS; round++) {
    for (const id of APPS) {
      const app = byId.get(id);
      const step = { round, app: id, package: app.package, startedAtS: (Date.now() - t0) / 1000 };
      try {
        // Ensure a fresh install on every step (re-installs after round 1).
        const listed = await sh(`pm path ${app.package}`);
        if (listed.includes('package:')) {
          log(`round ${round} ${id}: uninstalling previous copy (${app.package})`);
          await sh(`pm uninstall ${app.package}`);
          await ev('window.vetroCatalog.refresh()');
          await sleep(1000);
        }
        const ti = Date.now();
        log(`round ${round} ${id}: installing`);
        dog.waitingFor(`install ${id} (round ${round})`);
        const res = await dog.limit(
          page.eval(`window.vetroCatalog.install(${JSON.stringify(id)})`),
          15 * 60_000,
          `install ${id} (round ${round})`,
        );
        step.installS = Number(((Date.now() - ti) / 1000).toFixed(1));
        step.installed = res?.phase === 'installed';
        if (!step.installed) throw new Error(`install ended in ${JSON.stringify(res)}`);

        const to = Date.now();
        log(`round ${round} ${id}: installed in ${step.installS} s, opening`);
        dog.waitingFor(`open ${id} (round ${round})`);
        await dog.limit(
          page.eval(`window.vetroCatalog.open(${JSON.stringify(id)})`),
          3 * 60_000,
          `open ${id} (round ${round})`,
        );
        const focus = await waitFor(
          `${id} focused`,
          async () => {
            const f = await readFocus();
            return f.includes(app.package) ? f : null;
          },
          3 * 60_000,
        ).catch(async () => await readFocus());
        step.openS = Number(((Date.now() - to) / 1000).toFixed(1));
        step.focus = focus;
        step.opened = focus.includes(app.package);

        // Return Home and let the guest tick before reading the clock.
        await sh('input keyevent KEYCODE_HOME');
        await sleep(3000);
        const st = await ev('({ stats: window.vetroState?.stats ?? null, stopped: window.vetroState?.stopped ?? null })');
        step.guestSecs = st.stats?.guestSecs ?? null;
        step.parallelCores = st.stats?.parallelCores ?? null;
        step.memory = st.stats?.memory ?? null;
        step.stopped = st.stopped;
        log(`round ${round} ${id}: opened=${step.opened} (${step.openS} s), cores=${step.parallelCores}, guest=${(step.guestSecs ?? 0).toFixed(1)} s, mem=${((step.memory ?? 0) / 1048576).toFixed(0)} MiB`);
      } catch (e) {
        step.error = String(e.message ?? e);
        const st = await ev('({ stats: window.vetroState?.stats ?? null, stopped: window.vetroState?.stopped ?? null })').catch(() => ({}));
        step.guestSecs = st.stats?.guestSecs ?? null;
        step.parallelCores = st.stats?.parallelCores ?? null;
        step.stopped = st.stopped ?? null;
        log(`round ${round} ${id}: ERROR ${step.error}`);
      }
      result.steps.push(step);
      save();
      if (step.stopped || step.error) break;
    }
    if (result.steps.at(-1)?.stopped || result.steps.at(-1)?.error) break;
  }
} catch (e) {
  result.error = String(e.stack ?? e);
  log(`ERROR: ${e.message ?? e}`);
} finally {
  dog.stop();
  const verdict = installsVerdict(result.steps, { expected: APPS.length * ROUNDS, minCores: MIN_CORES });
  result.verdict = verdict;
  result.end = new Date().toISOString();
  save();
  log(`VERDICT ${verdict.ok ? 'PASS' : 'FAIL'}${verdict.reasons.length ? `: ${verdict.reasons.join('; ')}` : ''}`);
  await Promise.race([cdp.send('Browser.close').catch(() => {}), sleep(3000)]);
  cdp.close();
  try { process.kill(-proc.pid, 'SIGKILL'); } catch {}
  process.exit(verdict.ok && !result.error ? 0 : 1);
}
