window.coi = {
  // coi-serviceworker provides cross-origin isolation (guest cores in
  // parallel, ADR 0042) when the page asks for more than one core. Never for
  // Vetro Connect's local phone (`#local=<key>`): it runs natively (its cores
  // are QEMU's business), and with the worker in control every request to
  // Connect on 127.0.0.1 would go through the worker's fetch(), where
  // Chrome's Local Network Access prompt cannot be shown.
  shouldRegister() {
    const q = new URLSearchParams(location.search);
    return !location.pathname.startsWith('/machine/app/') && !location.hash.startsWith('#local=') &&
      (q.get('threads') === '1' || (q.has('cpus') && q.get('cpus') !== '1'));
  },
  quiet: true,
};
