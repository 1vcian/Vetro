// Feed exactly the same deferred stream to the production and experimental
// assemblers, including pieces that end in the middle of a guest page.
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { pageCodec } from '../../../web/node/blood-saver.mjs';
import { MemFile } from '../../../web/node/persist.mjs';
import { instantiate, Machine, SnapshotAssembler } from '../../../web/node/vetro.mjs';

const wasm = readFileSync('target/wasm32-unknown-unknown/release/vetro_wasm.wasm');
const hybrid = readFileSync('target/blood/vetro_blood_saver.wasm');
const blood = readFileSync('target/blood/blood_lz.wasm');
const machine = new Machine((await instantiate(wasm)).exports, { ramSize: 16n << 20n, devices: 0 });
const ram = 0x40000000;
const bytes = new Uint8Array(8 << 20);
let seed = 391;
for (let i = 0; i < bytes.length; i += 4096) {
  const page = bytes.subarray(i, i + 4096);
  switch ((i / 4096) % 4) {
    case 0: break;
    case 1: page.fill(42); break;
    case 2: new DataView(page.buffer, i, 4).setUint32(0, i); break;
    case 3:
      for (let j = 0; j < page.length; j++) {
        seed ^= seed << 13;
        seed ^= seed >>> 17;
        seed ^= seed << 5;
        page[j] = seed & 255;
      }
  }
}
assert(machine.loadRaw(ram, bytes));
const reference = machine.snapshotSave();
assert(reference.length);
const plan = machine.snapshotBackground();
const pieces = [];
for (;;) {
  const chunk = machine.snapshotPump(275891);
  if (!chunk) break;
  pieces.push(chunk);
}
function assemble(x) {
  const file = new MemFile();
  const asm = new SnapshotAssembler(x, plan, file);
  try {
    const start = performance.now();
    for (const piece of pieces) asm.push(piece);
    const size = asm.finish();
    const ms = performance.now() - start;
    assert.equal(size, reference.length);
    assert.equal(Buffer.compare(file.bytes(), reference), 0, 'different snapshot bytes');
    return { ms, file };
  } finally {
    asm.free();
  }
}

const rust = (await instantiate(wasm)).exports;
const codec = await pageCodec(blood);
const candidate = (await instantiate(hybrid, { codec })).exports;
const samples = { rust: [], hybrid: [] };
let saved;
for (let i = 0; i < 10; i++) {
  codec.reset();
  for (const key of i % 2 ? ['rust', 'hybrid'] : ['hybrid', 'rust']) {
    const { ms, file } = assemble(key === 'rust' ? rust : candidate);
    if (i >= 2) samples[key].push(ms);
    if (key === 'hybrid') saved = file.bytes();
  }
  const stats = codec.stats();
  assert(stats.compressed > 0 && stats.raw > 0 && !stats.disabled && !stats.fallback, JSON.stringify(stats));
}
assert(machine.loadRaw(ram, new Uint8Array(bytes.length)));
machine.snapshotRestore(saved);
assert.equal(Buffer.compare(machine.readPhys(ram, bytes.length), bytes), 0);
machine.free();

// A syntactically valid but wrong page must not enter the stored snapshot.
const faulty = await pageCodec(blood);
const encode = faulty.encode;
faulty.encode = (input, output) => {
  const n = encode(input, output);
  if (n > 1 && n < 4096) output[1] ^= 1;
  return n;
};
assemble((await instantiate(hybrid, { codec: faulty })).exports);
assert(faulty.stats().disabled && faulty.stats().fallback > 0);
const result = { bytes: saved.length, pieces: pieces.length, samples, codec: codec.stats(), fault: faulty.stats() };
console.log(JSON.stringify(result));
writeFileSync('target/blood/hybrid.json', JSON.stringify(result, null, 2));
