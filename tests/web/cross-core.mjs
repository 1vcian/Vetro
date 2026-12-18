#!/usr/bin/env node
// Cross-core tests in V8 (Node) with the threads build of vetro-wasm: the
// cores in Workers, the JIT of each core on its own JS engine, the guest RAM
// through the software TLB (the browser's path). The same programs as
// crates/vetro-machine/tests/cross_core_code.rs and the later shapes of
// crates/vetro-machine/tests/litmus.rs, on the same harness
// (crates/vetro-machine/tests/common/mod.rs explains it).
//
// - Code modified across cores (ADR 0093): core 0 rewrites a function core 1
//   has translated (`DC CVAU; DSB ISH; IC IVAU; DSB ISH`, then a flag);
//   core 1 sees the flag, executes `ISB` and calls it: it must run the new
//   code. Interpreter, JIT and both mixed; the function alone in its page or
//   in the page of the running code; with and without the writer running
//   it. Without the reader's `ISB` the old code is allowed: only recorded.
// - Litmus shapes: LB+dmbs, LB+datas, MP+dmb+addr, 2+2W+dmbs, S+dmbs,
//   R+dmbs, CoRR, CoWR, CoRW, IRIW+dmbs, IRIW+addrs (four cores),
//   WRC+data+addr (three), Peterson's lock: the outcomes the Arm memory model
//   forbids never appear.
//
// Every run has a time limit, and a watchdog (watchdog.mjs) fails a stalled
// test within minutes, saying where it was.
//
//   node tests/web/cross-core.mjs [--wasm FILE] [--only smc|litmus] [--peterson-stress RUNS]

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { instantiate, Machine } from '../../web/node/vetro.mjs';
import { check, Fail, root, run } from './lib.mjs';
import { watchdog } from './watchdog.mjs';

const R = 0x4000_0000;
const args = process.argv.slice(2);
const wasmPath = args.includes('--wasm') ? args[args.indexOf('--wasm') + 1]
  : join(root, 'target/wasm32-unknown-unknown/release/vetro_wasm_threads.wasm');
const only = args.includes('--only') ? args[args.indexOf('--only') + 1] : null;

/** Longest one program may run. */
const RUN_MS = 120_000;

let current = null;
const wd = watchdog({
  name: 'cross-core.mjs',
  stallMs: 90_000,
  totalMs: args.includes('--peterson-stress') ? 3_600_000 : 900_000,
  describe: () => current?.parallelState() ?? '(no machine)',
});

