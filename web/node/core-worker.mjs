// One guest core in a Worker of its own (ADR 0042, step 3): the threads
// build of vetro-wasm instantiated again on the machine's shared memory, with
// its own stack, thread-local storage and JIT engine (V8's tables belong to
// one agent), running `vetro_core_run` until the cores stop. A browser module
// Worker or a Node `worker_threads` Worker.
//
// Protocol: in { module, memory, core, stackTop, tls, jit, jitBudget, budget, peers, lazy }
// (jit: { threshold, batch, adoptWhole } or null; jitBudget: its engine's code budget;
// peers: MessagePorts to the other cores' JIT engines, ADR 0068, possibly
// none; lazy: { url } of a snapshot restored lazily, ADR 0078, or null)
// -> out { type: 'ready' }, then once the cores
// stop (`vetro_parallel_request_stop` or the machine powered off)
// { type: 'done', stop, executed, jit } or { type: 'error', error } (after
// `ready`: the core is lost, `vetro_core_fail`, and the machine stops). In
// { type: 'ping' } at any time -> out { type: 'pong', at, jit } from the event loop
// (at: where the run is, for the diagnostics; jit: the engine's counters, ADR 0104, or null before the core starts).
//
// A WFI waits in Rust (Atomics.wait, allowed in Workers), and the stop
// request arrives through the shared memory. The loop still returns to the
// Worker's event loop every YIELD_MS: V8 runs its tasks for this isolate
// there, the ones that free the code of dropped JIT modules included.
// Without them the dead code piled up until "Commit wasm code space
// Allocation failed" (Node, four cores, after a few minutes of Android).

import { JitEngine } from './jit-engine.mjs';
import { attachStore, syncRangeFetcher } from './lazy.mjs';

const STOP = ['Budget', 'PowerOff', 'Reset', 'Idle', 'Unimplemented', 'Blocked', 'StorageFull'];
const YIELD_MS = 50;

/** A turn of the event loop (a macrotask: setTimeout(0) would be clamped). */
function turn() {
  return new Promise((ok) => {
    const ch = new MessageChannel();
    ch.port1.onmessage = () => {
      ch.port1.close();
      ok();
    };
    ch.port2.postMessage(0);
  });
}

