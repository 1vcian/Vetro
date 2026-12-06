#!/usr/bin/env node
// The Settings-entries verdict judged from recorded results, no guest needed
// (tests/web/browser-settings-entries.mjs --out FILE): one or more full runs,
// with later reruns of single entries (--only) in place of their recorded
// results, against the known crashes of the run's image (KNOWN_CRASHES).
//
//   node tools/aosp/settings-verdict.mjs FULL.json [FULL2.json ...] [--rerun ONLY.json ...]
//
// Prints each run's entries and verdict; exits 1 if any run fails.
import { readFileSync } from 'node:fs';
import { KNOWN_CRASHES, mergeEntries, plainTitle, settingsVerdict } from '../../tests/web/settings-entries.mjs';

const args = process.argv.slice(2);
const at = args.indexOf('--rerun');
const fulls = (at < 0 ? args : args.slice(0, at)).map((f) => JSON.parse(readFileSync(f, 'utf8')));
const reruns = (at < 0 ? [] : args.slice(at + 1)).map((f) => JSON.parse(readFileSync(f, 'utf8')));
let failed = 0;
for (const run of fulls) {
  const later = reruns.filter((r) => r.version === run.version && r.profile === run.profile).map((r) => r.entries);
  const entries = mergeEntries(run.entries, ...later);
  const known = KNOWN_CRASHES[run.version] ?? [];
  const v = settingsVerdict(entries, known);
  console.log(`== ${run.version} ${run.profile}: ${entries.length} entries; known crashes: ${known.join(', ') || 'none'}`);
  for (const e of entries) console.log(`  ${plainTitle(e.title)} [${e.fragment ?? '-'}]: ${e.result}${e.rerun ? ' (rerun)' : ''}${e.exception ? `; ${e.exception.replace(/^.*?AndroidRuntime\s*:\s?/, '').slice(0, 160)}` : ''}`);
  for (const f of v.fixed) console.log(`  fixed: ${f}`);
  for (const f of v.failures) console.log(`  failure: ${f}`);
  console.log(`VERDICT ${run.version} ${run.profile}: ${v.ok ? 'PASS' : 'FAIL'}`);
  if (!v.ok) failed++;
}
process.exit(failed ? 1 : 0);
