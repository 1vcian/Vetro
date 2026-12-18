#!/usr/bin/env node
// Short taps on a slow host (M4, the first release's usability): ordinary
// quick mouse clicks on the phone's screen must open what they press. The
// page sends the press and the release to the Worker as two inputs; on a
// slow host the guest's clock falls behind the real one, so a 50 ms click
// can reach Android a few ms of guest time long (docs/progress/M4.md,
// 2026-12-05). Android must still take it as a click.
//
// The ready-made phone (phone-light by default, one core online) shows
// Settings; each tap is a CDP mouse press and release of 50, 100 and 200 ms
// on one of its top-level entries at a fixed point. Whether the entry opened
// is read without accessibility: the focused window (`dumpsys window`)
// leaves Settings' home page for another Settings activity. Back returns.
// Before the page's taps, an `input tap` at the same point (injected in the
// guest, not through the page) shows that the point opens an entry.
//
// Nothing in the session uses uiautomator unless VETRO_TAPS_UIAUTOMATOR=1:
// then a `uiautomator dump` runs a few seconds before every tap (the
// condition under which the rotation test saw quick taps fail; it is the
// diagnosis run, not the criterion).
//
// Criterion (an exit criterion of the first release): every tap opens the
// entry: 20 of 20 taps by default, the lengths in turn (7 of 50 ms, 7 of
// 100 ms, 6 of 200 ms).
//
// VETRO_TAPS_TARGET=drawer: a visitor's tap on an app drawer icon instead
// (docs/progress/M4.md, 2026-12-18): the app's default profile (tablet-light,
// its drawer a sheet in the middle of the screen); before each tap Settings
// is stopped (a first visit's cold start), Home pressed, the drawer opened
// with a drag up through the page (CDP mouse press, moves, release, as a
// mouse does) and left to settle 2.5 s; then the tap on Settings' icon,
// found once with `uiautomator dump` in the drawer and checked with an
// `input tap` there. It opened when Settings is the top resumed activity
// (`dumpsys activity activities`) within 90 s: not the focused window,
// which on this profile is the taskbar's tip ("Do more with the Taskbar",
// a window named `Taskbar Overlay`) after the first app opened from the
// launcher. Criterion: every tap opens Settings, 6 of 6 by default (2 at
// each length).
//
// Heavy (a phone in Chrome): on the build VM only, through its queue
// (tools/remote/README.md), the phone from the VM's mirror:
//   tools/remote/vm-run.sh --no-artifacts functional OWNER 45 -- tools/remote/with-app.sh --build \
//     sh -c 'node tests/web/browser-taps.mjs --out $HOME/taps-out/<name>'
// Options (environment): VETRO_TAPS_PROFILE (phone-light), VETRO_TAPS_N
// (taps in all, 20), VETRO_TAPS_LENGTHS (ms, "50,100,200"),
// VETRO_TAPS_AT (physical pixels "x,y;x,y;..." of entries to try, the first
// that `input tap` opens twice is used; phone-light: Apps, Network & internet,
// Notifications. Not Connected devices: Settings crashes opening it on this
// image, job 00074), VETRO_TAPS_UIAUTOMATOR=1, VETRO_TAPS_MINUTES (stop
// tapping after so many minutes; the run then fails as incomplete). Outside a job it serves the
// app itself on port 8080 with the published image. Needs the release wasm
// build and Chrome (VETRO_CHROME); SKIP without Chrome unless
// VETRO_REQUIRE_BROWSER=1.

import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { appMounts, serve } from '../../tools/web-serve.mjs';
import { check, Fail, run } from './lib.mjs';
import { closeChrome, findChrome, launch, openPage } from './chrome.mjs';

const args = process.argv.slice(2);
const outDir = args.includes('--out') ? args[args.indexOf('--out') + 1] : null;
const DRAWER = process.env.VETRO_TAPS_TARGET === 'drawer';
const PROFILE = process.env.VETRO_TAPS_PROFILE ?? (DRAWER ? 'tablet-light' : 'phone-light');
const N = Number(process.env.VETRO_TAPS_N ?? (DRAWER ? 6 : 20));
const LENGTHS = (process.env.VETRO_TAPS_LENGTHS ?? '50,100,200').split(',').map(Number);
const UIA = process.env.VETRO_TAPS_UIAUTOMATOR === '1';
// Entries of phone-light's Settings home page (540x960): Apps, Network &
// internet, Notifications.
const CANDIDATES = (process.env.VETRO_TAPS_AT ?? '248,500;248,240;248,620').split(';').map((p) => p.split(',').map(Number));
let AT = CANDIDATES[0];
/** How long an entry may take to open after the release (guest busy, one core). */
const OPEN_MS = 30_000;
/** Stop tapping after this many minutes of the run (VETRO_TAPS_MINUTES; the summary still comes). */
const MINUTES = Number(process.env.VETRO_TAPS_MINUTES ?? 0) || Infinity;
const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));
const t00 = Date.now();
const log = (s) => console.log(`[${((Date.now() - t00) / 1000).toFixed(0)} s] ${s}`);

