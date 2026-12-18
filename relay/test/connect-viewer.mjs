#!/usr/bin/env node
// M7: the local Android's viewer (relay/py/vetro_connect/viewer: Connect's
// own page /machine/ and the workspace /machine/app/) in headless Chrome,
// against a fake Connect: /machine/status, /machine/touch and the adb
// endpoints recorded, /machine/display a fake VNC server (RFB 3.8, no
// authentication) whose framebuffer is a portrait or a landscape phone. The
// files are served at the paths LocalMachine.http serves them at
// (relay/py/tests/test_machine.py checks that map).
//
// - The mouse wheel and the trackpad scroll as on the phone in the browser
//   (web/app/wheel.mjs): small trackpad motion touches nothing; a wheel tick
//   is a drag of one finger on /machine/touch (begin, updates against the
//   wheel, end); VNC never gets wheel buttons. A lifted finger whose POST
//   fails is sent again (rc.4 dropped it: the finger stayed down).
// - The key leaves the address bar once read (web/app/local-key.mjs).
// - The layout of the embedded phone: the screen at the display's aspect
//   ratio, a thin strip right under it with Power; Back, Home and Recents in
//   the strip only when Android draws none (systemNavBar: a portrait screen
//   draws them, and so does Connect's 960 x 600 screen at 160 dpi, a 600 dp
//   tablet with its taskbar, since Connect 0.1.1; an 800 x 480 landscape
//   screen does not). Back and Home are VNC keys, Recents goes through adb.
// - Rotation (ADR 0081 amendment): when the status says the display is turned
//   (rotation 3, then 1) the 960 x 600 frame is shown upright in a portrait
//   box, the keys stay, and a tap where the visitor sees it reaches the
//   physical point toPhysical gives; back to rotation 0, landscape again.
//
// Chrome: VETRO_CHROME, otherwise the usual paths (SKIP without it; with
// VETRO_REQUIRE_BROWSER=1 an error).
//
//   node relay/test/connect-viewer.mjs

import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { extname, join, normalize } from 'node:path';
import { check, Fail, root, run } from '../../tests/web/lib.mjs';
import { toPhysical } from '../../web/app/rotation.mjs';
import { closeChrome, findChrome, launch, openPage } from '../../tests/web/chrome.mjs';

const VIEWER = join(root, 'relay/py/vetro_connect/viewer');
const WEB = join(root, 'web');
const KEY = 'test-session-key-0123';
const TYPES = { '.html': 'text/html', '.css': 'text/css', '.js': 'text/javascript', '.mjs': 'text/javascript', '.png': 'image/png' };

/** The file LocalMachine.http answers `path` with, or null. */
function locate(path) {
  const fixed = {
    '/machine/': 'index.html', '/machine/app/main.mjs': 'workspace.js', '/machine/app/local-files.js': 'local-files.js',
  };
  if (fixed[path]) return join(VIEWER, fixed[path]);
  if (path === '/machine/adb.mjs') return join(WEB, 'node/adb.mjs');
  if (path === '/machine/app/') return join(WEB, 'app/index.html');
  if (path.startsWith('/machine/app/') || path.startsWith('/machine/node/')) return join(WEB, normalize(path.slice('/machine/'.length)));
  if (/^\/machine\/[\w.-]+\.(js|css)$/.test(path)) return join(VIEWER, path.slice('/machine/'.length));
  return null;
}

