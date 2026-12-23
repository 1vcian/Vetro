#!/usr/bin/env node
// The prebuilt Android snapshot (ADR 0031) made by the app itself in headless
// Chrome: for the accelerated graphics path (ADR 0037, `gpu=webgl`), whose
// snapshot holds GPU contents only a WebGL2 context can read back, so the
// Node tool (prebuilt-snapshot.mjs, no WebGL) cannot make it. Works for the
// SwiftShader path too (`--gpu=swiftshader`).
//
//   node tools/aosp/prebuilt-chrome.mjs [options]
//
// The page is the app with a cold boot (`cold=1&cpus=1`), the device profile
// and the image's manifest; it boots, finds the home screen and saves its
// snapshot in OPFS like for any visitor. Then, with the page's adb: settle
// (`--settle=S`: the guest's 1-minute load below `--settle-load`, default 3,
// polled every 30 s of wall time, at most S seconds of wall time), the warm-up
// (`--warm`: ANDROID_WARMUP, as prebuilt-snapshot.mjs), the in-guest
// compaction (ANDROID_COMPACT, unless `--no-compact`), and a snapshot saved
// on request (the page's Save button). That snapshot is read out of OPFS and
// written as <out>/<key>.snap + <out>/<key>.json, the same files as
// prebuilt-snapshot.mjs (key, parts, size, sha256, chunk hashes, the app's
// metadata, measurements), with <out>/<key>.jit: the JIT's hot region starts
// the page saved next to it (ADR 0063, 0064; seeded by first visits with
// `?jithint=1`);
// tools/aosp/upload-snapshot.sh publishes them.
//
// Options:
//   --manifest=URL  the image's manifest.json (default: the app's DEFAULT_MANIFEST
//                   on R2; R2's CORS needs --port=8080)
//   --profile=P     starter profile id (default light)
//   --gpu=G         webgl (default) or swiftshader
//   --port=N        port of the local app server (default 8080)
//   --out=DIR       output directory (default target/aosp/prebuilt-chrome)
//   --minutes=N     gives up after N minutes (default 300)
//   --settle=S, --settle-load=L, --warm, --no-compact: see above
//   --catalog=URL   the app catalog (default the page's, on R2: its CORS
//                   needs --port=8080); e.g. the build VM's mirror's
//   --verify-apps   with --app: each catalog app verify-compiled (`cmd
//                   package compile -m verify -f`, a vdex) after the installs
//                   and before the compaction and save (ADR 0083); the run
//                   fails if an app's dexopt status is not `verify`
//   --app=ID        a catalog app's own snapshot (ADR 0052): the app is
//                   installed from the catalog before the compaction, opened
//                   after it, given --app-settle=S seconds (default 60) and
//                   checked in the foreground; the files are published under
//                   apps/<ID>/ (VETRO_SNAPSHOT_APP=ID upload-snapshot.sh)
//   --app=A,B,...   a shared snapshot of several catalog apps (ADR 0052,
//                   amendment of 2026-12-03): all installed, then opened in
//                   that order, each given --app-settle; the last one stays in
//                   front, the others are checked running in Recents; then
//                   Home, and the snapshot is saved with the launcher in front
//                   and every app running behind it (meta.front 'launcher',
//                   meta.apps all of them, no meta.app). It is
//                   published once under apps/<folder>/ and found from each
//                   app's folder (VETRO_SNAPSHOT_APP=<folder> upload-snapshot.sh)
//   --apk=FILE|URL  the same with any APK (a file, or an https URL), for a
//                   snapshot hosted by its author (prebuilt=, ADR 0052)
//   --app-only      with --app or --apk: only that app. The other launcher
//                   apps are disabled (pm disable-user; Settings, Files and
//                   microG stay), background processes are stopped before the
//                   compaction, and the app is pinned (lock task mode: Home
//                   and Back stay in it)
//   --site=URL      run against a published Vetro (https://1vcian.me/Vetro/)
//                   instead of this checkout: the snapshot then fits the
//                   engine visitors get, with no Rust build
//   --cpus=N        guest cores online in the page (ADR 0042; default 4), in
//                   parallel (`cpus=N`: cross-origin isolation through the
//                   app's service worker); the machine always has 4 (ADR 0074)
//   --park          with --cpus=4: one ready-made phone for every core count
//                   (ADR 0074): everything as above with the 4 cores
//                   online, then, right before the save, cores 1-3 parked with
//                   Linux CPU hotplug (`su 0`, sysfs) and --park-settle=S
//                   seconds (default 60) on one core; the page brings cores
//                   online again at run time (`?hotplug=1`)
//   --hint-only     the JIT hint of the snapshot already published for this
//                   vetro-wasm and profile (ADR 0064), not a new snapshot: the
//                   page restores the prebuilt snapshot instead of a cold
//                   boot, then settle and the warm-up as above (no compaction),
//                   and a save; writes <out>/<key>.jit and the published
//                   <key>.json as it is on R2 (VETRO_HINT_ONLY=1
//                   upload-snapshot.sh publishes the hint next to it).
//                   Not with --app/--apk
//   --probe         after adb: Settings opened (`am start -W`), then the frames
//                   presented and the screen's colors over 20 s, and Home
//                   (the accelerated graphics still drawing, e.g. with the
//                   cores in parallel, ADR 0069)
//   --chrome-profile=DIR  Chrome's profile in DIR, kept afterwards (default: a
//                   temporary one, deleted): the page's own saved snapshot
//                   stays in its OPFS, so tools/aosp/live-path.mjs
//                   --visit second --profile DIR measures from it
//
// Chrome runs with WebGL2 on its own SwiftShader (no GPU on the build VM):
// the guest only ever sees the decoder's fixed answers (ADR 0037), so the
// snapshot restores on any WebGL2 that meets the profile's limits.

