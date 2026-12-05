#!/usr/bin/env node
// A probe for the screen-rotation work (web/screen-rotation, ADR 0081 draft):
// opens the app in headless Chrome (WebGL2) on 127.0.0.1:8080 with the
// published image (the bucket's CORS answers only that origin), waits for
// adb, then runs a list of steps from a JSON file and prints what each gives.
//
//   node tests/web/rotation-probe.mjs STEPS.json OUTDIR
//
// STEPS.json: { "query": "profile=light&app=flowit", "minutes": 20, "steps": [
//   { "sh": "wm size" }, { "wait": 3000 }, { "shot": "name" },
//   { "eval": "expr" }, { "tap": [0.5, 0.5] }, { "focus": "pkg" } ] }
// `shot` saves the page (Page.captureScreenshot) and the canvas (toDataURL).
// `tap` presses the mouse at that fraction of the screen element's box.
// `focus` waits (up to 3 minutes) for the package's window to have the focus.
// Not a test: a tool to gather facts on the build VM, run inside the VM's
// measurement lock.

import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { appMounts, serve } from '../../tools/web-serve.mjs';
import { closeChrome, findChrome, launch, openPage } from './chrome.mjs';

const [stepsFile, out] = process.argv.slice(2);
const plan = JSON.parse(readFileSync(stepsFile, 'utf8'));
mkdirSync(out, { recursive: true });
const t00 = Date.now();
const log = (s) => console.log(`[${((Date.now() - t00) / 1000).toFixed(0)} s] ${s}`);
const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));
const limitMs = (plan.minutes ?? 20) * 60_000;

// In a vm-run.sh job (with-app.sh): the page on the job's port, the phone from the mirror.
const srv = process.env.VETRO_APP_URL ? null : await serve({ mounts: appMounts(), port: 8080 });
const base = srv ? `${srv.url}/app/?cpus=1` : `${process.env.VETRO_APP_URL}&cpus=1`;
const profile = mkdtempSync(join(tmpdir(), 'vetro-rotate-probe-'));
const { proc, cdp } = await launch(findChrome(), profile, { webgl: true });
const kill = () => { try { process.kill(-proc.pid, 'SIGKILL'); } catch { /* gone */ } };
process.on('SIGTERM', () => { kill(); process.exit(124); });
let code = 0;
try {
  log(`chrome ${(await cdp.send('Browser.getVersion')).product}`);
  const { page } = await openPage(cdp, `${base}&${plan.query ?? ''}`);
  if (plan.viewport) await cdp.send('Emulation.setDeviceMetricsOverride', { ...plan.viewport, deviceScaleFactor: 1, mobile: false }, page.s);
  const ev = (e) => page.eval(e);
  const sh = async (cmd) => {
    const t = Date.now();
    const r = await ev(`window.vetroAndroid.shell(${JSON.stringify(cmd)})`);
    return { out: (r.stdout ?? '') + (r.stderr ? `\n[stderr] ${r.stderr}` : ''), ms: Date.now() - t, exit: r.exitCode };
  };
  const until = async (what, expr) => {
    for (;;) {
      const v = await ev(expr).catch(() => null);
      if (v) return v;
      if (Date.now() - t00 > limitMs) throw new Error(`gave up waiting for ${what}`);
      await sleep(2000);
    }
  };
  const boot = await until('the restore', 'window.vetroState?.boot ?? null');
  log(`boot ${JSON.stringify(boot)}`);
  await until('adb', "window.vetroAndroid?.state().adb.state === 'ready'");
  log('adb ready');
  for (const s of plan.steps) {
    if (s.sh) {
      const r = await sh(s.sh);
      log(`$ ${s.sh}   (${r.ms} ms${r.exit ? `, exit ${r.exit}` : ''})\n${r.out.trimEnd()}`);
    } else if (s.wait) {
      await sleep(s.wait);
    } else if (s.focus) {
      const t = Date.now();
      for (;;) {
        const f = (await sh('dumpsys window | grep mCurrentFocus')).out;
        if (f.includes(s.focus)) { log(`focus ${f.trim()} after ${Date.now() - t} ms`); break; }
        if (Date.now() - t > (s.ms ?? 180_000)) { log(`focus not ${s.focus}: ${f.trim()}`); break; }
        await sleep(3000);
      }
    } else if (s.open) {
      // A catalog app: Install (installs only), then Open once installed.
      const t = Date.now();
      const sel = JSON.stringify(`li[data-app="${s.open}"] button`);
      for (;;) {
        const b = await ev(`(() => { const b = document.querySelector(${sel}); if (!b) return 'none'; const t = b.textContent; if ((t === 'Install' || t === 'Open' || t === 'Retry') && !b.disabled) b.click(); return t; })()`);
        if (b === 'Open') break;
        if (Date.now() - t > 900_000) { log(`open ${s.open}: button still ${b}`); break; }
        await sleep(5000);
      }
      log(`open ${s.open}: clicked Open after ${Date.now() - t} ms`);
    } else if (s.eval) {
      log(`eval ${s.eval}\n${JSON.stringify(await ev(s.eval))}`);
    } else if (s.shot) {
      const png = await cdp.send('Page.captureScreenshot', { format: 'png' }, page.s);
      writeFileSync(join(out, `${s.shot}-page.png`), Buffer.from(png.data, 'base64'));
      const c = await ev("document.getElementById('screen').toDataURL('image/png')");
      writeFileSync(join(out, `${s.shot}-canvas.png`), Buffer.from(c.split(',')[1], 'base64'));
      log(`shot ${s.shot}`);
    } else if (s.tap) {
      const p = await ev(`(() => { const b = document.getElementById('screen').getBoundingClientRect();
        return { x: b.left + b.width * ${s.tap[0]}, y: b.top + b.height * ${s.tap[1]} }; })()`);
      await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: p.x, y: p.y, button: 'left', clickCount: 1 }, page.s);
      await sleep(s.hold ?? 80);
      await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: p.x, y: p.y, button: 'left', clickCount: 1 }, page.s);
      log(`tap ${JSON.stringify(s.tap)} at ${p.x.toFixed(0)},${p.y.toFixed(0)}`);
    } else if (s.click) {
      const p = await ev(`(() => { const b = document.querySelector(${JSON.stringify(s.click[0])}).getBoundingClientRect();
        return { x: b.left + b.width * ${s.click[1]}, y: b.top + b.height * ${s.click[2]} }; })()`);
      await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: p.x, y: p.y, button: 'left', clickCount: 1 }, page.s);
      await sleep(s.hold ?? 80);
      await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: p.x, y: p.y, button: 'left', clickCount: 1 }, page.s);
      log(`click ${JSON.stringify(s.click)} at ${p.x.toFixed(0)},${p.y.toFixed(0)}`);
    }
  }
} catch (e) {
  log(`FAIL ${e.message}`);
  code = 1;
} finally {
  await closeChrome(proc, cdp, profile);
  await srv?.close?.();
}
process.exit(code);
