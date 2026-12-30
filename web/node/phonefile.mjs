// A saved phone exported to a file and imported back (ADR 0097). Uses no
// Node API: it runs in the app's Worker and in Node tests.
//
// The file: "VETROPHN", u32 LE version, u32 LE header length H, H bytes of
// JSON header (format, image, keys, sizes and SHA-256 of every 16 MiB piece,
// all stated before the data), then the parts. Versions 1 and 2 have one part, the
// store's own `<key>.snap` bytes (web/node/persist.mjs), unchanged.
//
// Everything read from a file is untrusted: `readPhoneHeader` checks the
// format and the sizes, `checkIdentity` the machine it is for, `importMeta`
// keeps only known metadata fields, `importPhoneFile` checks the snapshot's
// own header and the room before writing, the hashes while writing, and
// writes through the store's kill-safe swap (`SnapshotStore.importTarget`).

import { sha256Hex } from './persist.mjs';

export const PHONE_MAGIC = 'VETROPHN';
export const PHONE_FORMAT = 'vetro-phone';
/** 2 since ADR 0113: a page before it refuses the file in words (`newer`). */
export const PHONE_VERSION = 2;
/** The versions read. */
const PHONE_VERSIONS = [1, 2];
/** The bytes before the header: magic, version, header length. */
export const PHONE_PREFIX = 16;
/** The pieces hashed one by one (the prebuilt snapshots' PREBUILT_CHUNK, ADR 0031). */
export const PHONE_CHUNK = 16 << 20;
export const PHONE_HEADER_MAX = 1 << 20;
/** More than a wasm32 machine can save (its whole 4 GiB memory, twice). */
export const PHONE_PART_MAX = 8 * 2 ** 30;
/** Room left free in the browser's storage after an import (ADR 0088). */
export const PHONE_ROOM_MARGIN = 64 << 20;
/** The snapshot container's header (vetro-snapshot: magic, version, configuration hash, length, checksum). */
export const SNAPSHOT_HEAD = 36;
const SNAPSHOT_MAGIC = 'VETROSNP';

/** Storage keys: the machine key (32 hex digits), then the prebuilt source of an app's phone (ADR 0052). */
const KEY = /^[0-9a-f]{32}(-[a-z0-9][a-z0-9-]{0,39})?$/;
const MACHINE_KEY = /^[0-9a-f]{32}$/;
const APP_ID = /^[a-z0-9][a-z0-9-]{0,39}$/;
const HEX64 = /^[0-9a-f]{64}$/;

/** A file refused, or an export not possible: `code` (see `refusalText`) and its details. */
export class PhoneFileRefusal extends Error {
  constructor(code, details = {}) {
    super(`${code}${Object.keys(details).length ? ` ${JSON.stringify(details)}` : ''}`);
    this.code = code;
    this.details = details;
  }
}

const refuse = (code, details) => {
  throw new PhoneFileRefusal(code, details);
};

const MiB = (n) => `${Math.round(n / 2 ** 20)} MiB`;

/** The machine's configuration hash (a BigInt) as the header writes it. */
export const configHashHex = (h) => BigInt.asUintN(64, BigInt(h)).toString(16).padStart(16, '0');

/** The file's first bytes and header for header object `h`. */
export function encodeHeader(h) {
  const json = new TextEncoder().encode(JSON.stringify(h));
  if (json.length > PHONE_HEADER_MAX) throw new Error(`header of ${json.length} bytes`);
  const out = new Uint8Array(PHONE_PREFIX + json.length);
  out.set(new TextEncoder().encode(PHONE_MAGIC), 0);
  const dv = new DataView(out.buffer);
  dv.setUint32(8, PHONE_VERSION, true);
  dv.setUint32(12, json.length, true);
  out.set(json, PHONE_PREFIX);
  return out;
}

/**
 * The SHA-256 of every PHONE_CHUNK piece of a part of `size` bytes, read with
 * `readAt(view, offset)` into one reused buffer.
 */
export async function chunkHashes(size, readAt, { digest = sha256Hex, onProgress = () => {} } = {}) {
  const buf = new Uint8Array(Math.min(PHONE_CHUNK, size));
  const out = [];
  for (let at = 0; at < size; at += PHONE_CHUNK) {
    const view = buf.subarray(0, Math.min(PHONE_CHUNK, size - at));
    readAt(view, at);
    out.push(await digest(view));
    onProgress(at + view.length, size);
  }
  return out;
}

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const str = (v, max) => typeof v === 'string' && v.length <= max;

