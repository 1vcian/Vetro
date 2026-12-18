#!/usr/bin/env node
// One visit of a "phone in a browser tab" page, measured from the outside the
// same way whatever the page is (research: docs/research/wasm-kernel-compare.md).
//
//   node tools/research/tab-compare.mjs --site vetro|wasmdroid --profile DIR --out DIR
//        [--visit first|later] [--pause S] [--settings FX,FY] [--app FX,FY]
//        [--explore] [--headless] [--wait-human] [--url URL]
//
// --url: another address of the same page (e.g. a local run of it).
//
// It reads nothing inside either page's machine: the phone's screen is the
// largest canvas on the page, captured with the DevTools protocol about every
// 100 ms (the status bar's top 6% left out). Each capture is timed at the middle of its
// request, so a time is good to about half a capture (logged: `captureMs`).
// A change is a capture whose pixels differ from the previous change's in more
// than 0.2% of them (a channel off by more than 8): a page redraws its canvas
// with a few pixels' difference now and then (Vetro's did every 0.3 s at a
// still home screen, 2026-12-18), which is not the phone's screen changing.
//
// The visit: a Chrome profile DIR (a first visit when it does not exist, a
// later visit when an earlier run left it), the page, Start (Vetro starts by
// itself; wasmdroid with its own `?start=1`), the home screen, a pause of
// --pause seconds (default 60, so that what a first visit streams after Start
// is not in the actions), then: the app drawer (a swipe up), Settings (a tap at
// --settings, fractions of the screen), one scroll in Settings, Home (the
// page's Home button), the drawer again, an app (a tap at --app), Home; then
// 15 s quiet and the browser's CPU over 30 s of idle (no captures then), and
// its memory. An app or Settings is settled after 12 s without a change (a
// splash screen can stay 3 s and more before the app's first frame: Clock's
// stayed 8 to 10 s on Vetro, 2026-12-18; 6 s until then, which ended Clock's
// action on its splash screen). A tap that opens something is tapped again
// only after 15 s without a change (open()).
// --explore stops after the first drawer, to find the icons' places.
//
// The network bytes are the DevTools protocol's (the page, its frames and its
// Workers); the CPU is the process tree of the Chrome this script starts (ps
// cumulative time over the idle window); the memory is each process's
// phys_footprint (`footprint`), summed, and the largest one.
//
// A human check (CAPTCHA) is never answered by this script: if the page shows
// one and does not go on by itself, the visit ends with `blocked` in the
// result. --wait-human (headed only): a person at the Mac answers it in the
// window; the script waits up to 10 minutes and records when the check is gone
// (`humanPassedMs`, to subtract from the home screen's time).
//
// The window is a normal (headed) Chrome window, as a visitor's, with the
// Mac's GPU; --headless uses headless Chrome instead. Chrome is killed at
// the end; the profile is left for a later visit (the caller deletes it).

import { spawn, execFileSync } from 'node:child_process';
import { inflateSync } from 'node:zlib';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Cdp } from '../../tests/web/chrome.mjs';

const arg = (n, d) => {
  const i = process.argv.indexOf(`--${n}`);
  return i > 0 ? process.argv[i + 1] : d;
};
const flag = (n) => process.argv.includes(`--${n}`);
const SITE = arg('site', 'vetro');
const PROFILE = arg('profile');
const OUT = arg('out');
const VISIT = arg('visit', 'first');
const PAUSE = Number(arg('pause', 60));
const EXPLORE = flag('explore');
const WAIT_HUMAN = flag('wait-human');
const pair = (s) => (s ? s.split(',').map(Number) : null);
const SETTINGS = pair(arg('settings'));
const APP = pair(arg('app'));
if (!PROFILE || !OUT) throw new Error('--profile and --out are required');
mkdirSync(join(OUT, 'shots'), { recursive: true });

