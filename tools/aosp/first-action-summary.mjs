#!/usr/bin/env node
// The first action right after the phone shows against the same action 60 s
// later (tools/aosp/first-action.sh, live-path.mjs --first-action): one
// table per action, the median of the rounds and every round's value.
//
//   node tools/aosp/first-action-summary.mjs OUT [--json]
//
// OUT holds r<round>-<action>-<at>/measurements-first.json.

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

/** Median of the numbers in `xs` (nulls left out), or null. */
export function median(xs) {
  const v = xs.filter((x) => typeof x === 'number' && Number.isFinite(x)).sort((a, b) => a - b);
  if (!v.length) return null;
  const m = v.length >> 1;
  return v.length % 2 ? v[m] : (v[m - 1] + v[m]) / 2;
}

/**
 * Self time by kind over every Worker of a --first-profile profile, as
 * shares of the busy (non-idle) time: translated code (the JIT's modules),
 * the interpreter and the rest of the machine (vetro_cpu, vetro_mmu),
 * compiling (the JIT's translator and V8's WebAssembly compilation), the
 * rest; and the idle share of all the time.
 */
export function profileShares(profile) {
  if (!profile?.workers?.length) return null;
  const sum = {};
  for (const w of profile.workers) for (const [k, ms] of Object.entries(w.categories)) sum[k] = (sum[k] ?? 0) + ms;
  const all = Object.values(sum).reduce((a, b) => a + b, 0);
  const idle = sum.idle ?? 0;
  const busy = all - idle;
  if (busy <= 0) return { idle: 1, translated: null, interpreter: null, compile: null, other: null, busyS: 0 };
  const pick = (re) => Object.entries(sum).filter(([k]) => re.test(k)).reduce((a, [, v]) => a + v, 0);
  const translated = pick(/^JIT modules/);
  const interpreter = pick(/^vetro-wasm: vetro_(cpu|mmu)$/);
  const compile = pick(/^vetro-wasm: vetro_jit$|^WebAssembly compilation|^browser: (compile|Compile)/);
  const r = (x) => +(x / busy).toFixed(3);
  return { idle: +(idle / all).toFixed(3), translated: r(translated), interpreter: r(interpreter), compile: r(compile), other: r(busy - translated - interpreter - compile), busyS: +(busy / 1000).toFixed(1) };
}

/**
 * When the restored phone's own work ended: the first moment after the phone
 * showed from which the guest stays within 0.5 s of the real clock for 5 s
 * (seconds from the phone showing), or null.
 */
export function busyUntil(timeline) {
  const tl = timeline.filter((e) => typeof e.fromShownS === 'number' && e.fromShownS >= 0 && typeof e.ahead === 'number');
  for (let i = 0; i < tl.length; i++) {
    if (tl[i].ahead < -500) continue;
    const run = tl.filter((e) => e.fromShownS >= tl[i].fromShownS && e.fromShownS <= tl[i].fromShownS + 5);
    if (run.length >= 3 && run.at(-1).fromShownS >= tl[i].fromShownS + 4 && run.every((e) => e.ahead >= -500)) return tl[i].fromShownS;
  }
  return null;
}

/**
 * One visit's numbers from its measurements: the action's time from the tap
 * to the last step settled, each step's first frame and settle, and over
 * that window (the 1 s timeline): the disk wait and MiB fetched, the JIT's
 * compile time and modules (core 0's), the lowest guest time ahead of the
 * real clock; at the tap: cores online, guest ahead, host load; when adb
 * and the cores came online; the Workers' profile shares.
 */
