// The saver Worker (ADR 0046) started `?rounds=N` times with the app's own
// `startSaver` while this Worker allocates, as the machine's Worker does, so
// that its collector runs between `new Worker` and `ready` (ADR 0111). A
// browser module Worker, served in the app's folder by browser-matrix.mjs.
// Posts { round } at each start, then { ends, messages }: how many rounds
// ended 'ready', 'null' (refused), 'collected' (a FinalizationRegistry saw
// the Worker go) or 'silent' (10 s without either).

import { startSaver } from '../node/background-save.mjs';

const rounds = Number(new URLSearchParams(self.location.search).get('rounds') ?? 30);
const module = await WebAssembly.compile(await (await fetch('../wasm/vetro_wasm_threads.wasm')).arrayBuffer());
const gone = new Set();
const registry = new FinalizationRegistry((k) => gone.add(k));
const ch = new MessageChannel();
let turn = null;
ch.port1.onmessage = () => turn();
const yieldNow = () => new Promise((ok) => {
  turn = ok;
  ch.port2.postMessage(0);
});
const ends = {};
const messages = [];
for (let k = 0; k < rounds; k++) {
  postMessage({ round: k });
  class Seen extends Worker {
    constructor(...a) {
      super(...a);
      registry.register(this, k);
    }
  }
  let end = null;
  let worker = null;
  startSaver(new URL('./save-worker.mjs', import.meta.url), {
    module, dir: 'vetro-matrix-saver', Worker: Seen,
    onReply: (m) => messages.push(JSON.stringify(m).slice(0, 200)),
    onFail: (t) => messages.push(t),
  }).then((w) => {
    worker = w;
    end = w ? 'ready' : 'null';
  });
  const t0 = performance.now();
  while (!end) {
    for (let i = 0; i < 4; i++) new ArrayBuffer(8 << 20);
    await yieldNow();
    if (gone.has(k)) end = 'collected';
    else if (performance.now() - t0 > 10_000) end = 'silent';
  }
  worker?.terminate();
  ends[end] = (ends[end] ?? 0) + 1;
}
postMessage({ ends, messages: messages.slice(0, 5) });
