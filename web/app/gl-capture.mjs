// Graphics captures for bug reports (ADR 0071): the WebGL executor's batches
// (web/app/gl.mjs) kept in a bounded ring, and the capture file.
//
// A batch is stored in the format of the native `Recorder`
// (crates/vetro-gfxstream/src/exec.rs): u32 words, u32 blob bytes, u32 out
// bytes (little endian), the words, the blob, the out bytes. A sequence of
// them is what `replayRecording` (gl.mjs) and `tests/web/gl.mjs
// --recording=FILE` replay.
//
// The capture file (.vglcap, usually gzip-compressed as .vglcap.gz):
//   "VGLC", u32 version (1), u32 header bytes, the header (JSON, UTF-8),
//   then the sections, in the order and with the sizes the header lists
//   (`sections: [{ name, bytes, ... }]`). Section `replay` is a keyframe
//   (the batches that rebuild every GPU object, with contents, on a fresh
//   context, then set the live state) followed by the batches that ran after
//   it: it replays by itself. Section `history` is the ring's batches before
//   the capture (to read, not to replay: their objects were made earlier),
//   `error-batch` the first batch that reported a GL error, `screen` the
//   last frame the page presented during the capture (RGBA rows from the
//   top, `width` x `height`): the replay's last frame should equal it.

export const CAPTURE_MAGIC = 0x434c4756; // "VGLC" little endian
export const CAPTURE_VERSION = 1;

/** Bytes of one batch in the Recorder format. */
export function batchBytes(words, blob, out) {
  return 12 + words.byteLength + blob.byteLength + out.byteLength;
}

/** Writes one batch at `dst[at]` in the Recorder format; returns the bytes written. */
export function writeBatch(dst, at, words, blob, out) {
  const dv = new DataView(dst.buffer, dst.byteOffset + at, 12);
  dv.setUint32(0, words.length, true);
  dv.setUint32(4, blob.byteLength, true);
  dv.setUint32(8, out.byteLength, true);
  let p = at + 12;
  dst.set(new Uint8Array(words.buffer, words.byteOffset, words.byteLength), p);
  p += words.byteLength;
  dst.set(blob, p);
  p += blob.byteLength;
  dst.set(out, p);
  return p + out.byteLength - at;
}

/** One batch as a new Uint8Array in the Recorder format. */
export function copyBatch(words, blob, out) {
  const b = new Uint8Array(batchBytes(words, blob, out));
  writeBatch(b, 0, words, blob, out);
  return b;
}

/**
 * The most recent batches in a fixed buffer of `capacity` bytes, allocated
 * at the first batch: no allocation per batch. A batch larger than a
 * quarter of it keeps only its words (its blob and out bytes are dropped,
 * counted in `dropped`): the history is for reading which ops ran.
 */
export class BatchRing {
  constructor(capacity) {
    this.capacity = capacity;
    this.buf = null;
    this.pos = 0;
    /** [start, length, time] of the batches held, oldest first. */
    this.entries = [];
    this.head = 0;
    this.batches = 0;
    this.bytes = 0;
    this.dropped = 0;
  }

  /** Bytes held now. */
  get held() {
    let n = 0;
    for (let i = this.head; i < this.entries.length; i++) n += this.entries[i][1];
    return n;
  }

  push(words, blob, out, time = 0) {
    let len = batchBytes(words, blob, out);
    if (len > this.capacity >> 2) {
      this.dropped++;
      blob = blob.subarray(0, 0);
      out = out.subarray(0, 0);
      len = batchBytes(words, blob, out);
      if (len > this.capacity >> 2) return;
    }
    this.buf ??= new Uint8Array(this.capacity);
    if (this.pos + len > this.capacity) {
      // Wrap: what lies past `pos` is from the previous turn, older than
      // what is about to be overwritten at the start.
      while (this.head < this.entries.length && this.entries[this.head][0] >= this.pos) this.head++;
      this.pos = 0;
    }
    const end = this.pos + len;
    while (this.head < this.entries.length) {
      const [s, l] = this.entries[this.head];
      if (s < end && s + l > this.pos) this.head++;
      else break;
    }
    if (this.head > 1024 && this.head * 2 > this.entries.length) {
      this.entries = this.entries.slice(this.head);
      this.head = 0;
    }
    writeBatch(this.buf, this.pos, words, blob, out);
    this.entries.push([this.pos, len, time]);
    this.pos = end;
    this.batches++;
    this.bytes += len;
  }