const SITES = {
  // ready: the page's own word that the phone runs, besides the screen (null: the screen alone).
  vetro: { url: 'https://1vcian.me/Vetro/app/', ready: '!!window.vetroState?.firstFrame',
    probe: '({ boot: !!window.vetroState?.boot, firstFrame: window.vetroState?.firstFrame ?? null, stopped: window.vetroState?.stopped ?? null })', home: "document.getElementById('nav-home')?.click(), !!document.getElementById('nav-home')" },
  wasmdroid: { url: 'https://wasmdroid.dev/?start=1', ready: "/\\bRunning\\b/.test(document.body?.innerText ?? '')", home: "document.getElementById('row-home')?.click(), !!document.getElementById('row-home')" },
};
const site = { ...SITES[SITE], ...(arg('url') ? { url: arg('url') } : {}) };
const T0 = Date.now();
const now = () => Date.now() - T0;
const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));
const log = (m) => console.log(`[${(now() / 1000).toFixed(1)}] ${m}`);
const result = { site: SITE, visit: VISIT, url: site.url, date: new Date().toISOString(), actions: [], notes: [] };
const save = () => writeFileSync(join(OUT, `${VISIT}.json`), JSON.stringify(result, null, 1));

// --- Chrome -------------------------------------------------------------
const chromeBin = process.env.VETRO_CHROME ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const proc = spawn(chromeBin, [
  ...(flag('headless') ? ['--headless=new'] : []),
  '--remote-debugging-port=0', `--user-data-dir=${PROFILE}`, '--no-first-run', '--no-default-browser-check',
  '--window-size=1400,1000', '--window-position=40,40',
  // A window behind others is not throttled (both pages draw on animation frames).
  '--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding', '--disable-background-timer-throttling',
  'about:blank',
], { stdio: ['ignore', 'ignore', 'pipe'], detached: true });
const wsUrl = await new Promise((ok, ko) => {
  let err = '';
  const t = setTimeout(() => ko(new Error(`Chrome does not answer:\n${err}`)), 60_000);
  proc.stderr.on('data', (d) => {
    err += d;
    const m = /DevTools listening on (ws:\/\/\S+)/.exec(err);
    if (m) { clearTimeout(t); ok(m[1]); }
  });
  proc.on('exit', (c) => ko(new Error(`Chrome exited (${c})`)));
});
const cdp = await Cdp.connect(wsUrl);
result.chrome = (await cdp.send('Browser.getVersion')).product;

// --- network bytes: the page, its frames, its Workers ---------------------
const bytes = new Map();
let firstByteAt = null;
let lastByteAt = 0;
const consoleErrors = [];
cdp.events.add((method, p, s) => {
  if (method === 'Network.dataReceived') {
    const k = `${s}/${p.requestId}`;
    const v = bytes.get(k) ?? { data: 0, done: 0 };
    v.data += p.encodedDataLength || 0;
    bytes.set(k, v);
    if (p.encodedDataLength) { firstByteAt ??= now(); lastByteAt = now(); }
  } else if (method === 'Network.loadingFinished') {
    const k = `${s}/${p.requestId}`;
    const v = bytes.get(k) ?? { data: 0, done: 0 };
    v.done = p.encodedDataLength || 0;
    bytes.set(k, v);
    lastByteAt = now();
  } else if (method === 'Target.attachedToTarget') {
    const ns = p.sessionId;
    cdp.send('Network.enable', { maxTotalBufferSize: 0, maxResourceBufferSize: 0 }, ns).catch(() => {});
    cdp.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true }, ns).catch(() => {});
    cdp.send('Runtime.runIfWaitingForDebugger', {}, ns).catch(() => {});
  } else if (method === 'Runtime.exceptionThrown' && consoleErrors.length < 50) {
    consoleErrors.push({ t: now(), text: p.exceptionDetails?.exception?.description?.slice(0, 300) ?? p.exceptionDetails?.text });
  } else if (method === 'Runtime.consoleAPICalled' && p.type === 'error' && consoleErrors.length < 50) {
    consoleErrors.push({ t: now(), text: p.args?.map((a) => a.value ?? a.description ?? '').join(' ').slice(0, 300) });
  }
});
const netBytes = () => [...bytes.values()].reduce((a, v) => a + Math.max(v.data, v.done), 0);

const target = (await cdp.send('Target.getTargets')).targetInfos.find((t) => t.type === 'page');
const { sessionId: S } = await cdp.send('Target.attachToTarget', { targetId: target.targetId, flatten: true });
for (const m of ['Page.enable', 'Runtime.enable']) await cdp.send(m, {}, S);
await cdp.send('Network.enable', { maxTotalBufferSize: 0, maxResourceBufferSize: 0 }, S);
await cdp.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true }, S);
const ev = async (expr) => {
  const r = await cdp.send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true }, S);
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
  return r.result.value;
};

