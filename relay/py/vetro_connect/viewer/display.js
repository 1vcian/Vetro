import RFB from './rfb.js';
import { displayUrl, touchesAfterFailure } from './display-url.js';
// The phone's own wheel scrolling (web/app/wheel.mjs, served by Connect as
// /machine/app/wheel.mjs): the same code, not a copy.
import { wheelDrag, wheelMotion } from './app/wheel.mjs';

// The local Android display: QEMU's VNC over WebSocket for the picture and
// keys, Connect's /machine/touch for multitouch. `base` is Connect's
// /machine/ URL, so the same code runs on Connect's own page and on the site.
// The picture comes through Connect's own port too (displayUrl).
// The wheel and the trackpad scroll as on the phone in the browser: a short
// drag of one finger (wheel.mjs), never VNC wheel buttons, which Android's
// multitouch screen ignores. `onSize(width, height)`: the display's size in
// pixels, whenever it changes (the page lays itself out like the embedded
// phone: in portrait Android draws its own navigation bar).

export function mountDisplay(screen, {base, key, onStatus = () => {}, onReady = () => {}, onState = () => {}, onSize = () => {}}) {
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
    if (sending || stopped) return;
    sending = true;
    try {
      while (queue.length) {
        // Taken off the queue only once Connect has it.
        const r = await fetch(new URL('touch', base), {method: 'POST', headers: auth, body: JSON.stringify(queue[0])});
        if (!r.ok) throw Error('Touch input unavailable');
        queue.shift();
      }
    } catch (e) {
      // A lifted finger is sent again until Connect takes it.
      queue.splice(0, queue.length, ...touchesAfterFailure(queue));
      onStatus(e.message);
      if (queue.length) setTimeout(flushTouches, 500);
    } finally { sending = false; }
  }
  // One finger: x and y are fractions of the picture.
  let last = [0, 0];
  function touch(phase, x, y) {
    const scaled = v => Math.max(0, Math.min(32767, Math.round(v * 32767)));
    last = [x, y];
    const entry = [phase, scaled(x), scaled(y)];
    // Moves not sent yet are coalesced (never the one on its way: queue[0]).
    if (phase === 'update' && queue.length > (sending ? 1 : 0) && queue.at(-1)?.[0] === 'update') queue.pop();
    queue.push(entry); flushTouches();
  }
  const wheel = wheelDrag({
    down(x, y) { if (pointer !== undefined) return false; touch('begin', x, y); },
    move: (x, y) => touch('update', x, y),
    up: () => touch('end', ...last),
  });
  for (const [name, phase] of [['pointerdown', 'begin'], ['pointermove', 'update'], ['pointerup', 'end'], ['pointercancel', 'end']]) {
    screen.addEventListener(name, e => {
      const canvas = screen.querySelector('canvas');
      if (!canvas || (phase === 'begin' ? pointer !== undefined || e.button !== 0 : pointer !== e.pointerId)) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      const r = canvas.getBoundingClientRect();
      if (phase === 'begin') {
        if (e.clientX < r.left || e.clientY < r.top || e.clientX >= r.right || e.clientY >= r.bottom) return;
        wheel.end();
        pointer = e.pointerId; screen.setPointerCapture(pointer); canvas.focus();
      }
      touch(phase, (e.clientX - r.left) / r.width, (e.clientY - r.top) / r.height);
      if (phase === 'end') pointer = undefined;
    }, {capture: true});
  }
  // Before noVNC's own listener on the canvas, which would send wheel buttons.
  screen.addEventListener('wheel', e => {
    const canvas = screen.querySelector('canvas');
    if (!canvas) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    if (pointer !== undefined) return;
    const r = canvas.getBoundingClientRect();
    const [dx, dy] = wheelMotion(e, r.width, r.height);
    wheel.wheel(dx, dy, (e.clientX - r.left) / r.width, (e.clientY - r.top) / r.height);
  }, {capture: true, passive: false});
  screen.addEventListener('focusout', () => wheel.end());
  // noVNC sizes its canvas to the display's framebuffer.
  let size = '';
  new MutationObserver(() => {
    const canvas = screen.querySelector('canvas');
    if (!canvas || canvas.width < 2 || canvas.height < 2 || size === canvas.width + 'x' + canvas.height) return;
    size = canvas.width + 'x' + canvas.height;
    onSize(canvas.width, canvas.height);
  }).observe(screen, {subtree: true, childList: true, attributes: true, attributeFilter: ['width', 'height']});
  const keys = {back: [0xff1b, 'Escape'], home: [0x1008ff18, 'BrowserHome'], wake: [0x1008ff2a, 'Power']};
  return {
    key(name) { rfb?.sendKey(...keys[name]); },
    stop() { stopped = true; wheel.end(); rfb?.disconnect(); },
  };
}
