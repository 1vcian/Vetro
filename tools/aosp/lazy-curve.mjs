#!/usr/bin/env node
// The demand curve of a lazily restored phone (ADR 0105): with
// `?lazy=1&lazybg=0` (no background download) every piece of RAM the phone
// touches is fetched when first touched, so the module's trace
// (`stats.lazy.trace`) is the order of first touch. This visit samples the
// trace's length, the guest's time and the pages still absent every second
// through three phases and marks where each starts:
//
//   idle     the phone shown, left alone IDLE s (default 60), no input;
//   drawer   a swipe up on the screen (the app drawer), then 30 s;
//   app      an app: on the demo page (`embed=1&demo=1`) Minesweeper through
//            the embed API, else Settings with adb once adb answers; then 60 s.
//
// Then, through adb, the kernel's counters of memory walkers (compaction,
// kswapd, khugepaged, ksm) and the processes' sizes. Writes OUT (JSON):
// { samples: [{ t, guest, n, pagesLeft }], marks: { shown, idleEnd,
// drawer, app, end } (each { t, guest, n }), trace, vmstat, ksm, procs }.
//
//   node tools/aosp/lazy-curve.mjs --url URL --profile DIR --out FILE [--idle 60]

import { writeFileSync } from 'node:fs';
import { findChrome, launch, openPage } from '../../tests/web/chrome.mjs';

const arg = (n, d = null) => (process.argv.includes(`--${n}`) ? process.argv[process.argv.indexOf(`--${n}`) + 1] : d);
const URL_ = arg('url');
const OUT = arg('out');
const IDLE = Number(arg('idle', '60'));
const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));
const T0 = Date.now();
const now = () => (Date.now() - T0) / 1000;
const log = (s) => console.log(`[${now().toFixed(1)} s] ${s}`);
const r = { url: URL_, start: new Date().toISOString(), samples: [], marks: {} };
const save = () => writeFileSync(OUT, JSON.stringify(r));

const { proc, cdp } = await launch(findChrome(), arg('profile'), { webgl: true });
const { page } = await openPage(cdp, URL_);
const ev = (e) => page.eval(e);
const Q = `(() => { const s = window.vetroState?.stats; const l = s?.lazy;
  return { guest: s?.guestSecs ?? null, n: l?.trace?.length ?? null, pagesLeft: l?.pagesLeft ?? null, shown: !!window.vetroState?.firstFrame,
    adb: window.vetroAndroid?.state?.().adb?.state ?? null, stopped: window.vetroState?.stopped ?? null }; })()`;
let last = null;
let sampling = true;
const sampler = (async () => {
  while (sampling) {
    const q = await ev(Q).catch(() => null);
    if (q) {
      last = q;
      if (q.n !== null) r.samples.push({ t: +now().toFixed(1), guest: q.guest, n: q.n, pagesLeft: q.pagesLeft });
    }
    await sleep(1000);
  }
})();
const mark = (k) => {
  r.marks[k] = { t: +now().toFixed(1), guest: last?.guest ?? null, n: last?.n ?? null };
  log(`${k}: ${JSON.stringify(r.marks[k])}`);
  save();
};
const until = async (what, ms, pred) => {
  const end = Date.now() + ms;
  for (;;) {
    const v = await pred().catch(() => null);
    if (v) return v;
    if (Date.now() > end) throw new Error(`${what}: not within ${ms / 1000} s`);
    await sleep(1000);
  }
};
const mouse = async (type, x, y, buttons = 1) => cdp.send('Input.dispatchMouseEvent', { type, x, y, button: 'left', buttons, clickCount: 1 }, page.s);
async function swipeUp() {
  const b = await ev("(() => { const c = document.getElementById('screen'); c.scrollIntoView({ block: 'center' }); const r = c.getBoundingClientRect(); return { x: r.left, y: r.top, w: r.width, h: r.height }; })()");
  const x = b.x + b.w / 2;
  const y0 = b.y + b.h * 0.85;
  const y1 = b.y + b.h * 0.25;
  await mouse('mousePressed', x, y0);
  for (let i = 1; i <= 10; i++) {
    await sleep(30);
    await mouse('mouseMoved', x, y0 + ((y1 - y0) * i) / 10);
  }
  await mouse('mouseReleased', x, y1, 0);
}
try {
  await until('page loaded', 120_000, () => ev("document.readyState === 'complete'"));
  await sleep(1000);
  if (await ev("!!document.getElementById('setup') && !document.getElementById('setup').hidden && document.getElementById('machine').hidden").catch(() => false)) {
    await ev("document.querySelector('#setup button[type=submit]').click()");
  }
  await until('shown', 15 * 60_000, async () => {
    if (last?.stopped) throw new Error(`stopped: ${JSON.stringify(last.stopped)}`);
    return last?.shown;
  });
  mark('shown');
  await sleep(IDLE * 1000);
  mark('idleEnd');
  await swipeUp();
  mark('drawer');
  await sleep(30_000);
  if (/embed=1/.test(URL_)) {
    await ev("window.postMessage({ type: 'vetro:open-app', app: 'minesweeper' }, '*')");
  } else {
    await until('adb', 15 * 60_000, async () => last?.adb === 'ready');
    mark('adb');
    await ev("window.vetroAndroid.shell('am start -a android.settings.SETTINGS')").catch(() => {});
  }
  mark('app');
  await sleep(60_000);
  mark('end');
  r.trace = await ev('window.vetroState.stats?.lazy?.trace ?? null');
  r.lazy = await ev('(() => { const l = window.vetroState.stats?.lazy; if (!l) return null; const { trace, ...x } = l; return x; })()');
  const sh = async (c) => (await Promise.race([ev(`window.vetroAndroid.shell(${JSON.stringify(c)})`), sleep(120_000).then(() => null)]))?.stdout ?? null;
  await until('adb', 10 * 60_000, async () => last?.adb === 'ready').catch(() => {});
  r.vmstat = await sh("grep -E '^(compact|kcompactd|pgscan|pgsteal|thp_|pgmigrate|kswapd)' /proc/vmstat");
  r.ksm = await sh('cat /sys/kernel/mm/ksm/run /sys/kernel/mm/ksm/full_scans /sys/kernel/mm/ksm/pages_scanned 2>&1');
  r.thp = await sh('cat /sys/kernel/mm/transparent_hugepage/enabled /sys/kernel/mm/transparent_hugepage/khugepaged/full_scans 2>&1');
  r.procs = await sh("ps -A -o RSS,NAME | sort -n -r | head -n 25");
  r.meminfo = await sh("grep -E 'MemTotal|MemFree|Cached|AnonPages|Mapped|Shmem|SwapTotal' /proc/meminfo");
} catch (e) {
  r.error = String(e.message ?? e);
  log(`error: ${r.error}`);
} finally {
  sampling = false;
  await sampler;
  r.end = new Date().toISOString();
  save();
  await Promise.race([cdp.send('Browser.close').catch(() => {}), sleep(3000)]);
  try {
    process.kill(-proc.pid, 'SIGKILL');
  } catch {}
  process.exit(r.error ? 1 : 0);
}
