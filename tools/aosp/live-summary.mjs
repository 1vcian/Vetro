#!/usr/bin/env node
// A compact text summary of a tools/aosp/live-path.mjs run, for CI notices
// (a notice is the only part of a run that can be read without signing in).
//
//   node tools/aosp/live-summary.mjs measurements-first.json [actions|profiles|brief|path|guest|guestlog]
//
// actions: one line per action (press to first frame, to the screen changed,
// to the awaited outcome, to settled; guest MIPS; guest seconds in wall
// seconds), the install time, the median MIPS of the 5 s timeline and the
// error, if the run ended with one, and the snapshots saved (in the
// background or in the foreground, with the time the machine's thread spent).
// brief: one line for comparing runs: ready, adb, the JIT hint seeded (ADR
// 0063, 0064), the five actions of the path (drawer, Settings, Home, the app
// open, Home 2: press to settled) and their sum, the install, the busy MIPS
// (guest instructions per wall second over the 5 s samples where the JIT ran
// more than half of them, ADR 0063) and the JIT modules compiled.
// guest: with live-path's --guest-phases, the guest's CPU time per process
// and per thread across the install and the openings; guestlog: the guest's
// log of them.
// profiles: for each Worker CPU profile the self time by kind of code and
// the 22 functions with the most.

import { readFileSync } from 'node:fs';

const r = JSON.parse(readFileSync(process.argv[2], 'utf8'));
const what = process.argv[3] ?? 'actions';
const ms = (v) => (v === null || v === undefined ? '-' : `${(v / 1000).toFixed(1)}s`);
const num = (v, d = 1) => (v === null || v === undefined ? '-' : v.toFixed(d));

function brief() {
  const acts = r.actions ?? [];
  const pick = (re) => acts.filter((a) => re.test(a.name)).at(-1);
  const five = [/drawer/, /Settings/, /^home \((key|swipe up)\)$/, /^open (?!app)/, /^home .* 2$/].map(pick);
  const sum = five.every((a) => a?.settledMs != null) ? five.reduce((n, a) => n + a.settledMs, 0) : null;
  let steps = 0;
  let wall = 0;
  const tl = r.timeline ?? [];
  for (let i = 1; i < tl.length; i++) {
    const ds = tl[i].steps - tl[i - 1].steps;
    const dj = (tl[i].jit?.jitSteps ?? 0) - (tl[i - 1].jit?.jitSteps ?? 0);
    if (ds > 0 && dj > ds / 2) {
      steps += ds;
      wall += tl[i].wall - tl[i - 1].wall;
    }
  }
  const h = r.stats?.jitHint ?? null;
  const modules = tl.length ? tl.at(-1).jitModules : null;
  console.log(`${r.visit}${r.error ? ' ERROR' : ''}: ready ${ms(r.ready?.ms)}${r.ready?.prebuilt?.ms ? ` (download ${ms(r.ready.prebuilt.ms)})` : ''}, adb ${ms(r.adbMs)}, ` +
    `hint ${h ? `${h.seeded ?? '-'}${h.from ? ` ${h.from}` : ''}` : '-'}; ${five.map((a) => ms(a?.settledMs)).join(' + ')} = ${ms(sum)}; install ${ms(r.install?.ms)}; ` +
    `busy MIPS ${wall ? num(steps / wall / 1e6) : '-'}; ${modules ?? '-'} modules`);
}

/**
 * path: the guest's pace over the path (the five actions and the install):
 * guest seconds per wall second and guest MIPS (instructions per wall
 * second), with the setup's output (e.g. the cores online, ADR 0074).
 */
function path() {
  const acts = (r.actions ?? []).filter((a) => !/^(home tap|idle tap)/.test(a.name));
  const parts = [...acts, ...(r.install ? [{ ...r.install, wallS: r.install.ms / 1000 }] : [])].filter((a) => a.steps != null);
  const wall = parts.reduce((n, a) => n + a.wallS, 0);
  const guest = parts.reduce((n, a) => n + a.guestS, 0);
  const steps = parts.reduce((n, a) => n + a.steps, 0);
  console.log(`${r.visit}${r.error ? ' ERROR' : ''}: path ${num(wall)} wall s, ${num(guest)} guest s, ${num(guest / wall, 3)} guest s per wall s, ${num(steps / wall / 1e6)} MIPS` +
    `${r.setup ? `; setup ${ms(r.setup.ms)} at ${ms(r.setup.afterStartMs)}: ${r.setup.out.split('\n').slice(-1)[0]}` : ''}`);
}

