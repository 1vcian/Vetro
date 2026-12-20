#!/usr/bin/env node
// The demo video on the landing page (ADR 0108), in headless Chrome:
//
// - before the press the page has requested nothing from another origin and
//   has no frame; the play button is a link to the video on YouTube (what a
//   visitor without scripts gets), a button to assistive technology, with
//   "YouTube" in its name and in the caption;
// - a real click puts exactly one frame in place of the picture, with the
//   privacy-enhanced address, autoplay, the attributes a YouTube embed needs
//   and the picture's box (nothing moves); the picture and the play button
//   are hidden, the small phone does not cover the player, focus is on Close;
// - Close and Escape remove the frame (the video stops), the picture and the
//   button come back, focus goes back to the button; Enter and Space open it;
// - the same at a narrow width;
// - isolation (`checkLandingNotIsolated`): the app's coi-serviceworker,
//   registered as the app registers it, isolates documents under app/ and
//   cannot control the landing page (scope app/, and GitHub Pages sends no
//   Service-Worker-Allowed header), so the landing page stays without
//   COOP/COEP and the player's frame is not blocked there.
//
// Every request to another origin is answered by the test itself (Fetch
// domain) with a stub page: nothing reaches YouTube, and the test does not
// depend on YouTube answering (hosted runners may be refused).
//
//   node tests/web/landing-video.mjs [site]
//
// `site` is a built site (tools/pages/build.sh, target/pages); without one,
// web/site at /Vetro/ and web/app at /Vetro/app/, which is all the landing
// page and the service worker need. tests/web/pages.mjs runs the same checks
// on the built site in CI.

import { existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { serve } from '../../tools/web-serve.mjs';
import { closeChrome, findChrome, launch, Page } from './chrome.mjs';
import { check, Fail, root, run } from './lib.mjs';

export const VIDEO_ID = 'N92bBW48z6g';
export const EMBED = `https://www.youtube-nocookie.com/embed/${VIDEO_ID}?autoplay=1&rel=0&playsinline=1`;
const WATCH = `https://www.youtube.com/watch?v=${VIDEO_ID}`;
const STUB = Buffer.from('<!doctype html><meta charset="utf-8"><title>stub player</title><p>stub player (tests/web/landing-video.mjs)</p>').toString('base64');

/**
 * A new tab whose requests to origins other than `base` are answered with
 * the stub (and recorded). `foreign`: every other-origin request the tab
 * made, in order; `iframes()`: the tab's out-of-process frames' addresses.
 */
async function openStubbedTab(cdp, base) {
  const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
  const page = new Page(cdp, sessionId);
  const origin = new URL(base).origin;
  const foreign = [];
  const listener = (method, params, s) => {
    if (s !== sessionId) return;
    if (method === 'Network.requestWillBeSent') {
      const u = params.request.url;
      if (!u.startsWith(origin) && !u.startsWith('data:') && !u.startsWith('about:')) foreign.push(u);
    } else if (method === 'Fetch.requestPaused') {
      const u = params.request.url;
      const reply = u.startsWith(origin)
        ? cdp.send('Fetch.continueRequest', { requestId: params.requestId }, sessionId)
        : cdp.send('Fetch.fulfillRequest', { requestId: params.requestId, responseCode: 200, responseHeaders: [{ name: 'Content-Type', value: 'text/html; charset=utf-8' }], body: STUB }, sessionId);
      if (!u.startsWith(origin) && !foreign.includes(u)) foreign.push(u);
      reply.catch(() => {});
    }
  };
  cdp.events.add(listener);
  await cdp.send('Page.enable', {}, sessionId);
  await cdp.send('Network.enable', {}, sessionId);
  await cdp.send('Fetch.enable', { patterns: [{ urlPattern: '*' }] }, sessionId);
  const iframes = async () => (await cdp.send('Target.getTargets')).targetInfos.filter((t) => t.type === 'iframe').map((t) => t.url);
  const done = async () => {
    cdp.events.delete(listener);
    await cdp.send('Target.closeTarget', { targetId }).catch(() => {});
  };
  return { page, foreign, iframes, done };
}

/** The hero's state, as the checks need it. */
const STATE = `(() => {
  const q = (s) => document.querySelector(s);
  const rect = (e) => { if (!e) return null; const r = e.getBoundingClientRect(); return [r.left, r.top, r.width, r.height].map((x) => Math.round(x * 10) / 10); };
  const vis = (e) => !!e && e.checkVisibility({ visibilityProperty: true });
  const frames = [...document.querySelectorAll('iframe')];
  const f = frames[0] ?? null;
  const shot = q('.showcase .shot'), play = q('.showcase .play'), mini = q('.showcase .mini-phone'), close = q('.showcase .video-close');
  const fr = f && f.getBoundingClientRect();
  return {
    ready: document.readyState === 'complete',
    frames: frames.length,
    frame: f && { src: f.getAttribute('src'), allow: f.getAttribute('allow'), allowfullscreen: f.hasAttribute('allowfullscreen'),
      referrerpolicy: f.getAttribute('referrerpolicy'), title: f.getAttribute('title'), rect: rect(f),
      top: document.elementFromPoint(fr.left + fr.width / 2, fr.top + fr.height / 2) === f },
    shot: { visible: vis(shot), rect: rect(shot) },
    window: rect(q('.showcase .window')),
    play: { visible: vis(play), rect: rect(play), href: play?.href, role: play?.getAttribute('role'), name: play?.textContent.replace(/\\s+/g, ' ').trim(),
      top: !!play && document.elementFromPoint(...(() => { const r = play.getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2]; })())?.closest('.play') === play },
    mini: { visible: vis(mini), rect: rect(mini) },
    close: { visible: vis(close), name: close?.textContent.replace(/\\s+/g, ' ').trim() },
    focus: document.activeElement === play ? 'play' : document.activeElement === close ? 'close' : document.activeElement?.tagName.toLowerCase() ?? null,
    caption: q('.window-caption')?.textContent ?? '',
    wide: document.documentElement.scrollWidth > document.documentElement.clientWidth,
  };
})()`;

const overlap = (a, b) => !!a && !!b && a[0] < b[0] + b[2] && b[0] < a[0] + a[2] && a[1] < b[1] + b[3] && b[1] < a[1] + a[3];
const same = (a, b) => !!a && !!b && a.every((x, i) => Math.abs(x - b[i]) <= 1);

async function click(page, rect) {
  const x = rect[0] + rect[2] / 2;
  const y = rect[1] + rect[3] / 2;
  for (const type of ['mousePressed', 'mouseReleased']) await page.cdp.send('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1 }, page.s);
  // The pointer off the window again: its hover lift (1.5 px) is not a layout change.
  await page.cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 1, y: 1 }, page.s);
  await new Promise((ok) => setTimeout(ok, 400)); // the lift's transition (.22 s)
}

