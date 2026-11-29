import { NetPanel } from './analysis.mjs';
import { connectFiles } from './local-files.js';
import { CatalogPanel } from './catalog.mjs';
import { apkInfo } from '../node/apk.mjs';
import { withAdb } from '../install.js';

const $ = id => document.getElementById(id);
const key = location.hash.slice(1);
const headers = { Authorization: 'Bearer ' + key };
const frame = document.createElement('iframe');
frame.title = 'Android running on this computer';
frame.id = 'local-display';
frame.src = '../?embedded=1' + location.hash;
$('screen-wrap').replaceChildren(frame);
for (const id of ['machine', 'android-box', 'nav', 'android-dev']) $(id).hidden = false;
for (const id of ['console-box', 'tools-bar', 'phases']) $(id).hidden = true;
document.body.dataset.mode = 'local';
for (const link of document.querySelectorAll('a[href^="../"]')) {
  link.href = new URL(link.getAttribute('href'), 'https://1vcian.me/Vetro/app/');
}
document.querySelector('.app-foot span').textContent = 'Android runs on this computer through Vetro Connect.';
$('boot-info').textContent = 'Vetro Connect manages this Android session.';
$('adb-status').textContent = 'Commands run on the local Android device.';
let pending = Promise.resolve();
function device(operation) {
  const job = pending.then(() => withAdb(key, operation));
  pending = job.catch(() => {});
  return job;
}
const shell = (cmd, options) => device(adb => adb.shell(cmd, options));
connectFiles(shell);
$('tools').open = true;
async function open(pkg) {
  if (!/^[A-Za-z0-9_.]+$/.test(pkg)) throw Error('Invalid package name');
  return device(async adb => {
    const resolved = await adb.shell('cmd package resolve-activity --brief -a android.intent.action.MAIN -c android.intent.category.LAUNCHER ' + pkg);
    const component = resolved.stdout.trim().split('\n').pop();
    if (!/^[\w.]+\/[\w.$]+$/.test(component)) throw Error('No launcher activity for ' + pkg);
    const result = await adb.shell("am start -W -n '" + component + "'");
    if (result.exitCode || /Error:/.test(result.stdout + result.stderr)) throw Error(result.stderr || result.stdout);
    return {component};
  });
}
async function install(bytes, name, progress) {
  await device(adb => adb.install(bytes, {name, onProgress: (sent, total) => progress?.({fraction: sent / total})}));
}
const catalog = new CatalogPanel({
  box: $('catalog-box'), list: $('catalog-list'), note: $('catalog-note'),
  advancedBox: $('catalog-advanced'), advancedList: $('catalog-advanced-list'),
}, {shell, open, install});
async function installFile(file) {
  if (!file) return;
  $('apk-status').textContent = 'Installing ' + file.name;
  try {
    const bytes = new Uint8Array(await file.arrayBuffer());
    const info = await apkInfo(bytes);
    await install(bytes, file.name);
    $('apk-status').textContent = 'Installed ' + info.package;
    try {
      await open(info.package);
      $('apk-status').textContent += ' · opened';
    } catch (err) { $('apk-status').textContent += ' · ' + err.message; }
    await catalog.refresh();
  } catch (err) { $('apk-status').textContent = err.message; }
}
$('apk-file').onchange = e => { installFile(e.target.files[0]); e.target.value = ''; };
function allowDrop(el) {
  el.ondragover = e => e.preventDefault();
  el.ondrop = e => { e.preventDefault(); installFile(e.dataTransfer.files[0]); };
}
allowDrop($('apk-drop'));
frame.onload = () => { if (frame.contentDocument) allowDrop(frame.contentDocument); };
for (const [id, target] of [['nav-back','back'], ['nav-home','home'], ['power','wake']]) {
  $(id).onclick = () => frame.contentDocument?.getElementById(target)?.click();
}
$('nav-recents').onclick = () => shell('input keyevent KEYCODE_APP_SWITCH').catch(e => { $('status').textContent = e.message; });
$('adb-shell').onsubmit = async e => {
  e.preventDefault();
  const cmd = $('adb-cmd').value.trim();
  if (!cmd) return;
  const out = $('adb-out');
  out.textContent += '$ ' + cmd + '\n';
  try { const r = await shell(cmd); out.textContent += r.stdout + r.stderr; }
  catch (err) { out.textContent += err.message + '\n'; }
};

const network = document.createElement('pre');
$('tab-net').append(network);
const inspector = new NetPanel({
  state: {downloads: []},
  setStatus: text => { $('status').textContent = text; },
  async call(op, args) {
    const clear = op === 'capture-clear';
    const action = clear ? 'clear' : op === 'request' ? args.index : op;
    const r = await fetch('../inspect/' + action, {headers, method: clear ? 'POST' : 'GET'});
    if (!r.ok) throw Error('Network inspection failed');
    if (clear) return;
    return op === 'pcapng' ? new Uint8Array(await r.arrayBuffer()) : op === 'har' ? r.text() : r.json();
  },
});
$('tab-timeline').replaceChildren(document.createTextNode('Android event log'), document.createElement('pre'));
$('tab-replay').textContent = 'Instruction recording and replay require the browser emulator.';
const browserTools = document.createElement('a');
browserTools.href = 'https://1vcian.me/Vetro/app/?gateway=' + encodeURIComponent(location.origin);
browserTools.textContent = 'Open the browser emulator for Binder/TLS inspection, SQLite editing and instruction replay (separate Android session)';
browserTools.target = '_blank';
browserTools.rel = 'noopener noreferrer';
$('tools-body').append(browserTools);
let tab = 'net';
for (const button of $('tabs').querySelectorAll('[data-tab]')) {
  button.onclick = () => {
    tab = button.dataset.tab;
    for (const item of $('tabs').querySelectorAll('[data-tab]')) {
      const selected = tab === item.dataset.tab;
      item.setAttribute('aria-selected', String(selected));
      $('tab-' + item.dataset.tab).hidden = !selected;
    }
    if (tab === 'timeline') {
      const out = $('tab-timeline').querySelector('pre');
      out.textContent = 'Reading…';
      shell('logcat -b events -d -t 80 -v time').then(r => { out.textContent = r.stdout || r.stderr; }, e => { out.textContent = e.message; });
    }
  };
}
let catalogStarted = false;
async function refresh() {
  try {
    const response = await fetch('../status', {headers});
    if (!response.ok) throw Error('Open Vetro from Vetro Connect to reconnect.');
    const state = await response.json();
    $('progress-text').textContent = 'Local Android · ' + state.status;
    $('status').textContent = state.internet ? 'External internet on' : 'Guest offline';
    if (state.port && !catalogStarted) {
      catalogStarted = true;
      catalog.load(new URL("../catalog/v1.json", location.href).href, state.version).then(ok => {
        if (ok) return catalog.refresh();
        $('catalog-note').textContent = 'App catalog unavailable. You can still install an APK above.';
        $('catalog-box').hidden = false;
      });
    }
    if ($('tools').open && tab === 'net') {
      const data = await inspector.app.call('requests');
      inspector.update(data, null);
      const r = await fetch('../events', {headers});
      if (r.ok) network.textContent = (await r.json()).join('\n') || 'Waiting for DNS queries and connections…';
    }
  } catch (err) { $('progress-text').textContent = err.message; }
  setTimeout(refresh, 1500);
}
refresh();