import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { appMounts, serve } from '../web-serve.mjs';
import { closeChrome, findChrome, launch, openPage } from '../../tests/web/chrome.mjs';
import { verifyAppCommand } from './prebuilt-steps.mjs';
import { ANDROID_COMPACT, ANDROID_CORES, ANDROID_TUNING, ANDROID_WARMUP, coresOnlineCommand, DEFAULT_MANIFEST, openAppCommand, setupMark, TUNING_PROP } from '../../web/node/android.mjs';
import { JIT_HINT_ENTRY, PREBUILT_CHUNK, PREBUILT_FORMAT, prebuiltInfoUrl, snapshotApps } from '../../web/node/prebuilt.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '../..');
const arg = (name, def) => {
  const a = process.argv.find((s) => s.startsWith(`--${name}=`));
  return a ? a.slice(name.length + 3) : def;
};
const flag = (name) => process.argv.includes(`--${name}`);
const manifest = arg('manifest', DEFAULT_MANIFEST);
const profileId = arg('profile', 'light');
const gpu = arg('gpu', 'webgl');
const port = Number(arg('port', 8080));
const outDir = arg('out', join(root, 'target/aosp/prebuilt-chrome'));
const limitMs = Number(arg('minutes', 300)) * 60_000;
const settleMs = Number(arg('settle', 0)) * 1000;
const settleLoad = Number(arg('settle-load', 3));
const warm = flag('warm');
const compact = !flag('no-compact');
const cpus = String(Number(arg('cpus', ANDROID_CORES)));
const keepProfile = arg('chrome-profile', null);
const probe = flag('probe');
const appArg = arg('app', null);
const appSettleMs = Number(arg('app-settle', 60)) * 1000;
/** The catalog apps in the order they are opened (the last one in front). */
const appIds = appArg === null ? [] : (() => {
  try {
    return snapshotApps(appArg).apps;
  } catch (e) {
    throw new Error(`--app: ${e.message}`);
  }
})();
const appId = appIds.at(-1) ?? null;
const apkArg = arg('apk', null);
if (appId && apkArg) throw new Error('--app and --apk: one or the other');
const appOnly = flag('app-only');
/** ADR 0083: the catalog apps verify-compiled (a vdex) before the save. */
const verifyApps = flag('verify-apps');
if (verifyApps && !appId) throw new Error('--verify-apps needs --app');
if (appOnly && !appId && !apkArg) throw new Error('--app-only needs --app or --apk');
if (appOnly && appIds.length > 1) throw new Error('--app-only pins one app: give one --app');
const site = arg('site', null);
const hintOnly = flag('hint-only');
const park = flag('park');
const parkSettleMs = Number(arg('park-settle', 60)) * 1000;
const audio = flag('audio');
if (park && cpus !== String(ANDROID_CORES)) throw new Error(`--park needs --cpus=${ANDROID_CORES}`);
if (hintOnly && (appId || apkArg)) throw new Error('--hint-only: not with --app or --apk');
/** Launcher apps that stay with --app-only: settings, the file picker, microG (apps may need them). */
const APP_ONLY_KEEP = ['com.android.settings', 'com.android.documentsui', 'com.google.android.gms'];