export function visit(m) {
  const f = m.first ?? {};
  const end = f.totalS ?? null;
  const tl = (f.timeline ?? []).filter((e) => e.fromTapS !== null && e.fromTapS !== undefined);
  const before = tl.filter((e) => e.fromTapS <= 0).at(-1) ?? tl[0] ?? null;
  const inside = tl.filter((e) => e.fromTapS > 0 && (end === null || e.fromTapS <= end + 0.6));
  const last = inside.at(-1) ?? null;
  const d = (k) => (before && last && before[k] !== null && last[k] !== null ? last[k] - before[k] : null);
  const steps = (m.actions ?? []).map((a) => ({ name: a.name, frameMs: a.frameMs ?? null, settledMs: a.settledMs ?? null }));
  return {
    totalS: end,
    steps,
    installS: m.install ? m.install.ms / 1000 : null,
    diskWaitS: d('waitMs') === null ? null : d('waitMs') / 1000,
    httpMiB: d('httpMiB'),
    compileS: d('compileMs') === null ? null : d('compileMs') / 1000,
    modules: d('modules'),
    guestS: d('guest'),
    minAheadMs: inside.length ? Math.min(...inside.map((e) => e.ahead)) : null,
    tapAfterShownS: f.tap?.afterShownS ?? null,
    tapCores: f.tap?.coresOnline ?? '0',
    coresVia: f.coresVia ?? null,
    lost: f.lost ?? (m.actions ?? []).filter((a) => a.doneMs === null && /drawer|Settings/.test(a.name ?? '')).map((a) => a.name),
    tapAheadMs: f.tap?.aheadMs ?? null,
    tapAdb: f.tap?.adb ?? null,
    hostLoad: f.tap?.hostLoad?.[0] ?? null,
    hostBusy: f.hostBusy ?? null,
    adbFromShownS: f.adbReady?.fromShownS ?? null,
    coresFromShownS: f.coresOnline?.fromShownS ?? null,
    coresFromTapS: f.coresOnline?.fromTapS ?? null,
    restoreShellS: f.restoreShell?.ms != null ? f.restoreShell.ms / 1000 : null,
    restoreGuestS: f.restoreShell?.guestS ?? null,
    inputHeldMs: f.inputHold?.ms ?? null,
    clockDoneS: f.clockDone?.fromShownS ?? null,
    // The disk in the first minute after the phone showed: MiB fetched (the list's included), blocks the list cached, the guest's waits behind it.
    mib60: (f.timeline ?? []).filter((e) => e.fromShownS !== undefined && e.fromShownS <= 60).at(-1)?.httpMiB ?? null,
    prefetched60: (f.timeline ?? []).filter((e) => e.fromShownS !== undefined && e.fromShownS <= 60).at(-1)?.prefetched ?? null,
    prefetchWaitS: ((f.timeline ?? []).at(-1)?.prefetchWaitMs ?? 0) / 1000,
    busyUntilS: busyUntil(f.timeline ?? []),
    shares: profileShares(f.profile),
    error: m.error ?? null,
  };
}

/**
 * The visits under `out`, by action and delay: { action: { at: [visit...] } }.
 * A job of variants (first-action.sh run once per variant and round into
 * OUT/<variant>-<round>/): { '<action> at +<delay>': { variant: [visit...] } }.
 */
export function collect(out) {
  const by = {};
  // One visit per folder (OUT/<name>/measurements-first.json): the folder is the variant.
  const flat = readdirSync(out).filter((n) => !/^r\d+-/.test(n) && existsSync(join(out, n, 'measurements-first.json')));
  if (flat.length) {
    for (const name of flat.sort()) {
      const m = JSON.parse(readFileSync(join(out, name, 'measurements-first.json'), 'utf8'));
      ((by[`${m.first?.action} at ${m.first?.at}`] ??= {})[name] ??= []).push({ round: 1, ...visit(m) });
    }
    return by;
  }
  const variants = readdirSync(out).filter((n) => /^[\w.-]+-\d+$/.test(n) && !/^r\d+-/.test(n));
  if (variants.length) {
    for (const name of variants.sort()) {
      const [, variant, round] = /^(.*)-(\d+)$/.exec(name);
      for (const [action, ats] of Object.entries(collect(join(out, name)))) {
        for (const [at, vs] of Object.entries(ats)) for (const v of vs) ((by[`${action} at ${at}`] ??= {})[variant] ??= []).push({ ...v, round: Number(round) });
      }
    }
    return by;
  }
  for (const name of readdirSync(out).sort()) {
    const r = /^r(\d+)-(\w+)-(\d+|cores)$/.exec(name);
    const file = join(out, name, 'measurements-first.json');
    if (!r || !existsSync(file)) continue;
    const v = { round: Number(r[1]), ...visit(JSON.parse(readFileSync(file, 'utf8'))) };
    ((by[r[2]] ??= {})[r[3]] ??= []).push(v);
  }
  return by;
}

