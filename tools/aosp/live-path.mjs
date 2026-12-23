#!/usr/bin/env node
// The owner's path on the app, in headless Chrome, against any URL of the app
// (by default the live site): measures what a user sees (M5/M6).
//
//   node tools/aosp/live-path.mjs [--url URL] [--profile DIR] [--out DIR]
//        [--visit first|second] [--minutes N] [--trace FILE] [--webgl]
//
// One visit: opens the page with the Chrome profile DIR (fresh if it does not
// exist: a first visit downloads the prebuilt snapshot), presses Start, waits
// for the machine to be ready and adb, then follows the path: three taps on
// the home screen, a swipe up to the app drawer, Settings opened from the
// drawer, Home (the page's Home key, or the swipe up from the bottom edge on a
// page without it), a catalog app (Minesweeper)
// installed and opened from the Apps panel, Home. For each action: press to
// the first frame (`vetroState.perf`), press to the screen changing and to it
// settling (the canvas read after each new frame, timed at the frame), the disk wait and HTTP reads it
// caused (`vetroState.stats`). Every 5 s the page's stats (MIPS, guest time,
// disk wait, HTTP reads and bytes) go to a timeline; the guest's own load
// (`top -b -n1`, /proc/loadavg) is read with the page's adb before and after
// the path (`top` over 10 s). Then the session stays open up to --minutes in total with a tap
// on the home screen every 30 s. Screenshots (canvas PNG) and
// measurements.json go to --out.
//
// --embed: the app as an embedded phone (ADR 0052, 0076): --url (on another
// site than 127.0.0.1, e.g. http://localhost:PORT/app/?embed=1&...) in an
// iframe filling a host page on 127.0.0.1 that sends no isolation headers.
// The page's state is read in the frame; the mouse goes through the top page.
// The result also says whether the frame was cross-origin isolated, its cores
// in parallel and the `vetro:ready` messages the host page got.
//
// --webgl: Chrome with WebGL2 (its own SwiftShader on a host without a GPU,
// like the build VM) instead of the GPU turned off: for the accelerated
// graphics path (`&gpu=webgl` in --url, ADR 0037); use it for both paths when
// comparing them. The timeline's `frames` counts the frames the page drew.
//
// --trace FILE: writes the disk blocks the session fetched from the network,
// in order (`stats.diskTrace`, a worker that records it), as a prefetch list
// (docs/specs/guest-image.md, "Prefetch list").
//
// --first-action drawer|settings|app [--first-at S] [--first-profile S]:
// instead of the path, ONE action S seconds (default 0) after the phone first
// shows on the screen, with no tap before it: the app drawer; Settings (the
// drawer, then Settings' icon in it); or the catalog app (--app) installed
// from the Apps panel and opened. Besides the action's own measurements it
// records `first`: when adb became ready and the guest cores came online
// (seconds from the phone showing and from the tap), the page's status
// lines, a 1 s timeline of guest time ahead of the real clock, MIPS, the
// disk wait and bytes fetched and the JIT's compile time; at the tap: cores
// online, guest ahead of the clock, the host's load. --first-profile S: a CPU
// profile of every Worker of the page (the machine's and each core's) for
// the S seconds from the tap, as categories (translated code, interpreter,
// compilation, idle). Then the guest's log (process starts) and its load.
// The same action at --first-at 60 is the warm comparison
// (tools/aosp/first-action.sh runs both in one job,
// tools/aosp/first-action-summary.mjs compares them).

import { createWriteStream, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { cpus, loadavg } from 'node:os';
import { join } from 'node:path';
import { findChrome, launch, openFramed, openPage, serveHost } from '../../tests/web/chrome.mjs';
import { FRAME, followFrames } from './follow-frames.mjs';
import { hostThreads } from './host-threads.mjs';
import { watchdog } from './watchdog.mjs';

const arg = (name, def) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : def;
};
// --jit-profile: the app with ?jitprofile=1 (a build that has it): per action,
// the instruction classes the interpreter and env.simd ran, and the FP state
// that made them miss the JIT's fast paths (ADR 0045).
const JIT_PROFILE = process.argv.includes('--jit-profile');
// --jit-count: ?jitcount=1, the region names and the JIT's call, chain and
// exit counters per action without the class profile (ADR 0049), so a Worker
// CPU profile is not skewed by it (the class profile alone is ~15%).
const JIT_COUNT = process.argv.includes('--jit-count');
// --cpu-profile-actions SECS: a Worker CPU profile of the first SECS seconds of
// the app drawer, Settings, the catalog app's install and its opening (ADR 0045).
const CPU_ACTIONS = Number(arg('cpu-profile-actions', 0));
const URL_ = arg('url', 'https://1vcian.me/Vetro/app/?os=android') + (JIT_PROFILE ? '&jitprofile=1' : '') + (JIT_COUNT ? '&jitcount=1' : '');
const PROFILE = arg('profile', '/tmp/vetro-live-profile');
const OUT = arg('out', '/tmp/vetro-live');
const VISIT = arg('visit', existsSync(PROFILE) ? 'second' : 'first');
const MINUTES = Number(arg('minutes', 8));
const TRACE = arg('trace', null);
const CATALOG_APP = arg('app', 'minesweeper');
const WEBGL = process.argv.includes('--webgl');
const EMBED = process.argv.includes('--embed');
// --guest-phases: the guest's CPU time per process before and after the
// install and the opening, and the guest's log of both (guestCpu, guestLog).
const GUEST_PHASES = process.argv.includes('--guest-phases');
// --host-threads: every 5 s, the CPU share of each of Chrome's threads and the
// host's busy share (Linux /proc, tools/aosp/host-threads.mjs), in
// `hostThreads`; and Chrome's crash events in `crashes`.
const HOST_THREADS = process.argv.includes('--host-threads');
// --cpu-bench N: after the path, a shell loop of N iterations in the guest
// (pure CPU, one thread), then two of them at once (two threads), each
// twice: wall time, guest time and the machine's clock steps (`cpuBench`).
const CPU_BENCH = Number(arg('cpu-bench', 0));
// --fill PLAN (ADR 0107): right after adb is ready, instead of the path, the
// steps of PLAN (comma-separated, `step*N` repeats one): `install:ID` (the
// catalog app installed from the Apps panel), `uninstall:ID` (pm uninstall),
// `dd:MIB` (MIB of random bytes written into /sdcard/Download by the guest),
// `drop:MIB` (a file of MIB random bytes dropped on the screen, ADR 0098),
// `free` (the files written so far removed, sync, fstrim), `save` (the page's
// Save state, waited for), `reload` (the page reloaded, the saved phone
// waited for). After each step: the module's memory and heap by part, the
// disks' written clusters, the guest's free space on /data, and what the page
// says (stopped, the progress line and its note, a refused save). A step the
// machine stops in, or a page that no longer answers, ends the plan; a
// `reload` later in it still runs (what the visitor gets afterwards).
// Results in `fill`.
//
// --loop (ADR 0104): after the path, until --minutes, cycles of ordinary
// use instead of a tap every 30 s: the app drawer and Home, Settings (by
// intent) and Home, the catalog app opened and Home, every third cycle the
// app force-stopped and started cold, every --loop-install cycles (default 6)
// a second catalog app (--app2, default flowit) uninstalled and installed
// again and opened; then a minute idle with two taps. One entry per cycle in
// `cycles` (its actions' times, the renderer's VmData, the JIT engines'
// counters); the cycles' actions are not in `actions` and leave no
// screenshot.
const LOOP = process.argv.includes('--loop');
const LOOP_INSTALL = Number(arg('loop-install', 6));
const APP2 = arg('app2', 'flowit');
// --gc-at-end (ADR 0104, a measurement only): at the end, the renderer's
// VmData, then a garbage collection asked of every JS heap of the page
// through DevTools (HeapProfiler.collectGarbage), then VmData again 20 s
// later: how much of the size was memory nothing used any more.
const GC_AT_END = process.argv.includes('--gc-at-end');
// --short: the path up to the first Home (three taps, the app drawer,
// Settings, Home), then the end: no catalog app, no idle minutes.
const SHORT = process.argv.includes('--short');
// --first-action: one action right after the phone shows (see the top).
const FIRST = arg('first-action', null);
if (FIRST && !['drawer', 'settings', 'app', 'none'].includes(FIRST)) throw new Error(`--first-action ${FIRST}: drawer, settings, app or none`);
// A number of seconds, or `cores`: one second after the page reports the
// guest's cores online (`stats.coresOnline`).
const FIRST_AT_ARG = arg('first-at', '0');
const FIRST_AT = FIRST_AT_ARG === 'cores' ? 'cores' : Number(FIRST_AT_ARG);
const FIRST_PROFILE = Number(arg('first-profile', 0));
mkdirSync(OUT, { recursive: true });

const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));
const t0 = Date.now();
const secs = () => ((Date.now() - t0) / 1000).toFixed(1);
const log = (s) => console.log(`[${secs()} s] ${s}`);
const result = { url: URL_, visit: VISIT, start: new Date().toISOString(), actions: [], timeline: [], guest: [] };
const save = () => writeFileSync(join(OUT, `measurements-${VISIT}.json`), JSON.stringify(result, null, 2));
const dog = watchdog({
  deadlineMs: Number(arg('deadline', 75)) * 60_000,
  onHang: (msg) => {
    log(msg);
    result.error = msg;
    result.end = new Date().toISOString();
    try {
      save();
    } catch {}
    try {
      process.kill(-proc.pid, 'SIGKILL');
    } catch {}
    process.exit(3);
  },
});

const chrome = findChrome();
if (!chrome) throw new Error('Chrome not found (VETRO_CHROME)');
// --host-port N: the host page's port (a vm-run.sh job's own ports); taken
// before Chrome starts, so that a port in use fails with no Chrome left behind.
const embedHost = EMBED ? await serveHost({ port: Number(arg('host-port', 0)) }) : null;
const { proc, cdp } = await launch(chrome, PROFILE, { webgl: WEBGL });
// `page`: where the app runs (eval); `input`: where mouse events go.
const opened = EMBED ? await openFramed(cdp, embedHost.url, URL_) : await openPage(cdp, URL_);
const page = opened.frame ?? opened.page;
const input = opened.host ?? page;
const host = HOST_THREADS ? hostThreads(proc.pid, { t0 }) : null;
const workers = [];
/**
 * --host-threads: the page did not answer an eval. Which of its threads
 * still answer (a trivial eval in each Worker, 10 s each), and where the
 * page's main thread and each Worker are (Debugger.pause: the JS stack if
 * it runs JS, nothing if it is blocked outside JS), into `hangs`.
 */
async function hangProbe(why) {
  const lim = (p, ms) => Promise.race([p, new Promise((ok) => setTimeout(() => ok({ noAnswer: ms }), ms))]);
  const probe = { wall: (Date.now() - t0) / 1000, why, workers: [] };
  const pausedIn = async (s) => {
    let got;
    const seen = new Promise((ok) => {
      got = (method, params, sid) => {
        if (method === 'Debugger.paused' && sid === s) ok(params.callFrames.slice(0, 12).map((f) => `${f.functionName || '(anon)'} ${f.url.split('/').pop()}:${f.location.lineNumber + 1}`));
      };
      cdp.events.add(got);
    });
    await lim(cdp.send('Debugger.enable', {}, s), 5000);
    await lim(cdp.send('Debugger.pause', {}, s), 5000);
    const r = await lim(seen, 10_000);
    cdp.events.delete(got);
    cdp.send('Debugger.resume', {}, s).catch(() => {});
    cdp.send('Debugger.disable', {}, s).catch(() => {});
    return r;
  };
  for (const w of workers) {
    const t = Date.now();
    const r = await lim(cdp.send('Runtime.evaluate', { expression: '1 + 1', returnByValue: true }, w.s).catch((e) => ({ error: String(e.message ?? e) })), 10_000);
    probe.workers.push({ url: w.url.split('/').pop(), at: w.at, answer: r?.result?.value ?? r, ms: Date.now() - t, stack: await pausedIn(w.s).catch((e) => String(e)) });
  }
  probe.main = await pausedIn(page.s).catch((e) => String(e));
  (result.hangs ??= []).push(probe);
  log(`hang probe: ${JSON.stringify(probe)}`);
  save();
}
if (host) {
  // Chrome's own log (VETRO_CHROME_ARGS=--enable-logging=stderr): a renderer
  // that crashes or hangs says why there.
  const errLog = createWriteStream(join(OUT, `${VISIT}-chrome-stderr.txt`));
  proc.stderr.on('data', (d) => errLog.write(`[${secs()} s] ${d}`));
  result.hostThreads = host.samples;
  result.crashes = [];
  // The page's Workers, attached (not paused) so that a page that stops
  // answering can be asked which of its threads still do (hangProbe).
  cdp.events.add((method, params, sessionId) => {
    if (method === 'Target.attachedToTarget' && sessionId === page.s && params.targetInfo.type === 'worker') {
      workers.push({ s: params.sessionId, url: params.targetInfo.url, at: (Date.now() - t0) / 1000 });
    }
  });
  await cdp.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true }, page.s).catch(() => {});
  cdp.events.add((method, params) => {
    if (/crash/i.test(method)) {
      result.crashes.push({ wall: (Date.now() - t0) / 1000, method, params });
      log(`Chrome: ${method} ${JSON.stringify(params ?? {})}`);
    }
  });
}
// Nothing waits for ever (tools/aosp/watchdog.mjs): every eval in the page
// has a limit (EVAL_MS), the waits say what they wait for, and the whole run
// has a deadline (--deadline MIN, default 75) after which it saves what it
// has, with the error naming what it was waiting for, and exits 3.
const EVAL_MS = 180_000;
const waitingFor = (what) => dog.waitingFor(what);
const ev = (e, ms = EVAL_MS) => dog.limit(page.eval(e), ms, `page eval ${e.slice(0, 80)}`);
const waitFor = (what, pred, ms) => {
  waitingFor(what);
  return page.waitFor(what, pred, ms);
};