/** Checks a parsed header's fields (throws a refusal) and returns it. */
export function checkHeader(h) {
  if (!isObject(h) || h.format !== PHONE_FORMAT) refuse('not-phone-file');
  if (!PHONE_VERSIONS.includes(h.version)) refuse('damaged-header', { field: 'version' });
  const bad = (field) => refuse('damaged-header', { field });
  if (!str(h.exportedAt, 64)) bad('exportedAt');
  if (h.os !== 'android' && h.os !== 'linux') bad('os');
  if (h.image !== null && !str(h.image, 200)) bad('image');
  if (h.os === 'android' && typeof h.image !== 'string') bad('image');
  if (typeof h.key !== 'string' || !KEY.test(h.key)) bad('key');
  if (typeof h.machineKey !== 'string' || !MACHINE_KEY.test(h.machineKey) || !h.key.startsWith(h.machineKey)) bad('machineKey');
  if (h.keyParts !== null && !isObject(h.keyParts)) bad('keyParts');
  if (!isObject(h.snapshot) || !Number.isSafeInteger(h.snapshot.format) || h.snapshot.format < 1 || typeof h.snapshot.configHash !== 'string' || !/^[0-9a-f]{16}$/.test(h.snapshot.configHash)) bad('snapshot');
  if (!isObject(h.meta)) bad('meta');
  if (!Array.isArray(h.parts) || h.parts.length !== 1) bad('parts');
  const p = h.parts[0];
  if (!isObject(p) || p.name !== 'snapshot') bad('parts');
  if (!Number.isSafeInteger(p.size) || p.size <= SNAPSHOT_HEAD) bad('size');
  if (p.size > PHONE_PART_MAX) refuse('too-big', { size: p.size });
  if (p.chunk !== PHONE_CHUNK) bad('chunk');
  if (!Array.isArray(p.sha256) || p.sha256.length !== Math.ceil(p.size / PHONE_CHUNK) || !p.sha256.every((x) => typeof x === 'string' && HEX64.test(x))) bad('sha256');
  if (h.meta.size !== p.size) bad('meta.size');
  return h;
}

/**
 * Reads and checks a file's header (a Blob or File: only `size` and
 * `slice(a, b).arrayBuffer()` are used). Returns { header, dataAt, total }
 * or throws a PhoneFileRefusal.
 */
export async function readPhoneHeader(file) {
  if (file.size < PHONE_PREFIX) refuse('not-phone-file');
  const pre = new Uint8Array(await file.slice(0, PHONE_PREFIX).arrayBuffer());
  if (pre.length !== PHONE_PREFIX || new TextDecoder().decode(pre.subarray(0, 8)) !== PHONE_MAGIC) refuse('not-phone-file');
  const dv = new DataView(pre.buffer, pre.byteOffset, pre.length);
  const version = dv.getUint32(8, true);
  if (version > PHONE_VERSION) refuse('newer', { version });
  if (!PHONE_VERSIONS.includes(version)) refuse('not-phone-file');
  const hlen = dv.getUint32(12, true);
  if (hlen < 2 || hlen > PHONE_HEADER_MAX) refuse('damaged-header', { field: 'length' });
  const dataAt = PHONE_PREFIX + hlen;
  if (file.size < dataAt) refuse('incomplete', { have: file.size, want: dataAt });
  let h;
  try {
    h = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(await file.slice(PHONE_PREFIX, dataAt).arrayBuffer()));
  } catch {
    refuse('damaged-header', { field: 'json' });
  }
  checkHeader(h);
  const total = dataAt + h.parts.reduce((n, p) => n + p.size, 0);
  if (file.size < total) refuse('incomplete', { have: file.size, want: total });
  if (file.size > total) refuse('longer', { have: file.size, want: total });
  return { header: h, dataAt, total };
}

/**
 * Whether the file's phone is the one this page runs (ADR 0087: a saved
 * phone runs only on its own image and machine). `page`: { os, image, key,
 * machineKey, keyParts, snapshotFormat, configHash }. Returns null, or a
 * PhoneFileRefusal saying what differs.
 */
