import RFB from './rfb.js';
import { displayUrl } from './display-url.js';

// The local Android display: QEMU's VNC over WebSocket for the picture and
// keys, Connect's /machine/touch for multitouch. `base` is Connect's
// /machine/ URL, so the same code runs on Connect's own page and on the site.
// The picture comes through Connect's own port too (displayUrl).

export function mountDisplay(screen, {base, key, onStatus = () => {}, onReady = () => {}, onState = () => {}}) {
  const auth = {Authorization: 'Bearer ' + key};
  let rfb, displayPort, stopped = false;
  async function refresh() {
    if (stopped) return;
    try {
      const response = await fetch(new URL('status', base), {headers: auth, cache: 'no-store'});
      if (response.status === 403) {
        rfb?.disconnect();
        onReady(false);
        onStatus('Open Vetro from Vetro Connect to reconnect.');
        return;
      }
      if (!response.ok) throw new Error('Gateway unavailable');
      const state = await response.json();
      onState(state);
      onStatus(state.status + (state.port ? (state.internet ? ' · Internet on' : ' · Offline') : ''));
      if (state.port && state.port !== displayPort) {
        rfb?.disconnect();
        displayPort = state.port;
        const client = new RFB(screen, displayUrl(base, key), {credentials: {password: state.password}});
        rfb = client;
        client.scaleViewport = true;
        client.addEventListener('connect', () => onReady(true));
        client.addEventListener('disconnect', () => {
          if (client === rfb) { displayPort = null; onReady(false); }
        });
      } else if (!state.port && displayPort) {
        rfb.disconnect();
      }
    } catch {
      onStatus('Waiting for Vetro Connect…');
    }
    setTimeout(refresh, 1000);
  }
  refresh();

  let pointer, sending = false;
  const queue = [];
  async function flushTouches() {
    if (sending) return;
    sending = true;
    try {
      while (queue.length) {
        const r = await fetch(new URL('touch', base), {method: 'POST', headers: auth, body: JSON.stringify(queue.shift())});
        if (!r.ok) throw Error('Touch input unavailable');
      }
    } catch (e) { queue.length = 0; onStatus(e.message); }
    finally { sending = false; }
  }
  for (const [name, phase] of [['pointerdown', 'begin'], ['pointermove', 'update'], ['pointerup', 'end'], ['pointercancel', 'end']]) {
    screen.addEventListener(name, e => {
      const canvas = screen.querySelector('canvas');
      if (!canvas || (phase === 'begin' ? pointer !== undefined || e.button !== 0 : pointer !== e.pointerId)) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      const r = canvas.getBoundingClientRect();
      if (phase === 'begin') {
        if (e.clientX < r.left || e.clientY < r.top || e.clientX >= r.right || e.clientY >= r.bottom) return;
        pointer = e.pointerId; screen.setPointerCapture(pointer); canvas.focus();
      }
      const scaled = v => Math.max(0, Math.min(32767, Math.round(v * 32767)));
      const entry = [phase, scaled((e.clientX - r.left) / r.width), scaled((e.clientY - r.top) / r.height)];
      if (phase === 'update' && queue.at(-1)?.[0] === 'update') queue.pop();
      queue.push(entry); flushTouches();
      if (phase === 'end') pointer = undefined;
    }, {capture: true});
  }
  const keys = {back: [0xff1b, 'Escape'], home: [0x1008ff18, 'BrowserHome'], wake: [0x1008ff2a, 'Power']};
  return {
    key(name) { rfb?.sendKey(...keys[name]); },
    stop() { stopped = true; rfb?.disconnect(); },
  };
}
