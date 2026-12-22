import { NetPanel } from './analysis.mjs';
import { connectFiles } from './local-files.js';
import { CatalogPanel } from './catalog.mjs';
import { FdroidPanel } from './fdroid.mjs';
import { apkInfo } from '../node/apk.mjs';
import { CATALOG_URL } from '../node/catalog.mjs';
import { FDROID_APK_BASE, FDROID_INDEX_URL, FDROID_REPO } from '../node/fdroid.mjs';
import { withAdb } from '../install.js';
import { mountDisplay } from '../display.js';
import { takeLocalKey } from './local-key.mjs';

// Loaded from Vetro Connect (http://127.0.0.1:<port>/machine/app/main.mjs),
// either by Connect's own copy of the page or by the site with
// `?gateway=http://127.0.0.1:<port>#local=<key>` (web/app/start.mjs).
const $ = id => document.getElementById(id);
const base = new URL('../', import.meta.url);
// The key, then out of the address bar and the history (local-key.mjs).
const key = takeLocalKey();
const headers = { Authorization: 'Bearer ' + key };
const local = (path) => new URL(path, base);
const screen = document.createElement('div');
screen.id = 'local-display';
screen.title = 'Android running on this computer';
$('screen-wrap').replaceChildren(screen);
const display = mountDisplay(screen, {
  base, key,
  onStatus: text => { $('progress-text').textContent = 'Local phone · ' + text; },
  // Laid out like the embedded phone (app.css, "The local Android"): the
  // screen at its aspect ratio as shown (turned or not), and Back, Home and
  // Recents in the strip under it when Android draws none (rotation.mjs's
  // systemNavBar; app.css follows html[data-keys]).
  onSize(width, height, layout) {
    const root = document.documentElement;
    root.style.setProperty('--screen-ratio', String(width / height));
    root.dataset.screen = layout.orientation;
    root.dataset.keys = layout.pageKeys ? 'page' : 'system';
  },
});
for (const id of ['machine', 'android-box', 'nav', 'vol', 'android-dev']) $(id).hidden = false;
for (const id of ['console-box', 'tools-bar', 'phases']) $(id).hidden = true;
document.body.dataset.mode = 'local';
if (location.origin === base.origin) for (const link of document.querySelectorAll('a[href^="../"]')) {
  link.href = new URL(link.getAttribute('href'), 'https://1vcian.me/Vetro/app/');
}
document.querySelector('.app-foot span').textContent = 'Android runs on this computer through Vetro Connect.';
$('boot-info').textContent = 'Vetro Connect manages this Android session.';
$('adb-status').textContent = 'Commands run on the local phone.';
let pending = Promise.resolve();
function device(operation) {
  const job = pending.then(() => withAdb(key, operation));
  pending = job.catch(() => {});
  return job;
}
const shell = (cmd, options) => device(adb => adb.shell(cmd, options));
const filePanel = connectFiles(shell);
$('tools').open = false;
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
const catalogDeps = {shell, open, install};
const catalog = new CatalogPanel({
  box: $('catalog-box'), list: $('catalog-list'), note: $('catalog-note'),
  advancedBox: $('catalog-advanced'), advancedList: $('catalog-advanced-list'),
}, catalogDeps);
const fdroidParams = new URLSearchParams(location.search);
const fdroidDisabled = fdroidParams.get('fdroid') === '0';
const fdroidIndexUrl = fdroidDisabled ? null : (fdroidParams.get('fdroid') || FDROID_INDEX_URL);
const fdroidApkBase = fdroidDisabled ? null : (fdroidParams.get('fdroidApk') || FDROID_APK_BASE);
const fdroidRepoBase = fdroidParams.get('fdroidRepo') || FDROID_REPO;
let fdroid = null;
if (fdroidIndexUrl && fdroidApkBase && $('fdroid-pane')) {
  fdroid = new FdroidPanel({
    box: $('fdroid-pane'), search: $('fdroid-search'), cats: $('fdroid-cats'),
    meta: $('fdroid-meta'), list: $('fdroid-list'), more: $('fdroid-more'), note: $('fdroid-note'),
    installedList: $('installed-list'), installedMeta: $('installed-meta'), installedCount: $('installed-count'),
  }, catalogDeps, {
    indexUrl: fdroidIndexUrl, apkBase: fdroidApkBase, repoBase: fdroidRepoBase,
    fallbackCatalog: catalog,
    onChanged: () => catalog.refresh(),
    onInstalledChange: apps => filePanel.setInstalledApps(apps),
  });
  const setCatalogTab = (which) => {
    $('tab-fdroid').setAttribute('aria-selected', String(which === 'fdroid'));
    $('tab-installed').setAttribute('aria-selected', String(which === 'installed'));
    $('tab-featured').setAttribute('aria-selected', String(which === 'featured'));
    $('fdroid-pane').hidden = which !== 'fdroid';
    $('installed-pane').hidden = which !== 'installed';
    $('catalog-featured-pane').hidden = which !== 'featured';
    if (which === 'installed') fdroid.refresh();
    else if (which === 'fdroid') fdroid.ensureLoaded();
  };
  $('tab-fdroid').addEventListener('click', () => setCatalogTab('fdroid'));
  $('tab-installed').addEventListener('click', () => setCatalogTab('installed'));
  $('tab-featured').addEventListener('click', () => setCatalogTab('featured'));
  fetch(fdroidIndexUrl, {method: 'HEAD'}).then(r => {
    if (r.ok) {
      $('catalog-tabs').hidden = false;
      $('catalog-box').hidden = false;
      setCatalogTab('fdroid');
    }
  }).catch(() => {});
}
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
    await fdroid?.refresh();
  } catch (err) { $('apk-status').textContent = err.message; }
}
$('apk-file').onchange = e => { installFile(e.target.files[0]); e.target.value = ''; };
function allowDrop(el) {
  el.ondragover = e => e.preventDefault();
  el.ondrop = e => { e.preventDefault(); installFile(e.dataTransfer.files[0]); };
}
allowDrop($('apk-drop'));
allowDrop(screen);
for (const [id, target] of [['nav-back','back'], ['nav-home','home'], ['power','wake']]) {
  $(id).onclick = () => display.key(target);
}
$('nav-recents').onclick = () => shell('input keyevent KEYCODE_APP_SWITCH').catch(e => { $('status').textContent = e.message; });
$('vol-down').onclick = () => shell('input keyevent KEYCODE_VOLUME_DOWN').catch(e => { $('status').textContent = e.message; });
$('vol-up').onclick = () => shell('input keyevent KEYCODE_VOLUME_UP').catch(e => { $('status').textContent = e.message; });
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
    const r = await fetch(local('inspect/' + action), {headers, method: clear ? 'POST' : 'GET'});
    if (!r.ok) throw Error('Network inspection failed');
    if (clear) return;
    return op === 'pcapng' ? new Uint8Array(await r.arrayBuffer()) : op === 'har' ? r.text() : r.json();
  },
});
// Decrypting HTTPS from outside needs the browser emulator.
if ($('net-empty-https')) $('net-empty-https').hidden = true;
$('tab-timeline').replaceChildren(document.createTextNode('Android event log'), document.createElement('pre'));
$('tab-replay').textContent = 'Instruction recording and replay require the browser emulator.';
if ($('tab-mem')) $('tab-mem').textContent = 'Process memory scanning and VM pause require the browser emulator.';
if ($('vm-pause')) $('vm-pause').hidden = true;
const browserTools = document.createElement('a');
browserTools.href = 'https://1vcian.me/Vetro/app/?gateway=' + encodeURIComponent(base.origin);
browserTools.textContent = 'Open the browser emulator for Memory Scanner, Binder/TLS inspection, SQLite editing and instruction replay (separate Android session)';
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
    const response = await fetch(local('status'), {headers, cache: 'no-store'});
    if (!response.ok) throw Error('Open Vetro from Vetro Connect to reconnect.');
    const state = await response.json();
    $('status').textContent = state.internet ? 'External internet on' : 'Guest offline';
    if (state.port && !catalogStarted) {
      catalogStarted = true;
      // Connect's page reads the catalog through Connect; the site reads it
      // directly, like the browser emulator does.
      catalog.load(location.origin === base.origin ? local('catalog/v1.json').href : CATALOG_URL, state.version).then(async ok => {
        if (ok) await catalog.refresh();
        else {
          $('catalog-note').textContent = 'App catalog unavailable. You can still install an APK above.';
          $('catalog-box').hidden = false;
        }
        await fdroid?.refresh();
      });
    }
    if ($('tools').open && tab === 'net') {
      const data = await inspector.app.call('requests');
      inspector.update(data, null);
      const r = await fetch(local('events'), {headers});
      if (r.ok) network.textContent = (await r.json()).join('\n') || 'Waiting for DNS queries and connections…';
    }
  } catch (err) { $('progress-text').textContent = err.message; }
  setTimeout(refresh, 1500);
}
refresh();