async function key(page, key, code, vk, text) {
  const base = { key, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk };
  await page.cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', ...base, ...(text ? { text } : {}) }, page.s);
  await page.cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', ...base }, page.s);
}

/** The player open: one frame, its attributes, the picture's box, nothing covering it. */
function checkOpen(st, before, how) {
  check(st.frames === 1 && st.frame, `${how}: ${st.frames} frames on the page, wanted 1`);
  const f = st.frame;
  check(f.src === EMBED, `${how}: the player's address is ${f.src}, wanted ${EMBED}`);
  const allow = (f.allow ?? '').split(';').map((s) => s.trim());
  for (const a of ['autoplay', 'encrypted-media', 'fullscreen', 'picture-in-picture']) check(allow.includes(a), `${how}: allow="${f.allow}" lacks ${a}`);
  check(f.allowfullscreen && f.referrerpolicy === 'strict-origin-when-cross-origin' && /YouTube/.test(f.title ?? ''),
    `${how}: allowfullscreen ${f.allowfullscreen}, referrerpolicy ${f.referrerpolicy}, title ${f.title}`);
  check(same(f.rect, before.shot.rect) && same(st.shot.rect, before.shot.rect) && same(st.window, before.window),
    `${how}: the layout moved: player ${f.rect}, picture ${st.shot.rect} (was ${before.shot.rect}), window ${st.window} (was ${before.window})`);
  check(!st.shot.visible && !st.play.visible, `${how}: picture visible ${st.shot.visible}, play button visible ${st.play.visible}`);
  check(f.top && !(st.mini.visible && overlap(st.mini.rect, f.rect)), `${how}: the player is covered (top ${f.top}, small phone ${JSON.stringify(st.mini)})`);
  check(st.close.visible && st.close.name === 'Close the video' && st.focus === 'close', `${how}: close ${JSON.stringify(st.close)}, focus on ${st.focus}`);
}