/** A fake VNC server on an upgraded socket: RFB 3.8, security None, a `width` x `height` framebuffer. */
function vnc(socket, head, req, { width, height, log }) {
  const accept = createHash('sha1').update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
  const protocol = req.headers['sec-websocket-protocol']?.split(',')[0].trim();
  socket.write(['HTTP/1.1 101 Switching Protocols', 'Upgrade: websocket', 'Connection: Upgrade', `Sec-WebSocket-Accept: ${accept}`,
    ...(protocol ? [`Sec-WebSocket-Protocol: ${protocol}`] : []), '', ''].join('\r\n'));
  const send = (bytes) => {
    const len = bytes.length;
    const header = len < 126 ? Buffer.from([0x82, len]) : Buffer.from([0x82, 126, len >> 8, len & 0xff]);
    socket.write(Buffer.concat([header, bytes]));
  };
  let frames = Buffer.from(head);
  let stream = Buffer.alloc(0);
  let phase = 'version';
  send(Buffer.from('RFB 003.008\n'));
  function messages() {
    for (;;) {
      const need = { version: 12, security: 1, init: 1 }[phase];
      if (need) {
        if (stream.length < need) return;
        stream = stream.subarray(need);
        if (phase === 'version') send(Buffer.from([1, 1]));
        if (phase === 'security') send(Buffer.alloc(4));
        if (phase === 'init') {
          const init = Buffer.alloc(24 + 5);
          init.writeUInt16BE(width, 0);
          init.writeUInt16BE(height, 2);
          Buffer.from([32, 24, 0, 1, 0, 255, 0, 255, 0, 255, 16, 8, 0, 0, 0, 0]).copy(init, 4);
          init.writeUInt32BE(5, 20);
          init.write('Vetro', 24);
          send(init);
        }
        phase = { version: 'security', security: 'init', init: 'normal' }[phase];
        continue;
      }
      if (!stream.length) return;
      const type = stream[0];
      let len;
      if (type === 0) len = 20;
      else if (type === 2) len = stream.length >= 4 ? 4 + 4 * stream.readUInt16BE(2) : Infinity;
      else if (type === 3) len = 10;
      else if (type === 4) len = 8;
      else if (type === 5) len = 6;
      else if (type === 6) len = stream.length >= 8 ? 8 + stream.readUInt32BE(4) : Infinity;
      else throw new Fail(`fake VNC: unexpected client message ${type}`);
      if (stream.length < len) return;
      const m = stream.subarray(0, len);
      stream = stream.subarray(len);
      if (type === 4) log.push({ key: m.readUInt32BE(4), down: m[1] === 1 });
      if (type === 5) log.push({ mask: m[1] });
      if (type === 3) send(Buffer.from([0, 0, 0, 0])); // an empty update
    }
  }
  socket.on('data', (d) => {
    frames = Buffer.concat([frames, d]);
    for (;;) {
      if (frames.length < 2) return;
      let len = frames[1] & 0x7f;
      let at = 2;
      if (len === 126) { if (frames.length < 4) return; len = frames.readUInt16BE(2); at = 4; }
      else if (len === 127) { if (frames.length < 10) return; len = Number(frames.readBigUInt64BE(2)); at = 10; }
      const masked = frames[1] & 0x80;
      if (frames.length < at + (masked ? 4 : 0) + len) return;
      const mask = masked ? frames.subarray(at, at + 4) : null;
      at += masked ? 4 : 0;
      const payload = Buffer.from(frames.subarray(at, at + len));
      if (mask) for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
      const op = frames[0] & 0x0f;
      frames = frames.subarray(at + len);
      if (op === 8) return socket.end();
      if (op === 2 || op === 0) {
        stream = Buffer.concat([stream, payload]);
        messages();
      }
    }
  });
  socket.on('error', () => {});
}

/** The fake Connect: the viewer's files, a status, touches and adb recorded, the display. */
async function fakeConnect() {
  const state = { touches: [], adb: [], vnc: [], width: 360, height: 640, port: 5999, failEnds: 0, rotation: 0 };
  const server = createServer((req, res) => {
    const path = new URL(req.url, 'http://x').pathname;
    let body = '';
    req.on('data', (d) => { body += d; });
    req.on('end', () => {
      if (path === '/machine/status') {
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ status: 'Android is running', backend: 'tcg', version: 'test', internet: false, port: state.port, password: 'pw', rotation: state.rotation }));
      }
      if (path === '/machine/touch' && req.method === 'POST') {
        const touch = JSON.parse(body);
        if (touch[0] === 'end' && state.failEnds > 0) {
          state.failEnds--;
          res.writeHead(503);
          return res.end();
        }
        state.touches.push(touch);
        res.writeHead(204);
        return res.end();
      }
      if (path.startsWith('/machine/adb/')) {
        state.adb.push(path);
        res.writeHead(503);
        return res.end();
      }
      if (path === '/machine/events') {
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end('[]');
      }
      const file = locate(path);
      let ok = false;
      try { ok = file && statSync(file).isFile(); } catch { /* missing */ }
      if (!ok) {
        res.writeHead(404);
        return res.end();
      }
      res.writeHead(200, { 'content-type': TYPES[extname(file)] ?? 'application/octet-stream', 'cache-control': 'no-store' });
      res.end(readFileSync(file));
    });
  });
  server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url, 'http://x');
    if (url.pathname !== '/machine/display' || url.searchParams.get('key') !== KEY) return socket.destroy();
    vnc(socket, head, req, { width: state.width, height: state.height, log: state.vnc });
  });
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
  return { state, url: `http://127.0.0.1:${server.address().port}`, close: () => server.close() };
}