/** The focused window's component (`dumpsys window`), or null in a transition. */
function focusOf(text) {
  const m = /mCurrentFocus=Window\{[^}]*\s(\S+)\}/.exec(text);
  return m ? m[1] : null;
}

/** DOWN and UP of the dispatcher's recent queue (`dumpsys input`): [{ action, x, y, age }]. */
function recentTouches(text) {
  const at = text.indexOf('RecentQueue');
  if (at < 0) return [];
  const end = text.indexOf('PendingEvent', at);
  return text.slice(at, end < 0 ? undefined : end).split('\n')
    .map((l) => /action=(DOWN|UP)\b.*pointers=\[0: \(([\d.]+), ([\d.]+)\)\].*age=(\d+)ms/.exec(l))
    .filter(Boolean).map((m) => ({ action: m[1], x: Number(m[2]), y: Number(m[3]), age: Number(m[4]) }));
}

/**
 * The drawer case (VETRO_TAPS_TARGET=drawer, see the top): taps through the
 * page on Settings' icon in the app drawer, each from a cold Settings.
 */
async function drawerTaps({ cdp, page, ev, sh, shot, fb, results, save }) {
  const OPEN = 90_000;
  const PKG = 'com.android.settings';
  /** The top resumed activity's line, or ''. */
  const resumed = async () => (await sh('dumpsys activity activities | grep -m1 topResumedActivity')).trim();
  const waitOpen = async (t0) => {
    for (;;) {
      if ((await resumed()).includes(`${PKG}/`)) return Date.now() - t0;
      if (Date.now() - t0 > OPEN) return null;
      await sleep(1500);
    }
  };
  const L = await ev(`(() => { const r = document.getElementById('screen').getBoundingClientRect(); return { x: r.left, y: r.top, w: r.width, h: r.height }; })()`);
  const css = (gx, gy) => ({ x: L.x + (L.w * gx) / fb.w, y: L.y + (L.h * gy) / fb.h });
  const mouse = (type, p, buttons = 1) => cdp.send('Input.dispatchMouseEvent', { type, ...p, button: 'left', buttons, clickCount: 1 }, page.s);
  // The drawer's light sheet below the middle of the screen (Launcher3; the home screen's wallpaper is dark).
  const LIGHT = `(() => { const c = document.getElementById('screen'); const d = c.getContext('2d').getImageData(c.width >> 1, (c.height * 3) >> 2, 1, 1).data; return (d[0] + d[1] + d[2]) / 3 > 180; })()`;
  /** Settings stopped, Home, the drawer dragged open through the page and settled; false if it did not open. */
  const drawer = async () => {
    await sh(`am force-stop ${PKG}; input keyevent KEYCODE_HOME`);
    await sleep(3000);
    const n = 10;
    const [x, y0, y1] = [fb.w * 0.5, fb.h * 0.85, fb.h * 0.25];
    await mouse('mousePressed', css(x, y0));
    for (let i = 1; i <= n; i++) {
      await sleep(30);
      await mouse('mouseMoved', css(x, y0 + ((y1 - y0) * i) / n));
    }
    await mouse('mouseReleased', css(x, y1), 0);
    const t = Date.now();
    while (!(await ev(LIGHT).catch(() => false))) {
      if (Date.now() - t > 30_000) return false;
      await sleep(500);
    }
    await sleep(2500);
    return true;
  };
  check(await drawer(), 'the app drawer opens (a drag up through the page)');
  const dump = await sh('uiautomator dump /data/local/tmp/taps-ui.xml >/dev/null 2>&1; cat /data/local/tmp/taps-ui.xml');
  const m = /text="Settings"[^>]*bounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]"/.exec(dump);
  check(m, "Settings' icon is in the drawer (uiautomator dump)");
  const [x0, y0, x1, y1] = m.slice(1).map(Number);
  // The icon's middle: the item is the icon over its label.
  const AT = [Math.round((x0 + x1) / 2), Math.round(y0 + (y1 - y0) * 0.35)];
  results.at = AT;
  log(`Settings' icon: bounds ${x0},${y0} ${x1},${y1}; tapped at ${AT}`);
  await shot('drawer');
  // The control: `input tap` there (in the guest, not through the page) opens Settings.
  check(await drawer(), 'the app drawer opens again');
  const tc = Date.now();
  await sh(`input tap ${AT[0]} ${AT[1]}`);
  const control = await waitOpen(tc);
  results.control.push({ at: AT, ms: [control] });
  log(`control: input tap at ${AT} ${control === null ? `did NOT open Settings (${await resumed()})` : `opened Settings in ${control} ms`}`);
  check(control !== null, 'input tap on the icon opens Settings');
  save();
  const at = css(...AT);
  const hit = await ev(`document.elementFromPoint(${at.x}, ${at.y})?.id ?? null`);
  check(hit === 'screen', `the tap's point is on the screen canvas (${hit})`);
  for (let i = 0; i < N; i++) {
    const hold = LENGTHS[i % LENGTHS.length];
    if (Date.now() - t00 > MINUTES * 60_000) {
      log(`time limit (${MINUTES} min) reached: ${results.taps.length} of ${N} taps sent`);
      break;
    }
    if (!(await drawer())) {
      results.taps.push({ hold, outcome: 'no drawer' });
      log(`tap ${i + 1}: the drawer did not open`);
      await shot(`no-drawer-${i + 1}`);
      continue;
    }
    const t = Date.now();
    await mouse('mousePressed', at);
    await sleep(hold);
    await mouse('mouseReleased', at, 0);
    const real = Date.now() - t;
    const ms = await waitOpen(t);
    const q = recentTouches(await sh('dumpsys input'));
    const down = q.filter((e) => e.action === 'DOWN').at(-1);
    const up = q.filter((e) => e.action === 'UP').at(-1);
    const guestMs = down && up ? down.age - up.age : null;
    const outcome = ms === null ? 'missed' : 'opened';
    results.taps.push({ hold, real, outcome, open_ms: ms, guest_down_up_ms: guestMs, down: down ?? null, up: up ?? null });
    save();
    log(`drawer tap ${i + 1} (${hold} ms, real ${real} ms): ${outcome}${ms === null ? ` (${await resumed()})` : ` in ${ms} ms`}; the guest saw DOWN to UP in ${guestMs ?? '?'} ms${down ? ` at (${down.x}, ${down.y})` : ''}`);
    if (outcome !== 'opened') await shot(`missed-drawer-${i + 1}`);
  }
  const sent = results.taps.length;
  const ok = results.taps.filter((t) => t.outcome === 'opened').length;
  results.summary = { sent, ok };
  save();
  check(sent === N, `${sent} of ${N} drawer taps sent in the time limit`);
  check(ok === sent, `${ok} of ${sent} taps on Settings' drawer icon opened Settings`);
  log(`PASS: ${ok} of ${sent} taps on Settings' drawer icon opened Settings`);
}

