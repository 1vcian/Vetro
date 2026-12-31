import { appendFileSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { brotliCompressSync, gzipSync } from 'node:zlib';
import { closeChrome, findChrome, launch, openPage } from '../../../tests/web/chrome.mjs';

// Runs inside Chrome. Keep the fixture, independent checks and measurements together.
function measure(modules) {
  const pageSize = 4096, pages = 1024, blocks = 4096;
  const input = new Uint8Array(pageSize * pages);
  const outputSize = 2 * input.length + 4 * pages;
  let seed = 0x134c;
  const random = () => {
    seed ^= seed << 13;
    seed ^= seed >>> 17;
    seed ^= seed << 5;
    return seed >>> 24;
  };
  const pageAt = i => input.subarray(i * pageSize, (i + 1) * pageSize);
  for (let i = 0; i < pages; i++) {
    const p = pageAt(i);
    switch (i % 8) {
      case 0: case 1: break;
      case 2: p[4095] = 1; break;
      case 3: p.fill(127); break;
      case 4: for (let j = 0; j < p.length; j++) p[j] = j % 31; break;
      case 5: for (let j = 0; j < p.length; j += 64) p[j] = random(); break;
      case 6: for (let j = 0; j < p.length; j++) p[j] = random(); break;
      case 7: for (let j = 0; j < 1024; j++) p[j] = random(); break;
    }
  }
  const names = ['rust', 'blood'];
  const engines = names.map(name => {
    const bytes = Uint8Array.from(atob(modules[name]), c => c.charCodeAt(0));
    const m = new WebAssembly.Instance(new WebAssembly.Module(bytes)).exports;
    m.__wasm_call_ctors?.();
    const size = () => m.memory.buffer.byteLength;
    const initial = size();
    const rust = name === 'rust';
    const src = rust ? m.reserve(0, input.length) : m.blood_alloc(input.length, 16);
    const dst = rust ? m.reserve(1, outputSize) : m.blood_alloc(outputSize, 16);
    if (!src || !dst) throw Error('allocation failed');
    const allocated = size();
    return {
      initial, allocated, size,
      fill: data => new Uint8Array(m.memory.buffer, src, data.length).set(data),
      output: n => new Uint8Array(m.memory.buffer, dst, n),
      run: (mode, n) => rust ? m.pages_run(mode, n) : m.pages_run(mode, src, n, dst, outputSize),
    };
  });

  function equal(a, b, where) {
    if (a.length !== b.length) throw Error(where + ' length mismatch');
    for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) throw Error(where + ' byte ' + i);
  }

  function records(bytes, count, check) {
    let pos = 0;
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
    for (let i = 0; i < count; i++) {
      const n = view.getUint32(pos, true);
      pos += 4;
      if (!n || pos + n > bytes.length) throw Error('invalid record ' + i);
      check(bytes.subarray(pos, pos + n), i);
      pos += n;
    }
    if (pos !== bytes.length) throw Error('trailing bytes');
  }

  function decode(data, original, index) {
    const page = new Uint8Array(pageSize);
    let at = 0, pos = 0;
    const integer = () => {
      let v = 0;
      for (let shift = 0; shift <= 14 && pos < data.length; shift += 7) {
        const b = data[pos++];
        v |= (b & 127) << shift;
        if (!(b & 128)) return v;
      }
      throw Error('invalid page integer');
    };
    while (pos < data.length) {
      const t = integer(), len = (t >> 1) + (t & 1 ? 4 : 0);
      if (!len || at + len > pageSize) throw Error('bad run length');
      if (t & 1) {
        const d = integer();
        if (!d || d > at) throw Error('bad distance');
        for (let i = 0; i < len; i++) page[at + i] = page[at + i - d];
      } else {
        if (pos + len > data.length) throw Error('short literal');
        page.set(data.subarray(pos, pos + len), at);
        pos += len;
      }
      at += len;
    }
    if (at !== pageSize) throw Error('short page');
    equal(page, original.subarray(index * pageSize, (index + 1) * pageSize), 'snapshot page ' + index);
  }

  // Wrap one emitted instruction stream in a (i64) -> i64 module.
  const leb = n => n < 128 ? [n] : [(n & 127) | 128, ...leb(n >>> 7)];
  const instructions = new Uint8Array(blocks * 128);
  for (let i = 0; i < instructions.length; i++) instructions[i] = random();
  const immediates = new DataView(instructions.buffer);
  [-32768,-8193,-8192,-65,-64,-1,0,1,63,64,8191,8192,32767].forEach((v, i) => immediates.setInt16(i * 2, v, true));
  let executed = 0;
  function execute(code, index) {
    if (index % 32 !== 0) return;
    const section = [1, ...leb(1 + code.length), 0, ...code];
    const binary = new Uint8Array([0,97,115,109,1,0,0,0, 1,6,1,96,1,126,1,126,
      3,2,1,0, 7,5,1,1,102,0,0, 10,...leb(section.length),...section]);
    const f = new WebAssembly.Instance(new WebAssembly.Module(binary)).exports.f;
    for (const x of [0n, 123456n, 0x7fffffffffffffffn]) {
      let value = x;
      for (let i = 0; i < 128; i += 2) {
        const k = BigInt(immediates.getInt16(index * 128 + i, true));
        value = BigInt.asIntN(64, k < 0n ? value ^ k : value + k);
      }
      if (f(x) !== value) throw Error('JIT execution mismatch ' + index);
      executed++;
    }
  }

  const samples = {}, lengths = {};
  // Keep the original mixed corpus and JIT operands identical across runs.
  const dense = Uint8Array.from({ length: input.length }, random);
  const repeated = new Uint8Array(input.length);
  for (let i = 0; i < pages; i++) {
    // A different repeating pattern on each page with periods of 1..128.
    const period = 1 + (i % 128);
    for (let j = 0; j < pageSize; j++) repeated[i * pageSize + j] = dense[i * pageSize + j % period];
  }
  const empty = Uint8Array.from({ length: pages }, (_, i) => Number(!pageAt(i).some(Boolean)));
  const compact = new Uint8Array(pageSize * (pages - empty.reduce((a,b) => a+b, 0)));
  let cursor = 0;
  for (let i = 0; i < pages; i++) if (!empty[i]) {
    compact.set(pageAt(i), cursor);
    cursor += pageSize;
  }
  for (const [label, mode, data, repeats] of [
    ['zero scan', 0, input, 32], ['scan and copy', 3, input, 16],
    ['LZ compression', 1, input, 2], ['JIT emission', 2, instructions, 4],
    ['LZ repetitive', 1, repeated, 2], ['LZ random', 1, dense, 1],
  ]) {
    const times = samples[label] = { rust: [], blood: [] };
    const outputs = engines.map(e => {
      e.fill(data);
      return e.output(e.run(mode, data.length)).slice();
    });
    equal(outputs[0], outputs[1], label);
    const result = outputs[0];
    lengths[label] = result.length;
    if (mode === 0) equal(result, empty, label);
    if (mode === 3) equal(result, compact, label);
    if (mode === 1) records(result, pages, (bytes, i) => decode(bytes, data, i));
    if (mode === 2) records(result, blocks, execute);
    for (let i = 0; i < 24; i++) {
      for (const k of [i % 2, 1 - i % 2]) {
        const e = engines[k];
        let n = 0;
        const t = performance.now();
        for (let j = 0; j < repeats; j++) n += e.run(mode, data.length);
        const ms = (performance.now() - t) / repeats;
        if (n !== result.length * repeats) throw Error(label + ' changed size');
        if (i >= 4) times[names[k]].push(ms);
      }
    }
    for (const e of engines) equal(e.output(result.length), result, 'after ' + label);
  }
  if (executed !== 384) throw Error('missing JIT executions');
  const memory = engines.map(e => ({ initial: e.initial, allocated: e.allocated, final: e.size() }));
  return { chrome: navigator.userAgent, pages, blocks, executed, lengths, memory, samples };
}