export function checkIdentity(h, page) {
  const no = (code, details) => new PhoneFileRefusal(code, details);
  if (h.os !== page.os) return no('other-os', { file: h.os, page: page.os });
  if (h.os === 'android' && h.image !== page.image) return no('other-image', { file: h.image, page: page.image });
  if (h.snapshot.format !== page.snapshotFormat) return no('other-vetro', { file: h.snapshot.format, page: page.snapshotFormat });
  if (h.machineKey !== page.machineKey) {
    const a = isObject(h.keyParts) ? h.keyParts : {};
    const b = isObject(page.keyParts) ? page.keyParts : {};
    const shape = (p) => ({ width: p.width, height: p.height, ramMiB: p.ramMiB });
    const fa = shape(a);
    const fb = shape(b);
    if (Number.isSafeInteger(fa.width) && Number.isSafeInteger(fb.width) && JSON.stringify(fa) !== JSON.stringify(fb)) return no('other-profile', { file: fa, page: fb });
    return no('other-machine');
  }
  if (h.key !== page.key) {
    const source = (k) => (k.length > 33 ? k.slice(33) : null);
    return no('other-phone', { file: source(h.key), page: source(page.key) });
  }
  if (h.snapshot.configHash !== page.configHash) return no('other-machine');
  return null;
}

/** The first SNAPSHOT_HEAD bytes of the part against the header (throws a refusal). */
export function checkSnapshotHead(bytes, h) {
  const p = h.parts[0];
  if (bytes.length !== SNAPSHOT_HEAD || new TextDecoder().decode(bytes.subarray(0, 8)) !== SNAPSHOT_MAGIC) refuse('not-snapshot', { what: 'magic' });
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
  if (dv.getUint32(8, true) !== h.snapshot.format) refuse('not-snapshot', { what: 'version' });
  if (configHashHex(dv.getBigUint64(12, true)) !== h.snapshot.configHash) refuse('not-snapshot', { what: 'configuration' });
  if (dv.getBigUint64(20, true) !== BigInt(p.size - SNAPSHOT_HEAD)) refuse('not-snapshot', { what: 'length' });
}

/** Throws a refusal if `estimate` ({ quota, usage }, or null: unknown) leaves no room for `size` bytes. */
export function checkRoom(size, estimate) {
  if (!estimate || !Number.isFinite(estimate.quota) || !Number.isFinite(estimate.usage)) return;
  const free = Math.max(0, estimate.quota - estimate.usage);
  if (free < size + PHONE_ROOM_MARGIN) refuse('no-room', { need: size + PHONE_ROOM_MARGIN, free });
}

/** Whether a snapshot's metadata says its disks are kept apart (ADR 0017 overlays): not in a version 1 file. */
export const disksApart = (meta) => Array.isArray(meta?.generations) && meta.generations.some((g) => g !== null);

/**
 * The metadata kept from an imported file: only the fields the page reads,
 * each of the right type; `from` (where the JIT hint and the prefetch list
 * are fetched, ADR 0052) only on `origin`. `size` is the part's.
 */
export function importMeta(meta, { origin = null, size }) {
  const out = {};
  const m = isObject(meta) ? meta : {};
  for (const [k, max] of [['savedAt', 64], ['why', 200], ['image', 200]]) if (str(m[k], max)) out[k] = m[k];
  if (typeof m.steps === 'string' && /^\d{1,20}$/.test(m.steps)) out.steps = m.steps;
  if (typeof m.console === 'string' && m.console.length <= 4 << 20 && /^[A-Za-z0-9+/]*={0,2}$/.test(m.console)) out.console = m.console;
  if (Array.isArray(m.generations) && m.generations.length <= 64 && m.generations.every((g) => g === null || (Number.isSafeInteger(g) && g >= 0))) out.generations = m.generations.slice();
  if (Array.isArray(m.progress) && m.progress.length <= 500) {
    out.progress = m.progress
      .filter((e) => isObject(e) && str(e.phase, 64) && str(e.label, 200) && Number.isFinite(e.guestSecs))
      .map((e) => ({ phase: e.phase, label: e.label, guestSecs: e.guestSecs }));
  }
  if (Array.isArray(m.apps) && m.apps.length <= 64 && m.apps.every((a) => typeof a === 'string' && APP_ID.test(a))) out.apps = m.apps.slice();
  if (typeof m.app === 'string' && APP_ID.test(m.app)) out.app = m.app;
  if (m.front === 'launcher' || (typeof m.front === 'string' && APP_ID.test(m.front))) out.front = m.front;
  if (origin && str(m.from, 2048)) {
    try {
      const u = new URL(m.from);
      if (u.origin === origin && (u.protocol === 'https:' || u.protocol === 'http:')) out.from = u.href;
    } catch {}
  }
  if (Number.isInteger(m.rotation) && m.rotation >= 0 && m.rotation <= 3) out.rotation = m.rotation;
  if (typeof m.prebuilt === 'boolean') out.prebuilt = m.prebuilt;
  out.size = size;
  return out;
}