const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));

/**
 * One page of the viewer: `ids` are its screen, strip and buttons. Checks the
 * portrait layout, the wheel, then the landscape layout and the buttons.
 */
async function viewer(cdp, connect, path, ids) {
  const { state } = connect;
  state.width = 360;
  state.height = 640;
  state.rotation = 0;
  state.touches.length = 0;
  state.vnc.length = 0;
  state.adb.length = 0;
  const { page, targetId } = await openPage(cdp, `${connect.url}${path}#${KEY}`);
  const box = (id) => page.eval(`(() => { const e = document.getElementById(${JSON.stringify(id)}); const r = e.getBoundingClientRect(); return {x: r.x, y: r.y, w: r.width, h: r.height, shown: getComputedStyle(e).display !== 'none' && r.width > 0}; })()`);
  const picture = async (w, h) => page.waitFor(`${path}: the ${w}x${h} display drawn`, () => page.eval(`(() => {
    const c = document.querySelector('#${ids.screen} canvas');
    if (!c || c.width !== ${w} || c.height !== ${h} || document.documentElement.dataset.screen !== '${w > h ? 'landscape' : 'portrait'}') return null;
    const r = c.getBoundingClientRect();
    return r.width > 0 ? {x: r.x, y: r.y, w: r.width, h: r.height} : null;
  })()`), 20_000).catch(async (e) => {
    console.log(await page.eval(`JSON.stringify({c: [...document.querySelectorAll('canvas')].map(c => [c.width, c.height, c.parentElement.id]), s: document.documentElement.dataset.screen})`));
    console.log(JSON.stringify(state.vnc));
    throw e;
  });

  // Portrait: the screen at the phone's aspect ratio, the strip under it,
  // Power in it, no Back/Home/Recents (Android draws its own).
  let c = await picture(360, 640);
  const screen = await box(ids.screen);
  check(Math.abs(screen.w / screen.h - 360 / 640) < 0.02, `${path}: portrait screen box ${screen.w}x${screen.h}, not 9:16`);
  check(Math.abs(c.w / c.h - 360 / 640) < 0.02 && c.w > screen.w - 3, `${path}: the picture fills the screen (${c.w}x${c.h} in ${screen.w}x${screen.h})`);
  const bar = await box(ids.bar);
  check(bar.shown && Math.abs(bar.y - (screen.y + screen.h)) < 2 && bar.h <= ids.barMax && Math.abs(bar.w - screen.w) < 3,
    `${path}: the strip is right under the screen and as wide (${JSON.stringify({ bar, screen })})`);
  check((await box(ids.power)).shown, `${path}: Power in the strip`);
  check(!(await box(ids.nav)).shown, `${path}: no Back/Home/Recents in portrait`);
  console.log(`${path}: portrait ${Math.round(screen.w)}x${Math.round(screen.h)}, strip ${Math.round(bar.h)} px under it`);

  // The wheel: a trackpad's small motion touches nothing...
  const mid = { x: c.x + c.w / 2, y: c.y + c.h / 2 };
  const wheel = (deltaY) => cdp.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: mid.x, y: mid.y, deltaX: 0, deltaY }, page.s);
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: mid.x, y: mid.y }, page.s);
  for (let i = 0; i < 3; i++) await wheel(2);
  await sleep(500);
  check(state.touches.length === 0, `${path}: 6 px of trackpad motion touched the screen: ${JSON.stringify(state.touches)}`);
  // ...a wheel tick is a drag of one finger, upwards for a scroll down.
  await wheel(120);
  await page.waitFor(`${path}: the wheel's finger lifted`, async () => state.touches.at(-1)?.[0] === 'end', 5000);
  const phases = state.touches.map((t) => t[0]);
  check(phases[0] === 'begin' && phases.filter((p) => p === 'begin').length === 1 && phases.filter((p) => p === 'update').length >= 2,
    `${path}: a drag: ${phases.join(' ')}`);
  const ys = state.touches.map((t) => t[2]);
  check(ys.every((y, i) => !i || y <= ys[i - 1]) && ys[0] - ys.at(-2) > 32767 * 0.1, `${path}: the finger moves up: ${ys.join(' ')}`);
  check(Math.abs(state.touches[0][1] - 16384) < 400 && Math.abs(state.touches[0][2] - 16384) < 400, `${path}: down under the pointer: ${state.touches[0]}`);
  check(!state.vnc.some((e) => e.mask !== undefined && e.mask & 0x78), `${path}: VNC got wheel buttons: ${JSON.stringify(state.vnc)}`);
  console.log(`${path}: wheel tick → ${phases.length} touch events (${phases[0]} … ${phases.at(-1)}), no VNC wheel buttons`);
  // A lifted finger that Connect did not take (a failed POST) is sent again:
  // dropped, the finger would stay down in Android.
  state.touches.length = 0;
  state.failEnds = 2;
  await wheel(120);
  await page.waitFor(`${path}: the finger lifted after two failed POSTs`, async () => state.touches.at(-1)?.[0] === 'end', 10_000);
  check(state.failEnds === 0, `${path}: the end was refused twice first`);
  // The key out of the address bar (and the history) once read.
  check(await page.eval('location.hash') === '', `${path}: the key is still in the address: ${await page.eval('location.href')}`);

  // Landscape, Connect's own screen (the display reconnects with another
  // size): 960 x 600 at Connect's 160 dpi is 600 dp wide at its smallest, a
  // tablet, and Android draws its own taskbar with Back, Home and Recents
  // (systemNavBar in web/app/rotation.mjs, the rule the browser's phone
  // follows too: tests/web/unit.mjs, "light at 160 dpi is a tablet"). The
  // page's keys stay hidden (e959bb6, Connect 0.1.1: lcd_density 160,
  // hardware.sku tablet); the strip and Power stay.
  const keys = () => page.eval('document.documentElement.dataset.keys ?? null');
  const landscape = async (w, h) => {
    state.width = w;
    state.height = h;
    state.port = state.port === 5999 ? 6000 : 5999;
    c = await picture(w, h);
    const wide = await box(ids.screen);
    check(Math.abs(wide.w / wide.h - w / h) < 0.02, `${path}: landscape screen box ${wide.w}x${wide.h}, not ${w}:${h}`);
    const strip = await box(ids.bar);
    check(Math.abs(strip.y - (wide.y + wide.h)) < 2 && Math.abs(strip.w - wide.w) < 3, `${path}: the strip under the ${w}x${h} screen`);
    check((await box(ids.power)).shown, `${path}: Power in the strip in landscape`);
    return strip;
  };
  await landscape(960, 600);
  check(await keys() === 'system', `${path}: 960x600 at 160 dpi: data-keys ${await keys()}, not 'system' (Android's taskbar)`);
  for (const id of [ids.back, ids.home, ids.recents]) {
    check(!(await box(id)).shown, `${path}: #${id} shown on a 960x600 screen, where Android draws its own keys`);
  }
  console.log(`${path}: landscape 960x600 (a 600 dp tablet): Android's own keys, none on the page`);

  // A landscape screen too small for Android's taskbar (480 dp at its
  // smallest: a phone turned): the page's Back, Home and Recents in the
  // strip; Back and Home are VNC keys, Recents goes through adb.
  const strip = await landscape(800, 480);
  check(await keys() === 'page', `${path}: 800x480 at 160 dpi: data-keys ${await keys()}, not 'page'`);
  for (const id of [ids.back, ids.home, ids.recents]) {
    const b = await box(id);
    check(b.shown && b.y >= strip.y && b.y + b.h <= strip.y + strip.h + 1, `${path}: #${id} in the strip on an 800x480 screen (${JSON.stringify(b)})`);
  }
  await page.waitFor(`${path}: buttons enabled`, () => page.eval(`!document.getElementById('${ids.back}').disabled`), 10_000);
  const click = async (id) => {
    const b = await box(id);
    const at = { x: b.x + b.w / 2, y: b.y + b.h / 2, button: 'left', clickCount: 1 };
    await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', ...at }, page.s);
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...at }, page.s);
  };
  state.vnc.length = 0;
  await click(ids.back);
  await page.waitFor(`${path}: Back as a VNC key`, async () => state.vnc.some((e) => e.key === 0xff1b && !e.down), 5000);
  await click(ids.home);
  await page.waitFor(`${path}: Home as a VNC key`, async () => state.vnc.some((e) => e.key === 0x1008ff18 && !e.down), 5000);
  await click(ids.recents);
  await page.waitFor(`${path}: Recents through adb`, async () => state.adb.includes('/machine/adb/open'), 5000);
  console.log(`${path}: landscape 800x480 (480 dp): Back and Home sent as keys, Recents through adb, all in the strip`);
  await landscape(960, 600);

  // Rotation: the frame stays 960 x 600; the screen is shown turned.
  const shownCanvas = () => page.eval(`(() => { const r = document.querySelector('#${ids.screen} canvas').getBoundingClientRect(); return {x: r.x, y: r.y, w: r.width, h: r.height}; })()`);
  for (const rotation of [3, 1]) {
    state.rotation = rotation;
    await page.waitFor(`${path}: rotation ${rotation} shown`, () => page.eval(`document.documentElement.dataset.screen === 'portrait' && document.getElementById('${ids.screen}').dataset.rotation === '${rotation}'`), 10_000);
    await sleep(300);
    const tall = await box(ids.screen);
    check(Math.abs(tall.w / tall.h - 600 / 960) < 0.02, `${path}: rotation ${rotation}: the screen box ${tall.w}x${tall.h}, not 600:960`);
    const shown = await shownCanvas();
    check(Math.abs(shown.w / shown.h - 600 / 960) < 0.02 && shown.w > tall.w - 3 && shown.h > tall.h - 3,
      `${path}: rotation ${rotation}: the turned picture fills the box (${JSON.stringify({ shown, tall })})`);
    check(await page.eval(`document.querySelector('#${ids.screen} canvas').width`) === 960, `${path}: the frame stays physical`);
    check(!(await box(ids.back)).shown && await keys() === 'system', `${path}: rotation ${rotation}: the page shows Back, Home and Recents, but Android draws its own (portrait, 600 dp)`);
    // A tap where the visitor sees (u, v) reaches the physical point.
    const [u, v] = [0.25, 0.1];
    state.touches.length = 0;
    const at = { x: shown.x + u * shown.w, y: shown.y + v * shown.h, button: 'left', clickCount: 1 };
    await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', ...at }, page.s);
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...at }, page.s);
    await page.waitFor(`${path}: the tap's finger lifted`, async () => state.touches.at(-1)?.[0] === 'end', 5000);
    const [px, py] = toPhysical(u, v, rotation);
    const [, tx, ty] = state.touches[0];
    check(state.touches[0][0] === 'begin' && Math.abs(tx - px * 32767) < 400 && Math.abs(ty - py * 32767) < 400,
      `${path}: rotation ${rotation}: the tap at (${u}, ${v}) as shown reached (${tx}, ${ty}), not (${px}, ${py}) of the frame`);
  }
  state.rotation = 0;
  await page.waitFor(`${path}: back to landscape`, () => page.eval(`document.documentElement.dataset.screen === 'landscape' && document.getElementById('${ids.screen}').dataset.rotation === '0'`), 10_000);
  const back = await box(ids.screen);
  check(Math.abs(back.w / back.h - 960 / 600) < 0.02, `${path}: back to 960:600 (${back.w}x${back.h})`);
  console.log(`${path}: rotation 3 and 1 shown upright, taps mapped to the frame, back to landscape`);
  await cdp.send('Target.closeTarget', { targetId });
}

run(async () => {
  const chrome = findChrome();
  if (!chrome) {
    if (process.env.VETRO_REQUIRE_BROWSER === '1') throw new Fail('Chrome not found (VETRO_CHROME)');
    console.log('SKIP: Chrome not found (VETRO_CHROME)');
    return;
  }
  const connect = await fakeConnect();
  const profile = mkdtempSync(join(tmpdir(), 'vetro-viewer-'));
  const { proc, cdp } = await launch(chrome, profile);
  try {
    // barMax: Connect's own page keeps its thin strip; the workspace uses
    // the browser emulator's glass control bar since e959bb6 (Connect 0.1.1).
    await viewer(cdp, connect, '/machine/', { screen: 'screen', bar: 'bar', barMax: 44, nav: 'nav', power: 'wake', back: 'back', home: 'home', recents: 'recents' });
    await viewer(cdp, connect, '/machine/app/', { screen: 'local-display', bar: 'controls', barMax: 64, nav: 'nav', power: 'power', back: 'nav-back', home: 'nav-home', recents: 'nav-recents' });
  } finally {
    await closeChrome(proc, cdp, profile);
    connect.close();
  }
  console.log('connect viewer: OK');
});
