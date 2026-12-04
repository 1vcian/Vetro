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

// Touches still to send when a POST to /machine/touch failed (`queue[0]` is
// the one that failed): never a lifted finger lost, or it stays down in
// Android. From the last `end` on: that end, and a touch begun after it;
// moves before it are dropped. Without an `end`, nothing (the finger is
// still down: its own `end` comes later).
export function touchesAfterFailure(queue) {
  const last = queue.findLastIndex(entry => entry[0] === 'end');
  return last < 0 ? [] : queue.slice(last);
}
