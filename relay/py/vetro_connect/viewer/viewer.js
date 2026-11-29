import RFB from './rfb.js';

const key = location.hash.slice(1);
const status = document.querySelector('#status');
const screen = document.querySelector('#screen');
let rfb;
let displayPort;
const controls = [...document.querySelectorAll('nav button')];
function ready(on) {
  for (const button of controls) button.disabled = !on;
}
async function refresh() {
  try {
    const response = await fetch('status', { headers: { Authorization: 'Bearer ' + key }, cache: 'no-store' });
    if (response.status === 403) {
      rfb?.disconnect();
      ready(false);
      status.textContent = 'Open the local phone from Vetro Connect.';
      return;
    }
    if (!response.ok) throw new Error('Gateway unavailable');
    const state = await response.json();
    status.textContent = state.status + (state.port ? (state.internet ? ' · Internet on' : ' · Offline') : '');
    if (state.port && state.port !== displayPort) {
      rfb?.disconnect();
      displayPort = state.port;
      const client = new RFB(screen, 'ws://127.0.0.1:' + state.port, { credentials: { password: state.password } });
      rfb = client;
      client.scaleViewport = true;
      client.addEventListener('connect', () => ready(true));
      client.addEventListener('disconnect', () => {
        if (client === rfb) { displayPort = null; ready(false); }
      });
    } else if (!state.port && displayPort) {
      rfb.disconnect();
    }
  } catch {
    status.textContent = 'Waiting for Vetro Connect…';
  }
  setTimeout(refresh, 1000);
}
for (const [id, keysym, code] of [['back', 0xff1b, 'Escape'], ['home', 0x1008ff18, 'BrowserHome'], ['wake', 0x1008ff2a, 'Power']]) {
  document.getElementById(id).onclick = () => rfb?.sendKey(keysym, code);
}
refresh();

let pointer, sending = false;
const queue = [];
async function flushTouches() {
  if (sending) return;
  sending = true;
  try {
    while (queue.length) {
      const r = await fetch('touch', {method: 'POST', headers: {Authorization: 'Bearer ' + key}, body: JSON.stringify(queue.shift())});
      if (!r.ok) throw Error('Touch input unavailable');
    }
  } catch (e) { queue.length = 0; status.textContent = e.message; }
  finally { sending = false; }
}
for (const [name, phase] of [['pointerdown','begin'], ['pointermove','update'], ['pointerup','end'], ['pointercancel','end']]) {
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
    const entry = [phase, scaled((e.clientX-r.left)/r.width), scaled((e.clientY-r.top)/r.height)];
    if (phase === 'update' && queue.at(-1)?.[0] === 'update') queue.pop();
    queue.push(entry); flushTouches();
    if (phase === 'end') pointer = undefined;
  }, {capture: true});
}
const apk = document.getElementById('apk'), message = document.getElementById('install-status');
apk.onchange = async () => {
  const file = apk.files[0]; if (!file) return;
  apk.disabled = true;
  try {
    message.textContent = 'Installing ' + file.name;
    const {withAdb} = await import('./install.js');
    const bytes = new Uint8Array(await file.arrayBuffer());
    await withAdb(key, adb => adb.install(bytes));
    message.textContent = 'Installed ' + file.name;
  } catch (e) { message.textContent = e.message; }
  finally { apk.value = ''; apk.disabled = false; }
};
const panel = document.getElementById('network');
async function events(){
  if (!panel.open) return;
  try {
    const r = await fetch('events', {headers:{Authorization:'Bearer '+key}});
    if (r.ok) document.getElementById('events').textContent = (await r.json()).join('\n');
  } finally { if (panel.open) timer = setTimeout(events,1000); }
}
let timer;
panel.ontoggle = () => { clearTimeout(timer); if (panel.open) events(); };

if (window.parent !== window && new URLSearchParams(location.search).has('embedded')) {
  document.body.classList.add('embedded');
}
