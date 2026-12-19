#!/usr/bin/env node
// The order of first use of a ready-made phone's RAM for the lazy restore
// (ADR 0105), shipped with the site (web/app/prefetch/, SITE_LAZY_ORDERS),
// from the pieces traced first visits waited for (`?lazy=1&lazybg=0`,
// `stats.lazy.trace`: tools/aosp/lazy-runner.sh's trace jobs):
//
//   node tools/aosp/lazy-order.mjs --side=FILE|URL --out=FILE [--window=N] [--gap=G] TRACE...
//   node tools/aosp/lazy-order.mjs --check --side=FILE|URL --order=FILE [TRACE...]
//
// TRACE: a visit's measurements (live-path.mjs or first-half-minute.mjs:
// `lazy.trace`) or a JSON array of piece numbers. Several traces (several
// first actions: the drawer, Settings, an app) are merged: a piece's place is
// the earliest place it has in any of them, so what any first action needs
// early comes early. Then, within each window of N pieces (default 128, about
// 8 MiB), the pieces are sorted, and gaps of at most G pieces (default 4)
// between two of them are filled, so the background download's requests
// (contiguous pieces merged up to 512 KiB, ADR 0078) stay large. The list is
// bound to the side file by its SHA-256 (the side file's last 32 bytes) and
// its piece count; the page refuses it for any other side file.
// --check: the page's own check (web/node/lazy.mjs lazyOrderPieces) and,
// per trace, how much of it the list holds and how early.

import { readFileSync, writeFileSync } from 'node:fs';
import { LAZY_ORDER_FORMAT, lazyIndexPieces, lazyIndexSum, lazyOrderPieces } from '../../web/node/lazy.mjs';

const arg = (name, def = null) => {
  const a = process.argv.find((s) => s.startsWith(`--${name}=`));
  return a ? a.slice(name.length + 3) : def;
};
const sideArg = arg('side');
if (!sideArg) {
  console.error('usage: lazy-order.mjs --side=FILE|URL (--out=FILE | --check --order=FILE) [TRACE...]');
  process.exit(2);
}
const side = /^https?:/.test(sideArg) ? new Uint8Array(await (await fetch(sideArg)).arrayBuffer()) : new Uint8Array(readFileSync(sideArg));
const n = lazyIndexPieces(side);
const traces = process.argv.slice(2).filter((a) => !a.startsWith('--')).map((f) => {
  const j = JSON.parse(readFileSync(f, 'utf8'));
  const t = Array.isArray(j) ? j : j.lazy?.trace;
  if (!Array.isArray(t) || !t.length) throw new Error(`${f}: no lazy trace`);
  return { f, t: t.filter((p) => Number.isInteger(p) && p >= 0 && p < n) };
});

/** Runs [first, count] of a list of pieces. */
function runsOf(list) {
  const out = [];
  for (const p of list) {
    const r = out.at(-1);
    if (r && r[0] + r[1] === p) r[1]++;
    else out.push([p, 1]);
  }
  return out;
}

if (process.argv.includes('--check')) {
  const json = JSON.parse(readFileSync(arg('order'), 'utf8'));
  const order = lazyOrderPieces(json, side);
  const at = new Map(order.map((p, i) => [p, i]));
  console.log(`order list: ${order.length} pieces of ${n} (${(100 * order.length / n).toFixed(1)}%), ${json.order.length} runs; the page uses it`);
  let bad = 0;
  for (const { f, t } of traces) {
    const uniq = [...new Set(t)];
    const inside = uniq.filter((p) => at.has(p));
    const pos = inside.map((p) => at.get(p)).sort((a, b) => a - b);
    const half = uniq.slice(0, Math.ceil(uniq.length / 2));
    const halfPos = half.filter((p) => at.has(p)).map((p) => at.get(p)).sort((a, b) => a - b);
    console.log(`${f}: ${inside.length} of its ${uniq.length} pieces in the list; its first half within the list's first ${halfPos.at(-1) ?? '-'}, all within ${pos.at(-1) ?? '-'}`);
    if (inside.length < uniq.length) bad++;
  }
  process.exit(bad ? 1 : 0);
}

const out = arg('out');
if (!out || !traces.length) {
  console.error('lazy-order.mjs: --out=FILE and at least one trace');
  process.exit(2);
}
const WINDOW = Number(arg('window', '128'));
const GAP = Number(arg('gap', '4'));
// The earliest place of each piece in any trace.
const rank = new Map();
for (const { t } of traces) t.forEach((p, i) => rank.set(p, Math.min(rank.get(p) ?? Infinity, i)));
const merged = [...rank.keys()].sort((a, b) => rank.get(a) - rank.get(b) || a - b);
const order = [];
const seen = new Set();
for (let w = 0; w < merged.length; w += WINDOW) {
  const win = merged.slice(w, w + WINDOW).filter((p) => !seen.has(p)).sort((a, b) => a - b);
  for (let i = 0; i < win.length; i++) {
    const p = win[i];
    if (seen.has(p)) continue;
    const prev = order.at(-1);
    // A small gap after the previous piece of this window: filled.
    if (i > 0 && prev !== undefined && p > prev + 1 && p - prev - 1 <= GAP) for (let g = prev + 1; g < p; g++) if (!seen.has(g)) (seen.add(g), order.push(g));
    seen.add(p);
    order.push(p);
  }
}
const json = { format: LAZY_ORDER_FORMAT, version: 1, side: lazyIndexSum(side), pieces: n, traces: traces.map(({ f, t }) => ({ file: f.split('/').slice(-2).join('/'), pieces: t.length })), order: runsOf(order) };
// The page's own check before it is written.
lazyOrderPieces(json, side);
writeFileSync(out, `${JSON.stringify(json)}\n`);
console.log(`${out}: ${order.length} pieces (${merged.length} traced, ${order.length - merged.length} gap fills) of ${n}, ${json.order.length} runs, ${(JSON.stringify(json).length / 1024).toFixed(0)} KiB`);