const ROWS = [
  ['action, tap to settled (s)', (v) => v.totalS],
  ['  install (s)', (v) => v.installS],
  ['  first step: first frame (ms)', (v) => v.steps[0]?.frameMs],
  ['  last step: first frame (ms)', (v) => v.steps.at(-1)?.frameMs],
  ['  last step: settled (ms)', (v) => v.steps.at(-1)?.settledMs],
  ['disk wait in it (s)', (v) => v.diskWaitS],
  ['fetched in it (MiB)', (v) => v.httpMiB],
  ['JIT compile, core 0 (s)', (v) => v.compileS],
  ['JIT modules, core 0', (v) => v.modules],
  ['guest time in it (s)', (v) => v.guestS],
  ['busy: translated code', (v) => v.shares?.translated],
  ['busy: interpreter', (v) => v.shares?.interpreter],
  ['busy: compiling', (v) => v.shares?.compile],
  ['busy: other', (v) => v.shares?.other],
  ['Workers idle', (v) => v.shares?.idle],
  ['tap after the phone showed (s)', (v) => v.tapAfterShownS],
  ['guest ahead of clock at tap (ms)', (v) => v.tapAheadMs],
  ['lowest guest ahead in it (ms)', (v) => v.minAheadMs],
  ['adb ready after showing (s)', (v) => v.adbFromShownS],
  ['cores 1-3 online after showing (s)', (v) => v.coresFromShownS],
  ['cores 1-3 online after the tap (s)', (v) => v.coresFromTapS],
  ['clock+zone+tuning shell, wall (s)', (v) => v.restoreShellS],
  ['  guest s: clock', (v) => v.restoreGuestS?.clock],
  ['  guest s: zone', (v) => v.restoreGuestS?.zone],
  ['  guest s: tuning', (v) => v.restoreGuestS?.tuning],
  ['first input held (ms)', (v) => v.inputHeldMs],
  ['guest clock right after showing (s)', (v) => v.clockDoneS],
  ['MiB fetched in the first minute', (v) => v.mib60],
  ['  blocks prefetched by then', (v) => v.prefetched60],
  ['guest waits behind the prefetch (s)', (v) => v.prefetchWaitS],
  ['phone busy until, after showing (s)', (v) => v.busyUntilS],
  ['host load (1 min) at tap', (v) => v.hostLoad],
  ['host busy in it', (v) => v.hostBusy],
];

const fmt = (x) => (x === null || x === undefined ? '-' : typeof x === 'number' ? (Math.abs(x) >= 100 ? x.toFixed(0) : Math.abs(x) >= 10 ? x.toFixed(1) : x.toFixed(2)) : String(x));

/** The tables as text: per action, a row per metric, the median of each delay and every round. */
export function table(by) {
  const lines = [];
  for (const [action, ats] of Object.entries(by)) {
    const num = (a) => (a === 'cores' ? 30 : Number(a));
    const delays = Object.keys(ats).every((a) => Number.isFinite(num(a))) ? Object.keys(ats).sort((a, b) => num(a) - num(b)) : Object.keys(ats);
    lines.push(`## ${action}`, `| metric | ${delays.map((a) => `${a === 'cores' ? 'cores online' : Number.isFinite(Number(a)) ? `+${a} s` : a} (median) | rounds`).join(' | ')} |`, `|---|${delays.map(() => '---|---').join('|')}|`);
    for (const [label, get] of ROWS) {
      const cells = delays.map((a) => {
        const vs = ats[a].map(get);
        return `${fmt(median(vs))} | ${vs.map(fmt).join(' / ')}`;
      });
      lines.push(`| ${label} | ${cells.join(' | ')} |`);
    }
    const tapCores = delays.map((a) => `${a}: ${ats[a].map((v) => v.tapCores).join(' / ')}`).join('; ');
    // A lost action (its outcome never came) is counted apart, never as a slow one.
    lines.push(`lost actions (outcome never on the screen): ${delays.map((a) => `${a}: ${ats[a].filter((v) => v.lost.length).length} of ${ats[a].length}`).join('; ')}`);
    lines.push(`cores online at the tap: ${tapCores}`);
    lines.push(`cores came up via: ${delays.map((a) => `${a}: ${ats[a].map((v) => v.coresVia ?? '-').join(' / ')}`).join('; ')}`);
    for (const a of delays) for (const v of ats[a]) {
      if (v.error) lines.push(`round ${v.round} ${a}: ${v.error.split('\n')[0]}`);
      if (v.lost.length) lines.push(`round ${v.round} ${a}: LOST ${v.lost.join(', ')}`);
    }
    lines.push('');
  }
  return lines.join('\n');
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const out = process.argv[2];
  if (!out) throw new Error('usage: first-action-summary.mjs OUT [--json]');
  const by = collect(out);
  console.log(process.argv.includes('--json') ? JSON.stringify(by, null, 2) : table(by));
}
