// Experimental background saver only. The VM, JIT, file format and reader
// stay in Rust. Blood gets a private copy of one full-sized page at a time.
import { instantiate } from './vetro.mjs';

const PAGE = 4096;

export async function pageCodec(bytes) {
  const { instance } = await WebAssembly.instantiate(bytes);
  const x = instance.exports;
  x.__wasm_call_ctors?.();
  const src = x.blood_alloc(PAGE, 16) >>> 0;
  const dst = x.blood_alloc(PAGE, 16) >>> 0;
  const table = x.blood_alloc(PAGE * 4, 16) >>> 0;
  if (!src || !dst || !table || typeof x.pages_lz !== 'function') throw new Error('Blood LZ unavailable');
  let base = 1;
  let disabled = false;
  let compressed = 0, raw = 0, fallback = 0;

  function reject() {
    disabled = true;
    compressed--;
    fallback++;
  }

  return {
    reject,
    reset() { compressed = raw = fallback = 0; },
    stats() { return { compressed, raw, fallback, disabled }; },
    encode(input, output) {
      if (!disabled) {
        try {
          if (base > 0xffffffff - PAGE) base = 1;
          if (base === 1) new Uint32Array(x.memory.buffer, table, PAGE).fill(0);
          new Uint8Array(x.memory.buffer, src, PAGE).set(input);
          const n = x.pages_lz(src, PAGE, dst, PAGE, table, PAGE, base) >>> 0;
          base += PAGE + 1;
          if (n === PAGE) {
            raw++;
            return n;
          }
          if (n > 0 && n < PAGE) {
            // The allocator can grow Wasm memory during pages_lz.
            output.set(new Uint8Array(x.memory.buffer, dst, n));
            compressed++;
            return n;
          }
        } catch {
          // A trap leaves the instance unusable. Never retry it on user data.
        }
        disabled = true;
      }
      fallback++;
      return 0;
    },
  };
}

export async function loadSaver() {
  const signal = AbortSignal.timeout(30000);
  const load = async name => {
    const response = await fetch(new URL('../wasm/' + name, import.meta.url), { signal });
    if (!response.ok) throw new Error(name + ' HTTP ' + response.status);
    return response.arrayBuffer();
  };
  const [wasm, bytes] = await Promise.all([load('vetro_blood_saver.wasm'), load('blood_lz.wasm')]);
  const codec = await pageCodec(bytes);
  const { exports } = await instantiate(wasm, { codec });
  return { exports, codec };
}