async function shot(name) {
  const url = await ev("document.getElementById('screen').toDataURL('image/png')");
  writeFileSync(join(OUT, `${VISIT}-${name}.png`), Buffer.from(url.split(',')[1], 'base64'));
}

/** Stats now: guest seconds, MIPS, disk wait (s), HTTP reads and MiB. */
// The page's main thread: a 100 ms timer's largest lateness since the last
// read (ms), installed by the first read.
const LAG = `(window.__vetroLag ??= (() => { const o = { max: 0, last: performance.now() };
  setInterval(() => { const n = performance.now(); o.max = Math.max(o.max, n - o.last - 100); o.last = n; }, 100); return o; })(),
  (() => { const m = window.__vetroLag.max; window.__vetroLag.max = 0; return Math.round(m); })())`;
async function stats(ms = EVAL_MS) {
  const e0 = Date.now();
  const s = await ev(`window.vetroState?.stats ? { ...window.vetroState.stats, frames: window.vetroState.perf.frames, lagMs: ${LAG} } : null`, ms);
  if (!s) return null;
  const http = s.disks.reduce((a, d) => ({ requests: a.requests + d.http.requests, bytes: a.bytes + d.http.bytes }), { requests: 0, bytes: 0 });
  return { wall: (Date.now() - t0) / 1000, guest: s.guestSecs, steps: s.steps, mips: s.mips, waitS: s.feeder.waitMs / 1000, served: s.feeder.served, fromSource: s.feeder.fromSource,
    fromCache: s.feeder.fromCache, requests: http.requests, mib: http.bytes / 2 ** 20, memory: s.memory / 2 ** 20, aheadMs: s.aheadMs,
    speed: s.speed ?? 1, speedChanges: s.speedChanges ?? null, frames: s.frames, prefetched: s.feeder.prefetched ?? null, jitModules: s.jit?.modules ?? null, jitCompileS: s.jitHost ? s.jitHost.compileMs / 1000 : null,
    // Every JIT counter (cumulative: an action's are the difference).
    jit: s.jit ? Object.fromEntries(Object.entries(s.jit).filter(([, v]) => typeof v === 'number')) : null,
    // A deferred snapshot save in progress (ADR 0046).
    save: s.save ?? null,
    // A lazy restore (ADR 0078): waits, pages and pieces still missing.
    lazy: s.lazy ? (({ trace, ...l }) => l)(s.lazy) : null,
    // The guest cores online (ADR 0074, 0084): the list once the page has brought them.
    cores: s.coresOnline?.online ?? null,
    // ?kstats=1 (research, docs/research/no-emulated-kernel.md): the kernel
    // and user counters and the machine's step counters (cumulative).
    kstats: s.kstats ?? null, perf: s.perf ?? null,
    // ADR 0104: each JIT engine's live and released modules and what V8 freed
    // of them (core 0 first, then every core Worker).
    jitMemory: s.jitMemory ?? null,
    // ADR 0107: the module's heap by part (MiB): live bytes (guest RAM
    // included; the rest of `memory` is the allocator's slack), the disks'
    // written clusters (4 KiB each) and base-image blocks held, what a save
    // would need now (the GPU's contents and 32 MiB).
    heapUsed: s.heap?.used != null ? s.heap.used / 2 ** 20 : null, saveNeed: s.heap?.saveNeed != null ? s.heap.saveNeed / 2 ** 20 : null,
    cow: s.disks.reduce((n, d) => n + (d.dirtyClusters ?? 0), 0), cacheMiB: s.disks.reduce((n, d) => n + (d.cachedBlocks ?? 0) * (d.blockSize ?? 0), 0) / 2 ** 20,
    // The page's main thread: the eval's round trip and the timer's lateness (ms).
    evalMs: Date.now() - e0, lagMs: s.lagMs ?? null };
}

/** An action's JIT counters (dispatches, chains and exits by kind only with ?jitprofile=1 or ?jitcount=1). */
const jitDelta = (a, b) => (a?.jit && b?.jit ? Object.fromEntries(Object.keys(b.jit).map((k) => [k, b.jit[k] - (a.jit[k] ?? 0)])) : null);

/**
 * What happened between two stats(): the disk wait and HTTP reads, guest
 * seconds, MIPS, guest instructions, the JIT's counters and the host time
 * spent making the JIT's modules.
 */
const costs = (s0, s1) => (s0 && s1 ? {
  diskWaitS: s1.waitS - s0.waitS, httpReads: s1.requests - s0.requests, httpMiB: s1.mib - s0.mib, guestS: s1.guest - s0.guest,
  mips: (s1.steps - s0.steps) / 1e6 / ((s1.wall - s0.wall) || 1), steps: s1.steps - s0.steps, jit: jitDelta(s0, s1),
  jitCompileS: s1.jitCompileS !== null && s0.jitCompileS !== null ? s1.jitCompileS - s0.jitCompileS : null,
  kstats: s0.kstats && s1.kstats ? s1.kstats.map((v, i) => v - (s0.kstats[i] ?? 0)) : null,
  perf: s0.perf && s1.perf ? Object.fromEntries(Object.keys(s1.perf).map((k) => [k, s1.perf[k] - (s0.perf[k] ?? 0)])) : null,
  // The guest CPU speed at the end (ADR 0051, 0103).
  speed: s1.speed,
  // A lazy restore (ADR 0078): the waits for a piece of RAM during the action.
  lazyWaits: s0.lazy && s1.lazy ? s1.lazy.waits - s0.lazy.waits : null, lazyWaitS: s0.lazy && s1.lazy ? (s1.lazy.waitMs - s0.lazy.waitMs) / 1000 : null,
} : { diskWaitS: null, httpReads: null, httpMiB: null, guestS: null, mips: null, steps: null, jit: null, jitCompileS: null });

let sampling = true;
let heapAt = 0;
(async () => {
  while (sampling) {
    const w = (Date.now() - t0) / 1000;
    // --host-threads: 30 s is a page that stopped answering (lag p90 30 ms).
    const s = await stats(HOST_THREADS ? 30_000 : EVAL_MS).catch((e) => (HOST_THREADS ? { wall: w, evalFailed: String(e.message ?? e).slice(0, 120) } : null));
    if (s?.evalFailed && (result.hangs?.length ?? 0) < 3) await hangProbe(s.evalFailed).catch((e) => log(`hang probe failed: ${e.message ?? e}`));
    if (s) result.timeline.push(s);
    // --host-threads: V8's own view of each JS heap (the page's and every
    // Worker's), every minute (ADR 0104).
    if (HOST_THREADS && s && !s.evalFailed && !(heapAt > Date.now() - 60_000)) {
      heapAt = Date.now();
      const lim = (p) => Promise.race([p, sleep(5000).then(() => null)]);
      const heaps = { wall: (Date.now() - t0) / 1000, page: (await lim(cdp.send('Runtime.getHeapUsage', {}, page.s).catch(() => null))) ?? null, workers: [] };
      for (const w of workers) {
        const h = await lim(cdp.send('Runtime.getHeapUsage', {}, w.s).catch(() => null));
        heaps.workers.push({ url: w.url.split('/').pop(), usedMiB: h ? +(h.usedSize / 2 ** 20).toFixed(1) : null, totalMiB: h ? +(h.totalSize / 2 ** 20).toFixed(1) : null });
      }
      if (heaps.page) heaps.page = { usedMiB: +(heaps.page.usedSize / 2 ** 20).toFixed(1), totalMiB: +(heaps.page.totalSize / 2 ** 20).toFixed(1) };
      (result.heaps ??= []).push(heaps);
    }
    await sleep(5000);
  }
})();

const SIG = `(() => {
  const c = document.getElementById('screen');
  const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
  const out = [];
  for (let y = 4; y < c.height; y += 12) for (let x = 4; x < c.width; x += 12) { const o = (y * c.width + x) * 4; out.push((d[o] >> 3) << 10 | (d[o + 1] >> 3) << 5 | d[o + 2] >> 3); }
  return out;
})()`;

/**
 * The JIT profile now (`vetroState.jitProfile`, cumulative, every 5 s), as
 * counts per "section | class": `interp` (interpreter steps), `interp-fp`
 * (their FP state), `simd` (env.simd calls), `simd-fp`.
 */
async function jitProf() {
  if (!JIT_PROFILE) return null;
  const p = await ev('window.vetroState.jitProfile ?? null');
  if (!p) return null;
  const out = {};
  let sec = 'interp';
  for (const line of p.text.split('\n')) {
    if (line.startsWith('env.simd:')) sec = 'simd';
    // The regions' instructions by path and class (vetro_jit::counts).
    const j = line.match(/^(path|class)\s+(\d+)\s+[\d.]+%\s+(.*)$/);
    if (j) out[`jit-${j[1]} | ${j[3]}`] = Number(j[2]);
    const jt = line.match(/^translated by path: (\d+) instructions counted/);
    if (jt) out['jit-path | total'] = Number(jt[1]);
    else if (line.startsWith('FP by state')) sec = sec.startsWith('simd') ? 'simd-fp' : 'interp-fp';
    const m = line.match(/^\s*(\d+)\s+[\d.]+%\s+(.*)$/);
    if (m) out[`${sec} | ${m[2]}`] = Number(m[1]);
    const t = line.match(/instructions with the JIT active: (\d+)/);
    if (t) out[`${sec} | total`] = Number(t[1]);
  }
  return out;
}

/** The `n` largest differences per section between two jitProf() results. */
function profDelta(a, b, n = 40) {
  if (!a || !b) return null;
  const by = {};
  for (const [k, v] of Object.entries(b)) {
    const d = v - (a[k] ?? 0);
    if (d <= 0) continue;
    const [sec, ...rest] = k.split(' | ');
    (by[sec] ??= []).push([rest.join(' | '), d]);
  }
  for (const sec of Object.keys(by)) by[sec] = by[sec].sort((x, y) => y[1] - x[1]).slice(0, n);
  return by;
}

/** Client coordinates of guest pixel (gx, gy). */
async function at(gx, gy) {
  return ev(`(() => { const c = document.getElementById('screen'); c.scrollIntoView({ block: 'center' }); const b = c.getBoundingClientRect();
    return { x: b.left + ${gx} * b.width / c.width, y: b.top + ${gy} * b.height / c.height }; })()`);
}
const mouse = (type, p, buttons = 1) => cdp.send('Input.dispatchMouseEvent', { type, x: p.x, y: p.y, button: 'left', buttons, clickCount: 1 }, input.s);

