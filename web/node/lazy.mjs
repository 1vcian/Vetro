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
import { fetchBytes } from './stall.mjs';

/** URL of a snapshot's side file for lazy restore. */
export const lazyIndexUrl = (base, key) => new URL(`snapshots/${key}.lazy`, base).href;

/**
 * The order of first use shipped with the site for a phone's side file (ADR
 * 0105): `<key>.lazy-order.json` next to the disk prefetch lists
 * (web/app/prefetch/), made by tools/aosp/lazy-order.mjs from traced first
 * visits. The side files on the bucket stay as published; this list only
 * changes the order of the background download.
 */
export const LAZY_ORDER_FORMAT = 'vetro-lazy-order';

/** Hex of the side file's own SHA-256 (its last 32 bytes, vetro_snapshot::lazy). */
export function lazyIndexSum(bytes) {
  if (!(bytes?.length >= 92)) throw new Error('not a lazy-restore side file');
  return Array.from(bytes.subarray(bytes.length - 32), (b) => b.toString(16).padStart(2, '0')).join('');
}

/** The number of pieces a side file cuts the RAM section into. */
export function lazyIndexPieces(bytes) {
  lazyIndexHead(bytes);
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(52, true);
}

/**
 * The pieces of a site order list (`json`, parsed) for side file `index`
 * (bytes), in order, repeats dropped; throws with the reason when the list is
 * not this side file's (another image, phone or side file: its `side` is the
 * side file's own SHA-256) or is malformed. `order` is a list of runs
 * [first piece, count].
 */
export function lazyOrderPieces(json, index) {
  if (json?.format !== LAZY_ORDER_FORMAT || json.version !== 1) throw new Error('not a lazy order list');
  if (json.side !== lazyIndexSum(index)) throw new Error('order list of another side file');
  const n = lazyIndexPieces(index);
  if (json.pieces !== n) throw new Error(`order list for ${json.pieces} pieces, side file of ${n}`);
  if (!Array.isArray(json.order)) throw new Error('order list without runs');
  const seen = new Uint8Array(n);
  const out = [];
  for (const r of json.order) {
    const [a, k] = Array.isArray(r) ? r : [r, 1];
    if (!Number.isInteger(a) || !Number.isInteger(k) || a < 0 || k < 1 || a + k > n) throw new Error(`order list run ${JSON.stringify(r)}`);
    for (let p = a; p < a + k; p++) if (!seen[p]) (seen[p] = 1), out.push(p);
  }
  return out;
}

/**
 * The background download's order (`pieces`: { piece, at, len } in the side
 * file's order, as `lazyNext` lists them) with the pieces of `first` (piece
 * numbers, in the order of first use) moved to the front in that order; the
 * others keep their order after them. Pieces of `first` the module no longer
 * lacks are skipped.
 */
