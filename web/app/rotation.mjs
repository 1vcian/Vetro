// The guest display's rotation on the page (?rotate=1, ADR 0081). No DOM:
// unit-tested in tests/web/unit.mjs.
//
// The scanout never changes size: when Android turns its display (a
// portrait-only app on the landscape screen, or the reverse), the system
// composes the turned content into the same physical buffer, so the frame
// arrives sideways. The page turns the canvas instead, so the content is
// upright, and maps every pointer position on the turned canvas back to the
// physical screen the touchscreen (virtio-input) is calibrated for. The
// guest's own input stack then applies the display's rotation to the touch,
// as on a real phone turned in the hand.
//
// `rotation` is Android's Surface.ROTATION_* (0..3), as Display.getRotation()
// defines it: the angle the system turned its drawing clockwise on the
// physical screen, the opposite of the turn of a real phone in the hand
// (ROTATION_90: the phone turned a quarter counterclockwise). The page turns
// the canvas as the hand would: counterclockwise by 90 * rotation degrees,
// CSS rotate(-90deg * rotation).

/** A valid rotation (0..3) or 0. */
export function normRotation(r) {
  const n = Number(r);
  return Number.isInteger(n) && n >= 0 && n <= 3 ? n : 0;
}

/** The CSS angle (degrees) that shows a frame of the display in `rotation` upright. */
export function turnDegrees(rotation) {
  return [0, 270, 180, 90][normRotation(rotation)];
}

/**
 * The size of the screen as the visitor sees it: the frame's `width` x
 * `height`, swapped when the display is turned a quarter.
 */
export function shownSize(width, height, rotation) {
  return normRotation(rotation) % 2 ? [height, width] : [width, height];
}

/**
 * A position on the screen as shown, (u, v) in fractions of the shown box
 * (0 at its left and top), as a position on the physical screen (fractions
 * of the frame), the touchscreen's coordinates.
 */
export function toPhysical(u, v, rotation) {
  switch (normRotation(rotation)) {
    case 1: return [1 - v, u];
    case 2: return [1 - u, 1 - v];
    case 3: return [v, 1 - u];
    default: return [u, v];
  }
}

/** The inverse of toPhysical: where a physical position is shown. */
export function toShown(x, y, rotation) {
  switch (normRotation(rotation)) {
    case 1: return [y, 1 - x];
    case 2: return [1 - x, 1 - y];
    case 3: return [1 - y, x];
    default: return [x, y];
  }
}

/**
 * What the page draws around a frame of `width` x `height` with the display
 * in `rotation`: the shown aspect ratio, its orientation, the canvas's turn
 * (degrees, '' for none) and whether the system draws its own navigation
 * bar on that screen (`systemBar`, see systemNavBar), which decides whether
 * the page shows its Back, Home and Recents.
 */
export function screenLayout(width, height, rotation, { systemBar = null } = {}) {
  const [w, h] = shownSize(width, height, rotation);
  const orientation = w > h ? 'landscape' : 'portrait';
  const deg = turnDegrees(rotation);
  return {
    width: w,
    height: h,
    ratio: w / h,
    orientation,
    turn: deg ? String(deg) : '',
    pageKeys: systemBar === null ? orientation === 'landscape' : !systemBar,
  };
}

/** Android's smallest width (dp) from which a screen is a tablet (Launcher3's and SystemUI's TABLET_MIN_DPS). */
export const TABLET_MIN_DP = 600;

/**
 * Whether the system draws its own Back, Home and Recents on the screen
 * (ADR 0081, measured on image fc198d7): the image's navigation goes
 * through Launcher3's taskbar (three buttons; the taskbar/navbar
 * unification is on and read-only in this build).
 * - A tablet (smallest width at least 600 dp): the taskbar's buttons.
 * - A phone whose natural orientation is portrait (phone-light, phone,
 *   small-phone): the buttons, at the bottom upright and along the side
 *   when turned.
 * - A phone whose natural orientation is landscape (light and default,
 *   533 dp): the bar is there (54 pixels on light) but empty, in every
 *   rotation: Launcher3 lays the buttons out by the shown orientation and
 *   the bar's window by the rotation, which disagree on such a screen. An
 *   image with Launcher3 patched (`landscapeKeys`,
 *   docs/adr/0081-launcher3-landscape-keys.patch) draws them.
 * `width` x `height` is the physical screen, `density` the dpi the system
 * uses (the profile's). The rotation does not change the answer today; it
 * is part of the rule so a later image can.
 */
// eslint-disable-next-line no-unused-vars
export function systemNavBar(width, height, density, rotation, { landscapeKeys = false } = {}) {
  const smallestDp = (Math.min(width, height) * 160) / density;
  return smallestDp >= TABLET_MIN_DP || height > width || landscapeKeys;
}

/**
 * The rotation in a line of the guest's rotation source: the watcher's
 * `rotation <n>` (ROTATION_WATCH), or WindowManager's own text log of the
 * default display (`Display id=0 rotation changed to <n> from <m>, ...`,
 * WM_DEBUG_ORIENTATION, DisplayRotation.updateRotationUnchecked); null for
 * anything else (another display, another line).
 */
export function parseRotationLine(line) {
  const m = /^rotation ([0-3])\s*$/.exec(line) ?? /\bDisplay id=0 rotation changed to ([0-3]) from [0-3]\b/.exec(line);
  return m ? Number(m[1]) : null;
}
