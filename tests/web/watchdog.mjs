// A watchdog for the web tests in Node (tests/web): a test that stops making
// progress fails within minutes and says where it was, instead of hanging CI
// until the job's limit (litmus.mjs hung for six hours on a hosted runner,
// docs/progress/M4.md 2026-12-04).
//
// The test names its phases (`phase`) and beats while it advances (`beat`).
// Two observers:
//
// - the main thread's own timer, while its event loop runs: the test waits
//   for a promise that never settles (a message from a Worker that ended, a
//   lost wake-up). It prints the phase and `describe()` (e.g. the core
//   Workers' state) and exits with status 1;
// - a watchdog thread of its own (worker_threads), which needs nothing from
//   the main thread: the main thread is stuck in synchronous code (in
//   WebAssembly: a lock, an `Atomics.wait`, a loop), where no timer or
//   signal handler of Node runs. It prints the phase, the last `describe()`
//   taken while the main thread still ran, and kills the process.
//
// A hard limit for the whole test (`totalMs`) as well.

import { writeSync } from 'node:fs';
import { Worker } from 'node:worker_threads';

const PHASE_BYTES = 1024;
const STATE_BYTES = 16 << 10;
// Int32 slots: beat count, main thread's last tick (ms), phase length, state length.
const BEAT = 0;
const TICK = 1;
const PHASE_LEN = 2;
const STATE_LEN = 3;
const HEAD = 16;

const THREAD = `
const { workerData: { sab, name, stallMs, totalMs, t0 } } = require('node:worker_threads');
const { writeSync } = require('node:fs');
const i32 = new Int32Array(sab, 0, 4);
const bytes = new Uint8Array(sab);
const text = (off, len) => new TextDecoder().decode(bytes.slice(off, off + Math.min(len, sab.byteLength - off)));
let beat = Atomics.load(i32, ${BEAT});
let since = Date.now();
setInterval(() => {
  const now = Date.now();
  const b = Atomics.load(i32, ${BEAT});
  if (b !== beat) {
    beat = b;
    since = now;
  }
  const tickAge = now - t0 - Atomics.load(i32, ${TICK});
  const stalled = now - since;
  const total = now - t0;
  // The main thread's timer reports a stall itself while its event loop runs;
  // this thread acts when that loop is stuck too, or past the hard limit.
  const blocked = stalled > stallMs && tickAge > Math.min(stallMs, 10000);
  if (!blocked && total <= totalMs + 15000) return;
  const phase = text(${HEAD}, Atomics.load(i32, ${PHASE_LEN}));
  const state = text(${HEAD + PHASE_BYTES}, Atomics.load(i32, ${STATE_LEN}));
  writeSync(2, '\\nWATCHDOG ' + name + ': ' + (blocked
    ? 'no progress for ' + (stalled / 1000).toFixed(0) + ' s and the main thread has not run its event loop for ' + (tickAge / 1000).toFixed(0) + ' s: it is stuck in synchronous code (WebAssembly: a lock, an Atomics.wait or a loop)'
    : 'over the limit of ' + (totalMs / 1000).toFixed(0) + ' s') +
    '\\n  phase: ' + phase + '\\n  beats: ' + b + '\\n  last state seen while the main thread ran:\\n' + (state || '  (none)') + '\\n');
  process.kill(process.pid, 'SIGKILL');
}, 1000);
`;

/**
 * Starts the watchdog. `describe()` returns a text with the state worth
 * printing on a stall (called on the main thread, now and then).
 */
export function watchdog({ name, stallMs = 120_000, totalMs = 900_000, describe = () => '' }) {
  stallMs = Number(process.env.VETRO_WATCHDOG_STALL_MS ?? stallMs);
  totalMs = Number(process.env.VETRO_WATCHDOG_TOTAL_MS ?? totalMs);
  const sab = new SharedArrayBuffer(HEAD + PHASE_BYTES + STATE_BYTES);
  const i32 = new Int32Array(sab, 0, 4);
  const bytes = new Uint8Array(sab);
  const enc = new TextEncoder();
  const t0 = Date.now();
  let phase = '(start)';
  let lastBeat = t0;
  let reported = false;
  const put = (off, cap, slot, s) => {
    const b = enc.encode(s).subarray(0, cap);
    bytes.set(b, off);
    Atomics.store(i32, slot, b.length);
  };
  const state = () => {
    try {
      return String(describe() ?? '');
    } catch (e) {
      return `(describe failed: ${e?.message ?? e})`;
    }
  };
  const thread = new Worker(THREAD, { eval: true, workerData: { sab, name, stallMs, totalMs, t0 } });
  thread.unref();
  let n = 0;
  const timer = setInterval(() => {
    const now = Date.now();
    Atomics.store(i32, TICK, now - t0);
    // The state as of now, for the thread in case this thread gets stuck.
    if (++n % 4 === 0) put(HEAD + PHASE_BYTES, STATE_BYTES, STATE_LEN, state());
    if (reported || (now - lastBeat <= stallMs && now - t0 <= totalMs)) return;
    reported = true;
    writeSync(2, `\nWATCHDOG ${name}: ${now - lastBeat > stallMs ? `no progress for ${((now - lastBeat) / 1000).toFixed(0)} s, the main thread's event loop runs: the test waits for something that does not come` : `over the limit of ${(totalMs / 1000).toFixed(0)} s`}\n  phase: ${phase}\n  state:\n${state() || '  (none)'}\n`);
    process.exit(1);
  }, 500);
  timer.unref();
  const api = {
    /** The test enters a new phase (also a beat). */
    phase(label) {
      phase = label;
      put(HEAD, PHASE_BYTES, PHASE_LEN, label);
      put(HEAD + PHASE_BYTES, STATE_BYTES, STATE_LEN, state());
      api.beat();
    },
    /** The test advanced. */
    beat() {
      lastBeat = Date.now();
      Atomics.add(i32, BEAT, 1);
      Atomics.store(i32, TICK, lastBeat - t0);
    },
    stop() {
      clearInterval(timer);
      thread.terminate();
    },
  };
  return api;
}
