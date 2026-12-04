#!/usr/bin/env node
// One line per run of tools/aosp/lazy-path.sh (ADR 0078): seconds from
// opening the page to the phone ready (restored, running), adb ready, the
// first action done (the app drawer open), the short path done (three taps,
// drawer, Settings, Home), and the lazy restore's waits.
//
//   node tools/aosp/lazy-summary.mjs OUTDIR...      (JSON lines with --json)

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const json = process.argv.includes('--json');
const rows = [];
for (const dir of process.argv.includes('--touched') ? [] : process.argv.slice(2).filter((a) => !a.startsWith('--'))) {
  let r;
  try {
    r = JSON.parse(readFileSync(join(dir, 'measurements-first.json'), 'utf8'));
  } catch {
    rows.push({ dir, error: 'no measurements' });
    continue;
  }
  const act = (n) => r.actions.find((a) => a.name === n);
  const lazy = r.lazy ?? r.timeline.findLast?.((t) => t.lazy)?.lazy ?? null;
  rows.push({
    dir,
    error: r.error ? r.error.split('\n')[0] : null,
    readyS: r.ready?.atS ?? null,
    frameS: r.firstFrameAtS ?? null,
    adbS: r.adbAtS ?? null,
    drawerS: act('open app drawer')?.endS ?? null,
    pathS: r.pathAtS ?? null,
    drawerMs: act('open app drawer')?.doneMs ?? null,
    settingsMs: act('open Settings')?.changedMs ?? null,
    waits: lazy?.waits ?? null,
    waitS: lazy ? lazy.waitMs / 1000 : null,
    maxWaitMs: lazy?.maxWaitMs ?? null,
    faults: lazy?.faults ?? null,
    pagesLeft: lazy?.pagesLeft ?? null,
    lazyDone: lazy?.done ?? null,
    completeS: lazy?.completeMs ? lazy.completeMs / 1000 : null,
    cores: r.coresOnline ?? null,
    // The waits while the visitor acts (from adb ready to the path's end).
    ...(() => {
      const at = (s) => r.timeline.filter((x) => x.lazy && x.wall <= s).at(-1)?.lazy ?? null;
      const a = at(r.adbAtS ?? 0);
      const b = at(r.pathAtS ?? Infinity) ?? lazy;
      return a && b ? { pathWaits: b.waits - a.waits, pathWaitS: (b.waitMs - a.waitMs) / 1000 } : { pathWaits: null, pathWaitS: null };
    })(),
  });
}
// --touched DIR: a run with `?lazybg=0`: the RAM the phone touched (MiB of
// non-zero snapshot pages brought in) 30 s, 2 min and 5 min after it was
// ready; --order FILE writes its trace (pieces in the order of first use).
const ti = process.argv.indexOf('--touched');
if (ti > 0) {
  const r = JSON.parse(readFileSync(join(process.argv[ti + 1], 'measurements-first.json'), 'utf8'));
  const t = r.timeline.filter((x) => x.lazy);
  // --pages N: the snapshot's non-zero pages (the side file's count); else
  // the most seen absent, which misses what arrived before the first sample.
  const pi = process.argv.indexOf('--pages');
  const total = pi > 0 ? Number(process.argv[pi + 1]) : Math.max(...t.map((x) => x.lazy.pagesLeft));
  const ready = r.ready.atS;
  for (const s of [30, 120, 300]) {
    const at = t.filter((x) => x.wall <= ready + s).at(-1);
    if (at) console.log(`${s} s after ready: ${((total - at.lazy.pagesLeft) * 4096 / 2 ** 20).toFixed(0)} MiB touched (${(100 * (total - at.lazy.pagesLeft) / total).toFixed(1)}% of ${(total * 4096 / 2 ** 20).toFixed(0)} MiB), ${at.lazy.faults} waits`);
  }
  const oi = process.argv.indexOf('--order');
  if (oi > 0) {
    const trace = r.lazy?.trace ?? [];
    (await import('node:fs')).writeFileSync(process.argv[oi + 1], trace.join('\n') + '\n');
    console.log(`order: ${trace.length} pieces -> ${process.argv[oi + 1]}`);
  }
  process.exit(0);
}
if (json) for (const x of rows) console.log(JSON.stringify(x));
else {
  const f = (v, d = 1) => (v === null || v === undefined ? '-' : typeof v === 'number' ? v.toFixed(d) : String(v));
  console.log('run | ready s | adb s | drawer open s | path done s | waits | wait total s | longest ms | faults | all arrived s | waits on the path | their total s');
  for (const x of rows) {
    if (x.error && x.readyS === undefined) console.log(`${x.dir} | ${x.error}`);
    else console.log(`${x.dir} | ${f(x.readyS)} | ${f(x.adbS)} | ${f(x.drawerS)} | ${f(x.pathS)} | ${f(x.waits, 0)} | ${f(x.waitS)} | ${f(x.maxWaitMs, 0)} | ${f(x.faults, 0)} | ${f(x.completeS)} | ${f(x.pathWaits, 0)} | ${f(x.pathWaitS)}${x.error ? ` | ERROR ${x.error}` : ''}`);
  }
}
