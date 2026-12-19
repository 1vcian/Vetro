#!/usr/bin/env node
// The taskbar's tip ("Do more with the Taskbar", a window `Taskbar Overlay`)
// over a visitor's first app on the tablet profile (docs/progress/M4.md,
// 2026-12-18 "drawer taps"): what it costs to stop it after a restore,
// without a new image or new ready-made phones. One visit of the app in
// headless Chrome with the ready-made phone of the profile, then:
//   --mode control   nothing done: the first app is opened from the drawer
//                    and the tip is looked for;
//   --mode restart   Launcher3's preference `launcher.taskbar_edu_tooltip_step`
//                    set to 3 in its prefs file (written in place, so its
//                    owner and SELinux label stay) and the launcher
//                    force-stopped, so it reads the file again: the time
//                    until the home screen is back is measured; then the
//                    first app as above.
// Facts read from the guest either way: the build type, ro.test_harness,
// Launcher3's prefs file before and after, its content providers.
//
//   VETRO_APP_URL=... node tools/research/taskbar-tip.mjs --mode control|restart [--profile tablet-light] [--out DIR]
//
// Heavy (a phone in Chrome): on a hosted runner through
// .github/workflows/phone-tests.yml. SKIP without Chrome unless
// VETRO_REQUIRE_BROWSER=1.

import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { appMounts, serve } from '../web-serve.mjs';
import { check, Fail, run } from '../../tests/web/lib.mjs';
import { closeChrome, findChrome, launch, openPage } from '../../tests/web/chrome.mjs';

const arg = (n, d) => {
  const i = process.argv.indexOf(`--${n}`);
  return i > 0 ? process.argv[i + 1] : d;
};
const MODE = arg('mode', 'control');
const PROFILE = arg('profile', 'tablet-light');
const OUT = arg('out', null);
const PREFS = '/data/data/com.android.launcher3/shared_prefs/com.android.launcher3.prefs.xml';
const KEY = 'launcher.taskbar_edu_tooltip_step';
const t00 = Date.now();
const log = (s) => console.log(`[${((Date.now() - t00) / 1000).toFixed(0)} s] ${s}`);
const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));

