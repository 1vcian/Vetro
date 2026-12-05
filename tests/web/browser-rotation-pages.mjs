#!/usr/bin/env node
// Screen rotation on by default (ADR 0081, "The default"), on pages that do
// not expect it, in Chrome with the real phone:
// 1. an embedding host that ignores `vetro:screen`: its 360 x 680 frame
//    keeps its size, the turned screen is shown whole inside it (smaller,
//    centred, never cropped); a screenshot of what its visitor sees;
// 2. a phone saved turned and restored on a later visit (the same Chrome
//    profile, the main page, the light profile): the page shows it turned at
//    once, before adb, and the source then confirms it and follows it back.
// The display is turned with the user rotation (Settings in front, fixed to
// the user rotation), as tests/web/browser-rotation.mjs does.
//
// Heavy: on the build VM only, through its queue (tools/remote/README.md):
//   tools/remote/vm-run.sh --no-artifacts functional OWNER 40 -- tools/remote/with-app.sh \
//     sh -c 'node tests/web/browser-rotation-pages.mjs --shots $HOME/rotate-out/pages'
// Needs the release wasm build and Chrome (VETRO_CHROME); SKIP without Chrome
// unless VETRO_REQUIRE_BROWSER=1.

import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { check, Fail, run } from './lib.mjs';
import { closeChrome, findChrome, launch, openPage } from './chrome.mjs';

const args = process.argv.slice(2);
const shots = args.includes('--shots') ? args[args.indexOf('--shots') + 1] : null;
const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));
const t00 = Date.now();
const log = (s) => console.log(`[${((Date.now() - t00) / 1000).toFixed(0)} s] ${s}`);
const TURN = 'am start -W -n com.android.settings/.Settings >/dev/null; wm fixed-to-user-rotation enabled; wm user-rotation lock 1';
const UNTURN = 'wm user-rotation lock 0; wm fixed-to-user-rotation default; input keyevent KEYCODE_HOME';
/** The canvas's colours on a 16 x 16 grid, as one string (in the window that runs the phone). */
const FRAME_KEY = `(() => { const c = document.getElementById('screen'); if (!c.width) return null;
  const o = new OffscreenCanvas(c.width, c.height); const g = o.getContext('2d'); g.drawImage(c, 0, 0);
  const d = g.getImageData(0, 0, c.width, c.height).data; const k = [];
  for (let y = 0; y < 16; y++) for (let x = 0; x < 16; x++) { const i = (Math.floor((y + 0.5) * c.height / 16) * c.width + Math.floor((x + 0.5) * c.width / 16)) * 4; k.push(d[i], d[i + 1], d[i + 2]); }
  return k.join(','); })()`;
/**
 * When the guest's frame changes away from `from` and then holds still for
 * 3 s (ms from `t0`), polling `key()` every second for at most `ms`; null if
 * it does not. The page turns as soon as the guest reports the rotation; the
 * guest's turned frame can come later (it shows the old frame turned).
 */
async function frameSettles(key, from, t0, ms) {
  let changedAt = null;
  let last = null;
  let stillSince = null;
  while (Date.now() - t0 < ms) {
    const k = await key().catch(() => null);
    const now = Date.now();
    if (changedAt === null) {
      if (k !== null && k !== from) [changedAt, last, stillSince] = [now - t0, k, now];
    } else if (k !== last) [last, stillSince] = [k, now];
    else if (now - stillSince >= 3000) return { changedMs: changedAt, settledMs: stillSince - t0 };
    await sleep(1000);
  }
  return changedAt === null ? null : { changedMs: changedAt, settledMs: null };
}

