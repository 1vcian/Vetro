#!/usr/bin/env node
// Checks a prefetch list (ADR 0044) before it is published next to a
// ready-made phone: format, key, disk (SHA-256 of the image's disk map, as
// the page computes it), block size and range, and how much of each given
// disk trace (live-path.mjs --trace) it covers and in which order (ADR 0084).
// Exit 1 if the list would not be used by the page or leaves a trace's
// blocks out.
//
//   node tools/aosp/check-prefetch.mjs --list=FILE --manifest=URL [--key=KEY] [TRACE.json...]

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { prefetchBlocks } from '../../web/node/disk.mjs';

const arg = (name, def) => {
  const a = process.argv.find((s) => s.startsWith(`--${name}=`));
  return a ? a.slice(name.length + 3) : def;
};
const listFile = arg('list');
const manifest = arg('manifest');
const traces = process.argv.slice(2).filter((a) => !a.startsWith('--'));
if (!listFile || !manifest) {
  console.error('usage: check-prefetch.mjs --list=FILE --manifest=URL [--key=KEY] [TRACE.json...]');
  process.exit(2);
}
const bytes = readFileSync(listFile);
const list = JSON.parse(bytes);
const key = arg('key', listFile.split('/').pop().replace(/\.blocks\.json$/, ''));
const lres = await fetch(new URL('web/disk.json', manifest).href);
if (!lres.ok) throw new Error(`disk map: status ${lres.status}`);
const text = await lres.text();
const disk = createHash('sha256').update(text).digest('hex');
const size = JSON.parse(text).size;
let bad = 0;
const fail = (why) => {
  bad++;
  console.log(`FAIL: ${why}`);
};
if (list.key !== key) fail(`key ${list.key}, expected ${key}`);
const r = prefetchBlocks(list, { sha256: disk, blockSize: 1 << 20, blocks: Math.ceil(size / (1 << 20)) });
if (r.why) fail(`the page would not use it: ${r.why}`);
else if (r.blocks.length !== list.blocks.length) fail(`${list.blocks.length - r.blocks.length} blocks outside the disk`);
console.log(`${listFile}: ${list.blocks.length} blocks (${list.blocks.length} MiB), sha256 ${createHash('sha256').update(bytes).digest('hex')}`);
const pos = new Map(list.blocks.map((b, i) => [b, i]));
for (const f of traces) {
  const t = JSON.parse(readFileSync(f, 'utf8'));
  const blocks = Array.isArray(t[0]) ? t[0] : t;
  const missing = blocks.filter((b) => !pos.has(b));
  // The list's position of the trace's first half: the blocks needed first come early.
  const half = blocks.slice(0, Math.ceil(blocks.length / 2)).map((b) => pos.get(b) ?? Infinity);
  console.log(`${f}: ${blocks.length - missing.length}/${blocks.length} covered, first half within the list's first ${Math.max(0, ...half.filter(Number.isFinite)) + 1} blocks`);
  if (missing.length) fail(`${f}: ${missing.length} blocks not in the list`);
}
console.log(bad ? `${bad} problem(s)` : 'ok');
process.exit(bad ? 1 : 0);
