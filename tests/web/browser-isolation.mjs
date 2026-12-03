#!/usr/bin/env node
// Cross-origin isolation where the host sends no COOP/COEP headers (GitHub
// Pages, ADR 0042): the app's copy of coi-serviceworker must control the app
// page and make it isolated when cores are asked for. Served from app/vendor/
// its scope was app/vendor/, the page was never controlled and never
// isolated (the live site always fell back to one core). A plain static
// server of web/ stands in for Pages.
//
// Chrome: VETRO_CHROME, otherwise the usual paths (SKIP without it; with
// VETRO_REQUIRE_BROWSER=1 an error).

import { createReadStream, existsSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { extname, join, normalize } from 'node:path';
import { check, Fail, root, run } from './lib.mjs';
import { closeChrome, findChrome, launch, openPage } from './chrome.mjs';

const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.png': 'image/png', '.svg': 'image/svg+xml' };

/** A static server of web/ with no isolation headers, as GitHub Pages. */
function plainServer() {
  const web = join(root, 'web');
  const srv = createServer((req, res) => {
    let path = normalize(decodeURIComponent(new URL(req.url, 'http://x').pathname));
    if (path.endsWith('/')) path += 'index.html';
    const file = join(web, path);
    if (!file.startsWith(web) || !existsSync(file) || !statSync(file).isFile()) {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(200, { 'Content-Type': TYPES[extname(file)] ?? 'application/octet-stream' });
    createReadStream(file).pipe(res);
  });
  return new Promise((ok) => srv.listen(0, '127.0.0.1', () => ok({ url: `http://127.0.0.1:${srv.address().port}`, close: () => srv.close() })));
}

run(async () => {
  const chrome = findChrome();
  if (!chrome) {
    if (process.env.VETRO_REQUIRE_BROWSER === '1') throw new Fail('Chrome not found (VETRO_CHROME)');
    console.log('SKIP: Chrome not found (VETRO_CHROME)');
    return;
  }
  const srv = await plainServer();
  const profile = mkdtempSync(join(tmpdir(), 'vetro-chrome-isolation-'));
  const { proc, cdp } = await launch(chrome, profile);
  try {
    const { page } = await openPage(cdp, `${srv.url}/app/?cpus=2&autostart=0`);
    // The service worker installs, then reloads the page once under it.
    const state = await page.waitFor('the page isolated', async () => {
      const s = await page.eval('({ iso: globalThis.crossOriginIsolated === true, ctrl: !!navigator.serviceWorker?.controller })').catch(() => null);
      return s?.iso ? s : null;
    }, 30_000).catch(async () => {
      const s = await page.eval(`(async () => ({ iso: crossOriginIsolated, ctrl: !!navigator.serviceWorker?.controller, scopes: (await navigator.serviceWorker.getRegistrations()).map((r) => r.scope) }))()`);
      throw new Fail(`the app page is not cross-origin isolated without server headers: ${JSON.stringify(s)}`);
    });
    check(state.ctrl, 'the page is controlled by the service worker');
    console.log('no server headers: the app page is controlled by coi-serviceworker and cross-origin isolated');
    // The default (`cpus` absent: auto) isolates too, on a host with 4+ threads.
    const threads = await page.eval('navigator.hardwareConcurrency');
    if (threads >= 4) {
      const { page: p2 } = await openPage(cdp, `${srv.url}/app/?autostart=0&fresh=1`);
      await p2.waitFor('the default page isolated', async () => ((await p2.eval('globalThis.crossOriginIsolated === true').catch(() => false)) || null), 30_000)
        .catch(() => { throw new Fail('the default page (cpus=auto) is not cross-origin isolated'); });
      console.log(`default page (auto, ${threads} threads): isolated`);
    }
  } finally {
    await closeChrome(proc, cdp, profile);
    srv.close();
    rmSync(profile, { recursive: true, force: true });
  }
});
