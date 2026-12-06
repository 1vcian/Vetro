#!/usr/bin/env node
// The timed run through Vetro Connect (docs/PLAN.md, First release, C1 and
// R1): the phone that Connect runs with QEMU on this computer, its screen in
// headless Chrome (Connect's own workspace page, /machine/app/), timed from
// Connect's start to the home screen, then the path's steps of
// tools/aosp/path-steps.mjs: the app drawer, Settings (to its own window, not
// its splash screen), Home, a catalog app installed and opened, Home.
//
//   node tools/aosp/connect-path.mjs --machine-dir DIR [--fresh] [--out DIR]
//        [--label NAME] [--app minesweeper] [--flowit] [--connect PROGRAM]
//        [--python python3] [--port N] [--boot-limit-min 120] [--home-only]
//   node tools/aosp/connect-path.mjs --attach http://127.0.0.1:8787 --key KEY [--out DIR] ...
//
// Without --attach the tool starts Connect itself (`relay/py/connect.py` with
// --python, or the packaged program given with --connect) with
// `--local-compute --no-ui --no-browser --port 0` and the
// phone's directory --machine-dir (its image is downloaded there on the first
// run, 1.7 GB), and ends it with SIGTERM at the end (Connect syncs the
// guest's disks and tells QEMU to quit). --fresh deletes the phone's writable disk (userdata.qcow2)
// first: a first start of Android, as after installing Connect; without it,
// a later start. --fresh needs --machine-dir, so it never touches the phone
// in Connect's default place.
//
// --attach URL --key KEY: drives a Connect that is already running (on a
// Raspberry Pi through the SSH tunnel of docs/user/internet.md: the key is
// the part after `#local=` in the address Connect prints). Times then start
// when the tool starts; the guest's own uptime at the home screen
// (/proc/uptime) is the boot time.
//
// --home-only: no browser, only Connect's start to the home screen (Android
// booted and the launcher in focus, read with adb): the connect workflow's
// phone job, on runners where a browser on the phone's screen is not needed.
//
// --flowit: also installs and opens Flowit (a portrait-only app) and saves
// its screen, to see how the viewer shows a turned display (ADR 0081).
//
// Prints one result table; the measurements (every status Connect showed with
// its time, each step's times) go to <out>/connect-path-<label>.json, the
// screens to <out>/<label>-*.png. Exit status 1 if a step failed.

import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { closeChrome, findChrome, launch, openPage } from '../../tests/web/chrome.mjs';
import { connectShell } from './connect-adb.mjs';
import { conditions, displayedLine, DRAWER_SWIPE, SETTINGS_ICON, timedAction } from './path-steps.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const argv = process.argv.slice(2);
const arg = (name, def = null) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? argv[i + 1] : def;
};
const flag = (name) => argv.includes(`--${name}`);

const ATTACH = arg('attach');
const MACHINE_DIR = arg('machine-dir');
const FRESH = flag('fresh');
const OUT = resolve(arg('out', join(tmpdir(), 'connect-path')));
const LABEL = arg('label', ATTACH ? 'attach' : FRESH ? 'fresh' : 'warm');
const APP = arg('app', 'minesweeper');
const FLOWIT = flag('flowit');
const HOME_ONLY = flag('home-only');
const BOOT_LIMIT_MS = Number(arg('boot-limit-min', 120)) * 60_000;
const LONG = 240_000;

if (FRESH && (!MACHINE_DIR || ATTACH)) {
  console.error('--fresh needs --machine-dir (and no --attach): it deletes that phone\'s writable disk');
  process.exit(2);
}
if (ATTACH && !arg('key')) {
  console.error('--attach needs --key');
  process.exit(2);
}
mkdirSync(OUT, { recursive: true });

const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));
const t0 = Date.now();
const secs = (t = Date.now()) => (t - t0) / 1000;
const log = (s) => console.log(`[${secs().toFixed(1)} s] ${s}`);
const result = { label: LABEL, start: new Date().toISOString(), mode: ATTACH ? 'attach' : 'started', fresh: FRESH, statuses: [], milestones: {}, steps: [] };
const save = () => writeFileSync(join(OUT, `connect-path-${LABEL}.json`), JSON.stringify(result, null, 2));
const milestone = (name, extra = {}) => {
  if (result.milestones[name]) return;
  result.milestones[name] = { s: +secs().toFixed(1), ...extra };
  log(`${name}${Object.keys(extra).length ? ` ${JSON.stringify(extra)}` : ''}`);
  save();
};

// ---- Connect -----------------------------------------------------------------

