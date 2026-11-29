import { AdbClient } from './adb.mjs';

// Hold a single forwarded connection to this guest's adbd for one operation.
// The helper acknowledges precisely how many outgoing bytes its TCP queue accepted.
export async function withAdb(key, operation) {
  let lease = '';
  async function exchange(op, body) {
    const res = await fetch(new URL('adb/' + op, import.meta.url), {method: 'POST', headers: {Authorization: 'Bearer ' + key, 'X-Vetro-Lease': lease}, body});
    if (!res.ok) throw Error(res.status === 409 ? 'Another Android operation is active.' : 'The local Android connection is unavailable.');
    lease = res.headers.get('x-vetro-lease') || '';
    return new Uint8Array(await res.arrayBuffer());
  }
  await exchange('open');
  let pending = new Uint8Array(), incoming = new Uint8Array(), closed = false;
  const adb = new AdbClient({
    send(bytes) {
      if (pending.length) return 0;
      pending = bytes.slice(0, 32768);
      return pending.length;
    },
    recv() { const bytes = incoming; incoming = new Uint8Array(); return bytes; },
    state() { return {state: closed ? 'Closed' : 'Open'}; },
  });
  let done = false, result, error;
  const job = adb.connect().then(() => operation(adb)).then(v => { result = v; }, e => { error = e; }).finally(() => { done = true; });
  try {
    let lastActivity = performance.now();
    while (!done) {
      adb.pump();
      await Promise.resolve();
      if (done) break;
      const data = await exchange('poll', pending);
      const accepted = new DataView(data.buffer).getUint32(1);
      pending = pending.subarray(accepted);
      incoming = data.subarray(5);
      closed = data[0] === 0;
      if (incoming.length || accepted) lastActivity = performance.now();
      else if (performance.now() - lastActivity > 90000) throw Error('Android did not answer.');
      else await new Promise(r => setTimeout(r, 12));
    }
    await job;
    if (error) throw error;
    return result;
  } finally {
    await exchange('close').catch(() => {});
  }
}