// Encodings from tools/a64asm.sh; the sources are in
// crates/vetro-machine/tests/common/mod.rs (HARNESS), litmus.rs (the
// bodies) and cross_core_code.rs (SMC_WRITER, SMC_READER, SMC_F0).
const HARNESS = [
  0xd2a80014, // mov x20, #0x40000000        // =1073741824
  0xd2a10001, // mov x1, #0x8000000          // =134217728
  0x52800042, // mov w2, #0x2                // =2
  0xb9000022, // str w2, [x1]
  0xf9440695, // ldr x21, [x20, #0x808]
  0xd2800036, // mov x22, #0x1               // =1
  0xeb1502df, // cmp x22, x21
  0x5400012a, // b.ge 0x40 <both>
  0xd2800060, // mov x0, #0x3                // =3
  0xf2b88000, // movk x0, #0xc400, lsl #16
  0xaa1603e1, // mov x1, x22
  0x100000a2, // adr x2, 0x40 <both>
  0xd2800003, // mov x3, #0x0                // =0
  0xd4000002, // hvc #0
  0x910006d6, // add x22, x22, #0x1
  0x17fffff7, // b 0x18 <on>
  0xd2a80014, // mov x20, #0x40000000        // =1073741824
  0xd53800ad, // mrs x13, MPIDR_EL1
  0x92401dad, // and x13, x13, #0xff
  0xf9440695, // ldr x21, [x20, #0x808]
  0xf944029a, // ldr x26, [x20, #0x800]
  0xf9440a93, // ldr x19, [x20, #0x810]
  0xf9440e97, // ldr x23, [x20, #0x818]
  0xf9441296, // ldr x22, [x20, #0x820]
  0x91404298, // add x24, x20, #0x10, lsl #12 // =0x10000
  0x91100299, // add x25, x20, #0x400
  0x8b0d2339, // add x25, x25, x13, lsl #8
  0xd2800009, // mov x9, #0x0                // =0
  0x8b090f0a, // add x10, x24, x9, lsl #3
  0xc85ffd4b, // ldaxr x11, [x10]
  0x9100056b, // add x11, x11, #0x1
  0xc80cfd4b, // stlxr w12, x11, [x10]
  0x35ffffac, // cbnz w12, 0x74 <inc>
  0xc8dffd4b, // ldar x11, [x10]
  0xeb15017f, // cmp x11, x21
  0x54ffffcb, // b.lt 0x84 <wait>
  0xeb1a013f, // cmp x9, x26
  0x54000260, // b.eq 0xe0 <done>
  0x9140828e, // add x14, x20, #0x20, lsl #12 // =0x20000
  0x8b090dce, // add x14, x14, x9, lsl #3
  0x9140c28f, // add x15, x20, #0x30, lsl #12 // =0x30000
  0x8b090def, // add x15, x15, x9, lsl #3
  0x91410291, // add x17, x20, #0x40, lsl #12 // =0x40000
  0x8b090e31, // add x17, x17, x9, lsl #3
  0xd2800030, // mov x16, #0x1               // =1
  0xd2800052, // mov x18, #0x2               // =2
  0x910005a5, // add x5, x13, #0x1
  0x9b097ca5, // mul x5, x5, x9
  0xca450ca5, // eor x5, x5, x5, lsr #3
  0x8a1300a5, // and x5, x5, x19
  0xb4000065, // cbz x5, 0xd4 <body>
  0xd10004a5, // sub x5, x5, #0x1
  0x17fffffe, // b 0xc8 <delay>
  0xd63f0320, // blr x25
  0x91000529, // add x9, x9, #0x1
  0x17ffffe5, // b 0x70 <loop>
  0xb500008d, // cbnz x13, 0xf0 <park>
  0xd2800100, // mov x0, #0x8                // =8
  0xf2b08000, // movk x0, #0x8400, lsl #16
  0xd4000002, // hvc #0
  0xd503207f, // wfi
  0x17ffffff, // b 0xf0 <park>
];

const LB_DMB_0 = [
  0xf94001c2, // ldr x2, [x14]
  0xd5033bbf, // dmb ish
  0xf90001f0, // str x16, [x15]
  0xf9000222, // str x2, [x17]
  0xd65f03c0, // ret
];

const LB_DMB_1 = [
  0xf94001e2, // ldr x2, [x15]
  0xd5033bbf, // dmb ish
  0xf90001d0, // str x16, [x14]
  0x91404226, // add x6, x17, #0x10, lsl #12 // =0x10000
  0xf90000c2, // str x2, [x6]
  0xd65f03c0, // ret
];

const LB_DATA_0 = [
  0xf94001c2, // ldr x2, [x14]
  0xca020043, // eor x3, x2, x2
  0x91000463, // add x3, x3, #0x1
  0xf90001e3, // str x3, [x15]
  0xf9000222, // str x2, [x17]
  0xd65f03c0, // ret
];

const LB_DATA_1 = [
  0xf94001e2, // ldr x2, [x15]
  0xca020043, // eor x3, x2, x2
  0x91000463, // add x3, x3, #0x1
  0xf90001c3, // str x3, [x14]
  0x91404226, // add x6, x17, #0x10, lsl #12 // =0x10000
  0xf90000c2, // str x2, [x6]
  0xd65f03c0, // ret
];

const MP_READ_ADDR = [
  0xf94001c2, // ldr x2, [x14]
  0xca020044, // eor x4, x2, x2
  0xf86469e3, // ldr x3, [x15, x4]
  0xf9000222, // str x2, [x17]
  0x91404226, // add x6, x17, #0x10, lsl #12 // =0x10000
  0xf90000c3, // str x3, [x6]
  0xd65f03c0, // ret
];

