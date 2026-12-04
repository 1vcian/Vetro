#!/usr/bin/env node
// ADR 0042: the litmus tests of the parallel cores in V8 (Node), with the
// threads build of vetro-wasm: core 1 in a Worker of its own, the JIT of each
// core on its own JS engine, the guest RAM reached through the software TLB
// (the browser's fast paths, which the native tests on wasmtime do not have).
// The same programs as crates/vetro-machine/tests/litmus.rs:
//
// - SB+dmbs: never both loads 0;
// - MP+dmbs, MP+rel+acq: never the flag without the data;
// - the exclusive counter: no lost increment (the store-exclusive is an
//   atomic compare-and-exchange inside the region).
//
// Plus the harness's own guards: a machine freed and then read (the cause of
// two six-hour hangs in CI, docs/progress/M4.md 2026-12-04) throws, and a
// watchdog (watchdog.mjs) fails a stalled run within minutes, saying in which
// phase and what the core Workers were doing.
//
//   node tests/web/litmus.mjs [--wasm FILE] [--repeat N]
//
// (default: the threads build; --repeat: the JIT runs of SB, MP and the
// counter N times over, a bounded stress of start, run, stop, read, free).

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { instantiate, Machine } from '../../web/node/vetro.mjs';
import { check, Fail, root, run } from './lib.mjs';
import { watchdog } from './watchdog.mjs';

const R = 0x4000_0000;
const args = process.argv.slice(2);
const wasmPath = args.includes('--wasm') ? args[args.indexOf('--wasm') + 1]
  : join(root, 'target/wasm32-unknown-unknown/release/vetro_wasm_threads.wasm');
const repeat = args.includes('--repeat') ? Number(args[args.indexOf('--repeat') + 1]) : 0;

/** Longest a litmus program may run (a few seconds on a 4-thread runner). */
const RUN_MS = 120_000;

/** The machine of the current phase, for the watchdog's report. */
let current = null;
const wd = watchdog({
  name: 'litmus.mjs',
  stallMs: 90_000,
  totalMs: 600_000,
  describe: () => current?.parallelState() ?? '(no machine)',
});

