#!/usr/bin/env node
// Fuzzing of the JavaScript readers of untrusted bytes (ADR 0100): a
// generator-and-mutator loop under Node, without coverage feedback (Node has
// no libFuzzer; what that does not give is said in the ADR).
//
// Targets:
//   phonefile  a `vetro-phone` file imported by a visitor (web/node/phonefile.mjs,
//              ADR 0097): checkPhoneFile and importPhoneFile into a store.
//   adb        what the guest sends to the page's adb client (web/node/adb.mjs):
//              handshake, AUTH, shell v2, a line watcher and a push at once.
//   gateway    what a browser sends to the network gateway's lane
//              (relay/src/lane.mjs, protocol.mjs, dns.mjs; ADR 0048).
//   apk        an APK a visitor drops or the F-Droid search fetches
//              (web/node/apk.mjs; ADR 0100's amendment of 2026-12-19): every
//              exported reader on mutated ZIPs, manifests and resource tables.
//
// Each input is bytes. Mutations: byte-level (flips, interesting values,
// inserts, deletes, splices with other inputs) and structure-aware (the
// header's JSON, the adb messages, the lane's messages) that keep the
// outer framing right so the inner checks are reached. A finding is any
// failure of the target's contract: an exception other than the refusals it
// documents, an unhandled rejection, a hang (5 s per input) or a broken
// invariant. Findings are written to --out as `<target>-<n>.bin`.
//
//   node tests/web/fuzz.mjs                      regression pass: the saved
//        inputs of tests/web/fuzz-regressions/<target>/ and a fixed-seed run
//        of each target (seconds; tools/web-test.sh runs it)
//   node tests/web/fuzz.mjs --time 600 --out dir [--seed n] [target...]
//        a campaign of 600 s per target

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkPhoneFile, encodeHeader, importPhoneFile, PHONE_CHUNK, PhoneFileRefusal, refusalText, SNAPSHOT_HEAD } from '../../web/node/phonefile.mjs';
import { SnapshotStore } from '../../web/node/persist.mjs';
import { ADB, AdbClient, AdbKey, encodeMessage } from '../../web/node/adb.mjs';
import { decode, encode as relayEncode, OP } from '../../relay/src/protocol.mjs';
import { buildQuery } from '../../relay/src/dns.mjs';
import { Ledger } from '../../relay/src/ledger.mjs';
import { Lane } from '../../relay/src/lane.mjs';
import { deflateRawSync, inflateRawSync } from 'node:zlib';
import { ApkError, apkIcon, apkInfo, parseArsc, parseAxml, rasterType, RESOLVE_BUDGET, resolveResource, ZIP_READ_MAX, zipEntries, zipRead } from '../../web/node/apk.mjs';
import { makeZip } from './lib.mjs';
import { cyclicArsc, exampleArsc, makeAxml } from './apk-build.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '../..');
const REGRESSIONS = join(root, 'tests/web/fuzz-regressions');
const PER_INPUT_MS = 5000;

// ---- Randomness and mutation --------------------------------------------------

/** mulberry32: a small seeded generator. */
function rng(seed) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  next.int = (n) => Math.floor(next() * n);
  next.pick = (xs) => xs[Math.floor(next() * xs.length)];
  return next;
}

const INTERESTING32 = [0, 1, 2, 0x7f, 0x80, 0xff, 0x100, 0x7fff, 0x8000, 0xffff, 0x10000, 0x7fffffff, 0x80000000, 0xffffffff, 16 << 20, (16 << 20) + 1, 1 << 20, (1 << 20) + 1];

/** One byte-level mutation of `b`; `other` is another input to splice with. */
function mutateBytes(b, r, other) {
  const out = Array.from(b);
  const n = 1 + r.int(4);
  for (let k = 0; k < n; k++) {
    const at = out.length ? r.int(out.length) : 0;
    switch (r.int(9)) {
      case 0:
        if (out.length) out[at] ^= 1 << r.int(8);
        break;
      case 1:
        if (out.length) out[at] = r.pick([0, 1, 0x7f, 0x80, 0xff, 0x22, 0x5c, 0x7b, 0x7d, 0x30]);
        break;
      case 2: {
        const v = r.pick(INTERESTING32);
        const le = r() < 0.5;
        for (let i = 0; i < 4 && at + i < out.length; i++) out[at + i] = le ? (v >>> (8 * i)) & 0xff : (v >>> (8 * (3 - i))) & 0xff;
        break;
      }
      case 3:
        out.splice(at, 0, ...Array.from({ length: 1 + r.int(16) }, () => r.int(256)));
        break;
      case 4:
        out.splice(at, 1 + r.int(16));
        break;
      case 5: {
        const len = 1 + r.int(Math.max(1, Math.min(64, out.length - at)));
        out.splice(r.int(out.length + 1), 0, ...out.slice(at, at + len));
        break;
      }
      case 6:
        if (other?.length) {
          const from = r.int(other.length);
          out.splice(at, r.int(32), ...other.slice(from, from + 1 + r.int(64)));
        }
        break;
      case 7:
        out.length = r.int(out.length + 1);
        break;
      default:
        if (out.length) out[at] = (out[at] + r.pick([1, -1, 16, -16])) & 0xff;
    }
  }
  return Uint8Array.from(out);
}

