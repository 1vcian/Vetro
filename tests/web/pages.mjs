#!/usr/bin/env node
// The GitHub Pages site (tools/pages/build.sh) as Pages serves it: under a
// subpath (/Vetro/) and without COOP/COEP headers. In headless Chrome the
// landing page's one button leads to the zero-choice app, which starts the
// phone by itself (the snapshot download, or the cold boot if none is
// published, on the progress line; no setup form, no browser notice); the
// landing page's small "Linux demo" link boots the guest kernel to the shell
// and the console answers, the network inspector sees a guest request (empty
// bodies as "0 B"); the GPL sources are there and the kernel tarball put back
// together from its pieces has the declared sha256; the prebuilt Android
// snapshot the site announces, if any, is the one for its vetro-wasm; the
// user guide (docs/user as HTML in docs/) is there and linked; the prefetch
// lists the app ships are served next to it (ADR 0090); the app page carries
// the commit the site was built from (ADR 0095); the Downloads
// page (ADR 0073) renders every file of its data.json (Vetro Connect, the
// phone image, the ready-made phones, the sources) with links to the release
// the data names, and is linked from the landing page and the guide (the
// remote files themselves are not fetched: before a release is published
// its links answer 404); the landing page's demo video (ADR 0108,
// tests/web/landing-video.mjs): nothing from YouTube before play, the player
// in the picture's place on a press, Close and Escape, at desktop and phone
// width, and, after the app pages, with the app's service worker registered
// (it cannot control or isolate the landing page).
//
//   node tests/web/pages.mjs [target/pages]
//
// Without Chrome it says SKIP (not a passed test), or fails with
// VETRO_REQUIRE_BROWSER=1. The phone's download comes from R2, whose CORS
// allows the origin http://127.0.0.1:8080 only: with VETRO_WEB_PORT=8080 (CI)
// the default page must reach the download; on another port it must start
// and reach R2's refusal ("Failed to fetch"), and the test says so.

import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { serve } from '../../tools/web-serve.mjs';
import { closeChrome, findChrome, followFrame, launch, openPage } from './chrome.mjs';
import { checkLandingNotIsolated, checkLandingVideo } from './landing-video.mjs';
import { check, Fail, root, run } from './lib.mjs';
import { prebuiltKey } from '../../tools/aosp/prebuilt-key.mjs';
import { DEFAULT_GPU } from '../../web/node/android.mjs';
import { findPrebuilt } from '../../web/node/prebuilt.mjs';

/**
 * The Downloads page (ADR 0073), at phone width: rendered from its own
 * data.json, every file of it on the page with the release's link and the
 * whole sha256 behind the copy button, nothing loaded from elsewhere.
 */
