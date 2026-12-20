#!/usr/bin/env node
// The analysis tools on the Android phone in Chrome (ADR 0109), on the
// ready-made phone of the default profile, driven through the page's own
// controls (real clicks). Sections, in order (VETRO_ANALYSIS: a
// comma-separated list; default all):
//
//   record    Record pressed in the Recording panel: the phone's first
//             keyframe does not fit in the page's memory, so the recording is
//             refused with the sentence in the panel and the status line, the
//             button still says Record, the instruction count keeps moving
//             and an adb shell answers (before ADR 0109 the module trapped
//             inside the keyframe and the phone froze while the page said
//             "Ready").
//
// Needs the release wasm builds and Chrome (VETRO_CHROME; SKIP without it
// unless VETRO_REQUIRE_BROWSER=1). Outside a job it serves the app itself on
// port 8080 with the published image. On demand on a hosted runner:
//   git push origin HEAD:refs/heads/phone-tests/<name>--analysis
// Options (environment): VETRO_ANALYSIS_PROFILE (tablet-light, the page's
// default), `--out DIR` for screenshots.

import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { appMounts, serve } from '../../tools/web-serve.mjs';
import { recordRefusedText } from '../../web/node/recording.mjs';
import { check, Fail, run } from './lib.mjs';
import { closeChrome, findChrome, launch, openPage } from './chrome.mjs';

const args = process.argv.slice(2);
const outDir = args.includes('--out') ? args[args.indexOf('--out') + 1] : null;
const PROFILE = process.env.VETRO_ANALYSIS_PROFILE ?? 'tablet-light';
const SECTIONS = (process.env.VETRO_ANALYSIS ?? 'record').split(',').map((s) => s.trim()).filter(Boolean);
const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));
const t00 = Date.now();
const log = (s) => console.log(`[${((Date.now() - t00) / 1000).toFixed(0)} s] ${s}`);

run(async () => {
  const chrome = findChrome();
  if (!chrome) {
    if (process.env.VETRO_REQUIRE_BROWSER === '1') throw new Fail('Chrome not found (VETRO_CHROME)');
    console.log('SKIP: Chrome not found (VETRO_CHROME)');
    return;
  }
  if (outDir) mkdirSync(outDir, { recursive: true });
  const srv = process.env.VETRO_APP_URL ? null : await serve({ mounts: appMounts(), port: 8080 });
  const base = srv ? `${srv.url}/app/?os=android&` : `${process.env.VETRO_APP_URL}&`;
  const url = `${base}profile=${PROFILE}`;
  const profile = mkdtempSync(join(tmpdir(), 'vetro-chrome-analysis-'));
  const { proc, cdp } = await launch(chrome, profile, { webgl: true });
  try {
    const { page } = await openPage(cdp, url);
    const ev = (e) => page.eval(e);
    const shell = (cmd) => ev(`window.vetroAndroid.shell(${JSON.stringify(cmd)})`);
    const until = (what, expr, ms) => page.waitFor(what, () => ev(expr).catch(() => null), ms);
    const shot = async (name) => {
      if (!outDir) return;
      const r = await cdp.send('Page.captureScreenshot', { format: 'png' }, page.s);
      writeFileSync(join(outDir, `${name}.png`), Buffer.from(r.data, 'base64'));
    };
    /** A real mouse click in the middle of the element `sel` (scrolled into view). */
    const click = async (sel) => {
      const p = await ev(`(() => {
        const b = document.querySelector(${JSON.stringify(sel)});
        if (!b) return null;
        b.scrollIntoView({ block: 'center' });
        const r = b.getBoundingClientRect();
        const x = r.left + r.width / 2;
        const y = r.top + r.height / 2;
        const h = document.elementFromPoint(x, y);
        return { x, y, shown: r.width > 0, hit: h === b || b.contains(h) };
      })()`);
      check(p?.shown && p.hit, `${sel} is shown and under the click (${JSON.stringify(p)})`);
      for (const type of ['mousePressed', 'mouseReleased']) await cdp.send('Input.dispatchMouseEvent', { type, x: p.x, y: p.y, button: 'left', buttons: type === 'mousePressed' ? 1 : 0, clickCount: 1 }, page.s);
    };
    const steps = () => ev('window.vetroState.stats?.steps ?? 0');
    /** The phone runs: the instruction count moves and an adb shell answers. */
    const alive = async (what) => {
      const s0 = await steps();
      await sleep(4000);
      const s1 = await steps();
      check(s1 > s0, `${what}: the instruction count moves (${s0} → ${s1})`);
      const t = Date.now();
      const r = await Promise.race([shell('echo alive-$((6*7))'), sleep(60_000).then(() => null)]);
      check(r?.stdout === 'alive-42\n', `${what}: an adb shell answers (${JSON.stringify(r)})`);
      log(`${what}: running (${((s1 - s0) / 4e9).toFixed(2)} G instructions in 4 s), adb answered in ${Date.now() - t} ms`);
    };

    const boot = await until('the restore', 'window.vetroState?.boot ?? null', 20 * 60_000);
    check(boot.mode === 'snapshot', `restored (${boot.mode})`);
    await until('adb', "window.vetroAndroid?.state().adb.state === 'ready'", 10 * 60_000);
    log(`restored and adb ready; ${(await ev('window.vetroState.statusLog.slice(-3).join(" | ")'))}`);
    await ev("document.getElementById('tools').open = true");

    if (SECTIONS.includes('record')) {
      await click('#tabs [data-tab="replay"]');
      await alive('before Record');
      await click('#rr-record');
      const refused = await until('the refusal of the recording', 'window.vetroAnalysis.state().recordRefused ?? null', 120_000);
      log(`refused: ${refused.message} (${refused.detail})`);
      await shot('record-refused');
      const sentence = recordRefusedText(true);
      check(refused.message === sentence, `the refusal's sentence (${refused.message})`);
      check(/no memory for the recording's first keyframe/.test(refused.detail), `the module's reason (${refused.detail})`);
      const panel = await until('the sentence in the panel', `document.getElementById('rr-status').textContent.includes(${JSON.stringify(sentence)}) ? document.getElementById('rr-status').textContent : null`, 30_000);
      check(!/unreachable/.test(panel), `the panel (${panel})`);
      const statusLine = await ev("document.getElementById('status').textContent");
      check(statusLine.startsWith(sentence), `the status line (${statusLine})`);
      check((await ev("document.getElementById('rr-record').textContent")) === 'Record', 'the button still says Record');
      check((await ev('window.vetroAnalysis.state().rr.status.state')) === 'Idle', 'nothing is recording');
      check((await ev('window.vetroState.stopped')) === null, 'the phone did not stop');
      await alive('after Record');
      log('PASS: record refused on the phone, the phone runs on');
    }
  } finally {
    await srv?.close();
    await closeChrome(proc, cdp, profile);
  }
});
