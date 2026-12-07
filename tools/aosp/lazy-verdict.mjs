#!/usr/bin/env node
// Verdict of a lazy-restore correctness run (tools/aosp/lazy-vm.sh correct,
// ADR 0078): DIR/measurements-first.json (a first visit, lazily restored,
// the whole live path with a catalog app installed) and, if there,
// DIR/measurements-second.json (the second visit, the phone saved in the
// browser). PASS when each visit ended without error, the app was installed
// and opened, the guest clock moved over the last minute, the first visit
// was really lazy and saved a phone, and the second restored that phone.
//
//   node tools/aosp/lazy-verdict.mjs DIR [--eager EDIR --install-factor F]
//
// --eager: the eager first visit of the same job (EDIR/measurements-first.json);
// with F > 0 each visit's install must take at most F times its install.

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const dir = process.argv[2];
let ok = true;
const opt = (n) => (process.argv.includes(n) ? process.argv[process.argv.indexOf(n) + 1] : null);
const eagerDir = opt('--eager');
const factor = Number(opt('--install-factor') ?? 0);
// --expect-failed: the first visit's background download failed part-way
// (`?lazybgfail=`): its lazy stats must say so.
const expectFailed = process.argv.includes('--expect-failed');
let eagerInstall = null;
if (eagerDir) {
  try {
    const e = JSON.parse(readFileSync(join(eagerDir, 'measurements-first.json'), 'utf8'));
    eagerInstall = e.install?.ms ?? null;
    console.log(`${e.error ? 'FAIL' : 'ok  '} eager reference: ${e.error ? e.error.split('\n')[0] : 'no error'}, install ${eagerInstall ? (eagerInstall / 1000).toFixed(1) : '-'} s`);
    if (e.error) ok = false;
  } catch {
    console.log('FAIL eager reference: no measurements');
    ok = false;
  }
}
const say = (good, what) => {
  if (!good) ok = false;
  console.log(`${good ? 'ok  ' : 'FAIL'} ${what}`);
};
for (const visit of ['first', 'second']) {
  const f = join(dir, `measurements-${visit}.json`);
  if (!existsSync(f)) {
    say(false, `${visit}: no measurements`);
    continue;
  }
  const r = JSON.parse(readFileSync(f, 'utf8'));
  say(!r.error, `${visit}: no error${r.error ? ` (${r.error.split('\n')[0]})` : ''}`);
  say(!!r.install?.ms, `${visit}: catalog app installed${r.install?.ms ? ` in ${(r.install.ms / 1000).toFixed(1)} s` : ''}`);
  if (factor > 0) say(!!eagerInstall && !!r.install?.ms && r.install.ms <= factor * eagerInstall, `${visit}: install within ${factor} x the eager one (${r.install?.ms ? (r.install.ms / 1000).toFixed(1) : '-'} s against ${eagerInstall ? (eagerInstall / 1000).toFixed(1) : '-'} s)`);
  say(r.actions.some((a) => /^open (?!app drawer|Settings)/.test(a.name)), `${visit}: the app opened`);
  const t = r.timeline;
  const last = t.at(-1);
  const before = t.filter((x) => x.wall <= last.wall - 60).at(-1);
  const moved = before ? last.guest - before.guest : 0;
  say(before && moved > 1, `${visit}: guest clock moved ${moved.toFixed(1)} s over the last ${before ? (last.wall - before.wall).toFixed(0) : '?'} s`);
  const lazy = t.findLast((x) => x.lazy)?.lazy ?? null;
  if (visit === 'first') {
    say(!!lazy, `first: lazily restored (${lazy ? `${lazy.faults} faults, ${lazy.pagesLeft} pages still absent at the end` : 'no lazy stats'})`);
    say((r.snapshots ?? []).length > 0, `first: phone saved in the browser (${JSON.stringify((r.snapshots ?? []).map((s) => s.why))})`);
    if (expectFailed) say(!!lazy?.failed, `first: the background download failed part-way (${lazy?.failed ?? 'no failure seen'})`);
    // What the page said around the save (its kept status lines).
    for (const l of (r.statusLog ?? []).filter((x) => /snapshot|save|phone|arriv|download/i.test(x)).slice(-12)) console.log(`info first: page says: ${l.slice(0, 200)}`);
    console.log(`info first: cores online ${JSON.stringify(r.coresOnline ?? null)}`);
  } else {
    say(!lazy, 'second: restored from the browser, not lazily');
    say(r.ready?.boot && !r.ready.prebuilt?.ms, `second: ready in ${r.ready?.atS?.toFixed(1)} s from the saved phone (${JSON.stringify(r.ready?.boot ?? null)})`);
  }
}
console.log(`VERDICT ${dir}: ${ok ? 'PASS' : 'FAIL'}`);
process.exit(ok ? 0 : 1);
