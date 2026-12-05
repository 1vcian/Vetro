#!/usr/bin/env node
// The live paths of tools/aosp/art/compare.sh side by side: per variant and
// core count, each action's press-to-settled time (mean, min-max), the five
// actions' sum, the guest's busy CPU over the whole path (/proc/stat before
// and after) and the guest seconds of the actions.
//
//   node tools/aosp/art/summary.mjs DIR...   (DIR = <out>/lp-<variant>-c<cores>-r<n>/)

import { existsSync, readFileSync } from 'node:fs';
import { basename, join } from 'node:path';

const busy = (txt) => {
  const l = /^cpu\s+(.*)$/m.exec(txt ?? '');
  if (!l) return null;
  const f = l[1].trim().split(/\s+/).map(Number);
  return { busy: f[0] + f[1] + f[2] + f[5] + f[6], idle: f[3] + f[4] };
};
const ACTIONS = [
  ['drawer', (n) => n === 'open app drawer'],
  ['Settings', (n) => n === 'open Settings' || n === 'start Settings (am start)'],
  ['home', (n) => /^home \((key|swipe up)\)$/.test(n)],
  ['install', null],
  ['app open', (n) => /^open (?!app|Settings)/.test(n)],
  ['home 2', (n) => /^home .* 2$/.test(n)],
  ['app warm', (n) => n.startsWith('warm start')],
  ['app cold', (n) => n.startsWith('cold start')],
];
const groups = new Map();
for (const dir of process.argv.slice(2)) {
  const m = /^lp-(\w+)-c(\d+)-r(\d+)$/.exec(basename(dir.replace(/\/$/, '')));
  const f = join(dir, 'measurements-second.json');
  if (!m || !existsSync(f)) continue;
  const r = JSON.parse(readFileSync(f, 'utf8'));
  const row = { run: m[3], error: r.error ? r.error.split('\n')[0] : null };
  for (const [k, pred] of ACTIONS) {
    if (!pred) { row[k] = r.install ? { s: r.install.ms / 1000, g: r.install.guestS } : null; continue; }
    const a = r.actions.find((x) => pred(x.name));
    row[k] = a ? { s: (a.settledMs ?? a.wallS * 1000) / 1000, g: a.guestS } : null;
  }
  const five = ['drawer', 'Settings', 'home', 'app open', 'home 2'].map((k) => row[k]?.s);
  row.five = five.every((x) => x != null) ? five.reduce((p, q) => p + q, 0) : null;
  const b0 = existsSync(join(dir, 'second-probe.txt')) ? busy(readFileSync(join(dir, 'second-probe.txt'), 'utf8')) : null;
  const b1 = existsSync(join(dir, 'second-after.txt')) ? busy(readFileSync(join(dir, 'second-after.txt'), 'utf8')) : null;
  row.busyS = b0 && b1 ? (b1.busy - b0.busy) / 100 : null;
  row.idleS = b0 && b1 ? (b1.idle - b0.idle) / 100 : null;
  const key = `${m[1]} c${m[2]}`;
  if (!groups.has(key)) groups.set(key, []);
  groups.get(key).push(row);
}
const stat = (xs) => {
  const v = xs.filter((x) => typeof x === 'number');
  if (!v.length) return '-';
  const mean = v.reduce((p, q) => p + q, 0) / v.length;
  return `${mean.toFixed(1)} (${Math.min(...v).toFixed(1)}-${Math.max(...v).toFixed(1)}, n=${v.length})`;
};
for (const [key, rows] of [...groups].sort()) {
  console.log(`${key}:`);
  for (const [k] of ACTIONS) console.log(`  ${k.padEnd(10)} wall ${stat(rows.map((r) => r[k]?.s)).padEnd(28)} guest s ${stat(rows.map((r) => r[k]?.g))}`);
  console.log(`  ${'five'.padEnd(10)} wall ${stat(rows.map((r) => r.five))}`);
  console.log(`  ${'busy CPU'.padEnd(10)} guest s ${stat(rows.map((r) => r.busyS))} (whole path; idle ${stat(rows.map((r) => r.idleS))})`);
  for (const r of rows) if (r.error) console.log(`  run ${r.run}: ${r.error}`);
}
