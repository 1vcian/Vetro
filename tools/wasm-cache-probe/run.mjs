// Chrome's WebAssembly code cache, measured (ADR 0077).
//   node tools/wasm-cache-probe/run.mjs [VARIANT,...]   (Chrome in VETRO_CHROME or the usual places)
// A variant is where-mode-size[-maxage|-wait0]: where worker|main, mode
// stream|cachestorage|bytes|sync, size small|mid|big. With VETRO_CHROME_STDOUT
// and VETRO_JS_FLAGS=--trace-wasm-compilation-times V8 says what it compiled.
// `-pages`: served as GitHub Pages serves the site (max-age=600, ETag, 304).
// PROBE_HEADFUL=1: a normal Chrome window instead of headless. PROBE_DIR:
// where the profiles go (kept; default /tmp, removed after each variant).
import { createServer } from 'node:http';
import { readFileSync, readdirSync, statSync, rmSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
const here = dirname(fileURLToPath(import.meta.url));
const { findChrome, launch, openPage } = await import(join(here, '../../tests/web/chrome.mjs'));

// --- a module of n functions, each a loop over `k` unrolled steps ----------
const leb = (v) => { const o = []; do { let b = v & 0x7f; v >>>= 7; if (v) b |= 0x80; o.push(b); } while (v); return o; };
const sleb = (v) => { const o = []; for (;;) { const b = v & 0x7f; v >>= 7; if ((v === 0 && !(b & 0x40)) || (v === -1 && b & 0x40)) { o.push(b); return o; } o.push(b | 0x80); } };
const str = (s) => [...leb(s.length), ...Buffer.from(s)];
const sec = (id, body) => [id, ...leb(body.length), ...body];
function makeModule(n, k, seed) {
  const types = sec(1, [1, 0x60, 1, 0x7f, 1, 0x7f]);
  const funcs = sec(3, [...leb(n), ...Array(n).fill(0)]);
  const ex = []; for (let i = 0; i < n; i++) ex.push(...str('f' + i), 0, ...leb(i));
  const exports = sec(7, [...leb(n), ...ex]);
  const bodies = [];
  for (let i = 0; i < n; i++) {
    // local 1: counter; x = param 0
    const b = [1, 1, 0x7f, 0x41, ...sleb(200), 0x21, 1, 0x03, 0x40];
    for (let j = 0; j < k; j++) {
      const c = ((i * 7919 + j * 104729 + seed) | 0) & 0xffff;
      b.push(0x20, 0, 0x41, ...sleb(c + 1), 0x6c, 0x41, ...sleb(c ^ 0x55), 0x6a, 0x20, 0, 0x41, 3, 0x76, 0x73, 0x21, 0);
    }
    b.push(0x20, 1, 0x41, 1, 0x6b, 0x22, 1, 0x0d, 0, 0x0b, 0x20, 0, 0x0b);
    bodies.push(...leb(b.length), ...b);
  }
  const code = sec(10, [...leb(n), ...bodies]);
  return Buffer.from([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0, ...types, ...funcs, ...exports, ...code]);
}
const mods = {
  small: makeModule(60, 30, 1), // ~100 kB: below 128 kB
  mid: makeModule(800, 30, 2), // ~1.3 MB
  big: makeModule(12000, 30, 3), // ~20 MB
};
for (const [k, v] of Object.entries(mods)) console.log(`module ${k}: ${v.length} bytes, ${k === 'small' ? 60 : k === 'mid' ? 800 : 12000} functions`);
const nOf = { small: 60, mid: 800, big: 12000 };

// --- server: index/worker, and the modules with chosen caching headers ------
const server = createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  if (u.pathname === '/' || u.pathname === '/index.html') { res.setHeader('Content-Type', 'text/html'); return res.end(readFileSync(join(here, 'index.html'))); }
  if (u.pathname === '/worker.js') { res.setHeader('Content-Type', 'text/javascript'); return res.end(readFileSync(join(here, 'worker.js'))); }
  const m = /^\/m\/(\w+)\.wasm$/.exec(u.pathname);
  if (!m) { res.statusCode = 404; return res.end(); }
  const body = mods[m[1]];
  const etag = '"' + createHash('sha1').update(body).digest('hex') + '"';
  res.setHeader('Content-Type', 'application/wasm');
  res.setHeader('ETag', etag);
  res.setHeader('Cache-Control', u.searchParams.get('cc') ?? 'no-cache');
  if (req.headers['if-none-match'] === etag) { res.statusCode = 304; return res.end(); }
  res.end(body);
});
await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
const base = `http://127.0.0.1:${server.address().port}`;

const dirSize = (d) => { if (!existsSync(d)) return 0; let s = 0; for (const e of readdirSync(d, { withFileTypes: true })) s += e.isDirectory() ? dirSize(join(d, e.name)) : statSync(join(d, e.name)).size; return s; };
const chrome = findChrome();
async function visit(profile, o) {
  const { proc, cdp } = await launch(chrome, profile, { headless: process.env.PROBE_HEADFUL !== '1' });
  const { page } = await openPage(cdp, base + '/');
  await new Promise((ok) => setTimeout(ok, 500));
  const r = await page.eval(`run(${JSON.stringify(o)})`);
  await cdp.send('Browser.close').catch(() => {});
  await new Promise((ok) => { proc.on('exit', ok); setTimeout(ok, 10000); });
  return r;
}
const f = (x) => (x == null ? '-' : x.toFixed(1));
const variants = (process.argv[2] ?? 'worker-stream-mid,main-stream-mid,worker-stream-small,worker-stream-big,worker-cachestorage-mid,worker-bytes-mid,worker-stream-mid-maxage,worker-stream-mid-wait0').split(',');
for (const v of variants) {
  const [where, mode, size, extra] = v.split('-');
  const profile = `${process.env.PROBE_DIR ?? '/tmp'}/aot-probe-${process.pid}-${v}${process.env.PROBE_HEADFUL === '1' ? '-headful' : ''}`;
  rmSync(profile, { recursive: true, force: true });
  const cc = extra === 'maxage' ? '?cc=' + encodeURIComponent('max-age=3600') : extra === 'pages' ? '?cc=' + encodeURIComponent('max-age=600') : '';
  const o = { url: `${base}/m/${size}.wasm${cc}`, mode, n: nOf[size], where, wait: extra === 'wait0' ? 0 : 8000 };
  const a = await visit(profile, { ...o, heat: 400 });
  const cache = dirSize(join(profile, 'Default/Code Cache/wasm'));
  const b = await visit(profile, { ...o, heat: 0 });
  const c = await visit(profile, { ...o, heat: 0 });
  console.log(`${v}: visit1 compile ${f(a.compile)} first ${f(a.first)} second ${f(a.second)} heated-pass ${f(a.heated?.after)} ms | code cache ${(cache / 1e6).toFixed(2)} MB | visit2 compile ${f(b.compile)} first ${f(b.first)} second ${f(b.second)} | visit3 first ${f(c.first)} second ${f(c.second)} ${a.error ?? b.error ?? ''}`);
  if (!process.env.PROBE_DIR) rmSync(profile, { recursive: true, force: true });
}
server.close();
process.exit(0);
