import { mountDisplay } from './display.js';
import { takeLocalKey } from './app/local-key.mjs';

// The key, then out of the address bar and the history (local-key.mjs).
const key = takeLocalKey();
const status = document.querySelector('#status');
const controls = [...document.querySelectorAll('#bar button')];
const display = mountDisplay(document.querySelector('#screen'), {
  base: new URL('./', location.href), key,
  onStatus: text => { status.textContent = text; },
  onReady: on => { for (const button of controls) button.disabled = !on; },
  // The embedded phone's layout (style.css): the screen's aspect ratio as
  // shown (turned or not), and the navigation buttons when Android draws none.
  onSize(width, height, layout) {
    const root = document.documentElement;
    root.style.setProperty('--screen-ratio', String(width / height));
    root.dataset.screen = layout.orientation;
    root.dataset.keys = layout.pageKeys ? 'page' : 'system';
  },
});
for (const id of ['back', 'home', 'wake']) document.getElementById(id).onclick = () => display.key(id);
// Android has no Recents key on a keyboard: the key event through adb, as the workspace does.
document.getElementById('recents').onclick = async () => {
  try {
    const {withAdb} = await import('./install.js');
    await withAdb(key, adb => adb.shell('input keyevent KEYCODE_APP_SWITCH'));
  } catch (e) { status.textContent = e.message; }
};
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
