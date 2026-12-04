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
for (const dir of process.argv.slice(2).filter((a) => !a.startsWith('--'))) {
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
  });
}
if (json) for (const x of rows) console.log(JSON.stringify(x));
else {
  const f = (v, d = 1) => (v === null || v === undefined ? '-' : typeof v === 'number' ? v.toFixed(d) : String(v));
  console.log('run | ready s | adb s | drawer open s | path done s | waits | wait total s | longest ms | faults | all arrived s');
  for (const x of rows) {
    if (x.error && x.readyS === undefined) console.log(`${x.dir} | ${x.error}`);
    else console.log(`${x.dir} | ${f(x.readyS)} | ${f(x.adbS)} | ${f(x.drawerS)} | ${f(x.pathS)} | ${f(x.waits, 0)} | ${f(x.waitS)} | ${f(x.maxWaitMs, 0)} | ${f(x.faults, 0)} | ${f(x.completeS)}${x.error ? ` | ERROR ${x.error}` : ''}`);
  }
}
