// APK information read in the browser (M6, ADR 0028): package name, version
// and main activity (if any) from the binary manifest (AXML) inside the ZIP.
// Used to install a dropped APK and open it without a command line. Uses no
// Node API (DecompressionStream exists in browsers and in Node >= 18).

const dec = new TextDecoder();

/**
 * A refusal of the parser: the file is not an APK, or it is damaged, or it
 * asks for more than the parser reads (ADR 0100's amendment of
 * 2026-12-19). Its message is a sentence the page shows as it is, after
 * the file's name. Every exported reader throws only this: an error from
 * the bytes (a read out of bounds, a deflate stream that does not decode)
 * becomes "the APK is damaged".
 */
export class ApkError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ApkError';
  }
}

const DAMAGED = 'the APK is damaged or incomplete';

/** `f`'s errors as ApkError: the parser's own pass through, the rest become "damaged" with their text. */
function refusing(f) {
  return function (...args) {
    const fail = (e) => {
      throw e instanceof ApkError ? e : new ApkError(`${DAMAGED} (${e?.message ?? e})`);
    };
    try {
      const r = f.apply(this, args);
      return r instanceof Promise ? r.catch(fail) : r;
    } catch (e) {
      return fail(e);
    }
  };
}

/**
 * The most a compressed entry may expand to (64 MiB). What the page reads is
 * the manifest (117 KiB in Chromium, the largest of the catalog's APKs and
 * four F-Droid ones on 2026-12-19; 2 to 53 KiB in the others); the catalog
 * tool reads also resources.arsc (stored, never inflated, in all seven; the
 * largest 33 MiB, Chromium's, would fit inflated too) and icons (under 30
 * KiB). A caller that extracts something larger says so (`max`).
 */
export const ZIP_READ_MAX = 64 * 2 ** 20;

/** A ZIP's files: Map name -> { name, method, compressed, size, local }. */
export const zipEntries = refusing((bytes) => {
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let eocd = -1;
  for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 22 - 65535); i--) {
    if (v.getUint32(i, true) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new ApkError('not an APK, or an APK cut short: there is no ZIP directory at its end');
  const count = v.getUint16(eocd + 10, true);
  let at = v.getUint32(eocd + 16, true);
  const out = new Map();
  for (let k = 0; k < count; k++) {
    if (at + 46 > eocd || v.getUint32(at, true) !== 0x02014b50) throw new ApkError(`${DAMAGED} (its list of files is cut or broken)`);
    const method = v.getUint16(at + 10, true);
    const compressed = v.getUint32(at + 20, true);
    const size = v.getUint32(at + 24, true);
    const n = v.getUint16(at + 28, true);
    const e = v.getUint16(at + 30, true);
    const c = v.getUint16(at + 32, true);
    const local = v.getUint32(at + 42, true);
    const name = dec.decode(bytes.subarray(at + 46, at + 46 + n));
    out.set(name, { name, method, compressed, size, local });
    at += 46 + n + e + c;
  }
  return out;
});

const mib = (n) => `${(n / 2 ** 20).toFixed(n < 2 ** 20 ? 2 : 0)} MiB`;

/**
 * The bytes of a file in the ZIP (stored or deflate). A deflated entry is
 * inflated a piece at a time into a buffer of the size its directory states,
 * and refused as soon as it would pass that size or `max`: a small APK can
 * no longer expand to gigabytes in the Worker before the sizes are compared.
 */
