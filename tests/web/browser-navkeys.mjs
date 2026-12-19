#!/usr/bin/env node
// Android's own navigation keys on a landscape phone screen (ADR 0081, the
// Launcher3 patch in guest/aosp/patches/packages/apps/Launcher3): the
// ready-made phone of the profile is restored in Chrome, and the guest's own
// frame must show three keys (Back, Home, Recents: three light glyphs spread
// along the bar, tests/web/navkeys.mjs) in the system's navigation bar: along
// the bottom in rotation 0, and in rotation 1 (the user rotation, `cmd
// window user-rotation lock 1` with `wm fixed-to-user-rotation enabled` and
// Settings in front, since the launcher keeps its own orientation: the side
// column of the turned screen) along
// an edge of the physical frame, which the page turns. uiautomator is not
// used: its dump covers only the active window, not the bar's. On image
// fc198d7 the light profile's bar is empty: this test fails there.
//
// What the visitor must have, in both rotations: exactly one set of keys.
// Image c60d1ad draws its own on a naturally landscape phone (light) only
// while it is not turned; turned a quarter its side bar is still empty, and
// the page must then show its own keys (systemNavBar, web/app/rotation.mjs).
// So rotation 1 passes when either the system's keys are in the bar and the
// page shows none, or the bar is empty and the page shows its own; both or
// neither fails.
//
// Since image 160cb2d (ADR 0089) the ready-made profiles are tablet-light
// and phone-light, both drawing Android's own keys: on the tablet in its
// taskbar (with its apps, the keys at its end), on the phone in its bar.
// light has no ready-made phone there. On hosted runners:
// .github/workflows/phone-tests.yml, navkeys-tablet and navkeys-phone.
//
// Heavy (a phone in Chrome): on the build VM, through its queue, the phone
// from a mirror (tools/remote/README.md), e.g.
//   tools/remote/vm-run.sh --no-artifacts functional OWNER 30 -- tools/remote/with-app.sh --build \
//     sh -c 'VETRO_NAVKEYS_PROFILE=light node tests/web/browser-navkeys.mjs --shots $HOME/image-out/navkeys'
// with VETRO_APP_URL's manifest= naming the image under test. Outside a job
// it serves the app on port 8080 with the published image.
// SKIP without Chrome unless VETRO_REQUIRE_BROWSER=1.

import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { appMounts, serve } from '../../tools/web-serve.mjs';
import { check, Fail, run } from './lib.mjs';
import { closeChrome, findChrome, launch, openPage } from './chrome.mjs';
import { navGlyphs, navKeys } from './navkeys.mjs';
import { toPhysical, toShown } from '../../web/app/rotation.mjs';

