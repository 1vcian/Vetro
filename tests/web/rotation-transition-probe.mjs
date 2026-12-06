#!/usr/bin/env node
// A probe for ADR 0081 ("Turning with the frame"): when does Android's
// rotation transition end, against the rotation line and the first frame
// drawn in the new orientation? Not a test: facts for the rule, on the build
// VM (tools/remote/README.md):
//
//   tools/remote/vm-run.sh --no-artifacts functional OWNER 90 -- tools/remote/with-app.sh --build \
//     sh -c 'VETRO_PROBE_PROFILE=light VETRO_PROBE_COST=1 node tests/web/rotation-transition-probe.mjs $HOME/out/light'
//
// The page runs with rotate=0 (the guest is observed, the page does not
// turn). After the restored phone is idle: WindowManager's orientation and
// transition log groups turned to text (and the shell's), the animation
// scales printed, Settings in front, then three turns to the user rotation
// 1 and back (`wm fixed-to-user-rotation enabled; wm user-rotation lock N`).
// Around each turn the page samples the canvas every 250 ms (a 32 x 32 grey
// thumbnail for the analysis and a small JPEG, with the frame count and the
// real time); afterwards the guest's log lines of the window (uptime
// timestamps) are read and placed on the real clock by /proc/uptime read
// before and after. For each turn: the rotation line, the transition lines,
// the first sample whose picture is the new orientation's (closer to the
// settled picture after the turn than to the one before), the JPEGs nearest
// the finish line and 250 ms after it. With VETRO_PROBE_COST=1, the running
// cost of the transitions group: guest CPU of system_server and logcat over
// 5 minutes of Settings opened and closed every 30 s with a logcat reading
// the lines, group off then on. Writes OUT/probe.json and the JPEGs.

import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { closeChrome, findChrome, launch, openPage } from './chrome.mjs';
import { ROTATION_LOG } from '../../web/node/rotation-watch.mjs';

const out = process.argv[2];
if (!out || !process.env.VETRO_APP_URL) throw new Error('usage (inside tools/remote/with-app.sh): rotation-transition-probe.mjs OUT');
mkdirSync(out, { recursive: true });
const PROFILE = process.env.VETRO_PROBE_PROFILE ?? 'light';
const TURNS = Number(process.env.VETRO_PROBE_TURNS ?? 3);
const t00 = Date.now();
const log = (s) => console.log(`[${((Date.now() - t00) / 1000).toFixed(0)} s] ${s}`);
const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));
const result = { profile: PROFILE, turns: [], groups: {}, scales: null, cost: null };
/** Stops the cost run's logcat reader (found by its filter in its command line). */
const KILL_READER = 'for p in $(pidof logcat); do grep -q zzprobe /proc/$p/cmdline 2>/dev/null && kill $p; done; true';
const save = () => writeFileSync(join(out, 'probe.json'), JSON.stringify(result, null, 1));

/** Pearson correlation of two equal-length arrays. */
function corr(a, b) {
  const n = a.length;
  const ma = a.reduce((s, x) => s + x, 0) / n;
  const mb = b.reduce((s, x) => s + x, 0) / n;
  let ab = 0, aa = 0, bb = 0;
  for (let i = 0; i < n; i++) {
    ab += (a[i] - ma) * (b[i] - mb);
    aa += (a[i] - ma) ** 2;
    bb += (b[i] - mb) ** 2;
  }
  return aa && bb ? ab / Math.sqrt(aa * bb) : 0;
}