export const zipRead = refusing(async (bytes, entry, { max = ZIP_READ_MAX } = {}) => {
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const what = entry.name ?? 'a file';
  if (entry.local + 30 > bytes.length || v.getUint32(entry.local, true) !== 0x04034b50) throw new ApkError(`${DAMAGED} (${what} is not where its list of files says)`);
  const start = entry.local + 30 + v.getUint16(entry.local + 26, true) + v.getUint16(entry.local + 28, true);
  if (start + entry.compressed > bytes.length) throw new ApkError(`${DAMAGED} (${what} is cut short)`);
  const data = bytes.subarray(start, start + entry.compressed);
  if (entry.method === 0) return data.slice();
  if (entry.method !== 8) throw new ApkError(`the APK's ${what} uses a compression Vetro does not read (method ${entry.method})`);
  if (entry.size > max) throw new ApkError(`the APK's ${what} is too large to read (${mib(entry.size)}; the limit is ${mib(max)})`);
  const out = new Uint8Array(entry.size);
  const reader = new Blob([data]).stream().pipeThrough(new DecompressionStream('deflate-raw')).getReader();
  let n = 0;
  for (;;) {
    let r;
    try {
      r = await reader.read();
    } catch (e) {
      throw new ApkError(`${DAMAGED} (${what} does not decompress: ${e?.message ?? e})`);
    }
    if (r.done) break;
    if (n + r.value.length > entry.size) {
      reader.cancel().catch(() => {});
      throw new ApkError(`${DAMAGED} (${what} expands past the ${entry.size} bytes it states)`);
    }
    out.set(r.value, n);
    n += r.value.length;
  }
  if (n !== entry.size) throw new ApkError(`${DAMAGED} (${what} is ${n} bytes, not the ${entry.size} it states)`);
  return out;
});

/**
 * Reads an Android binary XML (AXML): returns the start elements in order,
 * [{ name, depth, attrs: { name: value } }] (string values, or numbers for
 * typed attributes). Every attribute lies inside its element's chunk, so the
 * work is linear in the input.
 */
export const parseAxml = refusing((bytes) => {
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes.length < 8 || v.getUint16(0, true) !== 0x0003) throw new ApkError("the APK's manifest is not binary XML (a source file, not a built APK?)");
  let strings = [];
  const elements = [];
  let depth = 0;
  let at = v.getUint16(2, true);
  while (at + 8 <= bytes.length) {
    const type = v.getUint16(at, true);
    const size = v.getUint32(at + 4, true);
    if (size < 8 || at + size > bytes.length) throw new ApkError(`${DAMAGED} (a binary XML chunk is cut short)`);
    if (type === 0x0001) strings = stringPool(bytes, v, at, size);
    else if (type === 0x0102) {
      const name = strings[v.getUint32(at + 20, true)];
      const attrStart = v.getUint16(at + 24, true);
      const attrSize = v.getUint16(at + 26, true);
      const attrCount = v.getUint16(at + 28, true);
      const first = at + 16 + attrStart;
      if (attrCount && (attrSize < 20 || first + attrCount * attrSize > at + size)) throw new ApkError(`${DAMAGED} (an element's attributes lie outside it)`);
      const attrs = {};
      for (let i = 0; i < attrCount; i++) {
        const a = first + i * attrSize;
        const key = strings[v.getUint32(a + 4, true)];
        const raw = v.getUint32(a + 8, true);
        const dataType = v.getUint8(a + 15);
        const data = v.getUint32(a + 16, true);
        attrs[key] = raw !== 0xffffffff ? strings[raw] : dataType === 0x03 ? strings[data] : data;
      }
      elements.push({ name, depth, attrs });
      depth++;
    } else if (type === 0x0103) depth--;
    at += size;
  }
  return elements;
});

/**
 * A string pool chunk. Strings at the same offset are decoded once (pools
 * may share them); the characters decoded from distinct offsets are at most
 * POOL_EXPANSION times the chunk's bytes, which strings that do not overlap
 * never reach: offsets that overlap could otherwise decode the whole chunk
 * once per string.
 */
