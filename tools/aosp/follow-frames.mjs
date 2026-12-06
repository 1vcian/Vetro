// Following the screen frame by frame during a timed action
// (tools/aosp/live-path.mjs): the page's frame counter is looked at every
// `pollMs` (no canvas access), and the canvas is read only after a new frame
// was drawn, its change timed at that frame's time on the page's clock.
// Reading the whole canvas on a timer competes with the guest's cores for
// host threads (a read-back each time) and times a change when the sample
// sees it, not when the frame came.

/** The page's frame counter, the time of its last frame and now (the page's clock, ms). */
export const FRAME = '(() => { const p = window.vetroState.perf; return { n: p.frames, t: p.frameLog.at(-1)?.t ?? null, now: performance.now() }; })()';

/** Share of grid cells that differ between two screen signatures (1 if not comparable). */
export const diff = (a, b) => (a && b && a.length === b.length ? a.reduce((n, v, i) => n + (v !== b[i]), 0) / a.length : 1);

/**
 * Follows the screen from `f0` (FRAME read just before the action) until it
 * has changed by more than `minChange` from `before` and stayed still for
 * `stillMs`, and `until()` (if given) held, or `limitMs` of wall time.
 * `frame()` reads FRAME, `sig()` the screen's signature, `until()` a canvas
 * condition, `sleep(ms)` waits, `wall()` is the wall clock (ms). Times are
 * ms after `f0.now` on the page's clock. Returns { changed, settled, done,
 * frames, reads }.
 */
export async function followFrames({ f0, before, frame, sig, until = null, sleep, wall, minChange = 0.02, stillMs = 2000, limitMs = 90_000, pollMs = 100 }) {
  const t0 = wall();
  let changed = null;
  let settled = null;
  let done = null;
  let last = before;
  let lastChange = 0;
  let seen = f0.n;
  let reads = 0;
  let first = true;
  for (;;) {
    await sleep(pollMs);
    const f = await frame();
    const now = f.now - f0.now;
    if (f.n !== seen) {
      seen = f.n;
      const at = Math.max(0, Math.round((f.t ?? f.now) - f0.now));
      const s = await sig();
      reads++;
      if (diff(s, last) > 0.002) lastChange = at;
      if (changed === null && diff(s, before) > minChange) changed = at;
      last = s;
      if (until && done === null && (await until())) done = at;
    } else if (first && until && (await until())) {
      // Already true before any new frame (the screen was there already).
      done = Math.round(now);
    }
    first = false;
    if (changed !== null && now - lastChange >= stillMs && (!until || done !== null)) {
      settled = lastChange;
      break;
    }
    if (wall() - t0 > limitMs) break;
  }
  return { changed, settled, done, frames: seen - f0.n, reads };
}