/** A replacement for a JSON value. */
function oddValue(r) {
  return r.pick([null, true, false, 0, -1, 1, 0.5, 2 ** 53, -(2 ** 53), 1e308, -1e308, '', 'x', 'x'.repeat(300), '\u0000', '\ud800', 'é', [], [1], {}, { __proto__: null, toString: 1 }, '__proto__', 'constructor', String(16 << 20), 16 << 20, (16 << 20) + 1, 'android', 'linux', 'snapshot', 'a'.repeat(32), 'f'.repeat(64)]);
}

/** One structure-aware change to a parsed JSON value (in place where it can). */
function mutateJson(v, r, depth = 0) {
  if (v === null || typeof v !== 'object' || depth > 6 || r() < 0.15) return oddValue(r);
  const keys = Object.keys(v);
  const choice = r.int(6);
  if (choice === 0 || keys.length === 0) {
    const k = r.pick(['__proto__', 'constructor', 'size', 'sha256', 'parts', 'meta', 'from', 'key', 'extra', '0', Array.isArray(v) ? '1' : 'length']);
    if (k === '__proto__') Object.defineProperty(v, '__proto__', { value: { polluted: 1 }, enumerable: true, configurable: true, writable: true });
    else v[k] = oddValue(r);
    return v;
  }
  const k = r.pick(keys);
  if (choice === 1) {
    if (Array.isArray(v)) v.splice(Number(k), 1);
    else delete v[k];
    return v;
  }
  if (choice === 2 && Array.isArray(v)) {
    v.push(structuredClone(v[Number(k)]));
    return v;
  }
  v[k] = mutateJson(v[k], r, depth + 1);
  return v;
}

const sha256 = (b) => createHash('sha256').update(b).digest('hex');

// ---- phonefile --------------------------------------------------------------

const PAGE = {
  os: 'android',
  image: 'aosp-0.3 c60d1ad',
  key: 'a'.repeat(32),
  machineKey: 'a'.repeat(32),
  keyParts: { width: 720, height: 1280, ramMiB: 2048 },
  snapshotFormat: 4,
  configHash: '0123456789abcdef',
};
const ORIGIN = 'https://vetro.example';
const META_KEYS = new Set(['savedAt', 'why', 'image', 'steps', 'console', 'generations', 'progress', 'apps', 'app', 'front', 'from', 'rotation', 'prebuilt', 'size']);
/** Every refusal code `refusalText` explains (the rest say "Something went wrong"). */
const REFUSALS = new Set(['not-phone-file', 'newer', 'damaged-header', 'incomplete', 'longer', 'too-big', 'not-snapshot', 'damaged-data', 'read-failed', 'other-os', 'other-image', 'other-vetro', 'other-profile', 'other-phone', 'other-machine', 'no-room', 'disks-apart', 'NoMove']);

/** The snapshot part: its own 36-byte header, then `body`. */
function snapshotPart(body) {
  const p = new Uint8Array(SNAPSHOT_HEAD + body.length);
  p.set(new TextEncoder().encode('VETROSNP'));
  const dv = new DataView(p.buffer);
  dv.setUint32(8, PAGE.snapshotFormat, true);
  dv.setBigUint64(12, BigInt(`0x${PAGE.configHash}`), true);
  dv.setBigUint64(20, BigInt(body.length), true);
  p.set(body, SNAPSHOT_HEAD);
  return p;
}

function phoneFile(header, part) {
  const h = encodeHeader(header);
  const out = new Uint8Array(h.length + part.length);
  out.set(h);
  out.set(part, h.length);
  return out;
}

function phoneHeader(part, meta = {}) {
  return {
    format: 'vetro-phone',
    version: 1,
    exportedAt: '2026-12-19T10:00:00.000Z',
    os: PAGE.os,
    image: PAGE.image,
    key: PAGE.key,
    machineKey: PAGE.machineKey,
    keyParts: PAGE.keyParts,
    snapshot: { format: PAGE.snapshotFormat, configHash: PAGE.configHash },
    meta: { size: part.length, ...meta },
    parts: [{ name: 'snapshot', size: part.length, chunk: PHONE_CHUNK, sha256: [sha256(part)] }],
  };
}

/** The header and part of a file, if its framing can be read. */
function splitPhone(b) {
  if (b.length < 16) return null;
  const hlen = new DataView(b.buffer, b.byteOffset, b.length).getUint32(12, true);
  if (16 + hlen > b.length) return null;
  try {
    return { header: JSON.parse(new TextDecoder().decode(b.subarray(16, 16 + hlen))), part: b.slice(16 + hlen) };
  } catch {
    return null;
  }
}

