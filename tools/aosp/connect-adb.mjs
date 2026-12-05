// adb to the phone that Vetro Connect runs, from Node: the same exchange as
// Connect's viewer (relay/py/vetro_connect/viewer/install.js) over
// /machine/adb/open, poll and close, with web/node/adb.mjs as the client.
// Connect takes these calls only from its own origin with the key, and one
// lease at a time (409 while the page holds one): `withConnectAdb` waits
// for the lease up to `waitMs`.

import { AdbClient } from '../../web/node/adb.mjs';

const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));

/** Runs `operation(adb)` on Connect at `gateway` (http://127.0.0.1:<port>) with `key`. */
export async function withConnectAdb(gateway, key, operation, { waitMs = 60_000 } = {}) {
  let lease = '';
  async function exchange(op, body) {
    const res = await fetch(`${gateway}/machine/adb/${op}`, {
      method: 'POST', body,
      headers: { Authorization: `Bearer ${key}`, 'X-Vetro-Lease': lease, Origin: gateway },
    });
    if (!res.ok) throw Object.assign(new Error(`adb ${op}: HTTP ${res.status}`), { status: res.status });
    lease = res.headers.get('x-vetro-lease') || '';
    return new Uint8Array(await res.arrayBuffer());
  }
  const until = Date.now() + waitMs;
  for (;;) {
    try {
      await exchange('open');
      break;
    } catch (e) {
      if (![409, 503].includes(e.status) || Date.now() > until) throw e;
      await sleep(500);
    }
  }
  let pending = new Uint8Array();
  let incoming = new Uint8Array();
  let closed = false;
  const adb = new AdbClient({
    send(bytes) {
      if (pending.length) return 0;
      pending = bytes.slice(0, 32768);
      return pending.length;
    },
    recv() { const b = incoming; incoming = new Uint8Array(); return b; },
    state() { return { state: closed ? 'Closed' : 'Open' }; },
  });
  let done = false;
  let result;
  let error;
  adb.connect().then(() => operation(adb)).then((v) => { result = v; }, (e) => { error = e; }).finally(() => { done = true; });
  try {
    let lastActivity = Date.now();
    while (!done) {
      adb.pump();
      await Promise.resolve();
      if (done) break;
      const data = await exchange('poll', pending);
      const accepted = new DataView(data.buffer, data.byteOffset).getUint32(1);
      pending = pending.subarray(accepted);
      incoming = data.subarray(5);
      closed = data[0] === 0;
      if (incoming.length || accepted) lastActivity = Date.now();
      else if (Date.now() - lastActivity > 90_000) throw new Error('Android did not answer');
      else await sleep(12);
    }
    if (error) throw error;
    return result;
  } finally {
    await exchange('close').catch(() => {});
  }
}

/** A shell command's stdout through Connect ('' when adb is not there yet). */
export async function connectShell(gateway, key, cmd, opts) {
  const r = await withConnectAdb(gateway, key, (adb) => adb.shell(cmd), opts);
  return r.stdout ?? '';
}