/** The picture back: no frame, the button on top, focus on it. */
function checkClosed(st, before, how) {
  check(st.frames === 0, `${how}: ${st.frames} frames left on the page`);
  check(st.shot.visible && st.play.visible && st.play.top && !st.close.visible && st.focus === 'play',
    `${how}: picture ${st.shot.visible}, button ${st.play.visible}/${st.play.top}, close ${st.close.visible}, focus on ${st.focus}`);
  check(same(st.shot.rect, before.shot.rect) && same(st.window, before.window), `${how}: the layout moved: ${st.shot.rect} / ${st.window}`);
  check(st.mini.visible === before.mini.visible, `${how}: the small phone did not come back`);
}

/**
 * The landing page at `base`/Vetro/ at `width` CSS pixels: the whole cycle
 * above. Returns a line for the log.
 */
export async function checkLandingVideo(cdp, base, { width = 1400, height = 1000 } = {}) {
  const tab = await openStubbedTab(cdp, base);
  const { page } = tab;
  try {
    await cdp.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false }, page.s);
    await cdp.send('Page.navigate', { url: `${base}/Vetro/` }, page.s);
    let before = await page.waitFor('the landing page', async () => {
      const st = await page.eval(STATE).catch(() => null);
      // Complete: the picture loaded, and anything the page would fetch on its own asked for.
      return st?.ready && st.play.rect ? st : null;
    }, 30_000);
    // The picture in view (at a narrow width it is under the text).
    await page.eval("document.querySelector('.showcase').scrollIntoView({ block: 'center', behavior: 'instant' })");
    await new Promise((ok) => setTimeout(ok, 500));
    before = await page.eval(STATE);
    check(tab.foreign.length === 0, `before the press the landing page requested from other origins: ${tab.foreign}`);
    check(before.frames === 0, `before the press the landing page has ${before.frames} frames`);
    check(before.play.href === WATCH && before.play.role === 'button' && before.play.name === 'Play the demo video, from YouTube',
      `the play button: ${JSON.stringify(before.play)}`);
    check(before.play.visible && before.play.top && before.shot.visible, `the play button is not on top of the picture: ${JSON.stringify(before)}`);
    // Centred on the picture.
    const pc = [before.play.rect[0] + before.play.rect[2] / 2, before.play.rect[1] + before.play.rect[3] / 2];
    const sc = [before.shot.rect[0] + before.shot.rect[2] / 2, before.shot.rect[1] + before.shot.rect[3] / 2];
    check(Math.abs(pc[0] - sc[0]) <= 1 && Math.abs(pc[1] - sc[1]) <= 1, `the play button is not centred on the picture: ${pc} vs ${sc}`);
    check(before.caption.startsWith('The real thing: the phone at its home screen, in Chrome on a Mac.') && before.caption.includes('from YouTube'),
      `the caption: ${before.caption}`);
    check(!before.close.visible && !before.wide, `before the press: close ${before.close.visible}, sideways scroll ${before.wide}`);

    // 1. A click; Close.
    await click(page, before.play.rect);
    let st = await page.eval(STATE);
    checkOpen(st, before, 'after a click');
    // The frame committed with the player's address (the stub, in its own process): not blocked.
    const loaded = await page.waitFor('the player\'s frame', async () => ((await tab.iframes()).some((u) => u === EMBED) ? true : null), 15_000);
    check(loaded && tab.foreign.includes(EMBED), `the player's request: ${tab.foreign}`);
    await click(page, (await page.eval("(() => { const r = document.querySelector('.video-close').getBoundingClientRect(); return [r.left, r.top, r.width, r.height]; })()")));
    checkClosed(await page.eval(STATE), before, 'after Close');
    // 2. Enter on the focused button; Escape.
    await key(page, 'Enter', 'Enter', 13, '\r');
    checkOpen(await page.eval(STATE), before, 'after Enter');
    await key(page, 'Escape', 'Escape', 27);
    checkClosed(await page.eval(STATE), before, 'after Escape');
    // 3. Space; Escape.
    await key(page, ' ', 'Space', 32, ' ');
    checkOpen(await page.eval(STATE), before, 'after Space');
    await key(page, 'Escape', 'Escape', 27);
    st = await page.eval(STATE);
    checkClosed(st, before, 'after Space and Escape');
    check(tab.foreign.every((u) => u === EMBED), `requests to other origins besides the player's frame: ${tab.foreign}`);
    return `landing page video at ${width} px: no request to another origin before play, one player frame (${EMBED}) in the picture's box ` +
      `${before.shot.rect.slice(2).join(' x ')}, small phone ${before.mini.visible ? 'hidden while it plays' : 'not shown at this width'}; Close, Escape, Enter, Space`;
  } finally {
    await tab.done();
  }
}