const POOL_EXPANSION = 4;
function stringPool(bytes, v, at, size) {
  const count = v.getUint32(at + 8, true);
  const utf8 = (v.getUint32(at + 16, true) & 0x100) !== 0;
  const base = at + v.getUint32(at + 20, true);
  const offsets = at + v.getUint16(at + 2, true);
  if (offsets + 4 * count > at + size) throw new ApkError(`${DAMAGED} (a string pool lists more strings than it holds)`);
  let budget = POOL_EXPANSION * size;
  const byOffset = new Map();
  const out = [];
  for (let i = 0; i < count; i++) {
    let p = base + v.getUint32(offsets + 4 * i, true);
    const known = byOffset.get(p);
    if (known !== undefined) {
      out.push(known);
      continue;
    }
    const from = p;
    let s;
    if (utf8) {
      // Length in UTF-16 units, then in bytes, each on 1 or 2 bytes.
      p += bytes[p] & 0x80 ? 2 : 1;
      let n = bytes[p];
      if (n & 0x80) {
        n = ((n & 0x7f) << 8) | bytes[p + 1];
        p += 2;
      } else p += 1;
      budget -= n;
      if (budget < 0) throw new ApkError(`${DAMAGED} (a string pool's strings overlap)`);
      s = dec.decode(bytes.subarray(p, p + n));
    } else {
      let n = v.getUint16(p, true);
      if (n & 0x8000) {
        n = ((n & 0x7fff) << 16) | v.getUint16(p + 2, true);
        p += 4;
      } else p += 2;
      budget -= 2 * n;
      if (budget < 0 || p + 2 * n > bytes.length) throw new ApkError(`${DAMAGED} (a string pool's strings overlap or run past it)`);
      const parts = [];
      for (let k = 0; k < n; k += 0x2000) parts.push(String.fromCharCode(...new Uint16Array(bytes.slice(p + 2 * k, p + 2 * Math.min(n, k + 0x2000)).buffer)));
      s = parts.join('');
    }
    byOffset.set(from, s);
    out.push(s);
  }
  return out;
}

/**
 * { package, versionName, versionCode, label, launcher } of an APK
 * (Uint8Array): `launcher` is the full name of the activity with MAIN and
 * LAUNCHER, or null.
 */
export const apkInfo = refusing(async (bytes) => {
  const entries = zipEntries(bytes);
  const m = entries.get('AndroidManifest.xml');
  if (!m) throw new ApkError('not an APK: there is no AndroidManifest.xml inside');
  const els = parseAxml(await zipRead(bytes, m));
  const manifest = els.find((e) => e.name === 'manifest');
  if (typeof manifest?.attrs.package !== 'string' || !manifest.attrs.package) throw new ApkError("the APK's manifest names no package");
  const pkg = manifest.attrs.package;
  const app = els.find((e) => e.name === 'application');
  let launcher = null;
  let current = null;
  let filter = null;
  for (const e of els) {
    if ((e.name === 'activity' || e.name === 'activity-alias') && e.depth === 2) current = typeof e.attrs.name === 'string' && e.attrs.name ? e.attrs.name : null;
    else if (e.depth <= 2) current = null;
    if (e.name === 'intent-filter') filter = { main: false, launcher: false, depth: e.depth };
    else if (filter && e.depth <= filter.depth) filter = null;
    if (filter && current) {
      if (e.name === 'action' && e.attrs.name === 'android.intent.action.MAIN') filter.main = true;
      if (e.name === 'category' && e.attrs.name === 'android.intent.category.LAUNCHER') filter.launcher = true;
      if (filter.main && filter.launcher && !launcher) launcher = current.startsWith('.') ? pkg + current : current.includes('.') ? current : `${pkg}.${current}`;
    }
  }
  const sdk = els.find((e) => e.name === 'uses-sdk');
  const abis = new Set();
  for (const name of entries.keys()) {
    const m = /^lib\/([^/]+)\//.exec(name);
    if (m) abis.add(m[1]);
  }
  return {
    package: pkg,
    versionName: manifest.attrs.versionName ?? null,
    versionCode: manifest.attrs.versionCode ?? null,
    label: typeof app?.attrs.label === 'string' ? app.attrs.label : null,
    launcher,
    minSdk: typeof sdk?.attrs.minSdkVersion === 'number' ? sdk.attrs.minSdkVersion : null,
    targetSdk: typeof sdk?.attrs.targetSdkVersion === 'number' ? sdk.attrs.targetSdkVersion : null,
    /** Resource id (number) or path (string) of the application icon, or null. */
    icon: app?.attrs.icon ?? null,
    /** ABIs with native code (`lib/<abi>/`), sorted; empty for pure Java/Kotlin apps. */
    abis: [...abis].sort(),
  };
});

// ---- resources.arsc (M6, app catalog, ADR 0033) ------------------------------------

