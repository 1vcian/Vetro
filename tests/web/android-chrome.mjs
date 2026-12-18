#!/usr/bin/env node
// Vetro's AOSP image in the app, in headless Chrome (M5/M6, ADR 0028). Long
// (tens of minutes or more): runs only with VETRO_ANDROID=1.
//
//   VETRO_ANDROID=1 node tests/web/android-chrome.mjs
//
// The page is the zero-choice default (`/app/`, M10: it starts by itself),
// with only the image's location given (`?manifest=...`).
//
// 1. First boot: `/app/?cold=1&manifest=...`, images and disk
//    from a local server (target/aosp/out, `/aosp/`) or from
//    VETRO_ANDROID_MANIFEST (R2 needs port 8080: VETRO_WEB_PORT=8080, the
//    bucket's CORS allows it). The boot phases with wall times, up to
//    sys.boot_completed and the home screen (launcher focused, seen with adb,
//    and drawn on the scanout); adb connected; the snapshot saved in OPFS
//    (size, times, module memory). Home screenshot in
//    target/aosp/chrome-home-1.png.
// 2. Second start, same profile: from the snapshot. Time from opening the
//    page to the machine ready and to the first frame (M6's criterion: home
//    screen in under 15 s from the cache), screenshot in
//    target/aosp/chrome-home-2.png.
// 3. The test APK (tests/apps/tocco, target/apps/tocco.apk) installed with
//    `window.vetroAndroid.install` (the same path as a drop) and opened: the
//    centre of the screen turns blue; a real click on the canvas (a touch on
//    the touchscreen) turns it orange. adb devices and shell from the page.
//    Screenshots chrome-app-*.png. The second start of the prebuilt run also
//    installs tests/apps/webpage (target/apps/webpage.apk), a WebView page
//    drawn by Chromium in the guest, and checks its text and image are there.
//
// With VETRO_ANDROID_PREBUILT=1 (ADR 0031, the nightly criterion): no cold
// boot. 1. First start with an empty profile: the prebuilt snapshot at the
// home screen is found by the app's key next to the image (a local server
// serves target/aosp/prebuilt as /aosp/snapshots/, or R2 with
// VETRO_ANDROID_MANIFEST), downloaded with verification into OPFS and
// restored (download and restore times); then the checks of 3 (adb, the APK
// installed and opened, a real click). 2. Second start from OPFS: ready time
// and first frame (M6: under 15 s), adb, three taps on the test app with the
// time from the press to its redraw (tests/web/taps.mjs).
//
// The times go to stdout and to target/aosp/chrome-measurements.json.
//
// VETRO_SCREENSHOTS=DIR with the prebuilt run also saves page screenshots
// (JPEG) for docs/user/: the advanced setup form (`?advanced=1`), the home
// screen, the test app, and with the Tools toggle open the adb panel, the
// analysis tabs and the file manager.

import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { appMounts, serve } from '../../tools/web-serve.mjs';
import { check, Fail, root, run } from './lib.mjs';
import { findChrome, launch, openPage } from './chrome.mjs';
import { colorSeen } from '../../web/node/android.mjs';
import { parseProfile, profileExpect } from '../../web/node/profiles.mjs';
import { measureTaps, median } from './taps.mjs';

if (process.env.VETRO_ANDROID !== '1') {
  console.log('SKIP: long Android test in Chrome (VETRO_ANDROID=1 to run it)');
  process.exit(0);
}

const PREBUILT = process.env.VETRO_ANDROID_PREBUILT === '1';
const BOOT_LIMIT_MS = Number(process.env.VETRO_ANDROID_BOOT_MINUTES ?? 240) * 60_000;
const out = join(root, 'target/aosp');
const misure = { inizio: new Date().toISOString() };
const secs = (ms) => (ms / 1000).toFixed(1);
/** The AOSP state in the page (also before main.mjs is loaded). */
const ANDROID_STATE = "window.vetroAndroid ? window.vetroAndroid.state() : { phases: [], adb: { state: 'none' } }";

/** The canvas PNG (dataURL) to a file. */
async function screenshot(page, name) {
  const url = await page.eval("document.getElementById('screen').toDataURL('image/png')");
  writeFileSync(join(out, name), Buffer.from(url.split(',')[1], 'base64'));
  console.log(`screenshot: target/aosp/${name}`);
}

/**
 * VETRO_SCREENSHOTS=DIR (prebuilt run): screenshots of the whole page for the
 * user documentation (docs/user/images), as JPEG: the setup form, the phone at
 * the home screen, the test app, the analysis tabs and the file manager.
 */
const SHOTS = process.env.VETRO_SCREENSHOTS ?? null;

