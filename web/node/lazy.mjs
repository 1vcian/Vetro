// Lazy restore of a ready-made phone (ADR 0078): the phone starts once the
// part of the snapshot before the RAM has arrived; the RAM comes in pieces,
// on demand (a blocking fetch inside the guest's memory access) and in the
// background, in the order a restored phone first uses it. No Node API: it
// runs in the app's Worker and in Node (tests).
//
//   <image>/snapshots/<key>.lazy   the side file (vetro_snapshot::lazy):
//                                  the RAM section's pieces with their SHA-256,
//                                  the piece of every page, the order of use
//
// The snapshot file is the published one, unchanged: the pieces are byte
// ranges of it. The whole file still ends up in the snapshot cache (OPFS), as
// after an eager download: every 16 MiB chunk is checked against the info
// file's SHA-256 before the cache sees it, so the next visit restores from
// it the usual way.

import { PREBUILT_CHUNK } from './prebuilt.mjs';
import { sha256Hex } from './persist.mjs';

/** URL of a snapshot's side file for lazy restore. */
export const lazyIndexUrl = (base, key) => new URL(`snapshots/${key}.lazy`, base).href;

/** Bytes of a snapshot header (vetro_snapshot::HEADER_LEN). */
const HEADER_LEN = 36;

/**
 * The few fields of a side file the page needs before the module has it:
 * the snapshot length and the head length (bytes up to and including the
 * `RAM ` section header). Throws on anything that is not a side file.
 */
export function lazyIndexHead(bytes) {
  const magic = String.fromCharCode(...bytes.subarray(0, 8));
  if (magic !== 'VETROLZY' || bytes.length < 60) throw new Error('not a lazy-restore side file');
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (dv.getUint32(8, true) !== 1) throw new Error(`side file version ${dv.getUint32(8, true)}`);
  return { snapLen: Number(dv.getBigUint64(12, true)), headLen: Number(dv.getBigUint64(36, true)) };
}

/**
 * A blocking reader of byte ranges of `url`: `(at, view) => boolean` fills
 * `view` with the bytes at `at`. Synchronous XMLHttpRequest (allowed in
 * Workers), retried with a growing pause until it works or `giveUpMs` passed
 * (then false: the machine stops rather than run with other bytes).
 * `xhr`: the XMLHttpRequest class (tests); `onWait(ms, bytes)` after each
 * successful fetch.
 */
export function syncRangeFetcher({ url, xhr = globalThis.XMLHttpRequest, giveUpMs = 120_000, onWait = () => {} }) {
  if (!xhr) return null;
  return (at, view) => {
    const t0 = performance.now();
    for (let attempt = 0; ; attempt++) {
      try {
        const r = new xhr();
        r.open('GET', url, false);
        r.responseType = 'arraybuffer';
        r.setRequestHeader('Range', `bytes=${at}-${at + view.length - 1}`);
        r.send();
        const body = r.response ? new Uint8Array(r.response) : null;
        if (r.status === 206 && body && body.length === view.length) {
          view.set(body);
          onWait(performance.now() - t0, view.length);
          return true;
        }
      } catch {}
      if (performance.now() - t0 > giveUpMs) return false;
      pause(Math.min(4000, 100 << attempt));
    }
  }
}

/** A synchronous pause in a Worker: Atomics.wait where it is allowed, else a spin. */
function pause(ms) {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {
    const end = performance.now() + ms;
    while (performance.now() < end);
  }
}

/** Byte ranges received, merged: [[start, end), ...] in order. */
export class Ranges {
  list = [];

  add(a, b) {
    const out = [];
    let placed = false;
    for (const [s, e] of this.list) {
      if (e < a) out.push([s, e]);
      else if (b < s) {
        if (!placed) out.push([a, b]), (placed = true);
        out.push([s, e]);
      } else {
        a = Math.min(a, s);
        b = Math.max(b, e);
      }
    }
    if (!placed) out.push([a, b]);
    this.list = out;
  }

  /** True if [a, b) is all received. */
  has(a, b) {
    return this.list.some(([s, e]) => s <= a && b <= e);
  }

  /** The parts of [a, b) not received. */
  gaps(a, b) {
    const out = [];
    let at = a;
    for (const [s, e] of this.list) {
      if (e <= at) continue;
      if (s >= b) break;
      if (s > at) out.push([at, Math.min(s, b)]);
      at = Math.max(at, e);
      if (at >= b) break;
    }
    if (at < b) out.push([at, b]);
    return out;
  }
}

