#!/usr/bin/env node
// A save in the foreground the heap cannot hold (ADR 0088), on the threads
// build: the cores run in parallel and stop, the module's heap is filled
// until it has only F MiB free, a save is asked for, then the heap is given
// back and the cores start and run again.
//
// The save must end as `saved` or `refused` (vetro-wasm says no before it
// takes anything), never as a trap: a trap in the middle of the save left the
// board's lock held, and the next start of the cores waited for it for good
// (VM job 00120: the phone froze after a Chromium install, the foreground
// save having no room). Each F runs in a child process with a time limit, so
// a hang is a failure, not a stuck job.
//
// Needs the threads build (tools/wasm-threads.sh). Fills the module's memory
// up to 4 GiB (untouched pages: virtual, not resident): run it on the build
// VM or in CI, not on a desktop.
//
//   node tests/web/save-memory.mjs

import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { instantiate, Machine } from '../../web/node/vetro.mjs';
import { check, Fail, root, run } from './lib.mjs';

const R = 0x4000_0000;
const wasmPath = join(root, 'target/wasm32-unknown-unknown/release/vetro_wasm_threads.wasm');
// tools/a64asm.sh: core 0 loops; core 1 is never started (its Worker sleeps).
const LOOP = [
  0x14000000, // b 0x0 <.text>
];
const FREE_MIB = [4, 24, 64];
const CHILD_MS = 120_000;

/** One F in this process: prints the outcome as JSON. */
async function child(freeMiB) {
  const { exports: x } = await instantiate(readFileSync(wasmPath));
  const m = new Machine(x, { ramSize: 1n << 20n, devices: 0, cpus: 2 });
  check(m.loadRaw(R, new Uint8Array(new Uint32Array(LOOP).buffer), BigInt(R)), 'program outside RAM');
  await m.startParallel({ jit: null });
  m.run(1 << 16);
  await m.stopParallel();
  // The heap filled, F MiB given back.
  const blocks = [];
  for (const size of [64 << 20, 1 << 20, 64 << 10]) {
    for (;;) {
      const p = x.vetro_alloc(size) >>> 0;
      if (!p) break;
      blocks.push([p, size]);
    }
  }
  let freed = 0;
  while (freed < freeMiB << 20 && blocks.length) {
    const [p, s] = blocks.pop();
    x.vetro_free(p, s);
    freed += s;
  }
  let save;
  try {
    m.snapshotSaveTo(() => {});
    save = 'saved';
  } catch (e) {
    save = e instanceof WebAssembly.RuntimeError ? `trap: ${e.message}` : e.code === 'Memory' ? 'refused' : `error: ${e.message}`;
  }
  for (const [p, s] of blocks) x.vetro_free(p, s);
  // A lock left held by the save: this waits for good (the parent's limit).
  await m.startParallel({ jit: null });
  const stop = m.run(1 << 16);
  await m.stopParallel();
  console.log(JSON.stringify({ freeMiB, save, stop }));
}

if (process.argv[2] === '--child') {
  await child(Number(process.argv[3]));
} else {
  run(async () => {
    check(existsSync(wasmPath), 'the threads build is missing: tools/wasm-threads.sh');
    const failures = [];
    for (const f of FREE_MIB) {
      const r = spawnSync(process.execPath, [fileURLToPath(import.meta.url), '--child', String(f)], { encoding: 'utf8', timeout: CHILD_MS });
      const line = r.stdout.trim().split('\n').at(-1) ?? '';
      let out = null;
      try {
        out = JSON.parse(line);
      } catch {}
      if (r.error?.code === 'ETIMEDOUT' || r.signal) {
        failures.push(`${f} MiB free: the machine did not answer within ${CHILD_MS / 1000} s after the save (a lock left held?)`);
      } else if (!out) {
        failures.push(`${f} MiB free: no result (exit ${r.status})\n${r.stderr.split('\n').slice(-8).join('\n')}`);
      } else {
        console.log(`${f} MiB free: save ${out.save}, then the cores ran (${out.stop})`);
        if (out.save !== 'saved' && out.save !== 'refused') failures.push(`${f} MiB free: the save ended as "${out.save}"`);
        if (out.stop !== 'Budget') failures.push(`${f} MiB free: the machine stopped with ${out.stop} after the save`);
      }
    }
    if (failures.length) throw new Fail(failures.join('\n'));
    console.log('a save the heap cannot hold is refused, never a trap, and the machine runs after it (ADR 0088)');
  });
}
