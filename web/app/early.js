// Starting the app before the click (ADR 0079), for the pages that lead to
// it: the landing page and the live demo (`<script src=".../app/early.js"
// defer>`). Nothing here starts the machine, and a page without this script
// (or a browser without these features) behaves as before.
//
// 1. The app's isolation worker (coi-serviceworker.js, ADR 0042 and 0076) is
//    registered as soon as the page has loaded, when the app would register
//    it anyway: the first navigation to the app is then answered by the
//    worker, isolated already, and the app does not reload itself once to
//    get there. The rule is the app's own (isolation.js,
//    `coi.shouldRegister`) for the address the page leads to;
//    tests/web/unit.mjs checks that the two agree. The worker's scope is the
//    app's folder: this page itself is not controlled by it.
// 2. When the visitor shows the intent to start the app (the pointer on a
//    link to it or on an element marked `data-early-intent`, keyboard focus
//    on it, a press), the app's code is prefetched into the HTTP cache
//    (app/early-files.json, about 0.2 MB of scripts and 1 MB of the
//    emulator's module, compressed) and a connection to the phone's bucket
//    is opened. Never the phone itself, never with Data Saver on.
// 3. `?early=prerender` on this page (measurements, off by default): the
//    link is also prerendered (Speculation Rules); the app waits for the
//    activation before it starts anything (main.mjs).
// `?early=0` on this page turns all of it off.
(() => {
  const script = document.currentScript?.src;
  if (!script) return;
  const el = document.currentScript;
  const mode = new URLSearchParams(location.search).get('early');

  /** Chromium 137+ on desktop: Document-Isolation-Policy (isolation.js, `vetroDipSupported`). */
  function dipSupported(nav) {
    const b = nav.userAgentData?.brands?.find((x) => x.brand === 'Chromium');
    return !!b && Number(b.version) >= 137 && nav.userAgentData.mobile === false;
  }

  /**
   * True if the app at `href` (a page of app/) would register the isolation
   * worker: isolation.js's rule, for a page that is not Vetro Connect's local
   * phone. `framed`: the app is to be loaded in a frame (the live demo).
   */
  function wantsIsolation(href, { framed = false, nav = navigator } = {}) {
    const u = new URL(href, location.href);
    const q = u.searchParams;
    if (u.hash.startsWith('#local=')) return false;
    if (framed && (q.get('dip') === '0' || !dipSupported(nav))) return false;
    if (q.get('threads') === '1') return true;
    const cpus = q.get('cpus') ?? 'auto';
    if (cpus === 'auto') return (nav.hardwareConcurrency ?? 1) >= 4;
    return cpus !== '1';
  }

  const appDir = new URL('./', script).href;
  /** The address of the app this page leads to (`data-early` on this script, relative to app/). */
  const target = new URL(el?.dataset?.early || './', script).href;
  const framed = el?.dataset?.earlyFrame === '1';

  /** Registers the app's isolation worker if the app at `target` wants it. */
  function register() {
    if (!window.isSecureContext || !navigator.serviceWorker || !wantsIsolation(target, { framed })) return Promise.resolve(false);
    // The same script URL as the app's (isolation.js): one registration, scope app/.
    return navigator.serviceWorker.register(new URL('coi-serviceworker.js', script).href).then(() => true, () => false);
  }

  const hinted = new Set();
  /** A `<link rel>` in the head, once per address. */
  function hint(rel, href, extra = {}) {
    if (hinted.has(`${rel} ${href}`)) return;
    hinted.add(`${rel} ${href}`);
    document.head.append(Object.assign(document.createElement('link'), { rel, href, ...extra }));
  }

  /** The app's code into the HTTP cache, and a connection to the bucket, for the app at `href`. */
  let list = null;
  function prepare(href) {
    if (navigator.connection?.saveData) return null;
    hint('prefetch', href);
    list ??= fetch(new URL('early-files.json', script)).then((r) => (r.ok ? r.json() : null)).catch(() => null);
    return list.then((l) => {
      if (!l) return false;
      const site = new URL('../', script);
      for (const f of l.files) hint('prefetch', new URL(f, site).href);
      hint('prefetch', new URL(wantsIsolation(href, { framed }) ? l.wasm.threads : l.wasm.plain, site).href);
      // The phone's files come from the bucket (CORS, no credentials).
      if (l.bucket) hint('preconnect', l.bucket, { crossOrigin: 'anonymous' });
      return true;
    });
  }

  /** Speculation Rules: the app at `href` prerendered (`?early=prerender` only). */
  function prerender(href) {
    if (!HTMLScriptElement.supports?.('speculationrules') || hinted.has(`prerender ${href}`)) return;
    hinted.add(`prerender ${href}`);
    const s = Object.assign(document.createElement('script'), { type: 'speculationrules' });
    s.textContent = JSON.stringify({ prerender: [{ urls: [href], eagerness: 'immediate' }] });
    document.head.append(s);
  }

  /** The app's address an event's element leads to, or null. */
  function intentOf(e) {
    const t = e.target instanceof Element ? e.target : null;
    const a = t?.closest('a[href]');
    if (a && a.href.startsWith(appDir) && !a.target) return a.href;
    return t?.closest('[data-early-intent]') ? target : null;
  }

  function onIntent(e) {
    const href = intentOf(e);
    if (!href) return;
    window.vetroEarly.prepared = prepare(href);
    if (mode === 'prerender' && !framed) prerender(href);
  }

  window.vetroEarly = { wantsIsolation, dipSupported, registered: Promise.resolve(false), prepared: null };
  if (mode === '0') return;
  window.vetroEarly.registered = register();
  for (const type of ['pointerover', 'pointerdown', 'focusin', 'touchstart']) document.addEventListener(type, onIntent, { passive: true });
})();