const RES_STRING_POOL = 0x0001;
const RES_TABLE = 0x0002;
const RES_TABLE_PACKAGE = 0x0200;
const RES_TABLE_TYPE = 0x0201;
const TYPE_REFERENCE = 0x01;
const TYPE_STRING = 0x03;

/**
 * The compiled resource table (`resources.arsc`): { strings, packages }, with
 * `packages` a Map id -> Map typeId -> [{ density, chunk offset, flags,
 * entryCount, entriesStart, headerSize }]. Enough to resolve an id to its
 * values per configuration (the icon, the label).
 */
export const parseArsc = refusing((bytes) => {
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes.length < 8 || v.getUint16(0, true) !== RES_TABLE) throw new ApkError("the APK's resources.arsc is not a resource table");
  let strings = [];
  const packages = new Map();
  let at = v.getUint16(2, true);
  while (at + 8 <= bytes.length) {
    const type = v.getUint16(at, true);
    const size = v.getUint32(at + 4, true);
    if (size < 8 || at + size > bytes.length) throw new ApkError(`${DAMAGED} (a chunk of resources.arsc is cut short)`);
    if (type === RES_STRING_POOL) strings = stringPool(bytes, v, at, size);
    else if (type === RES_TABLE_PACKAGE) packages.set(v.getUint32(at + 8, true), arscPackage(bytes, v, at, size));
    at += size;
  }
  return { strings, packages, bytes, v };
});

function arscPackage(bytes, v, start, size) {
  const types = new Map();
  let at = start + v.getUint16(start + 2, true);
  while (at + 8 <= start + size) {
    const type = v.getUint16(at, true);
    const csize = v.getUint32(at + 4, true);
    if (csize < 8 || at + csize > start + size) throw new ApkError(`${DAMAGED} (a chunk of resources.arsc's package is cut short)`);
    if (type === RES_TABLE_TYPE) {
      const id = v.getUint8(at + 8);
      const config = at + 20;
      const configSize = v.getUint32(config, true);
      // ResTable_config: size, imsi (4), locale (4), screenType (orientation,
      // touchscreen, density u16).
      const density = configSize >= 16 ? v.getUint16(config + 14, true) : 0;
      if (!types.has(id)) types.set(id, []);
      types.get(id).push({ at, size: csize, flags: v.getUint8(at + 9), entryCount: v.getUint32(at + 12, true), entriesStart: v.getUint32(at + 16, true), headerSize: v.getUint16(at + 2, true), density });
    }
    at += csize;
  }
  return types;
}

/** The entry offset of index `e` in a type chunk (dense, sparse or 16-bit offsets), or -1. */
function entryOffset(v, t, e) {
  const table = t.at + t.headerSize;
  if (t.flags & 0x01) {
    // FLAG_SPARSE: (index u16, offset / 4 u16) pairs sorted by index, inside
    // the chunk; searched by halves, as Android's own lookup does.
    let lo = 0;
    let hi = Math.min(t.entryCount, Math.max(0, (t.size - t.headerSize) >> 2));
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      const idx = v.getUint16(table + 4 * mid, true);
      if (idx === e) return v.getUint16(table + 4 * mid + 2, true) * 4;
      if (idx < e) lo = mid + 1;
      else hi = mid;
    }
    return -1;
  }
  if (e >= t.entryCount) return -1;
  if (t.flags & 0x02) {
    // FLAG_OFFSET16: offset / 4 as u16, 0xffff = none.
    const o = v.getUint16(table + 2 * e, true);
    return o === 0xffff ? -1 : o * 4;
  }
  const o = v.getUint32(table + 4 * e, true);
  return o === 0xffffffff ? -1 : o;
}

/**
 * The most configurations one resolveResource call looks at, references
 * included. References are followed per configuration, so a table whose
 * references chain or loop could fan out as configurations^depth (a cycle
 * in 6 configurations: ten million values, 4.4 s and 1.5 GiB in Node before
 * this bound). The largest resolution in the seven real resource tables
 * measured on 2026-12-19, over every id they hold, is in ADR 0100's
 * amendment; this is far above it.
 */
export const RESOLVE_BUDGET = 1 << 16;