function checkRefusal(e, what) {
  if (!(e instanceof PhoneFileRefusal)) throw new Error(`${what}: not a refusal: ${e?.stack ?? e}`);
  const text = refusalText(e);
  if (typeof text !== 'string' || !text || !REFUSALS.has(e.code) || text.startsWith('Something went wrong')) throw new Error(`${what}: refusal ${e.code} without its sentence: ${text}`);
}

const phonefile = {
  name: 'phonefile',
  seeds() {
    const meta = {
      savedAt: '2026-12-19T09:00:00.000Z',
      why: 'manual',
      image: PAGE.image,
      steps: '123456',
      console: 'aGVsbG8=',
      generations: [null],
      progress: [{ phase: 'boot', label: 'Booting', guestSecs: 1.5 }],
      apps: ['minesweeper'],
      front: 'launcher',
      from: `${ORIGIN}/aosp/prebuilt.snap`,
      rotation: 1,
      prebuilt: false,
    };
    const small = snapshotPart(Uint8Array.from({ length: 64 }, (_, i) => i));
    const empty = snapshotPart(new Uint8Array(1));
    return [phoneFile(phoneHeader(small, meta), small), phoneFile(phoneHeader(empty), empty)];
  },
  mutate(b, r, other) {
    const s = r() < 0.6 ? splitPhone(b) : null;
    if (!s) return mutateBytes(b, r, other);
    let { header, part } = s;
    if (r() < 0.3) part = mutateBytes(part, r, null);
    try {
      header = mutateJson(header, r);
    } catch {
      return mutateBytes(b, r, other);
    }
    // Half the time the sizes and hashes are made right again, so the
    // checks after them are reached.
    if (r() < 0.5 && header && typeof header === 'object' && Array.isArray(header.parts) && header.parts[0] && typeof header.parts[0] === 'object') {
      header.parts[0].size = part.length;
      header.parts[0].sha256 = [sha256(part)];
      if (header.meta && typeof header.meta === 'object') header.meta.size = part.length;
    }
    try {
      return phoneFile(header, part);
    } catch {
      return mutateBytes(b, r, other);
    }
  },
  async run(bytes) {
    const file = new Blob([bytes]);
    let checked = 'checked';
    try {
      await checkPhoneFile({ file, page: PAGE, origin: ORIGIN });
    } catch (e) {
      checkRefusal(e, 'checkPhoneFile');
      checked = e.code;
    }
    const store = SnapshotStore.memory();
    let got;
    try {
      got = await importPhoneFile({ file, page: PAGE, store, origin: ORIGIN });
    } catch (e) {
      checkRefusal(e, 'importPhoneFile');
      if (await store.load(PAGE.key)) throw new Error('a refused import left a saved phone');
      // checkPhoneFile reads no data: only the hashes can refuse after it.
      if (checked === 'checked' ? e.code !== 'damaged-data' : e.code !== checked) throw new Error(`checkPhoneFile said ${checked}, importPhoneFile ${e.code}`);
      return `refused ${e.code}`;
    }
    const saved = await store.load(got.key);
    const s = splitPhone(bytes);
    if (!saved || !s || Buffer.compare(Buffer.from(saved.bytes), Buffer.from(s.part)) !== 0) throw new Error('an accepted import did not store the part byte for byte');
    for (const [k, v] of Object.entries(got.meta)) {
      if (!META_KEYS.has(k)) throw new Error(`metadata field ${k} kept`);
      if (v !== null && typeof v === 'object' && Object.getPrototypeOf(v) !== Object.prototype && !Array.isArray(v)) throw new Error(`metadata field ${k} with another prototype`);
    }
    if (Object.getPrototypeOf(got.meta) !== Object.prototype || {}.polluted !== undefined) throw new Error('prototype changed');
    if (got.meta.from !== undefined && !got.meta.from.startsWith(`${ORIGIN}/`)) throw new Error(`from kept on another origin: ${got.meta.from}`);
    return 'imported';
  },
};

// ---- adb ----------------------------------------------------------------------

let adbKey = null;
const te = new TextEncoder();

/** The messages of a guest stream, framing read leniently (for mutation). */
function adbMessages(b) {
  const out = [];
  let at = 0;
  while (b.length - at >= 24) {
    const v = new DataView(b.buffer, b.byteOffset + at, 24);
    const len = Math.min(v.getUint32(12, true), b.length - at - 24);
    out.push({ command: v.getUint32(0, true), arg0: v.getUint32(4, true), arg1: v.getUint32(8, true), data: b.slice(at + 24, at + 24 + len) });
    at += 24 + len;
  }
  return out;
}
const joinBytes = (parts) => Uint8Array.from(parts.flatMap((p) => Array.from(p)));
const adbStream = (msgs) => joinBytes(msgs.map((m) => encodeMessage(m.command, m.arg0, m.arg1, m.data)));
const shellV2 = (id, data) => {
  const p = new Uint8Array(5 + data.length);
  p[0] = id;
  new DataView(p.buffer).setUint32(1, data.length, true);
  p.set(data, 5);
  return p;
};