export function firstUseOrder(pieces, first) {
  if (!first?.length) return pieces;
  const by = new Map(pieces.map((p) => [p.piece, p]));
  const front = [];
  for (const k of first) {
    const p = by.get(k);
    if (p) {
      front.push(p);
      by.delete(k);
    }
  }
  return [...front, ...pieces.filter((p) => by.has(p.piece))];
}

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
 * Workers), each attempt at most `attemptMs`, retried with a growing pause
 * until it works or `giveUpMs` (10 min) passed: then false, and the machine
 * stops rather than run with other bytes. Meanwhile the page says it waits
 * for the network (main.mjs, no stats from the machine's Worker).
 * `xhr`: the XMLHttpRequest class (tests); `onWait(ms, bytes)` after each
 * successful fetch.
 */
/** How long a blocking fetch of a piece retries before it gives up (and the machine stops). */
export const LAZY_GIVE_UP_MS = 600_000;

export function syncRangeFetcher({ url, xhr = globalThis.XMLHttpRequest, giveUpMs = LAZY_GIVE_UP_MS, attemptMs = 30_000, onWait = () => {} }) {
  if (!xhr) return null;
  return (at, view) => {
    const t0 = performance.now();
    for (let attempt = 0; ; attempt++) {
      try {
        const r = new xhr();
        r.open('GET', url, false);
        r.responseType = 'arraybuffer';
        // A connection that stops answering is given up and tried again.
        r.timeout = attemptMs;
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

/**
 * What the page says when the machine stopped while a lazily restored
 * phone's memory was still arriving: a piece the guest needed could not be
 * had (the blocking fetch gave up after LAZY_GIVE_UP_MS without the network)
 * and the module stopped rather than run on with other bytes; the trap
 * itself says only "unreachable" (a core Worker's: "core N stopped: ...").
 * Null otherwise (`lp`: the LazyPhone, or null).
 */
export function lazyStopText(e, lp) {
  if (!lp || lp.done) return null;
  if (!(e instanceof WebAssembly.RuntimeError) && !/^core \d+ stopped/.test(e?.message ?? '')) return null;
  return `part of the phone's memory could not be downloaded (no network for ${Math.round(LAZY_GIVE_UP_MS / 60_000)} minutes); reload the page when the connection is back: what has arrived is kept (${e?.message ?? e})`;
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
  constructor({ m, info, url, index, file, fetch: f = (...a) => globalThis.fetch(...a), digest = sha256Hex, inFlight = 2, onWait = () => {}, resume = null, saveResume = async () => {}, fetcher = null, hostCheck = true, giver = true, firstUse = null }) {
    // `firstUse`: the site's order of first use (piece numbers,
    // `lazyOrderPieces`, ADR 0105): the background download starts with them.
    // `fetcher`: () => a Worker running lazy-fetcher.mjs (with SharedArrayBuffer):
    // the background download runs there, else on this thread.
    // `hostCheck`: the fetcher checks each piece's SHA-256 (WebCrypto, off
    // the guest's threads) and the module does not again; `giver`: with the
    // threads build the fetcher also gives the pieces to the module itself,
    // so the machine's Worker only keeps them in the cache (ADR 0078, the
    // cost on a fast line). Both off: the module checks, this thread gives.
    Object.assign(this, { m, info, url, index, file, fetch: f, digest, inFlight, onWait, resume, saveResume, fetcher, hostCheck, giver, firstUse });
    let ramDone;
    /** Resolves once the module has every piece (before the kept file's final check). */
    this.ramDone = new Promise((ok) => (ramDone = ok));
    this.markRamDone = () => {
      if (!this.stats.ramDoneMs) this.stats.ramDoneMs = performance.now() - this.t0;
      ramDone();
    };
    this.store = null;
    this.lastSave = 0;
    const h = lazyIndexHead(index);
    if (h.snapLen !== info.size) throw new Error(`side file for ${h.snapLen} bytes, snapshot of ${info.size}`);
    this.headLen = h.headLen;
    this.have = new Ranges();
    this.done = false;
    // drainMs: this thread's time taking arrived pieces in (giveMs of it in
    // the module, keepMs writing them to the cache), longest turn maxDrainMs;
    // fetcherGiven: pieces the fetcher gave itself (its giveMs, hashMs);
    // ramDoneMs: the module had every piece; verifyMs: the kept file's check.
    this.stats = { waits: 0, waitMs: 0, maxWaitMs: 0, waitBytes: 0, background: 0, backgroundBytes: 0, headMs: 0, completeMs: 0,
      drainMs: 0, maxDrainMs: 0, giveMs: 0, keepMs: 0, fetcherGiven: 0, fetcherGiveMs: 0, fetcherHashMs: 0, hashRefused: 0, ramDoneMs: 0, verifyMs: 0, mode: null,
      // ADR 0105: pieces in the site's order of first use (0: none).
      firstUse: firstUse?.length ?? 0 };
    this.t0 = performance.now();
  }

  /** A response's bytes, or an error. */
  async #range(a, b) {
    // Under a quiet limit (ADR 0099): a connection that sends nothing is an error.
    const { res, bytes } = await fetchBytes(this.fetch, this.url, { headers: { Range: `bytes=${a}-${b - 1}` }, cache: 'no-store' });
    if (res.status !== 206) throw new Error(`${this.url}: status ${res.status} for a range`);
    if (bytes.length !== b - a) throw new Error(`${this.url}: ${bytes.length} bytes for ${b - a}`);
    return bytes;
  }

  /** Writes received bytes into the target (and notes them). */
  keep(at, bytes) {
    if (this.abandoned) return;
    const t = performance.now();
    if (this.file.write(bytes, { at }) !== bytes.length) throw new Error('short write');
    this.stats.keepMs += performance.now() - t;
    this.have.add(at, at + bytes.length);
    // What is kept, for a reload (at most every 2 s).
    if (performance.now() - this.lastSave > 2000) this.#save();
  }

  /**
   * Gives up keeping the download in the cache (its file closed, nothing
   * more written or read there): a save of the phone is about to write the
   * same file while pieces are still missing (no background download, or it
   * failed). The module still gets every missing piece, through its blocking
   * fetch.
   */
  abandon() {
    if (this.abandoned) return;
    this.abandoned = true;
    this.have = new Ranges();
    try {
      this.file.close();
    } catch {}
  }

  /** Saves what is kept (the file flushed first), for a reload. */
  #save() {
    if (this.abandoned) return Promise.resolve();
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
    const tRestore = performance.now();
    const head = new Uint8Array(this.headLen);
    this.file.read(head, { at: 0 });
    try {
      this.m.snapshotRestoreLazy(head, this.index);
    } catch (e) {
      // A side file that is not this snapshot's (or this module's), refused
      // before the machine changed: the caller downloads the whole phone.
      if (e.code !== 'Corrupt' || /side file/.test(e.message)) e.sideFile = true;
      throw e;
    }
    this.stats.restoreMs = performance.now() - tRestore;
    // The pieces inside the chunks already here (the RAM section's start).
    this.#giveKept();
    // The pool the fetcher Worker fills (shared with the core Workers).
    if (this.fetcher && typeof SharedArrayBuffer !== 'undefined') {
      this.order = firstUseOrder(this.m.lazyNext(1 << 20), this.firstUse);
      const n = this.order.reduce((k, p) => Math.max(k, p.piece + 1), 0);
      const lens = new Array(n).fill(0);
      for (const p of this.order) lens[p.piece] = p.len;
      this.store = PieceStore.create(n, 512, Math.max(1, ...lens));
      this.store.lens = lens;
      // Pieces the module has already: nobody fetches them.
      for (let p = 0; p < n; p++) if (!lens[p]) this.store.state[p] = DONE;
    }
  }

  /** What a core Worker needs for its faults: the URL, and the shared pool if any. */
  get coreSource() {
    return { url: this.url, ...(this.store ? { shared: this.store.shared, lens: this.store.lens } : {}) };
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
      if (this.store?.read(piece, view)) {
        const ms = performance.now() - t;
        if (ms > 1) this.noteWait(ms, view.length);
        return true;
      }
      if (!fetchSync || !fetchSync(at, view)) return false;
      this.store?.fetched(piece);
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
  async run({ failAfter = 0 } = {}) {
    // `failAfter` (tests): the background download stops with an error once
    // that many pieces arrived, as a connection lost for good would.
    this.failAfter = failAfter;
    if (this.store) await this.#runFetcher();
    // Without the fetcher Worker (no shared memory): the site's order of
    // first use first here too (ADR 0105), then the module's.
    const pending = this.store || !this.firstUse?.length ? [] : firstUseOrder(this.m.lazyNext(1 << 20), this.firstUse).slice(0, this.firstUse.length);
    for (;;) {
      const fromPending = pending.length > 0;
      const next = (fromPending ? pending.splice(0, 64) : this.m.lazyNext(256)).filter((p) => !this.have.has(p.at, p.at + p.len));
      if (!next.length && !pending.length && this.m.lazyNext(1).length === 0) break;
      // The site's pieces taken are all fetched (the module's are listed again).
      const groups = fromPending ? groupPieces(next) : groupPieces(next).slice(0, this.inFlight * 4);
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
    this.markRamDone();
    // The rest of the file (the RAM section's first bytes, pieces a core
    // Worker fetched), then every chunk checked.
    for (const [a, b] of this.have.gaps(0, this.info.size)) {
      for (let at = a; at < b; at += 4 << 20) {
        const e = Math.min(b, at + (4 << 20));
        this.keep(at, await this.#retry(() => this.#range(at, e)));
      }
    }
    const tv = performance.now();
    const buf = new Uint8Array(PREBUILT_CHUNK);
    for (let c = 0; c < this.info.chunks.length; c++) {
      const a = c * PREBUILT_CHUNK;
      const n = Math.min(PREBUILT_CHUNK, this.info.size - a);
      const view = buf.subarray(0, n);
      this.file.read(view, { at: a });
      const sum = await this.digest(view);
      if (sum !== this.info.chunks[c]) throw new Error(`chunk ${c} of the kept file: sha256 ${sum}, expected ${this.info.chunks[c]}`);
    }
    this.stats.verifyMs = performance.now() - tv;
    this.file.flush();
    this.done = true;
    this.stats.completeMs = performance.now() - this.t0;
  }

  /**
   * The fetcher Worker downloads (and, see the constructor, checks and gives);
   * this thread gives what it did not and keeps everything in the cache.
   */
  async #runFetcher() {
    const w = this.fetcher();
    // Held while it runs (ADR 0111): `w`, its handlers and this function's
    // wait only refer to each other, and a Worker nothing else refers to may
    // be collected (Firefox), the download then stopping without an error.
    this.fetcherWorker = w;
    const byPiece = new Map(this.order.map((p) => [p.piece, p]));
    const all = this.hostCheck && this.m.lazySums ? this.m.lazySums() : null;
    const sums = all?.length ? all : null;
    const giver = this.giver && sums ? this.m.lazyGiver?.() ?? null : null;
    this.stats.mode = giver ? 'fetcher gives' : sums ? 'host checks' : 'module checks';
    // Arrived pieces are taken in turns of at most DRAIN_MS, so that the guest
    // runs between them: on a fast line (the build VM, unshaped) giving them
    // all at once kept the machine's Worker busy for 15 s with the guest at
    // 0 MIPS. The pool holds the rest meanwhile (the fetcher waits if full).
    const queue = [];
    let draining = false;
    let failRun = null;
    const pump = () => {
      const t = performance.now();
      const end = t + DRAIN_MS;
      try {
        while (queue.length && performance.now() < end) drainOne(...queue.shift());
      } catch (e) {
        // A trap while giving: the background download stops with it.
        queue.length = 0;
        draining = false;
        failRun?.(e);
        return;
      }
      const ms = performance.now() - t;
      this.stats.drainMs += ms;
      this.stats.maxDrainMs = Math.max(this.stats.maxDrainMs, ms);
      if (queue.length) setTimeout(pump, 0);
      else {
        draining = false;
        if (this.fetcherDone) this.fetcherDone();
      }
    };
    const drain = (pieces, how) => {
      for (const p of pieces) queue.push([p, how]);
      if (!draining) {
        draining = true;
        setTimeout(pump, 0);
      }
    };
    // `how`: 'given' (the module has it), 'checked' (its SHA-256 matched), or null.
    const drainOne = (p, how) => {
      const bytes = this.store.take(p);
      if (!bytes) return;
      if (how !== 'given') {
        const t = performance.now();
        try {
          this.m.lazyGive(p, bytes, how === 'checked');
        } catch (e) {
          // A trap: the module is not called again from here (see fetchPieces).
          if (e instanceof WebAssembly.RuntimeError) throw e;
          // Refused (damaged on the way): not kept; fetched again later
          // (run's last loop) or by the access that needs it.
          this.stats.refused = (this.stats.refused ?? 0) + 1;
          return;
        } finally {
          this.stats.giveMs += performance.now() - t;
        }
      }
      const at = byPiece.get(p)?.at;
      if (at !== undefined) this.keep(at, bytes);
      this.stats.background++;
      this.stats.backgroundBytes += bytes.length;
    };
    try {
      await new Promise((ok, ko) => {
        failRun = ko;
        w.onmessage = ({ data: msg }) => {
          try {
            if (this.failAfter && this.stats.background >= this.failAfter) throw new Error(`the background download stopped after ${this.stats.background} pieces (test)`);
            if (msg.type === 'arrived') {
              drain(msg.pieces, msg.how ?? null);
              if (msg.stats) Object.assign(this.stats, msg.stats);
            } else if (msg.type === 'done') {
              if (msg.stats) Object.assign(this.stats, msg.stats);
              // Done once the queue is taken too.
              if (!draining) ok();
              else this.fetcherDone = ok;
            }
            else if (msg.type === 'error') ko(new Error(msg.error));
          } catch (e) {
            ko(e);
          }
        };
        w.onerror = (e) => ko(new Error(e.message || 'the lazy fetcher Worker failed'));
        const { stackTop, tls, ram, module, memory } = giver ?? {};
        w.postMessage({ url: this.url, shared: this.store.shared, lens: this.store.lens, order: this.order, inFlight: 3, sums,
          giver: giver ? { stackTop, tls, ram, module, memory } : null });
      });
    } finally {
      this.fetcherWorker = null;
      w.terminate?.();
      // The Worker no longer runs: its stack, its thread's storage and its
      // reference to the RAM can go.
      if (giver) this.m.lazyGiverFree(giver);
    }
    // Pieces still in the pool (taken out of order by a fault meanwhile).
    for (const p of this.order) drainOne(p.piece, null);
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

// ---- The background download in a Worker of its own (ADR 0078) ------------
//
// The first runs in Chrome (build VM, 50 Mbit/s) used half the line: the
// download ran on the machine's Worker, whose event loop is busy with the
// guest and stops in every blocking fetch. A fetcher Worker downloads the
// pieces in the side file's order at the line's rate into a shared pool;
// the machine's Worker gives them to the module between slices, and a fault
// (on the machine's or a core's thread) takes its piece from the pool, or
// waits for it if it is on its way, before fetching it itself.

/** The longest the machine's Worker gives arrived pieces before letting the guest run. */
const DRAIN_MS = 8;

/** Piece states in a PieceStore (>= 0: arrived, in that slot). */
const NONE = -1;
const FLIGHT = -2;
const DONE = -3;
const FAULT = -4;

/**
 * Pieces shared between the fetcher Worker, the machine's Worker and the
 * core Workers: a state per piece and a pool of slots for pieces arrived
 * and not yet given to the module. One SharedArrayBuffer (`sab`); `n`
 * pieces, `slots` slots of `slotSize` bytes.
 */
export class PieceStore {
  static create(n, slots, slotSize) {
    const sab = new SharedArrayBuffer(4 * (n + slots + 4) + slots * slotSize);
    const s = new PieceStore({ sab, n, slots, slotSize });
    s.state.fill(NONE);
    s.owner.fill(NONE);
    // ctl[0]: bumped when a slot is freed; ctl[1]: slots not reserved.
    s.ctl[1] = slots;
    return s;
  }

  constructor({ sab, n, slots, slotSize }) {
    Object.assign(this, { sab, n, slots, slotSize });
    this.state = new Int32Array(sab, 0, n);
    this.owner = new Int32Array(sab, 4 * n, slots);
    this.ctl = new Int32Array(sab, 4 * (n + slots), 4);
    this.data = new Uint8Array(sab, 4 * (n + slots + 4), slots * slotSize);
  }

  /** What to send to another Worker to share it. */
  get shared() {
    return { sab: this.sab, n: this.n, slots: this.slots, slotSize: this.slotSize };
  }

  /**
   * The fetcher reserves `k` slots before it asks for `k` pieces, waiting
   * until they are free: a piece on its way always has a slot to land in
   * (a fault waiting for it never waits for the pool to drain, which needs
   * the very thread that waits).
   */
  reserve(k) {
    for (;;) {
      const seen = Atomics.load(this.ctl, 0);
      const free = Atomics.load(this.ctl, 1);
      if (free >= k && Atomics.compareExchange(this.ctl, 1, free, free - k) === free) return;
      if (free < k) Atomics.wait(this.ctl, 0, seen, 1000);
    }
  }

  /**
   * `reserve` without blocking the calling thread (ADR 0105): the fetcher
   * Worker runs several requests on one event loop, and a blocking wait for
   * slots there held the responses of the requests already on their way, so
   * pieces a fault waited for stayed "on their way" while the pool waited
   * for the machine's Worker, which was the thread waiting: every lazy run
   * on the hosted runners had a 3 s wait (the fault's limit).
   */
  async reserveAsync(k) {
    for (;;) {
      // The change counter first, then the free count: a release between
      // the two then wakes the wait at once instead of after its timeout.
      const seen = Atomics.load(this.ctl, 0);
      const free = Atomics.load(this.ctl, 1);
      if (free >= k && Atomics.compareExchange(this.ctl, 1, free, free - k) === free) return;
      if (free >= k) continue;
      const w = typeof Atomics.waitAsync === 'function' ? Atomics.waitAsync(this.ctl, 0, seen, 1000) : null;
      if (w?.async) await w.value;
      else if (!w) await new Promise((ok) => setTimeout(ok, 4));
    }
  }

  /** Gives back `k` reserved slots not used. */
  release(k) {
    Atomics.add(this.ctl, 1, k);
    Atomics.add(this.ctl, 0, 1);
    Atomics.notify(this.ctl, 0);
  }

  /** The fetcher takes piece `p` (false if someone else has it). */
  claim(p) {
    return Atomics.compareExchange(this.state, p, NONE, FLIGHT) === NONE;
  }

  /** The fetcher puts piece `p`'s bytes in a free slot (waiting for one). */
  put(p, bytes) {
    for (;;) {
      // Read before the slots are looked at (a slot freed meanwhile wakes the wait).
      const seen = Atomics.load(this.ctl, 0);
      for (let s = 0; s < this.slots; s++) {
        if (Atomics.load(this.owner, s) === NONE && Atomics.compareExchange(this.owner, s, NONE, p) === NONE) {
          this.data.set(bytes, s * this.slotSize);
          Atomics.store(this.state, p, s);
          Atomics.notify(this.state, p);
          return;
        }
      }
      // Full: wait for the machine's Worker to give some to the module.
      Atomics.wait(this.ctl, 0, seen, 1000);
    }
  }

  /** The fetcher gave up piece `p` (an error): anyone may fetch it. */
  drop(p) {
    Atomics.compareExchange(this.state, p, FLIGHT, NONE);
    Atomics.notify(this.state, p);
  }

  /** The machine's Worker takes arrived piece `p` out of the pool (null if not there). */
  take(p) {
    const s = Atomics.load(this.state, p);
    if (s < 0) return null;
    const bytes = this.data.slice(s * this.slotSize, s * this.slotSize + this.lenOf(p));
    Atomics.store(this.state, p, DONE);
    Atomics.store(this.owner, s, NONE);
    this.release(1);
    return bytes;
  }

  /** Piece lengths (set by whoever knows them: `lens`). */
  lenOf(p) {
    return this.lens[p];
  }

  /**
   * A fault wants piece `p` in `view`: from the pool (true), after waiting
   * for it while the fetcher has it on its way (at most `waitMs`), or false:
   * the caller fetches it itself (the piece is then marked, so the fetcher
   * skips it).
   */
  read(p, view, waitMs = 3000) {
    const end = performance.now() + waitMs;
    for (;;) {
      const s = Atomics.load(this.state, p);
      if (s >= 0) {
        view.set(this.data.subarray(s * this.slotSize, s * this.slotSize + view.length));
        // Still in the pool: the machine's Worker gives and frees it later
        // (the module then has it already).
        return true;
      }
      if (s === FLIGHT && performance.now() < end) {
        Atomics.wait(this.state, p, FLIGHT, Math.max(1, end - performance.now()));
        continue;
      }
      if (s === NONE && Atomics.compareExchange(this.state, p, NONE, FAULT) !== NONE) continue;
      return false;
    }
  }

  /** A fault fetched piece `p` itself: done. */
  fetched(p) {
    Atomics.store(this.state, p, DONE);
  }
}

/**
 * The fetcher Worker's loop: `order` ([{ piece, at, len }]) fetched in that
 * order, contiguous claimable pieces merged up to `maxGroup` bytes (512 KiB:
 * a fault on a piece on its way waits for its whole request; with 4 MiB the
 * longest wait at 20 Mbit/s was 4.9 s on the build VM),
 * `inFlight` requests at a time, each piece put in `store`; `onArrived(pieces)`
 * after each request. Resolves when every piece is fetched or taken by
 * someone else.
 */
export async function fetchPieces({ url, store, order, inFlight = 3, maxGroup = 512 << 10, fetch: f = (...a) => globalThis.fetch(...a), onArrived = () => {}, sums = null, give = null, digest = sha256Bytes, stats = { fetcherHashMs: 0, hashRefused: 0 } }) {
  stats.fetcherHashMs ??= 0;
  stats.hashRefused ??= 0;
  let i = 0;
  const next = () => {
    // The next run of contiguous pieces this fetcher could claim.
    while (i < order.length && Atomics.load(store.state, order[i].piece) !== NONE) i++;
    if (i >= order.length) return null;
    const g = [];
    let len = 0;
    while (i < order.length && store.claim(order[i].piece)) {
      const p = order[i];
      if (g.length && (g.at(-1).at + g.at(-1).len !== p.at || len + p.len > maxGroup)) {
        store.drop(p.piece);
        break;
      }
      g.push(p);
      len += p.len;
      i++;
    }
    return g.length ? g : next();
  };
  // Slots for a whole request, reserved before its pieces are claimed.
  // (A group holds at most maxGroup bytes of pieces of about 64 KiB; a short
  // last piece must not make the reservation larger than the pool.)
  const most = Math.min(Math.floor(store.slots / (inFlight + 1)), Math.max(1, Math.ceil(maxGroup / Math.max(1, Math.min(...order.map((p) => p.len))))));
  const worker = async () => {
    for (;;) {
      await store.reserveAsync(most);
      const g = next();
      if (!g) {
        store.release(most);
        break;
      }
      if (g.length > most) await store.reserveAsync(g.length - most);
      else store.release(most - g.length);
      const a = g[0].at;
      const b = g.at(-1).at + g.at(-1).len;
      let bytes = null;
      for (let attempt = 0; attempt < 8 && !bytes; attempt++) {
        try {
          // A connection that sends nothing is retried like an error (ADR 0099).
          const { res, bytes: body } = await fetchBytes(f, url, { headers: { Range: `bytes=${a}-${b - 1}` }, cache: 'no-store' });
          if (res.status === 206 && body.length === b - a) bytes = body;
        } catch {}
        if (!bytes) await new Promise((ok) => setTimeout(ok, Math.min(8000, 250 << attempt)));
      }
      if (!bytes) {
        for (const p of g) store.drop(p.piece);
        store.release(g.length);
        continue;
      }
      // `sums`: each piece checked here (WebCrypto, off the guest's
      // threads); one that differs is dropped: a fault then fetches it
      // itself and the module checks it.
      let ok = g;
      if (sums) {
        const t = performance.now();
        const good = await Promise.all(g.map(async (p) => sameSum(await digest(bytes.subarray(p.at - a, p.at - a + p.len)), sums, p.piece)));
        stats.fetcherHashMs += performance.now() - t;
        ok = g.filter((_, k) => good[k]);
        for (const p of g.filter((_, k) => !good[k])) {
          stats.hashRefused++;
          store.drop(p.piece);
          store.release(1);
        }
      }
      // In the pool first: a fault waiting for one of them goes on at once.
      for (const p of ok) store.put(p.piece, bytes.subarray(p.at - a, p.at - a + p.len));
      // Then given to the module here, if this Worker can (`give`); one it
      // refuses is left to the machine's Worker (the module checks it there).
      const given = [];
      const rest = [];
      for (const p of ok) {
        try {
          if (!give) throw null;
          give(p.piece, bytes.subarray(p.at - a, p.at - a + p.len));
          given.push(p.piece);
        } catch (e) {
          // A trap (out of memory, a panic) leaves that instance, and maybe
          // the lazy restore's lock, in an unknown state: never call into it
          // again; the download stops with the reason (the page says so).
          if (e instanceof WebAssembly.RuntimeError) throw new Error(`the lazy giver trapped: ${e.message}`);
          if (e) stats.giveRefused = (stats.giveRefused ?? 0) + 1;
          rest.push(p.piece);
        }
      }
      if (given.length) onArrived(given, 'given');
      if (rest.length) onArrived(rest, give ? null : sums ? 'checked' : null);
    }
  };
  await Promise.all(Array.from({ length: inFlight }, worker));
}

/**
 * `(piece, bytes) => void`: gives checked pieces to the RAM from the thread
 * that calls it, not the machine's (threads build, ADR 0078): a second
 * instance of the module on the shared memory, with the stack and
 * thread-local storage the machine's Worker allocated for this thread
 * (`Machine.lazyGiver`). `stats.fetcherGiven`/`fetcherGiveMs` counted.
 */
export function makeGiver({ module, memory, ram, stackTop, tls }, { url, store }, stats = {}) {
  // A copy whose source is in another piece may fetch that one (rarely):
  // from the pool, or blocking, as a core Worker does.
  const sync = syncRangeFetcher({ url });
  const lazyFetch = (piece, at, view) => {
    if (store?.read(piece, view)) return true;
    const ok = sync ? sync(at, view) : false;
    if (ok) store?.fetched(piece);
    return ok;
  };
  const host = {
    panic: (ptr, len) => console.error(`vetro-wasm (lazy giver): panic: ${new TextDecoder().decode(new Uint8Array(memory.buffer, ptr >>> 0, len).slice())}`),
    lazy_fetch: (piece, at, len, ptr) => (lazyFetch(piece >>> 0, Number(at), new Uint8Array(memory.buffer, ptr >>> 0, len >>> 0)) ? 1 : 0),
    now_ms: () => performance.now(),
  };
  // Only the RAM's fill runs on this thread: every other import is a stub
  // that says so.
  const imports = { env: { memory } };
  for (const d of WebAssembly.Module.imports(module)) {
    if (d.kind !== 'function') continue;
    imports[d.module] ??= {};
    imports[d.module][d.name] = d.module === 'vetro_host' && host[d.name] ? host[d.name] : () => {
      throw new Error(`${d.module}.${d.name} on the lazy giver's thread`);
    };
  }
  const x = new WebAssembly.Instance(module, imports).exports;
  x.__stack_pointer.value = stackTop;
  x.__wasm_init_tls(tls);
  stats.fetcherGiven ??= 0;
  stats.fetcherGiveMs ??= 0;
  return (piece, bytes) => {
    const t = performance.now();
    const p = x.vetro_alloc(bytes.length) >>> 0;
    if (!p) throw new Error('vetro_alloc failed on the lazy giver');
    try {
      new Uint8Array(memory.buffer, p, bytes.length).set(bytes);
      if (x.vetro_lazy_ram_give(ram, piece, p, bytes.length, 1) < 0n) throw new Error(`piece ${piece} refused by the module`);
    } finally {
      x.vetro_free(p, bytes.length);
    }
    stats.fetcherGiven++;
    stats.fetcherGiveMs += performance.now() - t;
  };
}

/** SHA-256 of `bytes` (WebCrypto): its 32 bytes. */
async function sha256Bytes(bytes) {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
}

/** True if `sum` is piece `p`'s in `sums` (32 bytes each). */
function sameSum(sum, sums, p) {
  for (let i = 0; i < 32; i++) if (sum[i] !== sums[32 * p + i]) return false;
  return true;
}

/** A store's view in another Worker, with the pieces' lengths. */
export function attachStore(shared, lens) {
  const s = new PieceStore(shared);
  s.lens = lens;
  return s;
}