const MP_WRITE_DMB = [
  0xf90001f0, // str x16, [x15]
  0xd5033bbf, // dmb ish
  0xf90001d0, // str x16, [x14]
  0xd65f03c0, // ret
];

const W22_0 = [
  0xf90001d0, // str x16, [x14]
  0xd5033bbf, // dmb ish
  0xf90001f2, // str x18, [x15]
  0xd65f03c0, // ret
];

const W22_1 = [
  0xf90001f0, // str x16, [x15]
  0xd5033bbf, // dmb ish
  0xf90001d2, // str x18, [x14]
  0xd65f03c0, // ret
];

const S_0 = [
  0xf90001d2, // str x18, [x14]
  0xd5033bbf, // dmb ish
  0xf90001f0, // str x16, [x15]
  0xd65f03c0, // ret
];

const S_1 = [
  0xf94001e2, // ldr x2, [x15]
  0xd5033bbf, // dmb ish
  0xf90001d0, // str x16, [x14]
  0xf9000222, // str x2, [x17]
  0xd65f03c0, // ret
];

const R_0 = [
  0xf90001d0, // str x16, [x14]
  0xd5033bbf, // dmb ish
  0xf90001f0, // str x16, [x15]
  0xd65f03c0, // ret
];

const R_1 = [
  0xf90001f2, // str x18, [x15]
  0xd5033bbf, // dmb ish
  0xf94001c2, // ldr x2, [x14]
  0xf9000222, // str x2, [x17]
  0xd65f03c0, // ret
];

const STORE1_X = [
  0xf90001d0, // str x16, [x14]
  0xd65f03c0, // ret
];

const STORE1_Y = [
  0xf90001f0, // str x16, [x15]
  0xd65f03c0, // ret
];

const STORE2_X = [
  0xf90001d2, // str x18, [x14]
  0xd65f03c0, // ret
];

const CORR_1 = [
  0xf94001c2, // ldr x2, [x14]
  0xf94001c3, // ldr x3, [x14]
  0xf9000222, // str x2, [x17]
  0x91404226, // add x6, x17, #0x10, lsl #12 // =0x10000
  0xf90000c3, // str x3, [x6]
  0xd65f03c0, // ret
];

const COWR_0 = [
  0xf90001d0, // str x16, [x14]
  0xf94001c2, // ldr x2, [x14]
  0xf9000222, // str x2, [x17]
  0xd65f03c0, // ret
];

const CORW_0 = [
  0xf94001c2, // ldr x2, [x14]
  0xf90001d0, // str x16, [x14]
  0xf9000222, // str x2, [x17]
  0xd65f03c0, // ret
];

const IRIW_DMB_2 = [
  0xf94001c2, // ldr x2, [x14]
  0xd5033bbf, // dmb ish
  0xf94001e3, // ldr x3, [x15]
  0xf9000222, // str x2, [x17]
  0x91404226, // add x6, x17, #0x10, lsl #12 // =0x10000
  0xf90000c3, // str x3, [x6]
  0xd65f03c0, // ret
];

const IRIW_DMB_3 = [
  0xf94001e2, // ldr x2, [x15]
  0xd5033bbf, // dmb ish
  0xf94001c3, // ldr x3, [x14]
  0x91408226, // add x6, x17, #0x20, lsl #12 // =0x20000
  0xf90000c2, // str x2, [x6]
  0x9140c226, // add x6, x17, #0x30, lsl #12 // =0x30000
  0xf90000c3, // str x3, [x6]
  0xd65f03c0, // ret
];

const IRIW_ADDR_2 = [
  0xf94001c2, // ldr x2, [x14]
  0xca020044, // eor x4, x2, x2
  0xf86469e3, // ldr x3, [x15, x4]
  0xf9000222, // str x2, [x17]
  0x91404226, // add x6, x17, #0x10, lsl #12 // =0x10000
  0xf90000c3, // str x3, [x6]
  0xd65f03c0, // ret
];

const IRIW_ADDR_3 = [
  0xf94001e2, // ldr x2, [x15]
  0xca020044, // eor x4, x2, x2
  0xf86469c3, // ldr x3, [x14, x4]
  0x91408226, // add x6, x17, #0x20, lsl #12 // =0x20000
  0xf90000c2, // str x2, [x6]
  0x9140c226, // add x6, x17, #0x30, lsl #12 // =0x30000
  0xf90000c3, // str x3, [x6]
  0xd65f03c0, // ret
];

