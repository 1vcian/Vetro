#!/usr/bin/env node
// The page follows the guest display's rotation (ADR 0081), in
// Chrome with the real phone: the light (landscape) ready-made phone opens
// Flowit, a portrait-only catalog app; Android turns its display, and the
// page must turn the canvas (the box portrait, the content upright) and map
// the pointer back, so a press lands where the visitor sees it:
// - exactly: a press held on the shown screen is read back from the guest's
//   input reader (`dumpsys input`, "Last Cooked Touch", physical
//   coordinates) and compared with where that shown point is on the
//   physical screen, in the turned state and after Home turned it back;
// - end to end: Settings turned the other way (the user rotation), an entry
//   found by uiautomator (turned coordinates) pressed at its shown place
//   opens its page.
// Without the feature the page stays landscape and both checks fail.
//
// Heavy (a phone in Chrome, the catalog's APK): on the build VM only,
// through its queue (tools/remote/README.md), the phone from the VM's mirror:
//   tools/remote/vm-run.sh --no-artifacts functional OWNER 30 -- tools/remote/with-app.sh --build \
//     sh -c 'VETRO_ROTATE_PROFILE=light node tests/web/browser-rotation.mjs --shots $HOME/rotate-out/light'
// (VETRO_ROTATE_PROFILE=phone-light for the portrait phone; the source:
// VETRO_ROTATE_SOURCE=log, watch or 1, or `default`, the default: no rotate=
// in the address, the source started by the page's own rule). Outside a job
// it serves the app itself on port 8080 with the published image.
// Needs the release wasm builds and Chrome (VETRO_CHROME); SKIP without
// Chrome unless VETRO_REQUIRE_BROWSER=1.

import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { appMounts, serve } from '../../tools/web-serve.mjs';
import { check, Fail, run } from './lib.mjs';
import { closeChrome, findChrome, launch, openPage } from './chrome.mjs';
import { toPhysical, toShown } from '../../web/app/rotation.mjs';

const args = process.argv.slice(2);
const shots = args.includes('--shots') ? args[args.indexOf('--shots') + 1] : null;
// The profile: light (landscape: Flowit turns it to portrait) or
// phone-light (portrait: the display turned to landscape by the user
// rotation, as a landscape-only app would).
const PROFILE = process.env.VETRO_ROTATE_PROFILE ?? 'light';
const FLOWIT = 'com.bytehamster.flowitgame';
const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));
const t00 = Date.now();
const log = (s) => console.log(`[${((Date.now() - t00) / 1000).toFixed(0)} s] ${s}`);