/** Disk wait, HTTP reads and the host's JIT compile time of an action, if known. */
const costLine = (a) => `${a.diskWaitS ? `, disk wait ${num(a.diskWaitS)}s (${a.httpReads} reads)` : ''}${typeof a.jitCompileS === 'number' ? `, JIT compile ${num(a.jitCompileS)}s` : ''}`;

/** The JIT's counters of a busy action (or the install). */
function jitLines(a) {
  const j = a.jit;
  if (!j) return;
  const M = (v) => `${num((v ?? 0) / 1e6)}M`;
  const k = (v) => `${num((v ?? 0) / 1e3, 0)}k`;
  const per = (x, y) => (y ? num(x / y) : '-');
  const exits = ['exitInPage', 'exitCallOut', 'exitOut', 'exitRet', 'exitBr', 'exitBlr', 'exitLimit'].filter((e) => j[e]).map((e) => `${e.slice(4)} ${M(j[e])}`).join(', ');
  console.log(`  jit: ${M(a.steps)} instructions, ${num(100 * j.jitSteps / a.steps, 0)}% in regions; ${M(j.calls)} region calls (${per(j.jitSteps, j.calls)} instr each), ` +
    `${M(j.runs)} runs, ${M(j.resolves)} resolves, ${M(j.jcProbes)} jump cache probes, ${M(j.memoHits)} memo hits; chains ${M(j.chains)}, CHAIN returns ${M(j.chainCalls)}, dispatches ${M(j.dispatches)}`);
  console.log(`  jit: ${exits ? `NEXT exits: ${exits}; ` : ''}faults ${k(j.faults)}, svcs ${k(j.svcs)}, yields ${k(j.yields)}, stops ${k(j.stops)}; TLB fills ${k(j.tlbFills)}, host loads ${k(j.hostLds)}, host stores ${k(j.hostSts)}, ` +
    `TLB flushes ${k(j.tlbFlushes)}, epochs ${k(j.epochs)} (regs ${k(j.epochsRegs)}, tlbi ${k(j.epochsTlbi)}, code ${k(j.epochsCode)}), regime switches ${k(j.regimeSwitches)}, base switches ${k(j.baseSwitches)}; ` +
    `+${j.modules} modules, +${j.blocks} blocks, +${num((j.wasmBytes ?? 0) / 2 ** 20)} MiB wasm, ${j.reused} reused, ${j.invalidatedPages} pages invalidated, ${j.evictedModules} modules evicted`);
}

