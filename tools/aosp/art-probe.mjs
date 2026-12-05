#!/usr/bin/env node
// ART on the emulated phone (M5): which compiler filter each package runs
// with, what an app start costs the guest (interpreter, in-guest JIT, AOT
// code), and what compiling ahead of time (`cmd package compile`) costs and
// gives. Also makes the phones to compare: a ready-made phone restored, then
// changed (installs, compiles), compacted and saved into a kept Chrome
// profile whose later visits (tools/aosp/live-path.mjs --visit second
// --profile COPY) restore it.
//
//   node tools/aosp/art-probe.mjs --url URL [--profile DIR] [--out DIR] [--tag T]
//        --steps 'STEP;STEP;...' | --steps @FILE
//
// URL is the app with its options (`"$VETRO_APP_URL&cpus=1"` in a vm-run.sh
// job); `autostart=1` is added. --profile DIR: Chrome's profile, kept (a
// later visit resumes the phone saved in it); default a temporary one,
// deleted. Steps (`;` or one per line in FILE):
//   shell CMD           an adb shell command (printed)
//   root CMD            the same as root (`su 0 sh -c`)
//   sleep S             S seconds
//   run LABEL CMD       a root command in the background (nohup), polled every
//                       5 s until it ends: wall time, the guest's CPU per
//                       process and thread, /data's use before and after
//   open LABEL COMPONENT|PACKAGE|app:ID [cold]
//                       `cmd activity start-activity -W -n COMPONENT` (cold:
//                       `am force-stop` of its package first), then the screen
//                       sampled until it changed and stayed still 2 s: wall
//                       times, am's TotalTime, the guest's CPU per thread
//                       (the in-guest JIT's "Jit thread pool" threads apart)
//   home LABEL          the Home key, then the screen still
//   perf S [g]          simpleperf over the whole guest for S seconds (call
//                       graphs with g), in the background
//   perfreport [COMMS]  its report (process and library, then symbols;
//                       COMMS: comma-separated process names, e.g. com.android.settings, for
//                       per-library and per-symbol views of those)
//   install ID          a catalog app installed from the page's catalog
//   makedm SRC DST [garbage]  a dex metadata file DST with the guest's vdex SRC
//                       as primary.vdex (random bytes with `garbage`)
//   compact             the in-guest compaction of the prebuilt phones (ANDROID_COMPACT)
//   save                the page's Save: the phone saved in the profile's OPFS
// Results: OUT/art-<tag>.json and a summary on stdout.

import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { closeChrome, findChrome, launch, openPage } from '../../tests/web/chrome.mjs';
import { ANDROID_COMPACT } from '../../web/node/android.mjs';
import { Settle } from './art/settle.mjs';
import { storedZip } from './art/zip.mjs';

const arg = (name, def) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : def;
};
const URL_ = arg('url', null);
if (!URL_) throw new Error('--url URL (the app, e.g. "$VETRO_APP_URL&cpus=1")');
const OUT = arg('out', 'target/aosp/art');
const TAG = arg('tag', String(Date.now()));
const KEEP = arg('profile', null);
const STEPS_ARG = arg('steps', '');
const STEPS = (STEPS_ARG.startsWith('@') ? readFileSync(STEPS_ARG.slice(1), 'utf8').split('\n') : STEPS_ARG.split(';'))
  .map((s) => s.trim()).filter((s) => s && !s.startsWith('#'));
mkdirSync(OUT, { recursive: true });

const t0 = Date.now();
const log = (s) => console.log(`[${((Date.now() - t0) / 1000).toFixed(1)} s] ${s}`);
const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));
const result = { tag: TAG, url: URL_, start: new Date().toISOString(), steps: [] };
const save = () => writeFileSync(join(OUT, `art-${TAG}.json`), JSON.stringify(result, null, 1));