/**
 * The export's header for the saved phone of `page` (see checkIdentity)
 * whose metadata is `meta` and whose snapshot is read with `readAt` (one
 * pass, to hash it). Returns { header, bytes, size } (`size`: the whole
 * file). Throws a refusal for a phone whose disks are kept apart.
 */
export async function exportHeader({ page, meta, readAt, digest = sha256Hex, onProgress, now = new Date() }) {
  if (disksApart(meta)) refuse('disks-apart');
  const size = meta.size;
  const sha256 = await chunkHashes(size, readAt, { digest, onProgress });
  const header = {
    format: PHONE_FORMAT,
    version: PHONE_VERSION,
    exportedAt: now.toISOString(),
    os: page.os,
    image: page.image ?? null,
    key: page.key,
    machineKey: page.machineKey,
    keyParts: page.keyParts ?? null,
    snapshot: { format: page.snapshotFormat, configHash: page.configHash },
    meta,
    parts: [{ name: 'snapshot', size, chunk: PHONE_CHUNK, sha256 }],
  };
  const bytes = encodeHeader(header);
  return { header, bytes, size: bytes.length + size };
}

/**
 * Writes the file: the header bytes, then the part read with `readAt`, each
 * piece hashed again against the header (the saved phone must not have
 * changed since `exportHeader`). `write(view)` may be async and must be done
 * with `view` when it resolves (one buffer is reused).
 */
export async function writePhoneFile({ header, bytes, readAt, write, digest = sha256Hex, onProgress = () => {} }) {
  const p = header.parts[0];
  await write(bytes);
  const buf = new Uint8Array(Math.min(PHONE_CHUNK, p.size));
  for (let i = 0, at = 0; at < p.size; i++, at += PHONE_CHUNK) {
    const view = buf.subarray(0, Math.min(PHONE_CHUNK, p.size - at));
    readAt(view, at);
    if ((await digest(view)) !== p.sha256[i]) refuse('changed');
    await write(view);
    onProgress(bytes.length + at + view.length, bytes.length + p.size);
  }
}

/**
 * Every check of an import that writes nothing (ADR 0097): the format and
 * sizes, the machine it is for, the snapshot's own header, the room. The
 * page asks the visitor after these and before `importPhoneFile`, which
 * makes them again. Returns { header, dataAt, meta } (`meta`: what would
 * be kept, `importMeta`), or throws a PhoneFileRefusal.
 */
export async function checkPhoneFile({ file, page, origin = null, estimate = async () => null }) {
  const { header: h, dataAt } = await readPhoneHeader(file);
  const id = checkIdentity(h, page);
  if (id) throw id;
  if (disksApart(h.meta)) refuse('disks-apart');
  const p = h.parts[0];
  checkSnapshotHead(new Uint8Array(await file.slice(dataAt, dataAt + SNAPSHOT_HEAD).arrayBuffer()), h);
  const meta = importMeta(h.meta, { origin, size: p.size });
  checkRoom(p.size, await estimate());
  return { header: h, dataAt, meta };
}

/**
 * Imports file `file` (Blob or File) as the saved phone of `page`, into
 * `store` (SnapshotStore). Every check before anything is written; the part
 * written to a new file and put in place by the store's swap: a refusal, a
 * failure or a kill leaves the saved phone as it was. `estimate()` gives
 * the browser's { quota, usage } (null: unknown); `origin` the image's
 * origin (`importMeta`); `pause()`, awaited after each piece, is a test
 * knob. Returns { key, meta, size, header }.
 */