/**
 * One timed action: `act()` presses; then the screen is followed frame by
 * frame until it has changed (> `minChange` of the grid) and stayed still
 * for `stillMs`, or `limitMs`. Also the disk wait and reads during it.
 *
 * followFrames (follow-frames.mjs): the frame counter is looked at every
 * 100 ms; the canvas is read (SIG, and `until`) only after a new frame was
 * drawn, and a change is timed at that frame's time on the page's clock. Before 2026-12-06 the whole canvas was read every 100 ms during
 * every action, a read-back that competed with the guest's cores for host
 * threads, and a change was timed when the sample saw it: `changed` and
 * `settled` were up to one sample (100 ms) plus the eval's latency later
 * than the frame. The end conditions are the same.
 */
async function timed(name, act, { minChange = 0.02, stillMs = 2000, limitMs = 90_000, check = null, until = null, settledHook = null, quiet = false } = {}) {
  const before = await ev(SIG);
  const s0 = await stats();
  const n0 = await ev('window.vetroState.perf.taps.length');
  const p0 = await jitProf();
  const cpu = CPU_ACTIONS && !quiet && /drawer|Settings|open (?!app)/.test(name)
    ? profileWorker(name.replace(/\W+/g, '-'), CPU_ACTIONS).catch((e) => log(`no Worker profile: ${e.message}`)) : null;
  waitingFor(`action: ${name}`);
  const f0 = await ev(FRAME);
  const ts = Date.now();
  await act();
  const { changed, settled, done, frames, reads } = await followFrames({
    f0, before, frame: () => ev(FRAME), sig: () => ev(SIG), until: until && (() => ev(until)),
    sleep, wall: Date.now, minChange, stillMs, limitMs,
  });
  // Runs before the Worker profile's window ends (a guest read right after the action).
  if (settledHook) await settledHook();
  if (cpu) await cpu;
  const frame = await ev(`window.vetroState.perf.taps[${n0}]?.frameMs ?? null`);
  const s1 = await stats();
  const a = { name, frameMs: frame, changedMs: changed, doneMs: done, settledMs: settled, ...costs(s0, s1), wallS: (Date.now() - ts) / 1000, startedAt: ts,
    // Seconds since the page was opened, at the press and at the outcome
    // (done, else settled).
    startS: (ts - t0) / 1000, endS: (ts - t0 + (done ?? settled ?? changed ?? 0)) / 1000,
    // Frames drawn during the action, and how many times the canvas was read.
    frames, canvasReads: reads,
    // The guest CPU speed at the end of the action (ADR 0051).
    speed: s1?.speed ?? null };
  if (JIT_PROFILE) {
    // The profile is refreshed every 5 s: wait for one after the action.
    await sleep(5500);
    a.jitProfile = profDelta(p0, await jitProf());
  }
  if (check) a.check = await check().catch((e) => `error: ${e.message}`);
  // --loop: a cycle's actions go to its entry in `cycles`, with no screenshot.
  if (quiet) return a;
  result.actions.push(a);
  log(`${name}: first frame ${frame?.toFixed(0)} ms, changed ${changed} ms${until ? `, done ${done} ms` : ''}, settled ${settled} ms, ${a.mips?.toFixed(1)} MIPS, guest ${a.guestS?.toFixed(1)} s in ${a.wallS.toFixed(1)} s, disk wait ${a.diskWaitS?.toFixed(1)} s, ${a.httpReads} HTTP reads (${a.httpMiB?.toFixed(1)} MiB)${a.check ? `, ${a.check}` : ''}`);
  await shot(name.replace(/\W+/g, '-'));
  save();
  return a;
}

async function tap(gx, gy) {
  const p = await at(gx, gy);
  await mouse('mousePressed', p);
  await sleep(80);
  await mouse('mouseReleased', p, 0);
}

async function swipe(x0, y0, x1, y1, ms = 300) {
  const n = 10;
  await mouse('mousePressed', await at(x0, y0));
  for (let i = 1; i <= n; i++) {
    await sleep(ms / n);
    await mouse('mouseMoved', await at(x0 + (x1 - x0) * i / n, y0 + (y1 - y0) * i / n));
  }
  await mouse('mouseReleased', await at(x1, y1), 0);
}

/**
 * ADR 0106: the page's deep diagnostics the first time an adb request gets
 * no answer (the page's adb client and request queue, the machine's
 * interrupts and virtio queues, the guest's own view through a new adb
 * stream or the console), in `<visit>-adb-diag.json`, with a summary in
 * the log. Once per run: later silences are the same one.
 */
let adbDiagDone = null;
function adbDiag(why) {
  if (adbDiagDone) return adbDiagDone;
  adbDiagDone = (async () => {
    log(`adb diagnostics (${why})`);
    const d = await ev('window.vetroDiag ? window.vetroDiag({ deep: true, probeMs: 30000 }) : null', 150_000).catch((e) => ({ error: String(e.message ?? e) }));
    result.adbDiag = { why, atS: (Date.now() - t0) / 1000, file: `${VISIT}-adb-diag.json` };
    writeFileSync(join(OUT, `${VISIT}-adb-diag.json`), JSON.stringify(d, null, 2));
    const w = d?.worker;
    const deep = w?.deep;
    const a = w?.adb;
    const lines = [];
    if (a) {
      lines.push(`adb: ready ${a.adbReady}, busy ${a.busy}, current ${JSON.stringify(a.current)}, queued ${a.queued}, history ${JSON.stringify(a.history)}`);
      const c = a.client;
      if (c) {
        lines.push(`client: lost ${c.lost}, out queued ${c.outQueued} B, in partial ${c.inPartial} B, last sent ${c.lastSentAgoMs} ms ago, last received ${c.lastRecv} ${c.lastRecvAgoMs} ms ago, transport ${JSON.stringify(c.transport)}`);
        for (const st of c.streams) lines.push(`  stream ${st.local}/${st.remote} ${st.service.slice(0, 60)}: age ${st.ageMs} ms, in ${st.bytesIn} B (last ${st.lastIn} ${st.lastInAgoMs} ms ago), out ${st.bytesOut} B (last ${st.lastOut} ${st.lastOutAgoMs} ms ago), waitingOkay ${st.waitingOkay}, queued ${st.queued}`);
      }
    }
    if (typeof deep === 'object' && deep) {
      const net = (t) => (t ?? '').split('\n').filter((l, i, all) => /^(core|gic|virtio slot \d+ \(net\)|host conn)/.test(l) || (/^  queue/.test(l) && /\(net\)/.test(all.slice(0, i).reverse().find((x) => /^virtio slot/.test(x)) ?? '')));
      lines.push('machine (first):', ...net(deep.irq1).map((l) => `  ${l}`));
      lines.push('machine (3 s later):', ...net(deep.irq2).map((l) => `  ${l}`));
      lines.push(`guest via a new adb stream: ${deep.probe?.ok ? `answered in ${deep.probe.ms} ms` : `no (${deep.probe?.error})`}`);
      if (deep.probe?.ok) lines.push(...String(deep.probe.stdout).split('\n').slice(0, 60).map((l) => `  ${l}`));
      if (deep.console) lines.push(`guest via the console: ${deep.console.complete ? 'complete' : 'incomplete'} in ${deep.console.ms} ms`, ...deep.console.text.split('\n').slice(0, 60).map((l) => `  ${l}`));
    } else lines.push(`deep: ${JSON.stringify(deep ?? d)}`.slice(0, 2000));
    for (const l of lines) log(l);
    result.adbDiag.summary = lines.slice(0, 200);
    save();
  })().catch((e) => log(`adb diagnostics failed: ${e.message ?? e}`));
  return adbDiagDone;
}

const sh = async (cmd, ms = 120_000) => {
  waitingFor(`adb shell: ${cmd.slice(0, 60)}`);
  const r = await Promise.race([ev(`window.vetroAndroid.shell(${JSON.stringify(cmd)})`), sleep(ms).then(() => ({ stdout: `(timeout ${ms / 1000} s)`, timedOut: true }))]);
  if (r.timedOut) await adbDiag(`no answer in ${ms / 1000} s to adb shell ${cmd.slice(0, 60)}`);
  return r.stdout ?? '';
};
const focus = async () => (await sh('dumpsys window | grep -m1 mCurrentFocus')).trim();
/**
 * The app in front: the focused window and the top resumed activity. The
 * focus alone is not enough: on the tablet profiles the first app opened from
 * the launcher in a session gets the taskbar's tip ("Do more with the
 * Taskbar", image 160cb2d) over it, a window named `Taskbar Overlay` that
 * takes the focus while the app is open behind it (2026-12-18,
 * tools/research/drawer-taps.mjs).
 */
const front = async () => `${await focus()} ${(await sh('dumpsys activity activities | grep -m1 topResumedActivity')).trim()}`;
/**
 * Settings' icon in the open app drawer, guest pixels: read from the drawer
 * itself (`uiautomator dump`, the item whose label is exactly "Settings", not
 * "microG Settings"), so the tap follows the profile's layout; the icon's
 * middle is a third of the way down the item (the icon over its label).
 * The dump runs after the drawer's action has settled and is followed by 3 s
 * of quiet before the tap. --settings X,Y overrides it. If the dump has no
 * such item: the place on the default profile, tablet-light (960x600, a sheet
 * in the middle of the screen, bounds 690,111-795,249, image 160cb2d,
 * 2026-12-18). Until 2026-12-18 the tap went to 10% and 47% of the screen,
 * the place on the old `light` profile's full-screen drawer: the wallpaper
 * beside tablet-light's sheet (the tap closed the drawer) and microG
 * Settings on phone-light, so the path fell back to `am start`
 * (docs/progress/M4.md, 2026-12-10 and 2026-12-18).
 */
async function settingsAt(W, H) {
  if (arg('settings', '')) return { at: arg('settings').split(',').map(Number), from: '--settings' };
  const dump = await sh('uiautomator dump /data/local/tmp/live-ui.xml >/dev/null 2>&1; cat /data/local/tmp/live-ui.xml', 90_000);
  const m = /text="Settings"[^>]*bounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]"/.exec(dump);
  await sleep(3000);
  if (m) {
    const [x0, y0, x1, y1] = m.slice(1).map(Number);
    return { at: [Math.round((x0 + x1) / 2), Math.round(y0 + (y1 - y0) * 0.35)], from: `uiautomator, bounds ${x0},${y0} ${x1},${y1}` };
  }
  return { at: [Math.round(W * 0.774), Math.round(H * 0.265)], from: 'tablet-light default (not in the dump)' };
}

/**
 * A CPU profile of the machine's Worker for `secs` seconds (a second DevTools
 * client: the page's target, auto-attach to its dedicated Worker, Profiler):
 * the profile in <out>/<visit>-<label>.cpuprofile and the functions with the
 * most self time in the measurements.
 */
/**
 * The kind of code a CPU profile's frame belongs to: idle, the collector,
 * JS by file, WebAssembly compilation, vetro-wasm by crate (from the Rust
 * symbol), and the JIT's own modules (regions, dispatcher, runtime: every
 * other wasm module).
 */
function profileCategory(f) {
  const name = f.functionName || '';
  const file = f.url.split('/').pop();
  if (name === '(idle)') return 'idle';
  if (name === '(garbage collector)') return 'garbage collector';
  if (name === '(program)') return 'browser (program)';
  if (f.url.startsWith('wasm://')) {
    if (!file.startsWith('vetro_wasm')) return 'JIT modules (regions, dispatcher, runtime)';
    const crate = /vetro_(snapshot|cpu|mmu|jit_native|jit|machine|platform|gfxstream|net|analysis|wasm)/.exec(name)?.[1];
    return crate ? `vetro-wasm: vetro_${crate}` : 'vetro-wasm: other (core, alloc, compiler builtins)';
  }
  if (/\.mjs$/.test(file)) return `JS: ${file}`;
  if (!f.url && /^(Module|Instance|compile|instantiate|validate)$/.test(name)) return 'WebAssembly compilation (Module, Instance)';
  if (!f.url) return `browser: ${name || '(anonymous)'}`;
  return `other: ${file}`;
}

