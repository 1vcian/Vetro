#!/usr/bin/env node
// A machine whose RAM the module's memory cannot hold (ADR 0107): the page
// after a reload, while the page before it in the same renderer still holds
// its memory. Staged for real: the module's memory is grown from JS until
// less than the RAM is left below 4 GiB, then a 2 GiB machine is asked for.
//
// It must be refused with an Error of code 'Memory' (vetro-wasm asks for the
// RAM fallibly, `vetro_machine::reserve_ram`), never a trap; the module
// must still make and run a small machine afterwards. Before ADR 0107 the
// `assert!` on `memory.grow` in the RAM's region panicked inside
// `Ram::with_consumers` ("RuntimeError: unreachable" on the page).
//
// Both builds (the ordinary one and the threads one), one core and two;
// each case in a child process with a time limit. Takes up to 4 GiB of
// virtual memory (untouched pages, not resident): CI or a VM, not a desktop.
//
//   node tests/web/ram-region.mjs

import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { instantiate, Machine } from '../../web/node/vetro.mjs';
import { check, Fail, root, run } from './lib.mjs';

const BUILDS = {
  plain: join(root, 'target/wasm32-unknown-unknown/release/vetro_wasm.wasm'),
  threads: join(root, 'target/wasm32-unknown-unknown/release/vetro_wasm_threads.wasm'),
};
const R = 0x4000_0000;
// tools/a64asm.sh: `b .` (a loop).
const LOOP = [0x14000000];
const PAGE = 65536;
const MAX_PAGES = 65536;
const CHILD_MS = 120_000;

/** One case in this process: prints the outcome as JSON. */
async function child(build, cpus) {
  const { exports: x } = await instantiate(readFileSync(BUILDS[build]));
  // Leave 1 GiB below 4 GiB: a 2 GiB RAM cannot be had.
  const now = x.memory.buffer.byteLength / PAGE;
  x.memory.grow(MAX_PAGES - now - (1 << 30) / PAGE);
  let big;
  try {
    const m = new Machine(x, { ramSize: 2n << 30n, devices: 0, cpus });
    m.free();
    big = 'made';
  } catch (e) {
    big = e instanceof WebAssembly.RuntimeError ? `trap: ${e.message}` : e.code === 'Memory' ? 'refused' : `error: ${e.message}`;
  }
  // The module goes on: a small machine runs.
  const m = new Machine(x, { ramSize: 64n << 20n, devices: 0, cpus: 1 });
  check(m.loadRaw(R, new Uint8Array(new Uint32Array(LOOP).buffer), BigInt(R)), 'program outside RAM');
  const stop = m.run(1 << 16);
  console.log(JSON.stringify({ build, cpus, big, stop, memoryMiB: Math.floor(x.memory.buffer.byteLength / 2 ** 20) }));
}

if (process.argv[2] === '--child') {
  await child(process.argv[3], Number(process.argv[4]));
} else {
  run(async () => {
    const failures = [];
    for (const [build, path] of Object.entries(BUILDS)) {
      check(existsSync(path), `the ${build} build is missing (${path})`);
      for (const cpus of [1, 2]) {
        const r = spawnSync(process.execPath, [fileURLToPath(import.meta.url), '--child', build, String(cpus)], { encoding: 'utf8', timeout: CHILD_MS });
        let out = null;
        try {
          out = JSON.parse(r.stdout.trim().split('\n').at(-1) ?? '');
        } catch {}
        const name = `${build} build, ${cpus} core${cpus > 1 ? 's' : ''}`;
        if (!out) {
          failures.push(`${name}: no result (exit ${r.status}${r.signal ? `, ${r.signal}` : ''})\n${(r.stderr ?? '').split('\n').slice(-8).join('\n')}`);
          continue;
        }
        console.log(`${name}: a 2 GiB machine with 1 GiB left: ${out.big}; then a small machine ran (${out.stop}); memory ${out.memoryMiB} MiB`);
        if (out.big !== 'refused') failures.push(`${name}: the 2 GiB machine ended as "${out.big}", expected refused`);
        if (out.stop !== 'Budget') failures.push(`${name}: the small machine stopped with ${out.stop}`);
      }
    }
    if (failures.length) throw new Fail(failures.join('\n'));
    console.log('a machine whose RAM cannot be had is refused with a reason, never a trap, and the module goes on (ADR 0107)');
  });
}