/** The page (or the element with id `element`) as a JPEG in SHOTS. */
async function pageShot(page, name, element = null) {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  await page.cdp.send('Emulation.setDeviceMetricsOverride', { width: 1400, height: 1000, deviceScaleFactor: 1, mobile: false }, page.s);
  const clip = element && await page.eval(`(() => { const b = document.getElementById(${JSON.stringify(element)}).getBoundingClientRect();
    return { x: b.left + scrollX, y: b.top + scrollY, width: b.width, height: b.height, scale: 1 }; })()`);
  const r = await page.cdp.send('Page.captureScreenshot', { format: 'jpeg', quality: 80, captureBeyondViewport: true, ...(clip ? { clip } : {}) }, page.s);
  writeFileSync(join(SHOTS, `${name}.jpg`), Buffer.from(r.data, 'base64'));
  console.log(`page screenshot: ${join(SHOTS, `${name}.jpg`)}`);
}

/** Pixel at the centre of the canvas and image variety (distinct colours on a grid). */
const SCREEN = `(() => {
  const c = document.getElementById('screen');
  const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
  const at = (x, y) => { const o = (y * c.width + x) * 4; return [d[o], d[o + 1], d[o + 2]]; };
  const colors = new Set();
  for (let y = 0; y < c.height; y += 16) for (let x = 0; x < c.width; x += 16) colors.add(at(x, y).join());
  return { w: c.width, h: c.height, center: at(c.width >> 1, c.height >> 1), colors: colors.size, off: !document.getElementById('screen-off').hidden };
})()`;
const near = colorSeen;
const BLU = [0x15, 0x65, 0xc0];
const ARANCIONE = [0xef, 0x6c, 0x00];

/**
 * The page's Back, Home and Recents buttons (the image navigates by gestures,
 * which the page's pointer cannot do reliably): with the test app in front,
 * Home brings the launcher, the app is started again and Back closes it.
 * Recents (Meta+Tab) is reported, not enforced: pressed with the app in
 * front, it should take the focus to the launcher's overview.
 */
async function navigationKeys(page) {
  const focus = async () => (await page.eval("window.vetroAndroid.shell('dumpsys window | grep -m1 mCurrentFocus')")).stdout.trim();
  const press = (id) => page.eval(`document.getElementById('nav-${id}').click()`);
  const until = (what, pred) => {
    let last = -Infinity;
    return page.waitFor(what, async () => {
      if (Date.now() - last < 5000) return null;
      last = Date.now();
      const f = await focus();
      return pred(f) ? f : null;
    }, 5 * 60_000);
  };
  const app = (f) => f.includes('it.vetro.tocco');
  const launcher = (f) => /launcher/i.test(f);
  check(!(await page.eval("document.getElementById('nav').hidden")), 'the navigation keys are hidden with Android');
  await until('the test app in front', app);
  let t = Date.now();
  await press('home');
  const home = await until('Home: the launcher in front', launcher);
  misure.nav_home_ms = Date.now() - t;
  console.log(`navigation keys: Home brought ${home} in ${secs(misure.nav_home_ms)} s`);
  // (On the first run the launcher intent with the package alone did not bring
  // the app back in 300 s: the component is named, and the answer is logged.)
  const started = await page.eval("window.vetroAndroid.shell('am start -n it.vetro.tocco/.Main 2>&1')");
  console.log(`navigation keys: am start: ${JSON.stringify((started.stdout ?? '').trim().slice(0, 300))}`);
  await until('the test app in front again', app).catch(async (e) => {
    throw new Fail(`${e.message}; focus ${await focus()}`);
  });
  t = Date.now();
  await press('back');
  const back = await until('Back: the app closed', (f) => !app(f));
  misure.nav_back_ms = Date.now() - t;
  console.log(`navigation keys: Back left the app for ${back} in ${secs(misure.nav_back_ms)} s`);
  // Recents with the app in front (reported, not enforced): the overview is
  // the launcher's, so the focus leaves the app if the key did something.
  await page.eval("window.vetroAndroid.shell('am start -n it.vetro.tocco/.Main 2>&1')");
  await until('the test app in front for Recents', app);
  t = Date.now();
  await press('recents');
  const left = await until('Recents: the focus leaves the app', (f) => !app(f)).catch(() => null);
  misure.nav_recents = left ? { ms: Date.now() - t, focus: left } : { missing: true, focus: await focus() };
  console.log(left
    ? `navigation keys: Recents took the focus to ${left} in ${secs(misure.nav_recents.ms)} s`
    : `navigation keys: Recents changed nothing in 5 minutes (reported, not enforced): focus ${misure.nav_recents.focus}`);
  await press('home');
}

/**
 * A web page drawn by Chromium inside Android (tests/apps/webpage: a
 * WebView), through the GPU path. Chromium's compositor and Skia use GL in
 * ways the test app never does (ArchiveBox's PRs #1 and #4: text and images
 * vanished while backgrounds still drew), so the page's three bands are
 * checked: red; black text on white; a yellow image on green.
 */
