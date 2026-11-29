window.coi = {
  shouldRegister() {
    const q = new URLSearchParams(location.search);
    return !location.pathname.startsWith('/machine/app/') &&
      (q.get('threads') === '1' || (q.has('cpus') && q.get('cpus') !== '1'));
  },
  quiet: true,
};