async function checkDownloads(page, cdp, base, site) {
  const data = JSON.parse(readFileSync(join(site, 'downloads/data.json'), 'utf8'));
  await cdp.send('Emulation.setDeviceMetricsOverride', { width: 375, height: 800, deviceScaleFactor: 1, mobile: false }, page.s);
  await page.eval(`location.href = ${JSON.stringify(`${base}/Vetro/downloads/`)}`);
  const got = await page.waitFor('the Downloads page', () => page.eval(`(() => {
    if (!window.vetroDownloads || !document.getElementById('phone-list')) return null;
    const hrefs = (sel) => [...document.querySelectorAll(sel)].map((a) => [a.dataset.asset ?? a.dataset.start ?? a.dataset.mirror ?? '', a.href]);
    return {
      error: window.vetroDownloads.error ?? null,
      connect: [...document.querySelectorAll('#connect-files .card')].map((c) => [c.dataset.os, c.dataset.arch, c.querySelector('a[data-asset]')?.href, c.querySelector('[data-sha256]')?.dataset.sha256]),
      image: [...document.querySelectorAll('#image-files tbody tr')].map((r) => [r.dataset.file, r.querySelector('a[data-asset]')?.href, r.querySelector('a[data-mirror]')?.href ?? null]),
      phones: [...document.querySelectorAll('#phone-list .card')].map((c) => ({ name: c.dataset.phone, links: [...c.querySelectorAll('a[data-asset]')].map((a) => a.href), start: c.querySelector('a[data-start]')?.href })),
      sources: [...document.querySelectorAll('#source-list [data-sources]')].map((c) => [c.dataset.sources, c.querySelector('a')?.href]),
      fetch: document.getElementById('howto-fetch').textContent,
      foreign: [...document.querySelectorAll('script[src], link[href], img[src], iframe[src]')].map((e) => e.src || e.href).filter((u) => !u.startsWith(location.origin)),
      wide: document.documentElement.scrollWidth > document.documentElement.clientWidth,
      limits: [...document.querySelectorAll('#connect-limits li')].map((li) => li.textContent),
    }; })()`), 30_000);
  await cdp.send('Emulation.clearDeviceMetricsOverride', {}, page.s);
  check(!got.error, `the Downloads page could not read its data: ${got.error}`);
  const c = data.connect;
  check(c && c.files.length >= 6, 'data.json: Vetro Connect missing');
  check(JSON.stringify(got.connect) === JSON.stringify(c.files.map((f) => [f.os, f.arch, f.url, f.sha256])), `Vetro Connect on the page: ${JSON.stringify(got.connect)}`);
  for (const f of c.files) check(f.url === `https://github.com/1vcian/Vetro/releases/download/${c.tag}/${f.name}`, `Connect ${f.name}: link ${f.url}`);
  // The known limits of running the phone with Connect (docs/progress/M7.md, 0.1.1-rc.6).
  check(got.limits.some((t) => t.includes('QEMU 8.1 or later')) && got.limits.some((t) => /Windows on ARM64.*not verified/.test(t)),
    `the Downloads page's known limits of Vetro Connect: ${JSON.stringify(got.limits)}`);
  if (data.image) {
    const m = data.image;
    const rel = `https://github.com/1vcian/Vetro/releases/download/${m.tag}/`;
    check(JSON.stringify(got.image) === JSON.stringify(m.files.map((f) => [f.name, rel + f.name, f.mirror])), `the image's files on the page: ${JSON.stringify(got.image)}`);
    check(got.phones.length === m.phones.length && m.phones.length > 0, `${got.phones.length} phones on the page, ${m.phones.length} in the data`);
    for (const [i, p] of m.phones.entries()) {
      const want = [p.snap, p.info, p.jit].filter(Boolean).map((f) => rel + f.name);
      check(got.phones[i].name === p.name && JSON.stringify(got.phones[i].links) === JSON.stringify(want), `phone ${p.name} on the page: ${JSON.stringify(got.phones[i])}`);
      // Start it: the app of this site with the phone's own parameters.
      check(got.phones[i].start === `${base}/Vetro/app/${new URL(p.url).search}`, `phone ${p.name}: Start it is ${got.phones[i].start}`);
    }
    check(got.sources.some(([n, href]) => n === m.sources.name && href === rel + m.sources.name), `the image's sources on the page: ${JSON.stringify(got.sources)}`);
    check(got.fetch.includes(`--tag ${m.tag}`), `the hosting how-to: ${got.fetch}`);
  }
  check(got.sources.some(([n, href]) => n === 'linux-demo' && href === `${base}/Vetro/sources/`), 'the Linux demo\'s sources on the page');
  check(got.foreign.length === 0, `the Downloads page loads from other sites: ${got.foreign}`);
  check(!got.wide, 'the Downloads page scrolls sideways at phone width');
  console.log(`Downloads page: Vetro Connect ${c.version} (${got.connect.length} files)${data.image ? `, phone image ${data.image.tag} (${got.image.length} files, ${got.phones.length} ready-made phones, sources)` : ''}, from its data.json`);
}