let connect = null;
let gateway;
let key;
if (ATTACH) {
  gateway = ATTACH.replace(/\/+$/, '');
  key = arg('key');
} else {
  const dir = resolve(MACHINE_DIR);
  mkdirSync(dir, { recursive: true });
  if (FRESH) rmSync(join(dir, 'userdata.qcow2'), { force: true });
  result.imageCached = existsSync(join(dir, 'base/disk.img'));
  const program = arg('connect');
  // The address and key come in a file (TEST ONLY option): a packaged
  // Connect on Windows has no console to print them on.
  const readyFile = join(mkdtempSync(join(tmpdir(), 'connect-ready-')), 'ready.json');
  const opts = ['--local-compute', '--no-ui', '--no-browser', '--port', arg('port', '0'), '--machine-dir', dir, '--test-ready-file', readyFile];
  const [cmd, args] = program ? [program, opts] : [arg('python', 'python3'), [join(ROOT, 'relay/py/connect.py'), ...opts]];
  connect = spawn(cmd, args, { stdio: ['ignore', 'inherit', 'inherit'] });
  // Never left running by a run that ends early (it holds the phone's lock).
  process.on('exit', () => {
    if (connect.exitCode === null) connect.kill('SIGKILL');
  });
  let exited = null;
  connect.once('exit', (code) => { exited = code; });
  for (;;) {
    if (existsSync(readyFile)) break;
    if (exited !== null) throw new Error(`Connect exited (${exited}) before it was ready`);
    await sleep(100);
  }
  const ready = JSON.parse(readFileSync(readyFile, 'utf8'));
  rmSync(readyFile);
  gateway = ready.url;
  key = ready.page.split('#local=')[1] ?? ready.page.split('#')[1];
  milestone('Connect listening', { gateway });
}
const headers = { Authorization: `Bearer ${key}`, Origin: gateway };
const shell = (cmd, opts) => connectShell(gateway, key, cmd, opts);

/** Connect's status, every second: each new text with its time. */
let status = {};
let polling = true;
const pollStatus = (async () => {
  let last = '';
  while (polling) {
    try {
      const r = await fetch(`${gateway}/machine/status`, { headers });
      if (r.ok) {
        status = await r.json();
        // Without the download's running counter.
        const text = status.status.replace(/ · [\d,]+ of [\d,]+ MB \(\d+%\)$/, '');
        if (text !== last) {
          last = text;
          result.statuses.push({ s: +secs().toFixed(1), status: text });
          log(`status: ${text}`);
          save();
        }
      }
    } catch { /* Connect not answering yet */ }
    await sleep(1000);
  }
})();

// ---- The page ------------------------------------------------------------------

// --home-only (the connect workflow's phone job): no browser; the home screen
// from adb alone (Android booted, the launcher in focus).
const chrome = HOME_ONLY ? null : findChrome();
if (!chrome && !HOME_ONLY) throw new Error('Chrome not found (VETRO_CHROME)');
const profile = mkdtempSync(join(tmpdir(), 'connect-path-'));
const { proc, cdp } = chrome ? await launch(chrome, profile) : {};
const PAGE = `${gateway}/machine/app/#${key}`;
let { page, targetId } = chrome ? await openPage(cdp, PAGE) : {};
const ev = (e) => page.eval(e);
const CANVAS = "document.querySelector('#local-display canvas')";
const C = conditions(CANVAS);

async function shot(name) {
  if (!page) return;
  try {
    const url = await ev(`${CANVAS}.toDataURL('image/png')`);
    writeFileSync(join(OUT, `${LABEL}-${name}.png`), Buffer.from(url.split(',')[1], 'base64'));
  } catch (e) {
    log(`no screenshot ${name}: ${e.message}`);
  }
}

/** Client coordinates of the screen's point (fx, fy), fractions of the frame. */
const at = (fx, fy) => ev(`(() => { const b = ${CANVAS}.getBoundingClientRect(); return { x: b.left + ${fx} * b.width, y: b.top + ${fy} * b.height }; })()`);
const mouse = (type, p, buttons = 1) => cdp.send('Input.dispatchMouseEvent', { type, x: p.x, y: p.y, button: 'left', buttons, clickCount: 1 }, page.s);
async function tap(fx, fy) {
  const p = await at(fx, fy);
  await mouse('mousePressed', p);
  await sleep(80);
  await mouse('mouseReleased', p, 0);
}
async function swipe([x0, y0], [x1, y1], ms = 300) {
  const n = 10;
  await mouse('mousePressed', await at(x0, y0));
  for (let i = 1; i <= n; i++) {
    await sleep(ms / n);
    await mouse('mouseMoved', await at(x0 + (x1 - x0) * i / n, y0 + (y1 - y0) * i / n));
  }
  await mouse('mouseReleased', await at(x1, y1), 0);
}
const focus = async () => (await shell('dumpsys window | grep -m1 mCurrentFocus').catch((e) => `(${e.message})`)).trim();