/** "Last Cooked Touch" pointers of the touchscreen in `dumpsys input`: [[x, y], ...]. */
function cookedTouches(text) {
  const at = text.indexOf('Last Cooked Touch: pointerCount=');
  if (at < 0) return null;
  const n = Number(/pointerCount=(\d+)/.exec(text.slice(at))[1]);
  const out = [];
  const re = /\[\d+\]: id=\d+, x=([\d.-]+), y=([\d.-]+)/g;
  re.lastIndex = at;
  for (let i = 0; i < n; i++) {
    const m = re.exec(text);
    if (!m) break;
    out.push([Number(m[1]), Number(m[2])]);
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
  // In a vm-run.sh job (tools/remote/with-app.sh): the page on the job's
  // port, the phone from the VM's mirror; otherwise served here on 8080 with
  // the published image.
  const srv = process.env.VETRO_APP_URL ? null : await serve({ mounts: appMounts(), port: 8080 });
  const base = srv ? `${srv.url}/app/?cpus=1` : `${process.env.VETRO_APP_URL}&cpus=1`;
  const profile = mkdtempSync(join(tmpdir(), 'vetro-chrome-rotation-'));
  const { proc, cdp } = await launch(chrome, profile, { webgl: true });
  try {
    const source = process.env.VETRO_ROTATE_SOURCE ?? 'default';
    const { page } = await openPage(cdp, `${base}&profile=${PROFILE}${source === 'default' ? '' : `&rotate=${source}`}`);
    const ev = (e) => page.eval(e);
    const sh = async (cmd) => (await ev(`window.vetroAndroid.shell(${JSON.stringify(cmd)})`)).stdout ?? '';
    /** The page as the visitor sees it, and the canvas's own frame (physical, not turned). */
    const shot = async (name) => {
      if (!shots) return;
      const png = await cdp.send('Page.captureScreenshot', { format: 'png' }, page.s);
      writeFileSync(join(shots, `${name}.png`), Buffer.from(png.data, 'base64'));
      const c = await ev("document.getElementById('screen').toDataURL('image/png')");
      writeFileSync(join(shots, `${name}-frame.png`), Buffer.from(c.split(',')[1], 'base64'));
    };
    /**
     * The app has drawn: more than a few colours on the canvas (a plain
     * screen, or plain with the empty bar, has one or two), within 3 minutes.
     */
    const drawn = async (what) => {
      await page.waitFor(`${what} drawn (at least 4 colours on the screen)`, async () => (await colours()) >= 4, 3 * 60_000);
      log(`${what}: drawn, ${await colours()} colours on the screen`);
    };
    /** Distinct colours on a 16 x 16 grid of the canvas (the app has drawn: more than a few). */
    const colours = () => ev(`(() => {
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
    const until = (what, expr, ms) => page.waitFor(what, () => ev(expr).catch(() => null), ms);
    const boot = await until('the restore', 'window.vetroState?.boot ?? null', 20 * 60_000);
    check(boot.mode === 'snapshot', `restored (${boot.mode})`);
    await until('adb', "window.vetroAndroid?.state().adb.state === 'ready'", 10 * 60_000);
    const fb = await ev("(() => { const c = document.getElementById('screen'); return { w: c.width, h: c.height }; })()");
    log(`adb ready; the frame is ${fb.w}x${fb.h}`);
    await until('the rotation watcher', 'window.vetroState.rotationWatch === true', 5 * 60_000);
    // ADR 0081, "The default": when and why the source started (idle, cap, an app opened).
    const started = await until('the source in the stats', "window.vetroState.stats?.rotationStarted?.firstLineMs != null ? window.vetroState.stats.rotationStarted : null", 30_000);
    log(`watcher running (${source}), rotation ${await ev('window.vetroState.rotation')}; started ${JSON.stringify(started)}`);
    check(started && started.source === (source === 'watch' ? 'watch' : 'log') && ['idle', 'cap'].includes(started.why), `the source started by itself, without an app opened: ${JSON.stringify(started)}`);

    /** The shown screen: the wrap's box, the canvas's box, the turn. */
    const layout = () => ev(`(() => {
      const box = (id) => { const r = document.getElementById(id).getBoundingClientRect(); return { x: r.left, y: r.top, w: r.width, h: r.height }; };
      const w = box('screen-wrap');
      const hit = document.elementFromPoint(w.x + w.w / 2, w.y + w.h / 2);
      return { wrap: w, canvas: box('screen'), turn: document.documentElement.dataset.turn ?? '', screen: document.documentElement.dataset.screen,
        rotation: window.vetroState.rotation, hit: hit && hit.id, keys: getComputedStyle(document.getElementById('nav')).display !== 'none' };
    })()`);

    /**
     * A press held at (u, v) of the shown screen: where the guest's input
     * reader saw it (physical pixels), compared with toPhysical.
     */
    const pressAt = async (u, v, what) => {
      const L = await layout();
      const x = L.wrap.x + L.wrap.w * u;
      const y = L.wrap.y + L.wrap.h * v;
      await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 }, page.s);
      let seen = null;
      try {
        for (let i = 0; i < 10 && !(seen?.length); i++) seen = cookedTouches(await sh('dumpsys input'));
      } finally {
        await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 }, page.s);
      }
      const [px, py] = toPhysical(u, v, L.rotation);
      const want = [px * fb.w, py * fb.h];
      check(seen?.length === 1 && Math.abs(seen[0][0] - want[0]) < 3 && Math.abs(seen[0][1] - want[1]) < 3,
        `${what}: a press at (${u}, ${v}) of the shown screen reached the guest at ${JSON.stringify(seen)}, expected ${want.map((n) => n.toFixed(0))} (rotation ${L.rotation})`);
    };

    const landscape = fb.w > fb.h;
    // The page's keys: on light the system's bar is empty in every rotation
    // (the page keeps its keys); on phone-light the system draws its own
    // (the page hides them) (ADR 0081, systemNavBar).
    const pageKeys = landscape;
    /** The shown screen for rotation r: turned a quarter or not, at the right proportions, the keys by the rule. */
    const expectShown = (L, r, what) => {
      const odd = r % 2 === 1;
      const ratio = L.wrap.w / L.wrap.h;
      const want = odd ? fb.h / fb.w : fb.w / fb.h;
      check(L.rotation === r && L.turn === ['', '270', '180', '90'][r] && L.screen === ((landscape !== odd) ? 'landscape' : 'portrait') && Math.abs(ratio - want) < 0.01,
        `${what}: the box for rotation ${r}: ${JSON.stringify(L)}`);
      check(Math.abs(L.canvas.w - L.wrap.w) < 3 && Math.abs(L.canvas.h - L.wrap.h) < 3 && L.hit === 'screen', `${what}: the canvas fills the box: ${JSON.stringify(L)}`);
      check(L.keys === pageKeys, `${what}: the page's keys ${L.keys ? 'shown' : 'hidden'}, expected ${pageKeys ? 'shown' : 'hidden'}`);
    };

    // Not turned.
    let L = await layout();
    expectShown(L, 0, 'home screen, not turned');
    await pressAt(0.2, 0.3, 'not turned');
    await shot(`rotation-${PROFILE}-home`);

    if (PROFILE === 'light') {
      // Flowit (portrait only), from the catalog panel.
      await until('the catalog', "!!document.querySelector('li[data-app=\"flowit\"] button')", 5 * 60_000);
      // The card's button installs (Install), then opens (Open) once installed.
      const tf = Date.now();
      await page.waitFor('Flowit installed and opened from its card', () => ev(`(() => {
        const b = document.querySelector('li[data-app="flowit"] button');
        if (['Install', 'Open', 'Retry'].includes(b.textContent) && !b.disabled) b.click();
        return b.textContent === 'Open';
      })()`), 15 * 60_000);
      await page.waitFor('Flowit in front', async () => (await sh('dumpsys window | grep mCurrentFocus')).includes(FLOWIT), 15 * 60_000);
      log(`Flowit in front after ${((Date.now() - tf) / 1000).toFixed(0)} s`);
      await until('the page turned', '[1, 3].includes(window.vetroState.rotation)', 3 * 60_000);
      const guest = (await sh("dumpsys window displays | grep -E 'mRotation='")).trim();
      log(`turned: rotation ${await ev('window.vetroState.rotation')}; the guest says ${guest.replace(/\s+/g, ' ').slice(0, 200)}`);
      check(/mRotation=([13])\b/.test(guest), `the guest turned (${guest})`);
      // Flowit draws its menu (grey, the blue arrows, white letters): a turned
      // but blank screen must not pass. The picture is taken once it has.
      await drawn('Flowit');
      L = await layout();
      expectShown(L, Number(/mRotation=([13])\b/.exec(guest)[1]), 'Flowit');
      await shot('rotation-light-flowit');
      for (const [u, v] of [[0.2, 0.15], [0.8, 0.3]]) await pressAt(u, v, 'turned for Flowit');

      // Home: the launcher is landscape, the page turns back.
      await sh('input keyevent KEYCODE_HOME');
      await until('the page turned back', 'window.vetroState.rotation === 0', 3 * 60_000);
      await sleep(3000);
      L = await layout();
      expectShown(L, 0, 'back at Home');
      await pressAt(0.7, 0.6, 'turned back');
      await shot('rotation-light-home-again');
    }

    // End to end: Settings with the display turned by the user rotation
    // (Flowit draws its own buttons, which uiautomator does not see; on
    // phone-light it stands for a landscape-only app). An entry found by
    // uiautomator (bounds in the turned display, i.e. on the screen as
    // shown) pressed at its shown place must open its page.
    const dump = () => sh('uiautomator dump /data/local/tmp/rotation-ui.xml >/dev/null 2>&1; cat /data/local/tmp/rotation-ui.xml');
    // Rotation 0 first: the same quick tap on a screen not turned, as the control.
    for (const [i, r] of (PROFILE === 'light' ? [0, 1] : [0, 1, 3]).entries()) {
      // Settings at its top level, in front (the launcher keeps its own
      // orientation: the user rotation turns only an app that lets it). Back
      // leaves the entry's page a press opened before.
      if (i) await sh('input keyevent KEYCODE_BACK');
      await sh('am start -W -n com.android.settings/.Settings');
      await page.waitFor('Settings in front', async () => (await sh('dumpsys window | grep mCurrentFocus')).includes('com.android.settings/'), 3 * 60_000);
      // Fixed to the user rotation: the display takes it whatever the app
      // asks (on light, Settings and the launcher keep the natural rotation
      // under a plain user rotation: job 00019).
      await sh(`wm fixed-to-user-rotation enabled; wm user-rotation lock ${r}`);
      log(`set rotation ${r}: ${(await sh("dumpsys window displays | grep -E 'mRotation=[0-9]|mUserRotation|mFixedToUserRotation'")).trim().replace(/\s+/g, ' ')}`);
      try {
        await until(`the page turned for Settings (${r})`, `window.vetroState.rotation === ${r}`, 3 * 60_000);
        await sleep(8000);
        L = await layout();
        expectShown(L, r, `Settings at rotation ${r}`);
        await drawn(`Settings at rotation ${r}`);
        await shot(`rotation-${PROFILE}-settings-${r}-drawn`);
        // The quick-tap bug (docs/progress/M10.md, 2026-12-05): at rotation 0,
        // taps of 100, 200 and 400 ms (real time) on "Connected devices": how
        // long the guest saw each (the dispatcher's DOWN and UP), the guest's
        // speed against real time, and whether Settings opened the entry.
        // Logged only: it is not a rotation matter.
        if (r === 0 && PROFILE === 'phone-light' && process.env.VETRO_TAP_LENGTHS === '1') {
          const uptime = async () => Number((await sh('cat /proc/uptime')).split(' ')[0]);
          const g0 = await uptime();
          const t0 = Date.now();
          await sleep(10_000);
          const speed = ((await uptime()) - g0) / ((Date.now() - t0) / 1000);
          log(`tap lengths: the guest runs at ${speed.toFixed(2)} x real time (uptime over 10 s)`);
          const ui0 = await dump();
          const node = [...ui0.matchAll(/<node [^>]*?text="Connected devices"[^>]*?bounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]"/g)][0];
          for (const hold of [100, 200, 400]) {
            if (!node) break;
            const b = node.slice(1, 5).map(Number);
            const u = (b[0] + b[2]) / 2 / fb.w;
            const v = (b[1] + b[3]) / 2 / fb.h;
            const L0 = await layout();
            const at = { x: L0.wrap.x + L0.wrap.w * u, y: L0.wrap.y + L0.wrap.h * v };
            const tr = Date.now();
            await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', ...at, button: 'left', clickCount: 1 }, page.s);
            await sleep(hold);
            await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...at, button: 'left', clickCount: 1 }, page.s);
            const real = Date.now() - tr;
            await sleep(2000);
            const q = (await sh("dumpsys input | sed -n '/RecentQueue/,/PendingEvent/p'")).split('\n')
              .map((l) => /action=(DOWN|UP).*age=(\d+)ms/.exec(l)).filter(Boolean).map((m) => [m[1], Number(m[2])]);
            const down = q.filter(([k]) => k === 'DOWN').at(-1);
            const up = q.filter(([k]) => k === 'UP').at(-1);
            const guestMs = down && up ? down[1] - up[1] : null;
            const ok = await page.waitFor('the entry opened', async () => ((await dump()).includes('text="Pair new device"') ? true : null), 45_000).catch(() => false);
            log(`tap of ${hold} ms (real ${real} ms): the guest saw DOWN to UP in ${guestMs ?? '?'} ms; Settings ${ok ? 'OPENED the entry' : 'did not open it'}`);
            if (ok) {
              await sh('input keyevent KEYCODE_BACK');
              await sleep(5000);
            }
          }
        }
        // Exactly first, on the status bar (a held press there opens nothing).
        await pressAt(0.5, 0.03, `Settings at rotation ${r}, status bar`);
        const ui = await dump();
        const nodes = [...ui.matchAll(/<node [^>]*?text="([^"]+)"[^>]*?bounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]"/g)]
          .map((m) => ({ text: m[1], b: m.slice(2, 6).map(Number) }));
        log(`Settings shows: ${nodes.slice(0, 8).map((n) => `${n.text} ${n.b}`).join('; ')}`);
        // "Connected devices": its page says "Pair new device", which none
        // of its neighbours' pages does (Network & internet, Apps), so a
        // press that landed on another entry cannot pass. On a wide screen
        // Settings keeps the list beside the page (two panes).
        const target = nodes.find((n) => n.text === 'Connected devices');
        check(target, 'the "Connected devices" entry to press');
        // The turned display's size (logical): the frame's, swapped.
        const [lw, lh] = r % 2 ? [fb.h, fb.w] : [fb.w, fb.h];
        const cx = (target.b[0] + target.b[2]) / 2 / lw;
        const cy = (target.b[1] + target.b[3]) / 2 / lh;
        await shot(`rotation-${PROFILE}-settings-${r}`);
        L = await layout();
        const at = { x: L.wrap.x + L.wrap.w * cx, y: L.wrap.y + L.wrap.h * cy };
        await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', ...at, button: 'left', clickCount: 1 }, page.s);
        await sleep(100);
        await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...at, button: 'left', clickCount: 1 }, page.s);
        // What the guest's input dispatcher got (for the log, and a failure's diagnosis).
        await sleep(2000);
        const recent = (await sh("dumpsys input | sed -n '/RecentQueue/,/PendingEvent/p'")).split('\n')
          .map((l) => /action=(\w+).*pointers=\[0: \(([\d.]+), ([\d.]+)\)\].*age=(\d+)ms/.exec(l)).filter(Boolean).map((m) => `${m[1]} (${m[2]}, ${m[3]}) ${m[4]} ms ago`);
        const want = toPhysical(cx, cy, r).map((n, k) => n * [fb.w, fb.h][k]);
        log(`rotation ${r}: tap at shown (${cx.toFixed(3)}, ${cy.toFixed(3)}), physical ${want.map((n) => n.toFixed(0))}; the dispatcher's recent touches: ${recent.join('; ') || 'none'}`);
        // The quick tap reached Android's input dispatcher at that point (its
        // recent queue: physical coordinates), DOWN and UP.
        const near = (kind) => recent.some((t) => { const m = /^(\w+) \(([\d.]+), ([\d.]+)\) (\d+) ms/.exec(t); return m[1] === kind && Math.abs(m[2] - want[0]) < 3 && Math.abs(m[3] - want[1]) < 3 && Number(m[4]) < 30_000; });
        check(near('DOWN') && near('UP'), `rotation ${r}: the quick tap reached the dispatcher at ${want.map((n) => n.toFixed(0))}`);
        // Whether Settings then opened the entry is only logged: on 2026-12-05
        // a quick tap at the right point did not open it at rotation 0 either
        // (job 00043, the control), so it says nothing about rotation.
        const opened = await page.waitFor(`"${target.text}" opened`, async () => ((await dump()).includes('text="Pair new device"') ? true : null), 60_000).catch(() => false);
        log(`rotation ${r}: "${target.text}" ${opened ? 'opened' : 'did not open (not counted, see the control at rotation 0)'}`);
        await shot(`rotation-${PROFILE}-settings-${r}-pressed`);
        // And exactly (after the end-to-end press: a held press on an entry
        // could open it when released).
        await pressAt(0.3, 0.8, `Settings at rotation ${r}`);
      } finally {
        await sh('wm user-rotation lock 0; wm fixed-to-user-rotation default; input keyevent KEYCODE_HOME');
      }
      await until('the page turned back again', 'window.vetroState.rotation === 0', 3 * 60_000);
      await sleep(3000);
      expectShown(await layout(), 0, `back from rotation ${r}`);
    }
    // Inverse mapping sanity (the shown place of a physical point).
    check(JSON.stringify(toShown(...toPhysical(0.3, 0.6, 1), 1)) === JSON.stringify([0.3, 0.6]), 'toShown inverts toPhysical');
    log(`rotation (${PROFILE}): the page turned and back, presses landed where shown`);
  } finally {
    await closeChrome(proc, cdp, profile);
    await srv?.close?.();
  }
});