const sizes = {}, modules = {}, sessions = [];
for (const name of ['rust', 'blood']) {
  const bytes = readFileSync('target/blood/pages-' + name + '.wasm');
  sizes[name] = [bytes.length, gzipSync(bytes, { level: 9 }).length, brotliCompressSync(bytes).length];
  modules[name] = bytes.toString('base64');
}
const rows = ['## Snapshot pages and JIT emission', '', '| Session | Workload | Rust ms | Blood ms | Blood / Rust |',
  '|---|---|---:|---:|---:|'];
function median(values) {
  const a = [...values].sort((a,b) => a - b);
  return (a[9] + a[10]) / 2;
}
for (let i = 0; i < 3; i++) {
  const profile = mkdtempSync(join(tmpdir(), 'vetro-pages-'));
  const { proc, cdp } = await launch(findChrome(), profile);
  try {
    const { page } = await openPage(cdp, 'about:blank');
    const session = await page.eval('(' + measure.toString() + ')(' + JSON.stringify(modules) + ')', { ms: 180000 });
    sessions.push(session);
    for (const [label, measurements] of Object.entries(session.samples)) {
      const rust = median(measurements.rust), blood = median(measurements.blood);
      rows.push('| ' + [i + 1, label, rust.toFixed(3), blood.toFixed(3), (blood / rust).toFixed(3)].join(' | ') + ' |');
    }
  } finally {
    await closeChrome(proc, cdp, profile);
  }
}
writeFileSync('target/blood/pages.json', JSON.stringify({ sizes, sessions }, null, 2));
rows.push('', '| Bytes | Raw | gzip | Brotli |', '|---|---:|---:|---:|');
for (const [name, values] of Object.entries(sizes)) rows.push('| ' + [name, ...values].join(' | ') + ' |');
rows.push('', 'Linear memory in bytes (first session, after all tests): Rust ' + sessions[0].memory[0].final +
  ', Blood ' + sessions[0].memory[1].final + '.', '');
const report = rows.join('\n');
console.log(report);
if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, report);