async function webPage(page) {
  const apk = join(root, 'target/apps/webpage.apk');
  check(existsSync(apk), 'target/apps/webpage.apk missing: tests/apps/webpage/build.sh');
  const b64 = readFileSync(apk).toString('base64');
  const t0 = Date.now();
  const inst = await page.eval(`window.vetroAndroid.install(Uint8Array.from(atob('${b64}'), (c) => c.charCodeAt(0)).buffer, 'webpage.apk')`);
  check(inst.component === 'it.vetro.webpage/it.vetro.webpage.Main', `web page install: ${JSON.stringify(inst)}`);
  // Shares of the screen near each of the page's colours (every 4th pixel).
  const SHARES = `(() => {
    const c = document.getElementById('screen');
    const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
    const want = { red: [0xc6, 0x28, 0x28], white: [255, 255, 255], black: [0, 0, 0], green: [0x2e, 0x7d, 0x32], yellow: [0xfd, 0xd8, 0x35] };
    const n = {}; let all = 0;
    for (const k in want) n[k] = 0;
    for (let o = 0; o < d.length; o += 16) {
      all++;
      for (const [k, [r, g, b]] of Object.entries(want)) {
        if (Math.abs(d[o] - r) < 40 && Math.abs(d[o + 1] - g) < 40 && Math.abs(d[o + 2] - b) < 40) { n[k]++; break; }
      }
    }
    for (const k in n) n[k] = Math.round(1000 * n[k] / all) / 10;
    return n;
  })()`;
  const drawn = (x) => x.red > 15 && x.green > 10 && x.white > 5 && x.black > 2 && x.yellow > 1;
  let last = null;
  await page.waitFor('the web page drawn (red; black text on white; yellow on green)', async () => drawn((last = await page.eval(SHARES))), 5 * 60_000)
    .catch(() => {});
  await screenshot(page, 'chrome-webpage.png');
  misure.webpage = { ms: Date.now() - t0, shares: last };
  console.log(`web page (WebView) drawn ${secs(misure.webpage.ms)} s after the install started: screen shares % ${JSON.stringify(last)}`);
  check(last && drawn(last), `the web page is not fully drawn (text or image missing?): ${JSON.stringify(last)}; see target/aosp/chrome-webpage.png`);
}

/**
 * The mouse wheel on the touchscreen guest (main.mjs, wheel.mjs): in
 * Settings, trackpad-sized motion over a row opens nothing (it would be a
 * tap if the contact went down at once), and a real wheel tick scrolls the
 * list (the screen changes, Settings stays in front).
 */
async function wheelScroll(page, cdp) {
  const focus = async () => (await page.eval("window.vetroAndroid.shell('dumpsys window | grep -m1 mCurrentFocus')")).stdout.trim();
  await page.eval("window.vetroAndroid.shell('am start -W -a android.settings.SETTINGS')");
  await page.waitFor('Settings in front', async () => /settings/i.test(await focus()), 120_000);
  await new Promise((ok) => setTimeout(ok, 5000));
  const before = await focus();
  const r = await page.eval("(() => { const b = document.getElementById('screen').getBoundingClientRect(); return { x: b.left + b.width / 2, y: b.top + b.height * 0.45 }; })()");
  const wheel = (dy) => cdp.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: r.x, y: r.y, deltaX: 0, deltaY: dy }, page.s);
  const pixels = "(() => { const c = document.getElementById('screen'); const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data; let h = 0; for (let i = 0; i < d.length; i += 64) h = (h * 31 + d[i]) >>> 0; return h; })()";
  // A trackpad's small motion over a row: nothing opens.
  for (let i = 0; i < 3; i++) { await wheel(1); await new Promise((ok) => setTimeout(ok, 40)); }
  await new Promise((ok) => setTimeout(ok, 6000));
  const afterSmall = await focus();
  check(afterSmall === before, `small trackpad motion changed the focused window (a tap?): ${before} -> ${afterSmall}`);
  // A wheel tick: the list scrolls.
  const h0 = await page.eval(pixels);
  for (let i = 0; i < 3; i++) { await wheel(120); await new Promise((ok) => setTimeout(ok, 60)); }
  let h1 = h0;
  await page.waitFor('the list scrolled by the wheel', async () => (h1 = await page.eval(pixels)) !== h0, 60_000).catch(() => {});
  await new Promise((ok) => setTimeout(ok, 3000));
  const afterWheel = await focus();
  await screenshot(page, 'chrome-wheel.png');
  console.log(`wheel: small trackpad motion left ${afterSmall}; three wheel ticks scrolled (${h0 !== h1 ? 'screen changed' : 'no change'}), focus ${afterWheel}`);
  check(h1 !== h0, 'the wheel did not scroll Settings (screen unchanged); see target/aosp/chrome-wheel.png');
  check(afterWheel === before, `the wheel opened something instead of scrolling: ${afterWheel}`);
}

