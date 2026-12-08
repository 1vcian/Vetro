import RFB from './rfb.js';
import { displayUrl, touchesAfterFailure } from './display-url.js';
// The phone's own wheel scrolling (web/app/wheel.mjs, served by Connect as
// /machine/app/wheel.mjs): the same code, not a copy.
import { wheelDrag, wheelMotion } from './app/wheel.mjs';
// The display's rotation as the page shows it (ADR 0081 and its amendment
// for Connect): the same module as the phone in the browser.
import { normRotation, screenLayout, systemNavBar, toPhysical, turnDegrees } from './app/rotation.mjs';

/** The density Connect's phone runs at (crates/vetro-connect-host, `boot`: androidboot.lcd_density). */
const DENSITY = 160;

// The local Android display: QEMU's VNC over WebSocket for the picture and
// keys, Connect's /machine/touch for multitouch. `base` is Connect's
// /machine/ URL, so the same code runs on Connect's own page and on the site.
// The picture comes through Connect's own port too (displayUrl).
// The wheel and the trackpad scroll as on the phone in the browser: a short
// drag of one finger (wheel.mjs), never VNC wheel buttons, which Android's
// multitouch screen ignores. `onSize(width, height, layout)`: the screen's
// size in pixels as shown, whenever it changes, and rotation.mjs's
// screenLayout (its `pageKeys`: whether the page shows Back, Home and
// Recents, which Android does not draw on this screen).
//
// Rotation: QEMU's frame stays physical. When Connect says the display is
// turned (`rotation` in /machine/status), the box that holds noVNC's canvas is
// turned with CSS so the picture is upright, and every pointer position on
// the turned screen is mapped back to the physical one before it becomes a
// touch (toPhysical).

export function mountDisplay(screen, {base, key, onStatus = () => {}, onReady = () => {}, onState = () => {}, onSize = () => {}}) {
  const auth = {Authorization: 'Bearer ' + key};
  let rfb, displayPort, stopped = false;
  // noVNC's own box, turned inside the screen (a size container: the turned
  // box takes the screen's height as its width).
  const stage = document.createElement('div');
  stage.className = 'display-stage';
  screen.style.position = 'relative';
  screen.style.containerType = 'size';
  stage.style.cssText = 'position:absolute;left:50%;top:50%';
  screen.replaceChildren(stage);
  // noVNC scales its canvas to its box's bounding rectangle, which a turned
  // box reports turned: the canvas fills the (unturned) stage instead, which
  // has the frame's own aspect ratio. A rule, since noVNC sets the canvas's
  // inline size itself.
  if (!document.adoptedStyleSheets.some(sheet => sheet.vetroStage)) {
    const sheet = new CSSStyleSheet();
    sheet.replaceSync('.display-stage canvas { width: 100% !important; height: 100% !important; margin: 0 !important; }');
    sheet.vetroStage = true;
    document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
  }
  let rotation = 0, frame = null, shown = '';
  function layout() {
    const odd = rotation % 2;
    stage.style.width = odd ? '100cqh' : '100cqw';
    stage.style.height = odd ? '100cqw' : '100cqh';
    stage.style.transform = 'translate(-50%, -50%)' + (rotation ? ` rotate(${turnDegrees(rotation)}deg)` : '');
    screen.dataset.rotation = String(rotation);
    if (!frame) return;
    const [w, h] = frame;
    const l = screenLayout(w, h, rotation, {systemBar: systemNavBar(w, h, DENSITY, rotation)});
    if (shown === `${l.width}x${l.height}x${l.pageKeys}`) return;
    shown = `${l.width}x${l.height}x${l.pageKeys}`;
    onSize(l.width, l.height, l);
  }
  layout();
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
      // An older Connect sends no rotation: 0.
      if (normRotation(state.rotation) !== rotation) {
        rotation = normRotation(state.rotation);
        layout();
      }
      onStatus(state.status + (state.port ? (state.internet ? ' · Internet on' : ' · Offline') : ''));
      if (state.port && state.port !== displayPort) {
        rfb?.disconnect();
        displayPort = state.port;
        const client = new RFB(stage, displayUrl(base, key), {credentials: {password: state.password}});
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
  // One finger: x and y are fractions of the picture as shown (turned or not).
  let last = [0, 0];
  function touch(phase, x, y) {
    const scaled = v => Math.max(0, Math.min(32767, Math.round(v * 32767)));
    last = [x, y];
    const [px, py] = toPhysical(x, y, rotation);
    const entry = [phase, scaled(px), scaled(py)];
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
  // noVNC sizes its canvas to the display's framebuffer (the physical frame).
  new MutationObserver(() => {
    const canvas = screen.querySelector('canvas');
    if (!canvas || canvas.width < 2 || canvas.height < 2 || (frame && frame[0] === canvas.width && frame[1] === canvas.height)) return;
    frame = [canvas.width, canvas.height];
    layout();
  }).observe(screen, {subtree: true, childList: true, attributes: true, attributeFilter: ['width', 'height']});
  const keys = {back: [0xff1b, 'Escape'], home: [0x1008ff18, 'BrowserHome'], wake: [0x1008ff2a, 'Power']};
  return {
    key(name) { rfb?.sendKey(...keys[name]); },
    stop() { stopped = true; wheel.end(); rfb?.disconnect(); },
  };
}