// Encodings from tools/a64asm.sh (see litmus.rs for the layout).
const SB = [
  0xd2a80014, // mov x20, #0x40000000        // =1073741824
  0xd2a10001, // mov x1, #0x8000000          // =134217728
  0x52800042, // mov w2, #0x2                // =2
  0xb9000022, // str w2, [x1]
  0xd2800060, // mov x0, #0x3                // =3
  0xf2b88000, // movk x0, #0xc400, lsl #16
  0xd2800021, // mov x1, #0x1                // =1
  0x10000062, // adr x2, 0x28 <both>
  0xd2800003, // mov x3, #0x0                // =0
  0xd4000002, // hvc #0
  0xd2a80014, // mov x20, #0x40000000        // =1073741824
  0xd53800ad, // mrs x13, MPIDR_EL1
  0x92401dad, // and x13, x13, #0xff
  0xd2800009, // mov x9, #0x0                // =0
  0x91404295, // add x21, x20, #0x10, lsl #12 // =0x10000
  0x91408296, // add x22, x20, #0x20, lsl #12 // =0x20000
  0x9140c297, // add x23, x20, #0x30, lsl #12 // =0x30000
  0x91410298, // add x24, x20, #0x40, lsl #12 // =0x40000
  0x91414299, // add x25, x20, #0x50, lsl #12 // =0x50000
  0xf944029a, // ldr x26, [x20, #0x800]
  0x8b090eaa, // add x10, x21, x9, lsl #3
  0xc85ffd4b, // ldaxr x11, [x10]
  0x9100056b, // add x11, x11, #0x1
  0xc80cfd4b, // stlxr w12, x11, [x10]
  0x35ffffac, // cbnz w12, 0x54 <loop+0x4>
  0xc8dffd4b, // ldar x11, [x10]
  0xf100097f, // cmp x11, #0x2
  0x54ffffcb, // b.lt 0x64 <loop+0x14>
  0xeb1a013f, // cmp x9, x26
  0x54000200, // b.eq 0xb4 <done>
  0x8b090ece, // add x14, x22, x9, lsl #3
  0x8b090eef, // add x15, x23, x9, lsl #3
  0xd2800030, // mov x16, #0x1               // =1
  0xb50000cd, // cbnz x13, 0x9c <core1>
  0xf90001d0, // str x16, [x14]
  0xd5033bbf, // dmb ish
  0xf94001f1, // ldr x17, [x15]
  0xf8297b11, // str x17, [x24, x9, lsl #3]
  0x14000005, // b 0xac <next>
  0xf90001f0, // str x16, [x15]
  0xd5033bbf, // dmb ish
  0xf94001d1, // ldr x17, [x14]
  0xf8297b31, // str x17, [x25, x9, lsl #3]
  0x91000529, // add x9, x9, #0x1
  0x17ffffe8, // b 0x50 <loop>
  0xb500008d, // cbnz x13, 0xc4 <park>
  0xd2800100, // mov x0, #0x8                // =8
  0xf2b08000, // movk x0, #0x8400, lsl #16
  0xd4000002, // hvc #0
  0xd503207f, // wfi
  0x17ffffff, // b 0xc4 <park>
];
const MP_DMB = [
  0xd2a80014, // mov x20, #0x40000000        // =1073741824
  0xd2a10001, // mov x1, #0x8000000          // =134217728
  0x52800042, // mov w2, #0x2                // =2
  0xb9000022, // str w2, [x1]
  0xd2800060, // mov x0, #0x3                // =3
  0xf2b88000, // movk x0, #0xc400, lsl #16
  0xd2800021, // mov x1, #0x1                // =1
  0x10000062, // adr x2, 0x28 <both>
  0xd2800003, // mov x3, #0x0                // =0
  0xd4000002, // hvc #0
  0xd2a80014, // mov x20, #0x40000000        // =1073741824
  0xd53800ad, // mrs x13, MPIDR_EL1
  0x92401dad, // and x13, x13, #0xff
  0xd2800009, // mov x9, #0x0                // =0
  0x91404295, // add x21, x20, #0x10, lsl #12 // =0x10000
  0x91408296, // add x22, x20, #0x20, lsl #12 // =0x20000
  0x9140c297, // add x23, x20, #0x30, lsl #12 // =0x30000
  0x91410298, // add x24, x20, #0x40, lsl #12 // =0x40000
  0x91414299, // add x25, x20, #0x50, lsl #12 // =0x50000
  0xf944029a, // ldr x26, [x20, #0x800]
  0x8b090eaa, // add x10, x21, x9, lsl #3
  0xc85ffd4b, // ldaxr x11, [x10]
  0x9100056b, // add x11, x11, #0x1
  0xc80cfd4b, // stlxr w12, x11, [x10]
  0x35ffffac, // cbnz w12, 0x54 <loop+0x4>
  0xc8dffd4b, // ldar x11, [x10]
  0xf100097f, // cmp x11, #0x2
  0x54ffffcb, // b.lt 0x64 <loop+0x14>
  0xeb1a013f, // cmp x9, x26
  0x54000200, // b.eq 0xb4 <done>
  0x8b090ece, // add x14, x22, x9, lsl #3
  0x8b090eef, // add x15, x23, x9, lsl #3
  0xd2800030, // mov x16, #0x1               // =1
  0xb50000ed, // cbnz x13, 0xa0 <writer>
  0xf94001d1, // ldr x17, [x14]
  0xd5033bbf, // dmb ish
  0xf94001f2, // ldr x18, [x15]
  0xf8297b11, // str x17, [x24, x9, lsl #3]
  0xf8297b32, // str x18, [x25, x9, lsl #3]
  0x14000004, // b 0xac <next>
  0xf90001f0, // str x16, [x15]
  0xd5033bbf, // dmb ish
  0xf90001d0, // str x16, [x14]
  0x91000529, // add x9, x9, #0x1
  0x17ffffe8, // b 0x50 <loop>
  0xb500008d, // cbnz x13, 0xc4 <park>
  0xd2800100, // mov x0, #0x8                // =8
  0xf2b08000, // movk x0, #0x8400, lsl #16
  0xd4000002, // hvc #0
  0xd503207f, // wfi
  0x17ffffff, // b 0xc4 <park>
];
const MP_RELACQ = [
  0xd2a80014, // mov x20, #0x40000000        // =1073741824
  0xd2a10001, // mov x1, #0x8000000          // =134217728
  0x52800042, // mov w2, #0x2                // =2
  0xb9000022, // str w2, [x1]
  0xd2800060, // mov x0, #0x3                // =3
  0xf2b88000, // movk x0, #0xc400, lsl #16
  0xd2800021, // mov x1, #0x1                // =1
  0x10000062, // adr x2, 0x28 <both>
  0xd2800003, // mov x3, #0x0                // =0
  0xd4000002, // hvc #0
  0xd2a80014, // mov x20, #0x40000000        // =1073741824
  0xd53800ad, // mrs x13, MPIDR_EL1
  0x92401dad, // and x13, x13, #0xff
  0xd2800009, // mov x9, #0x0                // =0
  0x91404295, // add x21, x20, #0x10, lsl #12 // =0x10000
  0x91408296, // add x22, x20, #0x20, lsl #12 // =0x20000
  0x9140c297, // add x23, x20, #0x30, lsl #12 // =0x30000
  0x91410298, // add x24, x20, #0x40, lsl #12 // =0x40000
  0x91414299, // add x25, x20, #0x50, lsl #12 // =0x50000
  0xf944029a, // ldr x26, [x20, #0x800]
  0x8b090eaa, // add x10, x21, x9, lsl #3
  0xc85ffd4b, // ldaxr x11, [x10]
  0x9100056b, // add x11, x11, #0x1
  0xc80cfd4b, // stlxr w12, x11, [x10]
  0x35ffffac, // cbnz w12, 0x54 <loop+0x4>
  0xc8dffd4b, // ldar x11, [x10]
  0xf100097f, // cmp x11, #0x2
  0x54ffffcb, // b.lt 0x64 <loop+0x14>
  0xeb1a013f, // cmp x9, x26
  0x540001c0, // b.eq 0xac <done>
  0x8b090ece, // add x14, x22, x9, lsl #3
  0x8b090eef, // add x15, x23, x9, lsl #3
  0xd2800030, // mov x16, #0x1               // =1
  0xb50000cd, // cbnz x13, 0x9c <writer>
  0xc8dffdd1, // ldar x17, [x14]
  0xf94001f2, // ldr x18, [x15]
  0xf8297b11, // str x17, [x24, x9, lsl #3]
  0xf8297b32, // str x18, [x25, x9, lsl #3]
  0x14000003, // b 0xa4 <next>
  0xf90001f0, // str x16, [x15]
  0xc89ffdd0, // stlr x16, [x14]
  0x91000529, // add x9, x9, #0x1
  0x17ffffea, // b 0x50 <loop>
  0xb500008d, // cbnz x13, 0xbc <park>
  0xd2800100, // mov x0, #0x8                // =8
  0xf2b08000, // movk x0, #0x8400, lsl #16
  0xd4000002, // hvc #0
  0xd503207f, // wfi
  0x17ffffff, // b 0xbc <park>
];
const ATOM = [
  0xd2a80014, // mov x20, #0x40000000        // =1073741824
  0xd2a10001, // mov x1, #0x8000000          // =134217728
  0x52800042, // mov w2, #0x2                // =2
  0xb9000022, // str w2, [x1]
  0xd2800060, // mov x0, #0x3                // =3
  0xf2b88000, // movk x0, #0xc400, lsl #16
  0xd2800021, // mov x1, #0x1                // =1
  0x10000062, // adr x2, 0x28 <both>
  0xd2800003, // mov x3, #0x0                // =0
  0xd4000002, // hvc #0
  0xd2a80014, // mov x20, #0x40000000        // =1073741824
  0xd53800ad, // mrs x13, MPIDR_EL1
  0x92401dad, // and x13, x13, #0xff
  0xf944029a, // ldr x26, [x20, #0x800]
  0x9141828a, // add x10, x20, #0x60, lsl #12 // =0x60000
  0x91404295, // add x21, x20, #0x10, lsl #12 // =0x10000
  0xd2800009, // mov x9, #0x0                // =0
  0x8b0d0d4e, // add x14, x10, x13, lsl #3
  0xf90005c9, // str x9, [x14, #0x8]
  0xc85f7d4b, // ldxr x11, [x10]
  0x9100056b, // add x11, x11, #0x1
  0xc80c7d4b, // stxr w12, x11, [x10]
  0x35ffffac, // cbnz w12, 0x4c <loop+0x4>
  0x91000529, // add x9, x9, #0x1
  0xeb1a013f, // cmp x9, x26
  0x54ffff21, // b.ne 0x48 <loop>
  0xc85ffeab, // ldaxr x11, [x21]
  0x9100056b, // add x11, x11, #0x1
  0xc80cfeab, // stlxr w12, x11, [x21]
  0x35ffffac, // cbnz w12, 0x68 <loop+0x20>
  0xb50000ed, // cbnz x13, 0x94 <park>
  0xc8dffeab, // ldar x11, [x21]
  0xf100097f, // cmp x11, #0x2
  0x54ffffcb, // b.lt 0x7c <loop+0x34>
  0xd2800100, // mov x0, #0x8                // =8
  0xf2b08000, // movk x0, #0x8400, lsl #16
  0xd4000002, // hvc #0
  0xd503207f, // wfi
  0x17ffffff, // b 0x94 <park>
];