const WRC_1 = [
  0xf94001c2, // ldr x2, [x14]
  0xca020043, // eor x3, x2, x2
  0x91000463, // add x3, x3, #0x1
  0xf90001e3, // str x3, [x15]
  0xf9000222, // str x2, [x17]
  0xd65f03c0, // ret
];

const WRC_2 = [
  0xf94001e2, // ldr x2, [x15]
  0xca020044, // eor x4, x2, x2
  0xf86469c3, // ldr x3, [x14, x4]
  0x91404226, // add x6, x17, #0x10, lsl #12 // =0x10000
  0xf90000c2, // str x2, [x6]
  0x91408226, // add x6, x17, #0x20, lsl #12 // =0x20000
  0xf90000c3, // str x3, [x6]
  0xd65f03c0, // ret
];

// Peterson's lock with a barrier between the flag and the turn (see
// PETERSON in crates/vetro-machine/tests/litmus.rs for why it is needed).
const PETERSON = [
  0x91424286, // add x6, x20, #0x90, lsl #12 // =0x90000
  0xd2800027, // mov x7, #0x1                // =1
  0xcb0d00e7, // sub x7, x7, x13
  0x8b0d18c2, // add x2, x6, x13, lsl #6
  0x8b0718c3, // add x3, x6, x7, lsl #6
  0xd2800208, // mov x8, #0x10               // =16
  0xf9000050, // str x16, [x2]
  0xd5033bbf, // dmb ish
  0xf90040c7, // str x7, [x6, #0x80]
  0xd5033bbf, // dmb ish
  0xf9400064, // ldr x4, [x3]
  0xb4000084, // cbz x4, 0x3c <enter>
  0xf94040c4, // ldr x4, [x6, #0x80]
  0xeb07009f, // cmp x4, x7
  0x54ffff80, // b.eq 0x28 <spin>
  0xd5033bbf, // dmb ish
  0xf94060c4, // ldr x4, [x6, #0xc0]
  0x91000484, // add x4, x4, #0x1
  0xf90060c4, // str x4, [x6, #0xc0]
  0xd5033bbf, // dmb ish
  0xf900005f, // str xzr, [x2]
  0xf1000508, // subs x8, x8, #0x1
  0x54fffe01, // b.ne 0x18 <again>
  0xd65f03c0, // ret
];

// The version without that barrier (lost one increment in 64000 in CI run
// 50356996757 on arm64): the Arm memory model allows it; only recorded.
const PETERSON_UNORDERED = [
  0x91424286, // add x6, x20, #0x90, lsl #12 // =0x90000
  0xd2800027, // mov x7, #0x1                // =1
  0xcb0d00e7, // sub x7, x7, x13
  0x8b0d18c2, // add x2, x6, x13, lsl #6
  0x8b0718c3, // add x3, x6, x7, lsl #6
  0xd2800208, // mov x8, #0x10               // =16
  0xf9000050, // str x16, [x2]
  0xf90040c7, // str x7, [x6, #0x80]
  0xd5033bbf, // dmb ish
  0xf9400064, // ldr x4, [x3]
  0xb4000084, // cbz x4, 0x38 <enter>
  0xf94040c4, // ldr x4, [x6, #0x80]
  0xeb07009f, // cmp x4, x7
  0x54ffff80, // b.eq 0x24 <spin>
  0xd5033bbf, // dmb ish
  0xf94060c4, // ldr x4, [x6, #0xc0]
  0x91000484, // add x4, x4, #0x1
  0xf90060c4, // str x4, [x6, #0xc0]
  0xd5033bbf, // dmb ish
  0xf900005f, // str xzr, [x2]
  0xf1000508, // subs x8, x8, #0x1
  0x54fffe21, // b.ne 0x18 <again>
  0xd65f03c0, // ret
];

