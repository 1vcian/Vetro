#!/usr/bin/env node
// Screen rotation on by default (ADR 0081, "The default"), on pages that do
// not expect it, in Chrome with the real phone:
// 1. an embedding host that ignores `vetro:screen`: its 360 x 680 frame
//    keeps its size, the turned screen is shown whole inside it (smaller,
//    centred, never cropped); a screenshot of what its visitor sees;
// 2. a phone saved turned and restored on a later visit (the same Chrome
//    profile, the main page, the tablet-light profile): the page shows it turned at
//    once, before adb, and the source then confirms it and follows it back.
// The display is turned with the user rotation (Settings in front, fixed to
// the user rotation), as tests/web/browser-rotation.mjs does. Upright is
// judged from the picture itself: a screenshot of the screen as shown (at
// the turn, 250 ms and 2 s after it, both ways; a later visit's first
// frame) against the guest's own screenshot (`screencap`, in the display's
// logical orientation), UPRIGHT_MIN.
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
/** Back to the natural rotation with Settings still in front (the same content as the reference). */
const BACK = 'wm user-rotation lock 0';
/**
 * A picture shown upright: its correlation with the guest's own screenshot
 * (`screencap`, in the display's logical orientation, i.e. as the user must
 * see it), both reduced to 32 x 32 grey, at least this. Calibrated on job
 * 00112's pictures: an upright Settings against another upright one 0.98-1.0,
 * the old frame shown sideways 0.06-0.29.
 */
const UPRIGHT_MIN = 0.7;
/**
 * The longest a new frame may be on the screen in the old box before the page turns (guest ms):
 * the rule turns SHOWN_GRACE_GUEST_MS (250) after the guest's `shown` line when no frame follows
 * it, and the line itself travels through adb after the frame was presented; 1000 leaves 750 for
 * that trip. At the guest's real-time speed that is under a second; on the build VM's slowed
 * guest (0.2 x real time in these runs) about five seconds of real time.
 */
const NEW_AHEAD_MAX_GUEST_MS = 1000;

/**
 * Pearson correlation of two equal-length arrays, over the indices where
 * neither is null (cells covered by the page's own keys, see shownGrey).
 */
function corr(a0, b0) {
  const keep = a0.map((x, i) => x !== null && b0[i] !== null);
  const a = a0.filter((_, i) => keep[i]);
  const b = b0.filter((_, i) => keep[i]);
  const n = a.length;
  const ma = a.reduce((s, x) => s + x, 0) / n;
  const mb = b.reduce((s, x) => s + x, 0) / n;
  let ab = 0, aa = 0, bb = 0;
  for (let i = 0; i < n; i++) {
    ab += (a[i] - ma) * (b[i] - mb);
    aa += (a[i] - ma) ** 2;
    bb += (b[i] - mb) ** 2;
  }
  return aa && bb ? ab / Math.sqrt(aa * bb) : 0;
}

/**
 * A PNG (base64) as a 32 x 32 grey thumbnail, decoded in the page `page`:
 * every cell is the mean of all the pixels it covers. (Not
 * drawImage(bmp, 0, 0, 32, 32): the canvas samples a few pixels per cell, so
 * thin text on a flat ground aliases, differently for a 960-pixel and a
 * 360-pixel copy of the same picture: the same Settings screen scored 0.62
 * against itself that way, 0.99 this way.)
 */
const grey32 = (page, b64) => page.eval(`(async () => {
  const bin = atob(${JSON.stringify(b64)}); const u = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
  const bmp = await createImageBitmap(new Blob([u], { type: 'image/png' }));
  const w = bmp.width, h = bmp.height;
  const g = new OffscreenCanvas(w, h).getContext('2d'); g.drawImage(bmp, 0, 0);
  const d = g.getImageData(0, 0, w, h).data; const sum = new Float64Array(1024); const n = new Uint32Array(1024);
  for (let y = 0; y < h; y++) {
    const row = Math.min(31, Math.floor((y * 32) / h)) * 32;
    for (let x = 0; x < w; x++) { const i = (y * w + x) * 4; const c = row + Math.min(31, Math.floor((x * 32) / w)); sum[c] += d[i] + d[i + 1] + d[i + 2]; n[c]++; }
  }
  return Array.from(sum, (v, i) => Math.round(v / (3 * Math.max(1, n[i])))); })()`);

