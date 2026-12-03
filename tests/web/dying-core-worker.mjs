// A core Worker that dies after `ready` (tests/web/litmus.mjs, ADR 0042):
// the real web/node/core-worker.mjs, plus an uncaught error some time after
// its core started, as a crash of the Worker would be. Node only.

import '../../web/node/core-worker.mjs';
import { parentPort } from 'node:worker_threads';

/** Milliseconds after the start message at which the Worker dies. */
const DIE_MS = 300;

parentPort.on('message', (m) => {
  if (m?.type !== 'ping' && m?.core) {
    setTimeout(() => {
      throw new Error('test: the core Worker dies');
    }, DIE_MS);
  }
});
