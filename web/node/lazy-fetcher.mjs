// The background download of a lazily restored phone (ADR 0078) in a Worker
// of its own: in { url, shared, order, lens, inFlight } -> out
// { type: 'arrived', pieces }, then { type: 'done' } (web/node/lazy.mjs,
// fetchPieces). A browser module Worker; started from web/app/lazy-fetcher.mjs.

import { attachStore, fetchPieces } from './lazy.mjs';

self.onmessage = async ({ data: m }) => {
  const store = attachStore(m.shared, m.lens);
  try {
    await fetchPieces({ url: m.url, store, order: m.order, inFlight: m.inFlight ?? 3, onArrived: (pieces) => self.postMessage({ type: 'arrived', pieces }) });
    self.postMessage({ type: 'done' });
  } catch (e) {
    self.postMessage({ type: 'error', error: String(e?.stack ?? e) });
  }
};