/**
 * The screen as the visitor sees it: a screenshot of `rect` ({ x, y, width,
 * height } in the page), grey 32 x 32, with null in every cell that one of
 * `keys` (rects in the page) covers. Those are the page's own hardware keys
 * drawn over the screen's edge on an embedded phone (`#embed-hw`, ADR 0089:
 * the right edge upright, the top edge turned): not the guest's picture, so
 * not part of judging it upright. Without the mask, Settings turned (a light,
 * flat picture) scored 0.66 against its own screencap with the three dark
 * keys over its status bar (phone-tests runs 50377979956 and 50423421678);
 * with the mask and whole pixels, 0.95 on run 50423421678's pictures.
 */
async function shownGrey(cdp, page, box, keys = []) {
  // Whole pixels inside the box: phone-light turned in the 360-pixel frame is 360 x 202.5, and a
  // clip of 203 rows took a row of the black around it into the bottom cells (-42 grey in each).
  const x = Math.ceil(box.x), y = Math.ceil(box.y);
  const rect = { x, y, width: Math.floor(box.x + box.width) - x, height: Math.floor(box.y + box.height) - y };
  const png = await cdp.send('Page.captureScreenshot', { format: 'png', clip: { ...rect, scale: 1 } }, page.s);
  const grey = await grey32(page, png.data);
  const M = 2;
  return grey.map((v, i) => {
    const [cx, cy] = [i % 32, Math.floor(i / 32)];
    const x0 = rect.x + (cx * rect.width) / 32, x1 = rect.x + ((cx + 1) * rect.width) / 32;
    const y0 = rect.y + (cy * rect.height) / 32, y1 = rect.y + ((cy + 1) * rect.height) / 32;
    return keys.some((k) => x0 < k.x + k.width + M && x1 > k.x - M && y0 < k.y + k.height + M && y1 > k.y - M) ? null : v;
  });
}

/**
 * The page's own hardware keys (`#embed-hw .embed-hw-btn`) as rects in the
 * window of `doc` (a JS expression for the phone's document), offset by
 * `[dx, dy]`; only those shown.
 */
const KEY_RECTS = (doc) => `Array.from(${doc}.querySelectorAll('#embed-hw .embed-hw-btn')).map((b) => b.getBoundingClientRect())
  .filter((r) => r.width > 0 && r.height > 0).map((r) => ({ x: r.left, y: r.top, width: r.width, height: r.height }))`;

/** The guest's own picture (`screencap`, upright as the user must see it), grey 32 x 32, and its size. */
async function guestGrey(page, shell) {
  const r = await shell('screencap -p | base64 | tr -d "\\n"');
  const b64 = String(r?.stdout ?? r).trim();
  const size = await page.eval(`(async () => { const bin = atob(${JSON.stringify(b64)}); return [bin.charCodeAt(16) * 2 ** 24 + bin.charCodeAt(17) * 2 ** 16 + bin.charCodeAt(18) * 256 + bin.charCodeAt(19), bin.charCodeAt(20) * 2 ** 24 + bin.charCodeAt(21) * 2 ** 16 + bin.charCodeAt(22) * 256 + bin.charCodeAt(23)]; })()`);
  return { grey: await grey32(page, b64), size, b64 };
}
/**
 * The canvas's colours on a 16 x 16 grid, as one string (in the window that
 * runs the phone). Read again only after the page drew a new frame
 * (`vetroState.gpu.frames`), from a 64 x 64 copy: canvas reads follow
 * frames, not a timer (tools/remote/README.md, "Reading the screen during a
 * measurement").
 */
