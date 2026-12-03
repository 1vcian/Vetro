// The address of the local Android display: Connect's own port
// (/machine/display, piped to QEMU's VNC WebSocket), so one forwarded port is
// enough to see a computer without a screen (`ssh -L 8787:127.0.0.1:8787`).
// The key goes in the query: a browser's WebSocket cannot send headers.
// `base` is Connect's /machine/ URL.
export function displayUrl(base, key) {
  const url = new URL('display', base);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  url.searchParams.set('key', key);
  return url.href;
}