async function run({ module, memory, core, stackTop, tls, jit, jitBudget, budget, peers = [], lazy = null }, post) {
  // Each wait is told to the machine's Worker (the visitor's stalls, ADR 0078).
  const lazySync = lazy ? syncRangeFetcher({ url: lazy.url, onWait: (ms, bytes) => post({ type: 'lazy-wait', ms, bytes }) }) : null;
  // The pool the fetcher Worker fills (with SharedArrayBuffer): a piece on
  // its way is waited for, one there is copied, before fetching it here.
  const lazyStore = lazy?.shared ? attachStore(lazy.shared, lazy.lens) : null;
  const lazyFetch = lazySync ? (piece, at, view) => {
    const t = performance.now();
    if (lazyStore?.read(piece, view)) {
      const ms = performance.now() - t;
      if (ms > 1) post({ type: 'lazy-wait', ms, bytes: view.length });
      return true;
    }
    const ok = lazySync(at, view);
    if (ok) lazyStore?.fetched(piece);
    return ok;
  } : null;
  const engine = new JitEngine({ ...(jitBudget ? { budget: jitBudget } : {}), adoptWhole: !!jit?.adoptWhole });
  current = engine;
  for (const p of peers) engine.connect(p);
  let x = null;
  const imports = {
    env: { memory },
    vetro_host: {
      // Research counters only (vetro_kstats_enable): never machine state.
      now_ms: () => performance.now(),
      panic: (ptr, len) => {
        const msg = new TextDecoder().decode(new Uint8Array(memory.buffer, ptr >>> 0, len).slice());
        console.error(`vetro-wasm (core Worker): panic: ${msg}`);
      },
      snapshot_read: () => {
        throw new Error('snapshot_read in a core Worker');
      },
      snapshot_write: () => {
        throw new Error('snapshot_write in a core Worker');
      },
      // The snapshot assembler runs in the saver Worker only (ADR 0046).
      file_write: () => {
        throw new Error('file_write in a core Worker');
      },
      file_read: () => {
        throw new Error('file_read in a core Worker');
      },
      // The GPU with WebGL is serviced by core 0 on the page's Worker, which
      // owns the context (ADR 0069); batches of a GPU reset written from
      // here wait in Rust for that thread. Not called; a no-op all the same
      // (a throw here would leave the board's lock poisoned).
      gl_execute: () => {},
      // Lazy restore (ADR 0078): a core whose access needs an absent page
      // fetches its piece on this thread (`lazy` in the start message: the
      // snapshot's URL). Without one the machine stops (no throw: see above).
      lazy_fetch: (piece, at, len, ptr) => (lazyFetch ? (lazyFetch(piece >>> 0, Number(at), new Uint8Array(memory.buffer, ptr >>> 0, len >>> 0)) ? 1 : 0) : 0),
    },
    vetro_jit: engine.imports(),
  };
  const instance = new WebAssembly.Instance(module, imports);
  x = { ...instance.exports, memory };
  // This thread's stack and thread-local storage, before any Rust code runs.
  x.__stack_pointer.value = stackTop;
  x.__wasm_init_tls(tls);
  engine.attach(x);
  x.vetro_core_set_jit(core, jit ? jit.threshold : 0, jit ? jit.batch : 0);
  post({ type: 'ready' });
  at = 'the core';
  let stop = 'Budget';
  let last = performance.now();
  try {
    while (!x.vetro_core_stopped(core)) {
      stop = STOP[x.vetro_core_run(core, BigInt(budget))] ?? 'Unknown';
      if (stop !== 'Budget' && stop !== 'Idle') break;
      if (performance.now() - last >= YIELD_MS) {
        at = 'its event loop';
        await turn();
        at = 'the core';
        last = performance.now();
      }
    }
  } catch (e) {
    // A trap (a Rust panic) or an exception of the JS engine inside the
    // core: it stopped at an unknown point. The cores are asked to stop at
    // once, so that none waits for it (a broadcast TLBI would spin forever,
    // core 0's thread included, which then never sees our message); its JIT
    // is not dropped (it may be in any state). Only atomics: safe after a
    // trap.
    x.vetro_core_fail?.(core);
    throw e;
  }
  at = 'its end';
  const executed = Number(x.vetro_core_executed(core));
  x.vetro_core_drop_jit(core);
  engine.disconnect();
  post({ type: 'done', stop, executed, jit: engine.stats });
}

/** This Worker's engine, for the pongs (ADR 0104: its counters, read from outside). */
let current = null;
/** Where `run` is, for the pongs: a Worker that answers `its event loop` for seconds lost its turn. */
let at = 'its start';

async function onMessage(m, post) {
  try {
    await run(m, post);
  } catch (e) {
    post({ type: 'error', error: String(e?.stack ?? e) });
  }
}

/** The first message starts the core; the others are pings. */
function listen(post) {
  let started = false;
  return (m) => {
    // ADR 0104: a pong carries the engine's counters (memory and compile).
    if (m?.type === 'ping') post({ type: 'pong', at, jit: current ? { ...current.memory(), modules: current.stats.modules, adopted: current.stats.adopted, dropped: current.stats.dropped, resets: current.stats.resets, compileMs: Math.round(current.stats.compileMs), refused: current.stats.refused, shared: current.stats.shared } : null });
    else if (!started) {
      started = true;
      onMessage(m, post);
    }
  };
}

if (typeof self !== 'undefined' && typeof self.postMessage === 'function' && typeof process === 'undefined') {
  const on = listen((m) => self.postMessage(m));
  self.onmessage = (e) => on(e.data);
} else {
  const { parentPort } = await import('node:worker_threads');
  const on = listen((r) => parentPort.postMessage(r));
  parentPort.on('message', on);
}
