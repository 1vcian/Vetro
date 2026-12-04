// Code cache probe (ADR 0077): compiles a module in one of several ways, times
// the first calls of its functions (lazy Liftoff, or cached TurboFan code),
// optionally heats them so V8 tiers them up.
const now = () => performance.now();
async function get(url, mode) {
  if (mode === 'stream') return WebAssembly.compileStreaming(fetch(url));
  if (mode === 'cachestorage') {
    const c = await caches.open('probe');
    let r = await c.match(url);
    if (!r) { await c.add(url); r = await c.match(url); }
    return WebAssembly.compileStreaming(r);
  }
  if (mode === 'bytes') {
    const b = await (await fetch(url)).arrayBuffer();
    return WebAssembly.compileStreaming(new Response(b, { headers: { 'Content-Type': 'application/wasm' } }));
  }
  if (mode === 'sync') return new WebAssembly.Module(await (await fetch(url)).arrayBuffer());
}
async function probe({ url, mode, heat, n, wait }) {
  const t0 = now();
  const m = await get(url, mode);
  const tc = now() - t0;
  const x = new WebAssembly.Instance(m, {}).exports;
  const pass = () => { const t = now(); let s = 0; for (let i = 0; i < n; i++) s += x['f' + i](7); return [now() - t, s]; };
  const [first] = pass();
  const [second] = pass();
  let heated = null;
  if (heat) {
    const t = now();
    for (let r = 0; r < heat; r++) pass();
    heated = { ms: now() - t };
    await new Promise((ok) => setTimeout(ok, 3000));
    heated.after = pass()[0];
    // Give V8 time to write the cache (2 s quiet timeout, then Chrome's write).
    await new Promise((ok) => setTimeout(ok, wait));
  }
  return { compile: tc, first, second, heated };
}
if (typeof window === 'undefined') self.onmessage = async (e) => self.postMessage(await probe(e.data).catch((err) => ({ error: String(err) })));
else window.probe = probe;
