// Persistence from one session to the next (M6, ADR 0017). Uses no Node
// API: it runs in the app's Worker (OPFS) and in Node tests (in-memory files).
//
// - `DiskOverlay`: a disk's persistent copy-on-write overlay. The guest's
//   writes are in vetro-wasm's copy-on-write layer; here the writes to make
//   to the file are requested (`vetro_overlay_take`) and applied. The file
//   format is `vetro_snapshot::overlay`, the same as the CLI's
//   (`vetro boot --disk=... --overlay=FILE`).
// - `SnapshotStore`: the machine snapshot cache, one file of bytes and one of
//   metadata per key (`snapshotKey`), in OPFS or in memory. The metadata is
//   written after the bytes: it marks the snapshot as complete. A snapshot
//   downloaded from elsewhere (the prebuilt one, ADR 0031) goes through
//   `downloadTarget`.
//
// Files are objects with the `FileSystemSyncAccessHandle` interface
// (getSize, read, write, truncate, flush, close): the real OPFS ones in the
// Worker, `MemFile` elsewhere.

import { heldElsewhere, openSync } from './opfs-wait.mjs';

/** An in-memory file with the FileSystemSyncAccessHandle interface. */
export class MemFile {
  #buf;
  #len;

  constructor(bytes = new Uint8Array()) {
    this.#buf = new Uint8Array(Math.max(bytes.length, 4096));
    this.#buf.set(bytes);
    this.#len = bytes.length;
  }

  getSize() {
    return this.#len;
  }

