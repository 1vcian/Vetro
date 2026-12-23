#!/usr/bin/env node
// The live demo page and the embed protocol in Chrome (web/site/live,
// docs/user/embedding.md): the embedded app posts `vetro:ready` to its
// parent, and a button pressed while the frame is still loading is not
// lost: the page keeps the last request and sends it once the phone takes
// requests. The site is served as Pages lays it out (live/ next to app/ and
// node/), without isolation headers as Pages serves it: the phone's frame
// isolates itself with Document-Isolation-Policy (ADR 0076), reloading once
// on its first visit, so the early request must survive that reload too
// (the page keeps it until `vetro:ready`, posted once, after the reload).
// The isolated frame is an agent cluster of its own: its state is read
// through its own target. The phone itself does not need to run (no .wasm
// here): the request must reach the app.
//
// Chrome: VETRO_CHROME, otherwise the usual paths (SKIP without it; with
// VETRO_REQUIRE_BROWSER=1 an error).

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { serve } from '../../tools/web-serve.mjs';
import { check, Fail, root, run } from './lib.mjs';
import { closeChrome, findChrome, followFrame, launch, openPage } from './chrome.mjs';

run(async () => {
  const chrome = findChrome();
  if (!chrome) {
    if (process.env.VETRO_REQUIRE_BROWSER === '1') throw new Fail('Chrome not found (VETRO_CHROME)');
    console.log('SKIP: Chrome not found (VETRO_CHROME)');
    return;
  }
  const srv = await serve({ mounts: [['/v/live/', join(root, 'web/site/live')], ['/v/app/', join(root, 'web/app')], ['/v/node/', join(root, 'web/node')]], isolation: false });
  const profile = mkdtempSync(join(tmpdir(), 'vetro-chrome-live-'));
  const { proc, cdp } = await launch(chrome, profile);
  try {
    const { page } = await openPage(cdp, `${srv.url}/v/live/`);
    await page.waitFor('the live demo page', () => page.eval("!!document.getElementById('start')"), 30_000);
    const { frame } = await followFrame(cdp, page);
    const inPhone = async (expr) => {
      if (frame.s) return frame.eval(expr);
      return page.eval(`(() => { const window = document.getElementById('live').contentWindow; return ${expr}; })()`);
    };
    // Start, then at once (the frame still about:blank) another app.
    await page.eval(`(() => {
      window.readyFromFrame = null;
      window.readyCount = 0;
      addEventListener('message', (e) => { if (e.source === document.getElementById('live').contentWindow && e.data?.type === 'vetro:ready') { window.readyFromFrame = e.data; window.readyCount++; } });
      document.getElementById('start').click();
      document.querySelector('[data-app="flowit"]').click();
    })()`);
    const got = await page.waitFor('the early request reaching the phone', async () => {
      const r = await inPhone('window.vetroState?.embedRequest ?? null').catch(() => null);
      return r ? { r, ready: await page.eval('window.readyFromFrame'), readies: await page.eval('window.readyCount'),
        iso: await inPhone("({ coi: crossOriginIsolated, nav: performance.getEntriesByType('navigation')[0]?.type, threads: navigator.hardwareConcurrency })") } : null;
    }, 60_000);
    console.log(`request after Start: ${JSON.stringify(got)}`);
    check(got.r.app === 'flowit', `the request kept until the phone took it: ${JSON.stringify(got.r)}`);
    check(got.ready?.type === 'vetro:ready' && got.readies === 1, `the app posted vetro:ready once: ${JSON.stringify(got)}`);
    // Chrome 137+ with auto asking for cores (6+ threads): isolated, after one reload.
    const { product } = await cdp.send('Browser.getVersion');
    if (Number(/Chrome\/(\d+)/.exec(product)?.[1] ?? 0) >= 137 && got.iso.threads >= 6) {
      check(got.iso.coi && got.iso.nav === 'reload', `the phone's frame isolated after one reload: ${JSON.stringify(got.iso)}`);
    }
    // Once ready, a request goes straight through.
    await page.eval("document.querySelector('[data-app=\"\"]').click()");
    const home = await page.waitFor('the home request', async () => ((await inPhone('window.vetroState?.embedRequest?.home ?? null').catch(() => null)) ? true : null), 10_000);
    check(home === true, 'home request');
    console.log(`live demo: a request made while the frame loads (and reloads to isolate itself: ${got.iso.coi}, navigation "${got.iso.nav}") is kept and delivered after the one vetro:ready`);
    // The phone turned (ADR 0081): its vetro:screen gives the frame the turned
    // shape (the long side 640 pixels, plus the 40-pixel strip), and back. The
    // message must come from the phone's own frame: through the frame's
    // target when it is isolated (ADR 0076: the host page cannot reach into
    // it), through its window otherwise.
    const screenBox = async (w, h) => {
      const post = `parent.postMessage({ type: 'vetro:screen', width: ${w}, height: ${h}, rotation: 1 }, '*')`;
      if (frame.s) await frame.eval(`(${post}, true)`);
      else await page.eval(`(document.getElementById('live').contentWindow.eval(${JSON.stringify(post)}), true)`);
      return page.eval(`new Promise((ok) => setTimeout(() => { const r = document.querySelector('.screen').getBoundingClientRect(); ok([Math.round(r.width), Math.round(r.height)]); }, 600))`);
    };
    const turned = await screenBox(960, 540);
    check(turned[0] === 640 && turned[1] === 400, `the frame turned to landscape: ${turned}`);
    const upright = await screenBox(540, 960);
    check(upright[0] === 360 && upright[1] === 680, `the frame back to portrait: ${upright}`);
    console.log(`live demo: the frame takes the turned screen's shape (${turned}) and back (${upright})`);
    // The phone follows its rotation by default (ADR 0081): the frame's
    // address carries no rotate=; the page's own ?rotate=0 is passed on.
    check(!(await page.eval("embedUrl('')")).includes('rotate='), 'live demo: no rotate= in the frame by default');
    {
      const { page: p, targetId } = await openPage(cdp, `${srv.url}/v/live/?rotate=0`);
      const u = await p.waitFor('the live demo page with ?rotate=0', () => p.eval("typeof embedUrl === 'function' ? embedUrl('flowit') : null"), 30_000);
      check(u.endsWith('&app=flowit&rotate=0'), `live demo: ?rotate=0 passed to the phone: ${u}`);
      await cdp.send('Target.closeTarget', { targetId });
    }
    // Every row of the browser table in docs/user/troubleshooting.md (B10):
    // `/live/` warns phones and tablets before the download, and `/app/?advanced=1`
    // shows the clear notice ("This browser may not run Vetro well") for
    // untested desktop browsers and phones/tablets instead of failing silently.
    const SAFARI_MAC = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15';
    const as = (ua, touch, uad = undefined) => `(() => { const n = Navigator.prototype;
      Object.defineProperty(n, 'userAgent', { get: () => ${JSON.stringify(ua)} });
      Object.defineProperty(n, 'maxTouchPoints', { get: () => ${touch} });
      Object.defineProperty(n, 'userAgentData', { get: () => (${uad === undefined ? 'undefined' : JSON.stringify(uad)}) });
      Object.defineProperty(n, 'deviceMemory', { get: () => 8 }); })()`;
    const rows = [
      ['Chrome desktop', 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36', 0, { brands: [{ brand: 'Google Chrome' }], mobile: false }, false, null],
      ['Edge desktop', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36 Edg/140.0.0.0', 0, { brands: [{ brand: 'Microsoft Edge' }], mobile: false }, false, null],
      // Desktop Firefox is tested (ADR 0101, amendment of 2026-12-20): no notice.
      ['Firefox desktop', 'Mozilla/5.0 (X11; Linux x86_64; rv:140.0) Gecko/20100101 Firefox/140.0', 0, undefined, false, null],
      ['Mac (Safari)', SAFARI_MAC, 0, undefined, false, /made for desktop Chrome and Edge, and also runs in Firefox\..*Vetro Connect/],
      ['Firefox on an Android phone', 'Mozilla/5.0 (Android 15; Mobile; rv:140.0) Gecko/140.0 Firefox/140.0', 5, undefined, true, /Phones and tablets are not supported/],
      ['iPad (desktop-class Safari)', SAFARI_MAC, 5, undefined, true, /Phones and tablets are not supported/],
      ['iPhone', 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1', 5, undefined, true, /Phones and tablets are not supported/],
      ['Android phone', 'Mozilla/5.0 (Linux; Android 15; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Mobile Safari/537.36', 5, { brands: [{ brand: 'Google Chrome' }], mobile: true }, true, /Phones and tablets are not supported/],
      ['Android tablet', 'Mozilla/5.0 (Linux; Android 15; Pixel Tablet) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36', 5, { brands: [{ brand: 'Google Chrome' }], mobile: false }, true, /Phones and tablets are not supported/],
    ];
    for (const [what, ua, touch, uad, liveWarn, appWarn] of rows) {
      const before = as(ua, touch, uad);
      const { page: p, targetId } = await openPage(cdp, `${srv.url}/v/live/`, { before });
      const w = await p.waitFor(`the live demo page as ${what}`, () => p.eval(`(() => document.readyState === 'complete' && document.getElementById('start') &&
        { warn: !document.getElementById('warn').hidden, text: document.getElementById('warn').textContent, start: document.getElementById('start').textContent })()`), 30_000);
      check(w.warn === liveWarn && (!liveWarn || /Phones and tablets are not supported/.test(w.text)), `live demo as ${what}: ${JSON.stringify(w)}`);
      // A phone or tablet was asked here: its frame does not ask again (ADR
      // 0110), and the snippet to copy never says so.
      const src = await p.eval(`(() => { const f = document.querySelector('iframe'); document.getElementById('start').click();
        const src = f.src; f.src = 'about:blank'; return src; })()`);
      const snippet = await p.eval("document.getElementById('snippet').textContent");
      check(/confirmed=1/.test(src) === liveWarn && /embed=1/.test(src) && !/confirmed/.test(snippet), `the live demo's frame as ${what}: ${src}`);
      check(/Watch the demo video/.test(w.text) === liveWarn, `the demo video offered as ${what}: ${w.text}`);
      await cdp.send('Target.closeTarget', { targetId });

      const { page: ap, targetId: at } = await openPage(cdp, `${srv.url}/v/app/?advanced=1`, { before });
      const aw = await ap.waitFor(`the app page as ${what}`, () => ap.eval(`(() => {
        const b = document.getElementById('unsupported');
        const setup = document.getElementById('setup');
        return document.readyState === 'complete' && setup && !setup.hidden
          ? { shown: !b.hidden, title: document.getElementById('unsupported-title').textContent, text: document.getElementById('unsupported-list').textContent }
          : null;
      })()`), 30_000);
      if (appWarn) {
        check(aw.shown && aw.title === 'This browser may not run Vetro well' && appWarn.test(aw.text), `app notice as ${what}: ${JSON.stringify(aw)}`);
      } else {
        check(!aw.shown, `app notice as ${what} should stay hidden: ${JSON.stringify(aw)}`);
      }
      console.log(`browser table (${what}): live=${liveWarn ? 'warned' : 'ok'}, app=${appWarn ? `"${aw.title}"` : 'ok'}`);
      await cdp.send('Target.closeTarget', { targetId: at });
    }
  } finally {
    await closeChrome(proc, cdp, profile);
    srv.close?.();
    rmSync(profile, { recursive: true, force: true });
  }
});