const t0 = Date.now();
const log = (s) => console.log(`[${((Date.now() - t0) / 1000).toFixed(0)} s] ${s}`);
const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));

const srv = site ? null : await serve({ mounts: appMounts(), port });
const query = new URLSearchParams({ os: 'android', ...(hintOnly ? {} : { cold: '1' }), cpus, profile: profileId, manifest });
// Always explicit: the app's default is webgl since ADR 0047, so leaving the
// parameter out for swiftshader made a webgl snapshot.
query.set('gpu', gpu);
if (audio) query.set('audio', '1');
// --catalog=URL: another app catalog (the build VM's mirror of the bucket, any port).
if (arg('catalog', null)) query.set('catalog', arg('catalog', null));
const url = site ? new URL(`app/?${query}`, site).href : `${srv.url}/app/?${query}`;
log(`page ${url}`);
const chrome = findChrome();
if (!chrome) throw new Error('Chrome not found (VETRO_CHROME)');
const profileDir = keepProfile ?? mkdtempSync(join(tmpdir(), 'vetro-prebuilt-chrome-'));
if (keepProfile) mkdirSync(keepProfile, { recursive: true });
const { proc, cdp } = await launch(chrome, profileDir, { webgl: true });
const { page } = await openPage(cdp, url);
const ev = (e) => page.eval(e);
const measures = { url, gpu, profile: profileId, cpus: Number(cpus), audio, warm, compact: compact && !hintOnly, hintOnly };

/** Waits until `expr` is truthy (polled every `every` ms), with the overall limit. */
async function until(what, expr, every = 5000) {
  let lastStatus = '';
  for (;;) {
    const v = await ev(expr).catch(() => null);
    if (v) return v;
    if (Date.now() - t0 > limitMs) throw new Error(`gave up waiting for ${what}`);
    const s = await ev("document.getElementById('status')?.textContent ?? ''").catch(() => '');
    if (s && s !== lastStatus) {
      lastStatus = s;
      log(`status: ${s}`);
    }
    if (s.startsWith('error:')) throw new Error(`the page stopped: ${s}`);
    await sleep(every);
  }
}

const sh = async (cmd) => (await ev(`window.vetroAndroid.shell(${JSON.stringify(cmd)})`)).stdout ?? '';