const adb = {
  name: 'adb',
  seeds() {
    const { A_CNXN, A_AUTH, A_OKAY, A_WRTE, A_CLSE } = ADB;
    const banner = te.encode('device::ro.product.name=vetro;ro.product.model=Vetro;ro.product.device=vetro;features=shell_v2,cmd,stat_v2\0');
    const m = (command, arg0, arg1, data = new Uint8Array()) => ({ command, arg0, arg1, data });
    // The client opens three streams after the handshake: shell (local 1),
    // the line watcher (2) and the push (3).
    const talk = [
      m(A_OKAY, 101, 1),
      m(A_WRTE, 101, 1, joinBytes([shellV2(1, te.encode('hi\n')), shellV2(2, te.encode('warn\n')), shellV2(3, Uint8Array.of(0))])),
      m(A_CLSE, 101, 1),
      m(A_OKAY, 102, 2),
      m(A_WRTE, 102, 2, shellV2(1, te.encode('0\n1\n'))),
      m(A_OKAY, 103, 3),
      m(A_OKAY, 103, 3),
      m(A_OKAY, 103, 3),
      m(A_WRTE, 103, 3, te.encode('OKAY\0\0\0\0')),
      m(A_OKAY, 103, 3),
      m(A_CLSE, 103, 3),
    ];
    return [
      adbStream([m(A_CNXN, 0x01000001, 256 * 1024, banner), ...talk]),
      adbStream([m(A_AUTH, 1, 0, new Uint8Array(20).fill(7)), m(A_AUTH, 1, 0, new Uint8Array(20).fill(8)), m(A_CNXN, 0x01000001, 4096, banner), ...talk]),
      adbStream([m(A_CNXN, 0x01000001, 4096, te.encode('device::features=cmd\0')), m(A_OKAY, 7, 1), m(A_WRTE, 7, 1, te.encode('plain shell\n')), m(A_CLSE, 7, 1), m(A_OKAY, 8, 3), m(A_WRTE, 8, 3, te.encode('FAIL\x05\0\0\0nope!'))]),
    ];
  },
  mutate(b, r, other) {
    const msgs = r() < 0.6 ? adbMessages(b) : [];
    if (!msgs.length) return mutateBytes(b, r, other);
    const k = r.int(msgs.length);
    const x = msgs[k];
    switch (r.int(7)) {
      case 0:
        x.command = r.pick(Object.values(ADB).concat([0, 0xffffffff]));
        break;
      case 1:
        x.arg0 = r() < 0.5 ? r.pick(INTERESTING32) : r.pick([1, 2, 3, 101, 102, 103]);
        break;
      case 2:
        x.arg1 = r() < 0.5 ? r.pick(INTERESTING32) : r.pick([1, 2, 3, 4]);
        break;
      case 3:
        x.data = mutateBytes(x.data, r, other);
        break;
      case 4:
        msgs.splice(r.int(msgs.length + 1), 0, structuredClone(msgs[r.int(msgs.length)]));
        break;
      case 5:
        msgs.splice(k, 1);
        break;
      default:
        x.data = r.pick([new Uint8Array(r.int(600)).fill(r.int(256)), te.encode(`device::features=${r() < 0.5 ? 'shell_v2' : ''}\0`), shellV2(r.int(6), new Uint8Array(r.int(40))), te.encode('OKAY\xff\xff\xff\xff'), te.encode('FAIL\xff\xff\xff\x7f')]);
    }
    return adbStream(msgs);
  },
  async run(bytes) {
    adbKey ??= await AdbKey.generate();
    const sizes = rng(bytes.length * 2654435761);
    let at = 0;
    let closedAfter = 0;
    const t = {
      send: (m) => m.length,
      recv: () => {
        const n = Math.min(bytes.length - at, 1 + sizes.int(300));
        const out = bytes.subarray(at, at + n);
        at += n;
        return out;
      },
      state: () => (at >= bytes.length && ++closedAfter > 20 ? { state: 'Closed', reason: 'end' } : { state: 'Established', guestEof: false }),
    };
    const c = new AdbClient(t, { key: adbKey });
    const errors = [];
    const expect = (p) => p.catch((e) => {
      if (!/^adb[: ]/.test(String(e?.message))) errors.push(e);
    });
    const work = expect(c.connect().then(async () => {
      await Promise.all([
        expect(c.shell('echo hi')),
        expect(c.lines('getevent', () => {})),
        expect(c.push('/data/local/tmp/x', new Uint8Array(70_000).fill(1))),
      ]);
    }));
    let done = false;
    work.then(() => (done = true));
    for (let i = 0; i < 4000 && !done; i++) {
      // pump() never throws: its caller is the page's machine loop.
      try {
        c.pump();
      } catch (e) {
        throw new Error(`pump threw: ${e?.stack ?? e}`);
      }
      await new Promise((ok) => setImmediate(ok));
      if (c.lost) break;
    }
    if (errors.length) throw new Error(`a call failed with: ${errors[0]?.stack ?? errors[0]}`);
    return c.lost?.startsWith('protocol') ? 'lost: not adb' : done ? 'all calls ended' : c.banner ? 'connected' : 'no handshake';
  },
};