const SMC_WRITER = [
  0xaa1e03fc, // mov x28, x30
  0x91000528, // add x8, x9, #0x1
  0x91408286, // add x6, x20, #0x20, lsl #12 // =0x20000
  0x910100c7, // add x7, x6, #0x40
  0xc8dffcc2, // ldar x2, [x6]
  0xeb08005f, // cmp x2, x8
  0x54ffffc1, // b.ne 0x10 <wait>
  0x180001c5, // ldr w5, 0x54 <tmpl>
  0x2a0814a5, // orr w5, w5, w8, lsl #5
  0xb90002c5, // str w5, [x22]
  0xd50b7b36, // dc cvau, x22
  0xd5033b9f, // dsb ish
  0xd50b7536, // ic ivau, x22
  0xd5033b9f, // dsb ish
  0x360000b7, // tbz w23, #0x0, 0x4c <publish>
  0xd5033fdf, // isb
  0xd63f02c0, // blr x22
  0x91408223, // add x3, x17, #0x20, lsl #12 // =0x20000
  0xf9000060, // str x0, [x3]
  0xc89ffce8, // stlr x8, [x7]
  0xd65f0380, // ret x28
  0xd2800000, // mov x0, #0x0                // =0
];

const SMC_READER = [
  0xaa1e03fc, // mov x28, x30
  0x91000528, // add x8, x9, #0x1
  0x91408286, // add x6, x20, #0x20, lsl #12 // =0x20000
  0x910100c7, // add x7, x6, #0x40
  0x36080057, // tbz w23, #0x1, 0x18 <a>
  0xd5033fdf, // isb
  0xd63f02c0, // blr x22
  0xf9000220, // str x0, [x17]
  0xc89ffcc8, // stlr x8, [x6]
  0xc8dffce2, // ldar x2, [x7]
  0xeb08005f, // cmp x2, x8
  0x54ffffc1, // b.ne 0x24 <wait>
  0x36080057, // tbz w23, #0x1, 0x38 <b>
  0xd5033fdf, // isb
  0xd63f02c0, // blr x22
  0x91404223, // add x3, x17, #0x10, lsl #12 // =0x10000
  0xf9000060, // str x0, [x3]
  0xd65f0380, // ret x28
];

const SMC_F0 = [
  0xd2800000, // mov x0, #0x0                // =0
  0xd65f03c0, // ret
];

const words = (bytes) => Array.from(new BigUint64Array(bytes.buffer, bytes.byteOffset, bytes.length / 8), Number);
const u32s = (code) => new Uint8Array(new Uint32Array(code).buffer);
const u64s = (vals) => new Uint8Array(new BigUint64Array(vals.map(BigInt)).buffer);

/**
 * Runs `bodies` (one per core) on the harness up to the power-off, core 0
 * with the JIT if `jit0`, the other cores (Workers) with it if `jitN`;
 * `extra`: [pa, code] pairs written before. Returns the 64-bit words of
 * `reads` ([pa, count] pairs), read before the machine is freed.
 */
async function runHarness(x, bodies, { n, skew = 0, mode = 0, param = 0 }, [jit0, jitN], label, reads, extra = []) {
  const m = new Machine(x, { ramSize: 1n << 20n, devices: 0, cpus: bodies.length });
  current = m;
  try {
    check(m.loadRaw(R, u32s(HARNESS), BigInt(R)), 'harness outside RAM');
    bodies.forEach((b, k) => {
      check(b.length <= 64, `body ${k} longer than its slot`);
      check(m.loadRaw(R + 0x400 + 0x100 * k, u32s(b)), 'body outside RAM');
    });
    for (const [pa, code] of extra) check(m.loadRaw(pa, u32s(code)), 'code outside RAM');
    check(m.loadRaw(R + 0x800, u64s([n, bodies.length, skew, mode, param])), 'data outside RAM');
    if (jit0) m.setJit(1, 1);
    wd.phase(`${label}: startParallel`);
    await m.startParallel({ jit: jitN ? { threshold: 1, batch: 1 } : null });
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
    await m.stopParallel();
    check(stop === 'PowerOff', `${label}: stop ${stop}`);
    return reads.map(([pa, count]) => {
      const b = m.readPhys(pa, 8 * count);
      check(b !== null, `${label}: readPhys(0x${pa.toString(16)}) outside RAM`);
      return words(b);
    });
  } finally {
    wd.phase(`${label}: free`);
    if (m.parallel) await m.stopParallel();
    m.free();
  }
}

