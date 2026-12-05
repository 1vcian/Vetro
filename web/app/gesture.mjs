// A gesture's shape in guest time (M4, the quick tap and the first swipe of
// 2026-12-05). The page sends each pointer event to the Worker with its real
// time (`t`, ms); the Worker applies the inputs between slices of execution.
// When the guest is behind the real clock (a slow host, the seconds after a
// restore), or the Worker was busy for a while (a disk read, a long slice),
// the events of one gesture are applied close together, or all at the same
// instruction: Android then sees a 300 ms swipe as a few ms long, or with
// every event at one timestamp (no velocity).
//
// GesturePace keeps the intervals: within a gesture (from the first contact
// or button down to the last up) an event is applied only once the guest has
// run, since the gesture's previous event, at least the real time that
// separated them on the page (less a tolerance). A guest that keeps up with
// the real clock has already run that long when the event arrives, so
// nothing waits. Events are still applied, and recorded for replay, at an
// instruction of the guest; only which one changes.

/** The pointer inputs whose timing is a gesture's. */
const POINTER = new Set(['touch', 'abs', 'button']);
/** Shortfall of guest time (ms) that is not worth a wait. */
export const GESTURE_TOLERANCE_MS = 1;

export class GesturePace {
  constructor() {
    /** Contacts and buttons down: 't<slot>' / 'b<code>'. */
    this.down = new Set();
    /** The gesture's last applied event: { t: page ms, g: guest ms }, or null between gestures. */
    this.last = null;
  }

  /**
   * Guest ms that `msg` must still wait before it is applied (0: now), with
   * the guest at `guestMs`. Only inside a gesture, and only for inputs that
   * carry the page's time.
   */
  wait(msg, guestMs) {
    if (this.last === null || msg.t === undefined || !POINTER.has(msg.type) || this.down.size === 0) return 0;
    const need = msg.t - this.last.t;
    const short = need - (guestMs - this.last.g);
    return short > GESTURE_TOLERANCE_MS ? short : 0;
  }

  /** `msg` was applied with the guest at `guestMs`. */
  applied(msg, guestMs) {
    if (!POINTER.has(msg.type)) return;
    if (msg.type === 'touch') {
      if (msg.down) this.down.add(`t${msg.slot}`);
      else this.down.delete(`t${msg.slot}`);
    } else if (msg.type === 'button') {
      if (msg.down) this.down.add(`b${msg.code}`);
      else this.down.delete(`b${msg.code}`);
    }
    this.last = this.down.size === 0 || msg.t === undefined ? null : { t: msg.t, g: guestMs };
  }

  /** Forget the gesture (a restore, a replay). */
  reset() {
    this.down.clear();
    this.last = null;
  }
}