/** `p`, or `late` if it does not settle within `ms` (the timer cleared either way). */
async function within(p, ms, late) {
  let timer;
  try {
    return await Promise.race([p, new Promise((ok) => (timer = setTimeout(() => ok(late), ms)))]);
  } finally {
    clearTimeout(timer);
  }
}

const words = (bytes) => Array.from(new BigUint64Array(bytes.buffer, bytes.byteOffset, bytes.length / 8), Number);

/**
 * Runs `code` (N at R+0x800) on two cores in parallel up to the power-off;
 * returns the 64-bit words of `reads` ([pa, count] pairs), read before the
 * machine is freed. (Until 2026-12-04 it returned a reader called after
 * `free`: on a freed machine `readPhys` waited forever on the board's lock
 * whose word the allocator had reused, or returned null.)
 */
async function runParallel(x, code, n, jit, label, reads) {
  const m = new Machine(x, { ramSize: 1n << 20n, devices: 0, cpus: 2 });
  current = m;
  try {
    const prog = new Uint8Array(new Uint32Array(code).buffer);
    check(m.loadRaw(R, prog, BigInt(R)), 'program outside RAM');
    check(m.loadRaw(R + 0x800, new Uint8Array(new BigUint64Array([BigInt(n)]).buffer)), 'N outside RAM');
    if (jit) m.setJit(1, 1);
    wd.phase(`${label}: startParallel`);
    await m.startParallel({ jit: jit ? { threshold: 1, batch: 1 } : null });
    wd.phase(`${label}: running`);
    let stop;
    const t0 = performance.now();
    for (;;) {
      stop = m.run(1 << 20);
      wd.beat();
      if (stop !== 'Budget' && stop !== 'Idle') break;
      if (performance.now() - t0 > RUN_MS) throw new Fail(`${label}: the program did not finish in ${RUN_MS / 1000} s\n${m.parallelState()}`);
    }
    wd.phase(`${label}: stopParallel`);
    const reports = await m.stopParallel();
    if (process.env.VETRO_LITMUS_DEBUG) console.log(JSON.stringify(m.jitStats()), JSON.stringify(reports.map((r) => r.jit)));
    check(stop === 'PowerOff', `${label}: stop ${stop}`);
    wd.phase(`${label}: reading the results`);
    return reads.map(([pa, count]) => {
      const b = m.readPhys(pa, 8 * count);
      check(b !== null, `${label}: readPhys(0x${pa.toString(16)}) outside RAM`);
      return words(b);
    });
  } finally {
    wd.phase(`${label}: free`);
    // A failure with the cores still in parallel: their Workers stop before
    // the machine goes (they run on its memory).
    if (m.parallel) await m.stopParallel();
    m.free();
  }
}