/**
 * Groups pieces ({ piece, at, len }, in the order wanted) into requests of
 * contiguous pieces of at most `max` bytes, keeping the order of their first
 * piece.
 */
export function groupPieces(pieces, max = 4 << 20) {
  const out = [];
  let cur = null;
  for (const p of pieces) {
    if (cur && cur.at + cur.len === p.at && cur.len + p.len <= max) {
      cur.pieces.push(p);
      cur.len += p.len;
    } else {
      cur = { at: p.at, len: p.len, pieces: [p] };
      out.push(cur);
    }
  }
  return out;
}

/**
 * A lazily restored ready-made phone: the head downloaded and checked, the
 * machine restored from it and the side file, then the rest in the
 * background (`run`), into the snapshot cache's download target.
 *
 * `m`: the Machine (web/node/vetro.mjs); `info`: the snapshot's info file;
 * `url`: the snapshot's URL; `index`: the side file's bytes; `file`: the
 * download target's file (FileSystemSyncAccessHandle interface); `fetch`.
 */
export class LazyPhone {
  constructor({ m, info, url, index, file, fetch: f = (...a) => globalThis.fetch(...a), digest = sha256Hex, inFlight = 2, onWait = () => {}, resume = null, saveResume = async () => {} }) {
    Object.assign(this, { m, info, url, index, file, fetch: f, digest, inFlight, onWait, resume, saveResume });
    this.lastSave = 0;
    const h = lazyIndexHead(index);
    if (h.snapLen !== info.size) throw new Error(`side file for ${h.snapLen} bytes, snapshot of ${info.size}`);
    this.headLen = h.headLen;
    this.have = new Ranges();
    this.done = false;
    this.stats = { waits: 0, waitMs: 0, maxWaitMs: 0, waitBytes: 0, background: 0, backgroundBytes: 0, headMs: 0, completeMs: 0 };
    this.t0 = performance.now();
  }