// ---- gateway lane -----------------------------------------------------------

/** Lane input ops: 0 binary message, 1 text, 2 the remote sends bytes, 3 the remote ends, 4 time passes. */
function laneOps(b) {
  const ops = [];
  let at = 0;
  while (at + 3 <= b.length) {
    const kind = b[at] % 5;
    const len = Math.min((b[at + 1] << 8) | b[at + 2], b.length - at - 3);
    ops.push({ kind, data: b.slice(at + 3, at + 3 + len) });
    at += 3 + len;
  }
  return ops;
}
const laneBytes = (ops) => joinBytes(ops.map((o) => [Uint8Array.of(o.kind, o.data.length >> 8, o.data.length & 0xff), o.data]).flat());

/** The fake resolver: an A record per name, public or private by the name. */
function fakeAnswer(q) {
  const out = Array.from(q);
  out[2] = 0x81;
  out[3] = 0x80;
  out[7] = 1;
  const blocked = q.length % 3 === 0;
  out.push(0xc0, 12, 0, 1, 0, 1, 0, 0, 0, 60, 0, 4, ...(blocked ? [10, 0, 0, 1] : [93, 184, 215, 14]));
  return Uint8Array.from(out);
}

const gateway = {
  name: 'gateway',
  seeds() {
    const bin = (b) => ({ kind: 0, data: b });
    const ok = [
      bin(relayEncode.connect(1, '93.184.215.14', 443)),
      { kind: 4, data: Uint8Array.of(0) },
      bin(relayEncode.data(1, te.encode('GET / HTTP/1.1\r\n\r\n'), false)),
      { kind: 2, data: Uint8Array.of(0, ...te.encode('HTTP/1.1 200 OK\r\n\r\n')) },
      bin(relayEncode.ack(1, 19, false)),
      bin(relayEncode.shutdown(1, false)),
      { kind: 3, data: Uint8Array.of(0) },
      bin(relayEncode.close(1, false, false)),
      { kind: 1, data: te.encode('{"type":"ping"}') },
    ];
    const names = [
      bin(relayEncode.connectName(2, 'example.com', 80)),
      bin(relayEncode.connectName(3, 'internal.example', 443)),
      bin(relayEncode.dns(4, buildQuery('example.com', 0x1234))),
      bin(relayEncode.dns(5, Uint8Array.from([0, 1, 1, 0, 0, 1, 0, 0, 0, 0, 0, 0, 3, 119, 119, 119, 0, 0, 28, 0, 1]))),
      bin(relayEncode.connect(6, '10.0.0.1', 80)),
      bin(relayEncode.connect(7, '93.184.215.14', 22)),
      { kind: 1, data: te.encode('not json') },
    ];
    return [laneBytes(ok), laneBytes(names)];
  },
  mutate(b, r, other) {
    const ops = r() < 0.6 ? laneOps(b) : [];
    if (!ops.length) return mutateBytes(b, r, other);
    const k = r.int(ops.length);
    switch (r.int(6)) {
      case 0: {
        const f = ops[k].data;
        if (ops[k].kind === 0 && f.length >= 5) {
          const d = Uint8Array.from(f);
          if (r() < 0.5) d[0] = r.pick(Object.values(OP));
          else new DataView(d.buffer).setUint32(1, r.pick([0, 1, 2, 3, 4, 0xffffffff]));
          ops[k].data = d;
        } else ops[k].data = mutateBytes(f, r, other);
        break;
      }
      case 1:
        ops.splice(r.int(ops.length + 1), 0, structuredClone(ops[r.int(ops.length)]));
        break;
      case 2:
        ops.splice(k, 1);
        break;
      case 3:
        ops[k].kind = r.int(5);
        break;
      case 4:
        ops.splice(r.int(ops.length + 1), 0, { kind: 0, data: r.pick([relayEncode.data(r.int(8), new Uint8Array(1 + r.int(20000)), false), relayEncode.ack(r.int(8), r.pick(INTERESTING32), false), relayEncode.connectName(r.int(8), 'a'.repeat(1 + r.int(300)), 443), relayEncode.dns(r.int(8), mutateBytes(buildQuery('example.com'), r, null))]) });
        break;
      default:
        ops[k].data = mutateBytes(ops[k].data, r, other);
    }
    return laneBytes(ops);
  },
  async run(bytes) {
    let now = 1_000_000;
    const sockets = [];
    const sent = [];
    let closed = null;
    let sentAfterClose = false;
    const l = new Lane({
      send: (d) => {
        if (closed) sentAfterClose = true;
        sent.push(d);
      },
      close: (code, reason) => (closed = { code, reason }),
      connect: () => {
        let ctrl;
        const s = {
          opened: Promise.resolve({}),
          readable: new ReadableStream({ start: (c) => (ctrl = c) }),
          writable: new WritableStream({ write: () => {} }),
          close() {},
          push: (b) => {
            try {
              ctrl.enqueue(b);
            } catch {}
          },
          end: () => {
            try {
              ctrl.close();
            } catch {}
          },
        };
        sockets.push(s);
        return s;
      },
      resolver: async (q) => fakeAnswer(q),
      ledger: new Ledger(undefined, { now: () => now }),
      laneConns: 4,
      now: () => now,
      log: () => {},
      tickMs: 0,
    });
    l.start();
    const pending = [];
    for (const op of laneOps(bytes).slice(0, 300)) {
      switch (op.kind) {
        case 0:
          pending.push(l.onMessage(op.data));
          break;
        case 1:
          pending.push(l.onMessage(new TextDecoder().decode(op.data)));
          break;
        case 2:
          sockets[(op.data[0] ?? 0) % Math.max(1, sockets.length)]?.push(op.data.slice(1));
          break;
        case 3:
          sockets[(op.data[0] ?? 0) % Math.max(1, sockets.length)]?.end();
          break;
        default:
          now += ((op.data[0] ?? 0) + 1) * 60_000;
          l.tick();
      }
      for (let i = 0; i < 3; i++) await new Promise((ok) => setImmediate(ok));
    }
    // onMessage's promise is dropped by the gateway (relay/src/node.mjs): a
    // rejection there is an unhandled rejection, which ends the process.
    const results = await Promise.allSettled(pending);
    const bad = results.find((x) => x.status === 'rejected');
    if (bad) throw new Error(`onMessage rejected: ${bad.reason?.stack ?? bad.reason}`);
    l.end('test');
    for (const d of sent) {
      if (typeof d === 'string') JSON.parse(d);
      else if (!decode(d)?.fromGateway) throw new Error(`the lane sent a frame it should not: ${Buffer.from(d).toString('hex').slice(0, 64)}`);
    }
    if (sentAfterClose) throw new Error('the lane sent after it closed');
    const kinds = new Set(sent.filter((d) => typeof d !== 'string').map((d) => decode(d)?.type));
    return closed?.reason === 'protocol' ? 'protocol end' : [...kinds].sort().join(',') || 'nothing sent';
  },
};