try {
  const mode = await until('the graphics mode', 'window.vetroState?.gpu?.mode ?? (window.vetroState?.boot ? "swiftshader" : null)');
  log(`graphics: ${mode}${(await ev('window.vetroState.gpu?.why ?? ""')) ? ` (${await ev('window.vetroState.gpu.why')})` : ''}`);
  if (gpu === 'webgl' && mode !== 'webgl') throw new Error('the page fell back to SwiftShader');
  if (hintOnly) {
    const boot = await until('the restore', 'window.vetroState?.boot ?? null', 5000);
    if (boot.mode !== 'snapshot' || !boot.prebuilt) throw new Error(`--hint-only: the page did not restore a published prebuilt snapshot (${boot.mode})`);
    log(`prebuilt snapshot restored after ${((Date.now() - t0) / 1000).toFixed(0)} s`);
  } else {
    await until('the home screen snapshot', '(window.vetroState?.snapshots ?? []).length > 0', 10_000);
    const first = await ev('window.vetroState.snapshots[0]');
    measures.home = { wallSecs: (Date.now() - t0) / 1000, snapshot: first };
    log(`home screen snapshot (${first.why}, ${(first.size / 2 ** 20).toFixed(0)} MiB) after ${measures.home.wallSecs.toFixed(0)} s`);
    // The cores in parallel and the frames drawn (ADR 0069: with gpu=webgl too).
    const run = await ev('({ parallel: window.vetroState.stats?.parallelCores ?? null, steps: window.vetroState.stats?.steps ?? null, home: window.vetroAndroid?.state().home ?? null, gl: window.vetroState.gpu?.stats ?? null })');
    measures.home.run = run;
    log(`cores in parallel: ${run.parallel}, steps ${run.steps}, home ${JSON.stringify(run.home)}, gl ${JSON.stringify(run.gl)}`);
  }
  await until('adb', "window.vetroAndroid.state().adb.state === 'ready'", 2000);
  if (probe) {
    // Distinct colors on a 16x16 grid of the page's screen canvas.
    const colors = () => ev(`(() => {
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
    })()`);
    const gl = () => ev('window.vetroState.gpu?.stats ?? null');
    const g0 = await gl();
    const c0 = await colors();
    const t = Date.now();
    const out = (await sh('am start -W -a android.settings.SETTINGS | tail -n 3')).trim().split('\n').join(' | ');
    const ms = Date.now() - t;
    await sleep(20_000);
    const g1 = await gl();
    const c1 = await colors();
    measures.probe = { before: { colors: c0, gl: g0 }, settings: { ms, out }, after: { colors: c1, gl: g1 }, parallel: await ev('window.vetroState.stats?.parallelCores ?? null') };
    log(`probe: home ${c0} colors; Settings in ${ms} ms (${out}); 20 s later ${c1} colors, presents +${(g1?.presents ?? 0) - (g0?.presents ?? 0)}, gl ${JSON.stringify(g1)}, cores in parallel ${measures.probe.parallel}`);
    // Graphics diagnostics (ADR 0071): the GL error checks, their cost, the kinds found.
    const e = await ev('window.vetroState.gpu?.errors ?? null');
    measures.probe.glErrors = e;
    if (e) {
      log(`probe: GL errors: ${e.kinds.length} kind(s)${e.kinds.length ? ` (${e.kinds.map((k) => `${k.key} ${k.args.join(' ')} x${k.count}`).join('; ')})` : ''}, ` +
        `${e.checks} checks in ${e.checkMs.toFixed(0)} ms (${(e.checkMs / Math.max(1, e.checks) * 1000).toFixed(0)} us each), ring ${e.ringMs.toFixed(0)} ms`);
    }
    await sh('input keyevent KEYCODE_HOME');
  }
  if (settleMs) {
    const ts = Date.now();
    for (;;) {
      const out = await sh('cat /proc/loadavg; top -b -n 1 -m 6 | tail -n 6');
      const load = Number(out.split(' ')[0]);
      (measures.settle ??= []).push({ wallSecs: (Date.now() - t0) / 1000, load });
      log(`settling: load ${load}: ${out.split('\n').slice(1).map((l) => l.trim().split(/\s+/).slice(-1)[0]).filter(Boolean).join(' ')}`);
      if (load < settleLoad || Date.now() - ts > settleMs) break;
      await sleep(30_000);
    }
  }
  if (warm) {
    const tw = Date.now();
    const { width, height } = await ev('({ width: document.getElementById("screen").width, height: document.getElementById("screen").height })');
    for (const c of ANDROID_WARMUP(width, height)) log(`warm-up: ${c}: ${(await sh(c)).trim().split('\n').slice(-1)[0] ?? ''}`);
    measures.warmup = { ms: Date.now() - tw };
  }
  let target = null;
  /** The packages of the apps opened before the front one (a shared snapshot). */
  const behind = [];
  if (appId || apkArg) {
    const ta = Date.now();
    if (appId) {
      const cat = await until('the app catalog', '(() => { const c = window.vetroCatalog?.state(); return c && (c.loaded || c.error) ? c : null; })()', 2000);
      if (!cat.loaded) throw new Error(`the app catalog did not load: ${cat.error}`);
      for (const one of appIds) {
        const entry = cat.apps.find((a) => a.id === one);
        if (!entry) throw new Error(`no app ${one} in the catalog for this image`);
        const state = await ev(`window.vetroCatalog.install(${JSON.stringify(one)})`);
        if (state.phase !== 'installed') throw new Error(`${one} not installed: ${state.error}`);
        if (one === appId) target = { package: entry.package };
        else behind.push(entry.package);
      }
    } else {
      const bytes = /^https:\/\//.test(apkArg) ? Buffer.from(await (await fetch(apkArg)).arrayBuffer()) : readFileSync(apkArg);
      // Into the page in pieces (the protocol's messages stay small).
      await ev('window.__apk = []');
      for (let at = 0; at < bytes.length; at += 4 << 20) {
        await ev(`window.__apk.push(Uint8Array.from(atob(${JSON.stringify(bytes.subarray(at, at + (4 << 20)).toString('base64'))}), (c) => c.charCodeAt(0)))`);
      }
      const r = await ev(`(async () => {
        const parts = window.__apk; delete window.__apk;
        const b = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
        let o = 0; for (const p of parts) { b.set(p, o); o += p.length; }
        await window.vetroAndroid.install(b, 'app.apk');
        const e = window.vetroAndroid.state().installs.at(-1);
        return { package: e?.info?.package ?? null, error: e?.error ?? null };
      })()`);
      if (!r.package) throw new Error(`the APK was not installed: ${r.error}`);
      target = { package: r.package };
    }
    if (verifyApps) {
      // ADR 0083: a vdex for each catalog app, so a visitor's cold start does
      // not verify its classes again (Minesweeper 5.0 -> 1.6 s of app CPU).
      const tv = Date.now();
      for (const pkg of [...behind, target.package]) {
        const c = verifyAppCommand(pkg);
        const out = (await sh(c)).trim();
        if (!/^Success/m.test(out)) throw new Error(`${c}: ${out}`);
        const st = (await sh(`pm art dump ${pkg} | grep -m1 -o 'status=[a-z-]*'`)).trim();
        log(`verified ${pkg}: ${st}`);
        if (st !== 'status=verify') throw new Error(`${pkg} not verified: ${st || 'no status'}`);
      }
      measures.verifyApps = { ms: Date.now() - tv };
    }
    measures.app = { id: appId, apk: apkArg ? basename(apkArg) : null, package: target.package, installMs: Date.now() - ta, appOnly, ...(behind.length ? { ids: appIds, behind } : {}) };
    log(`app${behind.length ? 's' : ''} ${[...behind, target.package].join(', ')} installed in ${((Date.now() - ta) / 1000).toFixed(0)} s`);
    await sh('input keyevent KEYCODE_HOME');
  }
  if (appOnly) {
    const listed = await sh('cmd package query-activities --brief -a android.intent.action.MAIN -c android.intent.category.LAUNCHER');
    const others = [...new Set([...listed.matchAll(/^\s+([\w.]+)\//gm)].map((m) => m[1]))].filter((p) => p !== target.package && !APP_ONLY_KEEP.includes(p));
    for (const p of others) log(`disabled ${p}: ${(await sh(`pm disable-user --user 0 ${p}`)).trim()}`);
    await sh('am force-stop com.android.settings; am kill-all');
    measures.app.disabled = others;
  }
  if (compact && !hintOnly) {
    const tc = Date.now();
    const out = (await sh(ANDROID_COMPACT)).trim();
    measures.compaction = { ms: Date.now() - tc, output: out };
    log(`compaction in ${((Date.now() - tc) / 1000).toFixed(0)} s: ${out.split('\n').join(' | ')}`);
  }
  if (target) {
    // After the compaction: filling the free memory could stop the app.
    const ta = Date.now();
    // A shared snapshot opens the others first: they stay in Recents, the
    // last one opened in front.
    for (const pkg of [...behind, target.package]) {
      const component = (await sh(`cmd package resolve-activity --brief -a android.intent.action.MAIN -c android.intent.category.LAUNCHER ${pkg}`)).trim().split('\n').pop();
      if (!/^[\w.]+\/[\w.$]+$/.test(component)) throw new Error(`no launcher activity for ${pkg}: ${component}`);
      log(`opening ${component}: ${(await sh(`${openAppCommand(component)} | tail -n 2`)).trim().split('\n').join(' | ')}`);
      await sleep(appSettleMs);
    }
    if (appOnly) {
      const task = /Task\{\w+ #(\d+) type=standard A=\d+:([\w.]+)/.exec(await sh(`dumpsys activity activities | grep -m1 'type=standard A=.*:${target.package}'`));
      if (!task) throw new Error(`no task for ${target.package}`);
      await sh(`am task lock ${task[1]}`);
      await sleep(5000);
      const mode = (await sh('dumpsys activity activities | grep mLockTaskModeState')).trim();
      if (!mode.includes('PINNED')) throw new Error(`${target.package} not pinned: ${mode}`);
      log(`pinned task ${task[1]}: ${mode}`);
      // The pinning toast goes away before the snapshot.
      await sleep(10_000);
    }
    const focus = (await sh('dumpsys window | grep mCurrentFocus')).trim();
    if (!focus.includes(target.package)) throw new Error(`${target.package} is not in the foreground: ${focus}`);
    // The ones behind must still run (in Recents, a process alive): brought
    // to the front on the page, not started again.
    for (const pkg of behind) {
      const task = (await sh(`dumpsys activity activities | grep -m1 'type=standard A=.*:${pkg}'`)).trim();
      const pid = (await sh(`pidof ${pkg}`)).trim();
      if (!task || !pid) throw new Error(`${pkg} is not running behind ${target.package} (task: ${task || 'none'}, pid: ${pid || 'none'})`);
      log(`behind: ${pkg} (pid ${pid})`);
    }
    Object.assign(measures.app, { openMs: Date.now() - ta, focus });
    log(`app open: ${focus}`);
    if (behind.length) {
      // A shared snapshot (the demo phone) is saved with the launcher in
      // front and every app running behind it (meta.front 'launcher'): a
      // restore shows the home screen at once, nothing changes on screen
      // (the live demo showed Flowit for seconds before the page's Home).
      await sh('input keyevent KEYCODE_HOME');
      await sleep(20_000);
      const home = (await sh('dumpsys window | grep mCurrentFocus')).trim();
      const resumed = (await sh("dumpsys activity activities | grep -m1 -E 'topResumedActivity|mResumedActivity'")).trim();
      if (!/launcher/i.test(home) || !/launcher/i.test(resumed)) throw new Error(`the launcher is not in front: ${home} | ${resumed}`);
      for (const pkg of [...behind, target.package]) {
        const pid = (await sh(`pidof ${pkg}`)).trim();
        if (!pid) throw new Error(`${pkg} is not running behind the launcher`);
      }
      Object.assign(measures.app, { front: 'launcher', home, resumed });
      log(`launcher in front, ${[...behind, target.package].join(', ')} running: ${resumed}`);
    }
  }
  if (park) {
    // ADR 0074: the snapshot with one core online; apps, pools and caches
    // were made with four (parking from the boot would size them for one).
    const tp = Date.now();
    const online = /online=(\S*)/.exec(await sh(coresOnlineCommand(1)))?.[1];
    if (online !== '0') throw new Error(`cores 1-3 not parked: online ${online}`);
    await sleep(parkSettleMs);
    const after = (await sh('cat /sys/devices/system/cpu/online; cat /dev/cpuset/top-app/effective_cpus')).trim().split('\n');
    if (after[0] !== '0') throw new Error(`a parked core came back: online ${after[0]}`);
    measures.park = { ms: Date.now() - tp, online: after[0], topApp: after[1] };
    log(`cores 1-3 parked (online ${after[0]}, top-app ${after[1]}), ${((Date.now() - tp) / 1000).toFixed(0)} s`);
  }
  // The guest tuning (ADR 0070, 0075) applied by the page after adb: saved
  // with its mark, a visitor's first start runs none of it.
  const tuning = (await sh(`getprop ${TUNING_PROP}`)).trim();
  if (tuning !== setupMark(ANDROID_TUNING)) throw new Error(`${TUNING_PROP} is "${tuning}", not ${setupMark(ANDROID_TUNING)}: the tuning did not finish`);
  measures.tuning = tuning;
  const n = await ev('(window.vetroState.snapshots ?? []).length');
  await ev("document.getElementById('save').click()");
  await until('the requested snapshot', `window.vetroState.snapshots.length > ${n}`, 2000);
  const saved = await ev(`window.vetroState.snapshots[${n}]`);
  measures.saveMs = saved.saveMs;
  log(`snapshot saved (${(saved.size / 2 ** 20).toFixed(0)} MiB, ${(saved.saveMs / 1000).toFixed(1)} s)`);
  await sleep(2000);

  // The snapshot out of OPFS: <key>.json (the app's metadata) and <key>.snap.
  const files = await ev(`(async () => {
    const d = await (await navigator.storage.getDirectory()).getDirectoryHandle('vetro-snapshots');
    const out = [];
    for await (const [name, h] of d.entries()) if (name.endsWith('.json')) out.push({ name, text: await (await h.getFile()).text() });
    return out;
  })()`);
  if (files.length !== 1) throw new Error(`OPFS has ${files.length} snapshots, expected 1: ${files.map((f) => f.name).join(', ')}`);
  // Kept under the page's storage key (the machine key, plus a source for a
  // phone started from an app's prebuilt snapshot: ADR 0052, amendment of
  // 2026-12-03); published under the machine key, the one the page looks up.
  const stored = files[0].name.replace(/\.json$/, '');
  const key = await ev('window.vetroState.snapshotKey?.key ?? null');
  const storedKey = stored.replace(/^w64\./, ''); // web/node/phonestore.mjs, ADR 0113
  if (!key || (storedKey !== key && !storedKey.startsWith(`${key}-`))) throw new Error(`OPFS snapshot ${stored} is not the page's machine key ${key}`);
  const appMeta = JSON.parse(files[0].text);
  const size = appMeta.size;
  log(`key ${key}, ${size} bytes`);
  mkdirSync(outDir, { recursive: true });
  // The JIT hint the page saved with the snapshot (ADR 0063, 0064).
  const hint = Buffer.from(await ev(`(async () => {
    const d = await (await navigator.storage.getDirectory()).getDirectoryHandle('vetro-snapshots');
    const h = await d.getFileHandle('${stored}.jit').catch(() => null);
    if (!h) return '';
    const b = new Uint8Array(await (await h.getFile()).arrayBuffer());
    let s = '';
    for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode.apply(null, b.subarray(i, i + 0x8000));
    return btoa(s);
  })()`), 'base64');
  if (hint.length % JIT_HINT_ENTRY) throw new Error(`the page saved a damaged JIT hint (${hint.length} bytes)`);
  if (hint.length) {
    writeFileSync(join(outDir, `${key}.jit`), hint);
    measures.jitHint = { starts: hint.length / JIT_HINT_ENTRY, bytes: hint.length };
  } else if (Number(cpus) > 1) {
    // With the cores in parallel each core's JIT lives in its own Worker and
    // the page saves no hint (ADR 0064): the snapshot is published without.
    log('no JIT hint with the cores in parallel: the snapshot is published without one');
  } else {
    throw new Error('the page saved no JIT hint');
  }
  log(`JIT hint: ${hint.length / JIT_HINT_ENTRY} region starts (${hint.length} bytes)`);
  if (hintOnly) {
    // The published info file as it is (upload-snapshot.sh checks its sha256 against R2's).
    const res = await fetch(prebuiltInfoUrl(manifest, key), { cache: 'no-store' });
    if (!res.ok) throw new Error(`${prebuiltInfoUrl(manifest, key)}: status ${res.status}`);
    writeFileSync(join(outDir, `${key}.json`), Buffer.from(await res.arrayBuffer()));
    log(`written ${join(outDir, `${key}.jit`)} and the published ${key}.json`);
    throw Object.assign(new Error('hint only'), { done: true });
  }
  const parts = [];
  const STEP = 8 << 20;
  for (let at = 0; at < size; at += STEP) {
    const b64 = await ev(`(async () => {
      const d = await (await navigator.storage.getDirectory()).getDirectoryHandle('vetro-snapshots');
      const f = await (await d.getFileHandle('${stored}.snap')).getFile();
      const b = new Uint8Array(await f.slice(${at}, ${Math.min(size, at + STEP)}).arrayBuffer());
      let s = '';
      for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode.apply(null, b.subarray(i, i + 0x8000));
      return btoa(s);
    })()`);
    parts.push(Buffer.from(b64, 'base64'));
  }
  const bytes = Buffer.concat(parts);
  if (bytes.length !== size) throw new Error(`read ${bytes.length} bytes of ${size}`);
  writeFileSync(join(outDir, `${key}.snap`), bytes);
  const chunks = [];
  for (let at = 0; at < size; at += PREBUILT_CHUNK) chunks.push(createHash('sha256').update(bytes.subarray(at, Math.min(size, at + PREBUILT_CHUNK))).digest('hex'));
  const { size: _s, ...rest } = appMeta;
  const meta = { ...rest, why: target ? `prebuilt (${behind.length ? appIds.join(', ') : appId ?? target.package} open${appOnly ? ', only app' : ''})` : 'prebuilt (home screen)', prebuilt: true,
    ...(behind.length ? { apps: appIds, front: 'launcher' } : appId ? { app: appId } : {}), ...(target ? { package: target.package, appOnly } : {}) };
  // The key's parts as the page computed them (androidKeyParts, in the Worker).
  const keyParts = await ev('window.vetroState.snapshotKey ?? null');
  const info = { format: PREBUILT_FORMAT, version: 1, key, parts: keyParts?.key === key ? keyParts.parts : null, size, sha256: createHash('sha256').update(bytes).digest('hex'), chunk: PREBUILT_CHUNK, chunks, meta, measures,
    // No prefetch list is published with a new phone (ADR 0044): the page does not ask for one.
    prefetch: false };
  writeFileSync(join(outDir, `${key}.json`), `${JSON.stringify(info, null, 1)}\n`);
  const shot = await ev("document.getElementById('screen').toDataURL('image/png')");
  writeFileSync(join(outDir, `${key}.png`), Buffer.from(shot.split(',')[1], 'base64'));
  log(`written ${join(outDir, `${key}.snap`)} and .json (sha256 ${info.sha256.slice(0, 12)}…)`);
} catch (e) {
  if (!e.done) throw e;
} finally {
  // closeChrome deletes the profile it is given: not the one to keep.
  await closeChrome(proc, cdp, keepProfile ? mkdtempSync(join(tmpdir(), 'vetro-prebuilt-keep-')) : profileDir);
  srv?.close();
}
