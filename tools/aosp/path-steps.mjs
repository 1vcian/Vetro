// The user's path on the phone's screen, as conditions on the picture: what
// "done" means for each step (the app drawer open, Settings shown, the home
// screen back), the screen's signature for "it changed" and "it settled",
// and the places to press. Shared by the timed runs; the screen is any 2D
// canvas with the phone's frame at its own size (the page's #screen, or
// Connect's VNC canvas), named by a JS expression.
//
// Source: the end conditions are those of tools/aosp/live-path.mjs on branch
// web/first-action, commit c24eaeb ("the drawer done when its icons are
// opaque, Settings done when its window replaces the splash screen"),
// unchanged at that branch's head 1a029a1. Before that commit Settings was
// "done" when its splash screen appeared (the measurement error it fixed).
// live-path.mjs on main still has its own copy; it moves to this module once
// web/first-action is on main.
//
// The places are fractions of the screen for the landscape phone of 960 x 600
// (the browser's `light` profile and Connect's QEMU display): Launcher3's
// grid on image fc198d7.

/** Where the app drawer's swipe starts and ends (fractions of the screen). */
export const DRAWER_SWIPE = { from: [0.5, 0.85], to: [0.5, 0.25] };
/** Settings' icon in the app drawer (fractions of the screen). */
export const SETTINGS_ICON = [0.1, 0.473];
/** An empty part of the home screen (fractions of the screen). */
export const EMPTY_HOME = [0.5, 0.45];

/**
 * The conditions, as JS expressions to evaluate in the page, for the screen
 * `canvas` (a JS expression that yields the canvas element).
 */
export function conditions(canvas = "document.getElementById('screen')") {
  const px = (fx, fy) => `(() => { const c = ${canvas}; return c.getContext('2d').getImageData(Math.round(c.width * ${fx}), Math.round(c.height * ${fy}), 1, 1).data; })()`;
  // The light background of the app drawer (or of an app) below the middle.
  const LIGHT = `(() => { const d = ${px(0.5, 0.75)}; return (d[0] + d[1] + d[2]) / 3 > 180; })()`;
  // The home screen's dark wallpaper below the middle (Launcher3, old dark teal or new cobalt blue).
  const DARK = `(() => { const d = ${px(0.5, 0.75)}; return (d[0] + d[1] + d[2]) / 3 < 130 && d[2] > d[0] + 20 && (d[1] > d[0] + 20 || d[2] > d[1] + 40); })()`;
  /** The darkest pixel (mean of RGB) in a 9x9 box around (fx, fy). */
  const darkest = (fx, fy) => `(() => { const c = ${canvas}; const x = Math.round(c.width * ${fx}) - 4, y = Math.round(c.height * ${fy}) - 4;
    const d = c.getContext('2d').getImageData(x, y, 9, 9).data; let m = 255; for (let i = 0; i < d.length; i += 4) m = Math.min(m, (d[i] + d[i + 1] + d[i + 2]) / 3); return m; })()`;
  // The app drawer fully drawn: its light background and Settings' icon
  // opaque at its place in the grid (while the drawer fades in, the icons are pale).
  const DRAWER_READY = `(${LIGHT} && ${darkest(...SETTINGS_ICON)} < 130)`;
  // Settings' splash screen: the teal icon in the middle of a light screen.
  const SPLASH = `(() => { const d = ${px(0.42, 0.37)}; return d[1] > d[0] + 30 && d[2] > d[0] + 40 && (d[0] + d[1] + d[2]) / 3 < 140; })()`;
  // Settings' window (not its splash screen): done once the splash was seen
  // and is gone. Reset `window.__vetroSplash = false` before the press.
  const SETTINGS_SHOWN = `(() => { const s = ${SPLASH}; if (s) window.__vetroSplash = true; return !!window.__vetroSplash && !s; })()`;
  // A coarse signature of the screen (every 12th pixel, 15-bit colour).
  const SIG = `(() => { const c = ${canvas};
    const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
    const out = [];
    for (let y = 4; y < c.height; y += 12) for (let x = 4; x < c.width; x += 12) { const o = (y * c.width + x) * 4; out.push((d[o] >> 3) << 10 | (d[o + 1] >> 3) << 5 | d[o + 2] >> 3); }
    return out; })()`;
  return { LIGHT, DARK, DRAWER_READY, SPLASH, SETTINGS_SHOWN, SIG };
}

/** The share of the signature's points that differ (1 when not comparable). */
export const sigDiff = (a, b) => (a && b && a.length === b.length ? a.reduce((n, v, i) => n + (v !== b[i]), 0) / a.length : 1);

const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));

/**
 * One timed action, as live-path's: `act()` presses; then the screen is
 * sampled every `pollMs` until it has changed (more than `minChange` of the
 * signature) and stayed still for `stillMs` (and `until`, a condition, has
 * been true once), or `limitMs`. `ev(expr)` evaluates in the page. Times in
 * ms from the press: `changedMs`, `doneMs` (the condition first true),
 * `settledMs` (the last change before the stillness); null when not reached.
 */
export async function timedAction(ev, sig, act, { minChange = 0.02, stillMs = 2000, limitMs = 90_000, until = null, pollMs = 50 } = {}) {
  const before = await ev(sig);
  const ts = Date.now();
  await act();
  let changed = null;
  let settled = null;
  let done = null;
  let last = before;
  let lastChange = ts;
  for (;;) {
    await sleep(pollMs);
    const now = Date.now();
    const s = await ev(sig);
    if (until && done === null && (await ev(until))) done = now - ts;
    if (sigDiff(s, last) > 0.002) lastChange = now;
    if (changed === null && sigDiff(s, before) > minChange) changed = now - ts;
    last = s;
    if (changed !== null && now - lastChange >= stillMs && (!until || done !== null)) {
      settled = lastChange - ts;
      break;
    }
    if (now - ts > limitMs) break;
  }
  return { changedMs: changed, doneMs: done, settledMs: settled, wallS: (Date.now() - ts) / 1000 };
}

/** `pkg/.Short` or `pkg/full.Name` as the full class name. */
const fullName = (pkg, cls) => (cls.startsWith('.') ? pkg + cls : cls);

/**
 * Android's own time for an opening: the ActivityTaskManager line
 * `Displayed <package>/<activity> ...: +<time>` of the activity the step
 * opened, from `log` (logcat's lines since the press). `focus` is the
 * focused window after the step (`mCurrentFocus=Window{... pkg/activity}`):
 * its activity's line is preferred; otherwise the last line of `pkg`, never
 * its FallbackHome (the boot's placeholder home, also in com.android.settings).
 * '' when there is none.
 */
export function displayedLine(log, pkg, focus = '') {
  const lines = String(log).split('\n').map((l) => l.trim()).filter(Boolean);
  const shown = [];
  for (const line of lines) {
    const m = /\bDisplayed ([\w.]+)\/([\w.$]+)/.exec(line);
    if (m && m[1] === pkg) shown.push({ line, activity: fullName(m[1], m[2]) });
  }
  const f = /\s([\w.]+)\/([\w.$]+)\}?\s*$/.exec(focus.trim());
  const focused = f ? fullName(f[1], f[2]) : null;
  const exact = shown.filter((s) => s.activity === focused);
  const pick = exact.length ? exact : shown.filter((s) => !/\.FallbackHome$/.test(s.activity));
  return pick.at(-1)?.line ?? '';
}