async function profileWorker(label, secs) {
  const { readFileSync } = await import('node:fs');
  const [port, path] = readFileSync(join(PROFILE, 'DevToolsActivePort'), 'utf8').trim().split('\n');
  const ws = new WebSocket(`ws://127.0.0.1:${port}${path}`);
  await new Promise((ok, ko) => ((ws.onopen = ok), (ws.onerror = ko)));
  let id = 0;
  const pending = new Map();
  let worker = null;
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data);
    if (m.id && pending.has(m.id)) {
      pending.get(m.id)(m);
      pending.delete(m.id);
    } else if (m.method === 'Target.attachedToTarget' && m.params.targetInfo.type === 'worker') worker = m.params.sessionId;
  };
  const send = (method, params = {}, sessionId) => new Promise((ok) => {
    pending.set(++id, ok);
    ws.send(JSON.stringify({ id, method, params, sessionId }));
  });
  try {
    const { result: { targetInfos } } = await send('Target.getTargets');
    const target = targetInfos.find((t) => t.type === 'page' && t.url.includes('/app/'));
    const { result: { sessionId } } = await send('Target.attachToTarget', { targetId: target.targetId, flatten: true });
    await send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true }, sessionId);
    for (let i = 0; i < 50 && !worker; i++) await sleep(100);
    if (!worker) throw new Error('no Worker target');
    await send('Profiler.enable', {}, worker);
    await send('Profiler.setSamplingInterval', { interval: 500 }, worker);
    const s0 = await stats();
    await send('Profiler.start', {}, worker);
    await sleep(secs * 1000);
    const { result: { profile } } = await send('Profiler.stop', {}, worker);
    const s1 = await stats();
    writeFileSync(join(OUT, `${VISIT}-${label}.cpuprofile`), JSON.stringify(profile));
    const self = new Map();
    const cats = new Map();
    const dt = (profile.endTime - profile.startTime) / profile.samples.length / 1000;
    const byId = new Map(profile.nodes.map((n) => [n.id, n]));
    for (const sid of profile.samples) {
      const n = byId.get(sid);
      const f = n.callFrame;
      const k = `${f.functionName || '(anonymous)'} ${f.url.split('/').pop()}:${f.lineNumber}`;
      self.set(k, (self.get(k) ?? 0) + dt);
      const c = profileCategory(f);
      cats.set(c, (cats.get(c) ?? 0) + dt);
    }
    const total = [...self.values()].reduce((a, b) => a + b, 0);
    const pct = ([k, ms]) => ({ fn: k, ms: Math.round(ms), pct: +(100 * ms / total).toFixed(1) });
    const top = [...self.entries()].sort((a, b) => b[1] - a[1]).slice(0, 40).map(pct);
    // Self time by kind of code: the regions are thousands of small functions
    // and never show in a list of the top functions.
    const categories = [...cats.entries()].sort((a, b) => b[1] - a[1]).map(pct).map(({ fn, ...r }) => ({ category: fn, ...r }));
    const guestS = s0 && s1 ? s1.guest - s0.guest : null;
    result[`profile_${label}`] = { secs, totalMs: Math.round(total), guestS, categories, top };
    log(`Worker profile (${label}, ${secs} s, guest ${guestS?.toFixed(1)} s):\n${top.map((t) => `  ${t.pct}% ${t.fn}`).join('\n')}`);
    save();
  } finally {
    ws.close();
  }
}

/** The `n` functions with the most self time (ms) in one CPU profile. */
function profileTop(profile, n) {
  const self = new Map();
  const dt = (profile.endTime - profile.startTime) / Math.max(1, profile.samples.length) / 1000;
  const byId = new Map(profile.nodes.map((x) => [x.id, x]));
  for (const sid of profile.samples) {
    const f = byId.get(sid).callFrame;
    const k = `${f.functionName || '(anonymous)'} ${f.url.split('/').pop()}`;
    self.set(k, (self.get(k) ?? 0) + dt);
  }
  // --first-profile-top N: more of them (a digest by function).
  return [...self.entries()].sort((a, b) => b[1] - a[1]).slice(0, n).map(([fn, ms]) => ({ fn, ms: Math.round(ms) }));
}

/** Self time (ms) by profileCategory of one CPU profile. */
function profileCategories(profile) {
  const cats = {};
  const dt = (profile.endTime - profile.startTime) / Math.max(1, profile.samples.length) / 1000;
  const byId = new Map(profile.nodes.map((n) => [n.id, n]));
  for (const sid of profile.samples) {
    const c = profileCategory(byId.get(sid).callFrame);
    cats[c] = (cats[c] ?? 0) + dt;
  }
  for (const k of Object.keys(cats)) cats[k] = Math.round(cats[k]);
  return cats;
}

/**
 * --first-profile: CPU profiles of every Worker of the page (the machine's
 * Worker and, nested in it, each core's). Attaches now; `run(secs)` profiles
 * all of them at once for `secs` seconds and gives the self time by category
 * per Worker.
 */
async function workerProfiler() {
  const { readFileSync } = await import('node:fs');
  const [port, path] = readFileSync(join(PROFILE, 'DevToolsActivePort'), 'utf8').trim().split('\n');
  const ws = new WebSocket(`ws://127.0.0.1:${port}${path}`);
  await new Promise((ok, ko) => ((ws.onopen = ok), (ws.onerror = ko)));
  let id = 0;
  const pending = new Map();
  const workers = [];
  const send = (method, params = {}, sessionId) => new Promise((ok) => {
    pending.set(++id, ok);
    ws.send(JSON.stringify({ id, method, params, sessionId }));
  });
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data);
    if (m.id && pending.has(m.id)) {
      pending.get(m.id)(m);
      pending.delete(m.id);
    } else if (m.method === 'Target.attachedToTarget' && m.params.targetInfo.type === 'worker') {
      workers.push({ session: m.params.sessionId, url: m.params.targetInfo.url });
      // The core Workers are the machine Worker's own: attach to them too.
      send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true }, m.params.sessionId);
    }
  };
  const { result: { targetInfos } } = await send('Target.getTargets');
  const target = targetInfos.find((t) => t.type === 'page' && t.url.includes('/app/'));
  const { result: { sessionId } } = await send('Target.attachToTarget', { targetId: target.targetId, flatten: true });
  await send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true }, sessionId);
  // The nested Workers attach after their parent's auto-attach.
  await sleep(1500);
  const ws0 = workers.filter((w) => /worker\.mjs/.test(w.url));
  for (const w of ws0) {
    await send('Profiler.enable', {}, w.session);
    await send('Profiler.setSamplingInterval', { interval: 1000 }, w.session);
  }
  return {
    workers: ws0.length,
    async run(secs) {
      try {
        const t = Date.now();
        await Promise.all(ws0.map((w) => send('Profiler.start', {}, w.session)));
        await sleep(Math.max(0, secs * 1000 - (Date.now() - t)));
        const out = [];
        for (const w of ws0) {
          const r = await send('Profiler.stop', {}, w.session);
          if (r.result?.profile) out.push({ worker: w.url.split('/').pop(), categories: profileCategories(r.result.profile), top: profileTop(r.result.profile, Number(arg('first-profile-top', 25))) });
        }
        return { secs, workers: out };
      } finally {
        ws.close();
      }
    },
  };
}

/**
 * --guest-phases: the guest's CPU time per process (utime + stime, and what
 * its waited-for children used: dex2oat is artd's child), per thread of
 * system_server, the catalog app, SurfaceFlinger and System UI, the whole
 * guest's CPU time by kind (/proc/stat: it also counts processes that exited
 * between two reads), and the kernel's swap and reclaim counters
 * (/proc/vmstat: zram swap, compaction of cached apps), with the guest's
 * uptime, read with one shell command. The differences between two calls say
 * which guest processes an action kept busy. The read itself costs the guest
 * one process start.
 */
let appPackage = null;
const THREAD_GROUPS = () => ['system_server', 'surfaceflinger', 'com.android.systemui', ...(appPackage ? [appPackage] : [])];
async function guestCpu(label) {
  const groups = THREAD_GROUPS().filter((g) => /^[A-Za-z0-9_.]+$/.test(g));
  const out = await sh(`cat /proc/uptime /proc/stat /proc/[0-9]*/stat 2>/dev/null; for g in ${groups.join(' ')}; do for q in $(pidof $g); do echo "--- $g"; cat /proc/$q/task/*/stat 2>/dev/null; done; done; echo '--- vmstat'; grep -E '^(pswpin|pswpout|pgmajfault|pgfault|pgsteal_|pgscan_|compact_stall|compact_migrate_scanned|workingset_refault)' /proc/vmstat`, 300_000);
  const lines = out.split('\n');
  const uptime = Number(lines[0].split(' ')[0]);
  const procs = {};
  const threads = {};
  const vmstat = {};
  let cpu = null;
  let group = null;
  for (const l of lines.slice(1)) {
    const t = l.trim();
    if (t.startsWith('--- ')) {
      group = t.slice(4);
      if (group !== 'vmstat') threads[group] ??= {};
      continue;
    }
    if (group === 'vmstat') {
      const [k, v] = t.split(' ');
      if (k) vmstat[k] = Number(v);
      continue;
    }
    // /proc/stat: user nice system idle iowait irq softirq steal (USER_HZ).
    if (/^cpu /.test(t)) {
      const [user, nice, system, idle, iowait, irq, softirq] = t.split(/\s+/).slice(1).map(Number);
      cpu = { user, nice, system, idle, iowait, irq, softirq };
      continue;
    }
    const m = /^(\d+) \((.*)\) \S+ (.*)$/.exec(t);
    if (!m) continue;
    const f = m[3].split(' ').map(Number);
    // Fields after the state: ppid(0) … utime(10) stime(11) cutime(12) cstime(13).
    const own = f[10] + f[11];
    const kids = f[12] + f[13];
    const k = `${m[2]}[${m[1]}]`;
    if (group) threads[group][k] = own;
    else procs[k] = { own, kids };
  }
  (result.guestCpu ??= []).push({ label, uptime, cpu, procs, threads, vmstat });
  save();
}

/**
 * --guest-phases: the guest's own log of the install and the opening (the
 * package manager, ART's dexopt, the activity manager's process starts and
 * launch times), with monotonic timestamps comparable to guestCpu's uptime.
 *
 * The guest only dumps its log to a file and sends it; the lines are picked
 * here. The same pick done in the guest (`logcat -d ... | grep -E PAT`, the
 * pattern below) kept the guest's CPU busy for 125-140 s at ~400 MIPS on
 * one core and more than 180 s on two (CI run 50342176885, all four
 * `&cpus=2` jobs; ADR 0094): the shell answered, late, and the eval's limit
 * ended the run. Each step's time and guest cost is kept (guestLogCost).
 */
/** --cpu-bench N: one and two guest threads of pure CPU work (see the top). */
async function cpuBench() {
  const loop = `i=0; while [ $i -lt ${CPU_BENCH} ]; do i=$((i+1)); done`;
  for (const [what, cmd] of [['one thread', loop], ['two threads', `(${loop}) & (${loop}) & wait`]]) {
    for (let k = 0; k < 2; k++) {
      const { cost } = await guestStep(`cpu bench, ${what}`, cmd, 900_000);
      (result.cpuBench ??= []).push(cost);
      log(`cpu bench, ${what}: ${cost.ms} ms, guest ${cost.guestS?.toFixed(1)} s, ${cost.mips?.toFixed(0)} MIPS (clock steps ${cost.steps}), speed ${cost.speed}`);
      save();
    }
  }
  // The automatic speed's changes over the whole run (ADR 0103).
  result.speedChanges = (await stats().catch(() => null))?.speedChanges ?? null;
  log(`speed changes: ${JSON.stringify(result.speedChanges)}`);
  save();
}