export async function importPhoneFile({ file, page, store, origin = null, estimate = async () => null, digest = sha256Hex, onProgress = () => {}, pause = null }) {
  const { header: h, dataAt, meta } = await checkPhoneFile({ file, page, origin, estimate });
  const p = h.parts[0];
  const target = await store.importTarget(h.key);
  let finishing = false;
  // One buffer for every piece, read into in place where the Blob's stream
  // allows it: a new 16 MiB buffer per piece, or the stream's own pieces,
  // left the page holding up to 363 MiB more on a 707 MiB import
  // (phone-tests runs 50426375091, 50432934939: collected late).
  const into = { buf: new Uint8Array(Math.min(PHONE_CHUNK, p.size)), how: null };
  try {
    for (let i = 0, at = 0; at < p.size; i++, at += PHONE_CHUNK) {
      const n = Math.min(PHONE_CHUNK, p.size - at);
      let got;
      try {
        got = await readPiece(file, dataAt + at, n, into);
      } catch (e) {
        refuse('read-failed', { at, error: String(e?.message ?? e) });
      }
      const bytes = into.buf.subarray(0, n);
      if (got !== n) refuse('incomplete', { have: dataAt + at + got, want: dataAt + p.size });
      if ((await digest(bytes)) !== p.sha256[i]) refuse('damaged-data', { at });
      if (target.file.write(bytes, { at }) !== n) throw new Error('short write to the browser storage');
      onProgress(at + n, p.size);
      // A test knob (`?phonefilepause=`): time to cut the import midway.
      if (pause) await pause();
    }
    finishing = true;
    // The swap (ADR 0091): from here a kill leaves the old phone or this one.
    await target.finish(meta, p.size);
  } catch (e) {
    if (!finishing) await target.abort().catch(() => {});
    throw e;
  }
  return { key: h.key, meta, size: p.size, header: h, reader: into.how };
}

/**
 * Reads `n` bytes of `file` from `from` into `into.buf` (which a BYOB read
 * replaces: it moves the memory to a new ArrayBuffer); returns how many
 * there were. `into.how` says which way: 'byob' (the Blob's byte stream,
 * straight into the buffer), 'stream' (its pieces copied), 'arrayBuffer'.
 */
async function readPiece(file, from, n, into) {
  const part = file.slice(from, from + n);
  if (typeof part.stream !== 'function') {
    into.how = 'arrayBuffer';
    const b = new Uint8Array(await part.arrayBuffer());
    into.buf.set(b.subarray(0, n));
    return Math.min(b.length, n);
  }
  const stream = part.stream();
  let reader = null;
  try {
    reader = stream.getReader({ mode: 'byob' });
  } catch {}
  let got = 0;
  if (reader) {
    into.how = 'byob';
    while (got < n) {
      const { done, value } = await reader.read(new Uint8Array(into.buf.buffer, got, n - got));
      if (value) into.buf = new Uint8Array(value.buffer);
      if (done) break;
      got += value.length;
    }
    reader.releaseLock();
    return got;
  }
  into.how = 'stream';
  const r = stream.getReader();
  for (;;) {
    const { done, value } = await r.read();
    if (done) return got;
    const k = Math.min(value.length, n - got);
    into.buf.set(value.subarray(0, k), got);
    got += k;
  }
}