/**
 * The values of resource `id` in every configuration: [{ density, dataType,
 * data, string }], `string` for string values (a file path for drawables).
 * References are followed (at most 8 levels; a reference to an id already
 * being resolved is kept as a reference, not followed). `work.configs`
 * counts the configurations looked at; past RESOLVE_BUDGET the table is
 * refused.
 */
export const resolveResource = refusing((table, id, work = { configs: 0 }) => resolve(table, id, 0, new Set(), work));

function resolve(table, id, depth, path, work) {
  const { v } = table;
  const types = table.packages.get(id >>> 24);
  const out = [];
  path.add(id);
  for (const t of types?.get((id >>> 16) & 0xff) ?? []) {
    if (++work.configs > RESOLVE_BUDGET) throw new ApkError(`the APK's resources.arsc refers to itself too many times (more than ${RESOLVE_BUDGET} values for one resource)`);
    const off = entryOffset(v, t, id & 0xffff);
    if (off < 0) continue;
    const e = t.at + t.entriesStart + off;
    const flags = v.getUint16(e + 2, true);
    let dataType;
    let data;
    if (flags & 0x0008) {
      // FLAG_COMPACT (Android 14): the type in the flags' high byte, the data after the key.
      dataType = flags >>> 8;
      data = v.getUint32(e + 4, true);
    } else if (flags & 0x0001) continue; // a map (style, array): not a single value
    else {
      const value = e + v.getUint16(e, true);
      dataType = v.getUint8(value + 3);
      data = v.getUint32(value + 4, true);
    }
    if (dataType === TYPE_REFERENCE && depth < 8 && !path.has(data)) {
      for (const r of resolve(table, data, depth + 1, path, work)) out.push({ ...r, density: r.density || t.density });
      continue;
    }
    out.push({ density: t.density, dataType, data, string: dataType === TYPE_STRING ? table.strings[data] ?? null : null });
  }
  path.delete(id);
  return out;
}