async function step(name, act, opts) {
  const r = await timedAction(ev, C.SIG, act, opts);
  const s = { name, ...r };
  result.steps.push(s);
  log(`${name}: changed ${r.changedMs} ms${opts?.until ? `, done ${r.doneMs} ms` : ''}, settled ${r.settledMs} ms`);
  await shot(name.replace(/\W+/g, '-'));
  save();
  return s;
}

const waitFor = async (what, fn, limitMs, everyMs = 250) => {
  const until = Date.now() + limitMs;
  for (;;) {
    if (status.status?.startsWith('Failed')) throw new Error(`Connect: ${status.status}`);
    const v = await fn().catch(() => null);
    if (v) return v;
    if (Date.now() > until) throw new Error(`timed out waiting for ${what}`);
    await sleep(everyMs);
  }
};

let failed = false;
try {
  // 1. Connect's start to the home screen.
  if (page) {
  await waitFor('the display', () => ev(`(() => { const c = ${CANVAS}; return c && c.width > 1 ? [c.width, c.height] : null; })()`), BOOT_LIMIT_MS)
    .then((size) => milestone('display connected', { size }));
  await waitFor('a picture', () => ev(`(() => { const c = ${CANVAS}; const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
    for (let i = 0; i < d.length; i += 4 * 97) if (d[i] + d[i + 1] + d[i + 2] > 60) return true; return false; })()`), BOOT_LIMIT_MS, 500);
  milestone('first picture');
  }
  await waitFor('adb', async () => {
    const out = await shell('getprop sys.boot_completed', { waitMs: 2000 });
    milestone('adb answers');
    return out.trim() === '1';
  }, BOOT_LIMIT_MS, 3000);
  milestone('boot completed');
  await waitFor('the home screen', async () => (!page || (await ev(C.DARK))) && /launcher/i.test(await focus()), BOOT_LIMIT_MS, 1000);
  const uptime = Number((await shell('cat /proc/uptime')).split(' ')[0]);
  milestone('home screen', { guestUptimeS: uptime });
  result.backend = status.backend;
  result.connectVersion = status.version;
  result.guest = (await shell('getprop ro.build.fingerprint; nproc; grep MemTotal /proc/meminfo')).trim();
  await shot('home');
  if (HOME_ONLY) throw Object.assign(new Error('home only'), { done: true });
  // Let the phone settle as a user would see it, then the path.
  await sleep(5000);

  // 2. The app drawer and Settings (path-steps.mjs, the corrected end conditions).
  await step('open app drawer', () => swipe(DRAWER_SWIPE.from, DRAWER_SWIPE.to), { until: C.DRAWER_READY, limitMs: LONG });
  await ev('window.__vetroSplash = false');
  // The guest's clock before the press: Android's own figure below is read
  // only from lines logged after it (the boot logs FallbackHome, also an
  // activity of com.android.settings).
  const since = (await shell("date +'%m-%d %H:%M:%S.000'")).trim();
  const settings = await step('open Settings', () => tap(...SETTINGS_ICON), { minChange: 0.3, limitMs: 120_000, until: C.SETTINGS_SHOWN });
  settings.focus = await focus();
  // Android's own figure for the same opening (the activity's first frame).
  settings.displayed = displayedLine(await shell(`logcat -d -v raw -T '${since}' -s ActivityTaskManager:I`), 'com.android.settings', settings.focus);
  if (settings.doneMs === null) log('Settings: the splash screen was not seen; its window time is not measured (see `displayed`)');
  save();
  const home = () => ev("document.getElementById('nav-home').click()");
  await step('home (key)', home, { until: C.DARK, limitMs: LONG });

  // 3. A catalog app: uninstalled first (a later start keeps it), the page
  // opened again so its Apps panel reads the packages, Install, Open.
  // Through the page: Connect serves its catalog copy only to its own pages.
  const catalog = await ev("fetch('/machine/catalog/v1.json').then((r) => r.json())");
  const apps = [APP, ...(FLOWIT ? ['flowit'] : [])];
  for (const id of apps) {
    const pkg = catalog.apps.find((a) => a.id === id)?.package;
    if (!pkg) throw new Error(`no app ${id} in the catalog`);
    await shell(`pm uninstall ${pkg} >/dev/null 2>&1; true`);
  }
  await cdp.send('Target.closeTarget', { targetId });
  ({ page, targetId } = await openPage(cdp, PAGE));
  for (const id of apps) {
    const sel = JSON.stringify(`#catalog-list li[data-app=${id}] button`);
    await waitFor(`the ${id} card`, () => ev(`document.querySelector(${sel})?.textContent === 'Install'`), 120_000, 500);
    await waitFor('the display again', () => ev(`(() => { const c = ${CANVAS}; return c && c.width > 1; })()`), 60_000);
    const ti = Date.now();
    await ev(`document.querySelector(${sel}).click()`);
    const label = await waitFor(`${id} installed`, async () => {
      const t = await ev(`document.querySelector(${sel}).textContent`);
      return t === 'Open' || t === 'Retry' ? t : null;
    }, 15 * 60_000, 250);
    const installMs = Date.now() - ti;
    if (label !== 'Open') throw new Error(`${id}: install failed: ${await ev(`document.querySelector('#catalog-list li[data-app=${id}]').textContent`)}`);
    result.steps.push({ name: `install ${id}`, doneMs: installMs });
    log(`${id} installed in ${(installMs / 1000).toFixed(1)} s`);
    const open = await step(`open ${id}`, () => ev(`document.querySelector(${sel}).click()`), { minChange: 0.3, limitMs: LONG });
    open.focus = await focus();
    if (id === 'flowit') {
      // How the viewer shows the turned display: the guest's rotation, what
      // Connect reports (a Connect with the ADR 0081 amendment), the page's
      // layout, and a screenshot of the whole page (the canvas is the physical frame).
      await sleep(3000);
      result.flowit = {
        guest: (await shell("dumpsys window displays | grep -o 'mRotation=[0-3]' | head -n 1")).trim(),
        connect: status.rotation ?? null,
        page: await ev("({ screen: document.documentElement.dataset.screen, rotation: document.getElementById('local-display').dataset.rotation ?? null })"),
        focus: open.focus,
      };
      log(`Flowit: ${JSON.stringify(result.flowit)}`);
      const { data } = await cdp.send('Page.captureScreenshot', { format: 'png' }, page.s);
      writeFileSync(join(OUT, `${LABEL}-flowit-page.png`), Buffer.from(data, 'base64'));
    }
    await step(`home (key) after ${id}`, home, { until: C.DARK, limitMs: LONG });
  }
} catch (e) {
  if (!e.done) {
    failed = true;
    result.error = String(e.stack ?? e);
    log(`error: ${e.message ?? e}`);
    await shot('error');
  }
} finally {
  result.end = new Date().toISOString();
  save();
  table();
  polling = false;
  await pollStatus;
  if (cdp) await closeChrome(proc, cdp, profile).catch(() => {});
  if (connect && connect.exitCode === null) {
    // SIGTERM: Connect syncs the guest's disks and tells QEMU to quit (on
    // Windows the process ends at once, and its Job Object ends QEMU).
    connect.kill('SIGTERM');
    const exited = await Promise.race([new Promise((ok) => connect.once('exit', () => ok(true))), sleep(90_000).then(() => false)]);
    if (!exited) {
      log('Connect did not quit in 90 s: SIGKILL');
      connect.kill('SIGKILL');
    }
  }
  if (MACHINE_DIR) {
    try {
      // Blocks really used (the base disk and the writable one are sparse).
      const used = (f) => (existsSync(f) ? (statSync(f).blocks ?? 0) * 512 : 0);
      const d = resolve(MACHINE_DIR);
      result.diskMiB = Math.round((used(join(d, 'base/disk.img')) + used(join(d, 'userdata.qcow2'))) / 2 ** 20);
      save();
    } catch { /* not readable */ }
  }
  log(`measurements: ${join(OUT, `connect-path-${LABEL}.json`)}`);
  process.exit(failed ? 1 : 0);
}

