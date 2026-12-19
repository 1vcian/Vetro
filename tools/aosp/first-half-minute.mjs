#!/usr/bin/env node
// The first half minute of a visit (ADR 0090): the embedded demo phone, as
// Vetro Live frames it (`/app/?embed=1&demo=1`), and a few steps sent through
// the embed API (docs/user/embedding.md), the first one AT seconds after the
// phone first shows, each later one 2 s after the previous settled:
//
//   node tools/aosp/first-half-minute.mjs --profile DIR --out FILE.json
//        [--steps minesweeper@3,flowit,home,volume] [--url URL] [--extra '&k=v']
//        [--tail S] [--trace FILE] [--mbps N]
//
// A catalog app id opens that app (`vetro:open-app`), `home` and `volume`
// press Home and Volume +, `drawer` swipes up on the screen (the app
// drawer) and `tap:FX:FY` taps the screen at those fractions of its width
// and height (real input, as a visitor's mouse). Per step: tap to "<app> is ready" (the page's
// progress line), to the first screen change and to the screen settled
// (unchanged for 1.5 s; a scaled screenshot every ~250 ms), and what the
// step cost: the disk wait, blocks from the network and from the browser's
// cache, the prefetch list's progress, guest time and how far the guest is
// behind the real clock, the host's busy share. The whole visit: the page's
// stats every 250 ms, its status and progress lines, and every network
// request of the page and its Workers (Range, time to first byte, bytes).
// A fresh --profile DIR is a first visit (the phone is downloaded); the same
// DIR again is a later visit. Headless Chrome with the host's GPU (WebGL2:
// the ready-made phones need it). --trace FILE: the disk blocks the visit
// fetched from the network, in order (tools/aosp/prefetch-list.mjs).
// --mbps N: every target's download limited to N Mbit/s with the DevTools
// protocol (the page, its Workers and the page's service worker, through
// which the app's requests go: so one shared line in practice).
// --webgl: WebGL2 on Chrome's own SwiftShader (a host without a GPU, such as
// a hosted runner), as live-path.mjs --webgl. The lazy restore's counters
// (ADR 0078, `stats.lazy`, with `?lazybg=0` its trace) are kept in `lazy`.
// Delete the profile afterwards; one visit downloads about 0.7 GB.
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { cpus } from 'node:os';
import { Cdp, findChrome, Page } from '../../tests/web/chrome.mjs';

const arg = (n, d) => { const i = process.argv.indexOf(`--${n}`); return i > 0 ? process.argv[i + 1] : d; };
const PROFILE = arg('profile');
const OUT = arg('out');
const TAIL = Number(arg('tail', 40));
const URL_ = arg('url', 'https://1vcian.me/Vetro/app/?embed=1&demo=1') + arg('extra', '');
const CHROME = findChrome();
const TRACE = arg('trace', null);
const MBPS = Number(arg('mbps', 0));
const WEBGL = process.argv.includes('--webgl');
// --limit S: how long a step may take to settle (default 90 s).
const LIMIT = Number(arg('limit', 90));
if (!PROFILE || !OUT) {
  console.error('usage: first-half-minute.mjs --profile DIR --out FILE.json [--steps S] [--url URL] [--extra Q] [--tail S] [--trace FILE]');
  process.exit(2);
}
const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));
const hostT = () => cpus().reduce((a, c) => { const t = c.times; const all = t.user + t.nice + t.sys + t.idle + t.irq; return { busy: a.busy + all - t.idle, total: a.total + all }; }, { busy: 0, total: 0 });