const GUEST_LOG_PAT = /dex2oat|artd|ArtService|Dexopt|dexopt|PackageManager|PackageInstaller|installd|am_proc_start|am_proc_bound|launch_time|Displayed|Start proc|ActivityTaskManager: START|am_kill|lowmemorykiller|lmkd|Skipped .* frames|Zygote|apk_verity|ApkSignature|ApkChecksums|BackupManager|PackageWatchdog|am_create_activity|am_restart_activity|wm_on_resume|am_on_resume|ShortcutService|LauncherApps|PACKAGE_ADDED|installing|verif|Compact|compact|reez|ProfileSaver|BackgroundDexOpt|bg-dexopt|Jit|jit|GC freed|Background concurrent|am_freeze|am_unfreeze|am_compact|lowmem|kswapd|Slow operation|Davey/;
const GUEST_LOG_FILE = '/data/local/tmp/vetro-live-guestlog.txt';
async function guestStep(what, cmd, ms) {
  waitingFor(`adb shell: ${what}`);
  const s0 = await stats();
  const t = Date.now();
  const out = await dog.limit(page.eval(`window.vetroAndroid.shell(${JSON.stringify(cmd)})`), ms, `adb shell: ${what}`)
    .catch(async (e) => {
      await adbDiag(`${e.message}`.slice(0, 120));
      const c = costs(s0, await stats().catch(() => null));
      throw new Error(`${e.message} (meanwhile the guest ran ${c.guestS?.toFixed(1)} s at ${c.mips?.toFixed(0)} MIPS)`);
    });
  const c = costs(s0, await stats());
  return { out: out.stdout ?? '', cost: { what, ms: Date.now() - t, guestS: c.guestS, mips: c.mips, steps: c.steps, speed: c.speed ?? null } };
}
async function guestLog() {
  const dump = await guestStep('logcat -d to a file',
    `logcat -d -v monotonic -b main,system,events,crash > ${GUEST_LOG_FILE}; wc -l -c < ${GUEST_LOG_FILE}`, 300_000);
  const read = await guestStep('the log file read', `cat ${GUEST_LOG_FILE}; rm -f ${GUEST_LOG_FILE}`, 300_000);
  const all = read.out.split('\n');
  const out = all.filter((l) => GUEST_LOG_PAT.test(l)).slice(-600);
  const [lines, bytes] = dump.out.trim().split(/\s+/).map(Number);
  (result.guestLogCost ??= []).push({ lines, bytes, read: read.out.length, steps: [dump.cost, read.cost] });
  log(`guest log: ${lines} lines, ${(bytes / 2 ** 20).toFixed(1)} MiB; dump ${dump.cost.ms} ms (guest ${dump.cost.guestS?.toFixed(1)} s, ${dump.cost.mips?.toFixed(0)} MIPS), `
    + `read ${read.cost.ms} ms (guest ${read.cost.guestS?.toFixed(1)} s, ${read.cost.mips?.toFixed(0)} MIPS); ${out.length} lines kept`);
  // Called after the first opening and at the end: the lines of both, once.
  const seen = new Set(result.guestLog ?? []);
  result.guestLog = [...(result.guestLog ?? []), ...out.filter((l) => l && !seen.has(l))];
  save();
}

/** adb shell commands from FILE (one per line), outputs in <out>/<visit>-<label>.txt. */
async function probe(file, label) {
  const { readFileSync } = await import('node:fs');
  let text = '';
  for (const cmd of readFileSync(file, 'utf8').split('\n').filter((l) => l.trim() && !l.startsWith('#'))) {
    const tc = Date.now();
    text += `### ${cmd}\n${await sh(cmd, 300_000)}\n### (${Date.now() - tc} ms)\n`;
  }
  writeFileSync(join(OUT, `${VISIT}-${label}.txt`), text);
  log(`${label}: ${join(OUT, `${VISIT}-${label}.txt`)}`);
}

async function guestLoad(label) {
  const ts = Date.now();
  const load = (await sh('cat /proc/loadavg; top -b -d 10 -n 2 -m 12 -s 9 | tail -n 18')).trim();
  result.guest.push({ label, wall: (Date.now() - t0) / 1000, adbMs: Date.now() - ts, out: load });
  log(`guest load (${label}, adb ${Date.now() - ts} ms):\n${load}`);
  save();
}

// The app drawer's light background or the home screen's dark teal wallpaper
// below the middle (Launcher3, the image's wallpaper), Settings covering most
// of the drawer.
const LIGHT = `(() => { const c = document.getElementById('screen'); const d = c.getContext('2d').getImageData(c.width >> 1, (c.height * 3) >> 2, 1, 1).data; return (d[0] + d[1] + d[2]) / 3 > 180; })()`;
const DARK = `(() => { const c = document.getElementById('screen'); const d = c.getContext('2d').getImageData(c.width >> 1, (c.height * 3) >> 2, 1, 1).data; return (d[0] + d[1] + d[2]) / 3 < 130 && d[2] > d[0] + 20 && (d[1] > d[0] + 20 || d[2] > d[1] + 40); })()`;
const LONG = 240_000;
/** The darkest pixel (mean of RGB) in a 9x9 box around (fx, fy), fractions of the screen. */
const darkest = (fx, fy) => `(() => { const c = document.getElementById('screen'); const x = Math.round(c.width * ${fx}) - 4, y = Math.round(c.height * ${fy}) - 4;
  const d = c.getContext('2d').getImageData(x, y, 9, 9).data; let m = 255; for (let i = 0; i < d.length; i += 4) m = Math.min(m, (d[i] + d[i + 1] + d[i + 2]) / 3); return m; })()`;
// The app drawer fully drawn: its light background and Settings' icon opaque
// at its place in the grid (while the drawer still fades in, the icons are pale).
const DRAWER_READY = `(${LIGHT} && ${darkest(0.1, 0.473)} < 130)`;
// Settings' window (not its splash screen): the splash is the teal icon in the
// middle of a light screen; done once it was seen and is gone.
const SPLASH = `(() => { const c = document.getElementById('screen'); const d = c.getContext('2d').getImageData(Math.round(c.width * 0.42), Math.round(c.height * 0.37), 1, 1).data;
  return d[1] > d[0] + 30 && d[2] > d[0] + 40 && (d[0] + d[1] + d[2]) / 3 < 140; })()`;
const SETTINGS_SHOWN = `(() => { const s = ${SPLASH}; if (s) window.__vetroSplash = true; return !!window.__vetroSplash && !s; })()`;

// ---- --loop and --gc-at-end (ADR 0104) ----------------------------------------

/** The renderer's VmData and mappings by kind now (Linux; null elsewhere). */
function rendererNow() {
  const last = host?.samples.at(-1);
  if (!last) return null;
  // The page's renderer: the largest (Chrome keeps spare renderers of ~0.8 GiB).
  const k = Object.keys(last.vm).filter((x) => x.startsWith('renderer/')).sort((a, b) => last.vm[b].data - last.vm[a].data)[0];
  return k ? { wall: last.wall, dataMiB: last.vm[k].data, kinds: last.kinds?.[k] ?? null } : null;
}

/** The JIT engines' counters now, summed over the engines (and per engine). */
async function jitNow() {
  const m = await ev('window.vetroState?.stats?.jitMemory ?? null').catch(() => null);
  if (!m) return null;
  const sum = {};
  for (const e of m) for (const [key, v] of Object.entries(e ?? {})) if (typeof v === 'number') sum[key] = (sum[key] ?? 0) + v;
  return { sum, engines: m };
}

async function loop(W, H, goHome, HOME, openApp) {
  result.cycles = [];
  const brief = (a) => ({ name: a.name, ms: a.doneMs ?? a.settledMs ?? a.changedMs ?? null, mips: a.mips == null ? null : +a.mips.toFixed(1), jitCompileS: a.jitCompileS == null ? null : +a.jitCompileS.toFixed(2), check: a.check ?? null });
  const pkg2 = await ev(`window.vetroCatalog?.state().apps.find((a) => a.id === ${JSON.stringify(APP2)})?.package ?? null`).catch(() => null);
  for (let n = 1; Date.now() - t0 < MINUTES * 60_000; n++) {
    const c = { n, startS: (Date.now() - t0) / 1000, actions: [] };
    const q = { quiet: true };
    try {
      c.actions.push(brief(await timed(`loop ${n} drawer`, () => swipe(W * 0.5, H * 0.85, W * 0.5, H * 0.25), { ...q, until: LIGHT, limitMs: LONG })));
      c.actions.push(brief(await timed(`loop ${n} ${HOME} a`, goHome, { ...q, until: DARK, limitMs: LONG })));
      c.actions.push(brief(await timed(`loop ${n} Settings`, () => sh('am start -a android.settings.SETTINGS >/dev/null 2>&1 &'), { ...q, minChange: 0.3, limitMs: LONG, check: front })));
      c.actions.push(brief(await timed(`loop ${n} ${HOME} b`, goHome, { ...q, until: DARK, limitMs: LONG })));
      if (n % 3 === 0 && appPackage) {
        await sh(`am force-stop ${appPackage}`);
        await sleep(2000);
      }
      c.actions.push(brief(await timed(`loop ${n} ${n % 3 === 0 ? 'cold' : 'warm'} ${CATALOG_APP}`, openApp, { ...q, minChange: 0.3, check: focus, limitMs: LONG })));
      c.actions.push(brief(await timed(`loop ${n} ${HOME} c`, goHome, { ...q, until: DARK, limitMs: LONG })));
      if (pkg2 && LOOP_INSTALL > 0 && n % LOOP_INSTALL === 0) {
        if ((await sh(`pm path ${pkg2}`)).includes('package:')) {
          await sh(`pm uninstall ${pkg2}`);
          await ev('window.vetroCatalog.refresh()');
          await sleep(1000);
        }
        const ti = Date.now();
        waitingFor(`loop ${n}: install ${APP2}`);
        const r = await dog.limit(page.eval(`window.vetroCatalog.install(${JSON.stringify(APP2)})`), 15 * 60_000, `install ${APP2}`);
        c.install = { app: APP2, ms: Date.now() - ti, phase: r?.phase ?? null };
        await dog.limit(page.eval(`window.vetroCatalog.open(${JSON.stringify(APP2)})`), 3 * 60_000, `open ${APP2}`);
        await sleep(8000);
        c.install.focus = await focus();
        c.actions.push(brief(await timed(`loop ${n} ${HOME} d`, goHome, { ...q, until: DARK, limitMs: LONG })));
      }
      // A minute idle: two taps on the home screen.
      for (let i = 0; i < 2; i++) {
        await sleep(25_000);
        await timed(`loop ${n} idle tap`, () => tap(W * 0.5, H * 0.45), { ...q, minChange: 0, stillMs: 1000, limitMs: 15_000 });
      }
    } catch (e) {
      c.error = String(e.message ?? e);
    }
    c.endS = (Date.now() - t0) / 1000;
    c.renderer = rendererNow();
    c.jit = (await jitNow())?.sum ?? null;
    result.cycles.push(c);
    log(`loop ${n}: ${c.actions.map((a) => `${a.name.replace(/^loop \d+ /, '')} ${a.ms ?? '-'} ms`).join(', ')}${c.install ? `, install ${APP2} ${(c.install.ms / 1000).toFixed(1)} s` : ''}; VmData ${c.renderer?.dataMiB ?? '?'} MiB, JIT live ${c.jit?.live ?? '?'} pending ${c.jit?.pending ?? '?'}${c.error ? `; error: ${c.error}` : ''}`);
    save();
    if (c.error) break;
  }
}

async function gcAtEnd() {
  const g = { before: rendererNow(), jitBefore: await jitNow() };
  const sessions = [page.s, ...workers.map((w) => w.s)];
  g.asked = 0;
  for (const s of sessions) {
    const r = await Promise.race([cdp.send('HeapProfiler.collectGarbage', {}, s).then(() => 1, () => 0), sleep(10_000).then(() => 0)]);
    g.asked += r;
  }
  await sleep(20_000);
  g.after = rendererNow();
  g.jitAfter = await jitNow();
  result.gcAtEnd = g;
  log(`gc at end: VmData ${g.before?.dataMiB} -> ${g.after?.dataMiB} MiB, code ${g.before?.kinds?.code?.mib} -> ${g.after?.kinds?.code?.mib} MiB (${g.asked} heaps asked)`);
  save();
}

// ---- --first-action -----------------------------------------------------------

/** Host CPU times summed over its threads (ms): busy and total. */
const hostTimes = () => cpus().reduce((a, c) => {
  const t = c.times;
  const all = t.user + t.nice + t.sys + t.idle + t.irq;
  return { busy: a.busy + all - t.idle, total: a.total + all };
}, { busy: 0, total: 0 });
/** The host's busy share (0..1, all threads) between two hostTimes(). */
const hostBusy = (a, b) => (b.total > a.total ? +((b.busy - a.busy) / (b.total - a.total)).toFixed(3) : null);

/** When the phone first showed (Date.now()), and the tap. */
let shownAt = null;
let tapAt = null;
const first = { action: FIRST, at: FIRST_AT, events: [], timeline: [] };
let firstProfiler = null;

/**
 * --first-action: from Start to the end, every 250 ms: the page's status
 * line, adb's state and the cores brought online (each change as an event),
 * and a timeline of the Worker's stats each time they change (about every
 * 500 ms): guest seconds, guest time ahead of the real clock, MIPS, the
 * disk wait, HTTP bytes and the JIT's compile time and modules (core 0's).
 */
