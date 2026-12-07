#!/usr/bin/env node
// Every ready-made phone of an image release works (ADR 0073): each one is
// restored by this checkout's app in headless Chrome with WebGL2, from the
// release's own files laid out like the bucket (fetch-image.mjs), with its
// profile and core count; then adb must answer, Settings must open and come
// to the front, the screen must draw frames with more than a few colours,
// and the graphics must report no GL error but the one known open item (one
// unnamed `INVALID_OPERATION` batch per session, ADR 0072, docs/progress/M10.md),
// which is recorded. On the demo phone both apps must be installed and running.
// A phone made with cores parked (ADR 0074: `parked` in phones.json) is
// checked four times: with 4, 2 and 1 cores asked for (`cpus=`), and as an
// embedded phone (`embed=1`, served without cross-origin isolation, as in a
// frame of an ordinary site): each time the page must bring exactly that
// many cores online (1 in the embed), with 4 configured.
// Every phone must also carry the guest tuning already applied (ADR 0070,
// 0075): right after the restore `debug.vetro.tuning` is the digest of this
// app's list, so no tuning command runs at a visitor's first start, and the
// WebView's background download services are disabled.
//
//   node tools/release/check-phones.mjs --assets DIR/assets --mirror MIRROR \
//        [--out results.json] [--only NAME,...] [--port N] [--minutes N] [--shots DIR] [--commit SHA]
//
//   --assets DIR   image-release.mjs's assets/ (phones.json and the info files)
//   --mirror DIR   fetch-image.mjs's --out: served at /mirror/, and the page
//                  opened with ?manifest=<that>/aosp/<version>/manifest.json
//   --manifest URL instead of --mirror: the image as published (the bucket;
//                  its CORS allows http://127.0.0.1:8080 only: --port 8080)
//   --commit SHA   the Vetro commit of the app being run (default: git HEAD)
//   --port N, --plain-port N  the two servers' ports (default: free ones; on
//                  the build VM's queue, ports of the job: tools/remote/README.md)
//   --note TEXT    recorded with the results and printed in the release notes
//                  (e.g. what the page's defaults were when the phones were checked)
//
// Needs the release wasm builds (vetro_wasm.wasm, and the threads build for
// more than one core: tools/wasm-threads.sh) and Chrome (VETRO_CHROME).
// Exits 1 if a phone fails; the results file has every phone either way.

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { appMounts, serve } from '../web-serve.mjs';
import { closeChrome, findChrome, launch, openPage } from '../../tests/web/chrome.mjs';
import { checkUrl } from './lib.mjs';
import { CATALOG_URL } from '../../web/node/catalog.mjs';
import { ANDROID_TUNING, setupMark, TUNING_PROP, WEBVIEW_BACKGROUND } from '../../web/node/android.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const args = process.argv.slice(2);
const opt = (n, d = null) => {
  const a = args.find((x) => x === `--${n}` || x.startsWith(`--${n}=`));
  if (!a) return d;
  return a.includes('=') ? a.slice(a.indexOf('=') + 1) : args[args.indexOf(a) + 1];
};
const assets = resolve(opt('assets') ?? '');
const index = JSON.parse(readFileSync(join(assets, 'phones.json'), 'utf8'));
const mirror = opt('mirror');
const manifestArg = opt('manifest');
if (!mirror === !manifestArg) throw new Error('--mirror DIR or --manifest URL');
const only = opt('only')?.split(',') ?? null;
const outFile = resolve(opt('out', 'check-phones.json'));
const shots = opt('shots');
const limitMs = Number(opt('minutes', 15)) * 60_000;
let commit = opt('commit');
if (!commit) {
  try {
    commit = execFileSync('git', ['-C', root, 'rev-parse', '--short', 'HEAD'], { encoding: 'utf8' }).trim();
  } catch {
    throw new Error('--commit SHA: no git here');
  }
}
if (shots) mkdirSync(shots, { recursive: true });

/**
 * GL error kinds known and tracked as an open item, with how many a session
 * may have: the one batch with INVALID_OPERATION that the probe cannot name
 * (ADR 0072, "what it hid"). Anything else, or more of it, fails the phone.
 */
const KNOWN_GL = new Map([['batch INVALID_OPERATION', 1]]);

const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));
const t00 = Date.now();
const log = (s) => console.log(`[${((Date.now() - t00) / 1000).toFixed(0)} s] ${s}`);