/** Engines of (core 0, the other cores). */
const ENGINES = [
  ['interpreter', [false, false]],
  ['JIT', [true, true]],
  ['core 0 interpreted, the others JIT', [false, true]],
  ['core 0 JIT, the others interpreted', [true, false]],
];

const res = (k, n) => [R + 0x4_0000 + 0x1_0000 * k, n];
const xs = (n) => [R + 0x2_0000, n];
const ys = (n) => [R + 0x3_0000, n];

// ---- Code modified across cores ---------------------------------------------

const WRITER_RUNS = 1;
const ISB = 2;
const PLACES = [['own page', R + 0x8000], ['page of the running code', R + 0xf00]];
const SMC_SCHEDULES = [[800, 0], [400, 63]];

async function smc(x) {
  const bad = [];
  for (const mode of [ISB, ISB | WRITER_RUNS, 0]) {
    for (const [engine, jits] of ENGINES) {
      for (const [place, f] of PLACES) {
        const seen = { before: [0, 0, 0], after: [0, 0, 0], writer: [0, 0, 0] };
        for (const [n, skew] of SMC_SCHEDULES) {
          const label = `code across cores, mode ${mode}, ${engine}, f in the ${place}, ${n} iterations, skew ${skew}`;
          const [r0, r1, r2] = await runHarness(x, [SMC_WRITER, SMC_READER], { n, skew, mode, param: f }, jits, label,
            [res(0, n), res(1, n), res(2, n)], [[f, SMC_F0]]);
          for (let i = 0; i < n; i++) {
            const g = i + 1;
            const results = [['before', r0[i], g - 1], ['after', r1[i], g]];
            if (mode & WRITER_RUNS) results.push(['writer', r2[i], g]);
            for (const [what, got, want] of results) {
              const k = got === want ? 0 : got + 1 === want ? 1 : 2;
              seen[what][k]++;
              if (k !== 0 && (mode & ISB) && bad.length < 20) {
                bad.push(`${label}: ${what}: iteration ${i} returned ${got}, the current generation is ${want}`);
              }
            }
          }
        }
        console.log(`code across cores, mode ${mode} (${engine}, f in the ${place}): [current, previous, other] = ${JSON.stringify(seen)}`);
      }
    }
  }
  check(bad.length === 0, `stale code executed after the required sequence:\n${bad.join('\n')}`);
}

// ---- Litmus shapes ----------------------------------------------------------

const eq = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);

const SHAPES = [
  ['LB+dmbs', [LB_DMB_0, LB_DMB_1], (n) => [res(0, n), res(1, n)], [1, 1]],
  ['LB+datas', [LB_DATA_0, LB_DATA_1], (n) => [res(0, n), res(1, n)], [1, 1]],
  ['MP+dmb+addr', [MP_READ_ADDR, MP_WRITE_DMB], (n) => [res(0, n), res(1, n)], [1, 0]],
  ['2+2W+dmbs', [W22_0, W22_1], (n) => [xs(n), ys(n)], [1, 1]],
  ['S+dmbs', [S_0, S_1], (n) => [res(0, n), xs(n)], [1, 2]],
  ['R+dmbs', [R_0, R_1], (n) => [ys(n), res(0, n)], [2, 0]],
  ['CoRR', [STORE1_X, CORR_1], (n) => [res(0, n), res(1, n)], [1, 0]],
  ['CoWR', [COWR_0, STORE2_X], (n) => [res(0, n), xs(n)], [2, 1]],
  ['CoRW', [CORW_0, STORE2_X], (n) => [res(0, n), xs(n)], [2, 2]],
  ['IRIW+dmbs', [STORE1_X, STORE1_Y, IRIW_DMB_2, IRIW_DMB_3], (n) => [res(0, n), res(1, n), res(2, n), res(3, n)], [1, 0, 1, 0]],
  ['IRIW+addrs', [STORE1_X, STORE1_Y, IRIW_ADDR_2, IRIW_ADDR_3], (n) => [res(0, n), res(1, n), res(2, n), res(3, n)], [1, 0, 1, 0]],
  ['WRC+data+addr', [STORE1_X, WRC_1, WRC_2], (n) => [res(0, n), res(1, n), res(2, n)], [1, 1, 0]],
];
const LITMUS_SCHEDULES = [[2000, 0], [500, 63]];
const LITMUS_ENGINES = ENGINES.slice(0, 3);