if (what === 'brief') {
  brief();
} else if (what === 'path') {
  path();
} else if (what === 'actions') {
  console.log(`url ${r.url}, ${r.visit} visit${r.error ? `, ERROR: ${String(r.error).split('\n')[0]}` : ''}`);
  if (r.setup) console.log(`setup: ${r.setup.cmd}: ${r.setup.out.replace(/\s+/g, ' ').slice(0, 300)}`);
  // The install and the actions first, one line each, the idle taps in one
  // line and the JIT's counters last: a notice is cut after 4096 characters.
  const line = (a) => `${a.name}: frame ${ms(a.frameMs)}, changed ${ms(a.changedMs)}, done ${ms(a.doneMs)}, settled ${ms(a.settledMs)}, ${num(a.mips)} MIPS, guest ${num(a.guestS)}s in ${num(a.wallS)}s${a.speed > 1 ? `, speed ×${a.speed}` : ''}${costLine(a)}`;
  if (r.install) {
    const i = r.install;
    console.log(`${i.app} installed in ${ms(i.ms)}${i.guestS !== undefined ? `: ${num(i.mips)} MIPS, guest ${num(i.guestS)}s${costLine(i)}` : ''}`);
  }
  const idle = (r.actions ?? []).filter((a) => a.name.startsWith('idle tap'));
  for (const a of r.actions ?? []) if (!idle.includes(a)) console.log(line(a));
  if (idle.length) console.log(`idle taps (${idle.length}): frame ${idle.map((a) => ms(a.frameMs)).join(' ')}, MIPS ${idle.map((a) => num(a.mips, 0)).join(' ')}`);
  const mips = (r.timeline ?? []).map((t) => t.mips).filter((v) => typeof v === 'number').sort((a, b) => a - b);
  if (mips.length) console.log(`timeline: ${mips.length} samples, MIPS median ${num(mips[mips.length >> 1])}, max ${num(mips.at(-1))}`);
  // The guest CPU speed over the session (ADR 0051): how long at each.
  const speeds = {};
  for (const t of r.timeline ?? []) speeds[t.speed ?? 1] = (speeds[t.speed ?? 1] ?? 0) + 1;
  if (Object.keys(speeds).some((k) => k !== '1')) console.log(`guest CPU speed, 5 s samples at each: ${Object.entries(speeds).map(([k, n]) => `×${k}: ${n}`).join(', ')}`);
  // The snapshots saved in the session: in the background (ADR 0046: the
  // machine's thread only starts the save and copies) or in the foreground
  // (the machine stops for the whole time).
  for (const s of r.snapshots ?? []) {
    const how = s.background
      ? `in the background: machine thread ${num(s.beginMs, 0)} ms to start + ${num(s.pumpMs, 0)} ms of copies, saver ${ms(s.writeMs)}, ${num((s.raw ?? 0) / 2 ** 20, 0)} MiB raw`
      : `in the foreground: the machine stopped for ${ms((s.saveMs ?? 0) + (s.writeMs ?? 0))}`;
    console.log(`snapshot "${s.why}": ${num((s.size ?? 0) / 2 ** 20, 0)} MiB, ${how}`);
  }
  if (r.gpu) console.log(`graphics: ${JSON.stringify(r.gpu).slice(0, 300)}`);
  // The JIT's counters for the install and the actions that keep the guest
  // busy (the others are the idle loop's).
  if (r.install?.steps > 2e8) {
    console.log(`install ${r.install.app}:`);
    jitLines(r.install);
  }
  for (const a of r.actions ?? []) {
    if (!(a.steps > 2e8 && /drawer|Settings|open |start /.test(a.name))) continue;
    console.log(`${a.name}:`);
    jitLines(a);
  }
} else if (what === 'guest' || what === 'guestlog') {
  // --guest-phases: between consecutive reads, the guest's CPU by kind
  // (/proc/stat, including processes that exited in between), the CPU
  // seconds per process (own + waited-for children; matched by pid, since a
  // kernel worker's name changes with its work) and per thread of
  // system_server, the catalog app, SurfaceFlinger and System UI, the
  // busiest first, and the kernel's swap and reclaim counters. `guestlog`:
  // the guest's log from the first read on.
  const snaps = r.guestCpu ?? [];
  const sec = (t) => (t / 100).toFixed(2);
  const byPid = (o) => new Map(Object.entries(o ?? {}).map(([k, v]) => [/\[(\d+)\]$/.exec(k)?.[1] ?? k, [k, v]]));
  if (what === 'guest') {
    for (let i = 1; i < snaps.length; i++) {
      const a = snaps[i - 1];
      const b = snaps[i];
      const rows = [];
      const before = byPid(a.procs);
      for (const [pid, [k, v]] of byPid(b.procs)) {
        const o = before.get(pid)?.[1] ?? { own: 0, kids: 0 };
        const d = v.own - o.own + v.kids - o.kids;
        if (d > 0) rows.push([d, `${k}${v.kids - o.kids ? ` (children ${sec(v.kids - o.kids)})` : ''}${before.has(pid) ? '' : ' new'}`]);
      }
      rows.sort((x, y) => y[0] - x[0]);
      const total = rows.reduce((n, [d]) => n + d, 0);
      let cpu = '';
      if (a.cpu && b.cpu) {
        const d = (k) => b.cpu[k] - a.cpu[k];
        const busy = d('user') + d('nice') + d('system') + d('irq') + d('softirq');
        cpu = `; guest CPU busy ${sec(busy)}s (user ${sec(d('user') + d('nice'))}, system ${sec(d('system'))}, irq ${sec(d('irq') + d('softirq'))}), idle ${sec(d('idle'))}s, iowait ${sec(d('iowait'))}s`;
      }
      console.log(`${a.label} -> ${b.label}: uptime ${(b.uptime - a.uptime).toFixed(1)}s${cpu}; ${sec(total)}s in live processes`);
      for (const [d, k] of rows.slice(0, 12)) console.log(`  ${sec(d)}s ${k}`);
      for (const [g, t] of Object.entries(b.threads ?? {})) {
        // The older format: system_server's threads alone, not by group.
        if (typeof t !== 'object') continue;
        const o = a.threads?.[g] ?? {};
        const th = Object.entries(t).map(([k, v]) => [v - (o[k] ?? 0), k]).filter(([d]) => d > 0).sort((x, y) => y[0] - x[0]);
        if (th.length) console.log(`  ${g}: ${th.slice(0, 8).map(([d, k]) => `${k.replace(/\[\d+\]$/, '')} ${sec(d)}`).join(', ')}`);
      }
      const vm = Object.entries(b.vmstat ?? {}).map(([k, v]) => [k, v - (a.vmstat?.[k] ?? 0)]).filter(([, v]) => v);
      if (vm.length) console.log(`  vmstat: ${vm.map(([k, v]) => `${k} ${v}`).join(', ')}`);
    }
    if (snaps.length) console.log(`(uptime at the reads: ${snaps.map((x) => `${x.label} ${x.uptime}`).join(', ')})`);
  } else {
    // Only the lines from the first read on (`logcat -v monotonic`: the
    // first field is the guest's uptime), shortened.
    const from = snaps[0]?.uptime ?? -Infinity;
    for (const l of r.guestLog ?? []) {
      const t = Number(l.trim().split(/\s+/)[0]);
      if (!(t >= from)) continue;
      console.log(l.replace(/^\s*(\S+)\s+(\d+)\s+(\d+)\s+/, '$1 $2/$3 ').slice(0, 160));
    }
  }
} else {
  // Rust symbols (v0 mangling) are long: their identifiers are enough here.
  // Outside an identifier, `s…_` (a disambiguator) and `B…_` (a back
  // reference) are skipped; an identifier is its length, then its characters.
  const idents = (sym) => {
    const out = [];
    for (let i = 2; i < sym.length;) {
      const c = sym[i];
      if (c === 's' || c === 'B') {
        const j = sym.indexOf('_', i);
        if (j < 0) break;
        i = j + 1;
      } else if (c >= '0' && c <= '9') {
        let j = i;
        while (sym[j] >= '0' && sym[j] <= '9') j++;
        const n = Number(sym.slice(i, j));
        if (sym[j] === '_') j++;
        out.push(sym.slice(j, j + n));
        i = j + n;
      } else i++;
    }
    return out;
  };
  const short = (fn) => {
    const [sym, where] = fn.split(' ');
    if (!sym.startsWith('_R') || !where?.startsWith('vetro_wasm')) return fn;
    const ids = idents(sym);
    return ids.length > 6 ? `${ids.slice(0, 6).join('::')}::…::${ids.at(-1)}` : ids.join('::');
  };
  for (const [k, p] of Object.entries(r)) {
    if (!k.startsWith('profile_')) continue;
    console.log(`${k.slice(8)} (${p.secs}s, guest ${num(p.guestS)}s):`);
    for (const c of (p.categories ?? []).slice(0, 12)) console.log(`  ${c.pct}% ${c.category}`);
    console.log('  top functions:');
    for (const t of p.top.slice(0, 22)) console.log(`    ${t.pct}% ${short(t.fn)}`);
  }
}