// --- the screen -----------------------------------------------------------
// The phone's screen: the largest visible canvas (CSS px).
const SCREEN = `(() => { let best = null;
  for (const c of document.querySelectorAll('canvas')) { const r = c.getBoundingClientRect();
    if (r.width * r.height > 40000 && getComputedStyle(c).visibility !== 'hidden' && (!best || r.width * r.height > best.w * best.h))
      best = { x: r.x, y: r.y, w: r.width, h: r.height, id: c.id || c.className || '' }; }
  return best; })()`;
let box = null;
/** A PNG (8-bit RGB or RGBA, not interlaced) as { w, h, ch, px }. */
function png(b64) {
  const d = Buffer.from(b64, 'base64');
  let i = 8;
  let w = 0;
  let h = 0;
  let ch = 4;
  const idat = [];
  while (i < d.length) {
    const len = d.readUInt32BE(i);
    const type = d.toString('latin1', i + 4, i + 8);
    const c = d.subarray(i + 8, i + 8 + len);
    if (type === 'IHDR') { w = c.readUInt32BE(0); h = c.readUInt32BE(4); ch = c[9] === 6 ? 4 : 3; }
    if (type === 'IDAT') idat.push(c);
    i += 12 + len;
  }
  const raw = inflateSync(Buffer.concat(idat));
  const stride = w * ch;
  const px = Buffer.alloc(stride * h);
  for (let y = 0; y < h; y++) {
    const f = raw[y * (stride + 1)];
    const src = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    const row = px.subarray(y * stride, (y + 1) * stride);
    const up = y ? px.subarray((y - 1) * stride, y * stride) : null;
    for (let x = 0; x < stride; x++) {
      const a = x >= ch ? row[x - ch] : 0;
      const b = up ? up[x] : 0;
      const c = up && x >= ch ? up[x - ch] : 0;
      let v = src[x];
      if (f === 1) v += a;
      else if (f === 2) v += b;
      else if (f === 3) v += (a + b) >> 1;
      else if (f === 4) { const p = a + b - c; const pa = Math.abs(p - a); const pb = Math.abs(p - b); const pc = Math.abs(p - c); v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c; }
      row[x] = v & 255;
    }
  }
  return { w, h, ch, px };
}
/** The fraction of pixels that differ (a channel off by more than 8). */
function differ(a, b) {
  if (!a || !b || a.w !== b.w || a.h !== b.h || a.ch !== b.ch) return 1;
  let n = 0;
  for (let i = 0; i < a.px.length; i += a.ch) {
    if (Math.abs(a.px[i] - b.px[i]) > 8 || Math.abs(a.px[i + 1] - b.px[i + 1]) > 8 || Math.abs(a.px[i + 2] - b.px[i + 2]) > 8) n++;
  }
  return n / (a.w * a.h);
}
const changes = []; // { t, hash, len }
let lastImg = null;
let captures = 0;
let captureMsSum = 0;
let polling = true;
let paused = false; // no captures while the idle CPU is measured
let shotN = 0;
let curPng = null;
async function poller() {
  while (polling) {
    if (!box || paused) { await sleep(200); continue; }
    const top = box.h * 0.06;
    const t1 = now();
    let r;
    try {
      r = await cdp.send('Page.captureScreenshot', { format: 'png', clip: { x: box.x, y: box.y + top, width: box.w, height: box.h - top, scale: 0.5 } }, S);
    } catch { await sleep(200); continue; }
    const t2 = now();
    captures++;
    captureMsSum += t2 - t1;
    curPng = r.data;
    let img = null;
    try { img = png(r.data); } catch { /* not a PNG this script reads: counted as a change */ }
    const diff = differ(lastImg, img);
    if (diff > 0.002) {
      lastImg = img;
      const t = Math.round((t1 + t2) / 2);
      changes.push({ t, diff: Math.round(diff * 1000) / 1000, len: r.data.length });
      if (shotN < 600) writeFileSync(join(OUT, 'shots', `${VISIT}-${String(shotN++).padStart(3, '0')}-${t}.png`), Buffer.from(r.data, 'base64'));
    }
    await sleep(Math.max(0, 100 - (t2 - t1)));
  }
}
const shot = (name) => curPng && writeFileSync(join(OUT, `${VISIT}-${name}.png`), Buffer.from(curPng, 'base64'));
/** The first change after `t`, and the last one before `stillMs` without any (or the limit). */
async function settle(t, stillMs, limitMs) {
  for (;;) {
    const after = changes.filter((c) => c.t > t);
    const last = after.at(-1);
    const quietSince = last ? last.t : t;
    if (last && now() - quietSince >= stillMs) return { first: after[0].t - t, settled: last.t - t, frames: after.length };
    if (now() - t >= limitMs) return { first: after[0] ? after[0].t - t : null, settled: null, frames: after.length, limit: true };
    await sleep(100);
  }
}

