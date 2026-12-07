// The background download of a lazily restored phone (ADR 0078) in a Worker
// of its own: in { url, shared, order, lens, inFlight, sums, giver } -> out
// { type: 'arrived', pieces, how, stats }, then { type: 'done', stats }
// (web/node/lazy.mjs, fetchPieces). A browser module Worker; started from
// web/app/lazy-fetcher.mjs.
//
// `sums` (the pieces' SHA-256, from the module): each piece is checked here
// with WebCrypto before it enters the pool, and the module does not check it
// again. `giver` (threads build: the module, its shared memory, the RAM from
// `vetro_lazy_ram`, a stack and thread-local storage for this thread): this
// Worker instantiates the module on the shared memory and gives the pieces
// to the RAM itself, so the machine's Worker, which runs core 0 and the
// devices, only keeps them in the cache.

import { attachStore, fetchPieces, makeGiver } from './lazy.mjs';

self.onmessage = async ({ data: m }) => {
  const store = attachStore(m.shared, m.lens);
  const stats = { fetcherHashMs: 0, hashRefused: 0, fetcherGiven: 0, fetcherGiveMs: 0 };
  try {
    const give = m.giver ? makeGiver(m.giver, { url: m.url, store }, stats) : null;
    await fetchPieces({ url: m.url, store, order: m.order, inFlight: m.inFlight ?? 3, sums: m.sums ?? null, give, stats,
      onArrived: (pieces, how) => self.postMessage({ type: 'arrived', pieces, how, stats }) });
    self.postMessage({ type: 'done', stats });
  } catch (e) {
    self.postMessage({ type: 'error', error: String(e?.stack ?? e) });
  }
};
