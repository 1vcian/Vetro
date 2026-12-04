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

// Document-Isolation-Policy (ADR 0076, proposed, behind `?dip=1`): the
// service worker then isolates this one document with that header instead of
// COOP/COEP, which works in a cross-site frame (an embedded phone) too.
// Chromium 137+ on desktop ships it (chromestatus 5141940204208128); there is
// no script feature test, so the brand's version decides, and
// `crossOriginIsolated` after the reload stays the real answer (main.mjs falls
// back to one core without it).
function vetroDipSupported() {
  const b = navigator.userAgentData?.brands?.find((x) => x.brand === 'Chromium');
  return !!b && Number(b.version) >= 137 && navigator.userAgentData.mobile === false;
}

window.coi = {
  // coi-serviceworker provides cross-origin isolation (guest cores in
  // parallel, ADR 0042) when the page asks for more than one core. Never for
  // Vetro Connect's local phone (`vetroLocalPhone`): it runs natively (its
  // cores are QEMU's business), and with the worker in control every request
  // to Connect on 127.0.0.1 would go through the worker's fetch(), where
  // Chrome's Local Network Access prompt cannot be shown.
  shouldRegister() {
    const q = new URLSearchParams(location.search);
    // A frame is isolated only by Document-Isolation-Policy: without it the
    // worker's reload is wasted there.
    if (q.get('dip') === '1' && window !== window.top && !vetroDipSupported()) return false;
    return !location.pathname.startsWith('/machine/app/') && !vetroLocalPhone() &&
      (q.get('threads') === '1' || (q.has('cpus') && q.get('cpus') !== '1'));
  },
  quiet: true,
};
