#!/usr/bin/env node
// Every top-level entry of Settings opened in turn on a restored ready-made
// phone (a report: which entries crash Settings, and the exception). For
// each entry: Settings started afresh (`am start -W`), the crash buffer
// cleared, the entry found by uiautomator and tapped from inside the guest
// (`input tap`, its centre), then the focused window and `logcat -b crash`
// from `FATAL EXCEPTION` down. Found on image fc198d7: "Connected devices"
// crashes Settings (SettingsActivity.switchToFragment).
//
// Heavy (a phone in Chrome): on the build VM through its queue, inside
// tools/remote/with-app.sh (VETRO_APP_URL names the image).
//   VETRO_SETTINGS_PROFILE=phone-light node tests/web/browser-settings-entries.mjs --out FILE.json
// Each entry is named by the fragment Settings switched to (its own log line
// "Switching to fragment <class>"), not by its position or title.
// Verdict: PASS when every crash is a known issue of the image under test
// (KNOWN_CRASHES, by fragment class) and every known one really crashed (a
// known entry that opens is reported "fixed: remove from the list", not a
// failure); FAIL on a crash not listed, and on an entry that sends the
// focus back to the launcher without a crash record. The full FATAL
// EXCEPTION block is kept for every crash, listed or not. The report
// (--out) is written either way. SKIP without Chrome unless VETRO_REQUIRE_BROWSER=1.

import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { check, Fail, run } from './lib.mjs';
import { closeChrome, findChrome, launch, openPage } from './chrome.mjs';
import { KNOWN_CRASHES, plainTitle, settingsEntries, settingsVerdict } from './settings-entries.mjs';

const args = process.argv.slice(2);
const outFile = args.includes('--out') ? args[args.indexOf('--out') + 1] : null;
// --only TEXT: only the entries whose title contains TEXT (a rerun of one entry).
const only = args.includes('--only') ? args[args.indexOf('--only') + 1] : null;
const PROFILE = process.env.VETRO_SETTINGS_PROFILE ?? 'phone-light';
const t00 = Date.now();
const log = (s) => console.log(`[${((Date.now() - t00) / 1000).toFixed(0)} s] ${s}`);
const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));

