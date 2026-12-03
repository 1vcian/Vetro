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

window.coi = {
  // coi-serviceworker provides cross-origin isolation (guest cores in
  // parallel, ADR 0042) when the page asks for more than one core. Never for
  // Vetro Connect's local phone (`vetroLocalPhone`): it runs natively (its
  // cores are QEMU's business), and with the worker in control every request
  // to Connect on 127.0.0.1 would go through the worker's fetch(), where
  // Chrome's Local Network Access prompt cannot be shown.
  shouldRegister() {
    const q = new URLSearchParams(location.search);
    return !location.pathname.startsWith('/machine/app/') && !vetroLocalPhone() &&
      (q.get('threads') === '1' || (q.has('cpus') && q.get('cpus') !== '1'));
  },
  quiet: true,
};
