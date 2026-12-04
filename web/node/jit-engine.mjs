// vetro-wasm's JIT engine in JavaScript (ADR 0012 and 0013,
// docs/specs/jit.md, docs/specs/wasm.md). It corresponds to the trait
// `vetro_jit::Engine`:
//
// - compile(bytes): WebAssembly.Module, instantiated right away with
//   env.mem = vetro-wasm's memory, env.ld / env.st = the exports
//   vetro_jit_ld / vetro_jit_st of vetro-wasm (which do MMU, permissions and
//   bus) and, for the dispatcher, env.tbl = the block table (funcref,
//   TABLE_SIZE entries);
// - place(id, count, base): puts the exports b0..b<count-1> of the module into the
//   table from entry `base` (the dispatcher calls them with call_indirect);
// - run(id, index, state): the exit code of `b<index>(state)`;
// - entry(id, index): puts `b<index>` into vetro-wasm's function table,
//   from which Rust calls it directly (without JS at every run);
// - reset(): discards all instances and recreates the table;
// - memory: it is vetro-wasm's linear memory, where `JitState`, the
//   jump cache, the software TLB and the guest RAM live.
//
// - share(id, gid) / adopt(gid): with the guest's cores in parallel (ADR
//   0068) each core's Worker has its own engine, connected to the others by
//   MessagePorts (`connect`): a module one core compiled is posted to the
//   others (a WebAssembly.Module is shared between Workers, its code with
//   it), which instantiate it instead of compiling the same regions again.
//
// - setAot(module) / aot(first, count): precompiled hot code (ADR 0077),
//   one module of regions compiled in an earlier run: instantiated once
//   (per table), each part of `count` regions handed to vetro-wasm as a
//   module of its own, without compiling anything. Posted to the other
//   cores' engines like a shared module.
//
// vetro-wasm calls it through the imports `vetro_jit.compile/entry/place/drop/reset/shared/share/adopt/aot`
// (crates/vetro-wasm/src/jit.rs). No dependencies: only the
// WebAssembly API, the same in Node and in the browser.

/** Entries of the block table (`vetro_jit::engine::TABLE_SIZE`). */
export const TABLE_SIZE = 1 << 18;

/**
 * At most this many bytes of live generated modules. Beyond it, `compile`
 * refuses the module and vetro-jit evicts the modules it did not enter since
 * the last eviction (ADR 0041), or resets the engine (as for a full table):
 * V8 returns no error when the space for compiled code runs out (4 GiB), it
 * kills the process. With Android the JIT got there after half an hour (ADR
 * 0028); 96 MiB of wasm are a few hundred MiB of machine code. A dropped
 * module leaves the table and stops counting: V8 frees its code with the
 * module.
 */
export const CODE_BUDGET = 96 << 20;

export class JitEngine {
  #vetro = null; // exports of the vetro-wasm instance
  #table = null;
  #instances = new Map(); // index -> exports of the generated module
  /** Live modules: index -> { bytes, places: [count, base][] } (ADR 0041). */
  #live = new Map();
  #rt = {}; // exports of the runtime module (imports `rt.*` of the modules)
  #next = 0;
  /** Bytes compiled since the last reset, and the limit. */
  #since = 0;
  #budget;
  /** Entries of vetro-wasm's function table handed out with `entry`, and the free ones. */
  #entries = [];
  #free = [];
  /**
   * Compiled modules, bytes and resets, for the benchmarks; modules posted to
   * the other cores, received from them and instantiated from them (ADR 0068);
   * `stray`: drops of modules this engine does not have (after a `reset`,
   * or a JIT of another thread dropped here, which must not happen: ADR 0042).
   */
  stats = { modules: 0, bytes: 0, resets: 0, compileMs: 0, refused: 0, dropped: 0, stray: 0, shared: 0, received: 0, adopted: 0, aotParts: 0, aotMs: 0 };

  /** The precompiled module (ADR 0077): { module, regions, bytes }, and its instance's exports (per table). */
  #aot = null;
  #aotExports = null;

  /** The other cores' engines (ADR 0068): MessagePorts. */
  #peers = [];
  /** Modules the other cores posted: gid -> { module, bytes }. */
  #received = new Map();

  /** Whether region modules import the block table (ADR 0049): null = not probed yet. */
  #shared = null;

  /**
   * `sharedTable`: true or false forces the chaining kind (ADR 0049); by
   * default it is probed (`sharedTables()`).
   */
  constructor({ budget = CODE_BUDGET, sharedTable = null } = {}) {
    this.#budget = budget;
    this.#shared = sharedTable;
  }