// ---- apk ----------------------------------------------------------------------

/** The files of a ZIP read leniently, for mutation: [[name, data, method]] (data inflated), or null. */
function apkFiles(b) {
  let entries;
  try {
    entries = zipEntries(b);
  } catch {
    return null;
  }
  const out = [];
  const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
  for (const [name, e] of entries) {
    if (e.local + 30 > b.length) return null;
    const start = e.local + 30 + v.getUint16(e.local + 26, true) + v.getUint16(e.local + 28, true);
    const raw = b.subarray(start, start + e.compressed);
    let data = raw;
    if (e.method === 8) {
      try {
        data = new Uint8Array(inflateRawSync(raw, { maxOutputLength: 1 << 20 }));
      } catch {
        data = raw;
      }
    }
    out.push([name, Uint8Array.from(data), e.method === 8 ? 8 : 0]);
  }
  return out;
}

/** The files back into a ZIP: deflated where the method says, the stated size right or not. */
function apkZip(files, r) {
  return makeZip(files.map(([name, data, method]) => {
    const body = method === 8 ? new Uint8Array(deflateRawSync(data)) : data;
    const size = r() < 0.85 ? data.length : r.pick([0, data.length - 1, data.length + 1, 2 * data.length, 0xffff, ZIP_READ_MAX, ZIP_READ_MAX + 1, 0xffffffff]);
    return [name, body, method, size >>> 0];
  }));
}

/** A change to an AXML or resource-table body that keeps its chunks' alignment. */
function mutateChunks(d, r, other) {
  if (d.length < 8 || r() < 0.3) return mutateBytes(d, r, other);
  const out = Uint8Array.from(d);
  const v = new DataView(out.buffer);
  for (let k = 1 + r.int(3); k > 0; k--) {
    const at = 2 * r.int(Math.floor((out.length - 4) / 2));
    const x = r.pick(INTERESTING32);
    if (r() < 0.5 && at % 4 === 0) v.setUint32(at, x >>> 0, true);
    else v.setUint16(at, x & 0xffff, true);
  }
  return out;
}

const PNG = Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0);
const WEBP = te.encode('RIFF\x04\x00\x00\x00WEBP');
const STR = 0x03;
const REF = 0x01;
const INT = 0x10;

