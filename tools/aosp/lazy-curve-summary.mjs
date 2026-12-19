#!/usr/bin/env node
// The demand curve of tools/aosp/lazy-curve.mjs against the side file it ran
// with (ADR 0105): per phase, the pieces first touched, the pages they write
// and their bytes as stored (compressed, the bytes a download would carry);
// the curve in time after the phone showed; and how the touches are laid out
// (runs of consecutive pieces: a walk in physical order shows as long runs).
//
//   node tools/aosp/lazy-curve-summary.mjs SIDE.lazy CURVE.json [--json]

import { readFileSync } from 'node:fs';

const [sideFile, curveFile] = process.argv.slice(2);
const b = readFileSync(sideFile);
const dv = new DataView(b.buffer, b.byteOffset, b.length);
let at = 8;
const u32 = () => ((at += 4), dv.getUint32(at - 4, true));
const u64 = () => ((at += 8), Number(dv.getBigUint64(at - 8, true)));
u32();
const [snapLen, , , headLen, dataLen] = [u64(), u64(), u64(), u64(), u64()];
const n = u32();
const len = new Array(n);
for (let i = 0; i < n; i++) {
  at += 8;
  len[i] = u32();
  at += 32;
}
const pages = new Array(n).fill(0);
const runs = u32();
for (let i = 0; i < runs; i++) {
  u32();
  const k = u32();
  pages[u32()] += k;
}
const c = JSON.parse(readFileSync(curveFile, 'utf8'));
const trace = c.trace ?? [];
const MiB = (x) => +(x / 2 ** 20).toFixed(1);
// Cumulative pieces, pages and bytes over the trace.
const seen = new Uint8Array(n);
const cum = [];
let p = 0;
let pg = 0;
let by = 0;
for (const x of trace) {
  if (x < n && !seen[x]) {
    seen[x] = 1;
    p++;
    pg += pages[x];
    by += len[x];
  }
  cum.push({ p, pg, by });
}
const atN = (k) => (k ? cum[Math.min(k, cum.length) - 1] : { p: 0, pg: 0, by: 0 });
const total = { pieces: n, pages: pages.reduce((a, x) => a + x, 0), MiB: MiB(len.reduce((a, x) => a + x, 0)), headMiB: MiB(headLen), snapMiB: MiB(snapLen), ramMiB: MiB(dataLen) };
const phases = {};
const names = ['shown', 'idleEnd', 'drawer', 'adb', 'app', 'end'];
for (const k of names) {
  const m = c.marks?.[k];
  if (!m) continue;
  const v = atN(m.n ?? 0);
  phases[k] = { t: m.t, guest: m.guest, pieces: v.p, pages: v.pg, MiB: MiB(v.by), shareOfRam: +(v.by / (total.MiB * 2 ** 20)).toFixed(3) };
}
// The curve: after the phone showed, every 5 s to 30 s, then every 15 s.
const shownT = c.marks?.shown?.t ?? 0;
const curve = [];
for (const s of c.samples ?? []) {
  const dt = s.t - shownT;
  if (dt < 0) continue;
  const last = curve.at(-1);
  const step = dt < 30 ? 5 : 15;
  if (!last || dt - last.dt >= step) {
    const v = atN(s.n);
    curve.push({ dt: +dt.toFixed(0), guest: s.guest, pieces: v.p, MiB: MiB(v.by) });
  }
}
// Layout: runs of consecutive pieces in trace order, and how many of the
// touches continue an ascending walk with small gaps (<= 8 pieces).
let runLen = 1;
const runLens = [];
let walk = 0;
for (let i = 1; i < trace.length; i++) {
  if (trace[i] === trace[i - 1] + 1) runLen++;
  else (runLens.push(runLen), (runLen = 1));
  if (trace[i] > trace[i - 1] && trace[i] - trace[i - 1] <= 8) walk++;
}
runLens.push(runLen);
const layout = { touches: trace.length, runs: runLens.length, longestRun: Math.max(0, ...runLens), inRunsOf8: +(runLens.filter((x) => x >= 8).reduce((a, x) => a + x, 0) / Math.max(1, trace.length)).toFixed(3), ascendingSmallSteps: +(walk / Math.max(1, trace.length - 1)).toFixed(3) };
const out = { side: sideFile.split('/').pop(), total, phases, curve, layout, error: c.error ?? null, lazy: c.lazy ? { waits: c.lazy.waits, waitS: c.lazy.waitMs / 1000 } : null };
if (process.argv.includes('--json')) console.log(JSON.stringify(out, null, 1));
else {
  console.log(`side file: ${n} pieces, ${total.pages} pages, ${total.MiB} MiB stored (RAM section), head ${total.headMiB} MiB, snapshot ${total.snapMiB} MiB${c.error ? `; ERROR ${c.error}` : ''}`);
  for (const [k, v] of Object.entries(phases)) console.log(`${k.padEnd(8)} t ${v.t} s guest ${v.guest?.toFixed?.(1)} s: ${v.pieces} pieces, ${v.pages} pages, ${v.MiB} MiB (${(100 * v.shareOfRam).toFixed(1)}% of the stored RAM)`);
  console.log(`curve after shown: ${curve.map((x) => `+${x.dt}s ${x.MiB}`).join(', ')}`);
  console.log(`layout: ${JSON.stringify(layout)}`);
}
