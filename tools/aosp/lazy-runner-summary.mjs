#!/usr/bin/env node
// The table of a tools/aosp/lazy-runner.sh folder (ADR 0105): per variant,
// every visit and the median, in seconds:
//
//   node tools/aosp/lazy-runner-summary.mjs OUT [--json]
//
// shown: page opened to the phone's first frame; adb: page opened to adb
// ready; first: the first action (tap to its outcome: live-path's drawer and
// Settings, or first-half-minute's first app settled); path: page opened to
// the short path's end; waits: the lazy restore's waits for a piece of RAM
// (count, total s, longest ms) in all and during the first action; ram: the
// RAM complete (s from the restore's start). A visit that failed is shown
// with its error and left out of the medians.

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const dir = process.argv[2];
if (!dir) {
  console.error('usage: lazy-runner-summary.mjs OUT [--json]');
  process.exit(2);
}
const num = (x) => (typeof x === 'number' && Number.isFinite(x) ? x : null);
const visits = [];
for (const e of readdirSync(dir).sort()) {
  const m = /^(.+)-r(\d+)(\.json)?$/.exec(e);
  if (!m) continue;
  const file = m[3] ? join(dir, e) : join(dir, e, 'measurements-first.json');
  if (!existsSync(file)) continue;
  let r;
  try {
    r = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    continue;
  }
  const v = { name: m[1], round: Number(m[2]) };
  const lz = r.lazy ?? null;
  if (m[3]) {
    // first-half-minute.mjs
    v.shown = num(r.shownS);
    v.adb = num(r.adbReadyS);
    const s0 = r.steps?.[0];
    v.first = num(s0?.settledS);
    // From the page opening: to the tap's first answer on the screen, and to the outcome.
    v.answer = v.shown !== null && num(s0?.firstChangeS) !== null ? v.shown + s0.fromShownS + s0.firstChangeS : null;
    v.outcome = v.shown !== null && v.first !== null ? v.shown + s0.fromShownS + v.first : null;
    v.firstWait = null;
    v.steps = (r.steps ?? []).map((s) => `${s.kind} ${s.settledS ?? 'x'}`).join(', ');
    v.error = r.error ?? s0?.error ?? (r.stopped ? `stopped: ${JSON.stringify(r.stopped)}` : null);
  } else {
    v.shown = num(r.firstFrameAtS);
    v.adb = num(r.adbAtS) ?? (r.first?.adbReady && v.shown !== null ? v.shown + r.first.adbReady.fromShownS : null);
    v.path = num(r.pathAtS);
    const drawer = r.actions?.find((a) => /drawer/.test(a.name));
    const settings = r.actions?.find((a) => /Settings/.test(a.name));
    const outcome = (a) => (a ? num(a.doneMs ?? a.settledMs) : null);
    v.drawer = outcome(drawer) !== null ? outcome(drawer) / 1000 : null;
    v.settings = outcome(settings) !== null ? outcome(settings) / 1000 : null;
    v.first = num(r.first?.totalS) ?? (r.first ? null : v.drawer);
    // --first-action: the drawer is the first answer; page open to it.
    const off = r.first?.tap?.afterShownS ?? null;
    v.answer = v.shown !== null && off !== null && v.drawer !== null ? v.shown + off + v.drawer : null;
    v.outcome = v.shown !== null && off !== null && v.first !== null ? v.shown + off + v.first : v.answer;
    const acts = r.first ? r.actions ?? [] : drawer ? [drawer] : [];
    v.firstWait = acts.length && acts.every((a) => a.lazyWaits !== null && a.lazyWaits !== undefined)
      ? { n: acts.reduce((k, a) => k + a.lazyWaits, 0), s: acts.reduce((k, a) => k + a.lazyWaitS, 0) } : null;
    v.error = r.error ?? (r.first?.lost?.length ? `lost: ${r.first.lost.join(', ')}` : null);
  }
  v.lazy = lz ? { waits: lz.waits, waitS: lz.waitMs / 1000, maxMs: lz.maxWaitMs, ramS: lz.ramDoneMs ? lz.ramDoneMs / 1000 : null, completeS: lz.completeMs ? lz.completeMs / 1000 : null, trace: lz.trace?.length ?? null, mode: lz.mode } : null;
  visits.push(v);
}
if (process.argv.includes('--json')) {
  console.log(JSON.stringify(visits, null, 1));
  process.exit(0);
}
const med = (xs) => {
  const a = xs.filter((x) => x !== null).sort((p, q) => p - q);
  if (!a.length) return null;
  return a.length % 2 ? a[(a.length - 1) / 2] : (a[a.length / 2 - 1] + a[a.length / 2]) / 2;
};
const f = (x, d = 1) => (x === null || x === undefined ? '-' : x.toFixed(d));
const names = [...new Set(visits.map((v) => v.name))];
for (const n of names) {
  const vs = visits.filter((v) => v.name === n);
  console.log(`== ${n}`);
  for (const v of vs) {
    const l = v.lazy ? ` | waits ${v.lazy.waits} ${f(v.lazy.waitS)} s max ${f(v.lazy.maxMs, 0)} ms, ram ${f(v.lazy.ramS)} s${v.lazy.trace ? `, trace ${v.lazy.trace}` : ''}` : '';
    const fw = v.firstWait ? ` (first action waited ${v.firstWait.n}, ${f(v.firstWait.s)} s)` : '';
    console.log(`r${v.round}: open->answer ${f(v.answer)} open->outcome ${f(v.outcome)} | shown ${f(v.shown)} adb ${f(v.adb)} first ${f(v.first)}${fw}${v.drawer !== undefined ? ` [drawer ${f(v.drawer)} settings ${f(v.settings)}]` : ''}${v.path !== undefined ? ` path ${f(v.path)}` : ''}${v.steps ? ` [${v.steps}]` : ''}${l}${v.error ? ` ERROR ${String(v.error).slice(0, 160)}` : ''}`);
  }
  const ok = vs.filter((v) => !v.error);
  console.log(`median of ${ok.length}: shown ${f(med(ok.map((v) => v.shown)))} adb ${f(med(ok.map((v) => v.adb)))} first ${f(med(ok.map((v) => v.first)))} path ${f(med(ok.map((v) => v.path ?? null)))}`
    + ` | page open to the first answer ${f(med(vs.map((v) => v.answer ?? null)))}, to the first outcome ${f(med(vs.map((v) => v.outcome ?? null)))} (all ${vs.length} visits)`);
}