/** The image type of `b` from its first bytes (PNG, WebP, JPEG), or null. */
export function rasterType(b) {
  if (b.length >= 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return 'image/png';
  if (b.length >= 12 && String.fromCharCode(...b.subarray(0, 4)) === 'RIFF' && String.fromCharCode(...b.subarray(8, 12)) === 'WEBP') return 'image/webp';
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  return null;
}

/** Whether `b` is a binary XML (compiled drawable, adaptive icon). */
const isAxml = (b) => b.length >= 8 && b[0] === 0x03 && b[1] === 0x00 && b[2] === 0x08 && b[3] === 0x00;

/**
 * The application icon as an image: { path, bytes, type, density }. The
 * highest-density PNG/WebP/JPEG among the icon's configurations (recognised
 * by content: shrunk APKs drop the file extensions); else an adaptive icon
 * whose foreground is a raster (with a colour or raster background) becomes
 * an SVG with the layers inside, cropped to the visible 72 of 108 dp and
 * rounded like a launcher mask; null for vector icons, which would need a
 * renderer. For the app catalog's tool (tools/catalog).
 */
export const apkIcon = refusing(async (bytes, info = null) => {
  info ??= await apkInfo(bytes);
  const entries = zipEntries(bytes);
  let table = null;
  let paths = [];
  if (typeof info.icon === 'string') paths = [{ path: info.icon, density: 0 }];
  else if (typeof info.icon === 'number') {
    const arsc = entries.get('resources.arsc');
    if (!arsc) return null;
    table = parseArsc(await zipRead(bytes, arsc));
    paths = resolveResource(table, info.icon).filter((r) => r.string).map((r) => ({ path: r.string, density: r.density === 0xffff ? 0 : r.density }));
  }
  const best = await densestRaster(bytes, entries, paths);
  if (best || !table) return best;
  for (const p of paths) {
    if (!entries.has(p.path)) continue;
    const xml = await zipRead(bytes, entries.get(p.path));
    if (!isAxml(xml)) continue;
    const svg = await adaptiveSvg(bytes, entries, table, parseAxml(xml));
    if (svg) return { path: p.path, bytes: new TextEncoder().encode(svg), type: 'image/svg+xml', density: 0 };
  }
  return null;
});

/** The densest PNG/WebP/JPEG among [{ path, density }] present in the ZIP, or null. */
async function densestRaster(bytes, entries, paths) {
  // density 0 = default (mdpi-like); 0xfffe = anydpi (vectors: XML, skipped by content).
  const sorted = paths.filter((p) => entries.has(p.path) && !p.path.toLowerCase().endsWith('.xml')).sort((a, b) => b.density - a.density);
  for (const p of sorted) {
    const b = await zipRead(bytes, entries.get(p.path));
    const type = rasterType(b);
    if (type) return { path: p.path, bytes: b, type, density: p.density };
  }
  return null;
}

/** Framework colours an adaptive icon background may name (android.R.color). */
const FRAMEWORK_COLORS = { 0x01060000: '#aaaaaa', 0x0106000b: '#ffffff', 0x0106000c: '#000000', 0x0106000d: '#00000000' };

const TYPE_COLOR_FIRST = 0x1c;
const TYPE_COLOR_LAST = 0x1f;
const colorCss = (argb) => `#${((argb >>> 0) & 0xffffff).toString(16).padStart(6, '0')}${(argb >>> 24) === 0xff ? '' : (argb >>> 24).toString(16).padStart(2, '0')}`;

/**
 * An adaptive icon layer (`drawable` attribute value): { raster } or
 * { color } or null. Follows references, `inset` wrappers and `shape`/`solid`
 * colours; a number that is no resource of the APK is a colour literal.
 */
async function iconLayer(bytes, entries, table, value, depth = 0) {
  if (typeof value !== 'number' || depth > 4) return null;
  if (value >>> 24 === 0x01) return { color: FRAMEWORK_COLORS[value] ?? '#ffffff' };
  const values = value >>> 24 === 0x7f ? resolveResource(table, value) : [];
  if (!values.length) return { color: colorCss(value) };
  const colors = values.filter((r) => r.dataType >= TYPE_COLOR_FIRST && r.dataType <= TYPE_COLOR_LAST);
  if (colors.length) return { color: colorCss(colors[0].data) };
  const files = values.filter((r) => r.string).map((r) => ({ path: r.string, density: r.density === 0xffff ? 0 : r.density }));
  const raster = await densestRaster(bytes, entries, files);
  if (raster) return { raster };
  for (const f of files) {
    if (!entries.has(f.path)) continue;
    const xml = await zipRead(bytes, entries.get(f.path));
    if (!isAxml(xml)) continue;
    const els = parseAxml(xml);
    const root = els[0];
    if (root?.name === 'inset' || root?.name === 'bitmap') {
      const inner = await iconLayer(bytes, entries, table, root.attrs.drawable ?? root.attrs.src, depth + 1);
      if (inner) return inner;
    }
    if (root?.name === 'shape') {
      const solid = els.find((e) => e.name === 'solid');
      if (solid && solid.attrs.color !== undefined) return iconLayer(bytes, entries, table, solid.attrs.color, depth + 1);
    }
    if (root?.name === 'color' && root.attrs.color !== undefined) return iconLayer(bytes, entries, table, root.attrs.color, depth + 1);
  }
  return null;
}

async function adaptiveSvg(bytes, entries, table, els) {
  if (els[0]?.name !== 'adaptive-icon') return null;
  const layer = async (name) => {
    const e = els.find((x) => x.name === name && x.depth === 1);
    return e ? iconLayer(bytes, entries, table, e.attrs.drawable) : null;
  };
  const fg = await layer('foreground');
  if (!fg?.raster) return null;
  const bg = await layer('background');
  const b64 = (u8) => {
    let s = '';
    for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode(...u8.subarray(i, i + 0x8000));
    return btoa(s);
  };
  const img = (r) => `<image href="data:${r.type};base64,${b64(r.bytes)}" width="108" height="108" preserveAspectRatio="none"/>`;
  const back = bg?.raster ? img(bg.raster) : `<rect width="108" height="108" fill="${bg?.color ?? '#ffffff'}"/>`;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="18 18 72 72" width="192" height="192">` +
    `<clipPath id="m"><rect x="18" y="18" width="72" height="72" rx="16"/></clipPath>` +
    `<g clip-path="url(#m)">${back}${img(fg.raster)}</g></svg>`;
}
