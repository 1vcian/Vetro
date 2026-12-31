import { appendFileSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { brotliCompressSync, gzipSync } from 'node:zlib';
import { closeChrome, findChrome, launch, openPage } from '../../tests/web/chrome.mjs';

function measure(bytes, names) {
  const modules = bytes.map(data => {
    const wasm = new WebAssembly.Module(Uint8Array.from(atob(data), c => c.charCodeAt(0)));
    const exports = new WebAssembly.Instance(wasm).exports;
    exports.__wasm_call_ctors?.();
    return exports;
  });
  const [rust, ...variants] = modules;
  for (let i = 0; i < 32768; i++) {
    for (let p = 0; p < 3; p++) {
      for (const m of variants) {
        if (rust.masks_run(i, 1, p) !== m.masks_run(i, 1, p)) throw Error('mask ' + i + '/' + p);
      }
    }
  }

  // Independent reference using unbounded integers, including signed overflow.
  let checked = 0;
  function verify(x, y, mode) {
    const width = mode & 2 ? 64 : 32;
    const a = BigInt.asUintN(width, x), b = BigInt.asUintN(width, y);
    const carry = BigInt(mode & 1);
    const sum = a + b + carry;
    const r = BigInt.asUintN(width, sum);
    const signed = BigInt.asIntN(width, a) + BigInt.asIntN(width, b) + carry;
    const s = BigInt.asIntN(width, r);
    const flags = (s < 0n ? 8n : 0n) | (r === 0n ? 4n : 0n) | (sum !== r ? 2n : 0n) | (s !== signed ? 1n : 0n);
    for (const m of modules) {
      if (BigInt.asUintN(64, m.masks_adc(x, y, mode, 0)) !== r || m.masks_adc(x, y, mode, 1) !== flags)
        throw Error([names[modules.indexOf(m)], x, y, mode, r, flags].join(' '));
    }
    checked++;
  }
  const edge = [0n, 1n, -1n, 0x7fffffffn, 0x80000000n, 0xffffffffn, 1n << 32n, (1n << 63n) - 1n, 1n << 63n];
  for (const x of edge) for (const y of edge) for (let mode = 0; mode < 4; mode++) verify(x, y, mode);
  let seed = 391n;
  const next = () => seed = BigInt.asUintN(64, seed * 6364136223846793005n + 1442695040888963407n);
  for (let i = 0; i < 50000; i++) verify(next(), next(), i & 3);

  const samples = {};
  for (const [name, run] of Object.entries({
    masks: (m, i) => m.masks_run(i, 4194304, 0) ^ m.masks_run(i, 4194304, 1),
    chain: (m, i) => m.masks_chain(BigInt(i + 1), 0x0123456789abcdefn, 8388608),
  })) {
    const times = samples[name] = Object.fromEntries(names.map(n => [n, []]));
    // Balance every position and predecessor across all three modules.
    const orders = [[0,1,2], [1,2,0], [2,0,1], [2,1,0], [0,2,1], [1,0,2]];
    for (let i = 0; i < 30; i++) {
      const results = [];
      for (const k of orders[i % orders.length]) {
        const start = performance.now();
        results[k] = run(modules[k], i);
        const ms = performance.now() - start;
        if (i >= 6) times[names[k]].push(ms);
      }
      if (results.some(v => v !== results[0])) throw Error(name + ' mismatch at ' + i);
    }
  }
  return { chrome: navigator.userAgent, masks: 32768, additions: checked, samples };
}

const median = values => {
  const a = [...values].sort((a, b) => a - b);
  return (a[a.length / 2 - 1] + a[a.length / 2]) / 2;
};
const sizes = {}, sessions = [];
const names = ['rust', 'baseline', 'blood'];
const modules = names.map(lang => {
  const bytes = readFileSync('target/blood/' + lang + '.wasm');
  sizes[lang] = {
    raw: bytes.length, gzip: gzipSync(bytes, { level: 9 }).length, brotli: brotliCompressSync(bytes).length,
  };
  return bytes.toString('base64');
});
for (let i = 0; i < 3; i++) {
  const dir = mkdtempSync(join(tmpdir(), 'vetro-blood-'));
  const { proc, cdp } = await launch(findChrome(), dir);
  try {
    const { page } = await openPage(cdp, 'about:blank');
    const result = await page.eval('(' + measure.toString() + ')(' + JSON.stringify(modules) + ',' + JSON.stringify(names) + ')', { ms: 120000 });
    console.log(JSON.stringify(result));
    sessions.push(result);
  } finally {
    await closeChrome(proc, cdp, dir);
  }
}
writeFileSync('target/blood/results.json', JSON.stringify({ sizes, sessions }, null, 2));
const rows = ['## ARM helpers in Chrome (single-threaded Wasm)', '',
  sessions[0].masks + ' mask encodings and ' + sessions[0].additions + ' additions checked per session.',
  '', '| Session | Workload | Rust (ms) | Baseline (ms) | Blood (ms) | Blood / Rust |',
  '|---|---|---:|---:|---:|---:|'];
for (const [i, session] of sessions.entries()) {
  for (const [name, times] of Object.entries(session.samples)) {
    const r = median(times.rust), b = median(times.blood);
    rows.push('| ' + [i + 1, name, r.toFixed(2), median(times.baseline).toFixed(2), b.toFixed(2), (b / r).toFixed(3)].join(' | ') + ' |');
  }
}
rows.push('', '| Bytes | Raw | gzip | Brotli |', '|---|---:|---:|---:|');
for (const [lang, size] of Object.entries(sizes)) rows.push('| ' + [lang, ...Object.values(size)].join(' | ') + ' |');
const report = rows.join('\n') + '\n';
console.log(report);
if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, report);
