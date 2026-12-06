// The guest display's rotation on the page (ADR 0081: on by default,
// `?rotate=0` turns it off). No DOM: unit-tested in tests/web/unit.mjs.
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
 *   docs/adr/0081-launcher3-landscape-keys.patch) draws them while the
 *   screen is not turned (rotation 0) and only then: measured on image
 *   c60d1ad, light turned a quarter still has the empty bar along its side
 *   (tests/web/browser-navkeys.mjs). The other rotations of such a screen
 *   were not seen drawn, so they count as empty.
 * `width` x `height` is the physical screen, `density` the dpi the system
 * uses (the profile's), `rotation` the guest display's.
 */
export function systemNavBar(width, height, density, rotation, { landscapeKeys = false } = {}) {
  const smallestDp = (Math.min(width, height) * 160) / density;
  if (smallestDp >= TABLET_MIN_DP || height > width) return true;
  return landscapeKeys && normRotation(rotation) === 0;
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

/**
 * The rotation source the page's `?rotate=` asks for (ADR 0081): `turn`
 * (the watcher that also says when the composition has the new rotation,
 * RotationTurn) by default and for `turn`; `log` (WindowManager's own text
 * log, the first default) for `1` or `log`; `watch` (the first watcher,
 * RotationWatch); null (off: the page as before rotation existed) for `0`.
 * Any other value is the default.
 */
export function rotateSource(value) {
  if (value === '0') return null;
  if (value === '1' || value === 'log') return 'log';
  return value === 'watch' ? 'watch' : 'turn';
}

/**
 * How long the guest must stay caught up with the real clock before the
 * rotation source starts by itself (ms): the restored phone's own work is
 * done (a moment of slack between two bursts is not enough).
 */
export const ROTATE_IDLE_MS = 3000;
/**
 * At the latest this long after the phone is ready (ms) the source starts
 * even if the guest never idles (a visitor who keeps it busy); ADR 0081,
 * "The default", from the measured time the restored phone stays busy.
 */
export const ROTATE_CAP_MS = 90_000;

/**
 * Whether the rotation source starts now, and why (ADR 0081, "The default"):
 * never before adb is ready (`adb`); at once if the page itself opened or
 * installed an app (`asked`: the app may turn the screen); otherwise not
 * before the phone is ready (`readyMs`: ms since it showed its home screen
 * with adb ready, null before), then once the guest has stayed caught up with the
 * real clock for ROTATE_IDLE_MS (`caughtUpMs`: how long it has been, 0 if
 * behind), or at ROTATE_CAP_MS at the latest. Returns 'app', 'idle', 'cap'
 * or null (not yet).
 */
export function rotationStart({ adb = false, readyMs = null, asked = false, caughtUpMs = 0 } = {}) {
  if (!adb) return null;
  if (asked) return 'app';
  if (readyMs === null) return null;
  if (caughtUpMs >= ROTATE_IDLE_MS) return 'idle';
  if (readyMs >= ROTATE_CAP_MS) return 'cap';
  return null;
}

/**
 * The start rule over time (worker.mjs, once per run of the loop until it
 * says go): `tick` with the time (ms), whether adb and the home screen are
 * ready, and whether the guest is caught up with the real clock now (ADR
 * 0084's rule, clockDue; false outside a live real-time run). `ask()`: the
 * page opened or installed an app. `why`: rotationStart's answer once given,
 * kept (the source restarts on a new adb connection without waiting again).
 */
export class RotationGate {
  constructor({ asked = false } = {}) {
    this.asked = asked;
    this.readyAt = null;
    this.caughtUpSince = null;
    this.why = null;
  }

  ask() {
    this.asked = true;
  }

  tick({ now, adb = false, home = false, caughtUp = false }) {
    if (this.why) return this.why;
    if (this.readyAt === null && adb && home) this.readyAt = now;
    this.caughtUpSince = caughtUp ? (this.caughtUpSince ?? now) : null;
    // Idle before the phone was ready does not count.
    const caughtUpMs = this.readyAt === null || this.caughtUpSince === null ? 0 : now - Math.max(this.caughtUpSince, this.readyAt);
    this.why = rotationStart({ adb, readyMs: this.readyAt === null ? null : now - this.readyAt, asked: this.asked, caughtUpMs });
    return this.why;
  }
}

/**
 * How long a reported rotation may wait (guest ms) before the page turns
 * anyway (ADR 0081, "Turning with the frame"). Guest time, not real time: a
 * guest starved right after a restore draws late in real time but not in
 * its own. With the `turn` source the composition took the new rotation
 * 1.7-2.0 guest s after the rotation (jobs 00142, 00159, 00167); 6 s is
 * three times that, and only matters when the end never comes (the screen
 * off, a watcher that stopped).
 */
export const TURN_CAP_GUEST_MS = 6000;

/**
 * After the guest said the composition has the rotation (`shown`), the page
 * turns with the next frame, or after this much guest time (ms) if none
 * comes: the turned frame may have reached the page before the `shown`
 * line did (it travels through adb), and a still screen presents no other.
 */
export const SHOWN_GRACE_GUEST_MS = 250;

/**
 * The rotation the page shows, kept in step with the frames (ADR 0081,
 * "Turning with the frame"). The guest reports a rotation (`report`) as
 * soon as WindowManager changes it, seconds before its compositor draws the
 * turned frame (Android 15 keeps presenting the old orientation while the
 * rotation's transition runs); turning the page then shows the old frame
 * turned, sideways. So a reported rotation waits (`pending`):
 * - with `waitShown` (the `turn` source) until the guest says the
 *   composition has it (`shown`, `composed`), then it is shown with the
 *   first frame presented after that (`frame`, called before that frame is
 *   drawn), or SHOWN_GRACE_GUEST_MS later if none comes (`tick`: the turned
 *   frame may have arrived before the line);
 * - without it (the `log` and `watch` sources, which have no end signal)
 *   with the first frame after the report;
 * - in either case at TURN_CAP_GUEST_MS of guest time from the report
 *   (`tick`) if that does not come.
 * A report of the rotation already shown cancels a pending one (turned and
 * back before it was shown); a newer report replaces it (the wait still
 * counts from the first). A `shown` for a rotation never reported (its
 * report lost) is taken as both. `frame` and `tick` return the rotation to
 * show now ({ rotation, why: 'frame' | 'shown' | 'cap', waitedMs }) or null. `shown`
 * is what the page shows, and what a snapshot saves (it matches the frame
 * saved with it).
 */
export class TurnOnFrame {
  constructor(shown = 0, { waitShown = false } = {}) {
    this.shown = normRotation(shown);
    this.waitShown = waitShown;
    this.pending = null;
  }

  report(rotation, guestMs) {
    const r = normRotation(rotation);
    if (r === this.shown) this.pending = null;
    else if (!this.pending) this.pending = { rotation: r, at: guestMs, ready: !this.waitShown };
    else if (this.pending.rotation !== r) this.pending = { ...this.pending, rotation: r, ready: !this.waitShown };
  }

  /** The guest's composition has `rotation` (the `turn` source's `shown`). */
  composed(rotation, guestMs) {
    const r = normRotation(rotation);
    if (this.pending?.rotation === r) Object.assign(this.pending, { ready: true, readyAt: guestMs });
    else if (!this.pending && r !== this.shown) this.pending = { rotation: r, at: guestMs, ready: true, readyAt: guestMs };
  }

  frame(guestMs) {
    return this.pending?.ready ? this.#apply('frame', guestMs) : null;
  }

  tick(guestMs) {
    if (!this.pending) return null;
    if (this.pending.readyAt !== undefined && guestMs - this.pending.readyAt >= SHOWN_GRACE_GUEST_MS) return this.#apply('shown', guestMs);
    return guestMs - this.pending.at >= TURN_CAP_GUEST_MS ? this.#apply('cap', guestMs) : null;
  }

  #apply(why, guestMs) {
    const { rotation, at } = this.pending;
    this.pending = null;
    this.shown = rotation;
    return { rotation, why, waitedMs: Math.max(0, guestMs - at) };
  }
}

/**
 * A line of the `turn` source (RotationTurn, ROTATION_TURN): `rotation <n>`
 * when WindowManager turns the display, `shown <n>` when the composition
 * has it; an optional number after (the guest's uptime in ms, printed for
 * probes). { kind: 'rotation' | 'shown', rotation } or null.
 */
export function parseTurnLine(line) {
  const m = /^(rotation|shown) ([0-3])(?: \d+)?\s*$/.exec(line);
  return m ? { kind: m[1], rotation: Number(m[2]) } : null;
}