run(async () => {
  const site = process.argv[2] ?? join(root, 'target/pages');
  if (!existsSync(join(site, 'index.html'))) throw new Fail(`${site} missing: run tools/pages/build.sh`);

  // Every picture the site's own pages name is in the built site (the build once copied only
  // the .png files of web/site/img: a .jpg the landing and live pages used answered 404).
  for (const pageFile of ['index.html', 'live/index.html', 'downloads/index.html']) {
    const html = readFileSync(join(site, pageFile), 'utf8');
    const named = [...html.matchAll(/(?:src="|url\(["']?)([^"')#?]+\.(?:png|jpe?g|webp|svg|gif))/g)].map((m) => m[1]).filter((u) => !/^(?:[a-z]+:|\/\/|data:)/i.test(u));
    for (const u of new Set(named)) check(existsSync(join(site, dirname(pageFile), u)), `${pageFile} names ${u}, which the built site does not have`);
  }

  // GPL sources: the tarball put back together from its pieces is the declared one.
  const src = join(site, 'sources');
  const files = readdirSync(src);
  const sums = files.filter((f) => /^linux-.*\.tar\.xz\.sha256$/.test(f));
  check(sums.length === 1, `sources/: expected one linux-*.tar.xz.sha256, found ${sums}`);
  const [want, name] = readFileSync(join(src, sums[0]), 'utf8').trim().split(/\s+/);
  const parts = files.filter((f) => f.startsWith(`${name}.a`)).sort();
  check(parts.length > 1, `sources/: pieces of ${name} missing`);
  const h = createHash('sha256');
  for (const p of parts) h.update(readFileSync(join(src, p)));
  check(h.digest('hex') === want, `sources/: ${name} put back together does not have sha256 ${want}`);
  for (const f of ['README', 'defconfig', 'vetro.config', 'VERSIONS', 'index.html']) check(files.includes(f), `sources/${f} missing`);
  check(files.some((f) => /^busybox-.*\.tar\.bz2$/.test(f)), 'sources/: BusyBox sources missing');
  console.log(`GPL sources: ${name} in ${parts.length} pieces (right sha256), BusyBox and Alpine's patches`);
  // Every page of the site has the icon (without it the browser asks for
  // /favicon.ico, outside the site: a 404 in the console).
  for (const p of ['index.html', 'live/index.html', 'sources/index.html', 'docs/index.html']) {
    const icon = /<link rel="icon"[^>]* href="([^"]+)"/.exec(readFileSync(join(site, p), 'utf8'))?.[1];
    check(icon && existsSync(join(site, p, '..', icon)), `${p}: no site icon (${icon})`);
  }

  // The user guide: every page of docs/user as HTML, linked from the landing page.
  const guide = join(site, 'docs');
  const pagesMd = readdirSync(join(root, 'docs/user')).filter((f) => f.endsWith('.md'));
  for (const f of pagesMd) {
    const html = f === 'README.md' ? 'index.html' : f.replace(/\.md$/, '.html');
    check(existsSync(join(guide, html)), `docs/${html} missing (from docs/user/${f})`);
  }
  check(/href="docs\/"/.test(readFileSync(join(site, 'index.html'), 'utf8')), 'the landing page does not link the user guide');
  // Where the phone runs and how fast: one click from the landing page too.
  for (const page of ['where-it-runs.html', 'speed-and-cores.html']) {
    check(readFileSync(join(site, 'index.html'), 'utf8').includes(`href="docs/${page}"`), `the landing page does not link docs/${page}`);
  }
  const index = readFileSync(join(guide, 'index.html'), 'utf8');
  check(index.includes('<title>Vetro user guide</title>') && index.includes('href="getting-started.html"'), 'docs/index.html: title or links');
  // Every page of the guide leads back to the site, to the phone, to the source and to the support section.
  for (const href of ['../', '../app/', '../#support', 'https://github.com/1vcian/Vetro']) check(index.includes(`href="${href}"`), `docs/index.html does not link ${href}`);
  check(index.includes('href="downloads.html"'), 'docs/index.html does not link the Downloads page');
  console.log(`user guide: ${pagesMd.length} pages in docs/, linked from the landing page`);

  // The commit the site was built from, in the app page (the diagnostic report, ADR 0095).
  const build = /<meta name="vetro-build" content="([^"]*)">/.exec(readFileSync(join(site, 'app/index.html'), 'utf8'))?.[1];
  let head = null;
  try {
    head = execFileSync('git', ['-C', root, 'rev-parse', '--short=12', 'HEAD'], { encoding: 'utf8' }).trim();
  } catch {
    // not a git checkout: the stamp's form is checked alone
  }
  check(/^[0-9a-f]{12}(-dirty)?$/.test(build ?? '') && (!head || build.startsWith(head)), `app/index.html: build stamp ${build}, HEAD ${head}`);
  console.log(`app page build stamp: ${build}`);

  // The prebuilt Android snapshot (ADR 0031): if the site announces one, it
  // is the one for the site's own vetro-wasm (same key) and R2 has it with
  // that size and sha256.
  const hintPath = join(site, 'app/android-prebuilt.json');
  if (existsSync(hintPath)) {
    const hint = JSON.parse(readFileSync(hintPath, 'utf8'));
    // The hint is for the graphics path the page takes by default (ADR 0047):
    // the accelerated path's snapshot is another one, and larger.
    check(hint.gpu === (DEFAULT_GPU ?? 'swiftshader'), `android-prebuilt.json is for graphics ${hint.gpu}, the page's default is ${DEFAULT_GPU ?? 'swiftshader'}`);
    const { key } = await prebuiltKey(readFileSync(join(site, 'wasm/vetro_wasm.wasm')), hint.manifest);
    check(hint.key === key, `android-prebuilt.json: key ${hint.key}, the site's vetro-wasm has ${key}`);
    const found = await findPrebuilt(hint.manifest, key);
    check(found.info && found.info.size === hint.size && found.info.sha256 === hint.sha256, `prebuilt snapshot on R2: ${found.missing ?? 'size or sha256 differ'}`);
    console.log(`prebuilt Android snapshot (graphics ${hint.gpu}): key ${key} matches the site's vetro-wasm, ${(hint.size / 2 ** 20).toFixed(0)} MiB on R2`);
  } else {
    console.log('prebuilt Android snapshot: none announced (the app cold boots Android)');
  }

  const chrome = findChrome();
  if (!chrome) {
    const msg = 'SKIP: Chrome not found (VETRO_CHROME): site not tried in the browser';
    if (process.env.VETRO_REQUIRE_BROWSER === '1') throw new Fail(msg);
    console.log(msg);
    return;
  }
  const port = Number(process.env.VETRO_WEB_PORT ?? 0);
  const srv = await serve({ mounts: [['/Vetro/', site]], isolation: false, port });
  const profile = mkdtempSync(join(tmpdir(), 'vetro-chrome-'));
  const { proc, cdp } = await launch(chrome, profile);
  try {
    const { page } = await openPage(cdp, `${srv.url}/Vetro/`);
    const links = await page.waitFor('landing page', () => page.eval(`(() => { const b = [...document.querySelectorAll('a.button')];
      const hrefs = [...document.querySelectorAll('a[href]')].map((a) => a.href);
      // The whole document parsed: the buttons come before the support
      // section, and a read in between saw no crypto items (CI run on c1f7cc7).
      return b.length && document.readyState !== 'loading' && { buttons: b.map((a) => [a.textContent, a.href]), demo: document.querySelector('a.demo')?.href ?? '', hrefs,
        // Nothing from another site until the visitor presses play on the
        // demo video (ADR 0108): the page says so about itself.
        foreign: [...document.querySelectorAll('script[src], link[href], img[src], iframe[src]')].map((e) => e.src || e.href).filter((u) => !u.startsWith(location.origin)),
        crypto: [...document.querySelectorAll('.crypto-item')].map((e) => [e.querySelector('.c-name')?.textContent, e.querySelector('code')?.textContent, e.querySelector('img')?.getAttribute('src')]),
        wide: document.documentElement.scrollWidth > document.documentElement.clientWidth }; })()`), 30_000);
    // ADR 0090: the prefetch lists the site ships, as the app's Worker asks
    // for them (`prefetch/<path>` next to app/worker.mjs): served, and the
    // module naming them is the site's.
    const lists = await page.eval(`(async () => {
      const worker = new URL('app/worker.mjs', location.href);
      const { SITE_PREFETCH_LISTS: names } = await import(new URL('prefetch/lists.mjs', worker).href);
      const got = [];
      for (const rel of names) {
        const r = await fetch(new URL('prefetch/' + rel, worker));
        const j = r.ok ? await r.json().catch(() => null) : null;
        got.push([rel, r.status, j?.format ?? null, j && rel.endsWith('/' + j.key + '.blocks.json')]);
      }
      return got;
    })()`);
    check(lists.length > 0, 'the site ships no prefetch list (web/app/prefetch/lists.mjs)');
    for (const [rel, status, format, named] of lists) check(status === 200 && format === 'vetro-prefetch' && named, `app/prefetch/${rel}: status ${status}, format ${format}, key in its name ${named}`);
    console.log(`prefetch lists served by the site: ${lists.length}`);
    // Bitcoin and Monero: the address and its QR code, served by the site.
    check(JSON.stringify(links.crypto.map((c) => c[0])) === '["Bitcoin","Monero"]' && links.crypto.every((c) => c[1]?.length > 30), `support in crypto: ${JSON.stringify(links.crypto)}`);
    for (const [, , src] of links.crypto) check(existsSync(join(site, src)), `the landing page's ${src} is not in the site`);
    check(JSON.stringify(links.buttons) === JSON.stringify([['Vetro Analysis', `${srv.url}/Vetro/app/`]]), `one button, Vetro Analysis to app/: ${JSON.stringify(links.buttons)}`);
    check(links.demo === `${srv.url}/Vetro/app/?os=linux`, `the Linux demo link: ${links.demo}`);
    // The source, the two ways to support the project, Vetro Connect's
    // downloads, and no link to a page of the site that does not exist.
    for (const u of ['https://github.com/1vcian/Vetro', 'https://github.com/sponsors/1vcian', 'https://buymeacoffee.com/1vcian', 'https://github.com/1vcian/Vetro/releases']) {
      check(links.hrefs.includes(u), `the landing page does not link ${u}`);
    }
    for (const u of new Set(links.hrefs.filter((h) => h.startsWith(`${srv.url}/Vetro/`)).map((h) => h.split('#')[0].split('?')[0]))) {
      const rel = u.slice(`${srv.url}/Vetro/`.length);
      check(existsSync(join(site, rel.endsWith('/') || rel === '' ? `${rel}index.html` : rel)), `the landing page links ${rel || '/'}, which the site does not have`);
    }
    check(links.foreign.length === 0, `the landing page loads from other sites: ${links.foreign}`);
    check(!links.wide, 'the landing page scrolls sideways');
    check(links.hrefs.includes(`${srv.url}/Vetro/downloads/`) && links.hrefs.includes(`${srv.url}/Vetro/downloads/#connect`), 'the landing page does not link the Downloads page');
    console.log(await checkLandingVideo(cdp, srv.url));
    console.log(await checkLandingVideo(cdp, srv.url, { width: 375, height: 800 }));
    await checkDownloads(page, cdp, srv.url, site);
    // The button: the phone starts by itself, nothing to choose.
    await page.eval(`location.href = ${JSON.stringify(links.buttons[0][1])}`);
    const START = `(() => window.vetroState && { progress: window.vetroState.progress ?? '', kind: document.getElementById('progress-line').dataset.kind,
      support: window.vetroState.support, form: document.getElementById('setup').checkVisibility(), tools: document.getElementById('tools').open })()`;
    const phone = await page.waitFor('the phone starting by itself', async () => {
      const r = await page.eval(START);
      if (r?.kind === 'error') {
        // R2 refuses origins other than :8080 (CORS): the page did start the phone.
        if (port !== 8080 && r.progress.includes('Failed to fetch')) return { ...r, refused: true };
        throw new Fail(`the default page failed: ${JSON.stringify(r)}`);
      }
      return r && /^(Downloading the phone|Ready)|Starting the phone from scratch/.test(r.progress) ? r : null;
    }, 120_000);
    check(!phone.form && !phone.tools && JSON.stringify(phone.support) === '[]', `the default page: ${JSON.stringify(phone)}`);
    console.log(`Launch Vetro: the phone starts by itself ("${phone.progress}"), no form, Tools closed, no browser notice` +
      (phone.refused ? ` (R2 refused origin ${srv.url}: VETRO_WEB_PORT=8080 to check the download too)` : ''));
    // The live demo (ADR 0052): the phone starts only on request, then the
    // frame replaces the poster (the poster stayed on top of it once).
    await page.eval(`location.href = ${JSON.stringify(`${srv.url}/Vetro/live/`)}`);
    const before = await page.waitFor('the live demo page', () => page.eval(`(() => { const f = document.getElementById('live');
      // Until the navigation is done this is still the app, which has a #live of its own.
      if (!f || !document.getElementById('poster')) return null;
      // The snippet is filled by the page's script: wait for it (CI read it empty once).
      if (!document.getElementById('snippet')?.textContent.includes('src=')) return null;
      return { src: f.getAttribute('src'), frame: f.checkVisibility(), poster: document.getElementById('poster').checkVisibility(),
        snippet: document.getElementById('snippet').textContent }; })()`), 30_000);
    check(!before.src && !before.frame && before.poster, `live demo before Start: ${JSON.stringify(before)}`);
    // Home screen preselected (ADR 0052, amendment of 2026-12-03): the frame
    // asks for the demo phone, the snippet stays the plain phone for other sites.
    check(before.snippet.includes('src="https://1vcian.me/Vetro/app/?embed=1"'), `live demo snippet: ${before.snippet}`);
    // The phone's frame is isolated by Document-Isolation-Policy (ADR 0076):
    // an agent cluster of its own, which the page cannot reach into
    // synchronously, so its state is read through its own target.
    const { frame: phoneFrame, done: unfollow } = await followFrame(cdp, page);
    const inPhone = async (expr) => {
      if (phoneFrame.s) return phoneFrame.eval(expr);
      return page.eval(`(() => { const window = document.getElementById('live').contentWindow; return ${expr}; })()`);
    };
    await page.eval("document.getElementById('start').click()");
    const after = await page.eval(`(() => { const f = document.getElementById('live'); const r = f.getBoundingClientRect();
      return { src: f.src, frame: f.checkVisibility(), poster: document.getElementById('poster').checkVisibility(),
        top: document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2) === f }; })()`);
    check(after.src === `${srv.url}/Vetro/app/?embed=1&demo=1` && after.frame && !after.poster && after.top, `live demo after Start: ${JSON.stringify(after)}`);
    // Another app: asked of the running phone, not a reload (a reload restored
    // the saved phone with the previous app and started over).
    await page.waitFor('the embedded phone started', () => inPhone('window.vetroState?.progress ?? null').catch(() => null), 60_000);
    // Chrome 137+ (DIP), auto picking more than one core (6+ threads): the
    // phone's frame is cross-origin isolated, in a page that is not.
    const { product } = await cdp.send('Browser.getVersion');
    const chromeMajor = Number(/Chrome\/(\d+)/.exec(product)?.[1] ?? 0);
    const iso = await page.waitFor('the phone frame isolated', async () => {
      const r = await inPhone('({ coi: crossOriginIsolated, threads: navigator.hardwareConcurrency })').catch(() => null);
      return r && (r.coi || chromeMajor < 137 || r.threads < 6) ? r : null;
    }, 60_000);
    check(!(await page.eval('crossOriginIsolated')), 'the live demo page itself is isolated');
    console.log(`live demo: the phone's frame ${iso.coi ? 'is cross-origin isolated (Document-Isolation-Policy)' : `is not isolated (${product}, ${iso.threads} threads)`}`);
    await page.eval("document.querySelector('[data-app=\"flowit\"]').click()");
    const asked = await page.waitFor('the switch to Flowit', async () => {
      const r = await inPhone('window.vetroState?.embedRequest ?? null').catch(() => null);
      return r ? { r, src: await page.eval("document.getElementById('live').src") } : null;
    }, 10_000);
    unfollow();
    check(asked.r.app === 'flowit' && asked.src === after.src, `live demo, Flowit: ${JSON.stringify(asked)}`);
    const snip = await page.waitFor('the snippet for Flowit', () => page.eval("(() => { const t = document.getElementById('snippet').textContent; return t.includes('app=flowit') ? t : null; })()"), 10_000)
      .catch(() => page.eval("document.getElementById('snippet').textContent"));
    check(snip.includes('src="https://1vcian.me/Vetro/app/?embed=1&app=flowit"'), `live demo snippet for Flowit: ${snip}`);
    console.log('live demo: the phone starts on request, the frame on top, the snippet for the chosen app');
    // Embedded phone (ADR 0052): only the screen, the progress line on it,
    // the button bar with the link to Vetro, the light phone profile, and
    // the URL's app waiting for the phone.
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 360, height: 680, deviceScaleFactor: 1, mobile: false }, page.s);
    await page.eval(`location.href = ${JSON.stringify(`${srv.url}/Vetro/app/?embed=1&app=minesweeper`)}`);
    const EMBED = `(() => { const v = (id) => document.getElementById(id)?.checkVisibility() ?? false;
      if (!document.getElementById('screen-box') || !window.vetroState || !window.vetroAndroid?.state().profile) return null;
      const box = document.getElementById('screen-box').getBoundingClientRect();
      return {
        progress: window.vetroState.progress ?? '', kind: document.getElementById('progress-line').dataset.kind,
        profile: window.vetroAndroid.state().profile.id,
        visible: ['screen', 'embed-note', 'progress-line', 'nav', 'embed-badge'].filter(v),
        landscape: document.documentElement.dataset.screen === 'landscape',
        hidden: ['setup', 'tools', 'android-box', 'connect-guide', 'power', 'net-hint'].filter((id) => !v(id)),
        header: document.querySelector('header').checkVisibility(), footer: document.querySelector('.app-foot').checkVisibility(),
        badge: document.getElementById('embed-badge').href, box: [box.left, box.top, box.width, box.height],
        scrolls: document.documentElement.scrollWidth > innerWidth || document.documentElement.scrollHeight > innerHeight }; })()`;
    const emb = await page.waitFor('the embedded phone', async () => {
      const r = await page.eval(EMBED);
      if (r?.kind === 'error' && !(port !== 8080 && r.progress.includes('Failed to fetch'))) throw new Fail(`the embedded page failed: ${JSON.stringify(r)}`);
      return r?.progress ? r : null;
    }, 120_000);
    check(emb.profile === 'phone-light', `embedded: profile ${emb.profile}, wanted phone-light`);
    // Back/Home/Recents only for a landscape screen: in portrait Android draws its own.
    const wanted = ['screen', 'embed-note', 'progress-line', ...(emb.landscape ? ['nav'] : []), 'embed-badge'];
    check(JSON.stringify(emb.visible) === JSON.stringify(wanted), `embedded: visible ${emb.visible}`);
    check(emb.hidden.length === 6 && !emb.header && !emb.footer, `embedded: everything else hidden (${emb.hidden}, header ${emb.header}, footer ${emb.footer})`);
    check(emb.badge === 'https://1vcian.me/Vetro/', `embedded: the link to Vetro is ${emb.badge}`);
    // 360 wide: the 9:16 screen (640) and the 40-pixel bar fill the frame exactly.
    check(emb.box.every((x, i) => Math.abs(x - [0, 0, 360, 680][i]) < 1) && !emb.scrolls, `embedded: the phone's box ${emb.box} in 360 x 680, scrolls ${emb.scrolls}`);
    console.log(`embedded phone: light phone profile, only the screen and its bar in 360 x 680 ("${emb.progress}")`);
    // Why this start is not the usual one stays in the frame while the boot's
    // phases replace the line (it was gone within 2 s, for a 15-minute cold
    // boot): a device profile that does not exist, and software graphics
    // (no ready-made phone without WebGL2). The status line says the same
    // without jargon. Needs R2 (the image's manifest): port 8080 only.
    if (port === 8080) {
      await page.eval(`location.href = ${JSON.stringify(`${srv.url}/Vetro/app/?embed=1&gpu=swiftshader&profile=nosuch`)}`);
      const NOTE = `(() => window.vetroState && document.getElementById('progress-note') && { progress: window.vetroState.progress ?? '',
        kind: document.getElementById('progress-line').dataset.kind, note: document.getElementById('progress-note').textContent,
        noteShown: document.getElementById('progress-note').checkVisibility(), frame: document.getElementById('embed-note').checkVisibility(),
        status: document.getElementById('status').textContent })()`;
      const cold = await page.waitFor('a boot phase on the cold boot\'s line', async () => {
        const r = await page.eval(NOTE);
        if (r?.kind === 'error') throw new Fail(`the cold boot failed: ${JSON.stringify(r)}`);
        return r && /^Starting the phone from scratch \(about 15 minutes/.test(r.progress) ? r : null;
      }, 240_000);
      check(cold.noteShown && cold.frame && cold.note.includes('There is no device profile "nosuch"') && cold.note.includes("Ready-made phones need the browser's WebGL2 graphics"),
        `embedded cold boot: the reasons under the phases: ${JSON.stringify(cold)}`);
      check(!/vetro-wasm|prebuilt/.test(cold.status), `embedded cold boot: jargon in the status line: ${cold.status}`);
      console.log(`embedded cold boot (gpu=swiftshader, profile=nosuch): "${cold.progress}", under it "${cold.note}"`);
    }
    await cdp.send('Emulation.clearDeviceMetricsOverride', {}, page.s);
    // The Linux demo link.
    const t0 = Date.now();
    await page.eval(`location.href = ${JSON.stringify(links.demo)}`);
    await page.waitFor('the Linux demo page', () => page.eval("location.search === '?os=linux' && !!window.vetroState"), 30_000);
    let at = await page.until('# ');
    const ms = Date.now() - t0;
    // Pages sends no COOP/COEP: the app's service worker isolates the page
    // for the default cores (`auto`, ADR 0042) on a host with 6+ threads, and
    // the cores then run in parallel; with fewer threads it stays as it is.
    const isolated = await page.eval('crossOriginIsolated');
    const threads = await page.eval('navigator.hardwareConcurrency');
    check(isolated === (threads >= 6), `the Linux demo page: isolated ${isolated} with ${threads} threads`);
    if (isolated) await page.waitFor('the cores in parallel', async () => ((await page.state())?.stats?.parallelCores ?? 0) >= 2 || null, 60_000);
    await page.type('uname -sr');
    at = await page.until('Linux 6.18', at);
    const state = await page.state();
    check(state.boot?.mode === 'cold', `expected a cold boot: ${JSON.stringify(state.boot)}`);
    // The site's network inspector (ABI 8): a guest request shows up.
    await page.type('udhcpc -i eth0 -n -q >/dev/null && wget -q -O /dev/null http://pages.vetro.test/prova; echo RETE-$((1+1))');
    at = await page.until('RETE-2', at);
    const req = await page.waitFor('request in the inspector', async () =>
      (await page.eval('window.vetroAnalysis.state().requests'))?.requests.find((r) => r.host === 'pages.vetro.test'), 30_000);
    check(req.method === 'GET' && req.path === '/prova' && req.status === 200, `inspector: ${JSON.stringify(req)}`);
    // The sinkhole's response is empty (Content-Length: 0, no Content-Type):
    // "0 B" in the list for both bodies, type from the content (the
    // inspector's own label, "empty").
    const cells = await page.waitFor('row in the table', () => page.eval(`(() => {
      const r = document.querySelector('#net-table tr[data-i="${req.i}"]');
      return r ? [...r.cells].slice(6, 9).map((c) => c.textContent) : null;
    })()`), 10_000);
    check(JSON.stringify(cells) === JSON.stringify(['0 B', '0 B', 'empty']), `request, response, type cells: ${JSON.stringify(cells)}`);
    console.log(`site under /Vetro/ without COOP/COEP: shell in ${(ms / 1000).toFixed(2)} s, the console answers, the inspector sees the network (empty bodies: 0 B)`);
    // Last, as it registers the app's service worker in this profile: the
    // landing page after the app pages, with that worker in place.
    console.log(await checkLandingNotIsolated(cdp, srv.url));
  } finally {
    await srv.close();
    await closeChrome(proc, cdp, profile);
  }
});