/**
 * The landing page after the app's service worker is registered as the app
 * registers it (app/coi-serviceworker.js, its default scope): the worker
 * isolates a document under app/, it does not control the landing page (and
 * cannot be given its scope), and the landing page is not isolated, so the
 * player's frame is not blocked there.
 */
export async function checkLandingNotIsolated(cdp, base) {
  const tab = await openStubbedTab(cdp, base);
  const { page } = tab;
  try {
    await cdp.send('Page.navigate', { url: `${base}/Vetro/` }, page.s);
    await page.waitFor('the landing page', () => page.eval("document.readyState === 'complete' && !!document.querySelector('.play')").catch(() => null), 30_000);
    const reg = await page.eval(`(async () => {
      const r = await navigator.serviceWorker.register('app/coi-serviceworker.js');
      const w = r.installing ?? r.waiting ?? r.active;
      if (w.state !== 'activated') await new Promise((ok) => w.addEventListener('statechange', () => w.state === 'activated' && ok()));
      const wider = await navigator.serviceWorker.register('app/coi-serviceworker.js', { scope: './' }).then(() => 'registered', (e) => e.name);
      return { scope: r.scope, wider };
    })()`, { ms: 30_000 });
    check(reg.scope === `${base}/Vetro/app/` && reg.wider === 'SecurityError', `the app's service worker: ${JSON.stringify(reg)}`);
    // Inside its scope the worker isolates the document (the control case).
    await cdp.send('Page.navigate', { url: `${base}/Vetro/app/coi-serviceworker.js` }, page.s);
    const inApp = await page.waitFor('a document under app/', () => page.eval(`location.pathname.endsWith('/app/coi-serviceworker.js') && document.readyState === 'complete'
      && { controlled: !!navigator.serviceWorker.controller, coi: crossOriginIsolated }`).catch(() => null), 30_000);
    check(inApp.controlled && inApp.coi, `a document under app/ with the worker: ${JSON.stringify(inApp)}`);
    await cdp.send('Page.navigate', { url: `${base}/Vetro/` }, page.s);
    const landing = await page.waitFor('the landing page again', () => page.eval(`location.pathname === '/Vetro/' && document.readyState === 'complete' && !!document.querySelector('.play')
      && { controlled: !!navigator.serviceWorker.controller, coi: crossOriginIsolated }`).catch(() => null), 30_000);
    check(!landing.controlled && !landing.coi, `the landing page after the app's worker: ${JSON.stringify(landing)}`);
  } finally {
    await tab.done();
  }
  // And the player plays there: the whole cycle, with the worker registered.
  await checkLandingVideo(cdp, base);
  return "landing page with the app's service worker registered (scope app/, a wider scope refused): not controlled, not isolated, the player's frame loads";
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  run(async () => {
    const site = process.argv[2];
    const mounts = site
      ? [['/Vetro/', site]]
      : [['/Vetro/app/', join(root, 'web/app')], ['/Vetro/', join(root, 'web/site')]];
    if (site) check(existsSync(join(site, 'index.html')), `${site}: no index.html`);
    const chrome = findChrome();
    if (!chrome) {
      const msg = 'SKIP: Chrome not found (VETRO_CHROME): landing page video not tried';
      if (process.env.VETRO_REQUIRE_BROWSER === '1') throw new Fail(msg);
      console.log(msg);
      return;
    }
    const srv = await serve({ mounts, isolation: false, port: 0 });
    const profile = mkdtempSync(join(tmpdir(), 'vetro-chrome-'));
    const { proc, cdp } = await launch(chrome, profile);
    try {
      console.log(await checkLandingVideo(cdp, srv.url));
      console.log(await checkLandingVideo(cdp, srv.url, { width: 375, height: 800 }));
      console.log(await checkLandingNotIsolated(cdp, srv.url));
    } finally {
      await srv.close();
      await closeChrome(proc, cdp, profile);
    }
  });
}