/** SB+dmbs: never both loads 0. */
async function sb(x, N, jit, tag) {
  const seen = [0, 0, 0, 0];
  for (let k = 0; k < 3; k++) {
    const [r0, r1] = await runParallel(x, SB, N, jit, `SB+dmbs (${tag}) #${k}`, [[R + 0x4_0000, N], [R + 0x5_0000, N]]);
    for (let i = 0; i < N; i++) seen[r0[i] * 2 + r1[i]]++;
  }
  console.log(`SB+dmbs (${tag}): r0r1 = 00: ${seen[0]}, 01: ${seen[1]}, 10: ${seen[2]}, 11: ${seen[3]}`);
  check(seen[0] === 0, `SB+dmbs: both loads saw 0 (${tag})`);
}

/** MP+dmbs, MP+rel+acq: never the flag without the data. */
async function mp(x, N, jit, tag) {
  for (const [name, code] of [['MP+dmbs', MP_DMB], ['MP+rel+acq', MP_RELACQ]]) {
    const seen = [0, 0, 0, 0];
    for (let k = 0; k < 3; k++) {
      const [flag, data] = await runParallel(x, code, N, jit, `${name} (${tag}) #${k}`, [[R + 0x4_0000, N], [R + 0x5_0000, N]]);
      for (let i = 0; i < N; i++) seen[flag[i] * 2 + data[i]]++;
    }
    console.log(`${name} (${tag}): flag,data = 00: ${seen[0]}, 01: ${seen[1]}, 10: ${seen[2]}, 11: ${seen[3]}`);
    check(seen[2] === 0, `${name}: the flag without the data (${tag})`);
  }
}