async function litmus(x) {
  for (const [name, bodies, reads, forbidden] of SHAPES) {
    for (const [engine, jits] of LITMUS_ENGINES) {
      const seen = new Map();
      for (const [n, skew] of LITMUS_SCHEDULES) {
        const label = `${name} (${engine}, ${n} iterations, skew ${skew})`;
        const cols = await runHarness(x, bodies, { n, skew }, jits, label, reads(n));
        for (let i = 0; i < n; i++) {
          const o = cols.map((c) => c[i]);
          check(!eq(o, forbidden), `${label}: forbidden outcome ${o} at iteration ${i}`);
          const k = o.join(' ');
          seen.set(k, (seen.get(k) ?? 0) + 1);
        }
      }
      console.log(`${name} (${engine}): ${JSON.stringify(Object.fromEntries(seen))}`);
    }
  }
  for (const [engine, jits] of LITMUS_ENGINES) {
    for (const [n, skew] of LITMUS_SCHEDULES) {
      const label = `Peterson (${engine}, ${n} iterations, skew ${skew})`;
      const [[count]] = await runHarness(x, [PETERSON, PETERSON], { n, skew }, jits, label, [[R + 0x9_00c0, 1]]);
      console.log(`${label}: ${count} of ${2 * 16 * n}`);
      check(count === 2 * 16 * n, `${label}: lost increments, ${count} of ${2 * 16 * n}`);
    }
  }
  for (const [engine, jits] of LITMUS_ENGINES) {
    let lost = 0;
    for (const [n, skew] of LITMUS_SCHEDULES) {
      const [[count]] = await runHarness(x, [PETERSON_UNORDERED, PETERSON_UNORDERED], { n, skew }, jits,
        `Peterson without the store order (${engine}, ${n} iterations, skew ${skew})`, [[R + 0x9_00c0, 1]]);
      lost += 2 * 16 * n - count;
    }
    console.log(`Peterson without the store order (${engine}): ${lost} increments lost (allowed, recorded)`);
  }
}

/**
 * `--peterson-stress RUNS` (CI experiments): both versions of Peterson's
 * lock, RUNS times 8192 iterations each (16 acquisitions per core per
 * iteration), with the engines given; the barriered one must lose nothing.
 */
async function petersonStress(x, runs) {
  for (const [engine, jits] of [['JIT', [true, true]], ['interpreter', [false, false]]]) {
    for (const [name, body, required] of [['Peterson', PETERSON, true], ['Peterson without the store order', PETERSON_UNORDERED, false]]) {
      let lost = 0;
      let bad = 0;
      const n = 8192;
      for (let r = 0; r < runs; r++) {
        const label = `${name} stress (${engine}) #${r}`;
        const [[count]] = await runHarness(x, [body, body], { n, skew: r % 2 ? 15 : 0 }, jits, label, [[R + 0x9_00c0, 1]]);
        lost += 2 * 16 * n - count;
        if (count !== 2 * 16 * n) bad++;
      }
      console.log(`${name} stress (${engine}): ${runs} runs of ${2 * 16 * n} increments, ${lost} lost in ${bad} runs`);
      if (required) check(lost === 0, `${name} stress (${engine}): ${lost} increments lost`);
    }
  }
}

run(async () => {
  if (!existsSync(wasmPath)) throw new Fail(`${wasmPath} missing: tools/wasm-threads.sh`);
  const { exports: x } = await instantiate(readFileSync(wasmPath));
  if (args.includes('--peterson-stress')) {
    await petersonStress(x, Number(args[args.indexOf('--peterson-stress') + 1]));
  } else {
    if (only !== 'litmus') await smc(x);
    if (only !== 'smc') await litmus(x);
  }
  current = null;
  wd.stop();
});
