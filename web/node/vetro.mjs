// vetro-wasm loader: instantiates the module with its imports and wraps
// the C API of docs/specs/wasm.md. It doesn't use Node APIs: it works in the
// browser too (the bytes of the .wasm are passed by the caller).

import { CODE_BUDGET, engineBudget, JitEngine } from './jit-engine.mjs';

export const ABI_VERSION = 31;
/** Codes of vetro_run. */
export const STOP = ['Budget', 'PowerOff', 'Reset', 'Idle', 'Unimplemented', 'Blocked', 'StorageFull'];

/** Device bits of vetro_machine_new_with. */
/** GPU_3D: gfxstream GLES over virtio-gpu 3D, drawn by WebGL2 (ADR 0037). */
/** SND: virtio-snd stereo playback device (ABI 28). */
export const DEV = { GPU: 1, KEYBOARD: 2, TABLET: 4, MULTITOUCH: 8, NET: 16, VSOCK: 32, GPU_3D: 64, SND: 128, DEFAULT: 1 | 2 | 4 | 16 };
/** Disk bits. */
export const DISK = { READ_ONLY: 1 };
/** Devices of vetro_input_events. */
export const INPUT = { KEYBOARD: 0, POINTER: 1 };
/** States and close reasons of vetro_net_state (GuestSocket.state). */
export const NET_STATE = ['Unknown', 'Connecting', 'Open', 'Closed'];
/** Codes of vetro_snapshot_restore (0 = success). */
export const RESTORE = [null, 'BadMagic', 'Version', 'Config', 'Corrupt'];
/** Codes of vetro_overlay_open. */
export const OVERLAY = ['Loaded', 'New', 'Mismatch', 'Corrupt', 'NoDisk'];
export const NET_REASON = [null, 'Normal', 'GuestReset', 'RemoteReset', 'Refused', 'Timeout'];
/** Operations of vetro_files_request (file manager, ABI 7; SQL with ABI 9). */
export const FILES_OP = { STAT: 1, LIST: 2, READ: 3, WRITE: 4, MKDIR: 5, CREATE: 6, DELETE: 7, RENAME: 8, WATCH: 9, UNWATCH: 10, SQL: 11, CPU: 12 };
/** Memory scanner value types (crates/vetro-wasm/src/memscan.rs). */
export const MEM_TYPE = Object.freeze({ u8: 0, i16: 1, i32: 2, i64: 3, f32: 4, f64: 5, utf8: 6, hex: 7, any: 8 });
/** Memory scanner scan/refinement modes. */
export const MEM_MODE = Object.freeze({ new: 0, exact: 1, changed: 2, unchanged: 3, increased: 4, decreased: 5, refresh: 6 });

/** Encodes a user string value for `type` ('any'|'u8'|'i16'|'i32'|'i64'|'f32'|'f64'|'utf8'|'hex') to little-endian bytes. */
export function encodeMemValue(type, text) {
  const s = String(text ?? '').trim();
  if (type === 'any') {
    if (!s.length) throw new Error('value is empty');
    return utf8.encode(s);
  }
  if (type === 'utf8') {
    const b = utf8.encode(String(text ?? ''));
    if (!b.length) throw new Error('value is empty');
    return b;
  }
  if (type === 'hex') {
    const clean = s.replace(/0x/gi, '').replace(/[^0-9a-fA-F]/g, '');
    if (!clean.length || clean.length % 2 !== 0) throw new Error('hex value must have an even number of hex digits');
    const out = new Uint8Array(clean.length / 2);
    for (let i = 0; i < out.length; i++) out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
    return out;
  }
  if (!s.length) throw new Error('value is empty');
  const buf = new ArrayBuffer(8);
  const dv = new DataView(buf);
  switch (type) {
    case 'u8': {
      const n = Number(s);
      if (!Number.isInteger(n) || n < 0 || n > 255) throw new Error('Byte must be 0..255');
      dv.setUint8(0, n);
      return new Uint8Array(buf, 0, 1);
    }
    case 'i16': {
      const n = Number(s);
      if (!Number.isInteger(n) || n < -32768 || n > 65535) throw new Error('Int16 out of range');
      dv.setInt16(0, n, true);
      return new Uint8Array(buf, 0, 2);
    }
    case 'i32': {
      const n = Number(s);
      if (!Number.isInteger(n) || n < -2147483648 || n > 4294967295) throw new Error('Int32 out of range');
      dv.setInt32(0, n, true);
      return new Uint8Array(buf, 0, 4);
    }
    case 'i64': {
      const n = BigInt(s);
      dv.setBigInt64(0, BigInt.asIntN(64, n), true);
      return new Uint8Array(buf, 0, 8);
    }
    case 'f32': {
      const n = Number(s);
      if (!Number.isFinite(n)) throw new Error('Float is not a finite number');
      dv.setFloat32(0, n, true);
      return new Uint8Array(buf, 0, 4);
    }
    case 'f64': {
      const n = Number(s);
      if (!Number.isFinite(n)) throw new Error('Double is not a finite number');
      dv.setFloat64(0, n, true);
      return new Uint8Array(buf, 0, 8);
    }
    default:
      throw new Error(`unknown value type ${type}`);
  }
}

/** Timeline input kinds (vetro_timeline_input, InputKind of vetro-analysis). */
export const TIMELINE_INPUT = { KEY: 0, POINTER: 1, TOUCH: 2, CONSOLE: 3, FILES: 4, POWER: 5, DISPLAY: 6, OTHER: 7 };
/** Timeline effect kinds (vetro_timeline_effect, EffectKind). */
export const TIMELINE_EFFECT = { HTTP: 0, DNS: 1, TLS: 2, FILE: 3, CONSOLE: 4 };
/** States of vetro_rr_status. */
export const RR_STATE = ['Idle', 'Recording', 'Replaying', 'Finished', 'Diverged'];
/** Codes of vetro_replay_start (0 = success). */
export const REPLAY_START = [null, 'NoLog', 'KeyframeMissing', 'Refused'];
/** States of vetro_files_status. */
export const FILES_STATUS = ['None', 'Connecting', 'Ready'];
/** inotify event bits (GuestFiles.onEvent). */
export const INOTIFY = {
  MODIFY: 0x2, ATTRIB: 0x4, CLOSE_WRITE: 0x8, MOVED_FROM: 0x40, MOVED_TO: 0x80, CREATE: 0x100, DELETE: 0x200,
  DELETE_SELF: 0x400, MOVE_SELF: 0x800, Q_OVERFLOW: 0x4000, IGNORED: 0x8000, ISDIR: 0x40000000,
};

const utf8 = new TextDecoder();

/** Why a JIT access reached the host, in the order of `vetro_jit::sys::Why` (ADR 0060). */
const WHY = ['Cross', 'Fault', 'Mmio', 'Unpriv', 'NoFill', 'Unaligned', 'Cold', 'Flushed', 'Conflict', 'PingPong', 'Tbi', 'Present', 'Watched', 'Trapped', 'Zva'];
/**
 * Initial memory pages of the threads build (`--initial-memory` in
 * tools/wasm-threads.sh: 32 MiB).
 */
export const THREADS_INITIAL_PAGES = 512;
/** The last core Worker's failure (its stack), for the machine's error (ADR 0107). */
let lastCoreFailure = null;

/**
 * A trap's Rust frames from a stack, panic machinery left out, the first
 * few joined (ADR 0107); the first line when it has none.
 */