const mounts = appMounts();
if (mirror) mounts.unshift(['/mirror/', resolve(mirror)]);
// The app catalog, served here for the `embed=1&app=<id>` runs: the bucket's
// CORS answers only the live site and port 8080.
const catalogDir = mkdtempSync(join(tmpdir(), 'vetro-check-catalog-'));
writeFileSync(join(catalogDir, 'v1.json'), Buffer.from(await (await fetch(CATALOG_URL)).arrayBuffer()));
mounts.unshift(['/catalog/', catalogDir]);
const srv = await serve({ mounts, port: Number(opt('port', 0)) });
const manifest = manifestArg ?? `${srv.url}/mirror/aosp/${index.image.version}/manifest.json`;
// The embedded phone's server: no cross-origin isolation (a frame of an
// ordinary site never has it), so its manifest is its own (same origin).
const plain = await serve({ mounts, port: Number(opt('plain-port', 0)), isolation: false });
const plainManifest = manifestArg ?? `${plain.url}/mirror/aosp/${index.image.version}/manifest.json`;
for (const w of ['vetro_wasm.wasm', 'vetro_wasm_threads.wasm']) {
  if (!existsSync(join(root, 'target/wasm32-unknown-unknown/release', w))) throw new Error(`target/wasm32-unknown-unknown/release/${w} missing`);
}
const chrome = findChrome();
if (!chrome) throw new Error('Chrome not found (VETRO_CHROME)');

/** Distinct colours on a 16 x 16 grid of the screen canvas. */
const COLORS = `(() => {
  const c = document.getElementById('screen');
  const o = new OffscreenCanvas(c.width, c.height);
  const g = o.getContext('2d');
  g.drawImage(c, 0, 0);
  const d = g.getImageData(0, 0, c.width, c.height).data;
  const seen = new Set();
  for (let y = 0; y < 16; y++) for (let x = 0; x < 16; x++) {
    const i = (Math.floor((y + 0.5) * c.height / 16) * c.width + Math.floor((x + 0.5) * c.width / 16)) * 4;
    seen.add((d[i] << 16) | (d[i + 1] << 8) | d[i + 2]);
  }
  return seen.size;
})()`;

/** The guest's online list for `n` cores (`/sys/devices/system/cpu/online`). */
const onlineList = (n) => (n === 1 ? '0' : `0-${n - 1}`);

/**
 * `run`: null for a phone made with every core on; for a parked one (ADR
 * 0074), { cpus } or { embed: true }.
 */
