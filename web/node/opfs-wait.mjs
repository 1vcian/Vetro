// The saved files (OPFS) of a page that is still going away (ADR 0112).
//
// The page's machine lock (`vetro-machine`, web/app/launch.mjs) comes free
// with the page's document; the document's Workers end on their own, and one
// that is inside a long step (a restore, a slice of the machine whose memory
// is still arriving, a save) keeps its files open until that step ends or the
// browser stops it. A sync access handle is exclusive, so the next page found
// them "open elsewhere" and went on without the saved phone.
//
// Two things, both only for a start:
//   - `holdFiles(name)`: a Web Lock that a Worker holds for as long as it
//     lives. The next page's machine Worker waits for it before it opens or
//     reads anything, so it never looks at a save another Worker is still
//     putting in place;
//   - `openSync(fh)`: a sync access handle, waited for while the file is
//     still open elsewhere (the lock and the handles of a Worker that ends
//     come free separately).
//
// The wait has one limit for the whole start (FILES_WAIT_MS from
// `waitForFiles`); outside a start `openSync` does not wait at all. Nothing
// here takes a file from anybody: the browser keeps handles exclusive.

/** Held by a page's machine Worker, and by its saver Worker. */
export const FILES_LOCK = 'vetro-files';
export const SAVER_LOCK = 'vetro-files-saver';

/** How long a start waits, in all, for files a page before it still holds. */
export const FILES_WAIT_MS = 15_000;
/** A wait shorter than this is not said. */
const SAY_AFTER_MS = 300;
const RETRY_MS = 20;

export const FILES_WAIT_STATUS = "waiting for this site's previous page to let go of the saved phone";

/** The start in progress: until when it waits, and what it has waited. */
let start = null;

/** True if `e` says that a file is open elsewhere. */
export const heldElsewhere = (e) => e?.name === 'NoModificationAllowedError';

const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));

/**
 * From now on `openSync` and `holdFiles` wait, `ms` in all. `onWait()`:
 * called once, when the wait is long enough to be said. Returns `{ waitedMs,
 * extend(ms), end() }`: the wait so far, a later limit (the start waited
 * `ms` for something else, ADR 0107), and the end of the start.
 */
export function waitForFiles({ ms = FILES_WAIT_MS, onWait = () => {} } = {}) {
  const s = { until: performance.now() + ms, waitedMs: 0, onWait, said: false, extend: (more) => { s.until += more; }, end: () => { if (start === s) start = null; } };
  start = s;
  return s;
}

/** Runs `waiting` (a promise of a wait) noting its time in the start `s`. */
async function timed(s, waiting) {
  const t0 = performance.now();
  const say = setTimeout(() => {
    if (s.said) return;
    s.said = true;
    s.onWait();
  }, SAY_AFTER_MS);
  try {
    return await waiting;
  } finally {
    clearTimeout(say);
    s.waitedMs += performance.now() - t0;
  }
}

/** `fh.createSyncAccessHandle()`, waiting (in a start) while the file is open elsewhere. */
export async function openSync(fh) {
  try {
    return await fh.createSyncAccessHandle();
  } catch (e) {
    const s = start;
    if (!s || !heldElsewhere(e)) throw e;
    return timed(s, (async () => {
      for (let last = e; ;) {
        if (performance.now() >= s.until) throw last;
        await sleep(RETRY_MS);
        try {
          return await fh.createSyncAccessHandle();
        } catch (x) {
          if (!heldElsewhere(x)) throw x;
          last = x;
        }
      }
    })());
  }
}

/**
 * Takes the Web Lock `name` for as long as this Worker lives. True once it
 * is held (or where there are no Web Locks), false if another Worker still
 * had it at the end of the start's wait. `keep` false: let go at once (only
 * to know that nobody has it); `shared`: held together with others that
 * share it (the savers of one page).
 */
export async function holdFiles(name, { locks = globalThis.navigator?.locks, keep = true, shared = false } = {}) {
  if (!locks?.request) return true;
  const s = start;
  const stop = new AbortController();
  const limit = s ? setTimeout(() => stop.abort(), Math.max(0, s.until - performance.now())) : null;
  const got = new Promise((ok) => {
    Promise.resolve().then(() => locks.request(name, { mode: shared ? 'shared' : 'exclusive', signal: stop.signal }, () => {
      ok(true);
      return keep ? new Promise(() => {}) : undefined;
    })).catch((e) => ok(e?.name !== 'AbortError'));
  });
  try {
    return await (s ? timed(s, got) : got);
  } finally {
    clearTimeout(limit);
  }
}