const args = process.argv.slice(2);
const shots = args.includes('--shots') ? args[args.indexOf('--shots') + 1] : null;
const PROFILE = process.env.VETRO_NAVKEYS_PROFILE ?? 'light';
const KEYS = ['back', 'home', 'recent_apps'];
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
  if (shots) mkdirSync(shots, { recursive: true });
  const srv = process.env.VETRO_APP_URL ? null : await serve({ mounts: appMounts(), port: 8080 });
  const base = srv ? `${srv.url}/app/?cpus=1` : `${process.env.VETRO_APP_URL}&cpus=1`;
  const profile = mkdtempSync(join(tmpdir(), 'vetro-chrome-navkeys-'));
  const { proc, cdp } = await launch(chrome, profile, { webgl: true });
  try {
    const { page } = await openPage(cdp, `${base}&profile=${PROFILE}`);
    const ev = (e) => page.eval(e);
    const sh = async (cmd) => (await ev(`window.vetroAndroid.shell(${JSON.stringify(cmd)})`)).stdout ?? '';
    const until = (what, expr, ms) => page.waitFor(what, () => ev(expr).catch(() => null), ms);
    const shot = async (name) => {
      if (!shots) return;
      const c = await ev("document.getElementById('screen').toDataURL('image/png')");
      writeFileSync(join(shots, `${PROFILE}-${name}.png`), Buffer.from(c.split(',')[1], 'base64'));
    };
    const boot = await until('the restore', 'window.vetroState?.boot ?? null', 20 * 60_000);
    check(boot.mode === 'snapshot', `restored (${boot.mode})`);
    await until('adb', "window.vetroAndroid?.state().adb.state === 'ready'", 10 * 60_000);
    const fb = await ev("(() => { const c = document.getElementById('screen'); return { w: c.width, h: c.height }; })()");
    const density = Number((await sh('getprop ro.sf.lcd_density')).trim()) || 240;
    const swDp = Math.min(fb.w, fb.h) * 160 / density;
    const isTablet = swDp >= 600;
    log(`adb ready; the frame is ${fb.w}x${fb.h} (${Math.round(swDp)} dp, ${isTablet ? 'tablet' : 'phone'})`);
    log(`navigation mode ${(await sh('settings get secure navigation_mode')).trim()}`);
    // The page trusts the image's keys once its rotation source has spoken (the default, ADR 0081).
    await until('the rotation source', 'window.vetroState?.rotationWatch === true', 6 * 60_000);
    log('the rotation source runs');
    /** What the page shows: its own keys ('page') or none ('system'), and the rotation it has. */
    const pageSide = () => ev('({ keys: document.documentElement.dataset.keys ?? null, rotation: window.vetroState.rotation ?? 0 })');

    /** The frame's RGBA pixels (physical), read in the page. */
    const frame = () => ev(`(() => {
      const c = document.getElementById('screen');
      const o = new OffscreenCanvas(c.width, c.height);
      const g = o.getContext('2d');
      g.drawImage(c, 0, 0);
      return Array.from(g.getImageData(0, 0, c.width, c.height).data);
    })()`);
    /** The four edges of the physical frame, `t` pixels thick. */
    const edges = (t) => ({ bottom: [0, fb.h - t, fb.w, fb.h], top: [0, 0, fb.w, t], left: [0, 0, t, fb.h], right: [fb.w - t, 0, fb.w, fb.h] });
    const look = async (rot) => {
      // The launcher keeps its own orientation, so the turned case is
      // Settings with the display fixed to the user rotation (ADR 0081's way).
      // Settings in rotation 0 on every profile: its plain bar behind the keys. Over the home
      // screen's wallpaper (phone-light, image 160cb2d) a bubble in the bar read as a fourth glyph
      // (phone-tests run 50423763893).
      if (rot === 0) await sh('wm fixed-to-user-rotation default; cmd window user-rotation lock 0; am start -W -n com.android.settings/.Settings | tail -n 1');
      else await sh(`wm fixed-to-user-rotation enabled; cmd window user-rotation lock ${rot}; am start -W -n com.android.settings/.Settings | tail -n 1`);
      await until(`the page at rotation ${rot}`, `(window.vetroState.rotation ?? 0) === ${rot}`, 4 * 60_000);
      await sleep(15_000);
      const shown = (await sh('dumpsys window displays | grep -m1 -o "mRotation=[0-9]"')).trim();
      log(`rotation ${rot}: the display says ${shown}`);
      check(shown === `mRotation=${rot}`, `rotation ${rot}: the display turned (${shown})`);
      const bar = /InsetsSource[^\n]*navigationBars[^\n]*frame=\[(\d+),(\d+)\]\[(\d+),(\d+)\]/.exec(await sh('dumpsys window | grep -m1 "type=navigationBars"'));
      const b = bar ? bar.slice(1, 5).map(Number) : null;
      const thick = b ? Math.min(b[2] - b[0], b[3] - b[1]) : 0;
      const data = await frame();
      const found = {};
      // A tablet's taskbar also holds its apps: the keys are the three at one of its ends.
      const opts = isTablet ? { minSpread: 0.12, ends: 0.3 } : {};
      // On a tablet the keys are looked for in the bar and up to two bars' thickness inside it:
      // turned to portrait (rotation 1), tablet-light's taskbar draws its keys about 78 pixels
      // from the screen's edge, over the app, above its empty 56-pixel bar (image 160cb2d,
      // phone-tests run 50424768276). A phone's keys are in its bar.
      // Only along the edge where the system's bar is (its middle, from the guest's logical
      // coordinates to the physical frame): elsewhere the app's own content would pass for keys.
      const t = thick || 54;
      const inward = { bottom: [0, -1], top: [0, 1], left: [1, 0], right: [-1, 0] };
      let barEdge = null;
      if (b) {
        const [lw, lh] = rot % 2 ? [fb.h, fb.w] : [fb.w, fb.h];
        const [px, py] = toPhysical((b[0] + b[2]) / 2 / lw, (b[1] + b[3]) / 2 / lh, rot);
        barEdge = Object.entries({ left: px, right: 1 - px, top: py, bottom: 1 - py }).sort((p, q) => p[1] - q[1])[0][0];
      }
      for (const [edge, rect0] of Object.entries(edges(t))) {
        let best = null;
        for (let d = 0; d <= (isTablet && edge === barEdge ? 2 * t : 0); d += 8) {
          const [ix, iy] = inward[edge];
          const rect = [rect0[0] + ix * d, rect0[1] + iy * d, rect0[2] + ix * d, rect0[3] + iy * d];
          const runs = navGlyphs(data, fb.w, rect);
          const keys = navKeys(runs, rect, opts);
          if (keys !== null) { best = { runs: runs.length, drawn: true, spans: keys, rect, inside: d }; break; }
          if (d === 0) best = { runs: runs.length, drawn: false, spans: runs, rect, inside: 0 };
        }
        found[edge] = best;
      }
      const side = await pageSide();
      log(`rotation ${rot}: bar ${b ? b.join(',') : 'none'} (the guest's coordinates), on the ${barEdge ?? '?'} edge, keys found ${JSON.stringify(Object.fromEntries(Object.entries(found).map(([k, v]) => [k, { runs: v.runs, drawn: v.drawn, ...(v.drawn ? { insideBarEdge: v.inside } : {}) }])))}; the page: ${JSON.stringify(side)}`);
      await shot(`rotation-${rot}`);
      return { bar: b, found, side };
    };

    /** Clicks the middle drawn glyph (Home) in `edgeInfo` and checks Settings yields to the launcher. */
    const verifySystemHomeClick = async (rot, edgeName, edgeInfo) => {
      await sh('am start -W -n com.android.settings/.Settings | tail -n 1');
      await sleep(4000);
      const before = (await sh('dumpsys window | grep -m1 mCurrentFocus')).trim();
      check(before.includes('com.android.settings'), `rotation ${rot}: Settings in front before Home tap (${before})`);
      const mid = edgeInfo.spans[Math.floor(edgeInfo.spans.length / 2)];
      const pos = (mid.from + mid.to) / 2;
      const [x0, y0, x1, y1] = edgeInfo.rect;
      const horiz = (x1 - x0) >= (y1 - y0);
      const px = (horiz ? pos : (x0 + x1) / 2) / fb.w;
      const py = (horiz ? (y0 + y1) / 2 : pos) / fb.h;
      const [u, v] = toShown(px, py, rot);
      const box = await ev("(() => { const r = document.getElementById('screen-wrap').getBoundingClientRect(); return { x: r.left, y: r.top, w: r.width, h: r.height }; })()");
      const sx = box.x + u * box.w;
      const sy = box.y + v * box.h;
      await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: sx, y: sy, button: 'left', buttons: 1, clickCount: 1 }, page.s);
      await sleep(120);
      await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: sx, y: sy, button: 'left', buttons: 0, clickCount: 1 }, page.s);
      const after = await page.waitFor(`rotation ${rot}: Home tap on ${edgeName} returns to launcher`, async () => {
        const f = (await sh('dumpsys window | grep -m1 mCurrentFocus')).trim();
        return /launcher|Launcher/.test(f) ? f : null;
      }, 20_000).catch(async () => (await sh('dumpsys window | grep -m1 mCurrentFocus')).trim());
      log(`rotation ${rot}: clicked system Home on ${edgeName} (${Math.round(px * fb.w)}, ${Math.round(py * fb.h)}) -> ${after}`);
      check(/launcher|Launcher/.test(after), `rotation ${rot}: clicking system Home on ${edgeName} must leave Settings (got: ${after})`);
    };

    for (const rot of [0, 1]) {
      const { bar, found, side } = await look(rot);
      check(bar !== null, `rotation ${rot}: the system has a navigation bar`);
      if (rot === 0) {
        check(found.bottom.drawn, `rotation 0: three keys along the bottom of the screen`);
        if (side.keys === 'system') await verifySystemHomeClick(0, 'bottom', found.bottom);
      } else {
        // Turned a quarter: on phones the bar is a side column of the turned
        // screen (top/bottom of physical frame); on sw600dp tablets Taskbar
        // stays along the bottom of the turned screen (left/right of physical frame).
        const sysEdge = isTablet
          ? (found.left.drawn ? ['left', found.left] : found.right.drawn ? ['right', found.right] : null)
          : (found.top.drawn ? ['top', found.top] : found.bottom.drawn ? ['bottom', found.bottom] : null);
        if (!isTablet) {
          check(bar[3] - bar[1] > bar[2] - bar[0], `rotation 1: the bar is a side column of the turned screen (${bar.join(',')})`);
        } else {
          check(bar[2] - bar[0] > bar[3] - bar[1], `rotation 1: tablet taskbar stays along the bottom of the turned screen (${bar.join(',')})`);
        }
        const system = sysEdge !== null;
        log(`rotation 1: the system's keys: ${system ? `drawn (${sysEdge[0]})` : 'none (an empty bar)'}; the page's own: ${side.keys === 'page' ? 'shown' : 'hidden'}`);
        check(system !== (side.keys === 'page'), `rotation 1: exactly one set of keys (the system's ${system ? 'drawn' : 'not drawn'}, the page's ${side.keys === 'page' ? 'shown' : 'hidden'})`);
        if (system) await verifySystemHomeClick(1, sysEdge[0], sysEdge[1]);
      }
    }
    await sh('wm fixed-to-user-rotation default; cmd window user-rotation free; input keyevent KEYCODE_HOME');
  } finally {
    await closeChrome(proc, cdp, profile);
    srv?.close();
  }
});