// --- input on the screen (fractions of the canvas) -------------------------
const at = (fx, fy) => ({ x: box.x + box.w * fx, y: box.y + box.h * fy });
const mouse = (type, p, buttons = 1) => cdp.send('Input.dispatchMouseEvent', { type, x: p.x, y: p.y, button: 'left', buttons, clickCount: 1 }, S);
async function tap(fx, fy) {
  await mouse('mousePressed', at(fx, fy));
  await sleep(120);
  await mouse('mouseReleased', at(fx, fy), 0);
}
/**
 * A tap that opens something: tapped again (at most twice) only when
 * RETRY_MS after a tap nothing changed more than 30% of the screen. Until
 * 2026-12-18 the wait was 2 s, and the retries were wrong: on Vetro every
 * first tap on a drawer icon did start the app (the guest's log has the
 * launcher's `START` 0.1 s of guest time after the tap's UP), but a cold app
 * takes 4 to 10 s to show (Settings and Clock on the M2 Pro: `Displayed` +4.5
 * s of guest time, the guest up to 5 s behind the real clock meanwhile;
 * tools/research/drawer-taps.mjs), so the tool tapped again into an app that
 * was already opening. The action is timed from the first tap; the retries
 * are counted in the result.
 */
const RETRY_MS = 15_000;
async function open(fx, fy) {
  let tries = 0;
  for (;;) {
    const t = now();
    await tap(fx, fy);
    tries++;
    while (now() - t < RETRY_MS && !changes.some((c) => c.t > t && c.diff > 0.3)) await sleep(200);
    if (tries >= 3 || changes.some((c) => c.t > t && c.diff > 0.3)) return { retries: tries - 1, lastTap: t };
  }
}
async function swipe(x0, y0, x1, y1, ms = 300) {
  const n = 10;
  await mouse('mousePressed', at(x0, y0));
  for (let i = 1; i <= n; i++) {
    await sleep(ms / n);
    await mouse('mouseMoved', at(x0 + (x1 - x0) * i / n, y0 + (y1 - y0) * i / n));
  }
  await mouse('mouseReleased', at(x1, y1), 0);
}
async function act(name, fn, { stillMs = 1500, limitMs = 30_000 } = {}) {
  await sleep(300);
  const t = now();
  const bytesBefore = netBytes();
  const o = await fn();
  const r = await settle(t, stillMs, limitMs);
  const retries = o?.retries ?? 0;
  // With retries, also the time from the last tap (the one that opened it).
  const last = retries ? { settledFromLastTapMs: r.settled === null ? null : r.settled - (o.lastTap - t) } : {};
  const a = { name, at: t, ...(retries ? { retries, ...last } : {}), captureMs: captures ? Math.round(captureMsSum / captures) : null, firstMs: r.first, settledMs: r.settled, changes: r.frames, ...(r.limit ? { limit: true } : {}), netMiB: (netBytes() - bytesBefore) / 2 ** 20 };
  result.actions.push(a);
  log(`${name}: first change ${a.firstMs} ms, settled ${a.settledMs} ms, ${a.changes} screen changes${a.retries ? `, ${a.retries} taps again (settled ${a.settledFromLastTapMs} ms after the last)` : ''}`);
  shot(name.replace(/\W+/g, '-'));
  save();
  return a;
}

