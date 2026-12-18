#!/usr/bin/env node
// Why a tap on an app drawer icon opens nothing (M4, the first release's
// usability; docs/progress/M4.md 2026-12-18 "drawer taps"). One visit of the
// app in a normal (headed) Chrome window, as a visitor's, then rounds of: Home,
// the app drawer (a swipe up), one tap on an icon in it, the outcome followed
// from inside the guest.
//
//   node tools/research/drawer-taps.mjs --profile DIR --out DIR [--url URL]
//        [--rounds mouse,input,...] [--icon settings|clock] [--pause S]
//        [--settle MS] [--headless]
//
// Each round taps the icon one way:
//   mouse    a CDP mouse press and release 100 ms apart (what a real mouse
//            click becomes in Chrome; the tools' taps are the same events);
//   mouse0   press and release with no wait between them;
//   input    `input tap X Y` in the guest (not through the page).
// The icon's place is read once with `uiautomator dump` in the first drawer.
// For each round, from inside the guest: what the touchscreen delivered
// (`getevent -lt`: down, up, their guest times and coordinates), the
// dispatcher's recent queue (`dumpsys input`), the focused window every 0.5 s
// for --wait seconds (`dumpsys window`), and the activity manager's and the
// launcher's log lines (`logcat`). --settle MS: the wait between the drawer's
// swipe and the tap (default 2500, a visitor's; 300 is a quick visitor's).
// --cold: the target app force-stopped before each round.
// Clock (--clock): `am start -W` of Clock cold and warm, with its log.
//
// Results in <out>/result.json and screenshots in <out>/shots.

import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Cdp } from '../../tests/web/chrome.mjs';

const arg = (n, d) => {
  const i = process.argv.indexOf(`--${n}`);
  return i > 0 ? process.argv[i + 1] : d;
};
const flag = (n) => process.argv.includes(`--${n}`);
const PROFILE = arg('profile');
const OUT = arg('out');
const URL_ = arg('url', 'https://1vcian.me/Vetro/app/');
const ROUNDS = arg('rounds', 'mouse,input,mouse,mouse0,mouse,input').split(',');
const ICON = arg('icon', 'settings');
const PAUSE = Number(arg('pause', 20));
const SETTLE = Number(arg('settle', 2500));
const WAIT = Number(arg('wait', 15));
const COLD = flag('cold');
const CLOCK = flag('clock');
if (!PROFILE || !OUT) throw new Error('--profile and --out are required');
mkdirSync(join(OUT, 'shots'), { recursive: true });
const T0 = Date.now();
const now = () => Date.now() - T0;
const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));
const log = (m) => console.log(`[${(now() / 1000).toFixed(1)}] ${m}`);
const result = { url: URL_, date: new Date().toISOString(), settleMs: SETTLE, cold: COLD, rounds: [] };
const save = () => writeFileSync(join(OUT, 'result.json'), JSON.stringify(result, null, 1));

const chromeBin = process.env.VETRO_CHROME ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const proc = spawn(chromeBin, [
  ...(flag('headless') ? ['--headless=new'] : []),
  '--remote-debugging-port=0', `--user-data-dir=${PROFILE}`, '--no-first-run', '--no-default-browser-check',
  '--window-size=1400,1000', '--window-position=40,40',
  '--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding', '--disable-background-timer-throttling',
  'about:blank',
], { stdio: ['ignore', 'ignore', 'pipe'], detached: true });
const wsUrl = await new Promise((ok, ko) => {
  let err = '';
  const t = setTimeout(() => ko(new Error(`Chrome does not answer:\n${err}`)), 60_000);
  proc.stderr.on('data', (d) => {
    err += d;
    const m = /DevTools listening on (ws:\/\/\S+)/.exec(err);
    if (m) { clearTimeout(t); ok(m[1]); }
  });
  proc.on('exit', (c) => ko(new Error(`Chrome exited (${c})`)));
});
const cdp = await Cdp.connect(wsUrl);
result.chrome = (await cdp.send('Browser.getVersion')).product;
const target = (await cdp.send('Target.getTargets')).targetInfos.find((t) => t.type === 'page');
const { sessionId: S } = await cdp.send('Target.attachToTarget', { targetId: target.targetId, flatten: true });
for (const m of ['Page.enable', 'Runtime.enable']) await cdp.send(m, {}, S);
const ev = async (expr) => {
  const r = await cdp.send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true }, S);
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
  return r.result.value;
};
const sh = async (cmd, ms = 60_000) => {
  const r = await Promise.race([ev(`window.vetroAndroid.shell(${JSON.stringify(cmd)})`), sleep(ms).then(() => ({ stdout: `(timeout ${ms / 1000} s)` }))]);
  return r?.stdout ?? '';
};
const BOX = `(() => { const c = document.getElementById('screen'); c.scrollIntoView({ block: 'center' }); const b = c.getBoundingClientRect();
  return { x: b.left, y: b.top, w: b.width, h: b.height, cw: c.width, ch: c.height }; })()`;