/**
 * Graphics diagnostics (ADR 0071) on the live guest: the GL error checks'
 * cost, then a capture taken while Settings scrolls (an adb swipe), replayed
 * in the page on a fresh WebGL2 context: its last frame must be the one the
 * page showed. The file goes to target/aosp/gl-capture.vglcap.gz (replay it
 * with `node tests/web/gl.mjs --recording=FILE`).
 */
async function graphicsCapture(page) {
  const gpu = await page.eval('window.vetroState.gpu ?? null');
  check(gpu?.mode === 'webgl', `graphics mode ${gpu?.mode}: the capture needs gpu=webgl`);
  const e = gpu.errors;
  misure.gl_errors = e;
  console.log(`GL error checks: ${e.checks} getError for ${gpu.executor?.batches} batches, ${(e.checkMs / Math.max(1, e.checks) * 1000).toFixed(0)} us each ` +
    `(${e.checkMs.toFixed(0)} ms in all), ring ${(e.ringMs / Math.max(1, gpu.ring?.batches ?? 1) * 1000).toFixed(1)} us per batch, ` +
    `${((gpu.ring?.bytes ?? 0) / 2 ** 20).toFixed(1)} MiB through it; ${e.kinds.length} error kind(s)${e.kinds.length ? `: ${e.kinds.map((k) => `${k.key} ${k.args.join(' ')} x${k.count}`).join('; ')}` : ''}`);
  // Texture swizzle (ADR 0072): the identity Skia sets never reaches WebGL2
  // (which has no swizzle); a swizzle that is not the identity is logged by
  // the decoder (it cannot be applied).
  const swizzled = (gpu.log ?? []).filter((l) => l.startsWith('texture swizzle'));
  console.log(`GL error checks: texture swizzles not applied: ${swizzled.length ? swizzled.join('; ') : 'none'}`);
  const swizzleError = e.kinds.find((k) => /^TexParameter/.test(k.key) && Number(k.args[1]) >= 0x8e42 && Number(k.args[1]) <= 0x8e45);
  check(!swizzleError, `a texture swizzle reached WebGL2: ${JSON.stringify(swizzleError)}`);
  if (gpu.errorCapture) console.log(`graphics capture after the first GL error: ${JSON.stringify(gpu.errorCapture)}`);
  const started = Date.now();
  const cap = page.eval(`window.vetroAndroid.glCapture({ save: false, bytes: true, frames: 3, ms: 30000 }).then((r) => { window.__glcap = r.bytes; return r.info; })`);
  await new Promise((ok) => setTimeout(ok, 500));
  // Settings' list scrolled by a swipe in the middle of the screen, up then down.
  const size = /(\d+)x(\d+)/.exec((await page.eval("window.vetroAndroid.shell('wm size')")).stdout ?? '');
  const [w, h] = size ? [Number(size[1]), Number(size[2])] : [960, 600];
  const x = w >> 1;
  for (const [y0, y1] of [[h * 0.75, h * 0.3], [h * 0.3, h * 0.75]]) {
    await page.eval(`window.vetroAndroid.shell('input swipe ${x} ${y0 | 0} ${x} ${y1 | 0} 300')`).catch(() => {});
  }
  const info = await cap;
  misure.gl_capture = info;
  console.log(`graphics capture: ${(info.size / 2 ** 20).toFixed(1)} MiB gzip (${(info.raw / 2 ** 20).toFixed(1)} MiB raw; keyframe ${(info.keyframeBytes / 2 ** 20).toFixed(1)} MiB ` +
    `read back in ${info.keyframeMs} ms, gzip ${info.gzipMs} ms), ${info.batches} batches and ${info.frames} frames after it (stopped by ${info.stoppedBy}), ` +
    `history ${info.history?.batches} batches over ${info.history?.ms} ms; ${Date.now() - started} ms in all`);
  const r = await page.eval(`(async () => {
    const { replayCapture } = await import('/app/gl.mjs');
    const t0 = performance.now();
    const r = await replayCapture(window.__glcap);
    return { ms: performance.now() - t0, batches: r.batches, frames: r.frames, diff: r.diff, kinds: r.errors.kinds.map((k) => k.key), log: r.log.slice(0, 10),
      sections: r.header.sections.map((x) => x.name + ':' + x.bytes), renderer: r.header.device?.unmaskedRenderer ?? r.header.device?.renderer };
  })()`);
  misure.gl_replay = r;
  console.log(`graphics capture replayed in the page in ${r.ms.toFixed(0)} ms: ${r.batches} batches, ${r.frames} frames, last frame against the page's: ` +
    `${r.diff ? `${r.diff.pixels} of ${r.diff.total} pixels differ` : 'no frame to compare'}; sections ${r.sections.join(', ')}; ${r.renderer}`);
  // The file, for the artifacts and an outside replay.
  const n = await page.eval('window.__glcap.length');
  const parts = [];
  for (let p = 0; p < n; p += 4 << 20) {
    parts.push(Buffer.from(await page.eval(`(() => { const b = window.__glcap.subarray(${p}, ${p + (4 << 20)}); let s = ''; for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode(...b.subarray(i, i + 0x8000)); return btoa(s); })()`), 'base64'));
  }
  writeFileSync(join(out, 'gl-capture.vglcap.gz'), Buffer.concat(parts));
  console.log(`graphics capture: target/aosp/gl-capture.vglcap.gz (${n} bytes)`);
  // The replay may meet the live session's GL errors again (it reproduces
  // them outside the page), not new ones.
  const live = new Set((await page.eval('window.vetroState.gpu.errors.kinds')).map((k) => k.key));
  check(r.log.length === 0 && r.kinds.every((k) => live.has(k)), `the replay of the capture: executor errors ${JSON.stringify(r.log)}, GL errors ${r.kinds} (live: ${[...live]})`);
  if (r.kinds.length) console.log(`graphics capture: the replay reproduces the page's GL error(s) ${r.kinds.join(', ')}`);
  check(r.diff?.size && r.diff.pixels === 0, `the replay's last frame differs from the page's: ${JSON.stringify(r.diff)}`);
}