async function firstWatch(tStart) {
  result.first = first;
  first.startedAt = tStart;
  const Q = `(() => { const s = window.vetroState?.stats; const a = window.vetroAndroid?.state?.();
    const http = s ? s.disks.reduce((n, d) => n + d.http.bytes, 0) : 0;
    return { status: document.getElementById('status')?.textContent ?? null, adb: a?.adb?.state ?? null, cores: s?.coresOnline?.online ?? null,
      clock: s?.restoreShell ? (s.restoreShell.ms === null ? 'sent' : 'done') : null,
      rotate: s?.rotationStarted ? (s.rotationStarted.firstLineMs === null ? 'started' : 'running') + ' ' + s.rotationStarted.why : null,
      boot: !!window.vetroState?.boot,
      s: s ? { guest: s.guestSecs, ahead: Math.round(s.aheadMs), mips: Math.round(s.mips), speed: s.speed, waitMs: Math.round(s.feeder.waitMs), httpMiB: +(http / 2 ** 20).toFixed(1),
        prefetched: s.feeder.prefetched ?? null, prefetchWaitMs: Math.round(s.feeder.prefetchWaitMs ?? 0), compileMs: s.jitHost ? Math.round(s.jitHost.compileMs) : null, modules: s.jitHost?.modules ?? null } : null }; })()`;
  const last = {};
  let lastGuest = null;
  while (sampling) {
    const q = await ev(Q).catch(() => null);
    const t = Date.now();
    if (q) {
      for (const k of ['status', 'adb', 'cores', 'boot', 'clock', 'rotate']) {
        if (q[k] !== last[k]) {
          first.events.push({ t, kind: k, value: q[k] });
          last[k] = q[k];
        }
      }
      if (q.boot && !firstProfiler && FIRST_PROFILE) firstProfiler = workerProfiler().catch((e) => log(`no Worker profiler: ${e.message}`));
      if (q.s && q.s.guest !== lastGuest) {
        first.timeline.push({ t, ...q.s });
        lastGuest = q.s.guest;
      }
    }
    await sleep(250);
  }
}

/** The events and timeline with times in seconds from the phone showing and from the tap. */
function firstTimes() {
  const rel = (t) => ({ fromShownS: shownAt ? +((t - shownAt) / 1000).toFixed(2) : null, fromTapS: tapAt ? +((t - tapAt) / 1000).toFixed(2) : null });
  for (const e of [...first.events, ...first.timeline]) Object.assign(e, rel(e.t));
  const at = (kind, pred) => first.events.find((e) => e.kind === kind && pred(e.value)) ?? null;
  const adb = at('adb', (v) => v === 'ready');
  const cores = at('cores', (v) => v !== null);
  first.adbReady = adb ? rel(adb.t) : null;
  first.coresOnline = cores ? { online: cores.value, ...rel(cores.t) } : null;
  // ADR 0084: the guest clock (and the status bar's time) set: its shell sent and done.
  const clockSent = at('clock', (v) => v === 'sent');
  const clockDone = at('clock', (v) => v === 'done');
  first.clockSent = clockSent ? rel(clockSent.t) : null;
  first.clockDone = clockDone ? rel(clockDone.t) : null;
  // ADR 0081: the rotation source started (and why: idle, cap, app), and its first line.
  const rotStart = at('rotate', (v) => v !== null);
  const rotRun = at('rotate', (v) => v?.startsWith('running'));
  first.rotateStarted = rotStart ? { why: rotStart.value.split(' ')[1], ...rel(rotStart.t) } : null;
  first.rotateRunning = rotRun ? rel(rotRun.t) : null;
  // The kernel's lines in wall time: guest seconds placed on the timeline.
  const tl = first.timeline;
  const wallOf = (g) => {
    for (let i = 1; i < tl.length; i++) {
      const a = tl[i - 1];
      const b = tl[i];
      if (g >= a.guest && g <= b.guest) return a.t + (b.guest > a.guest ? ((g - a.guest) / (b.guest - a.guest)) * (b.t - a.t) : 0);
    }
    return null;
  };
  first.kernelCoreTimes = (first.kernelCores ?? []).map((line) => {
    const g = Number(/^\[\s*([\d.]+)\]/.exec(line)?.[1]);
    const t = Number.isFinite(g) ? wallOf(g) : null;
    return { line, guest: Number.isFinite(g) ? g : null, ...(t === null ? { fromShownS: null, fromTapS: null } : rel(t)) };
  });
}

/** --first-action: the one action, FIRST_AT s after the phone showed. */
async function firstAction() {
  shownAt = Date.now();
  first.shownAfterStartS = (shownAt - first.startedAt) / 1000;
  const W = Number(await ev("document.getElementById('screen').width"));
  const H = Number(await ev("document.getElementById('screen').height"));
  result.screen = { W, H };
  // The profiler attaches when the machine is restored, in parallel with the first frame.
  if (FIRST_PROFILE) await waitFor('Worker profiler', () => firstProfiler, 30_000);
  const profiler = firstProfiler ? await firstProfiler : null;
  if (FIRST_AT === 'cores') {
    await waitFor('cores online', () => ev('window.vetroState.stats?.coresOnline ?? null'), 10 * 60_000);
    await sleep(1000);
  } else {
    const wait = shownAt + FIRST_AT * 1000 - Date.now();
    if (wait > 0) await sleep(wait);
  }
  const st = await ev('window.vetroState.stats ?? null');
  const adb = await ev('window.vetroAndroid.state().adb.state');
  const h0 = hostTimes();
  tapAt = Date.now();
  first.tap = {
    afterShownS: (tapAt - shownAt) / 1000, adb, coresOnline: st?.coresOnline?.online ?? null, aheadMs: st ? Math.round(st.aheadMs) : null, guestS: st?.guestSecs ?? null,
    speed: st?.speed ?? null, hostLoad: loadavg().map((x) => +x.toFixed(2)), jitHint: st?.jitHint ?? null, prefetched: st?.feeder?.prefetched ?? null,
  };
  log(`first action ${FIRST} (at ${FIRST_AT}) ${first.tap.afterShownS.toFixed(1)} s after the phone showed: adb ${adb}, cores online ${first.tap.coresOnline ?? '0 (not yet)'}, guest ahead ${first.tap.aheadMs} ms, host load ${first.tap.hostLoad[0]}`);
  const prof = profiler ? profiler.run(FIRST_PROFILE) : null;
  const done = [];
  if (FIRST === 'none') {
    // No action: the restored phone left alone (what the guest does by
    // itself after a restore). The guest's CPU per process once adb is
    // ready and again at --first-none S seconds after the phone showed.
    // --first-quiet: no guest reads until the end (a profile of the untouched window).
    const quiet = process.argv.includes('--first-quiet');
    if (!quiet) await waitFor('adb', async () => (await ev('window.vetroAndroid.state().adb.state')) === 'ready', 5 * 60_000);
    first.adbReadAtS = (Date.now() - shownAt) / 1000;
    if (!quiet) await guestCpu('adb ready');
    await sleep(Math.max(0, shownAt + Number(arg('first-none', 70)) * 1000 - Date.now()));
    first.endReadAtS = (Date.now() - shownAt) / 1000;
    await guestCpu('end');
    first.logcat = (await sh('logcat -d -v uptime -b main,system,events | tail -n 4000', 300_000)).split('\n');
    first.dmesg = (await sh('su 0 dmesg | tail -n 300')).split('\n');
  }
  if (FIRST === 'drawer' || FIRST === 'settings') {
    // --first-limit S: how long the first action may take (default 60 s).
    done.push(await timed('open app drawer', () => swipe(W * 0.5, H * 0.85, W * 0.5, H * 0.25), { until: DRAWER_READY, limitMs: Number(arg('first-limit', 60)) * 1000 }));
  }
  if (FIRST === 'settings' && done[0].doneMs !== null) {
    const icon = await settingsAt(W, H);
    result.settingsIcon = icon;
    log(`Settings' icon at ${icon.at} (${icon.from})`);
    const [sx, sy] = icon.at;
    await ev('window.__vetroSplash = false');
    // Settled = its window shown after the splash screen (`doneMs`), not the splash.
    done.push(await timed('open Settings', () => tap(sx, sy), { minChange: 0.3, limitMs: 90_000, until: SETTINGS_SHOWN }));
  }
  if (FIRST === 'app') {
    const sel = `li.app-card[data-app=${CATALOG_APP}] button`;
    await waitFor('catalog card', () => ev(`!!document.querySelector(${JSON.stringify(sel)})`), 120_000);
    const si0 = await stats();
    const ti = Date.now();
    await ev(`document.querySelector(${JSON.stringify(sel)}).click()`);
    await waitFor('catalog app installed', async () => (await ev(`document.querySelector(${JSON.stringify(sel)}).textContent`)) === 'Open', 15 * 60_000);
    result.install = { app: CATALOG_APP, ms: Date.now() - ti, ...costs(si0, await stats()) };
    log(`${CATALOG_APP} installed in ${(result.install.ms / 1000).toFixed(1)} s`);
    done.push(await timed(`open ${CATALOG_APP}`, () => ev(`document.querySelector(${JSON.stringify(sel)}).click()`), { minChange: 0.3, limitMs: LONG }));
  }
  // An action whose outcome never came within its limit: LOST (the gesture
  // did not reach the guest, or did nothing), not slow. The visit exits 2.
  first.lost = done.filter((a) => a.doneMs === null && a.name !== undefined && /drawer|Settings/.test(a.name)).map((a) => a.name);
  if (first.lost.length) log(`LOST: ${first.lost.join(', ')} (its outcome never came on the screen)`);
  first.hostBusy = hostBusy(h0, hostTimes());
  // From the tap to the last step settled (the drawer and Settings, or the install and the opening).
  const end = done.at(-1);
  first.totalS = !end || end.settledMs === null || first.lost.length ? null : (end.startedAt + end.settledMs - tapAt) / 1000;
  // --trace: also the blocks fetched until the action's end (before any adb
  // read of the tools), <trace>-action.json: the input of a small prefetch
  // list (ADR 0084).
  if (TRACE) {
    const trace = await ev('window.vetroState.stats?.diskTrace ?? null');
    if (trace) writeFileSync(TRACE.replace(/(\.json)?$/, '-action.json'), JSON.stringify(trace));
  }
  if (prof) first.profile = await prof;
  // After the window: what the guest did in it (adb costs guest work).
  await waitFor('adb', async () => (await ev('window.vetroAndroid.state().adb.state')) === 'ready', 5 * 60_000);
  first.focus = await focus();
  // Where adb's connection time went (the Worker's adbTimes: first try, attempts, connect, setup check).
  first.adbTimes = await ev('window.vetroAndroid.state().adb.times ?? null');
  // ADR 0084: the clock, zone and tuning shell (guest seconds per command) and a held first input.
  first.restoreShell = await ev('window.vetroState.stats?.restoreShell ?? null');
  // ADR 0084: how the cores came up ('files': vetro-files right after the restore, 'adb').
  first.coresVia = await ev('window.vetroState.stats?.coresOnline?.via ?? null');
  first.inputHold = await ev('window.vetroState.stats?.inputHold ?? null');
  first.guestUptimeS = Number((await sh('cat /proc/uptime')).split(' ')[0]);
  first.guestNowS = (await stats())?.guest ?? null;
  first.procStarts = (await sh("logcat -d -v monotonic -b events | grep -E 'am_proc_start|am_kill|am_proc_died' | tail -n 200")).split('\n').filter(Boolean);
  await guestLoad('after the action');
  // --trace: the disk blocks this visit fetched, in order (a prefetch list's input).
  if (TRACE) {
    const trace = await ev('window.vetroState.stats?.diskTrace ?? null');
    if (trace) writeFileSync(TRACE, JSON.stringify(trace));
  }
  // The kernel's own lines about the cores (guest seconds): when each came
  // up, which the page only learns once its whole adb command ends.
  const consoleText = await ev("document.getElementById('console')?.textContent ?? ''");
  first.kernelCores = consoleText.split('\n').filter((l) => /secondary processor|CPU\d+: shutdown|CPU\d+ killed|psci: CPU\d+/.test(l)).slice(-24);
  firstTimes();
  // ADR 0078: the lazy restore's counters (with ?lazybg=0, the trace of first use).
  result.lazy = await ev('window.vetroState.stats?.lazy ?? null');
  log(`adb ready ${first.adbReady?.fromShownS} s after the phone showed; cores ${first.coresOnline?.online ?? '(none)'} online ${first.coresOnline?.fromShownS ?? '-'} s after it (${first.coresOnline?.fromTapS ?? '-'} s from the tap)`);
  save();
}