const profileDir = mkdtempSync(join(tmpdir(), 'vetro-rotprobe-'));
const { proc, cdp } = await launch(findChrome(), profileDir, { webgl: true });
let code = 0;
try {
  const { page } = await openPage(cdp, `${process.env.VETRO_APP_URL}&cpus=1&profile=${PROFILE}&rotate=0`);
  const ev = (e) => page.eval(e);
  // Each command at most 3 minutes, named in the error (jobs 00145 and 00156 hung in one).
  const sh = async (cmd) => {
    const r = await Promise.race([ev(`window.vetroAndroid.shell(${JSON.stringify(cmd)})`),
      sleep(180_000).then(() => { throw new Error(`adb shell did not return in 180 s: ${cmd.slice(0, 160)}`); })]);
    return `${r.stdout ?? ''}${r.stderr ? `[stderr] ${r.stderr}` : ''}`;
  };
  const uptime = async () => {
    const a = Date.now();
    const u = Number((await sh('cat /proc/uptime')).split(' ')[0]);
    // The machine's guest seconds (the page's stats, every ~0.5 s) at the same moment: uptime - guest is constant.
    const g = await ev('window.vetroState.stats?.guestSecs ?? null');
    return { real: (a + Date.now()) / 2, up: u, guest: g };
  };
  await page.waitFor('the restore', () => ev('window.vetroState?.boot ?? null'), 20 * 60_000);
  await page.waitFor('adb', () => ev("window.vetroAndroid?.state().adb.state === 'ready'"), 10 * 60_000);
  // VETRO_PROBE_QUICK=1: a short check of the tool itself (60 s to settle, no queries).
  const QUICK = process.env.VETRO_PROBE_QUICK === '1';
  log(`adb ready; ${QUICK ? 60 : 150} s for the restored phone to settle`);
  await sleep(QUICK ? 60_000 : 150_000);

  // The log groups: which exist, turned to text.
  result.groups.list = (await sh('cmd window logging 2>&1 | head -n 40')).trim();
  for (const g of ['WM_DEBUG_ORIENTATION', 'WM_DEBUG_WINDOW_TRANSITIONS', 'WM_DEBUG_WINDOW_TRANSITIONS_MIN']) {
    result.groups[g] = (await sh(`cmd window logging enable-text ${g} 2>&1`)).trim();
  }
  result.groups.shell = (await sh('dumpsys activity service SystemUIService WMShell protolog enable-text WM_SHELL_TRANSITIONS 2>&1 | tail -n 5')).trim();
  result.scales = (await sh('for k in window_animation_scale transition_animation_scale animator_duration_scale; do echo "$k=$(settings get global $k)"; done')).trim();
  log(`groups: ${JSON.stringify(result.groups)}; scales: ${result.scales}`);
  const MODE_LIST = (process.env.VETRO_PROBE_MODES ?? 'group ondemand query').split(' ');
  // Queries that may say whether a transition runs (shape b): each one's guest
  // time (uptime marks around it) and the head of its output.
  const MARK = (n) => `read u _ < /proc/uptime; echo "@${n} $u"`;
  result.queries = {};
  result.windowHelp = QUICK ? null : (await sh('dumpsys window -h 2>&1 | head -n 60')).trim();
  for (const q of QUICK || !MODE_LIST.includes('query') ? [] : [
    'dumpsys window a', 'dumpsys window -a a', 'dumpsys activity service SystemUIService WMShell transitions',
    'cmd window get-ignore-orientation-request', 'true',
  ]) {
    const o = await sh(`${MARK('a')}; ${q} 2>&1 | head -n 60; ${MARK('b')}`);
    const a = Number(/@a (\S+)/.exec(o)?.[1]);
    const b = Number(/@b (\S+)/.exec(o)?.[1]);
    result.queries[q] = { guestMs: Math.round((b - a) * 1000), out: o.replace(/@[ab] \S+\n?/g, '').trim().slice(0, 1500) };
    log(`query ${q}: ${result.queries[q].guestMs} guest ms; ${result.queries[q].out.split('\n').slice(0, 4).join(' | ')}`);
  }
  // The adb round trip of a trivial command (what the page adds between the rotation line and its next command).
  const rt0 = Date.now();
  const rt = await sh(`${MARK('a')}; ${MARK('b')}`);
  result.adbRoundTrip = { realMs: Date.now() - rt0, guestMs: Math.round((Number(/@b (\S+)/.exec(rt)?.[1]) - Number(/@a (\S+)/.exec(rt)?.[1])) * 1000) };
  const QUERY = process.env.VETRO_PROBE_QUERY ?? 'dumpsys window a';
  result.query = QUERY;
  log(`adb round trip ${JSON.stringify(result.adbRoundTrip)}; the query for shape b: ${QUERY}`);
  save();

  await sh('am start -S -W -n com.android.settings/.Settings >/dev/null');
  await sleep(15_000);
  // The guest against the real clock with nothing sampled (0.2 in job 00125: Settings relaying out after its restart).
  const b0 = await uptime();
  await sleep(10_000);
  const b1 = await uptime();
  result.idleGuestPerReal = +((b1.up - b0.up) / ((b1.real - b0.real) / 1000)).toFixed(3);
  log(`guest/real with no sampler: ${result.idleGuestPerReal}`);

  // The page's sampler: every 250 ms, when the page drew a new frame since the
  // last sample, a 32 x 32 grey thumbnail and a JPEG of the canvas; the real
  // time and frame count every time.
  await ev(`(() => {
    const c = document.getElementById('screen');
    const small = document.createElement('canvas');
    window.__probe = { samples: [], timer: null };
    window.__probeStart = () => {
      window.__probe.samples = [];
      let lastFrames = -1;
      window.__probe.timer = setInterval(() => {
        if (!c.width) return;
        const frames = window.vetroState.gpu?.frames ?? null;
        const prev = window.__probe.samples.at(-1);
        if (frames === lastFrames && prev) {
          window.__probe.samples.push({ real: Date.now(), guest: window.vetroState.stats?.guestSecs ?? null, frames, grey: prev.grey, jpg: prev.jpg, same: true });
          return;
        }
        lastFrames = frames;
        const g = new OffscreenCanvas(32, 32).getContext('2d');
        g.drawImage(c, 0, 0, 32, 32);
        const d = g.getImageData(0, 0, 32, 32).data;
        const grey = [];
        for (let i = 0; i < d.length; i += 4) grey.push(Math.round((d[i] + d[i + 1] + d[i + 2]) / 3));
        small.width = Math.round(160 * c.width / Math.max(c.width, c.height));
        small.height = Math.round(160 * c.height / Math.max(c.width, c.height));
        small.getContext('2d').drawImage(c, 0, 0, small.width, small.height);
        window.__probe.samples.push({ real: Date.now(), guest: window.vetroState.stats?.guestSecs ?? null, frames, grey, jpg: small.toDataURL('image/jpeg', 0.7) });
      }, 250);
    };
    window.__probeStop = () => { clearInterval(window.__probe.timer); return window.__probe.samples; };
  })()`);

  const MODES = (process.env.VETRO_PROBE_MODES ?? 'group ondemand query').split(' ').filter((m) => m !== 'query' || QUERY);
  // shown: the in-process listener (web/node/rotation-watch/RotationShown.java,
  // its dex as base64 in VETRO_PROBE_SHOWN_DEX) in the background, its lines
  // read after each turn; the transitions group on as the ground truth.
  // both: the on-demand watcher (RotationTurn: the listener only while a turn
  // is in flight, VETRO_PROBE_TURN_DEX) and the always-on listener
  // (RotationShown, the reference) side by side, each turn read from both.
  const SHOWN_LOG = '/data/local/tmp/vetro-shown.log';
  const TURN_LOG = '/data/local/tmp/vetro-turn.log';
  /** Starts a probe dex in the background (stdin held open by a sleep: RotationTurn exits when it closes). */
  const startDex = async (envName, name, cls, logFile) => {
    const b64 = readFileSync(process.env[envName], 'utf8').trim();
    // In pieces of 2000 characters (one long command line hung in job 00156).
    await sh(`pkill -x ${name}; rm -f ${logFile} /data/local/tmp/${name}.b64; true`);
    for (let k = 0; k < b64.length; k += 2000) await sh(`echo -n '${b64.slice(k, k + 2000)}' >> /data/local/tmp/${name}.b64`);
    log(`${name}: ${(await sh(`base64 -d /data/local/tmp/${name}.b64 > /data/local/tmp/${name}.dex; ls -l /data/local/tmp/${name}.dex`)).trim()}`);
    // As job 00142 started its listener (nohup, all streams to the log); the
    // sleep holds the watcher's stdin open (RotationTurn exits when it closes).
    await sh(`CLASSPATH=/data/local/tmp/${name}.dex nohup sh -c 'sleep 999999 | app_process / --nice-name=${name} ${cls}' > ${logFile} 2>&1 &`);
    log(`${name}: started`);
  };
  if (MODES.includes('shown') || MODES.includes('both')) {
    await startDex('VETRO_PROBE_SHOWN_DEX', 'vetro-shown', 'RotationShown', SHOWN_LOG);
    if (MODES.includes('both')) await startDex('VETRO_PROBE_TURN_DEX', 'vetro-turn', 'RotationTurn', TURN_LOG);
    await sleep(30_000);
    result.shownStart = (await sh(`cat ${SHOWN_LOG} ${MODES.includes('both') ? TURN_LOG : ''}; for n in vetro-shown vetro-turn; do p=$(pidof $n) && echo "$n ticks $(cut -d' ' -f14,15 /proc/$p/stat)"; done`)).trim();
    log(`listeners started: ${result.shownStart.replace(/\n/g, ' | ')}`);
  }
  for (const mode of MODES) {
  // group: the transitions group on all along; ondemand (shape a): off, turned
  // on right after the rotation, off after the window; query (shape b): the
  // group on as the ground truth, and the query polled in the guest after the
  // rotation every 250 ms of guest time (40 times).
  await sh(`cmd window logging ${mode === 'ondemand' ? 'disable-text' : 'enable-text'} WM_DEBUG_WINDOW_TRANSITIONS >/dev/null 2>&1`);
  for (let i = 1; i <= TURNS; i++) {
    for (const target of [1, 0]) {
      const name = `${mode}-turn${i}-to${target}`;
      await ev('window.__probeStart()');
      await sleep(1000);
      const u0 = await uptime();
      const sentReal = Date.now();
      const lock = target ? 'wm fixed-to-user-rotation enabled; wm user-rotation lock 1' : 'wm user-rotation lock 0';
      const cmdOut = await sh(mode === 'ondemand' ? `${lock}; ${MARK('sent')}; cmd window logging enable-text WM_DEBUG_WINDOW_TRANSITIONS >/dev/null 2>&1; ${MARK('enabled')}`
        : mode === 'query' ? `${lock}; ${MARK('sent')}; i=0; while [ $i -lt 40 ]; do ${MARK('q')}; ${QUERY} 2>&1 | head -n 40; ${MARK('e')}; sleep 0.25; i=$((i + 1)); done`
          : `${lock}; ${MARK('sent')}`);
      const doneReal = Date.now();
      await sleep(15_000);
      const samples = await ev('window.__probeStop()');
      if (mode === 'ondemand') await sh('cmd window logging disable-text WM_DEBUG_WINDOW_TRANSITIONS >/dev/null 2>&1');
      const u1 = await uptime();
      // The guest's lines in the window, with uptime timestamps.
      // Every line of the window, monotonic seconds (this logcat has no `-v uptime`: jobs 00119 and 00125 read no line).
      const raw = (await sh('logcat -d -v monotonic -t 3000')).split('\n');
      if (!result.rawFormat) result.rawFormat = raw.slice(-5);
      const upOf = (l) => Number(/^\s*\[?\s*(\d+\.\d+)/.exec(l)?.[1] ?? /\b(\d+\.\d{3})\b/.exec(l)?.[1]);
      const lines = raw.filter((l) => /rotation changed to|[Tt]ransition|[Ff]reez|frozen/.test(l))
        .filter((l) => !(upOf(l) < u0.up - 0.5)).slice(-150);
      const toReal = (up) => u0.real + ((up - u0.up) / (u1.up - u0.up)) * (u1.real - u0.real);
      const parsed = lines.map((l) => {
        const up = upOf(l);
        return { up, real: Number.isFinite(up) ? Math.round(toReal(up)) : null, line: l.trim().slice(0, 220) };
      });
      const rot = parsed.find((p) => /rotation changed to/.test(p.line)) ?? null;
      const finishes = parsed.filter((p) => /[Ff]inish(ed)? [Tt]ransition|onTransitionFinished|finishTransition|Transition.*finished/.test(p.line));
      // The new orientation's picture: closer to the settled last sample than to the first.
      const first = samples[0]?.grey;
      const last = samples.at(-1)?.grey;
      const cls = samples.map((s) => ({ real: s.real, guest: s.guest, frames: s.frames, toOld: +corr(s.grey, first).toFixed(3), toNew: +corr(s.grey, last).toFixed(3) }));
      const firstNew = cls.find((s) => s.toNew > s.toOld && s.toNew > 0.9) ?? null;
      const finish = rot ? finishes.find((f) => f.up >= rot.up) ?? null : finishes[0] ?? null;
      // The JPEGs nearest the finish line and 250 ms after it.
      const nearest = (t) => samples.reduce((b, s) => (Math.abs(s.real - t) < Math.abs(b.real - t) ? s : b), samples[0]);
      const shots = {};
      if (finish?.real) {
        for (const [k, t] of [['finish', finish.real], ['finish+250', finish.real + 250]]) {
          const s = nearest(t);
          writeFileSync(join(out, `${PROFILE}-${name}-${k}.jpg`), Buffer.from(s.jpg.split(',')[1], 'base64'));
          shots[k] = { sampleReal: s.real, offMs: s.real - t };
        }
      }
      const firstNewSample = firstNew ? samples.find((s) => s.real === firstNew.real) : null;
      if (firstNewSample) writeFileSync(join(out, `${PROFILE}-${name}-first-new.jpg`), Buffer.from(firstNewSample.jpg.split(',')[1], 'base64'));
      const marks = (n) => [...cmdOut.matchAll(new RegExp(`@${n} (\\S+)`, 'g'))].map((m) => Number(m[1]));
      // Shape b: each query's guest time and output, kept raw for the analysis.
      const polls = mode === 'query' ? cmdOut.split(/@q /).slice(1).map((chunk) => {
        const q = Number(chunk.split(/\s/)[0]);
        const e = Number(/@e (\S+)/.exec(chunk)?.[1]);
        return { up: q, guestMs: Math.round((e - q) * 1000), out: chunk.replace(/^\S+\n/, '').replace(/@e \S+[\s\S]*$/, '').trim().slice(0, 600) };
      }) : null;
      // Upright after the finish: the first sample at or after it against the settled picture (the content check's 0.7).
      const afterFinish = finish?.real ? cls.find((c) => c.real >= finish.real) ?? null : null;
      // shown: the listener's lines since the turn (uptime ms), the first display change after the rotation.
      let shownLines = null;
      let displayAfter = null;
      let turnLines = null;
      let turnShown = null;
      /** The content check at an uptime: the first sample at or after it and 250 ms later, against the settled picture. */
      // Guest uptime to the samples: by the machine's guest seconds (uptime -
      // guest, from u0 and u1), not a straight line on the real clock (the
      // guest's pace changes within a turn: job 00159).
      const offset = (u0.up - u0.guest + u1.up - u1.guest) / 2;
      const uprightAt = (up) => {
        const first = cls.find((x) => x.guest !== null && x.guest + offset >= up);
        if (!first) return null;
        const at = (t) => { const c = cls.find((x) => x.real >= t); return c ? { afterMs: Math.round(c.real - t), toSettled: c.toNew, upright: c.toNew >= 0.7 } : null; };
        return { offsetSpreadS: +Math.abs((u0.up - u0.guest) - (u1.up - u1.guest)).toFixed(2), at: at(first.real), plus250: at(first.real + 250) };
      };
      if (mode === 'both') {
        turnLines = (await sh(`cat ${TURN_LOG}`)).split('\n').filter(Boolean).map((l) => ({ line: l, up: Number(l.split(' ').at(-1)) / 1000 })).filter((l) => l.up >= u0.up - 0.5);
        const r = turnLines.find((l) => /^rotation /.test(l.line));
        const sh2 = r ? turnLines.find((l) => /^shown /.test(l.line) && l.up >= r.up) : null;
        turnShown = r && sh2 ? { rotationUp: r.up, shownUp: sh2.up, guestMs: Math.round((sh2.up - r.up) * 1000), line: sh2.line, check: uprightAt(sh2.up), calls: turnLines.find((l) => /^calls /.test(l.line) && l.up >= sh2.up)?.line ?? null } : { missed: true, lines: turnLines.map((l) => l.line) };
      }
      if (mode === 'shown' || mode === 'both') {
        shownLines = (await sh(`cat ${SHOWN_LOG}`)).split('\n').filter(Boolean).map((l) => ({ line: l, up: Number(l.split(' ').at(-1)) / 1000 })).filter((l) => l.up >= u0.up - 0.5);
        const r = shownLines.find((l) => /^rotation /.test(l.line));
        const d = r ? shownLines.find((l) => /^display /.test(l.line) && l.up >= r.up) : null;
        displayAfter = r && d ? { rotationUp: r.up, displayUp: d.up, guestMs: Math.round((d.up - r.up) * 1000), vsFinishGuestMs: finish ? Math.round((d.up - finish.up) * 1000) : null, line: d.line,
          check: uprightAt(d.up) } : null;
        if (turnShown?.shownUp && displayAfter) turnShown.vsAlwaysOnGuestMs = Math.round((turnShown.shownUp - displayAfter.displayUp) * 1000);
      }
      const t = {
        mode, shownLines, displayAfter, turnLines, turnShown, sent: marks('sent')[0] ?? null, enabled: marks('enabled')[0] ?? null, polls,
        enabledBeforeFinish: mode === 'ondemand' && finish ? { enableGuestMs: Math.round((marks('enabled')[0] - marks('sent')[0]) * 1000), finishAfterEnabledGuestMs: Math.round((finish.up - marks('enabled')[0]) * 1000) } : null,
        uprightAfterFinish: afterFinish ? { real: afterFinish.real, afterFinishMs: afterFinish.real - finish.real, toSettled: afterFinish.toNew, upright: afterFinish.toNew >= 0.7 } : null,
        name, target, sentReal, doneReal, u0, u1, guestPerReal: +((u1.up - u0.up) / ((u1.real - u0.real) / 1000)).toFixed(3),
        rot, finishes, lines: parsed,
        finishAfterRot: rot && finish ? { guestMs: Math.round((finish.up - rot.up) * 1000), realMs: finish.real - rot.real } : null,
        firstNewFrame: firstNew ? { real: firstNew.real, afterRotRealMs: rot ? firstNew.real - rot.real : null, afterFinishRealMs: finish ? firstNew.real - finish.real : null } : null,
        shots, samples: cls,
      };
      result.turns.push(t);
      save();
      log(`${PROFILE} ${name}: rotation line ${rot ? `${rot.up.toFixed(3)}` : 'none'}; finish ${finish ? `${finish.up.toFixed(3)} (+${t.finishAfterRot?.guestMs} guest ms, +${t.finishAfterRot?.realMs} real ms)` : 'none'}; first new-orientation picture ${firstNew ? `+${t.firstNewFrame.afterRotRealMs} ms after the rotation line, ${t.firstNewFrame.afterFinishRealMs ?? '-'} ms after the finish` : 'none'}; guest/real ${t.guestPerReal}`);
      if (mode === 'shown' || mode === 'both') log(`    always-on: ${JSON.stringify(displayAfter)}`);
      if (mode === 'both') log(`    on-demand: ${JSON.stringify(turnShown)}`);
      log(`    ${mode}: enable ${JSON.stringify(t.enabledBeforeFinish)}; upright after the finish ${JSON.stringify(t.uprightAfterFinish)}; ${polls ? `${polls.length} polls, ${polls.map((p) => p.guestMs).join('/')} guest ms` : ''}`);
      for (const p of parsed.slice(0, QUICK ? 60 : 12)) log(`    ${p.line}`);
      if (QUICK) log(`    raw format: ${JSON.stringify(result.rawFormat)}; samples ${cls.length}, frames ${cls[0]?.frames}..${cls.at(-1)?.frames}`);
      await sleep(3000);
    }
  }
  }
  await sh('wm fixed-to-user-rotation default; wm user-rotation lock 0');
  if (MODES.includes('shown') || MODES.includes('both')) {
    result.shownEnd = (await sh(`cat /proc/uptime; for n in vetro-shown vetro-turn; do p=$(pidof $n) && echo "$n ticks $(cut -d' ' -f14,15 /proc/$p/stat) $(grep -E '^Pss:' /proc/$p/smaps_rollup)"; done; pkill -x vetro-shown; pkill -x vetro-turn; true`)).trim();
    log(`listeners at the end: ${result.shownEnd.replace(/\n/g, ' | ')}`);
  }

  if (process.env.VETRO_PROBE_COST === '1') {
    // The running cost of three sources, one after the other: the page's log
    // source (ROTATION_LOG), the on-demand watcher (RotationTurn), the
    // always-on listener (RotationShown); for each, COST_MIN minutes idle at
    // Home, then COST_MIN minutes with Settings opened and closed every 30 s:
    // clock ticks of the source's process, system_server and surfaceflinger,
    // and the source's PSS.
    const COST_MIN = Number(process.env.VETRO_PROBE_COST_MIN ?? 4);
    const pidOf = { log: "for p in $(pidof logcat); do grep -q 'rotation changed to' /proc/$p/cmdline 2>/dev/null && echo $p; done", turn: 'pidof vetro-turn', shown: 'pidof vetro-shown' };
    const snap = async (src) => {
      const o = await sh(`cat /proc/uptime; s=$(${pidOf[src]}); for p in $s; do echo "pid $p source $(cut -d' ' -f14,15 /proc/$p/stat)"; done; for n in system_server surfaceflinger; do for p in $(pidof $n); do echo "pid $p $n $(cut -d' ' -f14,15 /proc/$p/stat)"; done; done; for p in $s; do grep -E '^Pss:' /proc/$p/smaps_rollup; done`);
      const procs = {};
      for (const m of o.matchAll(/^pid (\d+) (\S+) (\d+) (\d+)$/gm)) procs[m[1]] = { kind: m[2], ticks: Number(m[3]) + Number(m[4]) };
      return { up: Number(/^(\d+\.\d+) /m.exec(o)?.[1]), procs, pssKiB: [...o.matchAll(/^Pss:\s+(\d+)/gm)].reduce((n, m) => n + Number(m[1]), 0) };
    };
    const delta = (a, b) => {
      const d = { guestS: +(b.up - a.up).toFixed(1), source: 0, system_server: 0, surfaceflinger: 0 };
      for (const [pid, p] of Object.entries(b.procs)) d[p.kind] += p.ticks - (a.procs[pid]?.ticks ?? 0);
      return d;
    };
    result.cost = {};
    await sh('pkill -x vetro-shown; pkill -x vetro-turn; input keyevent KEYCODE_HOME; true');
    for (const src of ['log', 'turn', 'shown']) {
      if (src === 'log') await sh(`sh -c '${ROTATION_LOG.replace(/'/g, "'\\''")}' < /dev/null > /dev/null 2>&1 & true`);
      if (src === 'turn') await startDex('VETRO_PROBE_TURN_DEX', 'vetro-turn', 'RotationTurn', TURN_LOG);
      if (src === 'shown') await startDex('VETRO_PROBE_SHOWN_DEX', 'vetro-shown', 'RotationShown', SHOWN_LOG);
      await sleep(30_000);
      const a = await snap(src);
      await sleep(COST_MIN * 60_000);
      const b = await snap(src);
      const tEnd = Date.now() + COST_MIN * 60_000;
      let opened = 0;
      while (Date.now() < tEnd) {
        await sh('am start -W -n com.android.settings/.Settings >/dev/null');
        await sleep(10_000);
        await sh('input keyevent KEYCODE_HOME');
        opened++;
        await sleep(Math.max(0, Math.min(20_000, tEnd - Date.now())));
      }
      const c = await snap(src);
      result.cost[src] = { idle: delta(a, b), apps: { opened, ...delta(b, c) }, pssKiB: c.pssKiB };
      log(`cost of ${src}: ${JSON.stringify(result.cost[src])}`);
      save();
      await sh(`for p in $(${pidOf[src]}); do kill $p; done; true`);
    }
  }
} catch (e) {
  log(`FAIL ${e.stack ?? e}`);
  code = 1;
} finally {
  save();
  await closeChrome(proc, cdp, profileDir);
}
process.exit(code);
