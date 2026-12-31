// The saver Worker (M6, ADR 0046), started by the machine's Worker: it turns
// the raw stream of a deferred save into the snapshot file in OPFS (our LZ, in
// its own vetro-wasm instance), off the machine's thread. Protocol in
// web/node/background-save.mjs.
//
// First message: `init` { module } (the compiled vetro-wasm module, shared by
// the machine's Worker), answered with `ready` or `error`.

import { instantiate } from '../node/vetro.mjs';
import { PhoneStore } from '../node/phonestore.mjs';
import { holdFiles, SAVER_LOCK, waitForFiles } from '../node/opfs-wait.mjs';
import { SaveJob } from '../node/background-save.mjs';

let job = null;
let start = null;

onmessage = (e) => {
  const msg = e.data;
  if (msg.type === 'init') {
    start = (async () => {
      // ADR 0112: held while this Worker lives, so that the next page's
      // machine does not read a snapshot this one is still putting in place.
      const files = waitForFiles();
      if (!(await holdFiles(SAVER_LOCK, { shared: true }))) throw new Error('another page still writes the saved phone');
      files.end();
      let hybrid;
      if (new URL(import.meta.url).searchParams.get('bloodsave') === '1') {
        try {
          const { loadSaver } = await import('../node/blood-saver.mjs');
          hybrid = await loadSaver();
        } catch (e) {
          console.warn('Blood saver unavailable, using Rust', e);
        }
      }
      const { exports, codec } = hybrid ?? await instantiate(msg.module);
      job = new SaveJob(exports, await PhoneStore.opfs(msg.dir), (reply, transfer = []) => {
        if (codec && reply.type === 'done') reply.blood = codec.stats();
        postMessage(reply, transfer);
      }, codec);
    })().then(
      () => postMessage({ type: 'ready' }),
      (err) => postMessage({ type: 'error', message: `saver: ${err.message ?? err}` }),
    );
    return;
  }
  start.then(() => job?.handle(msg));
};
