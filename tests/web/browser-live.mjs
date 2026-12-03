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
  } finally {
    await closeChrome(proc, cdp, profile);
    srv.close?.();
    rmSync(profile, { recursive: true, force: true });
  }
});
