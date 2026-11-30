// Embedded phones (M10, ADR 0052): the page inside an iframe on another site,
// `?embed=1`, shows only the guest's screen, and `?app=<id>` opens a catalog
// app by itself. What can be tested without a page lives here
// (tests/web/unit.mjs); the page wires it in main.mjs.

/**
 * Opens catalog app `id` once the phone can: `run()` is called whenever the
 * catalog's installed packages were read again (adb connected, or the catalog
 * loaded after adb), in either order and possibly at the same time. The first
 * call that finds the catalog loaded and adb ready claims the launch, so the
 * app is never installed twice; later calls do nothing. Installs the app if
 * the phone does not have it, then opens it. `progress(text, fraction, kind)`
 * is the page's progress line (fraction null: busy; kind 'error').
 * Resolves true once the app is open.
 */
export function appLauncher({ id, catalog, adbReady, progress }) {
  let claimed = false;
  return async function run() {
    if (claimed || !catalog.loaded || !adbReady()) return false;
    claimed = true;
    const entry = catalog.entries.get(id);
    try {
      if (!entry) throw new Error(`There is no app "${id}" in Vetro's catalog for this phone.`);
      if (catalog.states.get(id)?.phase !== 'installed') {
        progress(`Installing ${entry.name}…`, null);
        const state = await catalog.install(id);
        if (state.phase !== 'installed') throw new Error(`${entry.name} could not be installed${state.error ? `: ${state.error}` : '.'}`);
      }
      progress(`Opening ${entry.name}…`, null);
      await catalog.open(id);
      progress(`${entry.name} is ready`);
      return true;
    } catch (e) {
      progress(e.message ?? String(e), undefined, 'error');
      return false;
    }
  };
}