run(async () => {
  if (!['control', 'restart'].includes(MODE)) throw new Fail(`--mode ${MODE}: control or restart`);
  const chrome = findChrome();
  if (!chrome) {
    if (process.env.VETRO_REQUIRE_BROWSER === '1') throw new Fail('Chrome not found (VETRO_CHROME)');
    console.log('SKIP: Chrome not found (VETRO_CHROME)');
    return;
  }
  if (OUT) mkdirSync(OUT, { recursive: true });
  const srv = process.env.VETRO_APP_URL ? null : await serve({ mounts: appMounts(), port: 8080 });
  const base = srv ? `${srv.url}/app/?os=android` : process.env.VETRO_APP_URL;
  const url = `${base}&profile=${PROFILE}`;
  const dir = mkdtempSync(join(tmpdir(), 'vetro-chrome-tip-'));
  const { proc, cdp } = await launch(chrome, dir, { webgl: true });
  const result = { mode: MODE, profile: PROFILE, date: new Date().toISOString() };
  try {
    log(`opening ${url}`);
    const { page } = await openPage(cdp, url);
    const ev = (e) => page.eval(e);
    const sh = async (cmd) => (await ev(`window.vetroAndroid.shell(${JSON.stringify(cmd)})`)).stdout ?? '';
    const until = (what, expr, ms) => page.waitFor(what, () => ev(expr).catch(() => null), ms);
    const boot = await until('the restore', 'window.vetroState?.boot ?? null', 20 * 60_000);
    await until('adb', "window.vetroAndroid?.state().adb.state === 'ready'", 10 * 60_000);
    log(`adb ready (${boot.mode})`);
    result.boot = boot.mode;
    check(boot.mode === 'snapshot', `the ready-made phone restored (${boot.mode})`);
    const guestSecs = () => ev('window.vetroState.stats?.guestSecs ?? null');
    const shot = async (name) => {
      if (!OUT) return;
      const c = await ev("document.getElementById('screen').toDataURL('image/png')");
      writeFileSync(join(OUT, `${MODE}-${name}.png`), Buffer.from(c.split(',')[1], 'base64'));
    };

    result.facts = {
      buildType: (await sh('getprop ro.build.type')).trim(),
      testHarness: (await sh('getprop ro.test_harness')).trim(),
      persistTestHarness: (await sh('getprop persist.sys.test_harness')).trim(),
      prefsBefore: (await sh(`su 0 cat ${PREFS}`)).trim(),
      prefsLs: (await sh(`su 0 ls -lZ ${PREFS}`)).trim(),
      providers: (await sh('dumpsys package com.android.launcher3 | grep -iE "Provider|authority" | head -n 20')).trim(),
      focus: (await sh('dumpsys window | grep -m1 mCurrentFocus')).trim(),
    };
    log(`facts ${JSON.stringify(result.facts, null, 1)}`);
    await shot('restored');

    if (MODE === 'restart') {
      // The file rewritten in place (cat > existing file keeps its inode, owner and label).
      const before = result.facts.prefsBefore;
      check(/<map>/.test(before) || /<map\s*\/>/.test(before), `Launcher3's prefs file read (${before.slice(0, 80)})`);
      const line = `    <int name="${KEY}" value="3" />`;
      const keyRe = new RegExp(`<int name="${KEY.replaceAll('.', '\\.')}" value="\\d+" />`);
      const next = keyRe.test(before) ? before.replace(keyRe, line.trim())
        : /<map\s*\/>/.test(before) ? before.replace(/<map\s*\/>/, `<map>\n${line}\n</map>`)
          : before.replace(/<\/map>\s*$/, `${line}\n</map>`);
      const b64 = Buffer.from(`${next}\n`).toString('base64');
      const g0 = await guestSecs();
      const t0 = Date.now();
      await sh(`echo ${b64} | base64 -d > /data/local/tmp/tip-prefs.xml && su 0 sh -c 'cat /data/local/tmp/tip-prefs.xml > ${PREFS}; am force-stop com.android.launcher3'`);
      const tWritten = Date.now() - t0;
      // HOME brought back by the system after the force-stop; started explicitly in case it is not.
      await sh('am start -W -a android.intent.action.MAIN -c android.intent.category.HOME >/dev/null 2>&1');
      let focus = '';
      while (Date.now() - t0 < 180_000) {
        focus = (await sh('dumpsys window | grep -m1 mCurrentFocus')).trim();
        if (/launcher3/i.test(focus)) break;
        await sleep(500);
      }
      const tHome = Date.now() - t0;
      // The launcher's frames settled: the page's frame count still for 3 s.
      let frames = await ev('window.vetroState.gpu?.frames ?? null');
      let stillSince = Date.now();
      while (Date.now() - t0 < 240_000) {
        await sleep(500);
        const f = await ev('window.vetroState.gpu?.frames ?? null');
        if (f !== frames) [frames, stillSince] = [f, Date.now()];
        else if (Date.now() - stillSince >= 3000) break;
      }
      const tSettled = stillSince - t0;
      const g1 = await guestSecs();
      result.restart = { writtenMs: tWritten, homeFocusedMs: tHome, framesSettledMs: tSettled, guestSecs: g0 !== null && g1 !== null ? +(g1 - g0).toFixed(2) : null, focus };
      result.facts.prefsAfter = (await sh(`su 0 cat ${PREFS}`)).trim();
      result.facts.prefsLsAfter = (await sh(`su 0 ls -lZ ${PREFS}`)).trim();
      log(`restart: ${JSON.stringify(result.restart)}; prefs now ${result.facts.prefsAfter}`);
      await shot('after-restart');
      check(new RegExp(`${KEY.replaceAll('.', '\\.')}" value="3"`).test(result.facts.prefsAfter), 'the step is 3 in the file after the restart');
    }

    // The visitor's first app: the drawer opened from Home, Settings' icon tapped.
    await sh('input keyevent KEYCODE_HOME');
    await sleep(3000);
    await sh('input swipe 480 560 480 150 300');
    await sleep(4000);
    const dump = await sh('uiautomator dump /data/local/tmp/tip-ui.xml >/dev/null 2>&1; cat /data/local/tmp/tip-ui.xml');
    const m = /text="Settings"[^>]*bounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]"/.exec(dump);
    check(m !== null, 'Settings in the open drawer');
    const [x0, y0, x1, y1] = m.slice(1).map(Number);
    const at = [Math.round((x0 + x1) / 2), Math.round(y0 + (y1 - y0) * 0.35)];
    await sleep(2000);
    await sh(`input tap ${at[0]} ${at[1]}`);
    const t1 = Date.now();
    const seen = [];
    let tip = false;
    while (Date.now() - t1 < 45_000) {
      const f = (await sh('dumpsys window | grep -m1 mCurrentFocus')).trim();
      const overlay = (await sh('dumpsys window windows | grep -c "Taskbar Overlay"')).trim();
      seen.push(`${Date.now() - t1}:${f.replace(/.*\{[0-9a-f]+ u0 /, '').replace(/\}$/, '')}:${overlay}`);
      if (/Taskbar Overlay/.test(f)) tip = true;
      await sleep(1500);
    }
    await shot('first-app');
    result.firstApp = { at, tip, seen, prefsAfterApp: (await sh(`su 0 cat ${PREFS}`)).trim(), top: (await sh('dumpsys activity activities | grep -m1 topResumedActivity')).trim() };
    log(`first app: ${JSON.stringify(result.firstApp, null, 1)}`);
    log(`RESULT ${JSON.stringify({ mode: MODE, tip, restart: result.restart ?? null })}`);
    if (OUT) writeFileSync(join(OUT, `${MODE}.json`), JSON.stringify(result, null, 1));
  } finally {
    await closeChrome(proc, cdp, dir);
    await srv?.close();
  }
});
