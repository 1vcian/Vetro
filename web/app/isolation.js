// Vetro Connect's local phone: the page opened with `#local=<key>`, or a
// reload (or back/forward) of that tab after web/app/local-key.mjs moved the
// key from the fragment to sessionStorage ('vetro.local-key'). The same rule
// as local-key.mjs (`peekLocalKey`), repeated here because this classic
// script runs before the modules; correct with or without that module.
function vetroLocalPhone() {
  if (location.hash.startsWith('#local=')) return true;
  let nav = 'navigate';
  try { nav = performance.getEntriesByType('navigation')[0]?.type ?? 'navigate'; } catch {}
  if (nav !== 'reload' && nav !== 'back_forward') return false;
  try { return !!sessionStorage.getItem('vetro.local-key'); } catch { return false; }
}

// When the app's coi-serviceworker (ADR 0042) makes the page cross-origin
// isolated, as parallel guest cores need: with `?threads=1`, with `cpus`
// other than 1, and with no `cpus` at all (the default is `auto`) on a
// computer with at least 4 threads, where auto picks 2 cores. Not in an
// embedded phone (`embed=1`): a frame is isolated only if the embedding page
// is, which the service worker cannot do; there auto falls back to 1 core.
window.coi = {
  // coi-serviceworker provides cross-origin isolation (guest cores in
  // parallel, ADR 0042) when the page asks for more than one core. Never for
  // Vetro Connect's local phone (`vetroLocalPhone`): it runs natively (its
  // cores are QEMU's business), and with the worker in control every request
  // to Connect on 127.0.0.1 would go through the worker's fetch(), where
  // Chrome's Local Network Access prompt cannot be shown.
  shouldRegister() {
    const q = new URLSearchParams(location.search);
    if (location.pathname.startsWith('/machine/app/') || q.get('embed') === '1' || vetroLocalPhone()) return false;
    if (q.get('threads') === '1') return true;
    const cpus = q.get('cpus') ?? 'auto';
    if (cpus === 'auto') return (navigator.hardwareConcurrency ?? 1) >= 4;
    return cpus !== '1';
  },
  quiet: true,
};

// coi-serviceworker 0.1.7 reloads the page when its worker activates, but on a
// first visit the worker can claim the page before the script's checks run
// (the page is then controlled, not isolated, and stays on one core until the
// next visit): reload once when control changes and the page is not isolated.
if (window.coi.shouldRegister() && window.crossOriginIsolated === false && navigator.serviceWorker) {
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    let again = false;
    try {
      again = sessionStorage.getItem('vetro-coi-reload') !== '1';
      sessionStorage.setItem('vetro-coi-reload', '1');
    } catch {}
    if (again && !window.crossOriginIsolated) location.reload();
  });
}
