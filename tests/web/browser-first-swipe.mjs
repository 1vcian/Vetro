#!/usr/bin/env node
// The first swipe after a restore (M4, 2026-12-05): a swipe up on the home
// screen (the app drawer), made D s after the phone first showed, with the
// page's default input timing and with ?gesture=guest (a gesture's intervals
// kept in guest time, web/app/gesture.mjs). For each run: whether the drawer
// opened (its light background, within 60 s), and how the swipe's 12 events
// were applied in the Worker (the `inputs` read): their span in real time
// (page) and in guest time, and at how many distinct instructions. Each run
// is a fresh Chrome profile and a fresh restore of the ready-made phone.
//
// An evaluation, not a pass/fail criterion: it exits 0 once every run is
// measured (1 on an error). Heavy: on the build VM, through its queue:
//   tools/remote/vm-run.sh --no-artifacts functional OWNER 45 -- tools/remote/with-app.sh --build \
//     sh -c 'node tests/web/browser-first-swipe.mjs --out $HOME/taps-out/swipe'
// Options (environment): VETRO_SWIPE_DELAYS (s, "0,1,2,4"), VETRO_SWIPE_MODES
// ("page,guest"), VETRO_SWIPE_ROUNDS (1), VETRO_SWIPE_PROFILE (light),
// VETRO_SWIPE_CPUS (1), VETRO_SWIPE_MINUTES (40: no new run after it).

import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { appMounts, serve } from '../../tools/web-serve.mjs';
import { Fail, run } from './lib.mjs';
import { closeChrome, findChrome, launch, openPage } from './chrome.mjs';

const args = process.argv.slice(2);
const outDir = args.includes('--out') ? args[args.indexOf('--out') + 1] : null;
const DELAYS = (process.env.VETRO_SWIPE_DELAYS ?? '0,1,2,4').split(',').map(Number);
const MODES = (process.env.VETRO_SWIPE_MODES ?? 'page,guest').split(',');
const ROUNDS = Number(process.env.VETRO_SWIPE_ROUNDS ?? 1);
const PROFILE = process.env.VETRO_SWIPE_PROFILE ?? 'light';
const CPUS = process.env.VETRO_SWIPE_CPUS ?? '1';
const MINUTES = Number(process.env.VETRO_SWIPE_MINUTES ?? 40);
const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));
const t00 = Date.now();
const log = (s) => console.log(`[${((Date.now() - t00) / 1000).toFixed(0)} s] ${s}`);
// The app drawer's light background below the middle (live-path.mjs).
const LIGHT = `(() => { const c = document.getElementById('screen'); const d = c.getContext('2d').getImageData(c.width >> 1, (c.height * 3) >> 2, 1, 1).data; return (d[0] + d[1] + d[2]) / 3 > 180; })()`;