/** Guest pixels to the page's CSS pixels. */
async function at(gx, gy) {
  const b = await ev(BOX);
  return { x: b.x + gx * b.w / b.cw, y: b.y + gy * b.h / b.ch };
}
const mouse = (type, p, buttons = 1) => cdp.send('Input.dispatchMouseEvent', { type, x: p.x, y: p.y, button: 'left', buttons, clickCount: 1 }, S);
async function swipe(W, H) {
  const n = 10;
  const x = W * 0.5;
  const y0 = H * 0.85;
  const y1 = H * 0.25;
  await mouse('mousePressed', await at(x, y0));
  for (let i = 1; i <= n; i++) {
    await sleep(30);
    await mouse('mouseMoved', await at(x, y0 + (y1 - y0) * i / n));
  }
  await mouse('mouseReleased', await at(x, y1), 0);
}
let shotN = 0;
async function shot(name) {
  try {
    const b = await ev(BOX);
    const r = await cdp.send('Page.captureScreenshot', { format: 'png', clip: { x: b.x, y: b.y, width: b.w, height: b.h, scale: 1 } }, S);
    writeFileSync(join(OUT, 'shots', `${String(shotN++).padStart(3, '0')}-${name}.png`), Buffer.from(r.data, 'base64'));
  } catch (e) { log(`no screenshot: ${e.message}`); }
}
/** The focused window: its last word (a component), and the whole line in `lastFocusLine`. */
let lastFocusLine = '';
const focus = async () => {
  lastFocusLine = (await sh('dumpsys window | grep mCurrentFocus')).trim();
  return (/mCurrentFocus=Window\{[^}]*\s(\S+)\}/.exec(lastFocusLine) ?? [])[1] ?? null;
};
const pageState = () => ev('(() => { const s = window.vetroState?.stats; return { aheadMs: s?.aheadMs ?? null, guestSecs: s?.guestSecs ?? null, mips: s?.mips ?? null }; })()').catch(() => null);

/** getevent -lt lines to [{ t, type, code, value }] (t in guest seconds). */
function parseGetevent(text) {
  return text.split('\n').map((l) => /\[\s*([\d.]+)\]\s+(?:\S+:\s+)?(\S+)\s+(\S+)\s+(\S+)/.exec(l)).filter(Boolean)
    .map((m) => ({ t: Number(m[1]), type: m[2], code: m[3], value: m[4] }));
}
/**
 * Contacts from the events: [{ down, up, ms, x, y, moves }] with times in guest
 * s. x or y is null when it did not change since the last contact (the input
 * core drops repeated values); `dumpsys input` has the dispatched points.
 * For an `input` round the last contact is the drawer's drag (`input tap`
 * does not go through the touchscreen device).
 */