export function trapFrames(stack, n = 6) {
  const lines = String(stack ?? '').split('\n');
  const frames = lines.filter((l) => /wasm-function/.test(l) && !/panic|abort|backtrace|begin_unwind/.test(l))
    .slice(0, n).map((l) => l.trim().replace(/^at /, '').replace(/ \(wasm:.*$/, ''));
  return frames.length ? frames.join(' < ') : lines[0];
}

/**
 * A copy of `bytes` if they live in a SharedArrayBuffer (the threads build's
 * memory): browsers refuse shared views in TextDecoder, ImageData, Blob and
 * the like. Otherwise `bytes` itself.
 */
export function unshared(bytes) {
  return typeof SharedArrayBuffer !== 'undefined' && bytes.buffer instanceof SharedArrayBuffer ? bytes.slice() : bytes;
}
const toUtf8 = new TextEncoder();
/** Bytes of a snapshot header (vetro_snapshot::HEADER_LEN). */
export const SNAPSHOT_HEADER_LEN = 36;
/** Where the chunks of vetro_snapshot_save_stream go (import vetro_host.snapshot_write). */
let snapshotSink = null;
/** The WebGL2 executor of the gfxstream op stream (web/app/gl.mjs), or null: batches then run nowhere (reads return zeros). */
let glExecutor = null;
/** Sets the executor the import vetro_host.gl_execute hands the batches to (ADR 0037). */
export function setGlExecutor(e) {
  glExecutor = e;
}
/** Where those of vetro_snapshot_restore_stream come from (import vetro_host.snapshot_read). */
let snapshotSource = null;
/**
 * Lazy restore (ADR 0078): `(piece, at, view) => boolean`, fills `view` with
 * the snapshot's bytes at offset `at`, synchronously (import
 * vetro_host.lazy_fetch, called inside a guest memory access). Null: none.
 */
let lazySource = null;
/** Told of every wait of a core Worker for a piece of a lazy restore: `(ms, bytes)`. */
let lazyWaitHook = null;
export function setLazyWaitHook(f) {
  lazyWaitHook = f;
}
/** Sets the blocking source of a lazy restore's pieces (see `lazySource`). */
export function setLazySource(f) {
  lazySource = f;
}
/**
 * The file of the SnapshotAssembler at work (imports vetro_host.file_write and
 * file_read): an object with the FileSystemSyncAccessHandle interface.
 */
let assemblerFile = null;

/**
 * Bytes of a guest path from a string in *surrogateescape* (ADR
 * 0021): the lone surrogates U+DC80..U+DCFF become again the bytes 0x80..0xFF that
 * were not valid UTF-8, the rest is UTF-8.
 */
export function pathBytes(path) {
  if (!/[\udc80-\udcff]/.test(path)) return toUtf8.encode(path);
  const out = [];
  let run = '';
  const flush = () => {
    for (const b of toUtf8.encode(run)) out.push(b);
    run = '';
  };
  for (let i = 0; i < path.length; i++) {
    const c = path.charCodeAt(i);
    const lone = c >= 0xdc80 && c <= 0xdcff && !(i > 0 && path.charCodeAt(i - 1) >= 0xd800 && path.charCodeAt(i - 1) <= 0xdbff);
    if (lone) {
      flush();
      out.push(c - 0xdc00);
    } else run += path[i];
  }
  flush();
  return new Uint8Array(out);
}

/** A surrogateescape string from the bytes of a path (the inverse of pathBytes). */
export function pathString(bytes) {
  const strict = new TextDecoder('utf-8', { fatal: true });
  try {
    return strict.decode(bytes);
  } catch {
    // Byte by byte: valid UTF-8 sequences stay, the other bytes become surrogates.
    let s = '';
    let i = 0;
    while (i < bytes.length) {
      const b = bytes[i];
      const n = b < 0x80 ? 1 : b >= 0xc2 && b <= 0xdf ? 2 : b >= 0xe0 && b <= 0xef ? 3 : b >= 0xf0 && b <= 0xf4 ? 4 : 0;
      if (n > 0 && i + n <= bytes.length) {
        try {
          s += strict.decode(bytes.subarray(i, i + n));
          i += n;
          continue;
        } catch {}
      }
      s += String.fromCharCode(0xdc00 + b);
      i++;
    }
    return s;
  }
}

/** A name with the non-UTF-8 bytes (lone surrogates) shown as \xNN. */
export function displayName(s) {
  return s.replace(/[\udc80-\udcff]/g, (c, i) => {
    const prev = i > 0 ? s.charCodeAt(i - 1) : 0;
    return prev >= 0xd800 && prev <= 0xdbff ? c : `\\x${(c.charCodeAt(0) - 0xdc00).toString(16).padStart(2, '0')}`;
  });
}

/** Types of SQL values in the file manager protocol (ADR 0021). */
const SQLV = { NULL: 0, INT: 1, REAL: 2, TEXT: 3, BLOB: 4 };

/**
 * SQL and parameters in vetro-wasm's format (`proto::encode_sql_args`).
 * A parameter is null, a bigint or an integer number (INTEGER), a non-integer
 * number (REAL), a string (TEXT), a Uint8Array (BLOB), a boolean
 * (0/1), or explicit: { type: 'integer'|'real'|'text'|'blob'|'null', value }.
 */
export function encodeSqlArgs(sql, params = []) {
  const parts = [];
  let len = 0;
  const push = (u8) => {
    parts.push(u8);
    len += u8.length;
  };
  const u32 = (v) => {
    const b = new Uint8Array(4);
    new DataView(b.buffer).setUint32(0, v, true);
    return b;
  };
  const text = toUtf8.encode(sql);
  push(u32(text.length));
  push(text);
  const n = new Uint8Array(2);
  new DataView(n.buffer).setUint16(0, params.length, true);
  push(n);
  for (const p of params) {
    let type;
    let value = p;
    if (p !== null && typeof p === 'object' && !(p instanceof Uint8Array)) {
      type = p.type;
      value = p.value;
    } else if (p === null || p === undefined) type = 'null';
    else if (typeof p === 'bigint' || typeof p === 'boolean' || (typeof p === 'number' && Number.isInteger(p))) type = 'integer';
    else if (typeof p === 'number') type = 'real';
    else if (typeof p === 'string') type = 'text';
    else if (p instanceof Uint8Array) type = 'blob';
    else throw new Error(`invalid SQL parameter: ${p}`);
    if (type === 'null') push(new Uint8Array([SQLV.NULL]));
    else if (type === 'integer') {
      const b = new Uint8Array(9);
      b[0] = SQLV.INT;
      new DataView(b.buffer).setBigInt64(1, BigInt.asIntN(64, BigInt(typeof value === 'boolean' ? Number(value) : value)), true);
      push(b);
    } else if (type === 'real') {
      const b = new Uint8Array(9);
      b[0] = SQLV.REAL;
      new DataView(b.buffer).setFloat64(1, Number(value), true);
      push(b);
    } else if (type === 'text' || type === 'blob') {
      const bytes = type === 'text' ? toUtf8.encode(String(value)) : value;
      push(new Uint8Array([type === 'text' ? SQLV.TEXT : SQLV.BLOB]));
      push(u32(bytes.length));
      push(bytes);
    } else throw new Error(`SQL parameter type ${type}`);
  }
  const out = new Uint8Array(len);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

/** A SQL value from vetro-wasm's JSON: null, Number or BigInt, String, Uint8Array. */
export function sqlValue(v) {
  if (v === null) return null;
  const [t, x] = v;
  if (t === 'i') {
    const b = BigInt(x);
    return b >= BigInt(Number.MIN_SAFE_INTEGER) && b <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(b) : b;
  }
  if (t === 'f') return Number(x === 'inf' ? Infinity : x === '-inf' ? -Infinity : x);
  if (t === 't') return x;
  return new Uint8Array(x.match(/../g)?.map((h) => parseInt(h, 16)) ?? []);
}

/**
 * Instantiates vetro-wasm from the .wasm bytes: { exports, jit }.
 * `jitBudget`: bytes of JIT modules between two resets (CODE_BUDGET in
 * jit-engine.mjs).
 */
export async function instantiate(wasmBytes, { jitBudget, codec } = {}) {
  const jit = new JitEngine(jitBudget ? { budget: jitBudget } : {});
  let exports = null;
  const imports = {
    vetro_host: {
      // Research counters only (vetro_kstats_enable): never machine state.
      now_ms: () => performance.now(),
      panic: (ptr, len) => {
        const msg = utf8.decode(unshared(new Uint8Array(exports.memory.buffer, ptr >>> 0, len)));
        console.error(`vetro-wasm: panic: ${msg}`);
      },
      snapshot_read: (ptr, cap) => {
        if (!snapshotSource) throw new Error('vetro_host.snapshot_read outside Machine.snapshotRestoreStream');
        return snapshotSource(ptr >>> 0, cap >>> 0);
      },
      snapshot_write: (ptr, len) => {
        if (!snapshotSink) throw new Error('vetro_host.snapshot_write outside Machine.snapshotSaveTo');
        snapshotSink(ptr >>> 0, len >>> 0);
      },
      file_write: (at, ptr, len) => {
        if (!assemblerFile) throw new Error('vetro_host.file_write outside SnapshotAssembler');
        const view = new Uint8Array(exports.memory.buffer, ptr >>> 0, len >>> 0);
        return assemblerFile.write(view, { at: Number(at) }) === view.length ? 0 : 1;
      },
      file_read: (at, ptr, len) => {
        if (!assemblerFile) throw new Error('vetro_host.file_read outside SnapshotAssembler');
        const view = new Uint8Array(exports.memory.buffer, ptr >>> 0, len >>> 0);
        return assemblerFile.read(view, { at: Number(at) }) === view.length ? 0 : 1;
      },
      lazy_fetch: (piece, at, len, ptr) => {
        if (!lazySource) return 0;
        return lazySource(piece >>> 0, Number(at), new Uint8Array(exports.memory.buffer, ptr >>> 0, len >>> 0)) ? 1 : 0;
      },
      gl_execute: (wp, wn, bp, bn, op, on) => {
        if (!glExecutor) return;
        const buf = exports.memory.buffer;
        glExecutor.execute(new Uint32Array(buf, wp >>> 0, wn >>> 0), new Uint8Array(buf, bp >>> 0, bn >>> 0), new Uint8Array(buf, op >>> 0, on >>> 0));
      },
    },
    vetro_jit: jit.imports(),
  };
  if (codec) {
    imports.vetro_host.blood_page = (src, dst) => {
      const buf = exports.memory.buffer;
      return codec.encode(new Uint8Array(buf, src >>> 0, 4096), new Uint8Array(buf, dst >>> 0, 4096));
    };
    imports.vetro_host.blood_reject = codec.reject;
  }
  // The threads build (tools/wasm-threads.sh, ADR 0042) imports its memory:
  // a shared WebAssembly.Memory created here, with the initial size the
  // build fixes and the 4 GiB maximum. The ordinary build exports its own.
  const module = wasmBytes instanceof WebAssembly.Module ? wasmBytes : await WebAssembly.compile(wasmBytes);
  let memory = null;
  if (WebAssembly.Module.imports(module).some((i) => i.kind === 'memory')) {
    if (typeof SharedArrayBuffer === 'undefined') throw new Error('vetro-wasm threads build: no SharedArrayBuffer (cross-origin isolation is needed)');
    memory = new WebAssembly.Memory({ initial: THREADS_INITIAL_PAGES, maximum: 65536, shared: true });
    imports.env = { memory };
  }
  const instance = await WebAssembly.instantiate(module, imports);
  // The module goes with the exports: the parallel cores' Workers
  // instantiate it again on the same memory (ADR 0042).
  exports = memory ? { ...instance.exports, memory, module, jitEngine: jit } : instance.exports;
  jit.attach(exports);
  const abi = exports.vetro_abi_version();
  if (abi !== ABI_VERSION) throw new Error(`vetro-wasm: API ${abi}, expected ${ABI_VERSION}`);
  return { exports, jit };
}

/** Copies `bytes` into a new buffer in the module's memory: [ptr, len]. */
export function copyIn(x, bytes) {
  if (bytes.length === 0) return [0, 0];
  // Pointers as u32: beyond 2 GiB a WASM i32 arrives negative.
  const ptr = x.vetro_alloc(bytes.length) >>> 0;
  if (ptr === 0) throw new Error(`vetro_alloc(${bytes.length}) fallita`);
  // View taken after the allocation: the memory may have grown.
  new Uint8Array(x.memory.buffer, ptr, bytes.length).set(bytes);
  return [ptr, bytes.length];
}

/**
 * The assembler of a deferred save (ABI 16, ADR 0046), on any instance of
 * vetro-wasm (usually its own, in a Worker of its own): `push` takes the raw
 * stream of `Machine.snapshotPump` in order, `finish` writes the header and
 * returns the file length. `file`: FileSystemSyncAccessHandle interface
 * (positioned writes and reads; the assembler reads back earlier blocks and,
 * at the end, the whole content for the checksum).
 */
export class SnapshotAssembler {
  #x;
  #a;
  #file;
  #buf = 0;
  #cap = 0;

  constructor(x, plan, file) {
    this.#x = x;
    this.#file = file;
    const [p, n] = copyIn(x, plan);
    try {
      this.#a = x.vetro_asm_new(p, n) >>> 0;
    } finally {
      if (n) x.vetro_free(p, n);
    }
    if (!this.#a) throw new Error('deferred save: plan not valid');
  }

  #call(f) {
    assemblerFile = this.#file;
    try {
      return f();
    } finally {
      assemblerFile = null;
    }
  }

  #error() {
    const x = this.#x;
    return utf8.decode(unshared(new Uint8Array(x.memory.buffer, x.vetro_asm_error_ptr(this.#a) >>> 0, x.vetro_asm_error_len(this.#a) >>> 0)));
  }

  /** The next bytes of the raw stream. */
  push(bytes) {
    const x = this.#x;
    if (bytes.length > this.#cap) {
      if (this.#buf) x.vetro_free(this.#buf, this.#cap);
      this.#cap = Math.max(bytes.length, 1 << 20);
      this.#buf = x.vetro_alloc(this.#cap) >>> 0;
      if (!this.#buf) throw new Error(`vetro_alloc(${this.#cap}) failed`);
    }
    new Uint8Array(x.memory.buffer, this.#buf, bytes.length).set(bytes);
    if (this.#call(() => x.vetro_asm_push(this.#a, this.#buf, bytes.length)) !== 0) throw new Error(`deferred save: ${this.#error()}`);
  }

  /** Header written; returns the file length. */
  finish() {
    const n = Number(this.#call(() => this.#x.vetro_asm_finish(this.#a)));
    if (!n) throw new Error(`deferred save: ${this.#error()}`);
    return n;
  }

  free() {
    const x = this.#x;
    if (this.#buf) x.vetro_free(this.#buf, this.#cap);
    this.#buf = 0;
    this.#cap = 0;
    if (this.#a) x.vetro_asm_free(this.#a);
    this.#a = 0;
  }
}

/** Outcomes of `Machine.relayPush` (vetro_relay_push codes). */
export const RELAY_PUSH = ['Done', 'Rejected', 'NoNetwork', 'Ignored', 'Deferred'];

/** A vetro-wasm machine. */
export class Machine {
  #x;
  #vm;
  #buf;
  #cap = 64 * 1024;

  /**
   * ramSize/nowSecs/seed: BigInt, 0n = the values of MachineConfig::default.
   * devices: bits of DEV (default: GPU, keyboard and tablet, like
   * `Devices::default`); width/height: initial GPU resolution
   * (0 = 1280x800).
   */
  constructor(x, { ramSize = 0n, nowSecs = 0n, seed = 0n, devices = DEV.DEFAULT, width = 0, height = 0, cpus = 1 } = {}) {
    this.#x = x;
    // ADR 0042: more than one core (turns on this thread, deterministic).
    this.#vm = cpus > 1
      ? x.vetro_machine_new_smp(ramSize, nowSecs, seed, devices, width, height, cpus)
      : x.vetro_machine_new_with(ramSize, nowSecs, seed, devices, width, height);
    if (!this.#vm) {
      // ADR 0107: the RAM could not be had (the module's memory cannot grow
      // that far now): an Error with code 'Memory', not a trap.
      if (x.vetro_machine_new_failure?.() === 1) {
        throw Object.assign(new Error(`no memory for the machine's ${Number(ramSize) / 2 ** 20 || 'default'} MiB of RAM`), { code: 'Memory' });
      }
      throw new Error(`vetro_machine_new_smp: ${cpus} cores not supported`);
    }
    this.#buf = x.vetro_alloc(this.#cap) >>> 0;
  }

  /** Work buffer of `n` bytes (inside the console buffer). */
  #scratch(n) {
    if (n > this.#cap) throw new Error(`work buffer too small (${n} > ${this.#cap})`);
    return this.#buf;
  }

  // ---- Display (virtio-gpu) -------------------------------------------

  /** { width, height } of the scanout, or null if off. */
  displaySize(scanout = 0) {
    const v = this.#x.vetro_display_size(this.#vm, scanout);
    return v === 0n ? null : { width: Number(v >> 32n), height: Number(v & 0xffffffffn) };
  }

  /** Updates of the scanout (Number): if it doesn't change, nothing to redraw. */
  displayUpdates(scanout = 0) {
    return Number(this.#x.vetro_display_updates(this.#vm, scanout));
  }

  /**
   * View on the RGBA pixels of the scanout in the module's memory (valid until
   * the next run), or null.
   */
  displayPixels(scanout = 0) {
    const size = this.displaySize(scanout);
    if (!size) return null;
    const ptr = this.#x.vetro_display_ptr(this.#vm, scanout) >>> 0;
    return new Uint8Array(this.#x.memory.buffer, ptr, size.width * size.height * 4);
  }

  /** Rectangle changed since the last call { x, y, width, height }, or null. */
  displayTakeDirty(scanout = 0) {
    const p = this.#scratch(16);
    if (!this.#x.vetro_display_take_dirty(this.#vm, scanout, p)) return null;
    const [x, y, width, height] = new Uint32Array(this.#x.memory.buffer, p, 4);
    return { x, y, width, height };
  }

  /**
   * The RGBA pixels of rectangle `r` in a new ArrayBuffer (to transfer
   * to another thread), rows of `r.width * 4` bytes.
   */
  displayCopy(r, scanout = 0) {
    const size = this.displaySize(scanout);
    const src = this.displayPixels(scanout);
    const out = new Uint8ClampedArray(r.width * r.height * 4);
    for (let y = 0; y < r.height; y++) {
      const at = ((r.y + y) * size.width + r.x) * 4;
      out.set(src.subarray(at, at + r.width * 4), y * r.width * 4);
    }
    return out;
  }

  /** The scanout shows a 3D resource (drawn by the WebGL2 executor, ADR 0037). */
  displayIs3d(scanout = 0) {
    return this.#x.vetro_display_is_3d(this.#vm, scanout) === 1;
  }

  /**
   * Reads back the 3D scanout (host read, not seen by the guest): the RGBA
   * view of `displayPixels`, or null.
   */
  displayRead3d(scanout = 0) {
    const ptr = this.#x.vetro_display_read_3d(this.#vm, scanout) >>> 0;
    return ptr ? this.displayPixels(scanout) : null;
  }

  /** Gives the machine's gfxstream renderer the executor set with setGlExecutor: false without GPU_3D. */
  glEnable() {
    return this.#x.vetro_gl_enable(this.#vm) === 1;
  }

  /**
   * gfxstream counters { calls, batches, presents, readbackBytes, unhandled,
   * deferred, strayReads }, or null (the last two: batches from a core
   * Worker's thread, ADR 0069; 0 from an older build).
   */
  glStats() {
    const p = this.#scratch(56);
    const n = this.#x.vetro_gl_stats(this.#vm, p, 7);
    if (n < 5) return null;
    const v = new BigUint64Array(this.#x.memory.buffer, p, n);
    return { calls: Number(v[0]), batches: Number(v[1]), presents: Number(v[2]), readbackBytes: Number(v[3]), unhandled: Number(v[4]), deferred: Number(v[5] ?? 0n), strayReads: Number(v[6] ?? 0n) };
  }

  /**
   * The keyframe of a graphics capture (ADR 0071): `Recorder` batches that
   * rebuild the renderer on a fresh WebGL2 context and set the live state,
   * or null (no renderer, or contents over `maxBytes`). It reads the
   * contents back through the executor: call it on the WebGL thread.
   */
  glCaptureKeyframe(maxBytes) {
    if (!this.#x.vetro_gl_capture_keyframe) return null;
    const n = this.#x.vetro_gl_capture_keyframe(this.#vm, BigInt(maxBytes));
    return n ? this.#result(n) : null;
  }

  /** New lines of the gfxstream decoder's log (unhandled calls…). */
  glTakeLog() {
    const n = this.#x.vetro_gl_take_log(this.#vm);
    return n ? this.#message().split('\n') : [];
  }

  /** Resolution requested for the scanout (host input). */
  displayResize(width, height, scanout = 0) {
    return this.#x.vetro_display_resize(this.#vm, scanout, width, height) === 1;
  }

  /** Cursor { resource, x, y, hotX, hotY, updates }, or null without a GPU. */
  cursor(scanout = 0) {
    const p = this.#scratch(24);
    if (!this.#x.vetro_cursor_state(this.#vm, scanout, p)) return null;
    const [resource, x, y, hotX, hotY, updates] = new Uint32Array(this.#x.memory.buffer, p, 6);
    return { resource, x, y, hotX, hotY, updates };
  }

  /** Cursor image, a 64x64 RGBA copy (Uint8ClampedArray), or null. */
  cursorImage(scanout = 0) {
    const ptr = this.#x.vetro_cursor_image(this.#vm, scanout) >>> 0;
    return ptr ? new Uint8ClampedArray(this.#x.memory.buffer, ptr, 64 * 64 * 4).slice() : null;
  }

  // ---- Inputs (virtio-input, GPIO) --------------------------------------

  /** Linux key (KEY_*) pressed or released; false if there is no keyboard. */
  key(code, down) {
    return this.#x.vetro_input_key(this.#vm, code, down ? 1 : 0) === 1;
  }

  /** Absolute position of the tablet (0..32767). */
  pointerMove(x, y) {
    return this.#x.vetro_input_abs(this.#vm, x, y) === 1;
  }

  /** Pointer button (BTN_LEFT = 0x110, ...). */
  pointerButton(code, down) {
    return this.#x.vetro_input_button(this.#vm, code, down ? 1 : 0) === 1;
  }

  /** Touchscreen contact: pos = [x, y] (0..32767) or null to lift it. */
  touch(slot, pos) {
    const [x, y] = pos ?? [0, 0];
    return this.#x.vetro_input_touch(this.#vm, slot, x, y, pos ? 1 : 0) === 1;
  }

  /** Raw evdev events [[type, code, value], ...] on INPUT.KEYBOARD or INPUT.POINTER. */
  inputEvents(device, events) {
    const p = this.#scratch(events.length * 12);
    new Uint32Array(this.#x.memory.buffer, p, events.length * 3).set(events.flat().map((v) => v >>> 0));
    return this.#x.vetro_input_events(this.#vm, device, p, events.length) === 1;
  }

  /** Keyboard LEDs lit by the guest (LED_* bits). */
  get leds() {
    return this.#x.vetro_input_leds(this.#vm);
  }

  /** Level of a GPIO line; without `line`, the power button. */
  gpio(level, line = this.#x.vetro_power_key_line()) {
    this.#x.vetro_gpio_input(this.#vm, line, level ? 1 : 0);
  }

  // ---- Disks (virtio-blk) -----------------------------------------------

  /**
   * Disk with the data from JS in blocks (see web/node/disk.mjs): size in
   * bytes (Number or BigInt), blockSize a power of two >= 512, maxBlocks
   * blocks in memory (0 = no limit). Returns the index.
   */
  addDisk(size, { blockSize = 1 << 20, maxBlocks = 0, readOnly = false } = {}) {
    const i = this.#x.vetro_disk_add(this.#vm, BigInt(size), blockSize, maxBlocks, readOnly ? DISK.READ_ONLY : 0);
    if (i < 0) throw new Error(`vetro_disk_add: ${this.#message()}`);
    return i;
  }

  /**
   * Bytes [start, end) of disk `index` the guest never writes (its read-only
   * system partitions), declared before a restore (ADR 0113).
   */
  diskBaseOnly(index, start, end) {
    return this.#x.vetro_disk_base_only(this.#vm, index, BigInt(start), BigInt(end)) !== 0;
  }

  /**
   * After a restore: the clusters of a phone saved with cut disk positions
   * that covered the ranges of `diskBaseOnly` (ADR 0113).
   */
  diskCovered(index) {
    return this.#x.vetro_disk_covered(this.#vm, index) >>> 0;
  }

  /** Disk with all its contents in memory (always ready). */
  addDiskMem(bytes, { readOnly = false } = {}) {
    const x = this.#x;
    const [p, n] = copyIn(x, bytes);
    const i = x.vetro_disk_add_mem(this.#vm, p, n, readOnly ? DISK.READ_ONLY : 0);
    if (n) x.vetro_free(p, n);
    if (i < 0) throw new Error(`vetro_disk_add_mem: ${this.#message()}`);
    return i;
  }

  /** Requested blocks: [{ disk, block }] (block Number). */
  diskWanted() {
    const x = this.#x;
    const out = [];
    const cap = 256;
    const p = this.#scratch(cap * 16);
    for (;;) {
      const n = x.vetro_disk_wanted(this.#vm, p, cap);
      const v = new BigUint64Array(x.memory.buffer, p, 2 * n);
      for (let k = 0; k < n; k++) out.push({ disk: Number(v[2 * k]), block: Number(v[2 * k + 1]) });
      if (n < cap) return out;
    }
  }

  /** Delivers a block (Uint8Array); throws if refused. */
  diskFill(disk, block, bytes) {
    const x = this.#x;
    const [p, n] = copyIn(x, bytes);
    const r = x.vetro_disk_fill(this.#vm, disk, BigInt(block), p, n);
    if (n) x.vetro_free(p, n);
    if (r !== 0) throw new Error(`vetro_disk_fill(${disk}, ${block}, ${n} byte): codice ${r}`);
  }

  /** The block can't be obtained: the guest gets an I/O error. */
  diskFail(disk, block) {
    this.#x.vetro_disk_fail(this.#vm, disk, BigInt(block));
  }

  /** Disk counters, or null. */
  diskStats(disk) {
    const names = ['size', 'blockSize', 'cachedBlocks', 'misses', 'fills', 'evictions', 'failures', 'dirtyClusters'];
    const p = this.#scratch(8 * names.length);
    const n = this.#x.vetro_disk_stats(this.#vm, disk, p, names.length);
    if (!n) return null;
    const v = new BigUint64Array(this.#x.memory.buffer, p, names.length);
    return Object.fromEntries(names.map((k, i) => [k, Number(v[i])]));
  }

  // ---- Network: connections to the guest's services (ABI 5) ---------------

  /**
   * Opens a TCP connection to the guest's `port` (10.0.2.15), which sees it
   * arrive from the gateway 10.0.2.2, like QEMU's `hostfwd` (for example adbd
   * on 5555). The SYN leaves at the next `run`. Throws without a network.
   */
  connectGuest(port) {
    const id = this.#x.vetro_net_connect(this.#vm, port);
    if (id === 0n) throw new Error(`vetro_net_connect(${port}): no network or invalid port`);
    return new GuestSocket(this.#x, this.#vm, id);
  }

  // ---- File manager (ABI 7, ADR 0020) --------------------------------------

  /**
   * The file manager client towards the guest's `vetro-files` daemon
   * (needs DEV.VSOCK). Requests leave and responses arrive with
   * `pump()`, to be called between one quantum and the next. Throws without vsock.
   */
  files(port = 0) {
    return new GuestFiles(this.#x, this.#vm, port);
  }

  // ---- Snapshot (ABI 4, ADR 0015) ---------------------------------------

  /** Snapshot format version (to put in the cache keys). */
  get snapshotVersion() {
    return this.#x.vetro_snapshot_version();
  }

  /**
   * Configuration hash carried by this machine's snapshots (ABI 13, ADR
   * 0031), a BigInt: read after the disks are added, for snapshot keys.
   */
  /**
   * Compression of the next snapshots (ABI 13, ADR 0031): 'fast' (default)
   * or 'small' (for snapshots that are downloaded: slower to save, about a
   * third smaller). Restoring accepts both.
   */
  set snapshotLevel(level) {
    const code = { fast: 0, small: 1 }[level];
    if (code === undefined || this.#x.vetro_snapshot_set_level(this.#vm, code) !== 0) throw new Error(`snapshot level ${level}`);
  }

  get snapshotConfigHash() {
    return BigInt.asUintN(64, this.#x.vetro_snapshot_config_hash(this.#vm));
  }

  /**
   * The configuration hash this machine would have with `cpus` cores (ADR
   * 0074, ABI 23).
   */
  snapshotConfigHashFor(cpus) {
    return BigInt.asUintN(64, this.#x.vetro_snapshot_config_hash_cpus(this.#vm, cpus));
  }

  /**
   * Snapshot of the whole machine, copied out of the module's memory
   * (Uint8Array). Read the console first: the output not yet read by JS
   * is not included.
   */
  snapshotSave() {
    const x = this.#x;
    const n = x.vetro_snapshot_save(this.#vm) >>> 0;
    const ptr = x.vetro_snapshot_ptr(this.#vm) >>> 0;
    const out = new Uint8Array(x.memory.buffer, ptr, n).slice();
    x.vetro_snapshot_clear(this.#vm);
    return out;
  }

  /**
   * The most heap a save in the foreground may ask for, in bytes (0: no
   * limit): above it `snapshotSaveTo` refuses as when the heap has no room
   * (ABI 24, ADR 0088; tests and `?savelimit=` in the app).
   */
  setSaveLimit(bytes) {
    this.#x.vetro_snapshot_save_limit(this.#vm, BigInt(bytes));
  }

  /**
   * The heap a save in the foreground of the machine as it is now would
   * need, in bytes (ABI 25, ADR 0088 amendment): the page warns when the
   * module's memory and this no longer fit in 4 GiB.
   */
  saveNeed() {
    return Number(this.#x.vetro_snapshot_save_need(this.#vm));
  }

  /**
   * The most clusters disk `index`'s copy-on-write layer may hold (0: no
   * limit but memory); a write past it stops the machine with
   * 'StorageFull' (ABI 25, ADR 0088 amendment; tests, `?cowlimit=`).
   */
  setDiskLimit(index, clusters) {
    this.#x.vetro_disk_limit(this.#vm, index, BigInt(clusters));
  }

  /**
   * Chunked snapshot (ABI 12, ADR 0028), never held whole in the module's
   * memory or in JS: `write(bytes, offset)` (synchronous: it is called from
   * inside vetro-wasm) receives the file's chunks in order, then the header at
   * offset 0; `bytes` is a view not to keep after returning. Returns the file
   * length. With Android the snapshot is hundreds of MiB and would not fit
   * whole in wasm32's 4 GiB.
   */
  snapshotSaveTo(write) {
    const x = this.#x;
    let at = SNAPSHOT_HEADER_LEN;
    snapshotSink = (ptr, len) => {
      write(new Uint8Array(x.memory.buffer, ptr, len), at);
      at += len;
    };
    let total;
    try {
      total = Number(x.vetro_snapshot_save_stream(this.#vm));
    } finally {
      snapshotSink = null;
    }
    // ABI 24 (ADR 0088): refused before anything was written, the heap
    // having no room for the save; the machine is untouched and goes on.
    if (total === 0) throw Object.assign(new Error(this.#message()), { code: 'Memory' });
    const head = new Uint8Array(x.memory.buffer, x.vetro_snapshot_ptr(this.#vm) >>> 0, SNAPSHOT_HEADER_LEN).slice();
    x.vetro_snapshot_clear(this.#vm);
    write(head, 0);
    if (at !== total) throw new Error(`chunked snapshot: ${at} bytes instead of ${total}`);
    return total;
  }

  /**
   * Whether the next deferred saves share the disks' written clusters
   * instead of copying them (ADR 0107; off by default). False with a
   * vetro-wasm that cannot.
   */
  snapshotBgShare(on) {
    if (!this.#x.vetro_snapshot_bg_share) return false;
    this.#x.vetro_snapshot_bg_share(this.#vm, on ? 1 : 0);
    return true;
  }

  /**
   * Starts a deferred save (ABI 16, ADR 0046) of the machine as it is now and
   * returns its plan (Uint8Array): the guest goes on at once, and
   * `snapshotPump` gives the raw stream that a `SnapshotAssembler` (another
   * Worker) turns into the file `snapshotSaveTo` would write now. Read the
   * console first. Throws if refused (cores in parallel, small level).
   */
  snapshotBackground() {
    const x = this.#x;
    const n = x.vetro_snapshot_bg_begin(this.#vm) >>> 0;
    if (!n) throw new Error(`deferred save refused: ${this.#message()}`);
    return new Uint8Array(x.memory.buffer, x.vetro_snapshot_ptr(this.#vm) >>> 0, n).slice();
  }

  /**
   * The next bytes (about `max`) of the deferred save's raw stream, in
   * `reuse` (an ArrayBuffer, if large enough) or a new buffer (to transfer),
   * or null once everything has been given. Throws if a restore voided the
   * save or there is none.
   */
  snapshotPump(max, reuse = null) {
    const x = this.#x;
    const n = Number(x.vetro_snapshot_bg_pump(this.#vm, max));
    if (n === 0) return null;
    if (n < 0) throw new Error(n === -1 ? 'no deferred save in progress' : `deferred save void: ${this.#message()}`);
    const src = new Uint8Array(x.memory.buffer, x.vetro_snapshot_ptr(this.#vm) >>> 0, n);
    if (!reuse || reuse.byteLength < n) return src.slice();
    const out = new Uint8Array(reuse, 0, n);
    out.set(src);
    return out;
  }

  /** Ends the deferred save in progress, if any. */
  snapshotCancelBackground() {
    this.#x.vetro_snapshot_bg_cancel(this.#vm);
  }

  /** Bytes of guest pages kept for the deferred save in progress. */
  get snapshotKept() {
    return Number(this.#x.vetro_snapshot_bg_kept(this.#vm));
  }

  /**
   * Like `snapshotRestore`, with the bytes written by `fill(view)` straight
   * into an `n`-byte buffer in the module's memory (read from OPFS, for
   * example), without a copy in JS.
   */
  async snapshotRestoreWith(n, fill) {
    const x = this.#x;
    const ptr = x.vetro_alloc(n) >>> 0;
    if (!ptr) throw Object.assign(new Error(`vetro_alloc(${n}) failed: module memory exhausted`), { code: 'Memory' });
    try {
      await fill(new Uint8Array(x.memory.buffer, ptr, n));
      const r = x.vetro_snapshot_restore(this.#vm, ptr, n);
      if (r !== 0) {
        const e = new Error(`vetro_snapshot_restore: ${RESTORE[r] ?? r}: ${this.#message()}`);
        e.code = RESTORE[r] ?? String(r);
        throw e;
      }
    } finally {
      x.vetro_free(ptr, n);
    }
  }

  /**
   * Chunked restore (ABI 12, ADR 0028; ABI 26, ADR 0088 step 3):
   * `readAt(view, offset)` (synchronous) fills `view` with the file's bytes
   * from `offset`; `size` is the file length. The whole file is pulled in
   * chunks of about 1 MiB: nothing of it is copied into the module's memory
   * first (the disks' written clusters and the GPU's contents are
   * decompressed from those chunks straight into place). Throws like
   * `snapshotRestore`.
   */
  snapshotRestoreStream(size, readAt) {
    const x = this.#x;
    let pos = 0;
    snapshotSource = (p, cap) => {
      const n = Math.min(cap, size - pos);
      // The module's memory may have grown since the last chunk: a new view each time.
      if (n > 0) readAt(new Uint8Array(x.memory.buffer, p, n), pos);
      pos += n;
      return n;
    };
    try {
      const r = x.vetro_snapshot_restore_stream(this.#vm, 0, 0);
      if (r !== 0) {
        const e = new Error(`vetro_snapshot_restore_stream: ${RESTORE[r] ?? r}: ${this.#message()}`);
        e.code = RESTORE[r] ?? String(r);
        throw e;
      }
    } finally {
      snapshotSource = null;
    }
  }

  /** Bytes of the module's linear memory (guest RAM included). */
  get memoryBytes() {
    return this.#x.memory.buffer.byteLength;
  }

  /**
   * Bytes of the module's heap allocated and not freed (ADR 0107; guest RAM
   * included), or null with a vetro-wasm that does not count them.
   * `memoryBytes` minus this is the allocator's slack.
   */
  get heapUsed() {
    return this.#x.vetro_heap_used ? this.#x.vetro_heap_used() : null;
  }

  /**
   * Restores a snapshot onto this machine, built like the saved one
   * (same devices, same disks added in the same order). Throws
   * an Error with `code` ('BadMagic', 'Version', 'Config', 'Corrupt') and the
   * reason; with the first three the machine has not changed.
   */
  /**
   * Lazy restore (ABI 27, ADR 0078): `head` = the snapshot up to and including
   * the `RAM ` section's header, `index` = its side file. The RAM's pages are
   * fetched when first needed through `setLazySource`'s function, or given
   * with `lazyGive`. Errors as `snapshotRestore`.
   */
  snapshotRestoreLazy(head, index) {
    const x = this.#x;
    const [hp, hn] = copyIn(x, head);
    const [ip, il] = copyIn(x, index);
    let r;
    try {
      r = x.vetro_snapshot_restore_lazy(this.#vm, hp, hn, ip, il);
    } finally {
      if (hn) x.vetro_free(hp, hn);
      if (il) x.vetro_free(ip, il);
    }
    if (r !== 0) {
      const e = new Error(`vetro_snapshot_restore_lazy: ${RESTORE[r] ?? r}: ${this.#message()}`);
      e.code = RESTORE[r] ?? String(r);
      throw e;
    }
  }

  /** The next pieces of a lazy restore to fetch, in the side file's order: [{ piece, at, len }]. */
  lazyNext(max = 64) {
    const x = this.#x;
    const n = 16 * max;
    const p = x.vetro_alloc(n) >>> 0;
    try {
      const k = x.vetro_lazy_next(this.#vm, p, max) >>> 0;
      const dv = new DataView(x.memory.buffer, p, n);
      const out = [];
      for (let i = 0; i < k; i++) {
        out.push({ piece: dv.getUint32(16 * i, true), len: dv.getUint32(16 * i + 4, true), at: Number(dv.getBigUint64(16 * i + 8, true)) });
      }
      return out;
    } finally {
      x.vetro_free(p, n);
    }
  }

  /**
   * Gives piece `piece`'s bytes; the pages written. Throws if refused. The
   * module checks their SHA-256 unless `checked` (the host compared them with
   * `lazySums()`).
   */
  lazyGive(piece, bytes, checked = false) {
    const x = this.#x;
    const [p, n] = copyIn(x, bytes);
    let r;
    try {
      r = x.vetro_lazy_give(this.#vm, piece, p, n, checked ? 1 : 0);
    } finally {
      if (n) x.vetro_free(p, n);
    }
    if (r < 0n) throw new Error(`vetro_lazy_give: ${this.#message()}`);
    return Number(r);
  }

  /** The SHA-256 of every piece of the lazy restore, 32 bytes each in piece order (empty without one). */
  lazySums() {
    const x = this.#x;
    const n = x.vetro_lazy_sums(this.#vm, 0, 0) >>> 0;
    if (!n) return new Uint8Array(0);
    const p = x.vetro_alloc(32 * n) >>> 0;
    try {
      x.vetro_lazy_sums(this.#vm, p, n);
      return new Uint8Array(x.memory.buffer, p, 32 * n).slice();
    } finally {
      x.vetro_free(p, 32 * n);
    }
  }

  /**
   * What another Worker needs to give a lazy restore's pieces itself
   * (threads build only, else null): the module, the shared memory, the RAM
   * (`vetro_lazy_ram`) and a stack and thread-local storage for its thread.
   * `lazyGiverFree(g)` once that Worker has finished.
   */
  lazyGiver() {
    const x = this.#x;
    if (!x.module || typeof SharedArrayBuffer === 'undefined' || !(x.memory.buffer instanceof SharedArrayBuffer) || !x.vetro_lazy_ram) return null;
    const tlsSize = Math.max(x.__tls_size.value, 16);
    const stack = x.vetro_alloc(GIVER_STACK) >>> 0;
    const tls = x.vetro_alloc(tlsSize) >>> 0;
    if (!stack || !tls) {
      if (stack) x.vetro_free(stack, GIVER_STACK);
      if (tls) x.vetro_free(tls, tlsSize);
      return null;
    }
    const ram = x.vetro_lazy_ram(this.#vm) >>> 0;
    return { module: x.module, memory: x.memory, ram, stackTop: stack + GIVER_STACK, tls, allocs: [[stack, GIVER_STACK], [tls, tlsSize]] };
  }

  /** Releases what `lazyGiver()` gave, once its Worker no longer runs. */
  lazyGiverFree(g) {
    const x = this.#x;
    x.vetro_lazy_ram_drop(g.ram);
    for (const [p, n] of g.allocs) x.vetro_free(p, n);
  }

  /** The pieces the guest waited for since the lazy restore, in order (the order of first use). */
  lazyTrace() {
    const x = this.#x;
    const n = x.vetro_lazy_trace(this.#vm, 0, 0) >>> 0;
    if (!n) return [];
    const p = x.vetro_alloc(4 * n) >>> 0;
    try {
      const k = Math.min(n, x.vetro_lazy_trace(this.#vm, p, n) >>> 0);
      return Array.from(new Uint32Array(x.memory.buffer, p, k));
    } finally {
      x.vetro_free(p, 4 * n);
    }
  }

  /** Counters of the lazy restore: { pagesLeft, piecesLeft, faults, fetched, fetchedBytes, keptBytes }. */
  lazyStats() {
    const x = this.#x;
    const p = x.vetro_alloc(48) >>> 0;
    try {
      x.vetro_lazy_stats(this.#vm, p);
      const v = new BigUint64Array(x.memory.buffer, p, 6);
      const [pagesLeft, piecesLeft, faults, fetched, fetchedBytes, keptBytes] = Array.from(v, Number);
      return { pagesLeft, piecesLeft, faults, fetched, fetchedBytes, keptBytes };
    } finally {
      x.vetro_free(p, 48);
    }
  }

  snapshotRestore(bytes) {
    const x = this.#x;
    const [p, n] = copyIn(x, bytes);
    const r = x.vetro_snapshot_restore(this.#vm, p, n);
    if (n) x.vetro_free(p, n);
    if (r !== 0) {
      const e = new Error(`vetro_snapshot_restore: ${RESTORE[r] ?? r}: ${this.#message()}`);
      e.code = RESTORE[r] ?? String(r);
      throw e;
    }
  }

  // ---- Persistent disk overlay (ABI 6, ADR 0017) ----------------------------

  /**
   * Opens the overlay of disk `disk` from the file contents (`bytes`, empty if
   * it doesn't exist) for the base image `identity` (string). Returns
   * { code: 'Loaded' | 'New' | 'Mismatch' | 'Corrupt' | 'NoDisk', message }.
   * With 'Mismatch' and 'Corrupt' the overlay is discarded: the next
   * `overlayTake` truncates the file.
   */
  overlayOpen(disk, identity, bytes) {
    const x = this.#x;
    const id = copyIn(x, toUtf8.encode(identity));
    const data = copyIn(x, bytes);
    const r = x.vetro_overlay_open(this.#vm, disk, ...id, ...data);
    for (const [p, n] of [id, data]) if (n) x.vetro_free(p, n);
    return { code: OVERLAY[r] ?? String(r), message: r >= 2 ? this.#message() : '' };
  }

  /**
   * Writes to make to the overlay file of disk `disk` to save in it the
   * guest's writes made so far: { truncate: Number | null, writes:
   * [{ at: Number, bytes: Uint8Array }] } in order (the header
   * last), or null if there is nothing new.
   */
  overlayTake(disk) {
    const x = this.#x;
    const n = x.vetro_overlay_take(this.#vm, disk) >>> 0;
    if (n === 0) return null;
    const ptr = x.vetro_overlay_ptr(this.#vm) >>> 0;
    const buf = new Uint8Array(x.memory.buffer, ptr, n).slice();
    x.vetro_overlay_clear(this.#vm);
    const v = new DataView(buf.buffer);
    const t = v.getBigUint64(0, true);
    const count = v.getUint32(8, true);
    const writes = [];
    let at = 12;
    for (let k = 0; k < count; k++) {
      const off = Number(v.getBigUint64(at, true));
      const len = v.getUint32(at + 8, true);
      writes.push({ at: off, bytes: buf.subarray(at + 12, at + 12 + len) });
      at += 12 + len;
    }
    return { truncate: t === 0xffffffffffffffffn ? null : Number(t), writes };
  }

  /** Overlay counters of the disk, or null without an overlay. */
  overlayInfo(disk) {
    const names = ['generation', 'clusters', 'slots', 'damaged', 'fileLength'];
    const p = this.#scratch(8 * names.length);
    const n = this.#x.vetro_overlay_info(this.#vm, disk, p, names.length);
    if (!n) return null;
    const v = new BigUint64Array(this.#x.memory.buffer, p, names.length);
    return Object.fromEntries(names.map((k, i) => [k, Number(v[i])]));
  }

  // ---- Network gateway (ABI 17, ADR 0048, docs/specs/relay.md) -------------

  /**
   * The frames the guest's connections produced for the network gateway
   * since the last call (Uint8Array each, as on the gateway's wire). An
   * output: taking them does not change the execution.
   */
  relayTake() {
    const all = this.#result(this.#x.vetro_relay_take(this.#vm));
    const out = [];
    const dv = new DataView(all.buffer, all.byteOffset, all.byteLength);
    for (let at = 0; at + 4 <= all.length;) {
      const n = dv.getUint32(at, true);
      out.push(all.subarray(at + 4, at + 4 + n));
      at += 4 + n;
    }
    return out;
  }

  // ---- Audio playback (ABI 28, virtio-snd) ---------------------------------

  /**
   * Drains interleaved stereo f32 PCM samples produced by virtio-snd since the
   * last call: `{ sampleRate, samples }` (standalone Float32Array safe to
   * transfer across Workers), or null when no samples are queued.
   */
  audioTake(maxSamples = 16384) {
    if (!this.#x.vetro_audio_take) return null;
    const n = this.#x.vetro_audio_take(this.#vm, maxSamples);
    if (n < 8) return null;
    const raw = this.#result(n);
    const sampleRate = new DataView(raw.buffer, raw.byteOffset, 4).getUint32(0, true);
    const samples = new Float32Array((n - 4) >> 2);
    new Uint8Array(samples.buffer).set(raw.subarray(4));
    return { sampleRate, samples };
  }

  /** Current virtio-snd sample rate in Hz (0 if no sound device). */
  audioRate() {
    return this.#x.vetro_audio_rate ? this.#x.vetro_audio_rate(this.#vm) : 0;
  }

  /**
   * Gives the machine one frame of the gateway (or the host's ONLINE/DOWN):
   * an input, recorded for replay. Returns a name of RELAY_PUSH.
   */
  relayPush(frame) {
    const x = this.#x;
    const [p, n] = copyIn(x, frame);
    const r = x.vetro_relay_push(this.#vm, p, n);
    if (n) x.vetro_free(p, n);
    return RELAY_PUSH[r] ?? 'Rejected';
  }

  /** The uplink's state (null without a network); does not touch the machine. */
  relayState() {
    const names = ['connections', 'outbox', 'connects', 'refused', 'dnsQueries', 'udpDropped', 'ignored'];
    const p = this.#scratch(4 * names.length);
    const r = this.#x.vetro_relay_state(this.#vm, p, names.length);
    if (r === 2) return null;
    const v = new Uint32Array(this.#x.memory.buffer, p, names.length);
    return { online: r === 1, ...Object.fromEntries(names.map((k, i) => [k, v[i]])) };
  }

  // ---- Network inspector and timeline (ABI 8, ADR 0023) ---------------------

  /** The last result from Rust (result buffer), copied; then freed. */
  #result(n) {
    const x = this.#x;
    if (!n) return new Uint8Array();
    const ptr = x.vetro_result_ptr(this.#vm) >>> 0;
    const out = new Uint8Array(x.memory.buffer, ptr, n >>> 0).slice();
    x.vetro_result_clear(this.#vm);
    return out;
  }

  #json(n) {
    return n ? JSON.parse(utf8.decode(this.#result(n))) : null;
  }

  #u64s(fn, names, ...args) {
    const x = this.#x;
    const p = this.#scratch(8 * names.length);
    const n = fn(this.#vm, ...args, p, names.length);
    const v = new BigUint64Array(x.memory.buffer, p, names.length);
    return n ? Object.fromEntries(names.map((k, i) => [k, Number(v[i])])) : null;
  }

  /** Turns the capture of the virtio-net frames on or off; false without a network. */
  capture(on = true) {
    return this.#x.vetro_capture_set(this.#vm, on ? 1 : 0) === 1;
  }

  captureClear() {
    this.#x.vetro_capture_clear(this.#vm);
  }

  /** { on, frames, bytes, dropped }. */
  captureStats() {
    const s = this.#u64s(this.#x.vetro_capture_stats, ['on', 'frames', 'bytes', 'dropped']);
    return { ...s, on: s.on === 1 };
  }

  /** The inspector list: { frames, requests: [...], dns: [...], tls: [...] } (docs/specs/analysis.md). */
  inspectRequests() {
    return this.#json(this.#x.vetro_inspect_requests(this.#vm));
  }

  /** The detail of request `index` ({ row, request, response }), or null. */
  inspectRequest(index) {
    return this.#json(this.#x.vetro_inspect_request(this.#vm, index));
  }

  /** The HAR 1.2 of the capture (string); epochUs: Unix µs of guest time 0. */
  inspectHar(epochUs = 0) {
    return utf8.decode(this.#result(this.#x.vetro_inspect_har(this.#vm, BigInt(epochUs))));
  }

  /** The pcapng of the capture (Uint8Array). */
  inspectPcapng(epochUs = 0) {
    return this.#result(this.#x.vetro_inspect_pcapng(this.#vm, BigInt(epochUs)));
  }

  // ---- HTTPS in clear from outside (ADR 0092) --------------------------------

  /** Turns the decryption on or off: { ok: true } or { error }. */
  tlsSet(on) {
    const x = this.#x;
    return this.#json(x.vetro_tls_set(this.#vm, on ? 1 : 0)) ?? { error: 'empty response' };
  }

  /** Advances the memory search by about `budget` bytes; true if work remains. */
  tlsPump(budget) {
    return this.#x.vetro_tls_pump(this.#vm, BigInt(budget)) === 1;
  }

  /** { on, busy, dropped, totals, searching, connections: [{ client, server, process, status, ... }] }. */
  tlsState() {
    return this.#json(this.#x.vetro_tls_state(this.#vm));
  }

  /** The key log (SSLKEYLOGFILE text) of the connections decrypted. */
  tlsKeylog() {
    return utf8.decode(this.#result(this.#x.vetro_tls_keylog(this.#vm)));
  }

  /** The decrypted bytes of each connection: [{ client, server, process, toServer, fromServer }] (base64). */
  tlsStreams() {
    return this.#json(this.#x.vetro_tls_streams(this.#vm)) ?? [];
  }

  /** The pcapng of the capture with the key log inside (Uint8Array). */
  inspectPcapngKeys(epochUs = 0) {
    return this.#result(this.#x.vetro_inspect_pcapng_keys(this.#vm, BigInt(epochUs)));
  }

  /** Annotates a user input (kind in TIMELINE_INPUT) at the current instruction. */
  timelineInput(kind, label, weak = false) {
    const x = this.#x;
    const [p, n] = copyIn(x, toUtf8.encode(label));
    x.vetro_timeline_input(this.#vm, kind, weak ? 1 : 0, p, n);
    if (n) x.vetro_free(p, n);
  }

  /** Annotates an effect (kind in TIMELINE_EFFECT) at the current instruction. */
  timelineEffect(kind, label) {
    const x = this.#x;
    const [p, n] = copyIn(x, toUtf8.encode(label));
    const ok = x.vetro_timeline_effect(this.#vm, kind, p, n) === 1;
    if (n) x.vetro_free(p, n);
    return ok;
  }

  /** The timeline { windowUs, inputs, effects, ... } with window `windowUs` (0 = 3 s). */
  timeline(windowUs = 0) {
    return this.#json(this.#x.vetro_timeline_json(this.#vm, BigInt(windowUs)));
  }

  /** Changes when the timeline changes (BigInt). */
  timelineVersion() {
    return this.#x.vetro_timeline_version(this.#vm);
  }

  timelineClear() {
    this.#x.vetro_timeline_clear(this.#vm);
  }

  // ---- Record & replay (ABI 8, ADR 0019 e 0023) ------------------------------

  /**
   * Records from here, with a keyframe every `keyframeEvery` instructions (the
   * first one immediately). Throws an error with code `Memory` (nothing
   * started, the machine untouched) when the heap cannot hold that first
   * keyframe (ABI 30, ADR 0109).
   */
  recordStart(keyframeEvery = 200_000_000) {
    if (this.#x.vetro_record_start(this.#vm, BigInt(keyframeEvery)) !== 0) {
      throw Object.assign(new Error(this.#message()), { code: 'Memory' });
    }
  }

  /** Ends the recording (the log stays in the machine); false if it wasn't recording. */
  recordStop() {
    return this.#x.vetro_record_stop(this.#vm) === 1;
  }

  /** { state (RR_STATE), progress, events, keyframes, startSteps, endSteps, hasLog, message }. */
  rrStatus() {
    const x = this.#x;
    const names = ['progress', 'events', 'keyframes', 'startSteps', 'endSteps', 'hasLog'];
    const p = this.#scratch(8 * names.length);
    const code = x.vetro_rr_status(this.#vm, p, names.length);
    const v = new BigUint64Array(x.memory.buffer, p, names.length);
    const out = Object.fromEntries(names.map((k, i) => [k, Number(v[i])]));
    out.hasLog = out.hasLog === 1;
    out.state = RR_STATE[code];
    out.message = out.state === 'Diverged' ? this.#message() : '';
    return out;
  }

  /** The log file with the keyframes present (Uint8Array, empty without a log). */
  logEncode() {
    return this.#result(this.#x.vetro_log_encode(this.#vm));
  }

  /** Loads a log file (replacing the log that was there); throws if it is invalid. */
  logLoad(bytes) {
    const x = this.#x;
    const [p, n] = copyIn(x, bytes);
    const r = x.vetro_log_load(this.#vm, p, n);
    if (n) x.vetro_free(p, n);
    if (r !== 0) throw new Error(`invalid log: ${this.#message()}`);
  }

  /** { startSteps, endSteps, events, keyframes, keyframeEvery, jit, sameMachine, eventsBytes }, o null. */
  logInfo() {
    const s = this.#u64s(this.#x.vetro_log_info, ['startSteps', 'endSteps', 'events', 'keyframes', 'keyframeEvery', 'jit', 'sameMachine', 'eventsBytes']);
    return s && { ...s, jit: s.jit === 1, sameMachine: s.sameMachine === 1 };
  }

  /** { step, consoleLen, consoleHash, size, present } of keyframe `index`, or null. */
  logKeyframe(index) {
    const s = this.#u64s(this.#x.vetro_log_keyframe, ['step', 'consoleLen', 'consoleHash', 'size', 'present'], index);
    return s && { ...s, present: s.present === 1 };
  }

  /** Moves out the bytes of keyframe `index` (Uint8Array; empty if already out). */
  logKeyframeTake(index) {
    return this.#result(this.#x.vetro_log_keyframe_take(this.#vm, index));
  }

  /** Puts back the bytes of keyframe `index`; throws if refused. */
  logKeyframePut(index, bytes) {
    const x = this.#x;
    const [p, n] = copyIn(x, bytes);
    const r = x.vetro_log_keyframe_put(this.#vm, index, p, n);
    if (n) x.vetro_free(p, n);
    if (r !== 1) throw new Error(`keyframe ${index} refused (${n} bytes)`);
  }

  /** Index of the keyframe from which the replay towards instruction `step` starts, -1 if none. */
  logKeyframeFor(step) {
    return this.#x.vetro_log_keyframe_for(this.#vm, BigInt(step));
  }

  /** The log events: [{ i, step, kind, label, weak, user }]. */
  logEvents() {
    return this.#json(this.#x.vetro_log_events(this.#vm)) ?? [];
  }

  /**
   * Replay of the log from the last keyframe not beyond `step` (which must be
   * present). Throws an Error with `code` ('NoLog', 'KeyframeMissing',
   * 'Refused') and the reason.
   */
  replayStart(step = 0) {
    const r = this.#x.vetro_replay_start(this.#vm, BigInt(step));
    if (r !== 0) {
      const code = REPLAY_START[r] ?? String(r);
      throw Object.assign(new Error(`replay: ${code}: ${this.#message()}`), { code });
    }
  }

  /**
   * The interrupts, the virtio queues' indices and the host connections'
   * TCP state as text (Machine::irq_diag, ADR 0106); null on an older
   * build without the export. Reads only.
   */
  irqDiag() {
    if (!this.#x.vetro_irq_diag) return null;
    return utf8.decode(this.#result(this.#x.vetro_irq_diag(this.#vm)));
  }

  /** The registers at the point reached (text of Machine::registers_text). */
  registersText() {
    return utf8.decode(this.#result(this.#x.vetro_registers_text(this.#vm)));
  }

  /** `len` bytes at virtual address `va` (BigInt or Number): { bytes } or { fault } (BigInt). */
  readVirt(va, len) {
    const x = this.#x;
    const p = len ? x.vetro_alloc(len) >>> 0 : 0;
    const f = x.vetro_alloc(8) >>> 0;
    const ok = x.vetro_read_virt(this.#vm, BigInt(va), p, len, f) === 1;
    const out = ok ? { bytes: new Uint8Array(x.memory.buffer, p, len).slice() } : { fault: new BigUint64Array(x.memory.buffer, f, 1)[0] };
    if (len) x.vetro_free(p, len);
    x.vetro_free(f, 8);
    return out;
  }

  /** Physical address of `va` (BigInt), or null if it is not mapped. */
  translate(va) {
    const pa = this.#x.vetro_translate(this.#vm, BigInt(va));
    return pa === 0xffffffffffffffffn ? null : pa;
  }

  // ---- Out-of-band process memory scanner & value patcher --------------------

  /** Whether the kernel profile (kallsyms + BTF) is already loaded for memory scanning. */
  memHasKernel() {
    return this.#x.vetro_mem_has_kernel ? this.#x.vetro_mem_has_kernel(this.#vm) === 1 : false;
  }

  /** Loads the kernel profile from Android boot.img or raw ARM64 kernel Image bytes. */
  memLoadKernel(bytes) {
    const x = this.#x;
    if (!x.vetro_mem_load_kernel) return { ok: false, error: 'memory scanner not in this WASM build' };
    const [p, n] = copyIn(x, bytes);
    const len = x.vetro_mem_load_kernel(this.#vm, p, n);
    if (n) x.vetro_free(p, n);
    return this.#json(len) ?? { ok: false, error: 'empty response' };
  }

  /** Lists user-space processes from guest RAM: { ok, processes | error }. */
  memProcesses() {
    if (!this.#x.vetro_mem_processes) return { ok: false, error: 'memory scanner not in this WASM build' };
    return this.#json(this.#x.vetro_mem_processes(this.#vm)) ?? { ok: false, error: 'empty response' };
  }

  /** Scans or refines process memory: { ok, pid, total, truncated, scannedBytes, hits | error }. */
  memScan({ pid, type, mode, writableOnly = true, bytes = null }) {
    const x = this.#x;
    if (!x.vetro_mem_scan) return { ok: false, error: 'memory scanner not in this WASM build' };
    const typeCode = typeof type === 'number' ? type : MEM_TYPE[type];
    const modeCode = typeof mode === 'number' ? mode : MEM_MODE[mode];
    const [p, n] = bytes && bytes.length ? copyIn(x, bytes) : [0, 0];
    const len = x.vetro_mem_scan(this.#vm, pid | 0, typeCode, modeCode, writableOnly ? 1 : 0, p, n);
    if (n) x.vetro_free(p, n);
    return this.#json(len) ?? { ok: false, error: 'empty response' };
  }

  /** Reads up to 4096 bytes at virtual address `va` of `pid`: { ok, va, hex | error }. */
  memRead(pid, va, len = 128) {
    if (!this.#x.vetro_mem_read) return { ok: false, error: 'memory scanner not in this WASM build' };
    return this.#json(this.#x.vetro_mem_read(this.#vm, pid | 0, BigInt(va), len)) ?? { ok: false, error: 'empty response' };
  }

  /** Writes `bytes` directly to virtual address `va` of `pid` in guest RAM. */
  memWrite(pid, va, bytes) {
    const x = this.#x;
    if (!x.vetro_mem_write) return false;
    const [p, n] = copyIn(x, bytes);
    const ok = x.vetro_mem_write(this.#vm, pid | 0, BigInt(va), p, n) === 1;
    if (n) x.vetro_free(p, n);
    return ok;
  }

  /** Pins or unpins a frozen value at `(pid, va)`. Returns count of active freezes. */
  memFreeze(pid, va, bytes, enable) {
    const x = this.#x;
    if (!x.vetro_mem_freeze) return 0;
    const [p, n] = enable && bytes && bytes.length ? copyIn(x, bytes) : [0, 0];
    const count = x.vetro_mem_freeze(this.#vm, pid | 0, BigInt(va), p, n, enable ? 1 : 0);
    if (n) x.vetro_free(p, n);
    return count;
  }

  /** Re-applies all active frozen values to guest RAM. */
  memApplyFreezes() {
    return this.#x.vetro_mem_apply_freezes ? this.#x.vetro_mem_apply_freezes(this.#vm) : 0;
  }

  /** Number of active frozen values. */
  memFreezeCount() {
    return this.#x.vetro_mem_freeze_count ? this.#x.vetro_mem_freeze_count(this.#vm) : 0;
  }

  /** Clears stored scan hits (and freezes when `clearFreezes` is true). */
  memClear(clearFreezes = false) {
    this.#x.vetro_mem_clear?.(this.#vm, clearFreezes ? 1 : 0);
  }

  /**
   * Writes `bytes` into RAM at physical address `pa` (a bare-metal program,
   * tests); with `pc` the running core starts there. False outside the RAM.
   */
  loadRaw(pa, bytes, pc = 0n) {
    const x = this.#x;
    const [p, n] = copyIn(x, bytes);
    const ok = x.vetro_load_raw(this.#vm, BigInt(pa), p, n, BigInt(pc)) === 1;
    if (n) x.vetro_free(p, n);
    return ok;
  }

  /** `len` bytes of RAM at physical address `pa`, or null outside the RAM. */
  readPhys(pa, len) {
    const x = this.#x;
    const p = x.vetro_alloc(Math.max(len, 1)) >>> 0;
    const ok = x.vetro_read_phys(this.#vm, BigInt(pa), p, len) === 1;
    const out = ok ? new Uint8Array(x.memory.buffer, p, len).slice() : null;
    x.vetro_free(p, Math.max(len, 1));
    return out;
  }

  #message() {
    const x = this.#x;
    const ptr = x.vetro_message_ptr(this.#vm) >>> 0;
    return utf8.decode(unshared(new Uint8Array(x.memory.buffer, ptr, x.vetro_message_len(this.#vm))));
  }

  /** Kernel, initramfs (or null) and command line; throws on error. */
  loadLinux(image, initrd, cmdline) {
    const x = this.#x;
    const bufs = [copyIn(x, image), copyIn(x, initrd ?? new Uint8Array()), copyIn(x, toUtf8.encode(cmdline))];
    const code = x.vetro_load_linux(this.#vm, ...bufs.flat());
    for (const [p, n] of bufs) x.vetro_free(p, n);
    if (code !== 0) throw new Error(`vetro_load_linux: codice ${code}: ${this.#message()}`);
  }

  /**
   * Boot from Android images (ABI 12, ADR 0018): `boot` (boot.img),
   * `vendorBoot`, `initBoot` (Uint8Array or null), `params` (bootloader
   * parameters: `androidboot.*` go into the bootconfig), `recovery`. Returns
   * the description of kernel and ramdisks; throws on error.
   */
  loadAndroid({ boot, vendorBoot = null, initBoot = null, params = '', recovery = false }) {
    const x = this.#x;
    const empty = new Uint8Array();
    const bufs = [copyIn(x, boot), copyIn(x, vendorBoot ?? empty), copyIn(x, initBoot ?? empty), copyIn(x, toUtf8.encode(params))];
    const code = x.vetro_load_android(this.#vm, ...bufs.flat(), recovery ? 1 : 0);
    for (const [p, n] of bufs) if (n) x.vetro_free(p, n);
    const msg = this.#message();
    if (code !== 0) throw new Error(`vetro_load_android: code ${code}: ${msg}`);
    return msg;
  }

  /** Runs at most `budget` instructions; returns the reason for stopping. */
  run(budget) {
    const x = this.#x;
    if (this.#lost) throw this.#lost;
    const code = x.vetro_run(this.#vm, BigInt(budget));
    if (this.#par) {
      // A core whose Worker died (ADR 0042): the machine cannot go on.
      const lost = x.vetro_parallel_lost?.(this.#vm) >>> 0;
      if (lost) {
        this.#lost ??= new Error(`core ${lost} stopped: its Worker failed${lastCoreFailure ? ` (${trapFrames(lastCoreFailure)})` : ''}`);
        throw this.#lost;
      }
    }
    if (STOP[code] === 'Unimplemented') {
      const pc = x.vetro_unimplemented_pc(this.#vm).toString(16);
      const raw = (x.vetro_unimplemented_raw(this.#vm) >>> 0).toString(16).padStart(8, '0');
      return `Unimplemented { pc: 0x${pc}, raw: 0x${raw}, what: ${JSON.stringify(this.#message())} }`;
    }
    return STOP[code] ?? `codice ${code}`;
  }

  /** The console output since the last read (Uint8Array). */
  consoleRead() {
    const x = this.#x;
    const parts = [];
    let total = 0;
    for (;;) {
      const n = x.vetro_console_read(this.#vm, this.#buf, this.#cap);
      if (n === 0) break;
      parts.push(new Uint8Array(x.memory.buffer, this.#buf, n).slice());
      total += n;
    }
    if (parts.length === 1) return parts[0];
    const out = new Uint8Array(total);
    let at = 0;
    for (const p of parts) {
      out.set(p, at);
      at += p.length;
    }
    return out;
  }

  /** Writes to the console, as from the keyboard. */
  consoleWrite(text) {
    const x = this.#x;
    const [p, n] = copyIn(x, toUtf8.encode(text));
    x.vetro_console_write(this.#vm, p, n);
    x.vetro_free(p, n);
  }

  /**
   * Turns on the system-mode JIT (ADR 0013): `threshold` entries
   * before translating a block, `batch` blocks per module. The result
   * doesn't change, only the speed.
   */
  setJit(threshold = 64, batch = 16, { profile = false, names = false } = {}) {
    // Bit 0: instruction classes of the interpreter; bit 1: region functions
    // named after their guest PC (V8 CPU profiles, ADR 0041).
    const flags = (profile ? 1 : 0) | (names ? 2 : 0);
    if (flags) this.#x.vetro_machine_set_jit_with(this.#vm, threshold, batch, flags);
    else this.#x.vetro_machine_set_jit(this.#vm, threshold, batch);
  }

  /** With `setJit(..., { profile: true })`: the report of the interpreter's instruction classes (text), or null. */
  jitProfile(n = 40) {
    const len = this.#x.vetro_jit_profile(this.#vm, n);
    return len ? utf8.decode(this.#result(len)) : null;
  }

  /** Machine measurement counters: where the steps go (interpreter, WFI), device services. */
  perf() {
    return this.#u64s(this.#x.vetro_perf, ['interpSteps', 'wfiSteps', 'wfis', 'syncs', 'services', 'interpCold', 'interpPlain']);
  }

  /** Starts the kernel and user accounting (research; no effect on execution). */
  kstatsEnable() {
    this.#x.vetro_kstats_enable(this.#vm);
  }

  /**
   * Kernel and user counters (`Machine::kstats_flat`) as a BigUint64Array, or
   * null when not enabled (or an older build).
   */
  kstatsRaw() {
    const x = this.#x;
    if (!x.vetro_kstats) return null;
    const cap = 2048;
    const p = x.vetro_alloc(8 * cap) >>> 0;
    const n = x.vetro_kstats(this.#vm, p, cap) >>> 0;
    const out = n ? new BigUint64Array(x.memory.buffer, p, Math.min(n, cap)).slice() : null;
    x.vetro_free(p, 8 * cap);
    return out;
  }

  /** JIT counters (`SysJitStats`), or null without JIT. The `ld*`/`st*` reasons follow `vetro_jit::sys::Why` (ADR 0060). */
  jitStats() {
    const x = this.#x;
    const names = ['jitSteps', 'runs', 'resolves', 'calls', 'blocks', 'modules', 'reused', 'invalidatedPages', 'faults',
      'svcs', 'stops', 'epochs', 'tlbFlushes', 'tlbFills', 'resets', 'yields', 'hostLds', 'hostSts', 'epochsRegs', 'epochsTlbi',
      'epochsCode', 'wasmBytes', 'baseSwitches', 'tlbiPartial', 'jcProbes', 'memoHits', 'regimeSwitches', 'evictions', 'evictedModules', 'dispatches',
      'chains', 'chainCalls', 'exitInPage', 'exitCallOut', 'exitOut', 'exitRet', 'exitBr', 'exitBlr', 'exitLimit',
      'resolveHits', 'lookups', 'lookNew', 'lookCold', 'lookWait', 'lookOne', 'runCold', 'runOne', 'jcEvicts', 'jcCtx', 'mapEntries', 'frontHits',
      'ldEl0', 'stEl0', 'flushedEntries', 'flushedBase', 'tlbScanned',
      ...['ld', 'st'].flatMap((k) => WHY.map((w) => `${k}${w}`)), 'isbs', 'isbStops'];
    const p = x.vetro_alloc(8 * names.length) >>> 0;
    const n = x.vetro_jit_stats(this.#vm, p, names.length);
    const v = new BigUint64Array(x.memory.buffer, p, names.length);
    // Older builds write fewer counters: only the first `n`.
    const out = n ? Object.fromEntries(names.slice(0, n).map((k, i) => [k, Number(v[i])])) : null;
    x.vetro_free(p, 8 * names.length);
    return out;
  }

  /**
   * The starts of the regions the JIT has compiled (ADR 0063): 9 bytes each
   * (`pc` u64 LE, region parameters u8); empty without the JIT. Host-side
   * knowledge, not machine state.
   */
  jitHot() {
    return this.#result(this.#x.vetro_jit_hot(this.#vm));
  }

  /**
   * Makes region starts (as `jitHot` returns them) hot at once (ADR 0063):
   * compiled the first time they are entered. The guest's execution does not
   * change.
   */
  jitSeed(bytes) {
    const x = this.#x;
    const [p, n] = copyIn(x, bytes);
    x.vetro_jit_seed(this.#vm, p, n - (n % 9));
    if (n) x.vetro_free(p, n);
  }

  /** Instructions executed (BigInt). */
  get steps() {
    return this.#x.vetro_steps(this.#vm);
  }

  /** Guest time in ns (BigInt). */
  get guestNs() {
    return this.#x.vetro_guest_ns(this.#vm);
  }

  /**
   * The guest CPU speed (ADR 0051): instructions per core in 10 ns of guest
   * time; 1 is the reference machine's 100 MHz.
   */
  get speed() {
    return this.#x.vetro_speed(this.#vm) >>> 0;
  }

  /**
   * The cores guest time is shared by (ADR 0074): in turns the
   * cores that are on, so a core parked with CPU hotplug does not count
   * (ABI 23).
   */
  get timeCores() {
    return this.#x.vetro_time_cores(this.#vm) >>> 0;
  }

  /**
   * Changes the guest CPU speed from this instruction on: the guest's clock
   * goes on from its value. An input, recorded for replay. False if refused
   * (out of 1..64, a replay in progress, or with the cores in parallel a
   * core that did not pause for the change, ADR 0103).
   */
  setSpeed(speed) {
    return this.#x.vetro_speed_set(this.#vm, speed) === 0;
  }

  /**
   * Frees the machine. Afterwards every method throws instead of reading
   * freed memory (whose lock words may then be anything: `readPhys` after
   * `free` waited forever on the board's lock, or returned null; the litmus
   * test hung for hours that way). Throws with the cores in parallel: their
   * Workers still run on it (`stopParallel` first). A second call does
   * nothing.
   */
  free() {
    if (this.#x === FREED) return;
    if (this.#par) throw new Error('Machine.free with the cores in parallel: stopParallel first');
    this.#x.vetro_free(this.#buf, this.#cap);
    this.#x.vetro_machine_free(this.#vm);
    this.#x = FREED;
    this.#vm = 0;
  }

  // ---- Cores in parallel (ADR 0042) -------------------------------------

  /** The Workers of cores 1..n while the cores run in parallel. */
  #par = null;

  /**
   * Set once a core Worker failed after `ready` (a trap or an exception in
   * its core, an `error` or `messageerror` event, an exit without its
   * report): that core stopped at an unknown point, possibly holding state
   * the others share, so the machine stops with this error (`run` throws
   * it) rather than going on with a corrupted guest.
   */
  #lost = null;

  /** True while cores 1..n run in their Workers. */
  get parallel() {
    return this.#par !== null;
  }

  /**
   * Runs cores 1..n each in a Worker of its own (`core-worker.mjs`) on the
   * shared memory of the threads build; core 0 keeps running in `run`. Not
   * deterministic: stop with `stopParallel` before saving or recording.
   * `jit`: { threshold, batch } for every core's JIT, or null. `shareJit`
   * (default true): the cores' JIT engines share the modules they compile
   * (ADR 0068). Resolves with the number of Workers once they all run;
   * rejects if one does not start within `readyMs` (it is terminated and
   * the cores are back in turns).
   */
  async startParallel({ jit = null, budget = 1_000_000, shareJit = true, workerUrl = new URL('./core-worker.mjs', import.meta.url), readyMs = 60_000, lazy = null, running = null, sharePeers = 'running' } = {}) {
    const x = this.#x;
    if (this.#lost) throw this.#lost;
    if (this.#par) throw new Error('the cores already run in parallel');
    if (!x.module || typeof SharedArrayBuffer === 'undefined' || !(x.memory.buffer instanceof SharedArrayBuffer)) {
      throw new Error('parallel cores need the threads build of vetro-wasm (tools/wasm-threads.sh)');
    }
    const n = x.vetro_parallel_start(this.#vm);
    if (n === 0) throw new Error(`vetro_parallel_start: ${this.#message()}`);
    const tlsSize = x.__tls_size.value;
    // One JIT code budget for the process, split between the engines (this
    // thread's and one per core Worker): V8's limits are per process. With
    // four cores and a full budget each, Android in Node ran out of memory
    // mappings within minutes ("Commit wasm code space Allocation failed").
    const total = x.jitEngine?.budget ?? CODE_BUDGET;
    // `running`: the cores that will run (ADR 0102: the others are parked
    // with CPU hotplug and compile nothing); by default all of them.
    const jitBudget = engineBudget(total, running ?? n + 1);
    if (x.jitEngine) x.jitEngine.budget = jitBudget;
    // ADR 0068: every pair of engines (this thread's is 0, core i's Worker
    // is i) connected by a MessageChannel, over which each posts the modules
    // it compiles.
    const peers = Array.from({ length: n + 1 }, () => []);
    if (jit && shareJit && x.jitEngine) {
      // ADR 0104: only the engines of the cores that run are connected.
      for (const [i, j] of sharePairs(n + 1, running, sharePeers)) {
        const ch = new MessageChannel();
        peers[i].push(ch.port1);
        peers[j].push(ch.port2);
      }
      for (const p of peers[0]) x.jitEngine.connect(p);
    }
    const par = { workers: [], allocs: [], total, closed: false };
    // A core Worker that fails after `ready`: the machine stops (`#lost`),
    // and the other cores are asked to stop, so that none waits for it.
    const lost = (i, error) => {
      if (par.closed) return;
      this.#lost ??= new Error(`core ${i} stopped: ${error}`);
      x.vetro_parallel_request_stop(this.#vm);
    };
    try {
      for (let i = 1; i <= n; i++) {
        const core = x.vetro_parallel_core(this.#vm, i) >>> 0;
        const stack = x.vetro_alloc(CORE_STACK) >>> 0;
        const tls = x.vetro_alloc(Math.max(tlsSize, 16)) >>> 0;
        if (stack) par.allocs.push([stack, CORE_STACK]);
        if (tls) par.allocs.push([tls, Math.max(tlsSize, 16)]);
        if (!stack || !tls) throw new Error('vetro_alloc failed for a core Worker');
        par.workers.push(await spawnCore(workerUrl, { module: x.module, memory: x.memory, core, stackTop: stack + CORE_STACK, tls, jit, jitBudget, budget, peers: peers[i], lazy }, peers[i], (e) => lost(i, e)));
      }
      let timer;
      const late = new Promise((_, ko) => {
        timer = setTimeout(() => ko(new Error(`a core Worker did not start within ${readyMs} ms`)), readyMs);
      });
      try {
        await Promise.race([Promise.all(par.workers.map((w) => w.ready)), late]);
      } finally {
        clearTimeout(timer);
      }
      if (this.#lost) throw this.#lost;
    } catch (e) {
      // A core Worker that does not start (its script refused, an error
      // before `ready`) must not leave the machine waiting for it: the cores
      // that did start stop, all of them go back in turns, and the caller
      // hears why. One that never answered is terminated: it would never
      // report either.
      for (const w of par.workers) if (!w.started()) w.kill();
      await this.#takeBack(par);
      throw e;
    }
    this.#par = par;
    return n;
  }

  /** Stops the cores' Workers of `par` and takes the cores back. */
  async #takeBack(p) {
    const x = this.#x;
    x.vetro_parallel_request_stop(this.#vm);
    const reports = await Promise.all(p.workers.map((w) => w.done));
    p.closed = true;
    x.vetro_parallel_stop(this.#vm);
    x.jitEngine?.disconnect();
    for (const w of p.workers) w.terminate();
    for (const [ptr, len] of p.allocs) x.vetro_free(ptr, len);
    if (x.jitEngine) x.jitEngine.budget = p.total;
    return reports;
  }

  /**
   * Resolves once every core Worker has answered a ping from its event loop
   * (which it returns to while its core runs, so V8's tasks for it run).
   */
  /**
   * What the cores are doing, for a watchdog's report (text, one line per
   * core Worker): parallel or not, a lost core, and for each Worker whether
   * it started, finished, its last message and the pings not answered.
   */
  parallelState() {
    if (this.#x === FREED) return 'machine freed';
    const p = this.#par;
    if (!p) return `cores in turns${this.#lost ? `, lost: ${this.#lost.message}` : ''}`;
    const lost = this.#x.vetro_parallel_lost?.(this.#vm) >>> 0;
    return [`cores in parallel, lost core: ${lost || 'none'}${this.#lost ? ` (${this.#lost.message})` : ''}`,
      ...p.workers.map((w, i) => `  core ${i + 1}: ${w.state()}`)].join('\n');
  }

  async pingCores() {
    if (!this.#par) return;
    await Promise.all(this.#par.workers.map((w) => w.ping()));
  }

  /**
   * ADR 0104: each core Worker's JIT engine counters (`JitEngine.memory()`
   * and its compile counters) as of its last pong, core 1 first; asks for
   * fresh ones (a ping, not awaited) at most every `everyMs`. Empty when the
   * cores run in turns.
   */
  coreJit(everyMs = 5000) {
    const p = this.#par;
    if (!p) return [];
    const now = performance.now();
    if (!(p.jitAsked > now - everyMs)) {
      p.jitAsked = now;
      // One ping at a time per Worker: a parked core's Worker may not answer
      // for long (its core waits in Rust, ADR 0104).
      for (const w of p.workers) {
        if (w.jitAsking) continue;
        w.jitAsking = true;
        w.ping().then(() => (w.jitAsking = false));
      }
    }
    return p.workers.map((w) => w.jit());
  }

  /**
   * Stops cores 1..n and takes them back (the cores are in turns again,
   * deterministic): resolves with each Worker's report ({ stop, executed, jit }).
   */
  async stopParallel() {
    const p = this.#par;
    if (!p) return [];
    const reports = await this.#takeBack(p);
    this.#par = null;
    return reports;
  }
}

/** A freed Machine's exports: any use throws (see `Machine.free`). */
const FREED = new Proxy({}, {
  get(_, name) {
    throw new Error(`Machine used after free() (${String(name)})`);
  },
});

/** Stack of a core Worker's thread (bytes). */
const CORE_STACK = 2 << 20;
/** The stack of a Worker that gives a lazy restore's pieces (lazyGiver). */
const GIVER_STACK = 1 << 20;

/**
 * Starts a core Worker: { ready, done, started, ping, kill, terminate },
 * `ready` resolving when the core runs, `done` with its final report.
 * `onLost(error)` is called once if the Worker fails after `ready` (an
 * error, a message that cannot be read, an exit without its report).
 */
/**
 * ADR 0104: the pairs of JIT engines connected to share their modules (ADR
 * 0068), out of `engines` (core 0's and one per core Worker). With
 * `sharePeers` 'running' (the default) only the engines of the cores that
 * run, 0..running-1: a parked core's Worker waits in Rust and never returns
 * to its event loop, so every module posted to it stayed queued there, its
 * code alive, until the Workers were stopped; with two cores online of the
 * phone's four the renderer reached Chrome's 8 GiB data limit within 20-41
 * minutes (4 crashes in 4 runs). 'all' connects every pair (before ADR 0104).
 */
export function sharePairs(engines, running = null, sharePeers = 'running') {
  const n = sharePeers === 'running' && running ? Math.min(engines, Math.max(1, Math.floor(running))) : engines;
  const pairs = [];
  for (let i = 0; i < n; i++) for (let j = i + 1; j < n; j++) pairs.push([i, j]);
  return pairs;
}

async function spawnCore(url, msg, transfer = [], onLost = () => {}) {
  let ready, done, fail;
  const pReady = new Promise((ok, ko) => {
    ready = ok;
    fail = ko;
  });
  // Rejected only before `ready`; nobody may be listening by then.
  pReady.catch(() => {});
  const pDone = new Promise((ok) => (done = ok));
  let started = false;
  let finished = false;
  const pongs = [];
  const failed = (error) => {
    if (finished) return;
    finished = true;
    lastCoreFailure = String(error);
    console.error(`core Worker: ${error}`);
    fail(new Error(error));
    done({ stop: 'Error', error, executed: 0 });
    if (started) onLost(error);
  };
  let last = 'none';
  let lastJit = null;
  const t0 = performance.now();
  const onMsg = (m) => {
    last = `${m.type}${m.at ? ` (in ${m.at})` : ''} at ${(performance.now() - t0).toFixed(0)} ms`;
    if (m.type === 'pong') {
      if (m.jit) lastJit = m.jit;
      pongs.shift()?.();
    }
    else if (m.type === 'ready') {
      started = true;
      ready();
    } else if (m.type === 'done') {
      finished = true;
      done(m);
    } else if (m.type === 'error') failed(m.error);
    else if (m.type === 'lazy-wait') lazyWaitHook?.(m.ms, m.bytes);
  };
  let w, ping, terminate;
  if (typeof Worker === 'function' && typeof process === 'undefined') {
    w = new Worker(url, { type: 'module' });
    w.onmessage = (e) => onMsg(e.data);
    // A script that does not load (refused, e.g. without the isolation
    // headers, or missing) or an uncaught error: an `error` event, with no
    // message when the script never loaded.
    w.onerror = (e) => {
      e.preventDefault?.();
      failed(e.message || (started ? `the core Worker ${url} failed` : `the core Worker ${url} did not start (its script did not load)`));
    };
    w.onmessageerror = () => failed(`a message of the core Worker ${url} could not be read`);
    ping = () => new Promise((ok) => {
      pongs.push(ok);
      w.postMessage({ type: 'ping' });
    });
    terminate = () => w.terminate();
  } else {
    const { Worker: NodeWorker } = await import('node:worker_threads');
    w = new NodeWorker(url);
    w.on('message', onMsg);
    w.on('error', (e) => failed(String(e?.stack ?? e)));
    w.on('messageerror', () => failed(`a message of the core Worker ${url} could not be read`));
    w.on('exit', (code) => failed(`the core Worker exited (code ${code}) without its report`));
    ping = () => new Promise((ok) => {
      pongs.push(ok);
      w.postMessage({ type: 'ping' });
    });
    terminate = () => w.terminate();
  }
  w.postMessage(msg, transfer);
  return {
    ready: pReady,
    done: pDone,
    ping,
    /** ADR 0104: the engine counters of the last pong (null before one). */
    jit: () => lastJit,
    started: () => started,
    state: () => `started ${started}, finished ${finished}, last message ${last}, pings waiting ${pongs.length}, ${(performance.now() - t0).toFixed(0)} ms old`,
    // A Worker that never answered: terminated, with an empty report.
    kill: () => {
      started = false;
      failed('terminated: it did not start');
      terminate();
    },
    terminate: () => {
      finished = true;
      terminate();
    },
  };
}

/**
 * A connection from JS to a TCP service of the guest (see
 * `Machine.connectGuest`). Synchronous: `send` queues, `recv` reads what
 * has arrived; the bytes move while the machine runs (`run`), so
 * the user alternates the two, like the console. Writing, reading ready bytes,
 * closing are machine inputs (to be recorded for replay); the
 * state isn't.
 */
export class GuestSocket {
  #x;
  #vm;
  #buf;
  #cap = 64 * 1024;

  constructor(x, vm, id) {
    this.#x = x;
    this.#vm = vm;
    /** Id of the connection in the stack (BigInt). */
    this.id = id;
    this.#buf = x.vetro_alloc(this.#cap) >>> 0;
  }

  /**
   * { state, reason, readable, writable, guestEof, unsent }: state in
   * NET_STATE, reason in NET_REASON (null while it is open), guestEof true
   * when the guest has closed its direction and everything has been read.
   */
  state() {
    const x = this.#x;
    const code = x.vetro_net_state(this.#vm, this.id, this.#buf, 5);
    if (code === 0) return { state: 'Unknown', reason: null, readable: 0, writable: 0, guestEof: false, unsent: 0 };
    const [reason, readable, writable, eof, unsent] = new Uint32Array(x.memory.buffer, this.#buf, 5);
    return { state: NET_STATE[code], reason: NET_REASON[reason], readable, writable, guestEof: eof === 1, unsent };
  }

  /** Queues bytes (Uint8Array) for the guest; returns how many it took. */
  send(bytes) {
    let sent = 0;
    while (sent < bytes.length) {
      const n = Math.min(this.#cap, bytes.length - sent);
      new Uint8Array(this.#x.memory.buffer, this.#buf, n).set(bytes.subarray(sent, sent + n));
      const k = this.#x.vetro_net_send(this.#vm, this.id, this.#buf, n);
      sent += k;
      if (k < n) break;
    }
    return sent;
  }

  /** The bytes arrived from the guest (Uint8Array, empty if there are none). */
  recv() {
    const x = this.#x;
    const parts = [];
    let total = 0;
    for (;;) {
      const n = x.vetro_net_recv(this.#vm, this.id, this.#buf, this.#cap);
      if (n === 0) break;
      parts.push(new Uint8Array(x.memory.buffer, this.#buf, n).slice());
      total += n;
    }
    if (parts.length === 1) return parts[0];
    const out = new Uint8Array(total);
    let at = 0;
    for (const p of parts) {
      out.set(p, at);
      at += p.length;
    }
    return out;
  }

  /** Closes the JS→guest direction (FIN after the queued bytes). */
  shutdown() {
    this.#x.vetro_net_shutdown(this.#vm, this.id);
  }

  /** Aborts the connection (RST to the guest). */
  abort() {
    this.#x.vetro_net_abort(this.#vm, this.id);
  }

  /** Forgets the connection (if it is alive it aborts it) and frees the buffer. */
  release() {
    if (!this.#buf) return;
    this.#x.vetro_net_release(this.#vm, this.id);
    this.#x.vetro_free(this.#buf, this.#cap);
    this.#buf = 0;
  }
}

/**
 * The file manager from JS (see `Machine.files`): operations on the guest's
 * files through the `vetro-files` daemon over virtio-vsock (ADR 0020).
 * Every operation returns a Promise that resolves (or fails with an
 * Error with `code`, for example 'ENOENT', and `errno`) during a `pump()`.
 * The inotify events of the watches arrive at `onEvent({ wd, mask,
 * cookie, name })`. Requesting, sending and reading are machine inputs
 * (recorded for replay); `status()` isn't.
 */
export class GuestFiles {
  #x;
  #vm;
  #pending = new Map();
  /** Callback for the inotify events. */
  onEvent = null;

  constructor(x, vm, port = 0) {
    this.#x = x;
    this.#vm = vm;
    if (x.vetro_files_open(vm, port) !== 1) throw new Error('vetro_files_open: the machine has no virtio-vsock (DEV.VSOCK)');
  }

  /** { state: 'None' | 'Connecting' | 'Ready', pending, generation, maxChunk, selinux }. */
  status() {
    const x = this.#x;
    const p = x.vetro_alloc(16) >>> 0;
    const code = x.vetro_files_status(this.#vm, p, 4);
    const [pending, generation, maxChunk, flags] = new Uint32Array(x.memory.buffer, p, 4);
    x.vetro_free(p, 16);
    return { state: FILES_STATUS[code], pending, generation, maxChunk, selinux: (flags & 1) === 1 };
  }

  #request(op, path, b = null, x = 0n, y = 0n) {
    const ex = this.#x;
    const a = copyIn(ex, pathBytes(path));
    const bb = copyIn(ex, typeof b === 'string' ? pathBytes(b) : b ?? new Uint8Array());
    const id = ex.vetro_files_request(this.#vm, op, ...a, ...bb, BigInt(x), BigInt(y));
    for (const [p, n] of [a, bb]) if (n) ex.vetro_free(p, n);
    if (id === 0) return Promise.reject(new Error(`vetro_files_request(${op}, ${path}): refused`));
    return new Promise((ok, ko) => this.#pending.set(id, { ok, ko }));
  }

  /** Metadata: { kind, mode, uid, gid, size, mtime, mtimeNs, nlink, link, selinux }. */
  stat(path) {
    return this.#request(FILES_OP.STAT, path).then((r) => r.stat);
  }

  /** The entries of the folder: [{ name, stat }], in name order. */
  list(path) {
    return this.#request(FILES_OP.LIST, path).then((r) => r.entries);
  }

  /** { size, data: Uint8Array }: `length` bytes from `offset` (null = to the end). */
  read(path, offset = 0, length = null) {
    return this.#request(FILES_OP.READ, path, null, offset, length === null ? 0xffffffffffffffffn : length)
      .then((r) => ({ size: r.size, data: r.data }));
  }

  /** Replaces the file (atomic write; owner, mode and xattrs stay). Returns the new metadata. */
  writeFile(path, bytes, mode = 0o644) {
    return this.#request(FILES_OP.WRITE, path, bytes, mode).then((r) => r.stat);
  }

  mkdir(path, mode = 0o755) {
    return this.#request(FILES_OP.MKDIR, path, null, mode).then(() => undefined);
  }

  create(path, mode = 0o644) {
    return this.#request(FILES_OP.CREATE, path, null, mode).then(() => undefined);
  }

  delete(path, { recursive = false } = {}) {
    return this.#request(FILES_OP.DELETE, path, null, recursive ? 1 : 0).then(() => undefined);
  }

  rename(from, to) {
    return this.#request(FILES_OP.RENAME, from, to).then(() => undefined);
  }

  /** Watches a folder with inotify: the id (wd) of the events. */
  watch(path) {
    return this.#request(FILES_OP.WATCH, path).then((r) => r.wd);
  }

  unwatch(wd) {
    return this.#request(FILES_OP.UNWATCH, '/', null, wd).then(() => undefined);
  }

  /**
   * SQL on the SQLite database `path`, in the guest with the real engine and as the
   * owner of the file (ADR 0021): statements in one transaction (except
   * `readonly`), `params` bound to ?1, ?2, ... (see encodeSqlArgs); with
   * `expect`, a different number of changed rows rolls everything back. Returns
   * { changes, lastRowid (BigInt), truncated, columns, rows }; a refusal
   * by SQLite is an error with code 'SQLITE' and sqlite (the code).
   */
  sql(path, sql, params = [], { expect = null, readonly = false } = {}) {
    const x = expect === null ? 0xffffffffffffffffn : BigInt(expect);
    return this.#request(FILES_OP.SQL, path, encodeSqlArgs(sql, params), x, readonly ? 1 : 0).then((r) => ({
      changes: r.changes,
      lastRowid: BigInt(r.lastRowid),
      truncated: r.truncated,
      columns: r.columns,
      rows: r.rows.map((row) => row.map(sqlValue)),
    }));
  }

  /**
   * Guest core `core` (1..3) online (`on`) or parked through Linux CPU
   * hotplug, by the daemon itself (ADR 0084: no adb after a restore).
   * Resolves with the kernel's online mask (e.g. '0-3'); a daemon without
   * the request fails with code 'ENOSYS'.
   */
  cpu(core, on) {
    return this.#request(FILES_OP.CPU, '/', null, core, on ? 1 : 0).then((r) => r.online);
  }

  /** Advances the client and delivers responses and events; returns how many messages. */
  pump() {
    const x = this.#x;
    x.vetro_files_pump(this.#vm);
    let count = 0;
    for (;;) {
      const n = x.vetro_files_take(this.#vm) >>> 0;
      if (n === 0) return count;
      count++;
      const ptr = x.vetro_files_ptr(this.#vm) >>> 0;
      const buf = new Uint8Array(x.memory.buffer, ptr, n);
      const jl = buf[0] | (buf[1] << 8) | (buf[2] << 16) | (buf[3] << 24);
      const msg = JSON.parse(utf8.decode(unshared(buf.subarray(4, 4 + jl))));
      if (msg.kind === 'event') {
        this.onEvent?.(msg);
        continue;
      }
      if (msg.type === 'data') msg.data = buf.slice(4 + jl, 4 + jl + msg.length);
      const p = this.#pending.get(msg.op);
      if (!p) continue;
      this.#pending.delete(msg.op);
      if (msg.ok) p.ok(msg);
      else {
        const e = new Error(msg.error);
        e.code = msg.code;
        e.errno = msg.errno;
        if (msg.sqlite !== undefined) e.sqlite = msg.sqlite;
        p.ko(e);
      }
    }
  }

  /** Closes the connection; the requests in progress fail at the next pump (if there is one). */
  close() {
    this.#x.vetro_files_close(this.#vm);
    for (const p of this.#pending.values()) p.ko(Object.assign(new Error('file manager closed'), { code: 'CLOSED' }));
    this.#pending.clear();
  }
}
