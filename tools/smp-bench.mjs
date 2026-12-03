#!/usr/bin/env node
// Scaling of the guest's cores (ADR 0042): the M3 guest kernel under
// vetro-wasm in Node, booted with N cores (in turns, or in parallel with the
// threads build), then the same shell workloads run as 1 job and as K jobs
// at once. With perfect scaling K jobs on K cores take the wall time of one.
//
//   node tools/smp-bench.mjs [--wasm FILE] [--kernel DIR] [--cpus N]
//                            [--parallel] [--interp] [--jobs K] [--host-ms MS]
//
// --jobs defaults to the core count. --host-ms: after every `run` the host's
// thread stays out of it for MS milliseconds, as the page's loop does with
// its own work (a core 0 waiting in WFI is then at the host, ADR 0042). Prints one line per workload
// (`SMP-BENCH {...}` JSON: wall seconds for 1 and K jobs, MIPS, throughput
// = K * t1 / tK, pace = guest seconds per wall second) and a summary.
// Needs target/guest-kernel (tools/guest-kernel/build.sh) and, with
// --parallel, the threads build (tools/wasm-threads.sh).

import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { performance } from 'node:perf_hooks';
import { instantiate, Machine } from '../web/node/vetro.mjs';

const PROMPT = '# \x1b[6n';
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const opt = (name, def) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : def;
};
const parallel = args.includes('--parallel');
const cpus = Number(opt('--cpus', '1'));
const jobs = Number(opt('--jobs', String(cpus)));
const jit = !args.includes('--interp');
const defWasm = `target/wasm32-unknown-unknown/release/${parallel ? 'vetro_wasm_threads' : 'vetro_wasm'}.wasm`;
const wasmPath = opt('--wasm', join(root, defWasm));
const kernelDir = opt('--kernel', join(root, 'target/guest-kernel'));
const hostMs = Number(opt('--host-ms', '0'));
const nap = new Int32Array(new SharedArrayBuffer(4));

/** Each job's command (a few seconds of guest work each with the JIT). */
const WORKLOADS = [
  ['sha256', 'for i in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16; do sha256sum /bin/busybox > /dev/null; done'],
  ['shell loop', 'i=0; while [ $i -lt 30000 ]; do i=$((i+1)); done'],
  ['fork+exec', 'for i in $(seq 150); do /bin/true; done'],
];

const { exports } = await instantiate(readFileSync(wasmPath));
const m = new Machine(exports, { cpus });
m.loadLinux(readFileSync(join(kernelDir, 'Image')), readFileSync(join(kernelDir, 'initramfs.cpio.gz')), 'console=ttyAMA0');
if (jit) m.setJit(64, 16);
if (parallel) await m.startParallel({ jit: jit ? { threshold: 64, batch: 16 } : null });
let log = '';
const until = (needle, from) => {
  for (;;) {
    const i = log.indexOf(needle, from);
    if (i >= 0) return i + needle.length;
    const stop = m.run(1_000_000);
    if (hostMs > 0) Atomics.wait(nap, 0, 0, hostMs);
    const out = m.consoleRead();
    if (out.length) log += Buffer.from(out.buffer, out.byteOffset, out.length).toString('latin1');
    if (stop !== 'Budget' && stop !== 'Idle') throw new Error(`${stop} while waiting for ${JSON.stringify(needle)}\n${log.slice(-2000)}`);
  }
};
const t0 = performance.now();
let at = until(PROMPT, 0);
const variant = `${cpus} core${cpus > 1 ? 's' : ''} ${cpus > 1 ? (parallel ? 'parallel' : 'turns') : ''} ${jit ? 'JIT' : 'interpreter'}${hostMs > 0 ? ` host ${hostMs} ms` : ''}`.replace(/ +/g, ' ');
console.log(`${variant}: boot to the prompt ${((performance.now() - t0) / 1000).toFixed(2)} s, ${m.steps} instructions`);

/** Runs `k` copies of `cmd` at once; { s, steps }. */
function timed(cmd, k) {
  const line = k === 1 ? `${cmd}; echo SMP-DONE-$((40+2))\n` : `for j in $(seq ${k}); do ( ${cmd} ) & done; wait; echo SMP-DONE-$((40+2))\n`;
  const s0 = m.steps;
  const g0 = m.guestNs;
  const t = performance.now();
  m.consoleWrite(line);
  at = until('SMP-DONE-42', at);
  at = until(PROMPT, at);
  const s = (performance.now() - t) / 1000;
  return { s, steps: Number(m.steps - s0), guest: Number(m.guestNs - g0) / 1e9 };
}

const results = [];
for (const [name, cmd] of WORKLOADS) {
  timed(cmd, 1); // warm-up: code translated, page cache filled
  const one = timed(cmd, 1);
  const many = timed(cmd, jobs);
  const r = {
    variant,
    workload: name,
    jobs,
    t1: +one.s.toFixed(3),
    tK: +many.s.toFixed(3),
    mips1: +(one.steps / one.s / 1e6).toFixed(1),
    mipsK: +(many.steps / many.s / 1e6).toFixed(1),
    throughput: +((jobs * one.s) / many.s).toFixed(2),
    // Guest seconds per wall second (the guest's clock against the host's).
    pace1: +(one.guest / one.s).toFixed(3),
    paceK: +(many.guest / many.s).toFixed(3),
  };
  results.push(r);
  console.log(`SMP-BENCH ${JSON.stringify(r)}`);
}
if (parallel) {
  const reports = await m.stopParallel();
  console.log(`cores 1..n executed: ${reports.map((r) => r.executed).join(', ')}`);
}
console.log(`${variant}: ${results.map((r) => `${r.workload} 1 job ${r.t1} s, ${jobs} jobs ${r.tK} s (x${r.throughput})`).join('; ')}`);
process.exit(0);
