// When an app start is over on the screen (tools/aosp/art-probe.mjs).
//
// The screen is sampled every 100 ms as a grid of colours. The first large
// change is often SystemUI's splash screen (its starting window), drawn long
// before the app's own first frame, and it stays still for seconds: a rule
// that stops at the first still moment measures the splash. This one waits
// until the launch command returned (`am start -W`: the launch reported done)
// and the screen stayed still `stillMs`; the result is the LAST change before
// that stillness (the app's content), with the first change kept apart.

/** Fraction of grid cells that differ between two samples (1 if not comparable). */
export const gridDiff = (a, b) => (a && b && a.length === b.length ? a.reduce((n, v, i) => n + (v !== b[i]), 0) / a.length : 1);

export class Settle {
  /**
   * `before`: the grid before the press; `minChange`: fraction of the grid
   * that must differ from it to count as the screen having changed; `stillMs`:
   * how long the screen must then stay still; `moveMin`: fraction between
   * consecutive samples that counts as a movement.
   */
  constructor(before, { minChange = 0.3, stillMs = 5000, moveMin = 0.002 } = {}) {
    Object.assign(this, { before, minChange, stillMs, moveMin });
    this.last = before;
    this.lastChange = 0;
    this.changedMs = null;
    this.settledMs = null;
    this.changes = [];
  }

  /**
   * One sample at `t` ms after the press; `actDone`: the launch command
   * returned. True when the start is over (then `settledMs` is set).
   */
  sample(t, sig, actDone) {
    if (gridDiff(sig, this.last) > this.moveMin) {
      this.lastChange = t;
      if (this.changes.length < 200) this.changes.push(t);
    }
    if (this.changedMs === null && gridDiff(sig, this.before) > this.minChange) this.changedMs = t;
    this.last = sig;
    if (this.changedMs !== null && actDone && t - this.lastChange >= this.stillMs) {
      this.settledMs = this.lastChange;
      return true;
    }
    return false;
  }
}
