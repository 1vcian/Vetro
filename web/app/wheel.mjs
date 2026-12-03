// Mouse wheel and trackpad scrolling on a touchscreen guest (main.mjs, and the
// local Android of Vetro Connect): the wheel's motion becomes a short drag of
// one contact. No DOM: unit-tested in tests/web/unit.mjs.

/**
 * How far (fraction of the screen) the wheel must have moved before the
 * contact goes down. Android's touch slop is 8 dp (12 px at 240 dpi, about
 * 1.3 % of a 960-pixel screen): a contact that goes down and up within it is
 * a tap. A trackpad sends motion a pixel or two at a time, so the first
 * events are only added up; below this the motion never touches the screen
 * and cannot press what is under the pointer.
 */
export const WHEEL_START = 0.025;

/** The longest step of the contact per frame (fraction of the screen). */
export const WHEEL_STEP = 0.04;

/** Pixels per unit of a WheelEvent's delta, by its deltaMode, for a screen of `size` pixels. */
export function wheelScale(deltaMode, size) {
  return deltaMode === 2 ? size : deltaMode === 1 ? 16 : 1;
}

/** Whether wheel motion added up to (dx, dy) (fractions of the screen) is a drag yet. */
export function wheelBeginsDrag(dx, dy) {
  return Math.hypot(dx, dy) >= WHEEL_START;
}

/**
 * One frame of the contact from `from` towards `to`, at most `max`: the last
 * step lands exactly on `to`, so the drag ends (comparing positions after
 * floating-point steps could otherwise miss forever and keep the contact
 * down).
 */
export function stepToward(from, to, max = WHEEL_STEP) {
  const d = to - from;
  return Math.abs(d) <= max ? to : from + Math.sign(d) * max;
}

/** The contact stays this far (fraction of the screen) from its edges, away from Android's edge gestures. */
const clamp = (n) => Math.max(0.08, Math.min(0.92, n));

/**
 * A WheelEvent's motion as the contact's motion, in fractions of a screen of
 * `width` x `height` pixels: the content follows the wheel, so the finger
 * moves the other way.
 */
export function wheelMotion(e, width, height) {
  return [(-e.deltaX * wheelScale(e.deltaMode, width)) / width, (-e.deltaY * wheelScale(e.deltaMode, height)) / height];
}

const FRAMES = { now: () => performance.now(), frame: (f) => requestAnimationFrame(f), cancel: (id) => cancelAnimationFrame(id) };

/**
 * The wheel's contact, shared by the phone in the browser (main.mjs) and the
 * local Android of Vetro Connect (relay/py/vetro_connect/viewer/display.js,
 * which Connect serves this file to as app/wheel.mjs). `contact` says what a
 * finger does, positions in fractions of the screen: `down(x, y)` (false: no
 * contact can go down now), `move(x, y)`, `up()`. `clock` is
 * performance.now and requestAnimationFrame (tests pass their own).
 *
 * `wheel(dx, dy, x, y)` is one WheelEvent: its motion (wheelMotion) and the
 * pointer's position. The motion is added up until it is a drag
 * (wheelBeginsDrag; a pause of 300 ms starts over), then the contact goes
 * down under the pointer and follows the motion in bounded steps, one per
 * frame (a page-sized wheel tick must be a drag, not a single jump from down
 * to up that Android can batch into a tap). It lifts 150 ms after the last
 * motion once it has arrived, or at the screen's edge before a long trackpad
 * scroll continues. `end()` lifts it at once (a real pointer press, a blur:
 * no stuck finger).
 */
export function wheelDrag({ down, move, up }, clock = FRAMES) {
  let touch = null;
  let pending = null;
  function end() {
    pending = null;
    if (!touch) return;
    clock.cancel(touch.frame);
    touch = null;
    up();
  }
  function step(now) {
    if (!touch) return;
    touch.x = stepToward(touch.x, touch.targetX);
    touch.y = stepToward(touch.y, touch.targetY);
    move(touch.x, touch.y);
    if (now - touch.last > 150 && touch.x === touch.targetX && touch.y === touch.targetY) end();
    else touch.frame = clock.frame(step);
  }
  function wheel(dx, dy, x, y) {
    if (!dx && !dy) return;
    if (touch && ((dy < 0 && touch.y < 0.09) || (dy > 0 && touch.y > 0.91))) end();
    if (touch) {
      touch.targetX = clamp(touch.targetX + dx);
      touch.targetY = clamp(touch.targetY + dy);
      touch.last = clock.now();
      return;
    }
    const now = clock.now();
    if (!pending || now - pending.t > 300) pending = { x: clamp(x), y: clamp(y), dx: 0, dy: 0, t: now };
    pending.dx += dx;
    pending.dy += dy;
    pending.t = now;
    if (!wheelBeginsDrag(pending.dx, pending.dy)) return;
    const start = pending;
    if (down(start.x, start.y) === false) return;
    pending = null;
    touch = { x: start.x, y: start.y, targetX: clamp(start.x + start.dx), targetY: clamp(start.y + start.dy), last: now, frame: 0 };
    touch.frame = clock.frame(step);
  }
  return {
    wheel,
    end,
    /** Whether the wheel's contact is down. */
    get active() {
      return touch !== null;
    },
  };
}
