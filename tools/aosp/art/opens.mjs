#!/usr/bin/env node
// The app starts and background runs of tools/aosp/art-probe.mjs results,
// grouped: an `open` step labelled STATE-APP-KIND-N (e.g. verify-ms-cold-2)
// counts in group "STATE APP KIND"; a `run` step labelled LABEL-N in group
// LABEL. Per group: the screen's change (wall), the guest's busy CPU, the
// app process's own CPU and the in-guest JIT threads (mean, min-max, n).
//
//   node tools/aosp/art/opens.mjs art-<tag>.json...

import { readFileSync } from 'node:fs';

const groups = new Map();
const add = (k, row) => {
  if (!groups.has(k)) groups.set(k, []);
  groups.get(k).push(row);
};
for (const f of process.argv.slice(2)) {
  const r = JSON.parse(readFileSync(f, 'utf8'));
  for (const s of r.steps) {
    if (!s.label || !s.guestCpu) continue;
    const c = s.guestCpu;
    if (s.step.startsWith('open ')) {
      const m = /^(.*)-(\d+)$/.exec(s.label);
      if (!m) continue;
      const app = (s.component ?? s.step.split(' ')[2]).split('/')[0];
      const appTicks = c.procs.find(([p]) => p === app)?.[1] ?? 0;
      add(`${r.tag} ${m[1].replace(/-/g, ' ')}`, { changed: s.changedMs / 1000, busy: c.busy / 100, app: appTicks / 100, jit: c.jit / 100, total: s.totalTime / 1000 });
    } else if (s.step.startsWith('run ')) {
      const m = /^(.*)-(\d+)$/.exec(s.label);
      add(`${r.tag} run ${m ? m[1] : s.label}`, { wall: s.wallMs / 1000, busy: c.busy / 100, top: c.procs.slice(0, 3).map(([p, t]) => `${p} ${(t / 100).toFixed(1)}`).join(', '), data: s.dataAfter?.split('\n')[0] });
    }
  }
}
const stat = (v) => {
  v = v.filter((x) => typeof x === 'number' && !Number.isNaN(x));
  if (!v.length) return '-';
  const mean = v.reduce((p, q) => p + q, 0) / v.length;
  return `${mean.toFixed(1)} (${Math.min(...v).toFixed(1)}-${Math.max(...v).toFixed(1)})`;
};
for (const [k, rows] of groups) {
  if (rows[0].changed !== undefined) {
    console.log(`${k.padEnd(34)} n=${rows.length}  screen ${stat(rows.map((r) => r.changed)).padEnd(18)} busy ${stat(rows.map((r) => r.busy)).padEnd(18)} app ${stat(rows.map((r) => r.app)).padEnd(16)} jit ${stat(rows.map((r) => r.jit)).padEnd(14)} TotalTime ${stat(rows.map((r) => r.total))}`);
  } else {
    console.log(`${k.padEnd(34)} n=${rows.length}  wall ${stat(rows.map((r) => r.wall)).padEnd(20)} busy ${stat(rows.map((r) => r.busy))}  [${rows.map((r) => r.top).join(' | ')}]`);
  }
}