/** The file name of an export. */
export function exportName(header) {
  // An image's version ends with its commit (`...-160cb2d`): that names it.
  const image = header.image ?? 'android';
  const what = (header.os === 'android' ? /-([0-9a-f]{7,12})$/i.exec(image)?.[1] ?? image : 'linux').toLowerCase().replace(/[^a-z0-9.-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'phone';
  const d = new Date(header.exportedAt);
  const pad = (n) => String(n).padStart(2, '0');
  const when = Number.isNaN(d.getTime()) ? 'export' : `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}`;
  return `vetro-phone-${what}-${when}.vetrophone`;
}

const UNCHANGED = 'Your saved phone was not changed.';

/**
 * What the visitor reads for a refusal or a failure (`e`: a
 * PhoneFileRefusal, or any error). Import refusals end saying the saved
 * phone was not changed.
 */
export function refusalText(e) {
  const d = e?.details ?? {};
  const profile = (p) => `screen ${p.width} x ${p.height}, ${p.ramMiB} MiB of memory`;
  const osName = (os) => (os === 'android' ? 'a phone' : 'the Linux demo');
  switch (e?.code) {
    // Export.
    case 'no-store':
      return 'Saved phones are off on this page (no private storage, or ?snapshot=0), so there is nothing to export or import.';
    case 'nothing-saved':
      return 'There is no saved phone in this browser yet. Click Save state first, then export.';
    case 'arriving':
      return 'The phone is still arriving. Wait until it has finished, then try again.';
    case 'not-running':
      return 'The phone is not running yet. Wait until it has started, then try again.';
    case 'busy':
      return 'An export or an import is already running. Wait until it has finished.';
    case 'imported':
      return 'A phone was just imported: reload the page to resume it.';
    case 'not-asked':
      return 'There is no import waiting for an answer. Choose the file again.';
    case 'disks-apart':
      return `This machine keeps its disk apart from its saved state, which export and import do not support yet. ${UNCHANGED}`;
    case 'changed':
      return 'The saved phone changed during the export. Try again.';
    // Import: the file.
    case 'not-phone-file':
      return `This file is not a phone exported from Vetro. ${UNCHANGED}`;
    case 'newer':
      return `This file was exported by a newer version of Vetro. Reload the page to get the newest version, then import it again. ${UNCHANGED}`;
    case 'damaged-header':
      return `This file is damaged: its description cannot be read. ${UNCHANGED}`;
    case 'incomplete':
      return `This file is incomplete: it is ${MiB(d.have ?? 0)} and should be ${MiB(d.want ?? 0)}. Download or copy it again. ${UNCHANGED}`;
    case 'longer':
      return `This file is longer than it says (${MiB(d.have ?? 0)} instead of ${MiB(d.want ?? 0)}): it was changed after the export. ${UNCHANGED}`;
    case 'too-big':
      return `This file says it holds ${(d.size / 2 ** 30).toFixed(1)} GiB, more than a saved phone can be. ${UNCHANGED}`;
    case 'not-snapshot':
      return `This file is damaged: the phone inside it is not a Vetro snapshot (${d.what ?? 'header'}). ${UNCHANGED}`;
    case 'damaged-data':
      return `This file is damaged: the part at ${MiB(d.at ?? 0)} does not match its checksum. Download or copy it again. ${UNCHANGED}`;
    case 'read-failed':
      return `The file could not be read (${d.error ?? 'error'}). ${UNCHANGED}`;
    // Import: the machine.
    case 'other-os':
      return `This file holds ${osName(d.file)}, and this page runs ${osName(d.page)}. ${UNCHANGED}`;
    case 'other-image':
      return `This file holds a phone of system ${d.file}, and this page runs system ${d.page}. A saved phone runs only on the system it was saved with. ${UNCHANGED}`;
    case 'other-vetro':
      return `This file was saved by a version of Vetro whose saved phones this page cannot read (format ${d.file}; this page reads format ${d.page}). ${UNCHANGED}`;
    case 'other-profile':
      return `This file holds a phone with another device profile (${profile(d.file)}); this page runs ${profile(d.page)}. Choose that profile, then import it again. ${UNCHANGED}`;
    case 'other-phone':
      return `This file holds ${d.file ? `the phone started for ${d.file}` : 'the plain phone'}, and this page runs ${d.page ? `the phone started for ${d.page}` : 'the plain phone'}. Open the page for that phone, then import it again. ${UNCHANGED}`;
    case 'other-machine':
      return `This file was saved with other machine settings than this page uses (cores, memory or devices). ${UNCHANGED}`;
    case 'no-room':
      return `There is not enough room in this browser's storage: the import needs ${MiB(d.need ?? 0)} and ${MiB(d.free ?? 0)} are free. Free disk space, or delete saved data you do not need, then try again. ${UNCHANGED}`;
    case 'NoMove':
      return `This browser cannot replace the saved phone safely, so the import was not done. ${UNCHANGED}`;
    default:
      return `Something went wrong: ${e?.message ?? e}. ${UNCHANGED}`;
  }
}