async function checkPhone(phone, version, run = null) {
  const s = run?.embed ? plain : srv;
  const url = checkUrl(phone, run, { app: `${s.url}/app/`, manifest: run?.embed ? plainManifest : manifest, catalog: `${s.url}/catalog/v1.json` });
  const label = run ? (run.app ? `embed app=${run.app}` : run.embed ? 'embed' : `${run.cpus} online`) : null;
  const r = { name: phone.name, run: label, key: phone.key, sha256: phone.sha256, url: url.replace(s.url, ''), pass: false, why: null };
  const profileDir = mkdtempSync(join(tmpdir(), 'vetro-check-phone-'));
  const { proc, cdp } = await launch(chrome, profileDir, { webgl: true });
  version.chrome ??= (await cdp.send('Browser.getVersion')).product;
  const t0 = Date.now();
  try {
    const { page } = await openPage(cdp, url);
    const ev = (e) => page.eval(e);
    const sh = async (cmd) => (await ev(`window.vetroAndroid.shell(${JSON.stringify(cmd)})`)).stdout ?? '';
    const until = async (what, expr, every = 2000) => {
      for (;;) {
        const v = await ev(expr).catch(() => null);
        if (v) return v;
        const s = await ev("document.getElementById('progress-line')?.dataset.kind === 'error' ? (window.vetroState?.progress ?? 'error') : ''").catch(() => '');
        if (s) throw new Error(`the page stopped: ${s}`);
        if (Date.now() - t0 > limitMs) throw new Error(`gave up waiting for ${what}`);
        await sleep(every);
      }
    };
    const boot = await until('the restore', 'window.vetroState?.boot ?? null');
    r.restoreSecs = (Date.now() - t0) / 1000;
    const key = await ev('window.vetroState.snapshotKey?.key ?? null');
    if (boot.mode !== 'snapshot' || !boot.prebuilt) throw new Error(`not restored from the ready-made phone (boot ${boot.mode}, prebuilt ${boot.prebuilt})`);
    if (key !== phone.key) throw new Error(`the page's key is ${key}, the phone's ${phone.key}`);
    await until('adb', "window.vetroAndroid?.state().adb.state === 'ready'");
    r.readySecs = (Date.now() - t0) / 1000;
    // First, before the page's own tuning (which ends with setprop) could
    // have finished: the mark the phone was saved with.
    r.tuning = (await sh(`getprop ${TUNING_PROP}`)).trim();
    if (r.tuning !== setupMark(ANDROID_TUNING)) throw new Error(`${TUNING_PROP} is "${r.tuning}", this app's tuning is ${setupMark(ANDROID_TUNING)}: a visitor's first start would run it`);
    const pkg = await sh('dumpsys package com.android.webview');
    r.webviewDisabled = WEBVIEW_BACKGROUND.filter((c) => new RegExp(`disabledComponents:[\\s\\S]*${c.replaceAll('.', '\\.')}`).test(pkg));
    if (r.webviewDisabled.length !== WEBVIEW_BACKGROUND.length) throw new Error(`WebView services disabled: ${r.webviewDisabled.join(', ') || 'none'}`);
    // The JIT hint published next to the phone is fetched and seeded (ADR 0064,
    // 0074): with any number of cores online, embedded too.
    r.jitSeeded = await until('the stats', 'window.vetroState.stats?.jitHint ?? null').then((h) => h.seeded ?? 0);
    if (phone.assets.jit && !r.jitSeeded) throw new Error('the published JIT hint was not seeded');
    const focusNow = async () => (await sh('dumpsys window | grep mCurrentFocus')).trim();
    if (phone.variant === 'demo' && run?.embed && !run.app) {
      // As /live/ starts it: the launcher in front from the first frame (the
      // phone saved so: meta.front, no Home press needed), at adb, and 30 s on.
      r.front = await ev('window.vetroState.boot?.front ?? null');
      r.pressedHome = await ev('!!window.vetroState.homeAfterRestore');
      r.focusAtAdb = await focusNow();
      if (r.front !== 'launcher' || r.pressedHome) throw new Error(`the demo phone is not saved at the launcher (front ${r.front}, Home pressed ${r.pressedHome})`);
      if (!/launcher/i.test(r.focusAtAdb)) throw new Error(`not the launcher at adb: ${r.focusAtAdb}`);
      await sleep(30_000);
      r.focusLater = await focusNow();
      if (!/launcher/i.test(r.focusLater) || (await ev('!!window.vetroState.homeAgain'))) throw new Error(`not the launcher 30 s on: ${r.focusLater}`);
    }
    if (run?.app) {
      // The asked app comes forward (brought from Recents, not reinstalled).
      const info = JSON.parse(readFileSync(join(assets, phone.assets.info), 'utf8'));
      const pkgs = [...(info.measures?.app?.behind ?? []), info.measures?.app?.package].filter(Boolean);
      const pkg = pkgs[phone.apps.indexOf(run.app)];
      const t1 = Date.now();
      for (;;) {
        r.focusApp = await focusNow();
        if (pkg && r.focusApp.includes(pkg)) break;
        if (Date.now() - t1 > 120_000) throw new Error(`${run.app} (${pkg}) not in front after 2 min: ${r.focusApp}`);
        await sleep(3000);
      }
      r.appSecs = (Date.now() - t1) / 1000;
    }
    log(`${phone.name}: restored in ${r.restoreSecs.toFixed(0)} s, adb after ${r.readySecs.toFixed(0)} s`);
    const gpu = await ev('window.vetroState.gpu?.mode ?? null');
    if (gpu !== 'webgl') throw new Error(`graphics ${gpu}, not webgl`);
    const iso = await ev('globalThis.crossOriginIsolated === true');
    const online = run ? (run.embed ? (iso ? phone.cores : 1) : run.cpus) : phone.cores;
    if (run) {
      // ADR 0074: the page's own step after adb, then the guest's view.
      const step = await until('the cores set online', 'window.vetroState.stats?.coresOnline ?? null');
      r.coresOnline = step;
      if (step.online !== onlineList(online)) throw new Error(`the page left ${step.online} online, expected ${onlineList(online)}`);
      const conf = Number((await sh('getconf _NPROCESSORS_CONF')).trim());
      if (conf !== phone.cores) throw new Error(`${conf} cores configured, the phone has ${phone.cores}`);
    }
    r.cores = Number((await sh('nproc')).trim());
    if (r.cores !== online) throw new Error(`the guest has ${r.cores} cores online, expected ${online}`);
    r.parallel = await ev('window.vetroState.stats?.parallelCores ?? null');
    if (online > 1 && r.parallel !== phone.cores) throw new Error(`${r.parallel} cores in parallel, expected ${phone.cores}`);
    if (online === 1 && run && r.parallel !== 1) throw new Error(`${r.parallel} cores in parallel with one online`);
    const size = (await sh('wm size')).trim();
    if (!size.includes(`${phone.width}x${phone.height}`)) throw new Error(`screen ${size}, expected ${phone.width}x${phone.height}`);
    if (phone.variant === 'demo') {
      const info = JSON.parse(readFileSync(join(assets, phone.assets.info), 'utf8'));
      const pkgs = [...(info.measures?.app?.behind ?? []), info.measures?.app?.package].filter(Boolean);
      if (pkgs.length !== phone.apps.length) throw new Error(`the info file names ${pkgs.length} packages for ${phone.apps.length} apps`);
      r.apps = {};
      for (const p of pkgs) {
        const listed = (await sh(`pm list packages ${p}`)).split('\n').some((l) => l.trim() === `package:${p}`);
        const pid = (await sh(`pidof ${p}`)).trim();
        r.apps[p] = { installed: listed, pid: pid || null };
        if (!listed || !pid) throw new Error(`${p}: installed ${listed}, running ${pid || 'no'}`);
      }
      log(`${phone.name}: ${pkgs.join(', ')} installed and running`);
    }
    const f0 = await ev('window.vetroState.perf.frames');
    const ts = Date.now();
    const started = (await sh('am start -W -n com.android.settings/.Settings')).trim();
    r.settingsSecs = (Date.now() - ts) / 1000;
    if (!/Status: ok/.test(started)) throw new Error(`Settings: ${started.split('\n').join(' | ')}`);
    await sleep(15_000);
    const focus = (await sh('dumpsys window | grep mCurrentFocus')).trim();
    if (!focus.includes('com.android.settings')) throw new Error(`Settings not in front: ${focus}`);
    r.frames = (await ev('window.vetroState.perf.frames')) - f0;
    r.colors = await ev(COLORS);
    const e = await ev('window.vetroState.gpu?.errors ?? null');
    const kinds = e?.kinds ?? [];
    const unknown = kinds.filter((k) => !(KNOWN_GL.has(k.key) && k.count <= KNOWN_GL.get(k.key)));
    r.glErrors = unknown.reduce((n, k) => n + k.count, 0);
    r.glKinds = unknown.map((k) => `${k.key} x${k.count}`);
    r.glKnown = kinds.filter((k) => !unknown.includes(k)).map((k) => `${k.key} x${k.count}`);
    if (shots) {
      const png = await ev("document.getElementById('screen').toDataURL('image/png')");
      writeFileSync(join(shots, `${phone.name}${label ? `-${label.replace(/\W+/g, '-')}` : ''}-settings.png`), Buffer.from(png.split(',')[1], 'base64'));
    }
    await sh('input keyevent KEYCODE_HOME');
    if (r.frames < 1) throw new Error('no frame drawn after Settings was opened');
    if (r.colors < 4) throw new Error(`the screen has ${r.colors} colours`);
    if (r.glErrors) throw new Error(`GL errors: ${r.glKinds.join('; ')}`);
    r.pass = true;
    log(`${phone.name}${label ? ` (${label})` : ''}: PASS (Settings in ${r.settingsSecs.toFixed(1)} s, ${r.frames} frames, ${r.colors} colours, no GL error${r.glKnown.length ? `; known: ${r.glKnown.join(', ')}` : ''})`);
  } catch (err) {
    r.why = err.message;
    log(`${phone.name}${label ? ` (${label})` : ''}: FAIL: ${err.message}`);
  } finally {
    r.wallSecs = (Date.now() - t0) / 1000;
    await closeChrome(proc, cdp, profileDir);
  }
  return r;
}

const result = { date: new Date().toISOString(), vetroCommit: commit, ...(opt('note') ? { note: opt('note') } : {}), chrome: null, host: hostname(), source: mirror ? 'the release files, laid out by fetch-image.mjs' : manifest, phones: [] };
const version = {};
try {
  for (const phone of index.phones) {
    if (only && !only.includes(phone.name) && !only.includes(phone.id)) continue;
    const runs = phone.parked ? [{ cpus: 4 }, { cpus: 2 }, { cpus: 1 }, { embed: true }] : [null];
    // The demo phone also as a site embeds one of its apps (`embed=1&app=<id>`).
    if (phone.variant === 'demo') runs.push(...phone.apps.map((app) => ({ embed: true, app })));
    for (const run of runs) result.phones.push(await checkPhone(phone, version, run));
    result.chrome = version.chrome?.replace(/^HeadlessChrome\//, '') ?? null;
    writeFileSync(outFile, `${JSON.stringify(result, null, 1)}\n`);
  }
} finally {
  await srv.close();
  await plain.close();
}
const failed = result.phones.filter((r) => !r.pass);
log(`${result.phones.length - failed.length}/${result.phones.length} phones pass; ${outFile}`);
process.exit(failed.length ? 1 : 0);
