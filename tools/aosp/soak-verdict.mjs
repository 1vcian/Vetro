// Pass/fail verdict rules for the first-release soak checks (docs/PLAN.md):
// B5 (several catalog installs in a row with 4 cores, no stall) and
// B7 (a 30-minute session where every tap is answered and the clock keeps moving).
// Unit-tested in tests/web/unit.mjs.

/**
 * Judges B5 (`tools/aosp/soak-installs.mjs`): every planned install finished,
 * opened with its package focused, left the phone running (`stopped` null),
 * and the guest clock advanced strictly at every step.
 */
export function installsVerdict(steps, { expected, minCores = 1 } = {}) {
  const reasons = [];
  if (!Array.isArray(steps) || steps.length === 0) {
    return { ok: false, reasons: ['no install steps recorded'] };
  }
  if (expected != null && steps.length !== expected) {
    reasons.push(`completed ${steps.length} of ${expected} installs`);
  }
  let prevGuestSecs = null;
  for (let i = 0; i < steps.length; i++) {
    const s = steps[i];
    const tag = `step ${i + 1} (${s.app ?? '?'} round ${s.round ?? '?'})`;
    if (s.error) reasons.push(`${tag}: ${s.error}`);
    if (s.stopped) reasons.push(`${tag}: machine stopped (${s.stopped.reason ?? 'stopped'})`);
    if (!s.installed) reasons.push(`${tag}: install did not finish`);
    if (!s.opened) reasons.push(`${tag}: app did not open in front (${s.focus ?? 'no focus'})`);
    if (typeof s.guestSecs !== 'number' || !Number.isFinite(s.guestSecs)) {
      reasons.push(`${tag}: missing guest clock`);
    } else if (prevGuestSecs !== null && !(s.guestSecs > prevGuestSecs)) {
      reasons.push(`${tag}: guest clock stalled (${s.guestSecs} <= ${prevGuestSecs})`);
    } else {
      prevGuestSecs = s.guestSecs;
    }
    if (minCores > 1 && (s.parallelCores ?? 0) < minCores) {
      reasons.push(`${tag}: parallelCores ${s.parallelCores ?? 0} < ${minCores}`);
    }
  }
  return { ok: reasons.length === 0, reasons };
}

/**
 * Judges B7 (`tools/aosp/soak-session.mjs`): the session lasted at least
 * `minDurationS`, every periodic tap was recorded and answered, `adb` kept
 * answering, the machine never stopped, and the guest clock strictly advanced
 * between every consecutive tick.
 */
export function sessionVerdict(ticks, { minDurationS = 0, minCores = 1 } = {}) {
  const reasons = [];
  if (!Array.isArray(ticks) || ticks.length < 2) {
    return { ok: false, reasons: ['fewer than two session ticks recorded'] };
  }
  const spanS = (ticks[ticks.length - 1].atS ?? 0) - (ticks[0].atS ?? 0);
  if (minDurationS > 0 && spanS < minDurationS) {
    reasons.push(`session lasted ${spanS.toFixed(1)} s, below ${minDurationS} s`);
  }
  let prevGuestSecs = null;
  for (let i = 0; i < ticks.length; i++) {
    const t = ticks[i];
    const tag = `tick ${i + 1} (${(t.atS ?? 0).toFixed(1)} s)`;
    if (t.error) reasons.push(`${tag}: ${t.error}`);
    if (t.stopped) reasons.push(`${tag}: machine stopped (${t.stopped.reason ?? 'stopped'})`);
    if (!t.adbOk) reasons.push(`${tag}: adb did not answer`);
    if (i > 0 && !t.tapAnswered) reasons.push(`${tag}: tap was not answered`);
    if (typeof t.guestSecs !== 'number' || !Number.isFinite(t.guestSecs)) {
      reasons.push(`${tag}: missing guest clock`);
    } else if (prevGuestSecs !== null && !(t.guestSecs > prevGuestSecs)) {
      reasons.push(`${tag}: guest clock stalled (${t.guestSecs} <= ${prevGuestSecs})`);
    } else {
      prevGuestSecs = t.guestSecs;
    }
    if (minCores > 1 && (t.parallelCores ?? 0) < minCores) {
      reasons.push(`${tag}: parallelCores ${t.parallelCores ?? 0} < ${minCores}`);
    }
  }
  return { ok: reasons.length === 0, reasons, spanS };
}