/** --fill (ADR 0107): the plan's steps, expanded. */
function fillPlan(plan) {
  return plan.split(',').map((x) => x.trim()).filter(Boolean).flatMap((x) => {
    const [step, n] = x.split('*');
    return Array(Number(n ?? 1)).fill(step);
  });
}

/**
 * --fill PLAN (ADR 0107): writes into the phone step by step and records,
 * after each, what the module's memory holds and what the page says.
 */
async function fill(plan, tStart) {
  const f = (result.fill = { plan, steps: [], consoleErrors: [] });
  cdp.events.add((method, params, sid) => {
    if (sid === page.s && method === 'Runtime.consoleAPICalled' && params.type === 'error' && f.consoleErrors.length < 20) {
      f.consoleErrors.push(params.args.map((a) => a.value ?? a.description ?? '').join(' ').slice(0, 4000));
    }
  });
  await cdp.send('Runtime.enable', {}, page.s).catch(() => {});
  const lim = (p, ms) => Promise.race([p, sleep(ms).then(() => ({ noAnswer: ms }))]);
  const pageState = () => lim(ev(`({ stopped: window.vetroState.stopped ?? null, progress: window.vetroState.progress ?? null,
    note: window.vetroState.progressNote ?? null, kind: document.getElementById('progress-line')?.dataset.kind ?? null,
    filesWaitedMs: window.vetroState.filesWaitedMs ?? null, saveRefused: window.vetroState.saveRefused ?? null, snapshots: window.vetroState.snapshots.length,
    lastSnapshot: window.vetroState.snapshots.at(-1) ?? null })`, 20_000).catch((e) => ({ error: String(e.message ?? e) })), 25_000);
  const crashed = () => (result.crashes ?? []).length > 0;
  const df = async () => (await lim(sh('df -k /data | tail -n 1', 60_000), 65_000))?.trim?.() ?? null;
  let n = 0;
  let ended = null;
  /** Waits for `p` (a step's own promise), the machine to stop, or the page to die. */
  const untilDone = async (p, ms) => {
    const t = Date.now();
    let out;
    p.then((v) => (out = { v }), (e) => (out = { e: String(e.message ?? e) }));
    while (!out && Date.now() - t < ms) {
      await sleep(5000);
      if (crashed()) return { crashed: true };
      const st = await pageState();
      if (st?.stopped || st?.noAnswer || st?.error || st?.kind === 'error') return { page: st };
    }
    return out ?? { timeout: ms };
  };
  const record = async (step, t, outcome) => {
    const st = await pageState();
    const s = st?.noAnswer || st?.error ? null : await stats(20_000).catch(() => null);
    const free = s && !st.stopped ? await df() : null;
    // After a reload or an error: the page's status lines and its console's errors (the Worker's stack).
    const why = step === 'reload' || st?.kind === 'error' ? await lim(ev('(window.vetroState.statusLog ?? []).slice(-40)', 20_000).catch(() => null), 25_000) : undefined;
    const e = { step, n: n++, ms: Date.now() - t, atS: (Date.now() - t0) / 1000, outcome, page: st, df: free, statusLog: why, consoleErrors: f.consoleErrors.splice(0),
      memory: s?.memory ?? null, heapUsed: s?.heapUsed ?? null, saveNeed: s?.saveNeed ?? null, cow: s?.cow ?? null, cacheMiB: s?.cacheMiB ?? null,
      vmData: Math.max(0, ...Object.values(result.hostThreads?.at(-1)?.vm ?? {}).map((v) => v.data)) || null };
    f.steps.push(e);
    log(`fill ${e.n} ${step} (${(e.ms / 1000).toFixed(1)} s): memory ${e.memory?.toFixed(0)} MiB, heap ${e.heapUsed?.toFixed(0)} MiB, cow ${e.cow} clusters (${((e.cow ?? 0) / 256).toFixed(0)} MiB), save need ${e.saveNeed?.toFixed(0)} MiB, df ${free}; page ${JSON.stringify(st)}; ${JSON.stringify(outcome)?.slice(0, 300)}`);
    save();
    return e;
  };
  await record('start', Date.now(), null);
  let files = 0;
  for (const step of fillPlan(plan)) {
    const [what, a] = step.split(':');
    if (ended && what !== 'reload') continue;
    const t = Date.now();
    let outcome;
    if (what === 'install') {
      const sel = `li.app-card[data-app=${a}] button`;
      await waitFor('catalog card', () => ev(`!!document.querySelector(${JSON.stringify(sel)})`), 120_000);
      await ev(`document.querySelector(${JSON.stringify(sel)}).click()`);
      outcome = await untilDone((async () => {
        while ((await ev(`document.querySelector(${JSON.stringify(sel)}).textContent`)) !== 'Open') await sleep(3000);
        return 'installed';
      })(), 30 * 60_000);
    } else if (what === 'uninstall') {
      const pkg = await ev(`window.vetroCatalog?.state().apps.find((x) => x.id === ${JSON.stringify(a)})?.package ?? null`);
      outcome = await untilDone(sh(`pm uninstall ${pkg} 2>&1; sync`, 10 * 60_000), 10 * 60_000);
    } else if (what === 'dd') {
      const name = `/sdcard/Download/vetro-fill-${files++}`;
      outcome = await untilDone(sh(`dd if=/dev/urandom of=${name} bs=1048576 count=${Number(a)} 2>&1 | tail -n 1; sync; ls -l ${name}`, 30 * 60_000), 30 * 60_000);
    } else if (what === 'drop') {
      const name = `vetro-fill-${files++}.bin`;
      const d0 = await ev('window.vetroAndroid.state().drops.length');
      await ev(`(() => {
        const parts = [];
        for (let i = 0; i < ${Number(a)} * 16; i++) parts.push(crypto.getRandomValues(new Uint8Array(65536)));
        const dt = new DataTransfer();
        dt.items.add(new File(parts, ${JSON.stringify(name)}));
        const t = document.getElementById('screen-wrap');
        t.dispatchEvent(new DragEvent('dragover', { dataTransfer: dt, bubbles: true, cancelable: true }));
        t.dispatchEvent(new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true }));
        return true;
      })()`);
      outcome = await untilDone((async () => {
        for (;;) {
          const d = await ev('window.vetroAndroid.state().drops');
          if (d.length > d0 && 'ok' in d[d0]) return d[d0];
          await sleep(3000);
        }
      })(), 30 * 60_000);
    } else if (what === 'free') {
      outcome = await untilDone(sh('rm -f /sdcard/Download/vetro-fill-*; sync; (fstrim -v /data || su 0 fstrim -v /data) 2>&1 | tail -n 2', 10 * 60_000), 10 * 60_000);
    } else if (what === 'save') {
      const k = (await ev('window.vetroState.snapshots.length')) | 0;
      const r0 = await ev('window.vetroState.saveRefused?.since ?? null');
      await ev("document.getElementById('save').click()");
      outcome = await untilDone((async () => {
        for (;;) {
          if ((await ev('window.vetroState.snapshots.length')) > k) return await ev('window.vetroState.snapshots.at(-1)');
          const r = await ev('window.vetroState.saveRefused ?? null');
          if (r && r.since !== r0) return { refused: r };
          await sleep(3000);
        }
      })(), 20 * 60_000);
    } else if (what === 'reload') {
      // What the visitor gets when they reload: the saved phone, its memory.
      await lim(cdp.send('Page.reload', { ignoreCache: false }, page.s).catch((e) => ({ error: String(e) })), 30_000);
      await sleep(5000);
      outcome = await untilDone((async () => {
        await waitFor('page loaded again', () => ev("document.readyState === 'complete'"), 120_000);
        for (;;) {
          const b = await ev('window.vetroState?.boot ?? null');
          if (b) return b;
          await sleep(3000);
        }
      })(), 30 * 60_000);
      if (outcome?.v) {
        await waitFor('adb again', async () => (await ev('window.vetroAndroid.state().adb.state')) === 'ready', 15 * 60_000).catch(() => {});
        outcome.files = await lim(sh('ls -l /sdcard/Download/ | grep vetro-fill; pm list packages | grep -c .', 60_000), 65_000);
        ended = null;
      }
    } else {
      throw new Error(`--fill: unknown step ${step}`);
    }
    const e = await record(step, t, outcome);
    if (!ended && (outcome?.crashed || outcome?.page || outcome?.timeout || e.page?.stopped || e.page?.noAnswer)) {
      ended = step;
      f.ended = { step, n: e.n, outcome, page: e.page };
      log(`fill: the plan ends at step ${e.n} (${step})`);
    }
  }
  f.totalMs = Date.now() - tStart;
}