/** The exclusive counter: no lost increment. */
async function counter(x, A, jit, tag) {
  const [[total]] = await runParallel(x, ATOM, A, jit, `exclusive counter (${tag})`, [[R + 0x6_0000, 1]]);
  console.log(`exclusive counter (${tag}): ${total} of ${2 * A}`);
  check(total === 2 * A, `lost increments (${tag}): ${total} of ${2 * A}`);
}

run(async () => {
  if (!existsSync(wasmPath)) throw new Fail(`${wasmPath} missing: tools/wasm-threads.sh`);
  const { exports: x } = await instantiate(readFileSync(wasmPath));
  const N = 4000;
  // A freed machine is not read: every use throws (the litmus runs read
  // their results after `free` until 2026-12-04, which hung CI for hours).
  {
    wd.phase('a freed machine');
    const m = new Machine(x, { ramSize: 1n << 20n, devices: 0, cpus: 2 });
    m.free();
    let err = null;
    try {
      m.readPhys(R, 8);
    } catch (e) {
      err = e;
    }
    check(/after free/.test(err?.message), `readPhys on a freed machine: ${err ?? 'no error'}`);
    m.free();
    console.log('a freed machine: readPhys throws, a second free does nothing');
  }
  // A core Worker whose script does not load (in the browser: refused for
  // want of the isolation headers): `startParallel` rejects with the reason
  // instead of waiting forever, the cores are back in turns, and with the
  // right script they go parallel again and run the program to the end.
  {
    wd.phase('a core Worker that does not load');
    const m = new Machine(x, { ramSize: 1n << 20n, devices: 0, cpus: 2 });
    current = m;
    try {
      check(m.loadRaw(R, new Uint8Array(new Uint32Array(SB).buffer), BigInt(R)), 'program outside RAM');
      check(m.loadRaw(R + 0x800, new Uint8Array(new BigUint64Array([100n]).buffer)), 'N outside RAM');
      const bad = new URL('./no-such-core-worker.mjs', import.meta.url);
      const err = await within(m.startParallel({ workerUrl: bad }).then(() => 'started', (e) => e), 30_000, 'no answer in 30 s');
      check(err instanceof Error, `startParallel with a core Worker that does not load: ${err}`);
      check(!m.parallel, 'the cores still parallel after the failed start');
      await m.startParallel();
      let stop;
      const t0 = performance.now();
      while ((stop = m.run(1 << 20)) === 'Budget' || stop === 'Idle') {
        wd.beat();
        if (performance.now() - t0 > RUN_MS) throw new Fail('the program did not finish');
      }
      await m.stopParallel();
      check(stop === 'PowerOff', `stop ${stop} after the failed start`);
      console.log(`a core Worker that does not load: startParallel rejects (${err.message.split('\n')[0].slice(0, 120)}), the cores go parallel again afterwards`);
    } finally {
      if (m.parallel) await m.stopParallel();
      m.free();
    }
  }
  // A core Worker that dies after `ready` (a crash, a trap in its core): the
  // machine stops with a clear error (`run` throws it) instead of freezing
  // silently, the cores can be taken back, and the lost core's JIT is not
  // dropped on core 0's engine (where its module indices are other modules).
  // Red before: `run` went on answering 'Budget' with core 1's slot still on,
  // and `stopParallel` sent the lost core's module drops to core 0's engine.
  {
    wd.phase('a core Worker that dies after ready');
    const m = new Machine(x, { ramSize: 1n << 20n, devices: 0, cpus: 2 });
    current = m;
    try {
      check(m.loadRaw(R, new Uint8Array(new Uint32Array(ATOM).buffer), BigInt(R)), 'program outside RAM');
      check(m.loadRaw(R + 0x800, new Uint8Array(new BigUint64Array([1n << 40n]).buffer)), 'N outside RAM');
      m.setJit(1, 1);
      const dying = new URL('./dying-core-worker.mjs', import.meta.url);
      await m.startParallel({ jit: { threshold: 1, batch: 1 }, workerUrl: dying });
      let err = null;
      const t0 = performance.now();
      // Like the page's loop, which returns to its event loop between runs.
      while (performance.now() - t0 < 30_000) {
        try {
          m.run(1 << 20);
        } catch (e) {
          err = e;
          break;
        }
        wd.beat();
        await new Promise((ok) => setTimeout(ok, 0));
      }
      check(err instanceof Error && /^core 1 stopped/.test(err.message), `a core Worker that dies: run gave ${err ?? 'no error in 30 s'}`);
      let again = null;
      try {
        m.run(1000);
      } catch (e) {
        again = e;
      }
      check(again === err, 'run goes on after a core Worker died');
      const stray = x.jitEngine.stats.stray;
      const back = await within(m.stopParallel().then(() => true), 30_000, false);
      check(back, 'stopParallel after a core Worker died: no answer in 30 s');
      check(!m.parallel, 'the cores still parallel after stopParallel');
      check(x.jitEngine.stats.stray === stray, `core 0's engine got ${x.jitEngine.stats.stray - stray} drops of the lost core's modules`);
      console.log(`a core Worker that dies after ready: the machine stops (${err.message.split('\n')[0].slice(0, 120)}) after ${(performance.now() - t0).toFixed(0)} ms, the cores are taken back`);
    } finally {
      if (m.parallel) await m.stopParallel();
      m.free();
    }
  }
  for (const jit of [false, true]) {
    const tag = jit ? 'JIT' : 'interpreter';
    await sb(x, N, jit, tag);
    await mp(x, N, jit, tag);
    // The core Worker returns to its event loop while its core runs (V8
    // frees dead JIT code in tasks there): a ping is answered mid-run.
    {
      wd.phase(`core Worker ping (${tag})`);
      const m = new Machine(x, { ramSize: 1n << 20n, devices: 0, cpus: 2 });
      current = m;
      try {
        check(m.loadRaw(R, new Uint8Array(new Uint32Array(ATOM).buffer), BigInt(R)), 'program outside RAM');
        check(m.loadRaw(R + 0x800, new Uint8Array(new BigUint64Array([1n << 40n]).buffer)), 'N outside RAM');
        if (jit) m.setJit(1, 1);
        const total = x.jitEngine.budget;
        await m.startParallel({ jit: jit ? { threshold: 1, batch: 1 } : null });
        // One code budget per process (V8's limits), split between the two engines.
        check(x.jitEngine.budget === Math.floor(total / 2), `core 0's JIT budget ${x.jitEngine.budget} with the cores in parallel (total ${total})`);
        // Core 0 starts core 1 (CPU_ON), then both count for hours.
        for (let i = 0; i < 20; i++) {
          m.run(1 << 20);
          wd.beat();
        }
        const t0 = performance.now();
        const answered = await within(m.pingCores().then(() => true), 10_000, false);
        console.log(`core Worker ping (${tag}): ${answered ? `answered in ${(performance.now() - t0).toFixed(0)} ms` : 'no answer in 10 s'}`);
        check(answered, `the core Worker never returns to its event loop (${tag})`);
        await m.stopParallel();
        check(x.jitEngine.budget === total, `JIT budget ${x.jitEngine.budget} after the cores stopped, expected ${total}`);
      } finally {
        if (m.parallel) await m.stopParallel();
        m.free();
      }
    }
    await counter(x, jit ? 2_000_000 : 200_000, jit, tag);
  }
  // A bounded stress of the whole cycle (start, run, stop, read, free) with
  // the JIT: the cycle that hung CI.
  for (let r = 1; r <= repeat; r++) {
    await sb(x, N, true, `JIT, repeat ${r}`);
    await mp(x, N, true, `JIT, repeat ${r}`);
    await counter(x, 200_000, true, `JIT, repeat ${r}`);
  }
  current = null;
  wd.stop();
});
