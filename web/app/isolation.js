// When the app's coi-serviceworker (ADR 0042) makes the page cross-origin
// isolated, as parallel guest cores need: with `?threads=1`, with `cpus`
// other than 1, and with no `cpus` at all (the default is `auto`) on a
// computer with at least 4 threads, where auto picks 2 cores. Not in an
// embedded phone (`embed=1`): a frame is isolated only if the embedding page
// is, which the service worker cannot do; there auto falls back to 1 core.
window.coi = {
  shouldRegister() {
    const q = new URLSearchParams(location.search);
    if (location.pathname.startsWith('/machine/app/') || q.get('embed') === '1') return false;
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
