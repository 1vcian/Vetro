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
import { navGlyphs, navKeysDrawn } from './navkeys.mjs';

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
    log(`adb ready; the frame is ${fb.w}x${fb.h}`);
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
      if (rot === 0) await sh('wm fixed-to-user-rotation default; cmd window user-rotation lock 0; input keyevent KEYCODE_HOME');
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
      for (const [edge, rect] of Object.entries(edges(thick || 54))) {
        const runs = navGlyphs(data, fb.w, rect);
        found[edge] = { runs: runs.length, drawn: navKeysDrawn(runs, rect) };
      }
      const side = await pageSide();
      log(`rotation ${rot}: bar ${b ? b.join(',') : 'none'} (the guest's coordinates), keys found ${JSON.stringify(found)}; the page: ${JSON.stringify(side)}`);
      await shot(`rotation-${rot}`);
      return { bar: b, found, side };
    };

    for (const rot of [0, 1]) {
      const { bar, found, side } = await look(rot);
      check(bar !== null, `rotation ${rot}: the system has a navigation bar`);
      if (rot === 0) {
        check(found.bottom.drawn, `rotation 0: three keys along the bottom of the screen`);
        check(side.keys === 'system', `rotation 0: the page shows no keys of its own (${side.keys})`);
      } else {
        // Turned a quarter, the screen's side column is a row of the physical
        // frame (top or bottom); its left and right columns hold the status
        // bar, never looked at.
        check(bar[3] - bar[1] > bar[2] - bar[0], `rotation 1: the bar is a side column of the turned screen (${bar.join(',')})`);
        const system = found.top.drawn || found.bottom.drawn;
        log(`rotation 1: the system's keys along the side column: ${system ? 'drawn' : 'none (an empty bar)'}; the page's own: ${side.keys === 'page' ? 'shown' : 'hidden'}`);
        check(system !== (side.keys === 'page'), `rotation 1: exactly one set of keys (the system's ${system ? 'drawn' : 'not drawn'}, the page's ${side.keys === 'page' ? 'shown' : 'hidden'})`);
      }
    }
    await sh('wm fixed-to-user-rotation default; cmd window user-rotation free; input keyevent KEYCODE_HOME');
  } finally {
    await closeChrome(proc, cdp);
    srv?.close();
  }
});