  /** A response's bytes, or an error. */
  async #range(a, b) {
    const res = await this.fetch(this.url, { headers: { Range: `bytes=${a}-${b - 1}` }, cache: 'no-store' });
    if (res.status !== 206) throw new Error(`${this.url}: status ${res.status} for a range`);
    const bytes = new Uint8Array(await res.arrayBuffer());
    if (bytes.length !== b - a) throw new Error(`${this.url}: ${bytes.length} bytes for ${b - a}`);
    return bytes;
  }

  /** Writes received bytes into the target (and notes them). */
  keep(at, bytes) {
    if (this.file.write(bytes, { at }) !== bytes.length) throw new Error('short write');
    this.have.add(at, at + bytes.length);
    // What is kept, for a reload (at most every 2 s).
    if (performance.now() - this.lastSave > 2000) this.#save();
  }

  /** Saves what is kept (the file flushed first), for a reload. */
  #save() {
    this.lastSave = performance.now();
    this.file.flush();
    return this.saveResume({ lazy: true, sha256: this.info.sha256, ranges: this.have.list }).catch(() => {});
  }

  /**
   * Downloads the whole 16 MiB chunks holding the head, checks each against
   * the info file, and restores the machine lazily from them.
   */
  async restore() {
    const end = Math.min(this.info.size, Math.ceil(this.headLen / PREBUILT_CHUNK) * PREBUILT_CHUNK);
    // A reload: what an earlier visit kept of this snapshot is used (the
    // head's chunks checked again, the pieces by the module).
    const r = this.resume;
    if (r?.lazy && r.sha256 === this.info.sha256 && Array.isArray(r.ranges)) {
      for (const [a, b] of r.ranges) if (b <= this.file.getSize()) this.have.add(a, b);
      this.resumed = this.have.list.reduce((n, [a, b]) => n + b - a, 0);
    } else this.file.truncate(0);
    for (let c = 0; c * PREBUILT_CHUNK < end; c++) {
      const a = c * PREBUILT_CHUNK;
      const b = Math.min(this.info.size, a + PREBUILT_CHUNK);
      if (this.have.has(a, b)) {
        const kept = new Uint8Array(b - a);
        this.file.read(kept, { at: a });
        if ((await this.digest(kept)) === this.info.chunks[c]) continue;
        this.have = new Ranges();
      }
      let bytes;
      for (let attempt = 0; ; attempt++) {
        try {
          bytes = await this.#range(a, b);
          const sum = await this.digest(bytes);
          if (sum !== this.info.chunks[c]) throw Object.assign(new Error(`chunk ${c}: sha256 ${sum}, expected ${this.info.chunks[c]}`), { chunk: true });
          break;
        } catch (e) {
          if (attempt >= 6 || (e.chunk && attempt >= 1)) throw e;
          await new Promise((ok) => setTimeout(ok, Math.min(8000, 250 << attempt)));
        }
      }
      this.keep(a, bytes);
    }
    await this.#save();
    this.stats.headMs = performance.now() - this.t0;
    const head = new Uint8Array(this.headLen);
    this.file.read(head, { at: 0 });
    this.m.snapshotRestoreLazy(head, this.index);
    // The pieces inside the chunks already here (the RAM section's start).
    this.#giveKept();
  }

  /** Gives the module every piece it lacks that the target already holds. */
  #giveKept() {
    for (const p of this.m.lazyNext(1 << 20)) {
      if (!this.have.has(p.at, p.at + p.len)) continue;
      const b = new Uint8Array(p.len);
      this.file.read(b, { at: p.at });
      this.m.lazyGive(p.piece, b);
    }
  }

  /**
   * The blocking source for the module's import (vetro.mjs setLazySource) on
   * the machine's own thread: a piece already received is read from the
   * target; otherwise fetched now (and kept).
   */
  source(xhr = globalThis.XMLHttpRequest) {
    const fetchSync = syncRangeFetcher({ url: this.url, xhr });
    return (piece, at, view) => {
      if (this.have.has(at, at + view.length)) return this.file.read(view, { at }) === view.length;
      const t = performance.now();
      if (!fetchSync || !fetchSync(at, view)) return false;
      const ms = performance.now() - t;
      this.noteWait(ms, view.length);
      this.keep(at, view.slice());
      return true;
    };
  }

  /** A wait for a piece (this thread's, or a core Worker's). */
  noteWait(ms, bytes) {
    const s = this.stats;
    s.waits++;
    s.waitMs += ms;
    s.waitBytes += bytes;
    s.maxWaitMs = Math.max(s.maxWaitMs, ms);
    this.onWait(ms, bytes);
  }

  /**
   * The background download: the pieces the module still lacks, in the side
   * file's order, `inFlight` requests at a time, each piece given to the
   * module (which checks its SHA-256) and kept; then whatever of the file is
   * still missing; then every chunk checked against the info file. Resolves
   * when the target holds the whole, checked file.
   */
  async run() {
    for (;;) {
      const next = this.m.lazyNext(256).filter((p) => !this.have.has(p.at, p.at + p.len));
      if (!next.length && this.m.lazyNext(1).length === 0) break;
      const groups = groupPieces(next).slice(0, this.inFlight * 4);
      if (!groups.length) {
        // Every listed piece is in the target but not in the module.
        this.#giveKept();
        continue;
      }
      const queue = groups.slice();
      const worker = async () => {
        for (let g = queue.shift(); g; g = queue.shift()) {
          const bytes = await this.#retry(() => this.#range(g.at, g.at + g.len));
          for (const p of g.pieces) {
            const b = bytes.subarray(p.at - g.at, p.at - g.at + p.len);
            this.m.lazyGive(p.piece, b);
            this.stats.background++;
            this.stats.backgroundBytes += p.len;
          }
          this.keep(g.at, bytes);
        }
      };
      await Promise.all(Array.from({ length: this.inFlight }, worker));
    }
    // The rest of the file (the RAM section's first bytes, pieces a core
    // Worker fetched), then every chunk checked.
    for (const [a, b] of this.have.gaps(0, this.info.size)) {
      for (let at = a; at < b; at += 4 << 20) {
        const e = Math.min(b, at + (4 << 20));
        this.keep(at, await this.#retry(() => this.#range(at, e)));
      }
    }
    const buf = new Uint8Array(PREBUILT_CHUNK);
    for (let c = 0; c < this.info.chunks.length; c++) {
      const a = c * PREBUILT_CHUNK;
      const n = Math.min(PREBUILT_CHUNK, this.info.size - a);
      const view = buf.subarray(0, n);
      this.file.read(view, { at: a });
      const sum = await this.digest(view);
      if (sum !== this.info.chunks[c]) throw new Error(`chunk ${c} of the kept file: sha256 ${sum}, expected ${this.info.chunks[c]}`);
    }
    this.file.flush();
    this.done = true;
    this.stats.completeMs = performance.now() - this.t0;
  }

  async #retry(f) {
    for (let attempt = 0; ; attempt++) {
      try {
        return await f();
      } catch (e) {
        if (attempt >= 8) throw e;
        await new Promise((ok) => setTimeout(ok, Math.min(8000, 250 << attempt)));
      }
    }
  }
}