run(async () => {
  const chrome = findChrome();
  if (!chrome) {
    if (process.env.VETRO_REQUIRE_BROWSER === '1') throw new Fail('Chrome not found (VETRO_CHROME)');
    console.log('SKIP: Chrome not found (VETRO_CHROME)');
    return;
  }
  if (!process.env.VETRO_APP_URL) throw new Fail('VETRO_APP_URL (tools/remote/with-app.sh) is needed');
  const profile = mkdtempSync(join(tmpdir(), 'vetro-chrome-settings-'));
  const { proc, cdp } = await launch(chrome, profile, { webgl: true });
  const report = { url: process.env.VETRO_APP_URL, profile: PROFILE, version: null, entries: [] };
  const manifestUrl = new URL(process.env.VETRO_APP_URL).searchParams.get('manifest');
  if (manifestUrl) report.version = (await (await fetch(manifestUrl)).json()).version ?? null;
  try {
    const { page } = await openPage(cdp, `${process.env.VETRO_APP_URL}&cpus=1&profile=${PROFILE}`);
    const ev = (e) => page.eval(e);
    const sh = async (cmd) => (await ev(`window.vetroAndroid.shell(${JSON.stringify(cmd)})`)).stdout ?? '';
    const until = (what, expr, ms) => page.waitFor(what, () => ev(expr).catch(() => null), ms);
    await until('the restore', 'window.vetroState?.boot ?? null', 20 * 60_000);
    await until('adb', "window.vetroAndroid?.state().adb.state === 'ready'", 10 * 60_000);
    const home = async () => {
      await sh('am force-stop com.android.settings; am start -W -n com.android.settings/.Settings | tail -n 2');
      await sleep(8000);
      return settingsEntries(await sh('uiautomator dump /data/local/tmp/settings-ui.xml >/dev/null 2>&1; cat /data/local/tmp/settings-ui.xml'));
    };
    const { width, height } = await ev('({ width: document.getElementById("screen").width, height: document.getElementById("screen").height })');
    const dump = async () => settingsEntries(await sh('uiautomator dump /data/local/tmp/settings-ui.xml >/dev/null 2>&1; cat /data/local/tmp/settings-ui.xml'));
    const scroll = async () => { await sh(`input swipe ${width >> 1} ${Math.round(height * 0.8)} ${width >> 1} ${Math.round(height * 0.3)} 400`); await sleep(3000); };
    // Every entry, with the swipes it takes to reach it (the list is longer than the screen).
    const all = [];
    let shown = await home();
    for (let swipes = 0; swipes < 6; swipes++) {
      const fresh = shown.filter((e) => !all.some((a) => a.title === e.title));
      if (swipes > 0 && !fresh.length) break;
      for (const e of fresh) all.push({ title: e.title, swipes });
      await scroll();
      shown = await dump();
    }
    log(`entries: ${all.map((e) => e.title).join(' | ')}`);
    check(all.length > 3, `Settings' entries read (${all.length})`);
    const chosen = only ? all.filter((e) => plainTitle(e.title).includes(only)) : all;
    check(chosen.length > 0, `entries chosen (${only ?? 'all'}): ${chosen.length}`);
    for (const { title, swipes } of chosen) {
      await home();
      for (let i = 0; i < swipes; i++) await scroll();
      let e = (await dump()).find((x) => x.title === title);
      // A swipe does not always scroll the same distance (a fling on the
      // landscape screen): a few more until the entry shows.
      for (let more = 0; !e && more < 3; more++) {
        await scroll();
        e = (await dump()).find((x) => x.title === title);
      }
      if (!e) {
        report.entries.push({ title, result: 'not on screen' });
        continue;
      }
      await sh('logcat -b crash -c; logcat -c');
      await sh(`input tap ${e.x} ${e.y}`);
      await sleep(15_000);
      let focus = (await sh('dumpsys window | grep -m1 mCurrentFocus')).trim();
      // An entry that opens another app by intent (Security & privacy: the
      // Safety Center of PermissionController) can take longer on one core:
      // wait (up to 90 s more) for a named window, a crash or an ANR.
      let anr = null;
      for (let waited = 0; waited < 90_000 && !/\//.test(focus); waited += 5000) {
        if ((await sh('logcat -b crash -d | grep -c "FATAL EXCEPTION"')).trim() !== '0') break;
        anr = (await sh('logcat -b events -d | grep am_anr | tail -n 1')).trim() || null;
        if (anr) break;
        await sleep(5000);
        focus = (await sh('dumpsys window | grep -m1 mCurrentFocus')).trim();
      }
      const started = (await sh('logcat -d -s ActivityTaskManager:I | grep "START u0" | tail -n 1')).trim() || null;
      // The entry's fragment: SettingsActivity logs it before the switch.
      const fragment = /Switching to fragment ([\w.$]+)/.exec((await sh('logcat -d -s SettingsActivity:D | grep "Switching to fragment" | tail -n 1')))?.[1] ?? null;
      // The crash buffer, and the main buffer's AndroidRuntime lines as a
      // second source (a process killed before its crash line reached -b crash).
      let crash = (await sh('logcat -b crash -d')).split('\n');
      if (!crash.some((l) => l.includes('FATAL EXCEPTION'))) crash = (await sh('logcat -d -s AndroidRuntime:E')).split('\n');
      const at = crash.findIndex((l) => l.includes('FATAL EXCEPTION'));
      const lines = at < 0 ? [] : crash.slice(at, at + 120);
      // The exception class and message, and every "Caused by" (the root cause is the last one).
      const exception = lines.find((l, i) => i > 0 && /^[\w.$]+(Exception|Error)\b/.test(l.replace(/^.*?AndroidRuntime\s*:\s?/, ''))) ?? null;
      const causes = lines.filter((l) => /Caused by:/.test(l));
      // Back at the launcher without a crash record: left Settings. Another
      // app in front (an entry that opens microG's own screen): opened.
      const result = at >= 0 ? 'crash' : anr ? 'anr' : (/launcher/i.test(focus) || !/\//.test(focus) ? 'left Settings' : 'opened');
      report.entries.push({ title, fragment, x: e.x, y: e.y, result, focus, started, anr, exception, causes, crash: lines });
      log(`${title} [${fragment ?? '-'}]: ${result}; ${focus}${exception ? `; ${exception.trim()}` : ''}${causes.length ? `; ${causes.at(-1).trim()}` : ''}`);
      if (result === 'crash') console.log(lines.join('\n'));
      await sh('input keyevent KEYCODE_BACK');
    }
  } finally {
    if (outFile) writeFileSync(outFile, `${JSON.stringify(report, null, 1)}\n`);
    await closeChrome(proc, cdp);
  }
  const crashed = report.entries.filter((e) => e.result === 'crash').map((e) => e.title);
  report.only = only;
  const v = settingsVerdict(report.entries, KNOWN_CRASHES[report.version] ?? [], only ? { minEntries: 1, only: true } : {});
  report.verdict = v;
  if (outFile) writeFileSync(outFile, `${JSON.stringify(report, null, 1)}\n`);
  console.log(`Settings entries: ${report.entries.length}, crashed: ${crashed.length ? crashed.join(', ') : 'none'}; image ${report.version}, known crashes: ${(KNOWN_CRASHES[report.version] ?? []).join(', ') || 'none'}`);
  for (const f of v.fixed) console.log(`fixed: ${f}`);
  for (const f of v.failures) console.log(`failure: ${f}`);
  check(v.ok, `Settings entries: every crash a known issue of this image, every known one seen (${v.failures.length} failure(s))`);
});