async function session(chrome, profile, url, kind) {
  const { proc, cdp } = await launch(chrome, profile);
  try {
    if (SHOTS && kind === 'prebuilt') {
      // The advanced setup form, before anything starts (the phone profile selected).
      const { page: form, targetId } = await openPage(cdp, `${url}&advanced=1&profile=phone`);
      await form.waitFor('device profiles in the form', () => form.eval("document.querySelector('select[name=profile]')?.options.length >= 4"), 30_000);
      await pageShot(form, 'setup');
      await cdp.send('Target.closeTarget', { targetId });
    }
    const t0 = Date.now();
    const { page } = await openPage(cdp, url);
    if (kind === 'cold') {
      // Boot phases, up to sys.boot_completed.
      let seen = 0;
      await page.waitFor('sys.boot_completed', async () => {
        const st = await page.eval(ANDROID_STATE);
        for (const p of st.phases.slice(seen)) console.log(`phase: ${p.label} at ${p.guestSecs.toFixed(0)} s of guest time, ${secs(p.wallMs)} s wall`);
        seen = st.phases.length;
        const s = await page.eval('window.vetroState ?? {}');
        if (s.stopped) throw new Fail(`machine stopped: ${JSON.stringify(s.stopped)}`);
        return st.booted;
      }, BOOT_LIMIT_MS);
      const st = await page.eval(ANDROID_STATE);
      misure.fasi = st.phases;
      misure.boot_completed = st.booted;
      console.log(`boot finished: ${st.booted.guestSecs.toFixed(0)} s of guest time, ${secs(st.booted.wallMs)} s wall`);
      const home = await page.waitFor('home screen (launcher)', async () => (await page.eval(ANDROID_STATE)).home, BOOT_LIMIT_MS);
      misure.home = home;
      console.log(`home screen drawn: ${home.guestSecs.toFixed(0)} s of guest time, ${secs(home.wallMs)} s wall (launcher focused at ${home.focusGuestSecs?.toFixed(0)} s, ${home.colors} colours; ${home.activity})`);
      const snap = await page.waitFor('snapshot after the boot', async () => (await page.state())?.snapshots[0], 30 * 60_000);
      misure.snapshot_avvio = snap;
      console.log(`snapshot: ${(snap.size / 2 ** 20).toFixed(0)} MiB, save ${snap.saveMs.toFixed(0)} ms, OPFS write ${snap.writeMs.toFixed(0)} ms, module memory ${(snap.memory / 2 ** 20).toFixed(0)} MiB`);
      const adb = await page.waitFor('adb connected', async () => {
        const a = (await page.eval(ANDROID_STATE)).adb;
        return a.state === 'ready' ? a : null;
      }, 10 * 60_000);
      console.log(`adb: ${JSON.stringify(adb.devices)}`);
      const s = await page.state();
      misure.memoria_max = s.memory;
      misure.stats = s.stats;
      console.log(`module memory (peak from the stats): ${(s.memory / 2 ** 20).toFixed(0)} MiB`);
      await screenshot(page, 'chrome-home-1.png');
      misure.home_1 = await page.eval(SCREEN);
      check(misure.home_1.colors > 20, `home screen: almost uniform screen (${misure.home_1.colors} colours)`);
      return;
    }
    // From a snapshot: the prebuilt one (downloaded) or the one in OPFS.
    const prebuilt = kind === 'prebuilt';
    const boot = await page.waitFor(prebuilt ? 'prebuilt snapshot downloaded and restored' : 'restore', async () => {
      const st = await page.state();
      const pb = (await page.eval(ANDROID_STATE)).prebuilt;
      if (pb?.state === 'failed') throw new Fail(`prebuilt download failed: ${pb.error}`);
      if (pb?.state === 'missing') throw new Fail(`no prebuilt snapshot: ${pb.reason}`);
      if (st?.stopped) throw new Fail(`machine stopped: ${JSON.stringify(st.stopped)}`);
      return st?.boot;
    }, (prebuilt ? 60 : 5) * 60_000);
    check(boot.mode === 'snapshot', `start from ${boot.mode}, not from a snapshot`);
    check(boot.prebuilt === prebuilt, `prebuilt ${boot.prebuilt}, expected ${prebuilt}`);
    const frame = await page.waitFor('first frame', async () => (await page.state())?.firstFrame, 60_000);
    // The zero-choice page: one line says the phone is ready, no browser notice.
    const line = await page.eval("({ text: document.getElementById('progress-text').textContent, support: window.vetroState.support, tools: document.getElementById('tools').open })");
    check(line.text === 'Ready' && JSON.stringify(line.support) === '[]' && !line.tools, `progress line after the start: ${JSON.stringify(line)}`);
    const pb = (await page.eval(ANDROID_STATE)).prebuilt;
    const m = { pronto_ms: boot.ms, primo_fotogramma_ms: frame, apertura_ms: Date.now() - t0, times: boot.times, size: boot.size, memoria: boot.memory };
    if (prebuilt) {
      misure.prebuilt = { ...m, download_ms: pb.ms, bytes: pb.bytes, retries: pb.retries };
      console.log(`first start from the prebuilt snapshot: ${(pb.size / 2 ** 20).toFixed(0)} MiB downloaded and verified in ${secs(pb.ms)} s ` +
        `(${(pb.bytes / pb.ms / 1000).toFixed(1)} MB/s, ${pb.retries} retries), ready ${secs(boot.ms)} s after the page opened ` +
        `(restore ${boot.times.restore?.toFixed(0)} ms), first frame at ${secs(frame)} s`);
    } else {
      misure.ripristino = m;
      console.log(`second start from the snapshot: ready ${secs(boot.ms)} s after the page opened (read ${boot.times.readSnapshot?.toFixed(0)} ms, restore ${boot.times.restore?.toFixed(0)} ms), first frame at ${secs(frame)} s`);
      // M6: the screen back (the first frame drawn) in under 15 s from opening the page.
      check(Math.max(boot.ms, frame) < 15_000 || process.env.VETRO_ANDROID_SLOW === '1',
        `second start: first frame ${secs(frame)} s after the page opened (ready ${secs(boot.ms)} s): M6 wants the home screen in under 15 s (VETRO_ANDROID_SLOW=1 on slow machines)`);
    }
    await new Promise((ok) => setTimeout(ok, 3000));
    const shot = prebuilt ? 'chrome-home-prebuilt.png' : 'chrome-home-2.png';
    await screenshot(page, shot);
    if (prebuilt) await pageShot(page, 'home');
    let screen = await page.eval(SCREEN);
    misure[prebuilt ? 'home_prebuilt' : 'home_2'] = screen;
    if (kind === 'second') {
      // The last snapshot was saved right after the test app was opened: the
      // app is on screen (blue, or orange if the click came first). The save
      // may come while its launch is still showing the splash screen: then
      // the restored guest finishes the launch.
      const onScreen = (c) => near(c, BLU) || near(c, ARANCIONE);
      if (!onScreen(screen.center)) {
        const t1 = Date.now();
        await page.waitFor('the test app on screen after the restore', async () => onScreen((screen = await page.eval(SCREEN)).center), 120_000)
          .catch(() => {});
        misure.app_after_restore_ms = Date.now() - t1;
        console.log(`the restored guest finished the app's launch ${secs(misure.app_after_restore_ms)} s later`);
      }
      check(onScreen(screen.center), `second start: the test app is not on screen (centre ${screen.center})`);
    } else {
      check(screen.colors > 20, `screen after the restore: almost uniform (${screen.colors} colours)`);
    }
    // adb after the restore, then the APK.
    await page.waitFor('adb connected after the restore', async () => (await page.eval(ANDROID_STATE)).adb.state === 'ready', 10 * 60_000);
    misure[prebuilt ? 'adb_prebuilt_ms' : 'adb_ms'] = Date.now() - t0;
    console.log(`adb ready ${secs(Date.now() - t0)} s after the page opened`);
    console.log(`adb timings (ms): ${JSON.stringify((await page.eval(ANDROID_STATE)).adb.times ?? null)}`);
    // The serial is the device profile's (ADR 0035): the page's own profile
    // (the default one is tablet-light since ADR 0089, VETROTABLET1), read
    // from the same file the page loaded.
    const started = (await page.eval(ANDROID_STATE)).profile;
    check(started?.id, `the page reports no device profile: ${JSON.stringify(started)}`);
    const serial = profileExpect(parseProfile(readFileSync(join(root, `web/app/profiles/${started.id}.json`), 'utf8'))).serial;
    const devices = await page.eval('window.vetroAndroid.devices()');
    check(devices.length === 1 && devices[0].serial === serial, `adb devices: ${JSON.stringify(devices)}, expected the ${started.id} profile's serial ${serial}`);
    const sh = await page.eval("window.vetroAndroid.shell('getprop sys.boot_completed; getprop ro.serialno; getprop ro.product.model')");
    check(sh.stdout.startsWith(`1\n${serial}\n`), `adb shell: ${JSON.stringify(sh)}, expected boot completed and serial ${serial}`);
    console.log(`adb after the restore: ${JSON.stringify(devices)}, shell ${JSON.stringify(sh.stdout)}`);
    // After the prebuilt run the second start checks the restore and adb,
    // then how fast the test app answers taps (reported, not enforced).
    if (kind === 'second') {
      misure.taps = await measureTaps(page, cdp, 3, { limitMs: 60_000 });
      const med = (k) => median(misure.taps.map((t) => t[k]));
      misure.tap_median = { frame_ms: med('frame_ms'), centre_ms: med('centre_ms'), polled_ms: med('polled_ms') };
      console.log(`taps after the second start: median ${misure.tap_median.centre_ms?.toFixed(0)} ms from the press to the app's redraw ` +
        `(first frame ${misure.tap_median.frame_ms?.toFixed(0)} ms, pixel polled ${misure.tap_median.polled_ms} ms)`);
      check(misure.taps.every((t) => t.ripple), 'the page did not draw its touch feedback');
      await navigationKeys(page);
      await webPage(page);
      await wheelScroll(page, cdp);
      await graphicsCapture(page);
      return;
    }
    const apk = join(root, 'target/apps/tocco.apk');
    check(existsSync(apk), 'target/apps/tocco.apk missing: tests/apps/tocco/build.sh');
    const b64 = readFileSync(apk).toString('base64');
    const ti = Date.now();
    const inst = await page.eval(`window.vetroAndroid.install(Uint8Array.from(atob('${b64}'), (c) => c.charCodeAt(0)).buffer, 'tocco.apk')`);
    misure.install = { ms: Date.now() - ti, installMs: inst.installMs, openMs: inst.openMs, component: inst.component };
    console.log(`APK installed and opened in ${secs(Date.now() - ti)} s (install ${secs(inst.installMs)} s, open ${secs(inst.openMs)} s): ${inst.component}`);
    check(inst.info.package === 'it.vetro.tocco' && inst.component === 'it.vetro.tocco/it.vetro.tocco.Main', `install: ${JSON.stringify(inst)}`);
    await page.waitFor('app on screen (blue centre)', async () => near((await page.eval(SCREEN)).center, BLU), 5 * 60_000);
    await screenshot(page, 'chrome-app-1.png');
    // A real click on the canvas: a touch on the guest's touchscreen.
    const r = await page.eval("(() => { const b = document.getElementById('screen').getBoundingClientRect(); return { x: b.left + b.width / 2, y: b.top + b.height / 2 }; })()");
    const tt = Date.now();
    await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: r.x, y: r.y, button: 'left', clickCount: 1 }, page.s);
    await new Promise((ok) => setTimeout(ok, 300));
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: r.x, y: r.y, button: 'left', clickCount: 1 }, page.s);
    await page.waitFor('touch received (orange centre)', async () => near((await page.eval(SCREEN)).center, ARANCIONE), 5 * 60_000);
    misure.tocco_ms = Date.now() - tt;
    console.log(`touch received by the app: the centre is orange after ${secs(misure.tocco_ms)} s`);
    await screenshot(page, 'chrome-app-2.png');
    if (SHOTS) {
      await pageShot(page, 'app');
      // The adb line, then the analysis tabs and the file manager.
      await page.eval("window.vetroAndroid.shell('getprop ro.product.model')");
      await page.eval("document.getElementById('adb-cmd').value = 'getprop ro.build.version.release'; document.getElementById('adb-shell').requestSubmit()");
      await new Promise((ok) => setTimeout(ok, 3000));
      await page.eval("document.getElementById('tools').open = true");
      await pageShot(page, 'adb', 'android-dev');
      for (const tab of ['net', 'timeline', 'replay']) {
        await page.eval(`document.querySelector('[data-tab=${tab}]').click()`);
        await new Promise((ok) => setTimeout(ok, 1500));
        await pageShot(page, `tab-${tab}`, 'analysis-box');
      }
      await page.eval("window.vetroFiles.setRoots(['/data/local/tmp', '/sdcard/Download'])");
      await new Promise((ok) => setTimeout(ok, 5000));
      await pageShot(page, 'files', 'files-box');
    }
    const top = await page.eval("window.vetroAndroid.shell('dumpsys window | grep -m1 mCurrentFocus')");
    check(top.stdout.includes('it.vetro.tocco'), `focused window: ${top.stdout}`);
    misure.snapshot_app = await page.waitFor('snapshot after the install', async () => (await page.state())?.snapshots.find((x) => x.why === 'app installed'), 10 * 60_000);
    const sa = misure.snapshot_app;
    // In the background (ADR 0046) the machine's thread only starts the save
    // and copies; in the foreground the machine stops for the whole time.
    console.log(`snapshot after the install: ${(sa.size / 2 ** 20).toFixed(0)} MiB ` + (sa.background
      ? `in the background (machine thread: ${sa.beginMs.toFixed(0)} ms to start + ${sa.pumpMs.toFixed(0)} ms of copies; saver ${sa.writeMs.toFixed(0)} ms; ${(sa.raw / 2 ** 20).toFixed(0)} MiB raw)`
      : `in the foreground: the machine stopped for ${(sa.saveMs + sa.writeMs).toFixed(0)} ms`));
  } finally {
    await Promise.race([cdp.send('Browser.close').catch(() => {}), new Promise((ok) => setTimeout(ok, 3000))]);
    cdp.close();
    try {
      process.kill(-proc.pid, 'SIGKILL');
    } catch {}
    await new Promise((ok) => setTimeout(ok, 1000));
  }
}

