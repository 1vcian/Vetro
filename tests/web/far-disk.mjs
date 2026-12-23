#!/usr/bin/env node
// ADR 0113: a disk larger than 4 GiB in WebAssembly, in Node without a
// browser. Positions on the disk went through `usize`, 32 bits here: what the
// guest wrote past 8 GiB landed at the disk's start, and a write across a
// multiple of 4 GiB was not found again. A native test cannot see it.
//
// The M3 guest kernel copies pieces of a 16 GiB disk (whose bytes are computed,
// not stored) across 4 and 8 GiB, past 12 GiB and near the start; then, with
// its cache dropped, it reads back each of them, from its first byte and from
// the multiple of 4 GiB on, and places it did not write that are a multiple
// of 4 GiB away from one it did. Every MD5 must be the one computed here.
//
//   node tests/web/far-disk.mjs [--no-jit]

import { createHash } from 'node:crypto';
import { DiskFeeder } from '../../web/node/disk.mjs';
import { check, guestKernel, loadVetro, run, Session, SHELL_PROMPT } from './lib.mjs';

const jit = !process.argv.includes('--no-jit');
const K = 1024;
const M = 1024 * K;
const G = 1024 * M;
const SIZE = 16 * G;
/** `dd` counts in these. */
const UNIT = 32 * K;

/** The disk's bytes: every 32-bit word depends on its whole position. */
function bytes(offset, length) {
  const w = new Uint32Array(length / 4);
  for (let i = 0; i < w.length; i++) {
    const n = offset / 4 + i;
    w[i] = Math.imul(n >>> 0, 0x9e3779b1) ^ Math.imul(Math.floor(n / 2 ** 20) + 1, 0x85ebca6b);
  }
  return new Uint8Array(w.buffer);
}

const source = { size: SIZE, key: 'far', stats: { requests: 0, bytes: 0 }, read: async (offset, length) => bytes(offset, length) };

/** Copies the guest makes, in this order: [from, to, length]. */
const COPIES = [
  [1 * G, 8 * G - UNIT, 4 * UNIT],
  [1 * G + M, 4 * G - UNIT, 4 * UNIT],
  [1 * G + 2 * M, 12 * G + M, 4 * UNIT],
  [1 * G + 3 * M, M, 4 * UNIT],
];
/** What it reads afterwards: [from, length]. */
const READS = [
  ...COPIES.map(([, to, n]) => [to, n]),
  [8 * G, 3 * UNIT],
  [4 * G, 3 * UNIT],
  // Never written.
  [0, 4 * UNIT],
  [12 * G, 4 * UNIT],
  [4 * G + M, 4 * UNIT],
  [8 * G + M, 4 * UNIT],
];

/** The disk after the copies, at [from, length). */
function expected(from, length) {
  const out = bytes(from, length).slice();
  for (const [src, to, n] of COPIES) {
    const s = Math.max(from, to);
    const e = Math.min(from + length, to + n);
    if (s < e) out.set(bytes(src + s - to, e - s), s - from);
  }
  return out;
}

const md5 = (b) => createHash('md5').update(b).digest('hex');

run(async () => {
  const { exports: x } = await loadVetro();
  const s = new Session(x, guestKernel(), {
    jit,
    setup: (t) => {
      t.feeder = new DiskFeeder(t.m);
      t.feeder.add(source, { blockSize: 64 * K });
    },
  });
  let at = await s.until(SHELL_PROMPT);
  const sh = async (cmd) => {
    const [a, b] = await s.command(cmd, at);
    at = b;
    return s.text(a, b);
  };
  for (const [from, to, n] of COPIES) {
    await sh(`dd if=/dev/vda bs=32k skip=${from / UNIT} count=${n / UNIT} of=/f 2>/dev/null; dd if=/f of=/dev/vda bs=32k seek=${to / UNIT} conv=notrunc 2>/dev/null; sync`);
  }
  await sh('echo 3 > /proc/sys/vm/drop_caches');
  const wrong = [];
  for (const [from, n] of READS) {
    const out = await sh(`dd if=/dev/vda bs=32k skip=${from / UNIT} count=${n / UNIT} 2>/dev/null | md5sum`);
    const got = /\b[0-9a-f]{32}\b/.exec(out)?.[0];
    const ok = got === md5(expected(from, n));
    console.log(`${ok ? 'right' : 'WRONG'}: ${n / K} KiB at ${from / M} MiB: ${got}`);
    if (!ok) wrong.push(from / M);
  }
  await s.poweroff(at);
  s.m.free();
  check(wrong.length === 0, `wrong bytes read at ${wrong.join(', ')} MiB of a ${SIZE / G} GiB disk`);
  console.log(`disk larger than 4 GiB: ok (${COPIES.length} copies, ${READS.length} reads)`);
});