/** A manifest with a launcher activity and `icon` as the application's icon attribute. */
const apkManifest = (icon) => makeAxml(['manifest', { package: [STR, 'it.vetro.fuzz'], versionCode: [INT, 3], versionName: [STR, '1.0'] }, [
  ['uses-sdk', { minSdkVersion: [INT, 24], targetSdkVersion: [INT, 35] }],
  ['application', { label: [STR, 'Fuzz'], ...(icon ? { icon } : {}) }, [
    ['activity', { name: [STR, '.Main'] }, [['intent-filter', {}, [['action', { name: [STR, 'android.intent.action.MAIN'] }], ['category', { name: [STR, 'android.intent.category.LAUNCHER'] }]]]]],
    ['activity-alias', { name: [STR, 'Other'] }],
  ]],
]]);

const apk = {
  name: 'apk',
  seeds() {
    const tocco = new Uint8Array(readFileSync(join(root, 'tests/web/testdata/tocco-manifest.axml')));
    const arsc = exampleArsc();
    const adaptive = makeAxml(['adaptive-icon', {}, [['background', { drawable: [0x1c, 0xff112233] }], ['foreground', { drawable: [REF, 0x7f010000] }]]]);
    const res = [['res/mdpi.png', PNG, 0], ['res/xxxhdpi.webp', WEBP, 0], ['res/hdpi.png', PNG, 8]];
    const zip = (files) => makeZip(files.map(([name, data, method]) => [name, method === 8 ? new Uint8Array(deflateRawSync(data)) : data, method, data.length]));
    return [
      zip([['classes.dex', te.encode('dex\n035\0'), 0], ['AndroidManifest.xml', tocco, 8], ['lib/arm64-v8a/libx.so', new Uint8Array(8), 8]]),
      zip([['AndroidManifest.xml', apkManifest([REF, 0x7f010000]), 8], ['resources.arsc', arsc, 0], ...res]),
      zip([['AndroidManifest.xml', apkManifest([REF, 0x7f010001]), 8], ['resources.arsc', arsc, 0], ['res/anydpi.xml', adaptive, 8], ...res]),
      zip([['AndroidManifest.xml', apkManifest([STR, 'res/mdpi.png']), 8], ['res/mdpi.png', PNG, 0]]),
      zip([['AndroidManifest.xml', apkManifest([REF, 0x7f020000]), 0], ['resources.arsc', cyclicArsc(3), 8], ['res/x.png', PNG, 0]]),
    ];
  },
  mutate(b, r, other) {
    const files = r() < 0.8 ? apkFiles(b) : null;
    if (!files?.length) return mutateBytes(b, r, other);
    const k = r.int(files.length);
    const f = files[k];
    switch (r.int(7)) {
      case 0:
      case 1:
      case 2:
        f[1] = mutateChunks(f[1], r, null);
        break;
      case 3:
        f[2] = f[2] === 8 ? 0 : 8;
        break;
      case 4:
        f[0] = r.pick(['AndroidManifest.xml', 'resources.arsc', 'res/mdpi.png', 'res/anydpi.xml', 'res/x.png', 'lib/x86/libx.so', f[0] + '/']);
        break;
      case 5:
        files.splice(r.int(files.length + 1), 0, structuredClone(files[r.int(files.length)]));
        break;
      default:
        files.splice(k, 1);
    }
    try {
      return apkZip(files, r);
    } catch {
      return mutateBytes(b, r, other);
    }
  },
  async run(bytes) {
    const t0 = performance.now();
    // Every reader either returns or refuses with an ApkError and a sentence.
    const refused = [];
    const call = async (what, f) => {
      try {
        return await f();
      } catch (e) {
        if (!(e instanceof ApkError) || !/^(not an APK|the APK)/.test(e.message) || /undefined|NaN/.test(e.message)) throw new Error(`${what}: not a refusal: ${e?.stack ?? e}`);
        refused.push(what);
        return null;
      }
    };
    const info = await call('apkInfo', () => apkInfo(bytes));
    if (info && (typeof info.package !== 'string' || !info.package || (info.launcher !== null && typeof info.launcher !== 'string'))) throw new Error(`apkInfo: ${JSON.stringify(info)}`);
    const icon = await call('apkIcon', () => apkIcon(bytes, info));
    if (icon && !(icon.bytes instanceof Uint8Array && (icon.type === 'image/svg+xml' || rasterType(icon.bytes) === icon.type))) throw new Error(`apkIcon: ${icon.type}`);
    const entries = await call('zipEntries', () => zipEntries(bytes));
    for (const [name, e] of [...(entries ?? [])].slice(0, 12)) {
      const data = await call(`zipRead ${name}`, () => zipRead(bytes, e));
      if (!data) continue;
      if (e.method === 8 && data.length !== e.size) throw new Error(`zipRead ${name}: ${data.length} bytes, stated ${e.size}`);
      if (data.length > Math.max(ZIP_READ_MAX, e.compressed)) throw new Error(`zipRead ${name}: ${data.length} bytes`);
      rasterType(data);
      await call(`parseAxml ${name}`, () => parseAxml(data));
      const table = await call(`parseArsc ${name}`, () => parseArsc(data));
      if (!table) continue;
      const ids = new Set([0x7f010000, 0x7f010001, 0x7f020000, 0x7f020001, typeof info?.icon === 'number' ? info.icon : 0]);
      for (const [pkg, types] of [...table.packages].slice(0, 4)) for (const [type, list] of [...types].slice(0, 8)) for (let i = 0; i < Math.min(4, list[0]?.entryCount ?? 0); i++) ids.add(((pkg << 24) | (type << 16) | i) >>> 0);
      for (const id of ids) {
        const work = { configs: 0 };
        const values = await call(`resolveResource ${id.toString(16)}`, () => resolveResource(table, id, work));
        if (work.configs > RESOLVE_BUDGET + 1 || (values && values.length > work.configs)) throw new Error(`resolveResource ${id.toString(16)}: ${values?.length} values, ${work.configs} configurations`);
      }
    }
    const ms = performance.now() - t0;
    if (ms > 2000) throw new Error(`slow: ${ms.toFixed(0)} ms for ${bytes.length} bytes`);
    return info ? (icon ? `info and icon (${icon.type})` : 'info') : refused[0]?.split(' ')[0] ?? 'nothing';
  },
};

