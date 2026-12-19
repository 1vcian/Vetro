// Builders of the APK structures web/node/apk.mjs reads (M6, ADR 0028/0033;
// fuzzed since ADR 0100's amendment of 2026-12-19): a binary XML (AXML), a
// resource table (resources.arsc) and, with makeZip (lib.mjs), the ZIP
// around them. Used by tests/web/unit.mjs and tests/web/fuzz.mjs, so the
// fuzzer mutates structures the unit tests prove the parser reads.

export const u8 = (n) => new Uint8Array(n);
export const joinBytes = (parts) => {
  const out = u8(parts.reduce((a, p) => a + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
};

/** A UTF-8 string pool chunk (resources.arsc and binary XML). */
export function stringPoolChunk(strings) {
  const enc = new TextEncoder();
  const data = [];
  const offsets = [];
  let at = 0;
  for (const str of strings) {
    const b = enc.encode(str);
    const e = joinBytes([new Uint8Array([str.length, b.length]), b, u8(1)]);
    offsets.push(at);
    data.push(e);
    at += e.length;
  }
  let body = joinBytes(data);
  if (body.length % 4) body = joinBytes([body, u8(4 - (body.length % 4))]);
  const pool = u8(28 + 4 * strings.length + body.length);
  const pv = new DataView(pool.buffer);
  pv.setUint16(0, 0x0001, true);
  pv.setUint16(2, 28, true);
  pv.setUint32(4, pool.length, true);
  pv.setUint32(8, strings.length, true);
  pv.setUint32(16, 0x100, true);
  pv.setUint32(20, 28 + 4 * strings.length, true);
  offsets.forEach((o, i) => pv.setUint32(28 + 4 * i, o, true));
  pool.set(body, 28 + 4 * strings.length);
  return pool;
}

/**
 * A binary XML (AXML): `tree` is [name, { attr: [dataType, data] }, children].
 * Attribute values are typed (no raw strings), like compiled resources; a
 * dataType of 0x03 (string) names a string of the pool by its text.
 */
export function makeAxml(tree) {
  const strings = [];
  const str = (x) => (strings.includes(x) ? strings.indexOf(x) : strings.push(x) - 1);
  const chunks = [];
  const walk = ([name, attrs, children = []]) => {
    const list = Object.entries(attrs);
    const c = u8(36 + 20 * list.length);
    const v = new DataView(c.buffer);
    v.setUint16(0, 0x0102, true);
    v.setUint16(2, 16, true);
    v.setUint32(4, c.length, true);
    v.setUint32(12, 0xffffffff, true);
    v.setUint32(16, 0xffffffff, true);
    v.setUint32(20, str(name), true);
    v.setUint16(24, 20, true);
    v.setUint16(26, 20, true);
    v.setUint16(28, list.length, true);
    list.forEach(([k, [type, data]], i) => {
      const a = 36 + 20 * i;
      v.setUint32(a, 0xffffffff, true);
      v.setUint32(a + 4, str(k), true);
      v.setUint32(a + 8, 0xffffffff, true);
      v.setUint16(a + 12, 8, true);
      v.setUint8(a + 15, type);
      v.setUint32(a + 16, type === 0x03 ? str(data) : data >>> 0, true);
    });
    chunks.push(c);
    for (const ch of children) walk(ch);
    const e = u8(24);
    const ev = new DataView(e.buffer);
    ev.setUint16(0, 0x0103, true);
    ev.setUint16(2, 16, true);
    ev.setUint32(4, 24, true);
    ev.setUint32(16, 0xffffffff, true);
    ev.setUint32(20, str(name), true);
    chunks.push(e);
  };
  walk(tree);
  const body = joinBytes([stringPoolChunk(strings), ...chunks]);
  const head = u8(8);
  const hv = new DataView(head.buffer);
  hv.setUint16(0, 0x0003, true);
  hv.setUint16(2, 8, true);
  hv.setUint32(4, 8 + body.length, true);
  return joinBytes([head, body]);
}

/**
 * A type chunk of resources.arsc: entries [dataType, data] or
 * ['compact', dataType, data] (null = no entry); flags 1 = sparse, 2 =
 * 16-bit offsets.
 */
export function arscTypeChunk(id, density, entries, flags = 0) {
  const HS = 20 + 64;
  const count = entries.length;
  const present = entries.map((e, i) => [i, e]).filter(([, e]) => e);
  const table = flags & 1 ? 4 * present.length : flags & 2 ? 2 * count : 4 * count;
  const start = HS + ((table + 3) & ~3);
  const size = start + 16 * present.length;
  const b = u8(size);
  const v = new DataView(b.buffer);
  v.setUint16(0, 0x0201, true);
  v.setUint16(2, HS, true);
  v.setUint32(4, size, true);
  v.setUint8(8, id);
  v.setUint8(9, flags);
  v.setUint32(12, flags & 1 ? present.length : count, true);
  v.setUint32(16, start, true);
  v.setUint32(20, 64, true);
  v.setUint16(20 + 14, density, true);
  let k = 0;
  entries.forEach((e, i) => {
    const off = e ? 16 * present.findIndex(([j]) => j === i) : -1;
    if (flags & 1) {
      if (e) {
        v.setUint16(HS + 4 * k, i, true);
        v.setUint16(HS + 4 * k + 2, off / 4, true);
        k++;
      }
    } else if (flags & 2) v.setUint16(HS + 2 * i, e ? off / 4 : 0xffff, true);
    else v.setUint32(HS + 4 * i, e ? off : 0xffffffff, true);
    if (!e) return;
    const p = start + off;
    if (e[0] === 'compact') {
      v.setUint16(p, 0, true);
      v.setUint16(p + 2, 0x0008 | (e[1] << 8), true);
      v.setUint32(p + 4, e[2], true);
    } else {
      v.setUint16(p, 8, true);
      v.setUint16(p + 8, 8, true);
      v.setUint8(p + 11, e[0]);
      v.setUint32(p + 12, e[1], true);
    }
  });
  return b;
}

/** A resource table: the global `strings` and package 0x7f with `typeChunks` (arscTypeChunk's). */
export function makeArsc(strings, typeChunks) {
  const pool = stringPoolChunk(strings);
  const types = joinBytes(typeChunks);
  const pkg = u8(288 + types.length);
  const kv = new DataView(pkg.buffer);
  kv.setUint16(0, 0x0200, true);
  kv.setUint16(2, 288, true);
  kv.setUint32(4, pkg.length, true);
  kv.setUint32(8, 0x7f, true);
  pkg.set(types, 288);
  const all = u8(12 + pool.length + pkg.length);
  const av = new DataView(all.buffer);
  av.setUint16(0, 0x0002, true);
  av.setUint16(2, 12, true);
  av.setUint32(4, all.length, true);
  av.setUint32(8, 1, true);
  all.set(pool, 12);
  all.set(pkg, 12 + pool.length);
  return all;
}

/**
 * The unit tests' resources.arsc: package 0x7f with type 1 (four
 * configurations: dense, 16-bit offsets, sparse, and one without the
 * entry) and type 2 whose entry 0 is a reference to 0x7f010000 and entry 1
 * a compact entry.
 */
export function exampleArsc() {
  return makeArsc(['res/mdpi.png', 'res/xxxhdpi.webp', 'res/anydpi.xml', 'res/hdpi.png', 'res/compact.png'], [
    arscTypeChunk(1, 160, [[3, 0], [3, 2]]),
    arscTypeChunk(1, 640, [[3, 1], null], 2),
    arscTypeChunk(1, 240, [null, [3, 3]], 1),
    arscTypeChunk(1, 0xfffe, [[3, 2]]),
    arscTypeChunk(2, 0, [[1, 0x7f010000], ['compact', 3, 4]]),
  ]);
}

/**
 * A resources.arsc whose entries 0x7f010000 and 0x7f010001 refer to each
 * other in each of `configs` configurations: a reference cycle that fans
 * out (ADR 0100's amendment).
 */
export function cyclicArsc(configs) {
  const chunks = [];
  for (let c = 0; c < configs; c++) chunks.push(arscTypeChunk(1, 120 + 40 * c, [[1, 0x7f010001], [1, 0x7f010000]]));
  return makeArsc(['res/x.png'], chunks);
}

/**
 * A resources.arsc without a cycle whose references still fan out: entry k
 * (k < 8) of type 1 refers to entry k + 1 in each of `configs`
 * configurations, entry 8 is a file path: configs^9 values at the end of
 * the chain (ADR 0100's amendment).
 */
export function chainArsc(configs) {
  const chunks = [];
  for (let c = 0; c < configs; c++) {
    const entries = [];
    for (let k = 0; k < 8; k++) entries.push([1, 0x7f010000 + k + 1]);
    entries.push([3, 0]);
    chunks.push(arscTypeChunk(1, 120 + 40 * c, entries));
  }
  return makeArsc(['res/x.png'], chunks);
}

/**
 * A binary XML whose string pool holds `count` UTF-16 strings at offsets 4
 * bytes apart, each claiming 16384 units: they overlap, so decoding them
 * one by one reads the pool `count` times over (ADR 0100's amendment).
 */
export function overlappingPoolAxml(count) {
  const data = 4 * count + 2 * 16384 + 4;
  const size = 28 + 4 * count + data;
  const b = u8(8 + size);
  const v = new DataView(b.buffer);
  v.setUint16(0, 0x0003, true);
  v.setUint16(2, 8, true);
  v.setUint32(4, b.length, true);
  v.setUint16(8, 0x0001, true);
  v.setUint16(10, 28, true);
  v.setUint32(12, size, true);
  v.setUint32(16, count, true);
  v.setUint32(28, 28 + 4 * count, true);
  for (let i = 0; i < count; i++) v.setUint32(8 + 28 + 4 * i, 4 * i, true);
  for (let p = 8 + 28 + 4 * count; p + 2 <= b.length; p += 2) v.setUint16(p, 0x4000, true);
  return b;
}

/**
 * A binary XML of `elements` <manifest> elements, each claiming 65535
 * attributes of size 0, all read from the same 20 bytes (ADR 0100's
 * amendment).
 */
export function zeroSizeAttributesAxml(elements) {
  const pool = stringPoolChunk(['manifest', 'package']);
  const el = u8(56);
  const v = new DataView(el.buffer);
  v.setUint16(0, 0x0102, true);
  v.setUint16(2, 16, true);
  v.setUint32(4, 56, true);
  v.setUint16(24, 20, true);
  v.setUint16(28, 65535, true);
  v.setUint32(40, 1, true);
  const body = joinBytes([pool, ...Array(elements).fill(el)]);
  const head = u8(8);
  const hv = new DataView(head.buffer);
  hv.setUint16(0, 0x0003, true);
  hv.setUint16(2, 8, true);
  hv.setUint32(4, 8 + body.length, true);
  return joinBytes([head, body]);
}