run(async () => {
  const chrome = findChrome();
  if (!chrome) {
    if (process.env.VETRO_REQUIRE_BROWSER === '1') throw new Fail('Chrome not found (VETRO_CHROME)');
    console.log('SKIP: Chrome not found (VETRO_CHROME)');
    return;
  }
  if (outDir) mkdirSync(outDir, { recursive: true });
  const srv = process.env.VETRO_APP_URL ? null : await serve({ mounts: appMounts(), port: 8080 });
  const base = srv ? `${srv.url}/app/?cpus=${CPUS}` : `${process.env.VETRO_APP_URL}&cpus=${CPUS}`;
  const runs = [];
  const plan = [];
  for (let r = 0; r < ROUNDS; r++) for (const d of DELAYS) for (const mode of MODES) plan.push({ d, mode });
  for (const { d, mode } of plan) {
    if (Date.now() - t00 > MINUTES * 60_000) {
      log(`time limit (${MINUTES} min): ${runs.length} of ${plan.length} runs`);
      break;
    }
    const profile = mkdtempSync(join(tmpdir(), 'vetro-chrome-swipe-'));
    const { proc, cdp } = await launch(chrome, profile, { webgl: true });
    try {
      const { page } = await openPage(cdp, `${base}&profile=${PROFILE}${mode === 'guest' ? '&gesture=guest' : ''}`);
      const ev = (e) => page.eval(e);
      await page.waitFor('the restore', () => ev('window.vetroState?.boot ?? null').catch(() => null), 10 * 60_000);
      await page.waitFor('first frame', () => ev('window.vetroState.firstFrame ?? null').catch(() => null), 120_000);
      const shown = Date.now();
      const fb = await ev("(() => { const c = document.getElementById('screen'); return { w: c.width, h: c.height }; })()");
      const L = await ev(`(() => { const r = document.getElementById('screen-wrap').getBoundingClientRect(); return { x: r.left, y: r.top, w: r.width, h: r.height }; })()`);
      const at = (u, v) => ({ x: L.x + L.w * u, y: L.y + L.h * v });
      await sleep(Math.max(0, shown + d * 1000 - Date.now()));
      const st = await ev('window.vetroState.stats ?? null');
      const mouse = (type, p) => cdp.send('Input.dispatchMouseEvent', { type, ...p, button: 'left', buttons: type === 'mouseReleased' ? 0 : 1, clickCount: 1 }, page.s);
      const t0 = Date.now();
      // The swipe of live-path.mjs: 0.85 to 0.25 of the height in 300 ms, 10 moves.
      await mouse('mousePressed', at(0.5, 0.85));
      for (let i = 1; i <= 10; i++) {
        await sleep(30);
        await mouse('mouseMoved', at(0.5, 0.85 - 0.6 * i / 10));
      }
      await mouse('mouseReleased', at(0.5, 0.25));
      const realMs = Date.now() - t0;
      let opened = null;
      for (;;) {
        if (await ev(LIGHT)) {
          opened = Date.now() - t0;
          break;
        }
        if (Date.now() - t0 > 60_000) break;
        await sleep(100);
      }
      // The swipe's events as the Worker applied them (the last gesture in the trace).
      const trace = await ev("window.vetroAnalysis.call('inputs')");
      const lastDown = trace.map((e, i) => (e.type === 'touch' && e.down && (i === 0 || !trace[i - 1].down) ? i : -1)).filter((i) => i >= 0).at(-1);
      const g = lastDown === undefined ? [] : trace.slice(lastDown).filter((e) => e.type === 'touch');
      const one = {
        delayS: d, mode, opened_ms: opened, real_ms: realMs, aheadMs: st ? Math.round(st.aheadMs) : null, mips: st?.mips ?? null,
        events: g.length, page_span_ms: g.length > 1 ? +(g.at(-1).t - g[0].t).toFixed(1) : null,
        guest_span_ms: g.length > 1 ? +(g.at(-1).guestMs - g[0].guestMs).toFixed(1) : null,
        instructions: new Set(g.map((e) => e.steps)).size, frame: fb,
      };
      runs.push(one);
      log(`swipe ${d} s after the phone showed, input timing ${mode}: drawer ${opened === null ? 'NOT opened in 60 s' : `opened in ${opened} ms`}; ` +
        `guest ${one.aheadMs} ms ahead, ${one.mips?.toFixed?.(0) ?? '?'} MIPS; ${one.events} events over ${one.page_span_ms} ms on the page, ` +
        `${one.guest_span_ms} ms of guest time, at ${one.instructions} distinct instructions`);
      if (outDir) {
        const c = await ev("document.getElementById('screen').toDataURL('image/png')");
        writeFileSync(join(outDir, `swipe-${d}s-${mode}-${runs.length}.png`), Buffer.from(c.split(',')[1], 'base64'));
        writeFileSync(join(outDir, 'swipes.json'), JSON.stringify(runs, null, 1));
      }
    } finally {
      await closeChrome(proc, cdp, profile);
    }
  }
  for (const mode of MODES) {
    for (const d of DELAYS) {
      const rs = runs.filter((r) => r.mode === mode && r.delayS === d);
      log(`summary: ${mode}, ${d} s: drawer opened ${rs.filter((r) => r.opened_ms !== null).length} of ${rs.length}; guest spans ${rs.map((r) => r.guest_span_ms).join(', ')} ms`);
    }
  }
  await srv?.close?.();
});
