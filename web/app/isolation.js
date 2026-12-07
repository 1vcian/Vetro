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

// Document-Isolation-Policy (ADR 0076): in a frame (an embedded phone on
// another site, or the live demo's), the service worker isolates this one
// document with that header instead of COOP/COEP, which cannot isolate a
// frame whose embedding page is not isolated. Chromium 137+ on desktop ships
// it (chromestatus 5141940204208128, Edge 137 release notes); there is no
// script feature test, so the brand's version decides, and
// `crossOriginIsolated` after the reload stays the real answer (main.mjs
// starts one core without it).
function vetroDipSupported() {
  const b = navigator.userAgentData?.brands?.find((x) => x.brand === 'Chromium');
  return !!b && Number(b.version) >= 137 && navigator.userAgentData.mobile === false;
}

/** This page is in a frame (a cross-origin `top` is still another window). */
function vetroFramed() {
  try { return window.top !== window; } catch { return true; }
}

// When the app's coi-serviceworker (ADR 0042) makes the page cross-origin
// isolated, as parallel guest cores need: with `?threads=1`, with `cpus`
// other than 1, and with no `cpus` at all (the default is `auto`) on a
// computer with at least 6 threads, where auto picks 2 cores or more
// (launch.mjs autoCpus; below 6 threads auto runs one core, unisolated). In a
// frame only where Document-Isolation-Policy is shipped, and not with
// `dip=0` (one core, no reload, as before ADR 0076).
window.coi = {
  // coi-serviceworker provides cross-origin isolation (guest cores in
  // parallel, ADR 0042) when the page asks for more than one core. Never for
  // Vetro Connect's local phone (`vetroLocalPhone`): it runs natively (its
  // cores are QEMU's business), and with the worker in control every request
  // to Connect on 127.0.0.1 would go through the worker's fetch(), where
  // Chrome's Local Network Access prompt cannot be shown.
  shouldRegister() {
    const q = new URLSearchParams(location.search);
    if (location.pathname.startsWith('/machine/app/') || vetroLocalPhone()) return false;
    if (vetroFramed() && (q.get('dip') === '0' || !vetroDipSupported())) return false;
    if (q.get('threads') === '1') return true;
    const cpus = q.get('cpus') ?? 'auto';
    if (cpus === 'auto') return (navigator.hardwareConcurrency ?? 1) >= 6;
    return cpus !== '1';
  },
  quiet: true,
  // Allow cross-origin <img> assets (e.g. F-Droid icons & screenshots) directly
  // without CORP headers while keeping full crossOriginIsolated / SharedArrayBuffer.
  coepCredentialless: () => true,
  // coi-serviceworker's reload, noted so that the app is not started for it.
  doReload() {
    vetroReloading = true;
    location.reload();
  },
};

let vetroReloading = false;

// coi-serviceworker 0.1.7 reloads the page when its worker is found
// (`updatefound`), while it is still installing: the reloaded document is
// fetched before the worker is active, so without the isolation header. The
// worker's `clients.claim()` then makes it controlled, still not isolated.
// Reload once more when that happens: on `controllerchange`, or at once when
// the claim came before this script ran (the page already controlled and not
// isolated; it then stayed on one core until the next visit:
// tests/web/isolation-first-visit.mjs). Once per tab (sessionStorage
// 'vetro-coi-reload'), and never where sessionStorage is unavailable (nothing
// would stop a loop): where the header has no effect, one reload is the cost.
function vetroReloadOnce() {
  let again = false;
  try {
    again = sessionStorage.getItem('vetro-coi-reload') !== '1';
    sessionStorage.setItem('vetro-coi-reload', '1');
  } catch {}
  if (again && !window.crossOriginIsolated) {
    vetroReloading = true;
    location.reload();
  }
}
if (window.coi.shouldRegister() && window.crossOriginIsolated === false && navigator.serviceWorker) {
  navigator.serviceWorker.addEventListener('controllerchange', vetroReloadOnce);
  if (navigator.serviceWorker.controller) vetroReloadOnce();
}

// What start.mjs waits for before it loads the app (ADR 0076): nothing heavy
// is fetched, and an embedded phone does not post `vetro:ready`, in a page
// the worker is about to reload. Resolves at once where no worker is needed
// or the page is already isolated; otherwise when it is clear that no reload
// comes: the worker refused (no service workers in this frame or window),
// or the page controlled and still not isolated (Document-Isolation-Policy
// not applied after all); never while a reload is under way. At most 20 s.
window.vetroIsolation = (() => {
  if (vetroReloading) return new Promise(() => {});
  if (window.crossOriginIsolated !== false || !window.coi.shouldRegister() || !window.isSecureContext || !navigator.serviceWorker) {
    return Promise.resolve();
  }
  const script = new URL('coi-serviceworker.js', document.currentScript?.src ?? location.href).href;
  return new Promise((resolve) => {
    const proceed = () => {
      if (!vetroReloading) resolve();
    };
    setTimeout(proceed, 20_000);
    // The same registration coi-serviceworker makes: only its outcome here.
    navigator.serviceWorker.register(script).then(async () => {
      await navigator.serviceWorker.ready;
      // Active: an uncontrolled page is reloaded by coi-serviceworker or on
      // `controllerchange` (above); a controlled one that is not isolated
      // will not be (a moment for an update's reload to start).
      if (navigator.serviceWorker.controller) setTimeout(proceed, 1000);
      else navigator.serviceWorker.addEventListener('controllerchange', () => setTimeout(proceed, 1000));
    }, proceed);
  });
})();