run(async () => {
  const chrome = findChrome();
  if (!chrome) throw new Fail('Chrome not found (VETRO_CHROME)');
  mkdirSync(out, { recursive: true });
  const port = Number(process.env.VETRO_WEB_PORT ?? 0);
  const srv = await serve({ mounts: appMounts(), port });
  const manifest = process.env.VETRO_ANDROID_MANIFEST ?? `${srv.url}/aosp/manifest.json`;
  if (!process.env.VETRO_ANDROID_MANIFEST) check(existsSync(join(out, 'out/web/disk.json')), 'target/aosp/out/web/disk.json missing: node tools/aosp/web-disk.mjs');
  if (PREBUILT && !process.env.VETRO_ANDROID_MANIFEST) check(readdirSync(join(out, 'prebuilt')).some((f) => f.endsWith('.json')), 'target/aosp/prebuilt has no snapshot: tools/aosp/prebuilt-snapshot.mjs');
  // VETRO_APP_QUERY: more URL parameters (a device profile, `graphics=full`).
  const url = `${srv.url}/app/?${PREBUILT ? '' : 'cold=1&'}manifest=${encodeURIComponent(manifest)}${process.env.VETRO_APP_QUERY ?? ''}`;
  misure.manifest = manifest;
  // VETRO_ANDROID_PROFILE: a Chrome profile to keep (with the snapshot in
  // OPFS); VETRO_ANDROID_SKIP_BOOT=1 skips the first boot and resumes from the
  // snapshot already there.
  const keep = process.env.VETRO_ANDROID_PROFILE;
  const profile = keep ?? mkdtempSync(join(tmpdir(), 'vetro-android-chrome-'));
  if (keep) mkdirSync(keep, { recursive: true });
  let ok = false;
  try {
    if (PREBUILT) {
      if (process.env.VETRO_ANDROID_SKIP_BOOT !== '1') await session(chrome, profile, url, 'prebuilt');
      await session(chrome, profile, url, 'second');
    } else {
      if (process.env.VETRO_ANDROID_SKIP_BOOT !== '1') await session(chrome, profile, url, 'cold');
      await session(chrome, profile, url, 'restore');
    }
    ok = true;
  } finally {
    misure.fine = new Date().toISOString();
    writeFileSync(join(out, 'chrome-measurements.json'), JSON.stringify(misure, null, 2));
    console.log('measurements: target/aosp/chrome-measurements.json');
    await srv.close();
    if (!keep && ok) {
      try {
        rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
      } catch (e) {
        console.log(`warning: Chrome profile not removed (${profile}): ${e.message}`);
      }
    } else console.log(`Chrome profile kept: ${profile}`);
  }
});