// --- the Chrome process tree --------------------------------------------
function tree() {
  const rows = execFileSync('ps', ['-A', '-o', 'pid=,ppid=,time=,rss=,comm='], { encoding: 'utf8' }).trim().split('\n').map((l) => {
    const m = l.trim().split(/\s+/);
    return { pid: +m[0], ppid: +m[1], time: m[2], rss: +m[3], comm: m.slice(4).join(' ') };
  });
  const keep = new Set([proc.pid]);
  for (let grew = true; grew;) {
    grew = false;
    for (const r of rows) if (!keep.has(r.pid) && keep.has(r.ppid)) { keep.add(r.pid); grew = true; }
  }
  return rows.filter((r) => keep.has(r.pid));
}
const cpuS = (t) => {
  const [a, b] = t.split('.');
  const p = a.split(':').map(Number);
  let s = 0;
  for (const x of p) s = s * 60 + x;
  return s + Number(`0.${b ?? 0}`);
};
function memory() {
  const ps = tree();
  const per = [];
  for (const r of ps) {
    try {
      const o = execFileSync('footprint', [String(r.pid)], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
      const m = /Footprint: ([\d.]+) (B|KB|MB|GB)/.exec(o);
      const mib = m ? Number(m[1]) * { B: 1 / 2 ** 20, KB: 1 / 1024, MB: 1, GB: 1024 }[m[2]] : null;
      per.push({ pid: r.pid, comm: r.comm.split('/').pop(), footprintMiB: mib, rssMiB: r.rss / 1024 });
    } catch { /* gone */ }
  }
  per.sort((a, b) => (b.footprintMiB ?? 0) - (a.footprintMiB ?? 0));
  return { totalFootprintMiB: per.reduce((a, r) => a + (r.footprintMiB ?? 0), 0), largest: per.slice(0, 4) };
}

// --- the visit ------------------------------------------------------------
let exitCode = 0;
try {
  polling = true;
  poller();
  await cdp.send('Page.navigate', { url: site.url }, S);
  log(`${SITE} ${VISIT} visit: ${site.url}`);
  // The screen: the largest canvas, followed (the layout changes at Start).
  const boxer = setInterval(async () => {
    try {
      const b = await ev(SCREEN);
      if (b && (!box || Math.abs(b.x - box.x) + Math.abs(b.y - box.y) + Math.abs(b.w - box.w) + Math.abs(b.h - box.h) > 1)) {
        box = b;
        log(`screen ${JSON.stringify(b)}`);
        result.screen = b;
      }
    } catch { /* navigating */ }
  }, 1000);
  // Status lines while it starts (the page's own text, for the record).
  const status = [];
  let lastText = '';
  const human = { seen: false };
  const until = Date.now() + 15 * 60_000;
  let home = null;
  let lastProgress = 0;
  while (Date.now() < until) {
    await sleep(500);
    const text = await ev("(document.body?.innerText ?? '').replace(/\\s+/g, ' ').slice(0, 400)").catch(() => '');
    if (text !== lastText) { status.push({ t: now(), text }); lastText = text; }
    if (now() - lastProgress >= 10_000) {
      lastProgress = now();
      log(`waiting: ${(netBytes() / 2 ** 20).toFixed(0)} MiB, ${changes.length} screen changes; ${site.probe ? JSON.stringify(await ev(site.probe).catch((e) => e.message)) : text.slice(0, 120)}`);
    }
    // A human check: its frame, or the page's words for it (Turnstile's frame
    // was not found by its address on wasmdroid.dev, 2026-12-18).
    const ifr = (await ev("[...document.querySelectorAll('iframe')].map((f) => f.src).filter((s) => /challenges\\.cloudflare\\.com|captcha/i.test(s)).length").catch(() => 0))
      || /checking you're human|human check|captcha/i.test(text);
    if (ifr && !human.seen) { human.seen = now(); log(`a human check (Turnstile) is on the page: not touched${WAIT_HUMAN ? '; answer it in the window' : ''}`); }
    if (human.seen && !ifr && !human.passed) { human.passed = now(); result.humanPassedMs = human.passed; log('the human check is gone'); }
    // Home: a screen that is not blank and has not changed for 3 s.
    const real = changes.filter((c) => c.len > 6000);
    const pageReady = site.ready ? await ev(site.ready).catch(() => false) : true;
    if (pageReady && !result.pageReadyMs) result.pageReadyMs = now();
    // The last change must come with the page's word or after it, not be a
    // still "starting" text the page showed before (Vetro, 2026-12-18).
    if (pageReady && real.length && now() - changes.at(-1).t >= 3000 && changes.at(-1).len > 6000
      && (changes.at(-1).t >= (result.pageReadyMs ?? 0) - 2000 || now() - result.pageReadyMs > 10_000)) {
      home = { firstScreenMs: real[0].t, settledMs: changes.at(-1).t };
      break;
    }
    if (human.seen && !human.passed && now() - human.seen > (WAIT_HUMAN ? 600_000 : 120_000)) {
      result.blocked = `human check did not pass within ${WAIT_HUMAN ? 600 : 120} s (never answered by the script)`;
      break;
    }
  }
  result.status = status;
  result.humanCheck = human.seen;
  if (!home) throw new Error(result.blocked ?? 'no home screen in 15 min');
  result.home = { ...home, netMiBAtHome: netBytes() / 2 ** 20, firstByteMs: firstByteAt };
  log(`home screen: first ${home.firstScreenMs} ms, settled ${home.settledMs} ms, ${(netBytes() / 2 ** 20).toFixed(0)} MiB so far`);
  shot('home');
  save();
  // The pause: what a first visit fetches after Start is not in the actions.
  while (now() < home.settledMs + PAUSE * 1000) await sleep(500);
  result.netMiBAfterPause = netBytes() / 2 ** 20;

  await act('app drawer', () => swipe(0.5, 0.85, 0.5, 0.25));
  if (EXPLORE) throw Object.assign(new Error('explore'), { done: true });
  if (SETTINGS) {
    await act('Settings', () => open(...SETTINGS), { stillMs: 12_000, limitMs: 60_000 });
    await act('scroll Settings', () => swipe(0.6, 0.8, 0.6, 0.3, 400), { stillMs: 1000 });
  }
  await act('home', () => ev(site.home));
  if (APP) {
    await act('app drawer again', () => swipe(0.5, 0.85, 0.5, 0.25));
    await act('app', () => open(...APP), { stillMs: 12_000, limitMs: 60_000 });
    await act('home again', () => ev(site.home));
  }
  // Idle, without the captures (they cost the browser CPU themselves).
  paused = true;
  await sleep(15_000);
  const c1 = tree().reduce((a, r) => a + cpuS(r.time), 0);
  const w1 = Date.now();
  const ch1 = changes.length;
  await sleep(30_000);
  const c2 = tree().reduce((a, r) => a + cpuS(r.time), 0);
  result.idle = { cpuPercentOfOneCore: (100 * (c2 - c1)) / ((Date.now() - w1) / 1000), screenChanges: changes.length - ch1 };
  result.memory = memory();
  log(`idle: ${result.idle.cpuPercentOfOneCore.toFixed(0)}% of one core over 30 s; memory ${result.memory.totalFootprintMiB.toFixed(0)} MiB in all, largest ${result.memory.largest[0]?.footprintMiB?.toFixed(0)} MiB (${result.memory.largest[0]?.comm})`);
} catch (e) {
  if (!e.done) { result.error = e.message; exitCode = 1; log(`error: ${e.message}`); }
} finally {
  polling = false;
  result.netMiB = netBytes() / 2 ** 20;
  result.lastByteMs = lastByteAt;
  result.captures = { n: captures, meanMs: captures ? captureMsSum / captures : null };
  result.storage = await ev('navigator.storage.estimate().then((e) => ({ usageMiB: e.usage / 2 ** 20 }))').catch(() => null);
  result.marks = await ev("performance.getEntriesByType('mark').map((m) => [m.name, Math.round(m.startTime)])").catch(() => null);
  result.consoleErrors = consoleErrors;
  result.changes = changes.map((c) => [c.t, c.len, c.diff]);
  if (!result.memory) result.memory = (() => { try { return memory(); } catch { return null; } })();
  save();
  log(`network ${result.netMiB.toFixed(0)} MiB, storage ${result.storage?.usageMiB?.toFixed(0)} MiB, ${captures} captures of ${result.captures.meanMs?.toFixed(0)} ms`);
  await Promise.race([cdp.send('Browser.close').catch(() => {}), sleep(5000)]);
  cdp.close();
  try { process.kill(-proc.pid, 'SIGKILL'); } catch { /* gone */ }
  process.exit(exitCode);
}
