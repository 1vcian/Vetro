#!/usr/bin/env node
// The live demo page and the embed protocol in Chrome (web/site/live,
// docs/user/embedding.md): the embedded app posts `vetro:ready` to its
// parent, and a button pressed while the frame is still loading is not
// lost: the page keeps the last request and sends it once the phone takes
// requests. The site is served as Pages lays it out (live/ next to app/ and
// node/); the phone itself does not need to run (no .wasm here): the request
// must reach the app.
//
// Chrome: VETRO_CHROME, otherwise the usual paths (SKIP without it; with
// VETRO_REQUIRE_BROWSER=1 an error).

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { serve } from '../../tools/web-serve.mjs';
import { check, Fail, root, run } from './lib.mjs';
import { closeChrome, findChrome, launch, openPage } from './chrome.mjs';

run(async () => {
  const chrome = findChrome();
  if (!chrome) {
    if (process.env.VETRO_REQUIRE_BROWSER === '1') throw new Fail('Chrome not found (VETRO_CHROME)');
    console.log('SKIP: Chrome not found (VETRO_CHROME)');
    return;
  }
  const srv = await serve({ mounts: [['/v/live/', join(root, 'web/site/live')], ['/v/app/', join(root, 'web/app')], ['/v/node/', join(root, 'web/node')]] });
  const profile = mkdtempSync(join(tmpdir(), 'vetro-chrome-live-'));
  const { proc, cdp } = await launch(chrome, profile);
  try {
    const { page } = await openPage(cdp, `${srv.url}/v/live/`);
    await page.waitFor('the live demo page', () => page.eval("!!document.getElementById('start')"), 30_000);
    // Start, then at once (the frame still about:blank) another app.
    await page.eval(`(() => {
      window.readyFromFrame = null;
      addEventListener('message', (e) => { if (e.source === document.getElementById('live').contentWindow) window.readyFromFrame = e.data; });
      document.getElementById('start').click();
      document.querySelector('[data-app="flowit"]').click();
    })()`);
    const got = await page.waitFor('the early request reaching the phone', () => page.eval(`(() => {
      const r = document.getElementById('live').contentWindow.vetroState?.embedRequest;
      return r ? { r, ready: window.readyFromFrame } : null; })()`), 30_000);
    console.log(`request after Start: ${JSON.stringify(got)}`);
    check(got.r.app === 'flowit', `the request kept until the phone took it: ${JSON.stringify(got.r)}`);
    check(got.ready?.type === 'vetro:ready', `the app posted vetro:ready: ${JSON.stringify(got.ready)}`);
    // Once ready, a request goes straight through.
    await page.eval("document.querySelector('[data-app=\"\"]').click()");
    const home = await page.waitFor('the home request', () => page.eval("document.getElementById('live').contentWindow.vetroState?.embedRequest?.home ? true : null"), 10_000);
    check(home === true, 'home request');
    console.log('live demo: a request made while the frame loads is kept and delivered after vetro:ready');
    // The phone turned (ADR 0081): its vetro:screen gives the frame the turned
    // shape (the long side 640 pixels, plus the 40-pixel strip), and back.
    const screenBox = (w, h) => page.eval(`new Promise((ok) => {
      document.getElementById('live').contentWindow.eval("parent.postMessage({ type: 'vetro:screen', width: ${w}, height: ${h}, rotation: 1 }, '*')");
      setTimeout(() => { const r = document.querySelector('.screen').getBoundingClientRect(); ok([Math.round(r.width), Math.round(r.height)]); }, 600);
    })`);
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
    // A phone or tablet is told before the download. An iPad's Safari says
    // "Macintosh" (desktop-class browsing, the default) and has no
    // userAgentData: its touch screen tells it apart from a Mac (none).
    const SAFARI_MAC = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15';
    const as = (ua, touch) => `(() => { const n = Navigator.prototype;
      Object.defineProperty(n, 'userAgent', { get: () => ${JSON.stringify(ua)} });
      Object.defineProperty(n, 'maxTouchPoints', { get: () => ${touch} });
      Object.defineProperty(n, 'userAgentData', { get: () => undefined });
      Object.defineProperty(n, 'deviceMemory', { get: () => 8 }); })()`;
    for (const [what, ua, touch, warned] of [['iPad (desktop-class Safari)', SAFARI_MAC, 5, true], ['Mac (Safari)', SAFARI_MAC, 0, false],
      ['iPhone', 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1', 5, true]]) {
      const { page: p, targetId } = await openPage(cdp, `${srv.url}/v/live/`, { before: as(ua, touch) });
      const w = await p.waitFor(`the live demo page as ${what}`, () => p.eval(`(() => document.readyState === 'complete' && document.getElementById('start') &&
        { warn: !document.getElementById('warn').hidden, text: document.getElementById('warn').textContent, start: document.getElementById('start').textContent })()`), 30_000);
      check(w.warn === warned && (!warned || /Phones and tablets are not supported/.test(w.text)), `live demo as ${what}: ${JSON.stringify(w)}`);
      console.log(`live demo as ${what}: ${warned ? `warned ("${w.start}")` : 'no warning'}`);
      await cdp.send('Target.closeTarget', { targetId });
    }
  } finally {
    await closeChrome(proc, cdp, profile);
    srv.close?.();
    rmSync(profile, { recursive: true, force: true });
  }
});