function contacts(evs) {
  const out = [];
  let cur = null;
  for (const e of evs) {
    if (e.code === 'BTN_TOUCH' && e.value === 'DOWN') { cur = { down: e.t, up: null, x: null, y: null, moves: 0 }; out.push(cur); }
    else if (e.code === 'BTN_TOUCH' && e.value === 'UP' && cur) { cur.up = e.t; cur.ms = Math.round((cur.up - cur.down) * 1000); cur = null; }
    else if (cur && /ABS_MT_POSITION_X|ABS_X$/.test(e.code)) { if (cur.x === null) cur.x = parseInt(e.value, 16); else cur.moves++; }
    else if (cur && /ABS_MT_POSITION_Y|ABS_Y$/.test(e.code)) { if (cur.y === null) cur.y = parseInt(e.value, 16); }
  }
  return out;
}

let exitCode = 0;
try {
  await cdp.send('Page.navigate', { url: URL_ }, S);
  log(`visit: ${URL_}`);
  const until = Date.now() + 15 * 60_000;
  while (Date.now() < until) {
    await sleep(1000);
    const st = await ev("window.vetroAndroid?.state?.()?.adb?.state ?? null").catch(() => null);
    if (st === 'ready') break;
  }
  log('adb ready');
  result.adbReadyMs = now();
  const W = await ev("document.getElementById('screen').width");
  const H = await ev("document.getElementById('screen').height");
  result.screen = { W, H };
  log(`screen ${W}x${H}; pause ${PAUSE} s`);
  await sleep(PAUSE * 1000);
  // The touchscreen's device.
  const lp = await sh('getevent -pl 2>/dev/null');
  result.devices = lp.slice(0, 4000);
  const dev = (() => {
    for (const block of lp.split(/add device \d+: /).slice(1)) {
      if (/ABS_MT_POSITION_X|ABS_X/.test(block) && /INPUT_PROP_DIRECT/.test(block)) return block.split('\n')[0].trim();
    }
    return null;
  })();
  result.touchDevice = dev;
  log(`touchscreen ${dev}`);
  result.longPressTimeout = (await sh('settings get secure long_press_timeout')).trim();
  const home = () => ev("document.getElementById('nav-home')?.click()");
  // The icon's place: one drawer, uiautomator.
  await home();
  await sleep(1500);
  await swipe(W, H);
  await sleep(3000);
  const dump = await sh('uiautomator dump /data/local/tmp/ui.xml >/dev/null 2>&1; cat /data/local/tmp/ui.xml', 90_000);
  const label = ICON === 'clock' ? 'Clock' : 'Settings';
  const m = new RegExp(`text="${label}"[^>]*bounds="\\[(\\d+),(\\d+)\\]\\[(\\d+),(\\d+)\\]"`).exec(dump)
    ?? new RegExp(`content-desc="${label}"[^>]*bounds="\\[(\\d+),(\\d+)\\]\\[(\\d+),(\\d+)\\]"`).exec(dump);
  if (!m) { writeFileSync(join(OUT, 'ui.xml'), dump); throw new Error(`${label} not found in the drawer's dump`); }
  const [x0, y0, x1, y1] = m.slice(1).map(Number);
  // The icon's middle (the label is below it): a third of the way down the item.
  const IX = Math.round((x0 + x1) / 2);
  const IY = Math.round(y0 + (y1 - y0) * 0.35);
  result.icon = { label, bounds: [x0, y0, x1, y1], tap: [IX, IY] };
  log(`${label} at ${IX},${IY} (bounds ${x0},${y0} ${x1},${y1})`);
  await shot('drawer-dump');
  const pkg = ICON === 'clock' ? 'com.android.deskclock' : 'com.android.settings';

  for (const [i, how] of ROUNDS.entries()) {
    const r = { n: i + 1, how };
    log(`round ${r.n}: ${how}`);
    await home();
    if (COLD) await sh(`am force-stop ${pkg}`);
    await sleep(2500);
    await sh(`logcat -c; pkill getevent; (getevent -lt ${dev} > /data/local/tmp/ge.txt 2>&1 &) ; sleep 0.3`);
    await swipe(W, H);
    await sleep(SETTLE);
    r.before = await pageState();
    await shot(`r${r.n}-${how}-drawer`);
    r.focusBefore = await focus();
    const p = await at(IX, IY);
    const t = now();
    r.tapAtMs = t;
    if (how === 'mouse' || how === 'mouse0') {
      await mouse('mousePressed', p);
      if (how === 'mouse') await sleep(100);
      await mouse('mouseReleased', p, 0);
    } else if (how === 'input') {
      await sh(`input tap ${IX} ${IY}`);
    } else throw new Error(`round ${how}?`);
    r.sentMs = now() - t;
    await sleep(400);
    await shot(`r${r.n}-${how}-0.4s`);
    r.focus = [];
    while (now() - t < WAIT * 1000) {
      const f = await focus();
      r.focus.push({ ms: now() - t, f, ...(f && !f.includes('/') ? { line: lastFocusLine } : {}) });
      if (flag('shots')) await shot(`r${r.n}-${how}-${now() - t}ms`);
      if (f && f.includes(pkg) && !r.openedMs) { r.openedMs = now() - t; await shot(`r${r.n}-${how}-opened`); }
      if (r.openedMs && now() - t > r.openedMs + 2000) break;
      await sleep(500);
    }
    if (!r.openedMs) await shot(`r${r.n}-${how}-not-opened`);
    await sh('pkill getevent');
    const ge = await sh('cat /data/local/tmp/ge.txt');
    r.contacts = contacts(parseGetevent(ge));
    r.getevent = ge.split('\n').length > 400 ? `${ge.split('\n').slice(0, 400).join('\n')}\n...` : ge;
    const q = await sh('dumpsys input | grep -A12 RecentQueue');
    r.recentQueue = q;
    r.logcat = await sh('logcat -d -v monotonic 2>&1 | grep -E "ActivityTaskManager|Displayed|Launcher|Taskbar|AndroidRuntime|ANR" | tail -60');
    // Guest times (s, monotonic): the tap's UP, the activity's start, its first frame.
    const up = r.contacts.at(-1)?.up ?? null;
    const startL = /^\s*([\d.]+).*START u0 .*cmp=([^\s}]+)/m.exec(r.logcat);
    const dispL = /^\s*([\d.]+).*Displayed (\S+).*: \+(\S+)/m.exec(r.logcat);
    r.guest = { upS: up, startS: startL ? Number(startL[1]) : null, started: startL?.[2] ?? null, displayedS: dispL ? Number(dispL[1]) : null, displayed: dispL ? `${dispL[2]} +${dispL[3]}` : null };
    r.after = await pageState();
    log(`round ${r.n} ${how}: guest ${JSON.stringify(r.guest)}`);
    log(`round ${r.n} ${how}: ${r.openedMs ? `opened in ${r.openedMs} ms` : 'NOT opened'}; contacts ${JSON.stringify(r.contacts.map((c) => ({ ms: c.ms, x: c.x, y: c.y, moves: c.moves })))}`);
    result.rounds.push(r);
    save();
  }
  if (CLOCK) {
    await home();
    await sleep(2000);
    result.clock = {};
    for (const k of ['cold', 'warm', 'warm2']) {
      if (k === 'cold') await sh('am force-stop com.android.deskclock');
      await sh('logcat -c');
      const t = now();
      const out = await sh('am start -W -n com.android.deskclock/.DeskClock', 120_000);
      const ms = now() - t;
      await sleep(6000);
      await shot(`clock-${k}`);
      const lc = await sh('logcat -d -v monotonic 2>&1 | grep -iE "deskclock|ActivityTaskManager|Displayed|ANR|FATAL|Choreographer|splash" | tail -80');
      result.clock[k] = { wallMs: ms, am: out, logcat: lc, focus: await focus() };
      log(`Clock ${k}: ${out.replace(/\s+/g, ' ').slice(0, 300)} (${ms} ms wall)`);
      await home();
      await sleep(3000);
      save();
    }
  }
} catch (e) {
  log(`error: ${e.stack ?? e.message}`);
  result.error = e.message;
  exitCode = 1;
} finally {
  save();
  try { process.kill(-proc.pid, 'SIGKILL'); } catch {}
  process.exit(exitCode);
}
