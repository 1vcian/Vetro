#!/usr/bin/env node
// The guest CPU of the screen-rotation source, per variant
// (tools/aosp/rotation-cost.sh): from the two snapshots in each variant's
// log (CPU-A after the source started, CPU-B 5 minutes and five rotations
// later), clock ticks of 10 ms of guest time: the whole guest (busy, not
// idle), system_server, the logcat processes, the watcher, surfaceflinger;
// and the page's rotation after each step.
//
//   node tools/aosp/rotation-cost-summary.mjs OUT [VARIANTS...]

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

/** One CPU snapshot's output (the lines after `CPU-A` or `CPU-B`): uptime, busy ticks, ticks per pid. */
export function parseSnapshot(text) {
  const lines = text.split('\n');
  const up = Number(lines.find((l) => /^\d+\.\d+ \d+\.\d+$/.test(l.trim()))?.trim().split(' ')[0]);
  const cpu = lines.find((l) => /^cpu\s/.test(l))?.trim().split(/\s+/).slice(1).map(Number) ?? [];
  // user nice system idle iowait irq softirq steal: busy = all but idle and iowait.
  const busy = cpu.length >= 7 ? cpu[0] + cpu[1] + cpu[2] + cpu[5] + cpu[6] + (cpu[7] ?? 0) : null;
  const procs = {};
  for (const l of lines) {
    const m = /^pid (\d+) (.*?) \| (\d+) (\d+)\s*$/.exec(l.trim());
    if (m) procs[m[1]] = { cmd: m[2].trim(), ticks: Number(m[3]) + Number(m[4]) };
  }
  return { uptime: Number.isFinite(up) ? up : null, busy, procs };
}

/** The kind of a process for the table, by its command line. */
export function kind(cmd) {
  if (/^system_server/.test(cmd)) return 'system_server';
  if (/^surfaceflinger|\/surfaceflinger/.test(cmd)) return 'surfaceflinger';
  if (/^logcat/.test(cmd)) return 'logcat';
  if (/vetro-rotation|RotationWatch/.test(cmd)) return 'watcher';
  return 'other';
}

/** Ticks per kind between two snapshots (a process new in B counts from 0). */
export function delta(a, b) {
  const out = { guestS: a.uptime !== null && b.uptime !== null ? +(b.uptime - a.uptime).toFixed(1) : null, busy: a.busy !== null && b.busy !== null ? b.busy - a.busy : null };
  for (const [pid, p] of Object.entries(b.procs)) {
    const k = kind(p.cmd);
    out[k] = (out[k] ?? 0) + p.ticks - (a.procs[pid]?.ticks ?? 0);
  }
  return out;
}

/** A variant's log: the two snapshots and the evals (rotationStarted, the page's rotation). */
export function readLog(text) {
  const block = (tag) => {
    const i = text.indexOf(`${tag}\n`);
    if (i < 0) return null;
    const end = text.indexOf('\n[', i);
    return parseSnapshot(text.slice(i, end < 0 ? undefined : end));
  };
  const evals = [...text.matchAll(/\] eval [^\n]*\n([^\n]*)/g)].map((m) => m[1]);
  return { a: block('CPU-A'), b: block('CPU-B'), evals };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [out, ...variants] = process.argv.slice(2);
  const rows = [];
  for (const v of variants.length ? variants : ['off', 'default', 'watch']) {
    const file = join(out, `${v}.log`);
    if (!existsSync(file)) continue;
    const r = readLog(readFileSync(file, 'utf8'));
    const d = r.a && r.b ? delta(r.a, r.b) : null;
    rows.push({ v, d, evals: r.evals });
  }
  const cols = ['guestS', 'busy', 'system_server', 'logcat', 'watcher', 'surfaceflinger'];
  console.log(`| variant | ${cols.join(' | ')} |`);
  console.log(`|---|${cols.map(() => '---').join('|')}|`);
  for (const { v, d } of rows) console.log(`| ${v} | ${cols.map((c) => (d ? d[c] ?? 0 : '-')).join(' | ')} |`);
  console.log('(clock ticks of 10 ms of guest time over the 5 minutes; guestS: guest seconds)');
  for (const { v, evals } of rows) console.log(`${v}: ${evals.join(' ; ')}`);
}