  /**
   * ADR 0049: true if V8 shares a table's dispatch data among the instances
   * that import it (V8 13 and later), so every region module may import the
   * block table and chain to any region with a tail call. V8 12 (Node 22)
   * gives every importing instance its own copy, 5 MiB for TABLE_SIZE entries
   * (ADR 0041). Node: the V8 version. Elsewhere a probe: with a copy per
   * instance, four instantiations of a module importing such a table take
   * milliseconds (allocating and filling 20 MiB); shared, microseconds.
   */
  static sharedTables() {
    if (typeof process !== 'undefined' && process.versions?.v8) return Number(process.versions.v8.split('.')[0]) >= 13;
    try {
      // (module (import "env" "tbl" (table 262144 funcref)))
      const bytes = new Uint8Array([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0, 2, 0x0f, 1, 3, 0x65, 0x6e, 0x76, 3, 0x74, 0x62, 0x6c, 1, 0x70, 0, 0x80, 0x80, 0x10]);
      const m = new WebAssembly.Module(bytes);
      const tbl = new WebAssembly.Table({ element: 'anyfunc', initial: TABLE_SIZE });
      const keep = [];
      const t0 = performance.now();
      for (let i = 0; i < 4; i++) keep.push(new WebAssembly.Instance(m, { env: { tbl } }));
      return performance.now() - t0 < 2;
    } catch {
      return false;
    }
  }

  /** 1 if region modules import the block table (ADR 0049). */
  shared() {
    this.#shared ??= JitEngine.sharedTables();
    return this.#shared ? 1 : 0;
  }

  /**
   * The code budget (bytes). V8's limits on compiled wasm code are per
   * process (4 GiB of code, and on Linux one memory mapping or more per
   * module against vm.max_map_count, 65530 by default): with the cores in
   * parallel, each with its own engine, `Machine.startParallel` splits it.
   */
  get budget() {
    return this.#budget;
  }

  set budget(b) {
    this.#budget = b;
  }

  /** To be called right after instantiating vetro-wasm (the imports are needed first). */
  attach(vetroExports) {
    this.#vetro = vetroExports;
  }