const proc = spawn(CHROME, ['--headless=new', '--remote-debugging-port=0', `--user-data-dir=${PROFILE}`, '--no-first-run', '--no-default-browser-check',
  '--hide-scrollbars', '--mute-audio', '--window-size=1280,900', '--lang=en-US',
  '--disable-background-timer-throttling', '--disable-renderer-backgrounding', '--disable-backgrounding-occluded-windows',
  ...(WEBGL ? ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'] : [])], { stdio: ['ignore', 'ignore', 'pipe'], detached: true });
const wsUrl = await new Promise((ok, ko) => {
  let err = '';
  const t = setTimeout(() => ko(new Error('Chrome does not answer')), 60_000);
  proc.stderr.on('data', (d) => { err += d; const m = /DevTools listening on (ws:\/\/\S+)/.exec(err); if (m) { clearTimeout(t); ok(m[1]); } });
});
const cdp = await Cdp.connect(wsUrl);
const r = { url: URL_, start: new Date().toISOString(), samples: [], net: [], events: [] };
const T0 = Date.now();
const now = () => (Date.now() - T0) / 1000;
// Network of every target (page, Workers, nested Workers).
const reqs = new Map();
cdp.events.add((method, p, s) => {
  if (method === 'Target.attachedToTarget') {
    const ss = p.sessionId;
    r.events.push({ t: now(), kind: 'target', value: `${p.targetInfo.type} ${p.targetInfo.url.slice(-60)}` });
    cdp.send('Network.enable', { maxTotalBufferSize: 0, maxResourceBufferSize: 0 }, ss).catch(() => {});
    if (MBPS) cdp.send('Network.emulateNetworkConditions', { offline: false, latency: 0, downloadThroughput: MBPS * 125_000, uploadThroughput: -1 }, ss).catch((e) => r.events.push({ t: now(), kind: 'throttle-failed', value: String(e.message) }));
    cdp.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true }, ss).catch(() => {});
    cdp.send('Runtime.runIfWaitingForDebugger', {}, ss).catch(() => {});
  }
  // The page's service worker carries the app's requests (coi-serviceworker):
  // it is not a child of the page, so it is attached here.
  if (method === 'Target.targetCreated' && p.targetInfo.type === 'service_worker') {
    cdp.send('Target.attachToTarget', { targetId: p.targetInfo.targetId, flatten: true }).catch(() => {});
  }
  if (method === 'Network.requestWillBeSent') {
    const h = p.request.headers ?? {};
    reqs.set(`${s}:${p.requestId}`, { t: now(), url: p.request.url.replace(/^https:\/\/[^/]+\/aosp\/[^/]+\//, ''), range: h.Range ?? h.range ?? null, s: (s ?? '').slice(0, 6) });
  }
  if (method === 'Network.responseReceived') {
    const q = reqs.get(`${s}:${p.requestId}`); if (q) { q.status = p.response.status; q.ttfb = +(now() - q.t).toFixed(3); }
  }
  if (method === 'Network.loadingFinished' || method === 'Network.loadingFailed') {
    const k = `${s}:${p.requestId}`; const q = reqs.get(k);
    if (q) { q.end = +(now() - q.t).toFixed(3); q.bytes = p.encodedDataLength ?? null; if (p.errorText) q.err = p.errorText; r.net.push(q); reqs.delete(k); }
  }
});
const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
const page = new Page(cdp, sessionId);
await cdp.send('Page.enable', {}, sessionId);
await cdp.send('Network.enable', {}, sessionId);
if (MBPS) await cdp.send('Network.emulateNetworkConditions', { offline: false, latency: 0, downloadThroughput: MBPS * 125_000, uploadThroughput: -1 }, sessionId);
await cdp.send('Target.setDiscoverTargets', { discover: true });
await cdp.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true }, sessionId);
/** One line per step: its times and what it cost. */
function summary(r) {
  const adb = r.events.find((e) => e.kind === 'adb' && e.value === 'ready')?.t;
  console.log(`phone shown ${r.shownS?.toFixed(1)} s after the page opened, adb ready ${adb && r.shownS ? (adb - r.shownS).toFixed(1) : '-'} s after it`);
  for (const s of r.steps) {
    const a = s.tapStats ?? { wait: 0, fromSource: 0, fromCache: 0, httpMiB: 0, guest: r.samples[0]?.guest ?? 0 };
    const b = s.settledStats ?? r.samples.at(-1);
    if (!b) continue;
    console.log(`STEP ${s.kind} at +${s.fromShownS} s: ready ${s.readyS ?? '-'} s, first change ${s.firstChangeS ?? '-'} s, settled ${s.settledS ?? '-'} s; disk wait ${((b.wait - a.wait) / 1000).toFixed(1)} s, `
      + `${b.fromSource - a.fromSource} blocks from the network (${(b.httpMiB - a.httpMiB).toFixed(0)} MiB), ${b.fromCache - a.fromCache} from the cache, prefetched ${b.pf} (${b.pfPending} pending), `
      + `guest ${(b.guest - a.guest).toFixed(1)} s, ${(-b.ahead / 1000).toFixed(1)} s behind the clock, host busy ${s.hostBusy ?? '-'}${s.error ? `; ERROR ${s.error}` : ''}`);
  }
}
const save = () => writeFileSync(OUT, JSON.stringify(r, null, 1));
try {
  await cdp.send('Page.navigate', { url: URL_ }, sessionId);
  const Q = `(() => { const v = window.vetroState; const s = v?.stats; const a = window.vetroAndroid?.state?.();
    const http = s ? s.disks.reduce((n, d) => [n[0] + d.http.requests, n[1] + d.http.bytes], [0, 0]) : [0, 0];
    return { shown: !!v?.firstFrame, progress: v?.progress ?? null, status: document.getElementById('status')?.textContent ?? null, adb: a?.adb?.state ?? null, gpu: v?.gpu?.mode ?? null,
      s: s ? { guest: +s.guestSecs.toFixed(2), ahead: Math.round(s.aheadMs), mips: Math.round(s.mips), wait: Math.round(s.feeder.waitMs), served: s.feeder.served, fromSource: s.feeder.fromSource, fromCache: s.feeder.fromCache,
        pf: s.feeder.prefetched, pfPending: s.feeder.prefetchPending, pfWait: Math.round(s.feeder.prefetchWaitMs ?? 0), httpReq: http[0], httpMiB: +(http[1] / 2 ** 20).toFixed(1),
        compileMs: s.jitHost ? Math.round(s.jitHost.compileMs) : null, cores: s.coresOnline?.online ?? null, traceLen: s.diskTrace?.[0]?.length ?? 0 } : null }; })()`;
  // Steps: "minesweeper@3,home,flowit,volume": the first AT s after the phone
  // shows (or @S), each later one 2 s after the previous settled.
  const steps = arg('steps', 'minesweeper@3').split(',').map((x) => { const [k, at] = x.split('@'); return { kind: k, at: at === undefined ? null : Number(at) }; });
  r.steps = [];
  let shownAt = null; const last = {}; let h0 = null;
  let rect = null;
  const shot = async () => {
    if (!rect) rect = await page.eval("(() => { const b = document.getElementById('screen').getBoundingClientRect(); return { x: b.left, y: b.top, width: b.width, height: b.height, scale: 0.3 }; })()");
    const { data } = await cdp.send('Page.captureScreenshot', { format: 'jpeg', quality: 40, clip: rect }, sessionId);
    return data;
  };
  // Real input on the screen (fractions of it), as live-path.mjs does.
  const mouse = (type, fx, fy, buttons = 1) => cdp.send('Input.dispatchMouseEvent', { type, x: rect.x + fx * rect.width, y: rect.y + fy * rect.height, button: 'left', buttons, clickCount: 1 }, sessionId);
  const tapAt = async (fx, fy) => { await mouse('mousePressed', fx, fy); await sleep(80); await mouse('mouseReleased', fx, fy, 0); };
  const swipe = async (x0, y0, x1, y1, ms = 300) => {
    await mouse('mousePressed', x0, y0);
    for (let i = 1; i <= 10; i++) { await sleep(ms / 10); await mouse('mouseMoved', x0 + (x1 - x0) * i / 10, y0 + (y1 - y0) * i / 10); }
    await mouse('mouseReleased', x1, y1, 0);
  };
  let si = 0; let cur = null; let nextAt = null; let endAt = null;
  const msg = (k) => k === 'home' ? `{ type: 'vetro:home' }` : k === 'volume' ? `{ type: 'vetro:volume', dir: 'up' }` : `{ type: 'vetro:open-app', app: '${k}' }`;
  for (;;) {
    const q = await page.eval(Q).catch(() => null);
    const t = now();
    if (q) {
      for (const k of ['progress', 'status', 'adb', 'gpu', 'shown']) if (q[k] !== last[k]) { r.events.push({ t, kind: k, value: q[k] }); last[k] = q[k]; }
      if (q.s) r.samples.push({ t, ...q.s });
      if (q.shown && shownAt === null) { shownAt = t; h0 = hostT(); r.shownS = t; console.log(`[${t.toFixed(1)}] shown`); nextAt = shownAt + (steps[0].at ?? 3); }
      if (!cur && si < steps.length && nextAt !== null && t >= nextAt) {
        const st = steps[si++];
        cur = { kind: st.kind, sig: await shot(), last: null, first: null, ready: null, adb: q.adb, progressAt: q.progress };
        cur.tap = now(); cur.h = hostT(); cur.tapStats = q.s; cur.fromShownS = +(cur.tap - shownAt).toFixed(2);
        if (st.kind === 'drawer') await swipe(0.5, 0.85, 0.5, 0.25);
        else if (st.kind.startsWith('tap:')) await tapAt(...st.kind.split(':').slice(1).map(Number));
        else await page.eval(`window.postMessage(${msg(st.kind)}, '*')`);
        console.log(`[${cur.tap.toFixed(1)}] ${st.kind} (+${cur.fromShownS} s after shown, adb ${q.adb})`);
      }
      if (cur && cur.ready === null) {
        const app = !['home', 'volume', 'drawer'].includes(cur.kind) && !cur.kind.startsWith('tap:');
        const evReady = r.events.find((e) => e.kind === 'progress' && e.t >= cur.tap && /is ready/.test(e.value ?? ''));
        if (app && evReady) { cur.ready = evReady.t; cur.readyS = +(evReady.t - cur.tap).toFixed(2); cur.readyStats = q.s; }
        if (!app && cur.first !== null) { cur.ready = cur.first; }
        if (app && /could not|There is no/.test(q.progress ?? '') && q.progress !== cur.progressAt) cur.error = q.progress;
      }
    }
    if (cur) {
      const d = await shot().catch(() => cur.sig);
      const tt = now();
      if (d !== cur.sig) { cur.sig = d; cur.last = tt; if (cur.first === null) { cur.first = tt; cur.firstChangeS = +(tt - cur.tap).toFixed(2); } }
      const ref = Math.max(cur.last ?? cur.ready ?? 0, cur.ready ?? Infinity);
      if (cur.ready !== null && tt - ref >= 1.5) {
        cur.settledS = +((cur.last ?? cur.ready) - cur.tap).toFixed(2);
        cur.settledStats = r.samples.at(-1);
        const b = hostT(); cur.hostBusy = +((b.busy - cur.h.busy) / (b.total - cur.h.total)).toFixed(3);
        delete cur.sig; delete cur.h;
        r.steps.push(cur);
        console.log(`[${tt.toFixed(1)}] ${cur.kind}: ready +${cur.readyS ?? '-'} first change +${cur.firstChangeS} settled +${cur.settledS}`);
        cur = null; nextAt = tt + 2; if (si >= steps.length) endAt = tt + TAIL;
      } else if (tt - cur.tap > LIMIT) {
        cur.error = cur.error ?? `no settle in ${LIMIT} s`; delete cur.sig; delete cur.h; r.steps.push(cur); cur = null; nextAt = tt + 2; if (si >= steps.length) endAt = tt + TAIL;
      }
    }
    if (shownAt === null && t > 900) throw new Error('not shown in 900 s');
    if (endAt !== null && t >= endAt) break;
    save();
    await sleep(250);
  }
  const s0 = r.steps[0] ?? {};
  Object.assign(r, { tapS: s0.tap, readyS: s0.readyS, settledS: s0.settledS, firstChangeS: s0.firstChangeS, tapStats: s0.tapStats, readyStats: s0.readyStats, settledStats: s0.settledStats });
  r.adbReadyS = r.events.find((e) => e.kind === 'adb' && e.value === 'ready')?.t ?? null;
  r.hostBusyShownToEnd = (() => { const b = hostT(); return h0 ? +((b.busy - h0.busy) / (b.total - h0.total)).toFixed(3) : null; })();
  r.diskTrace = await page.eval('window.vetroState?.stats?.diskTrace ?? null').catch(() => null);
  r.jitHint = await page.eval('window.vetroState?.stats?.jitHint ?? null').catch(() => null);
  r.coresOnline = await page.eval('window.vetroState?.stats?.coresOnline ?? null').catch(() => null);
  r.restoreShell = await page.eval('window.vetroState?.stats?.restoreShell ?? null').catch(() => null);
  r.lazy = await page.eval('window.vetroState?.stats?.lazy ?? null').catch(() => null);
  r.stopped = await page.eval('window.vetroState?.stopped ?? null').catch(() => null);
  if (TRACE && r.diskTrace) writeFileSync(TRACE, JSON.stringify(r.diskTrace[0]));
  summary(r);
} catch (e) {
  r.error = String(e.stack ?? e);
  console.log(r.error);
} finally {
  for (const q of reqs.values()) r.net.push({ ...q, pending: true });
  save();
  await Promise.race([cdp.send('Browser.close').catch(() => {}), sleep(3000)]);
  try { process.kill(-proc.pid, 'SIGKILL'); } catch {}
  console.log(`wrote ${OUT}`);
  process.exit(0);
}