const chrome = findChrome();
if (!chrome) throw new Error('Chrome not found (VETRO_CHROME)');
const profile = KEEP ?? mkdtempSync(join(tmpdir(), 'art-chrome-'));
if (KEEP) mkdirSync(KEEP, { recursive: true });
const { proc, cdp } = await launch(chrome, profile, { webgl: true });
let exitCode = 1;
try {
  const { page } = await openPage(cdp, `${URL_}&autostart=1`);
  const ev = (e) => page.eval(e);
  const shell = async (cmd, ms = 10 * 60_000) => {
    const r = await Promise.race([ev(`window.vetroAndroid.shell(${JSON.stringify(cmd)})`), sleep(ms).then(() => ({ stdout: `(no answer in ${ms / 1000} s)` }))]);
    return r?.stdout ?? '';
  };
  // As root: the command goes through a script file (no quoting to get right).
  let nScript = 0;
  const root = (cmd, ms) => {
    const f = `/data/local/tmp/art-cmd-${++nScript}.sh`;
    return shell(`echo ${Buffer.from(cmd).toString('base64')} | base64 -d > ${f}; su 0 sh ${f}; rm -f ${f}`, ms);
  };
  const boot = await page.waitFor('restore and adb', async () => {
    const st = await ev('window.vetroState');
    if (st?.stopped) throw new Error(`machine stopped: ${JSON.stringify(st.stopped)}`);
    const a = await ev('window.vetroAndroid?.state()');
    return st?.boot && a?.adb?.state === 'ready' ? st.boot : null;
  }, 40 * 60_000);
  result.ready = { ms: Date.now() - t0, boot, cores: await ev('window.vetroState.stats?.coresOnline ?? null'), gpu: await ev('window.vetroState.gpu?.mode ?? null') };
  log(`ready: ${boot.mode}${boot.prebuilt ? ' (prebuilt)' : ''}, cores ${JSON.stringify(result.ready.cores)}, gpu ${result.ready.gpu}`);

  const stats = () => ev('(() => { const s = window.vetroState?.stats; return s ? { t: Date.now(), guestSecs: s.guestSecs, steps: s.steps, mips: s.mips } : null; })()');
  // CPU per guest thread: "tid pid comm ticks" (utime+stime, 100 Hz), one grep.
  const THREADS = "grep -H '' /proc/[0-9]*/task/[0-9]*/stat 2>/dev/null; head -n1 /proc/stat";
  const threadCpu = (text) => {
    const m = new Map();
    let cpu = null;
    for (const line of text.split('\n')) {
      if (line.startsWith('cpu ')) { cpu = line.trim().split(/\s+/).slice(1).map(Number); continue; }
      const mm = /^\/proc\/(\d+)\/task\/(\d+)\/stat:\d+ \((.*)\) (\S) (.*)$/.exec(line);
      if (!mm) continue;
      const f = mm[5].split(' ');
      m.set(mm[2], { pid: mm[1], comm: mm[3], ticks: Number(f[10]) + Number(f[11]) });
    }
    return { m, cpu };
  };
  const procNames = async () => {
    const out = new Map();
    for (const l of (await shell('ps -A -o PID,NAME')).split('\n').slice(1)) {
      const [pid, name] = l.trim().split(/\s+/);
      if (pid) out.set(pid, name);
    }
    return out;
  };
  /** Per thread, per process, and the JIT pool's threads, in ticks (10 ms of guest CPU). */
  const diffCpu = (a, b, pnames) => {
    const rows = [];
    const byProc = {};
    let jit = 0;
    const jitByProc = {};
    for (const [tid, x] of b.m) {
      const d = x.ticks - (a.m.get(tid)?.ticks ?? 0);
      if (d <= 0) continue;
      const p = pnames.get(x.pid) ?? x.pid;
      rows.push({ proc: p, thread: x.comm, ticks: d });
      byProc[p] = (byProc[p] ?? 0) + d;
      if (/^Jit thread pool/.test(x.comm)) {
        jit += d;
        jitByProc[p] = (jitByProc[p] ?? 0) + d;
      }
    }
    rows.sort((p, q) => q.ticks - p.ticks);
    const cpu = a.cpu && b.cpu ? { user: b.cpu[0] - a.cpu[0] + b.cpu[1] - a.cpu[1], sys: b.cpu[2] - a.cpu[2], idle: b.cpu[3] - a.cpu[3], iowait: b.cpu[4] - a.cpu[4], irq: b.cpu[5] + b.cpu[6] - a.cpu[5] - a.cpu[6] } : null;
    const procs = Object.entries(byProc).sort((p, q) => q[1] - p[1]).slice(0, 15);
    return { cpu, busy: cpu ? cpu.user + cpu.sys + cpu.irq : null, jit, jitByProc, procs, top: rows.slice(0, 25) };
  };
  const SIG = `(() => {
    const c = document.getElementById('screen');
    const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
    const out = [];
    for (let y = 4; y < c.height; y += 12) for (let x = 4; x < c.width; x += 12) { const o = (y * c.width + x) * 4; out.push((d[o] >> 3) << 10 | (d[o + 1] >> 3) << 5 | d[o + 2] >> 3); }
    return out;
  })()`;
  /** Runs `act` and samples the screen every 100 ms until the start is over (art/settle.mjs). */
  const settle = async (act, { minChange = 0.3, stillMs = 5000, limitMs = 240_000 } = {}) => {
    const rule = new Settle(await ev(SIG), { minChange, stillMs });
    const ts = Date.now();
    let done = false;
    const actDone = act().then((v) => { done = true; return { v, ms: Date.now() - ts }; });
    for (;;) {
      await sleep(100);
      if (rule.sample(Date.now() - ts, await ev(SIG), done)) break;
      if (Date.now() - ts > limitMs) break;
    }
    return { changedMs: rule.changedMs, settledMs: rule.settledMs, changes: rule.changes, act: await actDone };
  };
  /** The guest's CPU and the page's stats around `fn`. */
  const measured = async (rec, fn) => {
    const before = threadCpu(await shell(THREADS));
    const s0 = await stats();
    const ts = Date.now();
    await fn();
    rec.wallMs = Date.now() - ts;
    const s1 = await stats();
    const after = threadCpu(await shell(THREADS));
    rec.guestCpu = diffCpu(before, after, await procNames());
    if (s0 && s1) rec.page = { guestS: s1.guestSecs - s0.guestSecs, minstr: Math.round((s1.steps - s0.steps) / 1e6), mips: (s1.steps - s0.steps) / 1e6 / ((s1.t - s0.t) / 1000) };
    const c = rec.guestCpu;
    log(`  ${rec.wallMs} ms wall; guest busy ${(c.busy / 100).toFixed(2)} s (idle ${(c.cpu?.idle / 100).toFixed(2)} s), Jit thread pool ${(c.jit / 100).toFixed(2)} s ${JSON.stringify(c.jitByProc)}; ${rec.page ? `${rec.page.minstr} M instr, ${rec.page.mips.toFixed(1)} MIPS` : ''}`);
    log(`  by process: ${c.procs.slice(0, 8).map(([p, t]) => `${p} ${t}`).join(', ')}`);
    log(`  by thread: ${c.top.slice(0, 10).map((x) => `${x.proc}/${x.thread} ${x.ticks}`).join(', ')}`);
  };
  const dataUse = async () => {
    const out = await root('df -k /data | tail -n 1; du -sk /data/dalvik-cache /data/app /data/misc/apexdata/com.android.art 2>/dev/null');
    return out.trim();
  };

  for (const step of STEPS) {
    const [kind, ...rest] = step.split(' ');
    const argv = rest.join(' ');
    const rec = { step, at: Date.now() - t0 };
    result.steps.push(rec);
    log(`step: ${step}`);
    if (kind === 'sleep') await sleep(Number(argv) * 1000);
    else if (kind === 'shell' || kind === 'root') {
      const ts = Date.now();
      rec.out = await (kind === 'shell' ? shell(argv) : root(argv));
      rec.ms = Date.now() - ts;
      console.log(rec.out.trimEnd());
      log(`  (${rec.ms} ms)`);
    } else if (kind === 'run') {
      const [label, ...cmd] = rest;
      rec.label = label;
      rec.dataBefore = await dataUse();
      const f = `/data/local/tmp/art-${label}`;
      await measured(rec, async () => {
        await shell(`echo ${Buffer.from(`(${cmd.join(' ')}) > ${f}.out 2>&1; echo $? > ${f}.rc`).toString('base64')} | base64 -d > ${f}.sh; rm -f ${f}.rc ${f}.out`);
        await shell(`su 0 sh -c 'nohup sh ${f}.sh >/dev/null 2>&1 &'`);
        // Polled every 10 s (each poll is an adb shell: guest CPU too).
        for (;;) {
          await sleep(10_000);
          if (!(await shell(`cat ${f}.rc 2>/dev/null || echo running`)).includes('running')) break;
        }
      });
      rec.out = (await root(`cat ${f}.out | tail -n 40; echo rc=$(cat ${f}.rc 2>/dev/null)`)).trim();
      rec.dataAfter = await dataUse();
      console.log(rec.out);
      log(`  /data before: ${rec.dataBefore.replace(/\n/g, ' | ')}`);
      log(`  /data after:  ${rec.dataAfter.replace(/\n/g, ' | ')}`);
    } else if (kind === 'open' || kind === 'home') {
      let [label, component, cold] = rest;
      rec.label = label;
      // app:ID: the catalog app's package.
      if (component?.startsWith('app:')) component = await ev(`window.vetroCatalog.state().apps.find((a) => a.id === ${JSON.stringify(component.slice(4))})?.package ?? ''`);
      // A package name alone: its launcher activity.
      if (component && !component.includes('/')) {
        component = (await shell(`cmd package resolve-activity --brief -a android.intent.action.MAIN -c android.intent.category.LAUNCHER ${component}`)).trim().split('\n').pop();
        rec.component = component;
      }
      // Nothing to open (the app is not installed): say so, do not wait for the screen.
      if (!component || !/^[\w.]+\/[\w.$]+$/.test(component)) {
        rec.error = `no activity to open: ${component || '(none)'}`;
        log(`  ${label}: ${rec.error}`);
        save();
        continue;
      }
      if (kind === 'open' && cold === 'cold') {
        await shell(`am force-stop ${component.split('/')[0]}`);
        await sleep(3000);
      }
      await measured(rec, async () => {
        const r = await settle(() => (kind === 'open' ? shell(`cmd activity start-activity -W -n ${component}`) : shell('input keyevent KEYCODE_HOME')),
          kind === 'home' ? { minChange: 0.05 } : {});
        rec.changedMs = r.changedMs;
        rec.settledMs = r.settledMs;
        rec.changes = r.changes;
        rec.amMs = r.act.ms;
        rec.am = (r.act.v ?? '').trim();
        rec.totalTime = Number(/TotalTime: (\d+)/.exec(rec.am)?.[1] ?? NaN);
      });
      rec.focus = (await shell('dumpsys window | grep -m1 mCurrentFocus')).trim();
      log(`  ${label}: changed ${rec.changedMs} ms, settled ${rec.settledMs} ms, am returned ${rec.amMs} ms (TotalTime ${rec.totalTime}), ${rec.focus}`);
    } else if (kind === 'perf') {
      const [secs, g] = rest;
      rec.out = await root(`rm -f /data/local/tmp/art.perf; nohup simpleperf record -a -e cpu-clock -f 250 ${g === 'g' ? '--call-graph fp ' : ''}--duration ${secs} -o /data/local/tmp/art.perf >/data/local/tmp/art-perf.log 2>&1 &`);
      await sleep(2000);
    } else if (kind === 'perfreport') {
      // Polled every 5 s (each poll is an adb shell, in the recording).
      while (!(await shell('pidof simpleperf || echo none')).includes('none')) await sleep(5000);
      rec.out = await root(`cd /data/local/tmp; cat art-perf.log; simpleperf report -i art.perf --sort comm,dso -n --percent-limit 0.5 2>&1 | head -n 70; simpleperf report -i art.perf --sort dso,symbol -n --percent-limit 0.05 2>&1 | head -n 400${argv ? `; simpleperf report -i art.perf --sort dso -n --percent-limit 0.3 --comms ${argv} 2>&1 | head -n 40; simpleperf report -i art.perf --sort dso,symbol -n --percent-limit 0.3 --comms ${argv} 2>&1 | head -n 90` : ''}`, 30 * 60_000);
      console.log(rec.out.trimEnd());
    } else if (kind === 'install') {
      await page.waitFor('the app catalog', () => ev('(() => { const c = window.vetroCatalog?.state(); return c && (c.loaded || c.error) ? true : null; })()'), 120_000);
      const ts = Date.now();
      const st = await ev(`window.vetroCatalog.install(${JSON.stringify(argv)})`);
      rec.ms = Date.now() - ts;
      rec.phase = st.phase;
      log(`  ${argv}: ${st.phase}${st.error ? ` (${st.error})` : ''} in ${rec.ms} ms`);
      if (st.phase !== 'installed') throw new Error(`${argv} not installed`);
    } else if (kind === 'makedm') {
      // makedm SRC DST [garbage]: the guest file SRC (a vdex) as `primary.vdex`
      // in a dex metadata file DST (a stored zip, ADR 0083); `garbage`: random
      // bytes of the same length instead (a damaged dm).
      const [src, dst, garbage] = rest;
      const b64 = (await root(`base64 -w 0 ${src}`)).trim();
      let data = Buffer.from(b64, 'base64');
      if (!data.length) throw new Error(`makedm: ${src} is empty or missing`);
      if (garbage === 'garbage') data = Buffer.from(data.map(() => Math.floor(Math.random() * 256)));
      const dm = storedZip([{ name: 'primary.vdex', data }]);
      await shell(`rm -f ${dst}`);
      for (let at = 0; at < dm.length; at += 48 << 10) await shell(`echo ${dm.subarray(at, at + (48 << 10)).toString('base64')} | base64 -d >> ${dst}`);
      rec.vdexBytes = data.length;
      rec.dmBytes = dm.length;
      rec.out = (await shell(`ls -l ${dst}`)).trim();
      log(`  ${dst}: vdex ${data.length} bytes, dm ${dm.length} bytes${garbage ? ' (garbage)' : ''}: ${rec.out}`);
    } else if (kind === 'compact') {
      const ts = Date.now();
      rec.out = (await shell(ANDROID_COMPACT)).trim();
      rec.ms = Date.now() - ts;
      log(`  compaction ${rec.ms} ms: ${rec.out.replace(/\n/g, ' | ')}`);
    } else if (kind === 'save') {
      const n = await ev('(window.vetroState.snapshots ?? []).length');
      await ev("document.getElementById('save').click()");
      await page.waitFor('the snapshot', () => ev(`window.vetroState.snapshots.length > ${n}`), 20 * 60_000);
      rec.snapshot = await ev(`window.vetroState.snapshots[${n}]`);
      log(`  saved: ${(rec.snapshot.size / 2 ** 20).toFixed(0)} MiB in ${(rec.snapshot.saveMs / 1000).toFixed(1)} s`);
      await sleep(3000);
    } else throw new Error(`unknown step ${step}`);
    save();
  }
  exitCode = 0;
} catch (e) {
  result.error = String(e.stack ?? e);
  log(`error: ${e.message ?? e}`);
} finally {
  result.end = new Date().toISOString();
  save();
  log(`results: ${join(OUT, `art-${TAG}.json`)}`);
  await closeChrome(proc, cdp, KEEP ? mkdtempSync(join(tmpdir(), 'art-keep-')) : profile).catch(() => {});
  process.exit(exitCode);
}