  /** The batches held, oldest first, in one array; and how many and the time they cover. */
  snapshot() {
    const out = new Uint8Array(this.held);
    let p = 0;
    for (let i = this.head; i < this.entries.length; i++) {
      const [s, l] = this.entries[i];
      out.set(this.buf.subarray(s, s + l), p);
      p += l;
    }
    const n = this.entries.length - this.head;
    const span = n ? this.entries.at(-1)[2] - this.entries[this.head][2] : 0;
    return { bytes: out, batches: n, ms: span };
  }
}

/** The capture file: `header` (JSON-able) and `sections` [{ name, bytes: Uint8Array, ...info }]. */
export function encodeCapture(header, sections) {
  const head = new TextEncoder().encode(JSON.stringify({
    ...header,
    sections: sections.map(({ bytes, ...info }) => ({ ...info, bytes: bytes.byteLength })),
  }));
  const total = 12 + head.byteLength + sections.reduce((n, s) => n + s.bytes.byteLength, 0);
  const out = new Uint8Array(total);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, CAPTURE_MAGIC, true);
  dv.setUint32(4, CAPTURE_VERSION, true);
  dv.setUint32(8, head.byteLength, true);
  out.set(head, 12);
  let p = 12 + head.byteLength;
  for (const s of sections) {
    out.set(s.bytes, p);
    p += s.bytes.byteLength;
  }
  return out;
}

/** True if `bytes` starts like a capture file (uncompressed). */
export function isCapture(bytes) {
  return bytes.byteLength >= 12 && new DataView(bytes.buffer, bytes.byteOffset, 12).getUint32(0, true) === CAPTURE_MAGIC;
}

/** { header, sections: Map name -> Uint8Array } of an uncompressed capture file. */
export function decodeCapture(bytes) {
  if (!isCapture(bytes)) throw new Error('not a Vetro graphics capture');
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const version = dv.getUint32(4, true);
  if (version !== CAPTURE_VERSION) throw new Error(`graphics capture version ${version}, this reader knows ${CAPTURE_VERSION}`);
  const n = dv.getUint32(8, true);
  const header = JSON.parse(new TextDecoder().decode(bytes.slice(12, 12 + n)));
  const sections = new Map();
  let p = 12 + n;
  for (const s of header.sections ?? []) {
    if (p + s.bytes > bytes.byteLength) throw new Error(`graphics capture truncated in section ${s.name}`);
    sections.set(s.name, bytes.subarray(p, p + s.bytes));
    p += s.bytes;
  }
  return { header, sections };
}

/** gzip (CompressionStream, also in Node). */
export async function gzip(bytes) {
  const s = new Blob([bytes]).stream().pipeThrough(new CompressionStream('gzip'));
  return new Uint8Array(await new Response(s).arrayBuffer());
}

/** `bytes` uncompressed if it is gzip, else itself. */
export async function gunzipMaybe(bytes) {
  if (bytes[0] !== 0x1f || bytes[1] !== 0x8b) return bytes;
  const s = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'));
  return new Uint8Array(await new Response(s).arrayBuffer());
}

/** The batches of a Recorder log: [{ words, blob, outBytes }], for tools. */
export function* batchesOf(bytes) {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let p = 0;
  while (p + 12 <= bytes.byteLength) {
    const nw = dv.getUint32(p, true), nb = dv.getUint32(p + 4, true), no = dv.getUint32(p + 8, true);
    p += 12;
    const words = new Uint32Array(bytes.slice(p, p + nw * 4).buffer);
    p += nw * 4;
    const blob = bytes.subarray(p, p + nb);
    p += nb;
    const out = bytes.subarray(p, p + no);
    p += no;
    yield { words, blob, out };
  }
}
