// Embedded phones (M10, ADR 0052): the page inside an iframe on another site,
// `?embed=1`, shows only the guest's screen, and `?app=<id>` opens a catalog
// app by itself. What can be tested without a page lives here
// (tests/web/unit.mjs); the page wires it in main.mjs.

import { DEMO_PHONE, prebuiltAppBase } from '../node/prebuilt.mjs';

/**
 * Opens catalog app `id` once the phone can: `run()` is called whenever the
 * catalog's installed packages were read again (adb connected, or the catalog
 * loaded after adb), in either order and possibly at the same time. The first
 * call that finds the catalog loaded and adb ready claims the launch, so the
 * app is never installed twice; later calls do nothing. Installs the app if
 * the phone does not have it, then opens it. `progress(text, fraction, kind)`
 * is the page's progress line (fraction null: busy; kind 'error'). `isOpen()`
 * says the app is on the screen already (restored from its own snapshot, or
 * from a shared one with it in front; a shared snapshot's other apps are
 * running in Recents, and opening one brings it to the front).
 * `installed()` says the phone has the app without reading its packages
 * first (the restored snapshot's `meta.apps`): it opens as soon as adb is
 * ready, not after the packages were read. `done(ok)` is called once, when
 * the app is open (true) or could not be (false).
 * Resolves true once the app is open.
 */
export function appLauncher({ id, catalog, adbReady, progress, isOpen = () => false, installed = () => false, done = () => {} }) {
  let claimed = false;
  return async function run() {
    if (claimed || !catalog.loaded || !adbReady()) return false;
    claimed = true;
    const entry = catalog.entries.get(id);
    let ok = false;
    try {
      if (!entry) throw new Error(`There is no app "${id}" in Vetro's catalog for this phone.`);
      const has = installed() || catalog.states.get(id)?.phase === 'installed';
      // The app's own prebuilt snapshot was restored: it is open already, and
      // starting it again would interrupt the visitor.
      if (has && isOpen()) {
        progress(`${entry.name} is ready`);
        ok = true;
        return true;
      }
      if (!has) {
        progress(`Installing ${entry.name}…`, null);
        const state = await catalog.install(id);
        if (state.phase !== 'installed') throw new Error(`${entry.name} could not be installed${state.error ? `: ${state.error}` : '.'}`);
      }
      progress(`Opening ${entry.name}…`, null);
      await catalog.open(id);
      progress(`${entry.name} is ready`);
      ok = true;
      return true;
    } catch (e) {
      progress(e.message ?? String(e), undefined, 'error');
      return false;
    } finally {
      done(ok);
    }
  };
}


/**
 * Why the page cannot start a phone for catalog app `id` (the URL's
 * `app=`), or null: checked before anything is looked up, downloaded or
 * saved under the app's name. `catalog` is the loaded catalog panel
 * (`loaded`, `entries`, `error`).
 */
export function appProblem(catalog, id) {
  if (!catalog.loaded) return `The app catalog could not be loaded (${catalog.error ?? 'no answer'}). Reload the page to try again.`;
  if (!catalog.entries.has(id)) return `There is no app "${id}" in Vetro's catalog for this phone.`;
  return null;
}

/**
 * The message the embedded phone posts to the page that embeds it once it
 * takes requests (`embedRequest`): earlier ones may be lost (the frame still
 * loading, or the app not listening yet).
 */
export const EMBED_READY = Object.freeze({ type: 'vetro:ready' });

/**
 * A request from the page that embeds the phone (`postMessage` to the
 * iframe's window): `{ type: 'vetro:open-app', app: <catalog id> }` opens
 * that app (installed first if needed) in the running phone, without reloading
 * it; `{ type: 'vetro:home' }` goes to the home screen;
 * `{ type: 'vetro:power', down: boolean }` presses/releases the hardware power
 * button; `{ type: 'vetro:volume', dir: 'up' | 'down' }` presses a hardware
 * volume key; `{ type: 'vetro:mute' }` toggles audio mute.
 */
export function embedRequest(data, appId) {
  if (!data || typeof data !== 'object') return null;
  if (data.type === 'vetro:home') return { home: true };
  if (data.type === 'vetro:open-app' && typeof data.app === 'string' && appId.test(data.app)) return { app: data.app };
  if (data.type === 'vetro:power' && typeof data.down === 'boolean') return { power: data.down };
  if (data.type === 'vetro:volume' && (data.dir === 'up' || data.dir === 'down')) return { volume: data.dir };
  if (data.type === 'vetro:mute') return { mute: true };
  return null;
}

/**
 * Where the page looks for the ready-made phone (ADR 0031, 0052): `{
 * prebuiltBase, prebuiltFallback }` for the worker. `prebuilt` is the URL's
 * `prebuilt=` as an absolute URL (null if absent), `plan` the launch plan, `manifestUrl` the
 * image's manifest. `prebuilt=` names a snapshot folder; the URL's app has
 * its own (or a copy of a shared snapshot's info that points at its folder);
 * `demo=1` without an app asks for the shared demo phone's folder, so a
 * home-screen start and an app start of the demo keep one saved phone (the
 * storage key of `apps/demo/`). None of them: the image's own, plain phone.
 * The image's snapshot is the fallback unless `prebuilt=` was given outside
 * an embed (an embedded phone never cold boots for a missing one).
 */
export function prebuiltRequest(plan, prebuilt, manifestUrl) {
  const prebuiltBase = prebuilt != null ? prebuilt
    : plan.app ? prebuiltAppBase(manifestUrl, plan.app)
      : plan.demo ? prebuiltAppBase(manifestUrl, DEMO_PHONE) : null;
  return { prebuiltBase, prebuiltFallback: prebuilt == null || !!plan.embed };
}

/**
 * Whether the page presses Home once the phone is restored (ADR 0052,
 * amendment of 2026-12-03): a `demo=1` start with no app restores the demo
 * phone with one of its apps in front (or as the visitor left it), and is
 * meant to show the launcher with the apps running behind it. A start with
 * an app brings that app forward instead (`appLauncher`); a cold boot ends
 * at the launcher anyway. A phone saved with the launcher in front
 * (`front` 'launcher', the demo phone since 2026-12-04) needs no press:
 * nothing changes on screen.
 */
export const homeAfterRestore = ({ demo, app, restored, front = null }) => !!(demo && !app && restored && front !== 'launcher');

/**
 * The safety of a `demo=1` start without an app (`demoHome`), whether Home
 * was pressed at the restore or the phone was saved at the launcher: once adb answers,
 * `focus` is the guest's focused window (`dumpsys window | grep
 * mCurrentFocus`); if it is not the launcher, Home is pressed again. A phone
 * saved with an app in front (the demo phone made before the launcher was
 * saved in front, or a visitor's own) can lose the first press: it arrives
 * while the guest is still catching up after the restore (seen on the live
 * demo: Flowit stayed in front). True when Home must be pressed again.
 */
export const homeAgain = ({ demoHome, focus }) => !!(demoHome && typeof focus === 'string' && focus.trim() && !/launcher/i.test(focus));