/** The result table: one line per milestone and step. */
function table() {
  const rows = [];
  const fmt = (ms) => (ms === null || ms === undefined ? '-' : (ms / 1000).toFixed(1));
  for (const [name, m] of Object.entries(result.milestones)) rows.push([name, `${m.s.toFixed(1)} s after the start`, m.guestUptimeS ? `guest uptime ${m.guestUptimeS.toFixed(1)} s` : '']);
  for (const s of result.steps) {
    if (s.changedMs === undefined) rows.push([s.name, `${fmt(s.doneMs)} s`, '']);
    else rows.push([s.name, `${fmt(s.doneMs ?? s.settledMs)} s`, `changed ${fmt(s.changedMs)} s, settled ${fmt(s.settledMs)} s${s.displayed ? `; ${s.displayed}` : ''}`]);
  }
  const w = [0, 1].map((i) => Math.max(...rows.map((r) => r[i].length), 8));
  console.log(`\nVetro Connect timed run (${LABEL}; ${result.backend ?? '?'}; Connect ${result.connectVersion ?? '?'}${result.imageCached === false ? '; image downloaded in this run' : ''})`);
  for (const r of rows) console.log(`  ${r[0].padEnd(w[0])}  ${r[1].padEnd(w[1])}  ${r[2]}`);
  if (result.error) console.log(`  FAILED: ${result.error.split('\n')[0]}`);
}
