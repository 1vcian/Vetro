// The machine's RAM right after a reload (ADR 0107): the page before this
// one may still hold its memory in the same renderer, so the RAM is asked for
// again for a while before the page is told, in words, that it cannot be had.
//
// It comes after ADR 0112's wait (opfs-wait.mjs): the files come free when
// the old page's Workers end, their memory only when the browser collects it.
// The two waits have a limit each; the time spent here is given back to the
// files' one (`files.extend`), so that waiting for memory never makes a file
// that is still open elsewhere look like a phone that cannot be read.

/** How long a new machine waits for its RAM, and how often it asks. */
export const RAM_WAIT_MS = 20_000;
export const RAM_RETRY_MS = 1000;

/**
 * `make()`, tried again while it throws an error with code 'Memory', every
 * `retryMs` for `ms`; then an error with code 'MachineMemory'. Any other error
 * is thrown at once. `status(text)`: what is happening. `files`: the start's
 * wait for the saved files (`waitForFiles`), or null.
 */
export async function waitForRam(make, { ms = RAM_WAIT_MS, retryMs = RAM_RETRY_MS, status = () => {}, files = null } = {}) {
  const t0 = performance.now();
  for (let n = 1; ; n++) {
    try {
      const made = make();
      if (n > 1) {
        const waited = performance.now() - t0;
        files?.extend(waited);
        status(`the phone's memory was had after ${n} tries, ${(waited / 1000).toFixed(1)} s`);
      }
      return made;
    } catch (e) {
      if (e.code !== 'Memory') throw e;
      const waited = performance.now() - t0;
      if (waited >= ms) {
        status(`no memory for the phone after ${n} tries in ${(waited / 1000).toFixed(1)} s: ${e.message}`);
        throw Object.assign(new Error(e.message), { code: 'MachineMemory' });
      }
      if (n === 1) status(`waiting for the browser to give back the memory of the page before this one (${e.message})`);
      await new Promise((ok) => setTimeout(ok, retryMs));
    }
  }
}
