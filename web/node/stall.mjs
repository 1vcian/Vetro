// Downloads that go quiet (ADR 0099). No Node API: it runs in the app's
// Worker and in Node (tests, tools).
//
// Chrome puts no limit on how long a response's headers or body may take: a
// connection whose other end went away without closing it leaves a fetch,
// or a `reader.read()`, pending for as long as the tab lives. A request
// guarded here is abandoned (its fetch aborted, the wait rejected with
// `stall: true`) when nothing arrives for STALL_MS; the clock restarts with
// every piece that arrives and does not run while the caller works between
// two reads, so a slow download that keeps moving is never cut.

/**
 * How long a request may receive nothing (no headers, no bytes of its body)
 * before it is abandoned: about 400 times the longest gap measured on the
 * CDN, at full speed and on a 20 Mbit/s line (ADR 0099).
 */
export const STALL_MS = 30_000;

/** The sentence for a stall of `ms` milliseconds. */
export const stallText = (ms = STALL_MS) => `nothing arrived for ${ms < 1000 ? `${ms} ms` : `${Math.round(ms / 1000)} s`}`;

/**
 * A guard for one request: pass `signal` to the fetch, and wrap each wait
 * for the network in `step(promise)` (the fetch, every `reader.read()`). A
 * step that takes longer than `ms` aborts `signal` and rejects with an
 * error carrying `stall: true` (even if the promise ignores the signal).
 * `outer`: a signal of the caller's, followed too. Call `done()` at the end.
 */
export function stallGuard(ms = STALL_MS, what = '') {
  const ctl = new AbortController();
  let timer = null;
  let fail;
  const tripped = new Promise((_, ko) => {
    fail = ko;
  });
  tripped.catch(() => {});
  return {
    signal: ctl.signal,
    async step(p) {
      clearTimeout(timer);
      timer = setTimeout(() => {
        const e = Object.assign(new Error(what ? `${what}: ${stallText(ms)}` : stallText(ms)), { stall: true });
        ctl.abort(e);
        fail(e);
      }, ms);
      try {
        return await Promise.race([p, tripped]);
      } finally {
        clearTimeout(timer);
      }
    },
    done() {
      clearTimeout(timer);
    },
  };
}

/** A signal that aborts when either does (`b` may be missing). */
export function bothSignals(a, b) {
  if (!b) return a;
  if (AbortSignal.any) return AbortSignal.any([a, b]);
  const ctl = new AbortController();
  for (const s of [a, b]) {
    if (s.aborted) ctl.abort(s.reason);
    else s.addEventListener('abort', () => ctl.abort(s.reason), { once: true });
  }
  return ctl.signal;
}

/**
 * The whole body of `res` as a Uint8Array, each read under `guard`
 * (stallGuard). A body that cannot be read in pieces is read whole, still
 * under the guard.
 */
export async function readBody(res, guard) {
  if (!res.body?.getReader) return new Uint8Array(await guard.step(res.arrayBuffer()));
  const reader = res.body.getReader();
  const parts = [];
  let n = 0;
  try {
    for (;;) {
      const { done, value } = await guard.step(reader.read());
      if (done) break;
      parts.push(value);
      n += value.length;
    }
  } catch (e) {
    reader.cancel().catch(() => {});
    throw e;
  }
  if (parts.length === 1) return parts[0];
  const out = new Uint8Array(n);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

/**
 * GET `url` with `init`, under a guard: { res, bytes } (the body read
 * whole), or a rejection (a stall carries `stall: true`). For the callers
 * that need the response before its body (status, headers), `fetchGuarded`
 * returns the guard too: read the body with `readBody(res, guard)`, then
 * `guard.done()`.
 */
export async function fetchGuarded(f, url, init = {}, { ms = STALL_MS, what = url } = {}) {
  const guard = stallGuard(ms, what);
  try {
    const res = await guard.step(f(url, { ...init, signal: bothSignals(guard.signal, init.signal) }));
    return { res, guard };
  } catch (e) {
    guard.done();
    throw e;
  }
}

/** GET `url` and read its whole body under one guard: { res, bytes }. */
export async function fetchBytes(f, url, init = {}, opts = {}) {
  const { res, guard } = await fetchGuarded(f, url, init, opts);
  try {
    return { res, bytes: await readBody(res, guard) };
  } finally {
    guard.done();
  }
}