try {
  // The page as the user sees it: the zero-choice app starts by itself; the
  // older page (and ?advanced=1) has a setup form with a Start button.
  const tStart = Date.now();
  await waitFor('page loaded', () => ev("document.readyState === 'complete' && document.querySelector('select[name=profile]')?.options.length > 0"), 60_000);
  await sleep(1000);
  result.form = await ev(`(() => { const f = document.getElementById('setup'); const e = f.elements;
    return { hidden: f.hidden, os: e.os?.value, profile: e.profile?.value, version: e.androidVersion?.value, width: e.width?.value, height: e.height?.value, ram: e.ramMiB?.value }; })()`);
  log(`form: ${JSON.stringify(result.form)}`);
  if (!result.form.hidden && (await ev("document.getElementById('machine').hidden"))) await ev("document.querySelector('#setup button[type=submit]').click()");
  if (FIRST) firstWatch(tStart);
  const boot = await waitFor('ready', async () => {
    const st = await ev('window.vetroState');
    if (st?.stopped) throw new Error(`machine stopped: ${JSON.stringify(st.stopped)}`);
    return st?.boot;
  }, 60 * 60_000);
  const pb = await ev('window.vetroAndroid.state().prebuilt ?? null');
  result.ready = { ms: Date.now() - tStart, atS: (Date.now() - t0) / 1000, boot, prebuilt: pb, gpu: await ev('window.vetroState.gpu?.mode ?? "swiftshader"'),
    isolated: await ev('crossOriginIsolated'), cpus: Number(await ev("document.getElementById('setup').elements.cpus.value")) || null };
  log(`ready after ${((Date.now() - tStart) / 1000).toFixed(1)} s (${boot.mode}, prebuilt ${boot.prebuilt}${pb?.ms ? `, download ${(pb.ms / 1000).toFixed(1)} s` : ''})`);
  // --cpu-profile-ready S: the Worker's profile over the S seconds after the restore.
  if (arg('cpu-profile-ready', null)) await profileWorker('after-ready', Number(arg('cpu-profile-ready'))).catch((e) => log(`no Worker profile: ${e.message}`));
  const frame = await waitFor('first frame', () => ev('window.vetroState.firstFrame'), 120_000);
  result.firstFrameMs = frame;
  result.firstFrameAtS = (Date.now() - t0) / 1000;
  if (FIRST) {
    await firstAction();
    throw Object.assign(new Error('first action done'), { done: true });
  }
  await sleep(3000);
  await shot('ready');
  const adbT = Date.now();
  await waitFor('adb', async () => (await ev('window.vetroAndroid.state().adb.state')) === 'ready', 15 * 60_000);
  result.adbMs = Date.now() - tStart;
  result.adbAtS = (Date.now() - t0) / 1000;
  log(`adb ready ${((Date.now() - tStart) / 1000).toFixed(1)} s after Start (waited ${((Date.now() - adbT) / 1000).toFixed(1)} s)`);
  const W = Number((await ev("document.getElementById('screen').width")));
  const H = Number((await ev("document.getElementById('screen').height")));
  result.screen = { W, H };
  await guestLoad('after ready');
  // The JIT hint seeded at the restore and saved since (ADR 0063, 0064).
  result.jitHint = await ev('window.vetroState.stats?.jitHint ?? null');
  // The machine key restored (ADR 0074: `legacy`, a phone saved with another core count).
  result.snapshotKey = await ev('window.vetroState.snapshotKey ? { key: window.vetroState.snapshotKey.key, legacy: window.vetroState.snapshotKey.legacy ?? null } : null');
  result.coresOnline = await ev('window.vetroState.stats?.coresOnline ?? null');
  log(`key ${JSON.stringify(result.snapshotKey)}, cores online ${JSON.stringify(result.coresOnline)}`);
  log(`JIT hint: ${JSON.stringify(result.jitHint)}`);
  // --setup CMD: an adb shell command before the path (an A/B of a guest
  // setting, or guest cores parked or brought online, ADR 0074), then
  // --setup-settle S seconds before the path starts.
  if (arg('setup', null)) {
    const ts = Date.now();
    const out = (await sh(arg('setup'))).trim();
    result.setup = { cmd: arg('setup'), out, ms: Date.now() - ts, afterStartMs: Date.now() - tStart };
    log(`setup (${result.setup.ms} ms, ${(result.setup.afterStartMs / 1000).toFixed(1)} s after Start): ${arg('setup')}: ${out}`);
    await sleep(Number(arg('setup-settle', 0)) * 1000);
  }
  if (arg('fill', null)) {
    await fill(arg('fill'), tStart);
    throw Object.assign(new Error('fill done'), { done: true });
  }
  if (arg('cpu-profile', null)) await profileWorker('idle-home', Number(arg('cpu-profile')));
  // --probe FILE: adb shell commands (one per line) run now, outputs in <out>/<visit>-probe.txt.
  if (arg('probe', null)) {
    await probe(arg('probe'), 'probe');
    if (process.argv.includes('--probe-only')) throw Object.assign(new Error('probe only'), { done: true });
  }
  // --save-after-adb: the page's Save state pressed now (ADR 0078: with a
  // lazily restored phone the save waits for the rest of it); the time to
  // the saved snapshot is in `saveAfterAdb`, the path goes on meanwhile.
  if (process.argv.includes('--save-after-adb')) {
    const n0 = (await ev('window.vetroState.snapshots.length')) | 0;
    const ts = Date.now();
    await ev("document.getElementById('save').click()");
    (async () => {
      while ((await ev('window.vetroState.snapshots.length')) === n0) await sleep(500);
      result.saveAfterAdb = { ms: Date.now() - ts, atS: (Date.now() - t0) / 1000, snapshot: await ev('window.vetroState.snapshots.at(-1)') };
      log(`save pressed after adb done in ${((Date.now() - ts) / 1000).toFixed(1)} s`);
      save();
    })().catch(() => {});
  }
  log(`focus: ${await focus()}`);

  // 1. Taps on an empty part of the home screen.
  for (let i = 0; i < 3; i++) await timed(`home tap ${i + 1}`, () => tap(W * 0.5, H * 0.45), { minChange: 0, stillMs: 1000, limitMs: 15_000 });
  // 2. The app drawer: a swipe up from the bottom of the home screen. Each
  // step waits (up to 4 min) for its outcome on the screen before the next:
  // the drawer's light background or the home screen's dark teal wallpaper
  // below the middle (Launcher3, the image's wallpaper), Settings covering most of
  // the drawer.
  const READY_ENDS = process.argv.includes('--ready-ends');
  result.endConditions = READY_ENDS ? 'ready (web/first-action c24eaeb)' : 'first change (main)';
  await timed('open app drawer', () => swipe(W * 0.5, H * 0.85, W * 0.5, H * 0.25), { until: READY_ENDS ? DRAWER_READY : LIGHT, limitMs: LONG });
  // 3. Settings from the drawer: its icon's place in Launcher3's grid
  // (settingsAt: read from the open drawer, or --settings X,Y in guest pixels).
  const icon = await settingsAt(W, H);
  result.settingsIcon = icon;
  log(`Settings' icon at ${icon.at} (${icon.from})`);
  const [sx, sy] = icon.at;
  if (READY_ENDS) await ev('window.__vetroSplash = false');
  await timed('open Settings', () => tap(sx, sy), READY_ENDS ? { minChange: 0.3, limitMs: 120_000, check: front, until: SETTINGS_SHOWN } : { minChange: 0.3, limitMs: 30_000, check: front });
  // The icon is not always there (on the hosted runners' runs of 2026-11-15
  // the tap changed nothing): then Settings is started with an intent, so
  // its opening is still measured (the time includes `am` itself).
  result.settingsByTap = /settings/i.test(result.actions.at(-1).check ?? '');
  log(`Settings ${result.settingsByTap ? 'opened by the tap on its drawer icon' : 'NOT opened by the tap: started by intent'}`);
  if (!result.settingsByTap) {
    await timed('start Settings (am start)', () => sh('am start -a android.settings.SETTINGS >/dev/null 2>&1 &'), { minChange: 0.3, limitMs: LONG, check: front });
  }
  // Home: the page's Home key where the page has one (the tablet taskbar does
  // not recognise the swipe up from the bottom edge), else that swipe.
  // --scroll N (research): N swipes up through Settings, each one an action.
  for (let i = 0; i < Number(arg('scroll', 0)); i++) {
    await timed(`scroll Settings ${i + 1}`, () => swipe(W * 0.6, H * 0.8, W * 0.6, H * 0.3, 400), { minChange: 0.02, stillMs: 1500, limitMs: 60_000 });
  }
  const hasHomeKey = await ev("!!document.getElementById('nav-home')");
  const goHome = () => (hasHomeKey ? ev("document.getElementById('nav-home').click()") : swipe(W * 0.5, H - 2, W * 0.5, H * 0.5, 200));
  const HOME = hasHomeKey ? 'home (key)' : 'home (swipe up)';
  await timed(HOME, goHome, { until: DARK, limitMs: LONG });
  if (SHORT) {
    result.pathMs = Date.now() - tStart;
    result.pathAtS = (Date.now() - t0) / 1000;
    // --hold S: the session stays open until S seconds after the page was
    // opened, a home tap every 30 s, the timeline still sampled (what a
    // lazily restored phone touches over time, ADR 0078).
    const hold = Number(arg('hold', 0)) * 1000;
    let k = 0;
    while (Date.now() - t0 < hold) {
      await sleep(Math.min(30_000, hold - (Date.now() - t0)));
      if (Date.now() - t0 < hold) await timed(`idle tap ${++k}`, () => tap(W * 0.5, H * 0.45), { minChange: 0, stillMs: 1000, limitMs: 15_000 });
    }
    if (hold) result.lazy = await ev('window.vetroState.stats?.lazy ?? null');
    // ADR 0078: the lazy restore's counters (with ?lazybg=0, the trace).
    result.lazy = await ev('window.vetroState.stats?.lazy ?? null');
    throw Object.assign(new Error('short path'), { done: true });
  }
  // 4. A catalog app from the Apps panel: Install, then Open.
  const sel = `li.app-card[data-app=${CATALOG_APP}] button`;
  await waitFor('catalog card', () => ev(`!!document.querySelector(${JSON.stringify(sel)})`), 120_000);
  if (GUEST_PHASES) await guestCpu('before install');
  const si0 = await stats();
  const installCpu = CPU_ACTIONS ? profileWorker('install', CPU_ACTIONS).catch((e) => log(`no Worker profile: ${e.message}`)) : null;
  const ti = Date.now();
  await ev(`document.querySelector(${JSON.stringify(sel)}).click()`);
  await waitFor('catalog app installed', async () => (await ev(`document.querySelector(${JSON.stringify(sel)}).textContent`)) === 'Open', 15 * 60_000);
  const installMs = Date.now() - ti;
  await installCpu;
  const si1 = await stats();
  // The install's guest and host costs, as for a timed action.
  result.install = { app: CATALOG_APP, ms: installMs, ...costs(si0, si1) };
  log(`${CATALOG_APP} installed in ${(installMs / 1000).toFixed(1)} s`);
  appPackage = (await ev(`window.vetroCatalog?.state().apps.find((a) => a.id === ${JSON.stringify(CATALOG_APP)})?.package ?? null`)) ?? null;
  if (GUEST_PHASES) await guestCpu('after install');
  const openApp = () => ev(`document.querySelector(${JSON.stringify(sel)}).click()`);
  const settledRead = (label) => (GUEST_PHASES ? () => guestCpu(label) : null);
  await timed(`open ${CATALOG_APP}`, openApp, { minChange: 0.3, check: focus, limitMs: LONG, settledHook: settledRead('open settled') });
  if (GUEST_PHASES) {
    await guestCpu('after open');
    await guestLog();
  }
  await timed(`${HOME} 2`, goHome, { until: DARK, limitMs: LONG });
  await guestLoad('after the path');

  // 5. The rest of the session: a tap every 30 s, or (--loop) cycles of use.
  if (LOOP) await loop(W, H, goHome, HOME, openApp);
  let k = 0;
  while (Date.now() - t0 < MINUTES * 60_000) {
    await sleep(30_000);
    await timed(`idle tap ${++k}`, () => tap(W * 0.5, H * 0.45), { minChange: 0, stillMs: 1000, limitMs: 15_000 });
  }
  // 6. Later openings of the catalog app: from the background, where it has
  // been since its first opening (a warm start: the process is still there,
  // cached and possibly frozen or compacted), then after `am force-stop` (a
  // cold start, as after the guest killed it).
  if (GUEST_PHASES) await guestCpu('before warm start');
  await timed(`warm start ${CATALOG_APP}`, openApp, { minChange: 0.3, check: focus, limitMs: LONG, settledHook: settledRead('warm start settled') });
  await timed(`${HOME} 3`, goHome, { until: DARK, limitMs: LONG });
  if (appPackage) {
    await sh(`am force-stop ${appPackage}`);
    await sleep(3000);
    if (GUEST_PHASES) await guestCpu('before cold start');
    await timed(`cold start ${CATALOG_APP}`, openApp, { minChange: 0.3, check: focus, limitMs: LONG, settledHook: settledRead('cold start settled') });
    await timed(`${HOME} 4`, goHome, { until: DARK, limitMs: LONG });
  }
  if (GUEST_PHASES) await guestLog();
  if (CPU_BENCH) await cpuBench();
  if (GC_AT_END) await gcAtEnd();
  await guestLoad('end');
  // --after FILE: adb shell commands at the end of the session (<out>/<visit>-after.txt).
  if (arg('after', null)) await probe(arg('after'), 'after');
  result.stats = await ev('window.vetroState.stats');
  if (EMBED) result.embed = { isolated: await ev('crossOriginIsolated'), parallelCores: result.stats?.parallelCores ?? null, readyMessages: await input.eval('window.vetroReady') };
  // The snapshots saved in this session (why, size, ms on the machine's thread
  // and in the saver, ADR 0046).
  result.snapshots = await ev('window.vetroState.snapshots');
  log(`snapshots: ${JSON.stringify(result.snapshots.map(({ why, size, background, saveMs, writeMs, keptMax, at }) => ({ why, size, background, saveMs, writeMs, keptMax, at })))}`);
  if (JIT_PROFILE) result.jitProfile = await ev('window.vetroState.jitProfile?.text ?? null');
  result.gpu = await ev('window.vetroState.gpu ?? null');
  if (TRACE) {
    const trace = result.stats?.diskTrace;
    if (!trace) log('no disk trace in the stats (a worker that records it is needed)');
    else {
      writeFileSync(TRACE, JSON.stringify(trace));
      log(`disk trace: ${trace.map((t) => t.length).join(', ')} blocks -> ${TRACE}`);
    }
    if (result.stats) delete result.stats.diskTrace;
  }
  result.console = (await ev("document.getElementById('console')?.textContent ?? ''")).slice(-20000);
  result.statusLog = await ev('window.vetroState.statusLog ?? []');
} catch (e) {
  if (!e.done) {
    result.error = String(e.stack ?? e);
    log(`error: ${e.message ?? e}`);
    if (/adb|vetroAndroid/.test(String(e.message))) await adbDiag(String(e.message).slice(0, 120));
    await shot('error').catch(() => {});
  }
} finally {
  sampling = false;
  result.end = new Date().toISOString();
  save();
  log(`measurements: ${join(OUT, `measurements-${VISIT}.json`)}`);
  await Promise.race([cdp.send('Browser.close').catch(() => {}), sleep(3000)]);
  cdp.close();
  try {
    process.kill(-proc.pid, 'SIGKILL');
  } catch {}
  process.exit(result.error ? 1 : result.first?.lost?.length ? 2 : 0);
}
