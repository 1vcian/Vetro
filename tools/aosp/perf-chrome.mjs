// Digest of `perf script -F comm,tid,time,ip,sym,dso` (perf record -a -g) of
// Chrome with --perf-basic-prof: where the machine's Worker spends its time,
// per window of WIN seconds, and the CPU of V8's thread pool.
//   sudo perf script -f -i perf.data -F comm,tid,time,ip,sym,dso | node tools/aosp/perf-chrome.mjs [WIN]
// (ADR 0077: Chrome started with VETRO_CHROME_ARGS=--no-sandbox and
// VETRO_JS_FLAGS=--perf-basic-prof, perf record -a -g -F 299).
import { createInterface } from 'node:readline';
const WIN = Number(process.argv[2] ?? 60);
let cur = null;
let t0 = null;
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
const threads = new Map(); // DedicatedWorker tid -> { wins, tot }
const pool = { wins: new Map(), n: 0, byLeaf: new Map() };
let all = 0;
const add = (m, k, v = 1) => m.set(k, (m.get(k) ?? 0) + v);
function done(s) {
  all++;
  t0 ??= s.t;
  const w = Math.floor((s.t - t0) / WIN);
  if (/^DedicatedWorker/.test(s.comm)) {
    if (!threads.has(s.tid)) threads.set(s.tid, { wins: new Map(), tot: new Map(), n: 0 });
    const T = threads.get(s.tid);
    if (!T.wins.has(w)) T.wins.set(w, { m: new Map(), n: 0 });
    const W = T.wins.get(w);
    const k = kind(s.frames);
    add(W.m, k); add(T.tot, k); W.n++; T.n++;
    for (const [name, f] of Object.entries(incl)) if (f(s.frames)) { add(W.m, name); add(T.tot, name); }
  } else if (/^ThreadPool/.test(s.comm)) {
    add(pool.wins, w); pool.n++;
    const named = s.frames.find(isMap);
    add(pool.byLeaf, named ? 'named:' + named.sym.slice(0, 60) : (s.frames[0]?.dso ?? '?').split('/').pop());
  }
}
const isMap = (f) => /perf-\d+\.map/.test(f.dso);
const isRust = (sym) => /_R[A-Za-z0-9_]{6,}|_ZN/.test(sym);
const jsEngine = (f) => isMap(f) && /jit-engine\.mjs/.test(f.sym);
function kind(fr) {
  const leaf = fr[0];
  if (!leaf) return 'none';
  if (isMap(leaf)) {
    const tier = /-liftoff/.test(leaf.sym) ? 'liftoff' : /-turbofan/.test(leaf.sym) ? 'turbofan' : null;
    if (tier) return `${tier}:${isRust(leaf.sym) ? 'vetro-wasm' : 'jit-region'}`;
    if (jsEngine(leaf)) return 'js:jit-engine';
    return 'js/builtin';
  }
  if (/kernel/.test(leaf.dso)) return 'kernel';
  const named = fr.find(isMap);
  if (!named) return 'native:no-named-frame';
  if (jsEngine(named)) return 'native:under-jit-engine (new Module/Instance, table)';
  if (/-(liftoff|turbofan)/.test(named.sym) && !isRust(named.sym)) return 'native:under-jit-region (lazy compile)';
  if (isRust(named.sym)) return 'native:under-vetro-wasm';
  return 'native:other';
}
const incl = { 'translate (ours, inclusive)': (fr) => fr.some((f) => /9translate/.test(f.sym)),
  'compile_pending (inclusive)': (fr) => fr.some((f) => /compile_pending/.test(f.sym)),
  'jit-engine JS (inclusive)': (fr) => fr.some(jsEngine),
  'interpreter step (inclusive)': (fr) => fr.some((f) => /step_system|3Cpu7execute/.test(f.sym)) };
for await (const line of rl) {
  if (!line.trim()) { if (cur) done(cur); cur = null; continue; }
  if (!/^\s/.test(line)) {
    const m = /^(.*?)\s+(\d+)\s+(?:\[\d+\]\s+)?(\d+\.\d+):/.exec(line);
    if (m) cur = { comm: m[1].trim(), tid: +m[2], t: +m[3], frames: [] };
    continue;
  }
  if (!cur) continue;
  const m = /^\s+[0-9a-f]+\s+(.*?)\s+\((.*)\)\s*$/.exec(line);
  if (m) cur.frames.push({ sym: m[1].replace(/\+0x[0-9a-f]+$/, ''), dso: m[2] });
}
if (cur) done(cur);
const [worker, T] = [...threads].sort((x, y) => y[1].n - x[1].n)[0];
const tot = { w: T.tot, n: T.n };
const wins = T.wins;
const pct = (a, b) => (100 * a / (b || 1)).toFixed(1).padStart(5);
const keys = [...tot.w.keys()].sort((a, b) => tot.w.get(b) - tot.w.get(a));
console.log(`samples ${all}, worker tid ${worker}: ${tot.n}, thread pool: ${pool.n}; other workers: ${[...threads].filter(([t]) => t !== worker).map(([t, x]) => `${t}:${x.n}`).join(' ')}`);
console.log('worker total:'); for (const k of keys) console.log(`  ${pct(tot.w.get(k), tot.n)}%  ${k}`);
console.log(`\nper ${WIN} s window (worker samples, pool samples; % of worker samples):`);
console.log(['win', 'worker', 'pool', ...keys.map((k) => k.slice(0, 18))].join('\t'));
for (const [w, W] of [...wins].sort((a, b) => a[0] - b[0])) console.log([w * WIN, W.n, pool.wins.get(w) ?? 0, ...keys.map((k) => pct(W.m.get(k) ?? 0, W.n))].join('\t'));
console.log('\npool by named frame / dso (top 12):');
for (const [k, v] of [...pool.byLeaf].sort((a, b) => b[1] - a[1]).slice(0, 12)) console.log(`  ${pct(v, pool.n)}% ${k}`);
