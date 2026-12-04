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
 * - A tablet (smallest width at least 600 dp): the taskbar's buttons, in
 *   every rotation.
 * - A phone: Launcher3 lays the buttons out for a phone held upright, and
 *   for a phone turned on its side as a bar along the side. A screen whose
 *   natural orientation is portrait gets them in every rotation; one that is
 *   naturally landscape (the light and default profiles, 533 dp) gets an
 *   empty bar at the bottom when not turned (the side layout in a bottom
 *   bar), and the buttons only when turned to portrait.
 * `width` x `height` is the physical screen, `density` the dpi the system
 * uses (the profile's, or a `wm density` override).
 */
export function systemNavBar(width, height, density, rotation) {
  const smallestDp = (Math.min(width, height) * 160) / density;
  if (smallestDp >= TABLET_MIN_DP) return true;
  if (height > width) return true;
  return normRotation(rotation) % 2 === 1;
}

/**
 * The empty system bar's height as a fraction of the shown screen's height
 * (48 dp at `density`), when the system leaves one empty (systemNavBar
 * false on a landscape phone screen not turned); 0 otherwise.
 */
export function navStrip(width, height, density, rotation) {
  if (systemNavBar(width, height, density, rotation) || height > width) return 0;
  return (48 * density) / 160 / height;
}

/**
 * The rotation in a line of the guest's rotation watcher (ROTATION_WATCH):
 * `rotation <n>`; null for anything else.
 */
export function parseRotationLine(line) {
  const m = /^rotation ([0-3])\s*$/.exec(line);
  return m ? Number(m[1]) : null;
}