// ---- Driver -----------------------------------------------------------------

const TARGETS = [phonefile, adb, gateway, apk];

let current = null;
const unhandled = [];
process.on('unhandledRejection', (e) => unhandled.push({ input: current, e }));

async function runOne(t, bytes) {
  current = bytes;
  let timer;
  let outcome;
  try {
    outcome = await Promise.race([t.run(bytes), new Promise((_, no) => (timer = setTimeout(() => no(new Error(`hang: more than ${PER_INPUT_MS} ms`)), PER_INPUT_MS)))]);
  } finally {
    clearTimeout(timer);
  }
  // Rejections nobody handled show up after a turn of the event loop.
  await new Promise((ok) => setImmediate(ok));
  const u = unhandled.splice(0);
  if (u.length) throw new Error(`unhandled rejection: ${u[0].e?.stack ?? u[0].e}`);
  return outcome;
}

async function campaign(t, { seed, timeMs, maxRuns, out }) {
  const r = rng(seed);
  const corpus = t.seeds();
  for (const s of corpus) await runOne(t, s);
  const t0 = Date.now();
  let runs = 0;
  const findings = [];
  const outcomes = new Map();
  while (runs < maxRuns && Date.now() - t0 < timeMs) {
    const base = r.pick(corpus);
    const input = t.mutate(base, r, r.pick(corpus));
    runs++;
    try {
      const o = await runOne(t, input);
      outcomes.set(o, (outcomes.get(o) ?? 0) + 1);
      // Keep inputs that the mutations made structurally new, bounded.
      if (corpus.length < 256 && r() < 0.05) corpus.push(input);
    } catch (e) {
      findings.push({ input, e });
      if (out) {
        mkdirSync(out, { recursive: true });
        writeFileSync(join(out, `${t.name}-${findings.length}.bin`), input);
      }
      console.log(`FINDING ${t.name} #${findings.length}: ${String(e?.message ?? e).split('\n')[0]}`);
      if (findings.length >= 20) break;
    }
  }
  return { runs, findings, outcomes, secs: (Date.now() - t0) / 1000 };
}

async function main() {
  const args = process.argv.slice(2);
  const opt = (k, d) => {
    const i = args.indexOf(`--${k}`);
    return i >= 0 ? args[i + 1] : d;
  };
  const names = args.filter((a, i) => !a.startsWith('--') && !args[i - 1]?.startsWith('--'));
  const targets = names.length ? TARGETS.filter((t) => names.includes(t.name)) : TARGETS;
  const timeS = Number(opt('time', 0));
  let failed = false;
  // The saved inputs (the minimal inputs of past findings), always.
  for (const t of targets) {
    const dir = join(REGRESSIONS, t.name);
    const files = existsSync(dir) ? readdirSync(dir).sort() : [];
    for (const f of files) {
      try {
        await runOne(t, new Uint8Array(readFileSync(join(dir, f))));
      } catch (e) {
        failed = true;
        console.log(`FAIL ${t.name} ${f}: ${e?.stack ?? e}`);
      }
    }
    console.log(`${t.name}: ${files.length} saved inputs replayed`);
  }
  for (const t of targets) {
    const seed = Number(opt('seed', timeS ? Date.now() % 2 ** 31 : 20261219));
    const res = await campaign(t, { seed, timeMs: timeS ? timeS * 1000 : 60_000, maxRuns: timeS ? Infinity : 300, out: opt('out', null) });
    console.log(`${t.name}: ${res.runs} inputs in ${res.secs.toFixed(1)} s (seed ${seed}), ${res.findings.length} findings`);
    const top = [...res.outcomes].sort((a, b) => b[1] - a[1]).slice(0, 8);
    console.log(`  outcomes: ${top.map(([o, n]) => `${o} ${n}`).join('; ')}`);
    if (res.findings.length) failed = true;
  }
  process.exit(failed ? 1 : 0);
}

await main();