const FRAME_KEY = `(() => { const c = document.getElementById('screen'); if (!c.width) return null;
  const f = window.vetroState.gpu?.frames; const memo = window.__frameKey;
  if (f !== undefined && memo && memo.f === f) return memo.k;
  const g = new OffscreenCanvas(64, 64).getContext('2d'); g.imageSmoothingEnabled = false; g.drawImage(c, 0, 0, 64, 64);
  const d = g.getImageData(0, 0, 64, 64).data; const k = [];
  for (let y = 0; y < 16; y++) for (let x = 0; x < 16; x++) { const i = ((y * 4 + 2) * 64 + x * 4 + 2) * 4; k.push(d[i], d[i + 1], d[i + 2]); }
  window.__frameKey = { f, k: k.join(',') }; return window.__frameKey.k; })()`;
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
      /**
       * Watches the turn to `want` (data-turn) every 250 ms after `cmd`: the
       * page must never show the frame from before the turn turned (or the
       * turned frame unturned, going back): the frame drawn when the page's
       * turn changed must be a new one. A screenshot when the turn changes
       * and 2 s later. Fails if the frame last seen before the change is
       * still on the screen 500 ms or more after it (two samples).
       */
      /** The phone's screen box in the host page (the frame's offset plus the box inside it). */
      const screenRect = () => page.eval(`(() => { const f = document.getElementById('f'); const r = f.getBoundingClientRect();
        const w = f.contentDocument.getElementById('screen-wrap').getBoundingClientRect();
        return { x: r.left + w.left, y: r.top + w.top, width: w.width, height: w.height }; })()`);
      /** The embedded page's hardware keys in the host page. */
      const keyRects = () => page.eval(`(() => { const f = document.getElementById('f'); const r = f.getBoundingClientRect();
        return ${KEY_RECTS('f.contentDocument')}.map((k) => ({ ...k, x: k.x + r.left, y: k.y + r.top })); })()`);
      /** The phone's screen as shown, without the page's keys over it. */
      const shownNow = async () => shownGrey(cdp, page, await screenRect(), await keyRects());
      const watchTurn = async (cmd, want, name) => {
        await sh(cmd);
        const t0 = Date.now();
        let lastKey = null;
        let turnedAt = null;
        let stale = 0;
        let worstStale = 0;
        // The pictures the visitor saw: at the turn, 250 ms and 2 s after it.
        const seen = {};
        // Every sample around the turn (ms after the command, the page's turn, its frame count and
        // a short name for the frame's key), to tell an old frame shown turned from a new one shown
        // before the page turned.
        const samples = [];
        const raw = [];
        const names = new Map();
        while (Date.now() - t0 < 3 * 60_000) {
          const q = await fw(`({ turn: document.documentElement.dataset.turn ?? '', key: ${FRAME_KEY}, frames: window.vetroState.gpu?.frames ?? null, guestMs: Math.round((window.vetroState.stats?.guestSecs ?? 0) * 1000) })`).catch(() => null);
          if (q) {
            if (!names.has(q.key)) names.set(q.key, String.fromCharCode(65 + (names.size % 26)));
            samples.push(`${Date.now() - t0}:${q.turn || '0'}:${q.frames}:${names.get(q.key)}:${q.guestMs}`);
            raw.push({ turn: q.turn, key: q.key, guestMs: q.guestMs });
            if (turnedAt === null && q.turn === want) {
              turnedAt = Date.now();
              seen['at the turn'] = await shownNow();
              await shot(cdp, page, `${name}-at-turn`);
              await sleep(Math.max(0, turnedAt + 250 - Date.now()));
              seen['250 ms after'] = await shownNow();
              await shot(cdp, page, `${name}-250ms`);
            }
            if (turnedAt === null) lastKey = q.key;
            else {
              stale = q.key === lastKey ? stale + 1 : 0;
              worstStale = Math.max(worstStale, stale);
              if (Date.now() - turnedAt >= 2000) break;
            }
          }
          await sleep(250);
        }
        seen['2 s after'] = await shownNow();
        await shot(cdp, page, `${name}-2s`);
        log(`embedded, ${name}: samples (ms after the command:turn:frames:frame:guest ms) ${samples.slice(-40).join(' ')}`);
        // The guest's own picture once settled, the reference for upright.
        await sleep(8000);
        const ref = await guestGrey(page, sh);
        // The same moment as the reference: what the page shows once the turn has settled, and both
        // pictures kept, so that a low score at the turn can be told apart (system bars drawn late,
        // against a picture shown the wrong way).
        const settled = await shownNow();
        log(`embedded, ${name}: the page's keys over the screen ${JSON.stringify(await keyRects())}, ${settled.filter((v) => v === null).length} of 1024 cells left out`);
        await shot(cdp, page, `${name}-settled`);
        if (shots) {
          const rect = await screenRect();
          const clip = await cdp.send('Page.captureScreenshot', { format: 'png', clip: { ...rect, scale: 1 } }, page.s);
          writeFileSync(join(shots, `${name}-settled-clip.png`), Buffer.from(clip.data, 'base64'));
          writeFileSync(join(shots, `${name}-screencap.png`), Buffer.from(ref.b64, 'base64'));
          log(`embedded, ${name}: the compared box in the host page ${JSON.stringify(rect)}`);
        }
        const scores = Object.fromEntries(Object.entries(seen).map(([k, g]) => [k, +corr(g, ref.grey).toFixed(3)]));
        const settledScore = +corr(settled, ref.grey).toFixed(3);
        log(`embedded, ${name}: the shown pictures against the guest's own (screencap ${ref.size.join('x')}): ${JSON.stringify(scores)}; settled (with the reference): ${settledScore}`);
        for (const [k, c] of Object.entries(scores)) check(c >= UPRIGHT_MIN, `${name}: the picture ${k} is upright (correlation ${c} with the guest's own picture, at least ${UPRIGHT_MIN}; settled ${settledScore})`);
        const turns = await fw('JSON.stringify((window.vetroState.turns ?? []).slice(-2))');
        log(`embedded, ${name}: the page turned ${turnedAt === null ? 'never' : `${turnedAt - t0} ms after the command`}; the old frame shown turned in ${worstStale} sample(s) in a row; the Worker's turns ${turns}`);
        check(turnedAt !== null, `${name}: the page turned to '${want}'`);
        // The same frame before and after the page turned (two samples or more) is one of two cases:
        // - the old frame shown turned (the defect of job 00112): the picture at the turn is not
        //   upright, and the checks above fail;
        // - the new frame already on the screen before the page turned (job 00180: at the turn
        //   0.985 against the guest's own picture, 7 samples alike): the turned frame reached the page
        //   before the guest's `shown` line did, and the page waited SHOWN_GRACE_GUEST_MS more for a
        //   frame that a still screen does not send. Then the visitor saw the new frame in the old
        //   box for the time measured here (guest ms, from the page's guest clock), which the rule
        //   bounds by the line's trip through adb plus the grace.
        const ti = raw.findIndex((r) => r.turn === want);
        let aheadGuestMs = 0;
        if (worstStale >= 2 && ti > 0) {
          let i = ti;
          while (i > 0 && raw[i - 1].key === raw[ti].key && raw[i - 1].turn !== want) i--;
          aheadGuestMs = raw[ti].guestMs - raw[i].guestMs;
        }
        if (worstStale >= 2) log(`embedded, ${name}: the frame at the turn was on the screen ${aheadGuestMs} guest ms before the page turned (the new frame in the old box)`);
        check(worstStale < 2 || (scores['at the turn'] >= UPRIGHT_MIN && aheadGuestMs <= NEW_AHEAD_MAX_GUEST_MS),
          `${name}: the same frame before and after the turn (${worstStale} samples): ${scores['at the turn'] >= UPRIGHT_MIN ? `the new frame shown in the old box for ${aheadGuestMs} guest ms (at most ${NEW_AHEAD_MAX_GUEST_MS})` : 'the old frame shown turned'}`);
      };
      try {
        await watchTurn(TURN, '270', 'host-turn');
        await until('the frame turned', 'window.vetroState.rotation === 1', 3 * 60_000);
        const after = await box();
        log(`embedded: upright ${JSON.stringify(before)}; turned ${JSON.stringify(after)}`);
        await shot(cdp, page, 'host-turned');
        const [x, y, w, h] = after.screen;
        check(after.frame[0] === 360 && after.frame[1] === 680, `the host's frame keeps its size: ${after.frame}`);
        check(after.turn === '270' && w > h && x >= -1 && y >= -1 && x + w <= 361 && y + h <= 681, `the turned screen whole inside the frame: ${JSON.stringify(after)}`);
        await watchTurn(BACK, '', 'host-back');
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
    // The landscape profile with a ready-made phone on the default image:
    // tablet-light since ADR 0089 (light, the one this was written for, has
    // none on image 160cb2d). VETRO_ROTATE_PAGES_PROFILE for another.
    const url = `${base}&profile=${process.env.VETRO_ROTATE_PAGES_PROFILE ?? 'tablet-light'}`;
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
      await closeChrome(chromeRun.proc, chromeRun.cdp);
      // The later visit: the same profile, the saved phone restored.
      chromeRun = await launch(chrome, profile, { webgl: true });
      ({ page } = await openPage(chromeRun.cdp, url));
      // A window tall enough for the turned tablet: tablet-light turned is 600 x 960 and the page
      // shows it 960 pixels tall under its header; in the 1400 x 1000 window its lower part was
      // outside the window, and the screenshot of the box held the visible part only (0.366
      // against the guest's own picture although the frame shown was upright, phone-tests run
      // 50424768276).
      await chromeRun.cdp.send('Emulation.setDeviceMetricsOverride', { width: 1400, height: 1400, deviceScaleFactor: 1, mobile: false }, page.s);
      ev = (e) => page.eval(e);
      until = (what, expr, ms) => page.waitFor(what, () => ev(expr).catch(() => null), ms);
      const boot = await until('the restore of the saved phone', 'window.vetroState?.boot ?? null', 20 * 60_000);
      const early = await until('the first frame', `window.vetroState.firstFrame ? { turn: document.documentElement.dataset.turn ?? '', rotation: window.vetroState.rotation, adb: window.vetroAndroid.state().adb.state } : null`, 120_000);
      log(`later visit: ${boot.mode}, at the first frame ${JSON.stringify(early)}`);
      const mainRect = () => ev("(() => { const w = document.getElementById('screen-wrap').getBoundingClientRect(); return { x: w.left, y: w.top, width: w.width, height: w.height }; })()");
      const firstRect = await mainRect();
      const view = await ev('[innerWidth, innerHeight]');
      log(`later visit: the screen's box ${JSON.stringify(firstRect)} in a ${view.join(' x ')} window`);
      check(firstRect.y + firstRect.height <= view[1] + 1 && firstRect.x + firstRect.width <= view[0] + 1, 'later visit: the screen whole inside the window (what a screenshot can show)');
      const firstSeen = await shownGrey(chromeRun.cdp, page, firstRect, await ev(KEY_RECTS('document')));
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
      // The first frame shown was upright: against the guest's own picture now (Settings, unchanged).
      const ref = await guestGrey(page, sh);
      const c = +corr(firstSeen, ref.grey).toFixed(3);
      log(`later visit: the first frame shown against the guest's own picture (screencap ${ref.size.join('x')}): ${c}`);
      check(c >= UPRIGHT_MIN, `later visit: the first frame shown is upright (correlation ${c}, at least ${UPRIGHT_MIN})`);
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