  read(dst, { at = 0 } = {}) {
    const n = Math.max(0, Math.min(dst.length, this.#len - at));
    dst.set(this.#buf.subarray(at, at + n));
    return n;
  }

  write(src, { at = 0 } = {}) {
    const end = at + src.length;
    if (end > this.#buf.length) {
      const b = new Uint8Array(Math.max(end, this.#buf.length * 2));
      b.set(this.#buf.subarray(0, this.#len));
      this.#buf = b;
    }
    if (at > this.#len) this.#buf.fill(0, this.#len, at);
    this.#buf.set(src, at);
    this.#len = Math.max(this.#len, end);
    return src.length;
  }

  truncate(n) {
    if (n > this.#len) this.write(new Uint8Array(n - this.#len), { at: this.#len });
    this.#len = n;
  }

  flush() {}

  close() {}

  /** A copy of the content. */
  bytes() {
    return this.#buf.slice(0, this.#len);
  }
}

/** The whole content of a file (MemFile or FileSystemSyncAccessHandle). */
export function readAll(file) {
  const out = new Uint8Array(file.getSize());
  if (out.length && file.read(out, { at: 0 }) !== out.length) throw new Error('short read');
  return out;
}

/** OPFS directory `name` (created if missing). */
export async function opfsDir(name) {
  const root = await navigator.storage.getDirectory();
  return root.getDirectoryHandle(name, { create: true });
}

/** Synchronous handle on file `name` of OPFS directory `dir` (only in a Worker). */
export async function opfsFile(dir, name) {
  const d = typeof dir === 'string' ? await opfsDir(dir) : dir;
  return openSync(await d.getFileHandle(name, { create: true }));
}

/** Hex SHA-256 of bytes or of a string. */
export async function sha256Hex(data) {
  const bytes = typeof data === 'string' ? new TextEncoder().encode(data) : data;
  const d = await crypto.subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * Snapshot cache key: SHA-256 of the JSON of `parts`, which must contain
 * everything that makes a snapshot applicable (format version, kernel,
 * initramfs, command line, machine configuration, disk identities and
 * parameters; for Android `androidKeyParts`). Keys sorted: the same values
 * give the same key.
 */
export async function snapshotKey(parts) {
  const sorted = (v) =>
    v && typeof v === 'object' && !Array.isArray(v)
      ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sorted(v[k])]))
      : Array.isArray(v) ? v.map(sorted) : v;
  return (await sha256Hex(JSON.stringify(sorted(parts)))).slice(0, 32);
}

/** The persistent overlay of disk `disk` of a Machine on `file`. */
export class DiskOverlay {
  stats = { persists: 0, writes: 0, bytes: 0, ms: 0 };

  /**
   * Reads `file` and opens the overlay for base image `identity`: the saved
   * clusters go into the disk. `opened.code`: 'Loaded', 'New', 'Mismatch'
   * (overlay of another base, discarded), 'Corrupt' (discarded).
   */
  static open(machine, disk, file, identity) {
    const opened = machine.overlayOpen(disk, identity, readAll(file));
    if (opened.code === 'NoDisk') throw new Error(`overlay of disk ${disk}: ${opened.message}`);
    return new DiskOverlay(machine, disk, file, opened);
  }

  constructor(machine, disk, file, opened) {
    this.m = machine;
    this.disk = disk;
    this.file = file;
    this.opened = opened;
  }

  /**
   * Writes to the file the guest's writes since last time (after a restore,
   * every cluster that differs from the file). Returns whether it wrote.
   */
  persist() {
    const p = this.m.overlayTake(this.disk);
    if (!p) return false;
    const t0 = performance.now();
    if (p.truncate !== null) this.file.truncate(p.truncate);
    // Data first, then the header (offset 0), with a flush in between.
    let header = null;
    for (const w of p.writes) {
      if (w.at === 0) {
        header = w;
        continue;
      }
      this.file.write(w.bytes, { at: w.at });
      this.stats.bytes += w.bytes.length;
    }
    if (header) {
      this.file.flush();
      this.file.write(header.bytes, { at: 0 });
      this.stats.bytes += header.bytes.length;
    }
    this.file.flush();
    this.stats.persists++;
    this.stats.writes += p.writes.length;
    this.stats.ms += performance.now() - t0;
    return true;
  }

  get info() {
    return this.m.overlayInfo(this.disk);
  }

  get generation() {
    return this.info.generation;
  }

  close() {
    this.file.close();
  }
}

/** Snapshot cache: `<key>.snap` (bytes) and `<key>.json` (metadata). */
export class SnapshotStore {
  #dir;
  #mem;

  /** In OPFS (Worker), in directory `name`. */
  static async opfs(name = 'vetro-snapshots') {
    return new SnapshotStore(await opfsDir(name), null);
  }

  /** In memory (Node, tests). */
  static memory() {
    return new SnapshotStore(null, new Map());
  }

  constructor(dir, mem) {
    this.#dir = dir;
    this.#mem = mem;
  }

  /** `note(step)`: each storage call named before it is made (ADR 0099, the resume record's trace). */
  async #write(name, bytes, note = () => {}) {
    if (this.#mem) return void this.#mem.set(name, bytes.slice());
    note('getFileHandle');
    const fh = await this.#dir.getFileHandle(name, { create: true });
    note('createSyncAccessHandle');
    const h = await openSync(fh);
    try {
      note('write');
      h.truncate(0);
      h.write(bytes, { at: 0 });
      h.flush();
    } finally {
      note('close');
      h.close();
    }
  }

  async #read(name) {
    if (this.#mem) return this.#mem.get(name)?.slice() ?? null;
    let fh;
    try {
      fh = await this.#dir.getFileHandle(name);
    } catch {
      return null;
    }
    const h = await openSync(fh);
    try {
      return readAll(h);
    } finally {
      h.close();
    }
  }

  async #remove(name) {
    if (this.#mem) return void this.#mem.delete(name);
    await this.#dir.removeEntry(name).catch(() => {});
  }

  /**
   * Puts the complete new file `<key>.new` (handle `fh`) in place of
   * snapshot `key`, with its metadata `meta` (with `size`). OPFS has no
   * atomic replace, so the metadata goes first to `<key>.next`: a page
   * killed between two steps (a discard, a crash: ADR 0091) leaves enough
   * for `#recover` to finish the swap, and the previous snapshot is
   * removed only once the new one is whole and described.
   */
  async #swap(key, fh, meta) {
    const text = new TextEncoder().encode(JSON.stringify(meta));
    await this.#write(`${key}.next`, text);
    await this.#remove(`${key}.json`);
    await this.#remove(`${key}.snap`);
    await fh.move(`${key}.snap`);
    await this.#write(`${key}.json`, text);
    await this.#remove(`${key}.next`);
  }

  /**
   * The length of file `name`, or null if it is missing or cannot be opened.
   * Throws if it is open elsewhere: that says nothing about the file, and
   * `#recover` would throw a good save away (ADR 0112).
   */
  async #size(name) {
    try {
      const h = await openSync(await this.#dir.getFileHandle(name));
      try {
        return h.getSize();
      } finally {
        h.close();
      }
    } catch (e) {
      if (heldElsewhere(e)) throw e;
      return null;
    }
  }

  /**
   * A swap (`#swap`) cut short: with `<key>.next` there, the newer save is
   * finished if its file is whole (`<key>.new`, or already moved to
   * `<key>.snap` with its metadata not yet whole); otherwise the leftover
   * goes and the previous snapshot stays as it was.
   */
  async #recover(key) {
    if (this.#mem) return;
    const raw = await this.#read(`${key}.next`);
    if (!raw) return;
    let next = null;
    try {
      next = JSON.parse(new TextDecoder().decode(raw));
    } catch {}
    if (Number.isInteger(next?.size)) {
      if ((await this.#size(`${key}.new`)) === next.size) {
        await this.#swap(key, await this.#dir.getFileHandle(`${key}.new`), next);
        return;
      }
      // No `.new` with `.next` there: it was moved, so `.snap` is the new
      // file and its metadata (missing, or cut short) is `.next`.
      if ((await this.#size(`${key}.snap`)) === next.size) await this.#write(`${key}.json`, raw);
    }
    await this.#remove(`${key}.next`);
  }

  /** { meta, bytes } for the key, or null (missing or incomplete). */
  async load(key) {
    await this.#recover(key);
    const m = await this.#read(`${key}.json`);
    if (!m) return null;
    let meta;
    try {
      meta = JSON.parse(new TextDecoder().decode(m));
    } catch {
      return null;
    }
    const bytes = await this.#read(`${key}.snap`);
    if (!bytes || bytes.length !== meta.size) return null;
    return { meta, bytes };
  }

  /**
   * Only the metadata of a complete snapshot (the file length matches),
   * without reading its bytes: for large snapshots (Android, hundreds of MiB)
   * the bytes are read with `readInto` or `openReader` right where needed.
   * Throws if the snapshot is open elsewhere (ADR 0112): the caller must not
   * take it for missing, which would replace the visitor's phone.
   */
  async loadMeta(key) {
    await this.#recover(key);
    const m = await this.#read(`${key}.json`);
    if (!m) return null;
    let meta;
    try {
      meta = JSON.parse(new TextDecoder().decode(m));
    } catch {
      return null;
    }
    if (this.#mem) return this.#mem.get(`${key}.snap`)?.length === meta.size ? meta : null;
    try {
      const h = await openSync(await this.#dir.getFileHandle(`${key}.snap`));
      const size = h.getSize();
      h.close();
      return size === meta.size ? meta : null;
    } catch (e) {
      if (heldElsewhere(e)) throw e;
      return null;
    }
  }

  /**
   * A reader of snapshot `key`: `{ size, readAt(view, offset), close() }`
   * (synchronous, for `Machine.snapshotRestoreStream`).
   */
  async openReader(key) {
    if (this.#mem) {
      const all = this.#mem.get(`${key}.snap`);
      return { size: all.length, readAt: (view, at) => view.set(all.subarray(at, at + view.length)), close: () => {} };
    }
    const h = await openSync(await this.#dir.getFileHandle(`${key}.snap`));
    return {
      size: h.getSize(),
      readAt: (view, at) => {
        if (h.read(view, { at }) !== view.length) throw new Error('snapshot: short read');
      },
      close: () => h.close(),
    };
  }

  /** Reads the bytes of snapshot `key` into `view` (`meta.size` long). */
  async readInto(key, view) {
    if (this.#mem) {
      view.set(this.#mem.get(`${key}.snap`));
      return;
    }
    const h = await openSync(await this.#dir.getFileHandle(`${key}.snap`));
    try {
      if (h.read(view, { at: 0 }) !== view.length) throw new Error('snapshot: short read');
    } finally {
      h.close();
    }
  }

  /**
   * Like `save`, with the bytes produced in chunks: `produce(write)` calls
   * `write(bytes, offset)` for each chunk (synchronously) and returns the
   * total length (see `Machine.snapshotSaveTo`).
   */
  async saveStream(key, meta, produce) {
    let size;
    if (!this.#mem) {
      // Into a new file, then in place of the old one: if the save fails
      // (memory exhausted, page closed) the previous snapshot stays.
      await this.#remove(`${key}.next`);
      const fh = await this.#dir.getFileHandle(`${key}.new`, { create: true });
      if (typeof fh.move === 'function') {
        const h = await openSync(fh);
        try {
          h.truncate(0);
          size = produce((b, at) => {
            if (h.write(b, { at }) !== b.length) throw new Error('snapshot: short write to OPFS');
          });
          h.flush();
        } catch (e) {
          // A save refused or failed (ADR 0088): the partial file goes, the
          // previous snapshot was never touched.
          h.close();
          await this.#remove(`${key}.new`);
          throw e;
        } finally {
          try {
            h.close();
          } catch {}
        }
        await this.#swap(key, fh, { ...meta, size });
        return size;
      }
      await this.#remove(`${key}.new`);
    }
    await this.#remove(`${key}.json`);
    if (this.#mem) {
      const parts = [];
      size = produce((b, at) => parts.push([at, b.slice()]));
      const all = new Uint8Array(size);
      for (const [at, b] of parts) all.set(b, at);
      this.#mem.set(`${key}.snap`, all);
    } else {
      const h = await opfsFile(this.#dir, `${key}.snap`);
      try {
        h.truncate(0);
        size = produce((b, at) => {
          if (h.write(b, { at }) !== b.length) throw new Error('snapshot: short write to OPFS');
        });
        h.flush();
      } finally {
        h.close();
      }
    }
    await this.#write(`${key}.json`, new TextEncoder().encode(JSON.stringify({ ...meta, size })));
    return size;
  }

  /**
   * Where a snapshot assembled bit by bit is written (the deferred saves of
   * ADR 0046, in their own Worker): `{ file, finish(meta, size), abort() }`.
   * `file` (FileSystemSyncAccessHandle interface, positioned writes and
   * reads) is a new file; `finish` truncates it to `size` and puts it in place
   * of the snapshot `key` with its metadata (written last), `abort` drops it.
   * As with `saveStream`, if the save does not finish the previous snapshot
   * stays (where OPFS can move files).
   */
  async saveTarget(key) {
    if (this.#mem) {
      const file = new MemFile();
      return {
        file,
        finish: async (meta, size) => {
          file.truncate(size);
          this.#mem.delete(`${key}.json`);
          this.#mem.set(`${key}.snap`, file.bytes());
          await this.#write(`${key}.json`, new TextEncoder().encode(JSON.stringify({ ...meta, size })));
          return size;
        },
        abort: async () => {},
      };
    }
    await this.#remove(`${key}.next`);
    const fh = await this.#dir.getFileHandle(`${key}.new`, { create: true });
    const movable = typeof fh.move === 'function';
    if (!movable) await this.#remove(`${key}.json`);
    const target = movable ? fh : await this.#dir.getFileHandle(`${key}.snap`, { create: true });
    const file = await openSync(target);
    file.truncate(0);
    let open = true;
    const close = () => {
      if (open) file.close();
      open = false;
    };
    return {
      file,
      finish: async (meta, size) => {
        try {
          file.truncate(size);
          file.flush();
        } finally {
          close();
        }
        if (movable) {
          await this.#swap(key, fh, { ...meta, size });
          return size;
        }
        await this.#remove(`${key}.new`);
        await this.#write(`${key}.json`, new TextEncoder().encode(JSON.stringify({ ...meta, size })));
        return size;
      },
      abort: async () => {
        close();
        await this.#remove(movable ? `${key}.new` : `${key}.snap`);
      },
    };
  }

  /**
   * Where an imported snapshot is written (ADR 0097): `saveTarget`, whose
   * `finish` puts it in place with the kill-safe swap (ADR 0091). Throws
   * (code `NoMove`) where OPFS cannot move a file: there the new snapshot
   * would be written over the old one, and an import cut short would lose
   * the saved phone.
   */
  async importTarget(key) {
    if (!this.#mem) {
      const fh = await this.#dir.getFileHandle(`${key}.new`, { create: true });
      if (typeof fh.move !== 'function') {
        await this.#remove(`${key}.new`);
        throw Object.assign(new Error('this browser cannot move a file in its private storage'), { code: 'NoMove' });
      }
    }
    return this.saveTarget(key);
  }

  /**
   * Snapshot `key`'s bytes as a Blob read from storage as it is used (in
   * OPFS the file itself, `getFile()`: not a copy in memory), for a
   * download (ADR 0097). It stops being readable once a save replaces it.
   */
  async snapFile(key) {
    if (this.#mem) return new Blob([this.#mem.get(`${key}.snap`)]);
    return (await this.#dir.getFileHandle(`${key}.snap`)).getFile();
  }

  /**
   * Where a snapshot downloaded from elsewhere (the prebuilt one, ADR 0031)
   * is written: `{ file, resume, saveResume(state), finish(meta), close() }`.
   * `file` is the snapshot file itself; the metadata is removed first and
   * written by `finish` (with `size`), so the cache sees the snapshot only
   * when it is complete. `resume` is the last state given to `saveResume`
   * (kept in `<key>.part.json`), for resuming an interrupted download.
   */
  async downloadTarget(key) {
    const partName = `${key}.part.json`;
    const raw = await this.#read(partName);
    let resume = null;
    try {
      resume = raw ? JSON.parse(new TextDecoder().decode(raw)) : null;
    } catch {}
    await this.#remove(`${key}.json`);
    let file;
    if (this.#mem) {
      const f = new MemFile(this.#mem.get(`${key}.snap`) ?? new Uint8Array());
      const save = () => this.#mem.set(`${key}.snap`, f.bytes());
      file = { getSize: () => f.getSize(), read: (d, o) => f.read(d, o), write: (b, o) => f.write(b, o), truncate: (n) => f.truncate(n), flush: save, close: save };
    } else {
      file = await opfsFile(this.#dir, `${key}.snap`);
    }
    // Without a resume state the file content is unknown: start over.
    if (!resume) file.truncate(0);
    return {
      file,
      resume,
      saveResume: (state, note) => this.#write(partName, new TextEncoder().encode(JSON.stringify(state)), note),
      finish: async (meta) => {
        file.flush();
        const size = file.getSize();
        file.close();
        await this.#write(`${key}.json`, new TextEncoder().encode(JSON.stringify({ ...meta, size })));
        // Not awaited (ADR 0099, amendment): the snapshot is complete once
        // its metadata is written; a resume record left behind is harmless
        // (its sha256 and count describe this same file).
        this.#remove(partName).catch(() => {});
        return size;
      },
      close: () => file.close(),
    };
  }

  /** Saves the bytes, then the metadata (with `size`). */
  async save(key, meta, bytes) {
    await this.#remove(`${key}.json`);
    await this.#write(`${key}.snap`, bytes);
    await this.#write(`${key}.json`, new TextEncoder().encode(JSON.stringify({ ...meta, size: bytes.length })));
  }

  /**
   * Every snapshot kept here, complete or a partial download: `{ key, meta,
   * resume }` (`meta` from `<key>.json`, `resume` from `<key>.part.json`,
   * null if missing, `{}` if unreadable).
   */
  async entries() {
    let names = [];
    if (this.#mem) names.push(...this.#mem.keys());
    else {
      for await (const name of this.#dir.keys()) names.push(name);
      // A swap cut short is finished first (ADR 0091).
      const cut = names.map((n) => /^(.+)\.next$/.exec(n)?.[1]).filter(Boolean);
      for (const key of cut) await this.#recover(key);
      if (cut.length) {
        names = [];
        for await (const name of this.#dir.keys()) names.push(name);
      }
    }
    const out = new Map();
    for (const name of names) {
      const m = /^(.+?)(\.part)?\.json$/.exec(name);
      if (!m) continue;
      let value = {};
      try {
        value = JSON.parse(new TextDecoder().decode(await this.#read(name))) ?? {};
      } catch {}
      const e = out.get(m[1]) ?? { key: m[1], meta: null, resume: null };
      if (m[2]) e.resume = value;
      else e.meta = value;
      out.set(m[1], e);
    }
    return [...out.values()];
  }

  async remove(key) {
    await this.#remove(`${key}.next`);
    await this.#remove(`${key}.new`);
    await this.#remove(`${key}.json`);
    await this.#remove(`${key}.snap`);
    await this.#remove(`${key}.part.json`);
    await this.#remove(`${key}.jit`);
    await this.#remove(`${key}.noprefetch`);
  }

  /**
   * When the prefetch list of snapshot `key`'s prebuilt was found missing
   * (an ISO time, `prefetchDue` in web/node/prebuilt.mjs), kept next to it
   * like the JIT hint: a restore of a phone that was never saved again
   * (the prebuilt snapshot as downloaded) does not ask for it every time.
   * Null clears it.
   */
  async saveNoPrefetch(key, iso) {
    if (iso) await this.#write(`${key}.noprefetch`, new TextEncoder().encode(iso));
    else await this.#remove(`${key}.noprefetch`);
  }

  /** The time of `saveNoPrefetch`, or null. */
  async loadNoPrefetch(key) {
    const b = await this.#read(`${key}.noprefetch`);
    return b ? new TextDecoder().decode(b) : null;
  }

  /**
   * The JIT's hot region starts kept next to snapshot `key` (ADR 0063,
   * `Machine.jitHot`): a hint for the next restore, not part of the
   * snapshot. A stale or missing file only changes when code is compiled.
   */
  async saveJitHot(key, bytes) {
    await this.#write(`${key}.jit`, bytes);
  }

  /** The hint of `saveJitHot`, or null. */
  async loadJitHot(key) {
    return this.#read(`${key}.jit`);
  }
}

/**
 * A saved snapshot is valid only with the disk overlays at the generation
 * they had when it was taken (ADR 0017): if a disk moved on afterwards, the
 * snapshot (RAM and guest caches) no longer matches it. `overlays[i]` is disk
 * i's DiskOverlay (or null if the disk is not persistent). Returns null if
 * valid, or the reason.
 */
export function staleReason(meta, overlays) {
  for (const [i, o] of overlays.entries()) {
    if (!o) continue;
    const saved = meta.generations?.[i] ?? null;
    if (saved !== o.generation) return `disk ${i}: overlay at generation ${o.generation}, snapshot at ${saved}`;
  }
  return null;
}

/** Base64 of bytes (for JSON metadata). */
export function toBase64(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

export function fromBase64(text) {
  return Uint8Array.from(atob(text), (c) => c.charCodeAt(0));
}

/**
 * Automatic snapshots (after the home screen, after an install) wait until the
 * user has not touched the machine for this long: saving stops the guest for
 * seconds (tens on slow machines), during which a tap would do nothing.
 */
export const SAVE_QUIET_MS = 4000;
/** ... but no longer than this after they were requested. */
export const SAVE_DEFER_MAX_MS = 60_000;
/**
 * ... and until the guest is at rest: the Worker ran the machine for less
 * than this share of the last second. A save started while the guest works
 * (an app opening right after its install) costs it a copy of every page it
 * writes until the save has taken it (`Ram::trap_take`): on the Mac the
 * opening took 12.4 s with it and 6.5 s without.
 */
export const SAVE_BUSY_MAX = 0.5;

/**
 * Whether a requested snapshot is saved now: one the user asked for at once,
 * an automatic one (`why` anything else) once the inputs have paused for
 * SAVE_QUIET_MS and the guest is at rest (`busy`, the share of the last
 * second the machine ran), or SAVE_DEFER_MAX_MS after the request anyway.
 */
export function autoSaveDue({ why, sinceInputMs, sinceRequestMs, busy }) {
  if (why === 'requested') return true;
  if (sinceRequestMs >= SAVE_DEFER_MAX_MS) return true;
  return sinceInputMs >= SAVE_QUIET_MS && busy < SAVE_BUSY_MAX;
}

/**
 * ADR 0091: the ceiling on what the saves the page asks for on its own write
 * to the visitor's disk. One is taken no sooner than this after the last
 * save written by this page (of any kind): a save is the phone's whole RAM
 * (724 MiB for the default tablet phone), so at most six an hour, about
 * 4.3 GiB, however often the tab is switched.
 */
export const AUTO_SAVE_MIN_MS = 10 * 60_000;

/**
 * How long a save the page asked for on its own still waits for the ceiling
 * (0: it may be taken now). `lastWrittenAt`: when the state of the last save
 * this page wrote was taken (-Infinity: none yet; a restore is not a write).
 */
export function lifecycleSaveWait({ now, lastWrittenAt, minMs = AUTO_SAVE_MIN_MS }) {
  return Math.max(0, lastWrittenAt + minMs - now);
}

/**
 * Whether a save the page asks for on its own (ADR 0091: `page hidden`,
 * `periodic`) is taken: only if something reached the machine (an input, an
 * adb command) after the state the last save or restore holds
 * (`lastChangeAt` > `lastSaveAt`, page-independent ms of the Worker), and
 * never in place of a save already pending (`pending`: its reason stays).
 */
export function lifecycleSaveWanted({ lastChangeAt, lastSaveAt, pending }) {
  return !pending && lastChangeAt > lastSaveAt;
}