run(async () => {
  const chrome = findChrome();
  if (!chrome) {
    if (process.env.VETRO_REQUIRE_BROWSER === '1') throw new Fail('Chrome not found (VETRO_CHROME)');
    console.log('SKIP: Chrome not found (VETRO_CHROME)');
    return;
  }
  if (!process.env.VETRO_APP_URL) throw new Fail('run it inside tools/remote/with-app.sh (VETRO_APP_URL)');
  if (shots) mkdirSync(shots, { recursive: true });
  const base = `${process.env.VETRO_APP_URL}&cpus=1`;
  const origin = new URL(base).origin;
  const shot = async (cdp, page, name) => {
    if (!shots) return;
    const png = await cdp.send('Page.captureScreenshot', { format: 'png' }, page.s);
    writeFileSync(join(shots, `${name}.png`), Buffer.from(png.data, 'base64'));
  };

  // ---- 1. A host page that ignores vetro:screen ----------------------------
  {
    const profile = mkdtempSync(join(tmpdir(), 'vetro-chrome-rotpages-host-'));
    const { proc, cdp } = await launch(chrome, profile, { webgl: true });
    try {
      // Any page of the same origin (so the test can read the frame), made
      // into a host: a fixed 360 x 680 frame, the embed snippet's size, and
      // nothing listening to the phone's messages.
      const { page } = await openPage(cdp, `${origin}/app/host-test.html`);
      await cdp.send('Emulation.setDeviceMetricsOverride', { width: 520, height: 760, deviceScaleFactor: 1, mobile: false }, page.s);
      const src = `${base.replace('/app/?', '/app/?embed=1&')}`;
      await page.eval(`(() => {
        document.body.innerHTML = '';
        document.body.style.cssText = 'margin:0;background:#ddd;font:14px sans-serif';
        const p = document.createElement('p');
        p.textContent = 'A host page that ignores vetro:screen';
        const f = document.createElement('iframe');
        f.id = 'f';
        f.allow = 'fullscreen';
        f.style.cssText = 'width:360px;height:680px;border:0;margin-left:80px';
        f.src = ${JSON.stringify(src)};
        document.body.append(p, f);
      })()`);
      const fw = (e) => page.eval(`document.getElementById('f').contentWindow.eval(${JSON.stringify(e)})`);
      const until = (what, expr, ms) => page.waitFor(what, () => fw(expr).catch(() => null), ms);
      await until('the embedded phone restored', 'window.vetroState?.boot ?? null', 20 * 60_000);
      await until('adb in the frame', "window.vetroAndroid?.state().adb.state === 'ready'", 10 * 60_000);
      await until('the rotation source in the frame', 'window.vetroState.rotationWatch === true', 5 * 60_000);
      const started = await until('the source in the stats', 'window.vetroState.stats?.rotationStarted?.firstLineMs != null ? window.vetroState.stats.rotationStarted : null', 30_000);
      log(`embedded: source started ${JSON.stringify(started)}`);
      const sh = (cmd) => fw(`window.vetroAndroid.shell(${JSON.stringify(cmd)})`);
      const box = () => page.eval(`(() => { const f = document.getElementById('f'); const r = f.getBoundingClientRect();
        const w = f.contentDocument.getElementById('screen-wrap').getBoundingClientRect();
        return { frame: [r.width, r.height], screen: [w.left, w.top, w.width, w.height], turn: f.contentDocument.documentElement.dataset.turn ?? '', rotation: f.contentWindow.vetroState.rotation }; })()`);
      const before = await box();
      await shot(cdp, page, 'host-upright');
      try {
        const k0 = await fw(FRAME_KEY);
        await sh(TURN);
        await until('the frame turned', 'window.vetroState.rotation === 1', 3 * 60_000);
        const tTurn = Date.now();
        await sleep(8000);
        await shot(cdp, page, 'host-turned-8s');
        const settle = await frameSettles(() => fw(FRAME_KEY), k0, tTurn, 120_000);
        log(`embedded: the page turned; the guest's frame changed ${settle?.changedMs ?? '-'} ms and settled ${settle?.settledMs ?? '-'} ms after it (from the frame before the turn)`);
        const after = await box();
        log(`embedded: upright ${JSON.stringify(before)}; turned ${JSON.stringify(after)}`);
        await shot(cdp, page, 'host-turned');
        const [x, y, w, h] = after.screen;
        check(after.frame[0] === 360 && after.frame[1] === 680, `the host's frame keeps its size: ${after.frame}`);
        check(after.turn === '270' && w > h && x >= -1 && y >= -1 && x + w <= 361 && y + h <= 681, `the turned screen whole inside the frame: ${JSON.stringify(after)}`);
      } finally {
        await sh(UNTURN).catch(() => {});
      }
      await until('the frame turned back', 'window.vetroState.rotation === 0', 3 * 60_000);
      log('embedded: back upright');
    } finally {
      await closeChrome(proc, cdp, profile);
    }
  }

  // ---- 2. Saved turned, restored on a later visit --------------------------
  {
    const profile = mkdtempSync(join(tmpdir(), 'vetro-chrome-rotpages-later-'));
    const url = `${base}&profile=light`;
    let chromeRun = await launch(chrome, profile, { webgl: true });
    try {
      let { page } = await openPage(chromeRun.cdp, url);
      let ev = (e) => page.eval(e);
      let until = (what, expr, ms) => page.waitFor(what, () => ev(expr).catch(() => null), ms);
      const sh = (cmd) => ev(`window.vetroAndroid.shell(${JSON.stringify(cmd)})`);
      await until('the restore', 'window.vetroState?.boot ?? null', 20 * 60_000);
      await until('adb', "window.vetroAndroid?.state().adb.state === 'ready'", 10 * 60_000);
      await until('the rotation source', 'window.vetroState.rotationWatch === true', 5 * 60_000);
      await sh(TURN);
      await until('the page turned', 'window.vetroState.rotation === 1', 3 * 60_000);
      await sleep(5000);
      const saves = await ev('window.vetroState.snapshots.length');
      await ev("document.getElementById('save').click()");
      await until('the snapshot saved', `window.vetroState.snapshots.length > ${saves}`, 5 * 60_000);
      await sleep(3000);
      log(`saved turned: ${JSON.stringify(await ev('window.vetroState.snapshots.at(-1)'))}`);
      await closeChrome(chromeRun.proc, chromeRun.cdp, null);
      // The later visit: the same profile, the saved phone restored.
      chromeRun = await launch(chrome, profile, { webgl: true });
      ({ page } = await openPage(chromeRun.cdp, url));
      ev = (e) => page.eval(e);
      until = (what, expr, ms) => page.waitFor(what, () => ev(expr).catch(() => null), ms);
      const boot = await until('the restore of the saved phone', 'window.vetroState?.boot ?? null', 20 * 60_000);
      const early = await until('the first frame', `window.vetroState.firstFrame ? { turn: document.documentElement.dataset.turn ?? '', rotation: window.vetroState.rotation, adb: window.vetroAndroid.state().adb.state } : null`, 120_000);
      log(`later visit: ${boot.mode}, at the first frame ${JSON.stringify(early)}`);
      await shot(chromeRun.cdp, page, 'later-visit-first-frame');
      // The restored frame is the one saved; whether the guest draws a new one soon.
      const tFirst = Date.now();
      const kFirst = await ev(FRAME_KEY);
      const redraw = await frameSettles(() => ev(FRAME_KEY), kFirst, tFirst, 120_000);
      log(`later visit: the frame changed ${redraw?.changedMs ?? '-'} ms and settled ${redraw?.settledMs ?? '-'} ms after the first frame`);
      await shot(chromeRun.cdp, page, 'later-visit-redrawn');
      check(boot.mode === 'snapshot' && early.turn === '270' && early.rotation === 1 && early.adb !== 'ready', `a phone saved turned is shown turned at once, before adb: ${JSON.stringify(early)}`);
      await until('adb', "window.vetroAndroid?.state().adb.state === 'ready'", 10 * 60_000);
      await until('the rotation source', 'window.vetroState.rotationWatch === true', 5 * 60_000);
      const started = await until('the source in the stats', 'window.vetroState.stats?.rotationStarted?.firstLineMs != null ? window.vetroState.stats.rotationStarted : null', 30_000);
      log(`later visit: source started ${JSON.stringify(started)}, rotation ${await ev('window.vetroState.rotation')}`);
      check(await ev('window.vetroState.rotation') === 1, 'the source confirms the saved rotation');
      await ev(`window.vetroAndroid.shell(${JSON.stringify(UNTURN)})`);
      await until('the page turned back', 'window.vetroState.rotation === 0', 3 * 60_000);
      await sleep(3000);
      check((await ev("document.documentElement.dataset.turn ?? ''")) === '', 'back upright');
      await shot(chromeRun.cdp, page, 'later-visit-back');
      log('later visit: shown turned at once, then followed back');
    } finally {
      await closeChrome(chromeRun.proc, chromeRun.cdp, profile);
    }
  }
});
