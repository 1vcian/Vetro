// Mouse wheel and trackpad scrolling on a touchscreen guest (main.mjs): the
// wheel's motion becomes a short drag of one contact. No DOM: unit-tested in
// tests/web/unit.mjs.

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