  #tbl() {
    // EXPERIMENT (ADR 0077 part 2): a table of (ref null (func (param i32) (result i32))).
    if (globalThis.process?.env?.VETRO_JIT_TYPED_TABLE === '1' && !this.#table) {
      const b = new Uint8Array([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0, 1, 6, 1, 0x60, 1, 0x7f, 1, 0x7f,
        4, 7, 1, 0x63, 0, 0, 0x80, 0x80, 0x10, 7, 7, 1, 3, 0x74, 0x62, 0x6c, 1, 0]);
      this.#table = new WebAssembly.Instance(new WebAssembly.Module(b)).exports.tbl;
    }
    this.#table ??= new WebAssembly.Table({ element: 'anyfunc', initial: TABLE_SIZE });
    return this.#table;
  }

  /** Compiles and instantiates a generated module; returns its index. */
  compile(bytes) {
    if (this.#since > 0 && this.#since + bytes.length > this.#budget) {
      this.stats.refused++;
      throw new RangeError(`JIT code limit (${this.#budget} bytes since the last reset)`);
    }
    const t0 = performance.now();
    const module = new WebAssembly.Module(bytes);
    const id = this.#instantiate(module, bytes.length);
    this.stats.compileMs += performance.now() - t0;
    this.stats.modules++;
    this.stats.bytes += bytes.length;
    return id;
  }

  /** Instantiates a compiled region module (`size`: its bytes); returns its index. */
  #instantiate(module, size) {
    const v = this.#vetro;
    const id = this.#next++;
    const instance = new WebAssembly.Instance(module, {
      env: { mem: v.memory, tbl: this.#tbl(), ld: v.vetro_jit_ld, st: v.vetro_jit_st, resolve: v.vetro_jit_resolve },
      rt: this.#rt,
    });
    this.#instances.set(id, instance.exports);
    this.#since += size;
    this.#live.set(id, { bytes: size, places: [], module, gid: null });
    return id;
  }

  /**
   * ADR 0068: connects this engine to another core's engine (one end of a
   * MessageChannel; the other end goes to the other engine). Modules posted
   * by that engine can then be adopted, and this engine's shared modules are
   * posted to it.
   */
  connect(port) {
    port.onmessage = (e) => {
      const d = e.data;
      if (d.aot !== undefined) this.setAot(d.aot?.module ?? null, d.aot?.regions, d.aot?.bytes, false);
      else if (d.forget !== undefined) this.#received.delete(d.forget);
      else {
        this.#received.set(d.gid, { module: d.module, bytes: d.bytes });
        this.stats.received++;
      }
    };
    // Node: a port must not keep the process (or the Worker) alive.
    port.unref?.();
    this.#peers.push(port);
    if (this.#aot) port.postMessage({ aot: this.#aot });
  }

  /**
   * ADR 0077: the precompiled module (a WebAssembly.Module whose exports
   * `b<i>` are its `regions` regions, `bytes` its size for the code budget),
   * or null. vetro-wasm takes its parts with `aot` once it has the regions'
   * keys (`Machine.jitAot`). Posted to the connected engines (`post`).
   */
  setAot(module, regions = 0, bytes = regions * 2048, post = true) {
    this.#aot = module ? { module, regions, bytes } : null;
    this.#aotExports = null;
    if (post) for (const p of this.#peers) p.postMessage({ aot: this.#aot });
  }

  /**
   * ADR 0077: regions `first..first + count` of the precompiled module as a
   * module of this engine (its index), or -1 (none, or over the budget).
   * The module is instantiated once per table; a part only names its
   * functions. Counts its share of the module's bytes.
   */
  aot(first, count) {
    const a = this.#aot;
    if (!a || first + count > a.regions) return -1;
    const size = Math.ceil((a.bytes * count) / Math.max(1, a.regions));
    if (this.#since > 0 && this.#since + size > this.#budget) return -1;
    const t0 = performance.now();
    if (!this.#aotExports) {
      const v = this.#vetro;
      this.#aotExports = new WebAssembly.Instance(a.module, {
        env: { mem: v.memory, tbl: this.#tbl(), ld: v.vetro_jit_ld, st: v.vetro_jit_st, resolve: v.vetro_jit_resolve },
        rt: this.#rt,
      }).exports;
    }
    const x = this.#aotExports;
    const part = {};
    for (let i = 0; i < count; i++) part[`b${i}`] = x[`b${first + i}`];
    const id = this.#next++;
    this.#instances.set(id, part);
    this.#since += size;
    this.#live.set(id, { bytes: size, places: [], module: null, gid: null });
    this.stats.aotParts++;
    this.stats.aotMs += performance.now() - t0;
    return id;
  }

  /** ADR 0068: closes the connections to the other engines and forgets what they posted. */
  disconnect() {
    for (const p of this.#peers) p.close();
    this.#peers = [];
    this.#received.clear();
    // Nothing is offered any more: no `forget` to post when these modules go.
    for (const l of this.#live.values()) l.gid = null;
  }

  /**
   * ADR 0068: posts module `id` to the other engines under `gid` (unique in
   * the process); 1 if posted, 0 if not connected or the regions do not
   * chain through the shared table (a module with its own table names this
   * engine's table entries).
   */
  share(id, gid) {
    const l = this.#live.get(id);
    if (!l || this.#peers.length === 0 || !this.shared()) return 0;
    l.gid = gid;
    for (const p of this.#peers) p.postMessage({ gid, module: l.module, bytes: l.bytes });
    this.stats.shared++;
    return 1;
  }

  /**
   * ADR 0068: instantiates the module another engine posted under `gid`
   * (no compilation: V8 shares the module's code between Workers); its
   * index, or -1 if it has not arrived, was withdrawn or does not fit the
   * code budget (the caller then compiles the region itself). The code is
   * the publisher's and this engine takes the module for one of its
   * `regions` regions: it counts that share of the bytes. Counted whole,
   * the adopted modules filled the budget sixteen times faster than the
   * regions they brought, and the evictions that followed threw away more
   * than the sharing saved (Android, four cores).
   */
  adopt(gid, regions = 1) {
    const r = this.#received.get(gid);
    if (!r) return -1;
    const size = Math.ceil(r.bytes / Math.max(1, regions));
    if (this.#since > 0 && this.#since + size > this.#budget) return -1;
    const id = this.#instantiate(r.module, size);
    this.stats.adopted++;
    return id;
  }

  /**
   * Installs the runtime module (ADR 0024): its exports become the
   * imports `rt.*` of the modules compiled afterwards; it stays even after `reset`.
   */
  runtime(bytes) {
    const v = this.#vetro;
    const module = new WebAssembly.Module(bytes);
    const instance = new WebAssembly.Instance(module, {
      env: { mem: v.memory, ld: v.vetro_jit_ld, st: v.vetro_jit_st, vsync: v.vetro_jit_vsync, simd: v.vetro_jit_simd },
    });
    this.#rt = instance.exports;
  }

  /** Runs block `b<index>` of module `id` on the JitState at address `state`. */
  run(id, index, state) {
    return this.#instances.get(id)[`b${index}`](state);
  }

  /**
   * Module `id` is no longer used (vetro-jit evicted it, ADR 0041): its table
   * entries are cleared, so that nothing keeps it alive, and its bytes no
   * longer count against the budget.
   */
  drop(id) {
    this.#instances.delete(id);
    const l = this.#live.get(id);
    if (!l) {
      this.stats.stray++;
      return;
    }
    this.#live.delete(id);
    // ADR 0068: the other engines stop offering it (those that adopted it
    // keep their instances).
    if (l.gid !== null) for (const p of this.#peers) p.postMessage({ forget: l.gid });
    this.#since -= l.bytes;
    this.stats.dropped++;
    const t = this.#table;
    if (t) for (const [count, base] of l.places) for (let i = 0; i < count; i++) t.set(base + i, null);
  }

  /** Puts `b0..b<count-1>` of module `id` into the table from `base`. */
  place(id, count, base) {
    this.#live.get(id)?.places.push([count, base]);
    const x = this.#instances.get(id);
    const t = this.#tbl();
    for (let i = 0; i < count; i++) t.set(base + i, x[`b${i}`]);
  }

  /** Discards instances and table: the following modules use a new table. */
  reset() {
    for (const l of this.#live.values()) if (l.gid !== null) for (const p of this.#peers) p.postMessage({ forget: l.gid });
    this.#instances.clear();
    this.#live.clear();
    this.#table = null;
    // ADR 0077: its instance imports the old table; instantiated again at
    // the next part.
    this.#aotExports = null;
    // The entries handed to Rust keep their modules alive (the dispatcher
    // holds the block table, which holds every block): clearing them lets the
    // old code be freed. Rust no longer uses them (new modules have different
    // ids).
    const t = this.#vetro?.__indirect_function_table;
    for (const i of this.#entries) {
      t?.set(i, null);
      this.#free.push(i);
    }
    this.#entries = [];
    this.#since = 0;
    this.stats.resets++;
  }

  /**
   * Puts `b<index>` of module `id` into a new entry of vetro-wasm's
   * function table (`__indirect_function_table`, exported and
   * growable): from there Rust calls it as a function pointer, without
   * going through JS at every run. Returns the entry.
   */
  entry(id, index) {
    const t = this.#vetro.__indirect_function_table;
    const i = this.#free.length ? this.#free.pop() : t.grow(1);
    t.set(i, this.#instances.get(id)[`b${index}`]);
    this.#entries.push(i);
    return i;
  }

  /** The `vetro_jit` imports to pass when instantiating vetro-wasm. */
  imports() {
    return {
      compile: (ptr, len) => {
        // Copy: the memory can grow, and the module stays valid.
        const bytes = new Uint8Array(this.#vetro.memory.buffer, ptr >>> 0, len).slice();
        try {
          return this.compile(bytes);
        } catch (e) {
          if (!(e instanceof RangeError)) console.error(`vetro_jit.compile: ${e}`);
          return -1;
        }
      },
      runtime: (ptr, len) => {
        const bytes = new Uint8Array(this.#vetro.memory.buffer, ptr >>> 0, len).slice();
        try {
          this.runtime(bytes);
          return 0;
        } catch (e) {
          console.error(`vetro_jit.runtime: ${e}`);
          return -1;
        }
      },
      entry: (id, index) => this.entry(id, index),
      drop: (id) => this.drop(id),
      place: (id, count, base) => this.place(id, count, base),
      reset: () => this.reset(),
      shared: () => this.shared(),
      share: (id, gid) => this.share(id, gid >>> 0),
      aot: (first, count) => {
        try {
          return this.aot(first >>> 0, count >>> 0);
        } catch (e) {
          console.error(`vetro_jit.aot: ${e}`);
          return -1;
        }
      },
      adopt: (gid, regions) => {
        try {
          return this.adopt(gid >>> 0, regions >>> 0);
        } catch (e) {
          console.error(`vetro_jit.adopt: ${e}`);
          return -1;
        }
      },
    };
  }
}
