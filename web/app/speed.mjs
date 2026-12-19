// The guest CPU speed chosen by the page (ADR 0051, ADR 0103): one window's
// decision, a pure function for the Worker's loop (web/app/worker.mjs) and
// the unit tests.
//
// The speed is how many instructions per core make 10 ns of guest time. At 1
// (the reference machine's 100 MHz) a host that can run more than 100 M
// instructions per second waits for real time while the guest still has
// work. The Worker measures what the host really executes (the clock's steps
// without the idle time it skips, over the time spent in Machine.run) in
// windows of SPEED_WINDOW_MS, and the speed becomes the power of two that
// covers SPEED_FILL of it, per core that shares guest time: the guest's clock
// then allows what the host can do, and guest time stays between about half
// of real time and real time while the guest works. A window with little
// work (SPEED_MIN_STEPS, SPEED_MIN_MS) says nothing and changes nothing; going
// up is at once, going down after SPEED_PATIENCE windows that agree.
//
// With the cores in parallel (ADR 0103) the same quantities hold: the clock is
// every running core's steps weighted by `cores / running`, core 0's run lasts
// until the clock reaches the end of its quantum (the other cores stop at that
// horizon), and the cores sharing guest time are all of them. One condition
// for every core count: no raise while guest time in the window is under
// SPEED_BEHIND of the wall time (the guest is behind real time by more than a
// factor of two): raising the speed would put it further behind.

export const SPEED_WINDOW_MS = 1000;
export const SPEED_FILL = 0.85;
export const SPEED_MIN_STEPS = 20_000_000;
export const SPEED_MIN_MS = 150;
export const SPEED_PATIENCE = 2;
export const SPEED_MAX = 16;
export const SPEED_BEHIND = 0.5;
/** Most windows the page waits after refused changes (`speedBackoff`). */
export const SPEED_BACKOFF_MAX = 16;
/** Instructions per millisecond of guest time per core at speed 1 (10 ns each). */
export const SPEED_STEPS_PER_MS = 100_000;

/**
 * One window's decision.
 * @param {object} w
 * @param {number} w.speed the speed now
 * @param {number} w.ran clock steps the host ran in the window (without the idle jumps)
 * @param {number} w.runMs ms the Worker spent in Machine.run in the window
 * @param {number} w.timeCores the cores guest time is shared by (`vetro_time_cores`)
 * @param {number} w.guestMs guest time that passed in the window (ms)
 * @param {number} w.wallMs the window's real time the guest could use (ms,
 *   without the host's waits, times the page's pace)
 * @param {number} w.lower windows in a row that wanted a lower speed
 * @returns {{ speed: number, lower: number }} the speed wanted, and the count
 */
export function nextSpeed({ speed, ran, runMs, timeCores, guestMs, wallMs, lower }) {
  if (!(ran >= SPEED_MIN_STEPS && runMs >= SPEED_MIN_MS)) return { speed, lower };
  const fits = (SPEED_FILL * ran) / runMs / (SPEED_STEPS_PER_MS * Math.max(1, timeCores || 1));
  let target = Math.min(SPEED_MAX, 2 ** Math.max(0, Math.ceil(Math.log2(fits))));
  if (target > speed && wallMs > 0 && guestMs < SPEED_BEHIND * wallMs) target = speed;
  if (target > speed) return { speed: target, lower: 0 };
  if (target < speed) {
    lower += 1;
    return lower >= SPEED_PATIENCE ? { speed: target, lower: 0 } : { speed, lower };
  }
  return { speed, lower: 0 };
}

/**
 * Windows to skip after `refused` changes refused in a row (ADR 0103): with
 * the cores in parallel a change is refused when a core does not pause
 * within ~50 ms (its thread descheduled, a long compilation), and each
 * attempt holds core 0's thread, and the cores that did pause, for that
 * long. 1, 2, 4… windows, at most SPEED_BACKOFF_MAX; 0 after a change made.
 */
export function speedBackoff(refused) {
  return refused > 0 ? Math.min(SPEED_BACKOFF_MAX, 2 ** (refused - 1)) : 0;
}
