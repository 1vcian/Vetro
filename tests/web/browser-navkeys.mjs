#!/usr/bin/env node
// Android's own navigation keys on a landscape phone screen (ADR 0081, the
// Launcher3 patch in guest/aosp/patches/packages/apps/Launcher3): the
// ready-made phone of the profile is restored in Chrome, and uiautomator must
// find Launcher3's Back, Home and Recents buttons, shown (non-empty bounds),
// inside the system's navigation bar: along the bottom in rotation 0, along a
// side in rotation 1 (the user rotation, `cmd window user-rotation lock 1`).
// On image fc198d7 the light profile's bar is empty in both (the buttons are
// laid out for the other orientation): this test fails there.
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

const args = process.argv.slice(2);
const shots = args.includes('--shots') ? args[args.indexOf('--shots') + 1] : null;
const PROFILE = process.env.VETRO_NAVKEYS_PROFILE ?? 'light';
const KEYS = ['back', 'home', 'recent_apps'];
const t00 = Date.now();
const log = (s) => console.log(`[${((Date.now() - t00) / 1000).toFixed(0)} s] ${s}`);
const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));

/** Launcher3's nav buttons in a uiautomator dump: { back: [x1, y1, x2, y2], ... }. */
export function navButtons(xml) {
  const out = {};
  for (const m of xml.matchAll(/<node [^>]*?resource-id="com\.android\.launcher3:id\/(back|home|recent_apps)"[^>]*?bounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]"/g)) {
    const b = m.slice(2, 6).map(Number);
    if (b[2] > b[0] && b[3] > b[1]) out[m[1]] = b;
  }
  return out;
}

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

    /** The buttons and the bar's inset in rotation `rot`, read after the system settled. */
    const look = async (rot) => {
      await sh(`cmd window user-rotation lock ${rot}; input keyevent KEYCODE_HOME`);
      let buttons = {};
      for (let i = 0; i < 12 && Object.keys(buttons).length < KEYS.length; i++) {
        await sleep(10_000);
        buttons = navButtons(await sh('uiautomator dump /data/local/tmp/navkeys.xml >/dev/null 2>&1; cat /data/local/tmp/navkeys.xml'));
      }
      const bar = /InsetsSource[^\n]*navigationBars[^\n]*frame=\[(\d+),(\d+)\]\[(\d+),(\d+)\]/.exec(await sh('dumpsys window | grep -m1 "type=navigationBars"'));
      log(`rotation ${rot}: bar ${bar ? bar.slice(1).join(',') : 'none'}, buttons ${JSON.stringify(buttons)}`);
      await shot(`rotation-${rot}`);
      return { buttons, bar: bar ? bar.slice(1, 5).map(Number) : null };
    };
    const inside = (b, f) => b[0] >= f[0] && b[1] >= f[1] && b[2] <= f[2] && b[3] <= f[3];

    for (const rot of [0, 1]) {
      const { buttons, bar } = await look(rot);
      check(bar !== null, `rotation ${rot}: the system has a navigation bar`);
      for (const k of KEYS) {
        check(!!buttons[k], `rotation ${rot}: Launcher3's ${k} button is shown`);
        check(inside(buttons[k], bar), `rotation ${rot}: ${k} ${JSON.stringify(buttons[k])} inside the bar ${JSON.stringify(bar)}`);
      }
      // Along the bottom in rotation 0 (side by side), along a side in 1 (one above the other).
      const xs = KEYS.map((k) => buttons[k][0]);
      const ys = KEYS.map((k) => buttons[k][1]);
      const spread = (a) => Math.max(...a) - Math.min(...a);
      check(rot === 0 ? spread(xs) > spread(ys) : spread(ys) > spread(xs), `rotation ${rot}: the keys are laid out ${rot === 0 ? 'across' : 'down'} the bar`);
    }
    await sh('cmd window user-rotation free; input keyevent KEYCODE_HOME');
  } finally {
    await closeChrome(proc, cdp);
    srv?.close();
  }
});