run(async () => {
  const chrome = findChrome();
  if (!chrome) {
    if (process.env.VETRO_REQUIRE_BROWSER === '1') throw new Fail('Chrome not found (VETRO_CHROME)');
    console.log('SKIP: Chrome not found (VETRO_CHROME)');
    return;
  }
  if (outDir) mkdirSync(outDir, { recursive: true });
  const srv = process.env.VETRO_APP_URL ? null : await serve({ mounts: appMounts(), port: 8080 });
  // One core (the slow host of the criterion); the drawer case keeps the
  // app's default cores, as a visitor's.
  const cpus = DRAWER ? '' : 'cpus=1';
  const base = srv ? `${srv.url}/app/?${cpus}` : `${process.env.VETRO_APP_URL}&${cpus}`;
  const profile = mkdtempSync(join(tmpdir(), 'vetro-chrome-taps-'));
  const { proc, cdp } = await launch(chrome, profile, { webgl: true });
  const results = { profile: PROFILE, uiautomator: UIA, at: null, lengths: LENGTHS, n: N, control: [], taps: [] };
  const save = () => outDir && writeFileSync(join(outDir, 'taps.json'), JSON.stringify(results, null, 1));
  try {
    const { page } = await openPage(cdp, `${base}&profile=${PROFILE}`);
    const ev = (e) => page.eval(e);
    const sh = async (cmd) => (await ev(`window.vetroAndroid.shell(${JSON.stringify(cmd)})`)).stdout ?? '';
    const shot = async (name) => {
      if (!outDir) return;
      const c = await ev("document.getElementById('screen').toDataURL('image/png')");
      writeFileSync(join(outDir, `${name}.png`), Buffer.from(c.split(',')[1], 'base64'));
    };
    const until = (what, expr, ms) => page.waitFor(what, () => ev(expr).catch(() => null), ms);
    const boot = await until('the restore', 'window.vetroState?.boot ?? null', 20 * 60_000);
    check(boot.mode === 'snapshot', `restored (${boot.mode})`);
    await until('adb', "window.vetroAndroid?.state().adb.state === 'ready'", 10 * 60_000);
    const fb = await ev("(() => { const c = document.getElementById('screen'); return { w: c.width, h: c.height }; })()");
    log(`adb ready; the frame is ${fb.w}x${fb.h}; candidate points ${CANDIDATES.join(' ')}${UIA ? '; uiautomator dump before every tap' : '; no uiautomator in this session'}`);
    // Settings' home page: the window `am start` puts in front (its
    // component, learnt below); an entry: any other Settings window.
    let homeWindow = null;
    let lastRaw;
    const focus = async () => {
      const w = focusOf(await sh('dumpsys window | grep mCurrentFocus'));
      if (w !== lastRaw) log(`  focus: ${w}`);
      lastRaw = w;
      if (w === null || !w.startsWith('com.android.settings/')) return w;
      return homeWindow === null || w === homeWindow ? 'home' : 'entry';
    };
    /** Polls the focus every 1.5 s until `want` or `ms`; returns the ms it took or null. */
    const waitFocus = async (want, ms, t0 = Date.now()) => {
      for (;;) {
        if ((await focus()) === want) return Date.now() - t0;
        if (Date.now() - t0 > ms) return null;
        await sleep(1500);
      }
    };
    /**
     * Settings' home page in front and settled: Back from an entry's page,
     * Settings started again from anything else.
     */
    const home = async () => {
      let f = await focus();
      if (f === 'entry') {
        await sh('input keyevent KEYCODE_BACK');
        f = (await waitFocus('home', 20_000)) === null ? await focus() : 'home';
      }
      if (f !== 'home') {
        // A window without a component (a crash dialog) is closed first.
        if (f !== null && !f.includes('/')) await sh('input keyevent KEYCODE_BACK');
        await sh('am start -W -n com.android.settings/.Settings');
        if ((await waitFocus('home', 60_000)) === null) throw new Fail(`Settings' home page not in front (${await focus()})`);
      }
      await sleep(4000);
    };
    /** The guest's clock against the real one (the Worker's stats, ms; < 0: behind). */
    const ahead = () => ev('window.vetroState.stats?.aheadMs ?? null').catch(() => null);
    const uptime = async () => Number((await sh('cat /proc/uptime')).split(' ')[0]);

    // The screen stays on for the whole run (a long run would otherwise
    // reach the screen-off timeout between taps).
    await sh('svc power stayon true; input keyevent KEYCODE_WAKEUP');
    if (DRAWER) {
      await drawerTaps({ cdp, page, ev, sh, shot, fb, results, save });
      return;
    }
    await sh('am start -W -n com.android.settings/.Settings');
    if ((await waitFocus('home', 3 * 60_000)) === null) throw new Fail(`Settings not in front (${await focus()})`);
    await sleep(8000);
    homeWindow = focusOf(await sh('dumpsys window | grep mCurrentFocus'));
    check(homeWindow?.startsWith('com.android.settings/'), `Settings' home page in front (${homeWindow})`);
    log(`Settings' home page: ${homeWindow}`);
    await shot('settings-home');
    const g0 = await uptime();
    const r0 = Date.now();
    await sleep(10_000);
    results.guestPace = ((await uptime()) - g0) / ((Date.now() - r0) / 1000);
    log(`the guest's clock runs at ${results.guestPace.toFixed(2)} x real time (uptime over 10 s); ahead of the real clock by ${(await ahead())?.toFixed(0)} ms`);

    // The control: the point, tapped twice from inside the guest (`input
    // tap`, not through the page), opens an entry; the first candidate that
    // does is the target. A crash of Settings is shown from its log.
    AT = null;
    for (const c of CANDIDATES) {
      const got = [];
      for (let i = 0; i < 2; i++) {
        await home();
        const t = Date.now();
        await sh(`input tap ${c[0]} ${c[1]}`);
        const ms = await waitFocus('entry', OPEN_MS, t);
        got.push(ms);
        log(`control: input tap at ${c} ${ms === null ? `did NOT open an entry (${lastRaw})` : `opened an entry in ${ms} ms`}`);
        if (ms === null) {
          const crash = (await sh('logcat -d -b crash | grep -m 1 -A 30 "FATAL EXCEPTION"')).trim();
          if (crash) log(`  the crash log:\n${crash}`);
          break;
        }
        if (i === 0) await shot(`control-${c.join('-')}`);
      }
      results.control.push({ at: c, ms: got });
      if (got.length === 2 && got.every((x) => x !== null)) {
        AT = c;
        break;
      }
    }
    check(AT, `a point of ${CANDIDATES.join(' ')} opens a Settings entry (input tap)`);
    results.at = AT;
    log(`target: ${AT}`);
    save();

    const L = await ev(`(() => { const r = document.getElementById('screen-wrap').getBoundingClientRect(); return { x: r.left, y: r.top, w: r.width, h: r.height }; })()`);
    const at = { x: L.x + (L.w * AT[0]) / fb.w, y: L.y + (L.h * AT[1]) / fb.h };
    const hit = await ev(`document.elementFromPoint(${at.x}, ${at.y})?.id ?? null`);
    check(hit === 'screen', `the tap's point is on the screen canvas (${hit})`);
    // The lengths in turn (50, 100, 200, 50, ...): a time limit cuts all of them alike.
    const order = [];
    const per = new Map(LENGTHS.map((h) => [h, 0]));
    for (let i = 0; i < N; i++) {
      const hold = LENGTHS[i % LENGTHS.length];
      order.push([hold, per.get(hold)]);
      per.set(hold, per.get(hold) + 1);
    }
    for (const [hold, i] of order) {
      {
        if (Date.now() - t00 > MINUTES * 60_000) {
          log(`time limit (${MINUTES} min) reached: ${results.taps.length} of ${order.length} taps sent`);
          break;
        }
        await home();
        if (UIA) {
          await sh('uiautomator dump /data/local/tmp/taps-ui.xml >/dev/null 2>&1');
          await sleep(3000);
        }
        const aheadMs = await ahead();
        const t = Date.now();
        await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', ...at, button: 'left', clickCount: 1 }, page.s);
        await sleep(hold);
        await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...at, button: 'left', clickCount: 1 }, page.s);
        const real = Date.now() - t;
        await sleep(1000);
        let ms = await waitFocus('entry', OPEN_MS, t);
        let outcome = ms === null ? 'missed' : 'opened';
        // What the dispatcher saw (guest time between DOWN and UP).
        const q = recentTouches(await sh('dumpsys input'));
        const down = q.filter((e) => e.action === 'DOWN').at(-1);
        const up = q.filter((e) => e.action === 'UP').at(-1);
        const guestMs = down && up ? down.age - up.age : null;
        if (ms === null && (await focus()) === 'entry') outcome = 'late';
        const tap = { hold, real, outcome, open_ms: ms, guest_down_up_ms: guestMs, ahead_ms: aheadMs, down: down ?? null, up: up ?? null };
        results.taps.push(tap);
        save();
        log(`${hold} ms tap ${i + 1}/${per.get(hold)} (real ${real} ms): ${outcome}${ms === null ? '' : ` in ${ms} ms`}; the guest saw DOWN to UP in ${guestMs ?? '?'} ms; clock ahead ${aheadMs?.toFixed(0)} ms before` +
          `${down ? ` at (${down.x}, ${down.y})` : ''}`);
        if (outcome !== 'opened') await shot(`missed-${hold}-${i + 1}`);
      }
    }
    // The table.
    const rows = LENGTHS.map((hold) => {
      const ts = results.taps.filter((t) => t.hold === hold);
      const ok = ts.filter((t) => t.outcome === 'opened').length;
      const g = ts.map((t) => t.guest_down_up_ms).filter((x) => x !== null).sort((a, b) => a - b);
      return { hold, ok, sent: ts.length, guestMin: g[0] ?? null, guestMedian: g[g.length >> 1] ?? null };
    });
    results.summary = rows;
    save();
    for (const r of rows) log(`summary: ${r.hold} ms taps: ${r.ok} of ${r.sent} opened the entry (guest DOWN to UP: min ${r.guestMin} ms, median ${r.guestMedian} ms)${UIA ? ' [uiautomator before each]' : ''}`);
    const sent = results.taps.length;
    const ok = results.taps.filter((t) => t.outcome === 'opened').length;
    check(sent === N, `${sent} of ${N} taps sent in the time limit`);
    check(ok === sent, `${ok} of ${sent} short taps registered`);
    log(`PASS: ${ok} of ${sent} short taps registered (${rows.map((r) => `${r.hold} ms ${r.ok}/${r.sent}`).join(', ')})`);
  } finally {
    save();
    await closeChrome(proc, cdp, profile);
    await srv?.close?.();
  }
});
