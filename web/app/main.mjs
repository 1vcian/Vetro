// The Vetro page: starts the machine in the Worker (worker.mjs), shows the
// virtio-gpu scanout and the cursor, the serial console, and sends keyboard,
// mouse/touch and the power button to the guest. No bundler and no
// dependencies: ES modules served as they are (tools/web-serve.mjs).
//
// Zero-choice start (M10, launch.mjs): `app/` asks nothing. It starts Vetro's
// AOSP image at once with the defaults (the default image, the light device
// profile, the prebuilt snapshot or the one saved in OPFS) and shows only the
// screen, one progress line (`#progress-text`), the Power button, the Apps
// panel and the APK drop; everything else (boot phases, adb, console, file
// manager, analysis tabs, Save state, Delete saved data) is under the
// "Tools" toggle, closed. `?os=linux` starts the Linux demo the same way.
// `?advanced=1` shows the setup form with every option (and the Tools open)
// and starts only with `&autostart=1`. A browser that cannot run Vetro gets
// a notice instead of a silent failure (`#unsupported`, `vetroState.support`).
//
// URL parameters, in both modes:
//   ?os=linux|android&kernel=URL&initrd=URL&disk=URL&cmdline=...&pointer=multitouch&webgpu=1
//   &snapshot=0 (no snapshot cache) &persist=0 (non-persistent disks)
//   &files=/tmp,/root (file manager roots) &nofiles=1 (no file manager)
//
// File manager (M8, ADR 0020): panel next to the screen with the tree of
// the roots (`window.vetroFiles.setRoots([...])`: by hand today; with
// Android they will be set by detecting the foreground app).
//
// Analysis (M7, M10, ADR 0023): below the screen the panels of the network
// inspector, of the input→effects timeline and of recording/replay
// (analysis.mjs); `window.vetroAnalysis` for the tests.
//
// Screen: with the scanout off a message explains that the guest is not
// drawing and a button types `timeout 30 vetro-dev drm-hold` in the console
// (test pattern, see DEMO_COMMAND).
//
// Persistence (M6, ADR 0017): the Worker saves the machine snapshot and the
// disk overlay in OPFS; at the second boot it resumes from the snapshot.
// The state can also be read from `window.vetroState` (for browser tests).
//
// Vetro's AOSP image (M5/M6, ADR 0028): the default (or the "System"
// selector) and `&manifest=URL` (default: the newest version published on R2,
// the others offered in the field, ANDROID_VERSIONS). The
// panel next to the screen has the Apps catalog and the place to drop an APK
// (also on the screen), which the Worker installs with the ADB client and
// opens; under Tools, the boot phases read from the console and the home
// screen, the adb status and an `adb shell` line. `window.vetroAndroid` for tests. The first start
// downloads the prebuilt snapshot at the home screen (ADR 0031) with a
// progress bar; `&cold=1` (or the "cold boot" box) boots from scratch.
//
// App catalog (M6, ADR 0033): in the Android panel, the suggested apps of
// catalog/v1.json on R2 (`&catalog=URL` to use another one; hidden if it
// can't be loaded) with Install -> download and SHA-256 check -> adb install
// (the same path as a drop, without opening) -> Open. `window.vetroCatalog`
// for tests.
//
// Device profiles (M10, ADR 0035): `&profile=phone` (or the "Device profile"
// menu, or a profile JSON file) fills screen and RAM and gives the Worker the
// profile's bootloader parameters and after-boot adb commands
// (web/node/profiles.mjs, starters in web/app/profiles/).
//
// Accelerated graphics (ADR 0037, 0047): `&gpu=webgl` with the AOSP image runs the
// guest's GLES on the browser's GPU (WebGL2 in the Worker); frames arrive as
// ImageBitmaps. Without WebGL2 the Worker keeps SwiftShader by itself and
// says so; `&gpu=swiftshader` asks for SwiftShader; without the parameter the
// mode is DEFAULT_GPU (web/node/android.mjs). `window.vetroState.gpu` holds the
// mode and the counters.

import { absAxis, BUTTONS, CTRL_KEYS, evdevCode, isPasteShortcut, macEditKey, META_KEYS, NAV_KEYS, PASTE_KEYS, VOLUME_KEYS } from './keymap.mjs';
import { AudioPlayer } from './audio.mjs';
import { wheelDrag, wheelMotion } from './wheel.mjs';
import { normRotation, rotateSource, screenLayout, systemNavBar, toPhysical } from './rotation.mjs';
import { keyToBytes, Terminal } from './terminal.mjs';
import { Canvas2DRenderer, WebGpuRenderer } from './display.mjs';
import { FilePanel } from './files.mjs';
import { AnalysisPanels, download } from './analysis.mjs';
import { ANDROID_CORES, ANDROID_MACHINE, phoneOnlineCores, ANDROID_VERSIONS, DEFAULT_GPU, DEFAULT_MANIFEST, imageHasAudio, landscapeNavKeys, olderImageNote, olderImages, PHASES } from '../node/android.mjs';
import { CatalogPanel } from './catalog.mjs';
import { FdroidPanel } from './fdroid.mjs';
import { AdbConsole } from './adb-console.mjs';
import { APP_ID, CATALOG_URL } from '../node/catalog.mjs';
import { FDROID_APK_BASE, FDROID_INDEX_URL, FDROID_REPO } from '../node/fdroid.mjs';
import { DEFAULT_GATEWAY } from '../node/relay.mjs';
import { FETCH_TIMEOUT_MS, withTimeout } from '../node/prebuilt.mjs';
import { stallText } from '../node/stall.mjs';
import { autoCpus, blockedLine, browserIssues, coldBootReason, CONFIRM_LINE, DEMO_VIDEO, downloadRate, EMBED_PROFILE, formSwitchHref, holdMachineLock, launchPlan, MACHINE_LOCK_WAIT_MS, MACHINE_WAIT_STATUS, MACHINE_WAIT_TEXT, mustConfirm, probeBrowser } from './launch.mjs';
import { appLauncher, appProblem, EMBED_READY, embedRequest, homeAfterRestore, homeAgain, prebuiltRequest } from './embed.mjs';
import { Lifecycle, previousEnd, resumedText, resumeLabel, SESSION_KEY, sessionMarker, SILENT_TEXT } from './lifecycle.mjs';
import { DEFAULT_PROFILE, parseProfile, PREBUILT_PROFILES, profileAdbCommands, profileBootParams, profileUrl, STARTER_PROFILES } from '../node/profiles.mjs';

const $ = (id) => document.getElementById(id);
const form = $('setup');
const screen = $('screen');
const cursorCanvas = $('cursor');
const consoleEl = $('console');
const statusEl = $('status');
let worker = null;
let renderer = null;
let audio = null;
let fb = { width: 0, height: 0 };
let cursor = null;
let pointerKind = 'tablet';
/**
 * The page follows the guest display's rotation (ADR 0081; on by default,
 * `?rotate=0` turns it off, `?rotate=watch` picks the other source):
 * `rotation` is the display's Surface.ROTATION_* as the guest reports it
 * (worker.mjs, `rotation` messages); the frame stays physical, the canvas
 * is turned (web/app/rotation.mjs). Off: always 0, the page as before.
 */
const ROTATE_SOURCE = rotateSource(new URLSearchParams(location.search).get('rotate'));
const ROTATE = !!ROTATE_SOURCE;
let rotation = 0;
/** The dpi the system uses (the profile's), for systemNavBar; null: not Android. */
let screenDensity = null;
/**
 * The image draws its own navigation keys on a landscape phone screen too
 * (ADR 0081: Launcher3 patched; `landscapeNavKeys` of the image in
 * ANDROID_VERSIONS). Images so far do not: the page keeps its keys there.
 */
let imageNavKeys = false;
/**
 * The rotation source has spoken (ADR 0081): from then on `rotation` is the
 * guest's own, not the page's assumption. An image's keys on a naturally
 * landscape phone are there only while it is not turned, so until the page
 * knows which way the screen is it keeps its own keys.
 */
let rotationWatched = false;
/** The shown size last posted to an embedding page (`vetro:screen`). */
let shownSaid = '';
/** State visible to tests: how the machine started, saved snapshots, disks. */
const vetroState = (window.vetroState = { boot: null, snapshots: [], disks: [], stopped: null });
let startedAt = 0;
/**
 * Responsiveness as the user feels it (read by tests/web/android-chrome.mjs):
 * frames drawn and their cost, and for each press on the screen the time to
 * the next frame drawn (`frameMs`) and when the Worker applied it
 * (`appliedMs`, from the Worker's stats). Times are page milliseconds.
 */
const perf = (vetroState.perf = { frames: 0, pixels: 0, drawMs: 0, maxDrawMs: 0, taps: [], frameLog: [] });
const PERF_LOG = 600;
/** Absolute time (ms since the epoch, fractional), comparable between the page and the Worker. */
const absNow = () => performance.timeOrigin + performance.now();

// ---- File manager ------------------------------------------------------------

const DEFAULT_ROOTS = ['/tmp', '/root', '/etc'];
const ANDROID_ROOTS = ['/data/data', '/data/local/tmp', '/sdcard/Download'];
let rpcId = 0;
const rpcPending = new Map();
/** A file manager operation in the Worker: a Promise of the result. */
function rpc(op, args) {
  return new Promise((ok, ko) => {
    if (!worker) return ko(new Error('machine off'));
    const id = ++rpcId;
    rpcPending.set(id, { ok, ko });
    worker.postMessage({ type: 'files', id, op, args });
  });
}
const filePanel = new FilePanel({
  box: $('files-box'),
  status: $('files-status'),
  roots: $('files-roots'),
  tree: $('files-tree'),
  path: $('files-path'),
  info: $('files-info'),
  mode: $('files-mode'),
  save: $('files-save'),
  reload: $('files-reload'),
  content: $('files-content'),
  message: $('files-message'),
}, rpc);
let pendingRoots = DEFAULT_ROOTS;
let rootsFromUrl = false;
/** For the tests and for whoever sets the roots (the foreground app). */
window.vetroFiles = {
  panel: filePanel,
  setRoots: (roots) => {
    pendingRoots = roots;
    return filePanel.status.state === 'Ready' ? filePanel.setRoots(roots) : Promise.resolve();
  },
  state: () => filePanel.snapshot(),
};

const setStatus = (t) => {
  statusEl.textContent = t;
  statusEl.title = t;
  // The last status lines, for the tests and measurements (vetroState).
  const log = (vetroState.statusLog ??= []);
  log.push(`${(performance.now() / 1000).toFixed(1)} ${t}`);
  if (log.length > 100) log.shift();
};

/**
 * The one line the user reads (zero-choice page): what the machine is doing,
 * in plain words. `fraction`: a number for a progress bar, null for a busy
 * bar, undefined for no bar; `kind` 'error' colours it.
 */
function progress(text, fraction = undefined, kind = '') {
  const bar = $('progress-bar');
  $('progress-text').textContent = text;
  $('progress-line').dataset.kind = kind;
  bar.hidden = fraction === undefined;
  if (fraction === null) bar.removeAttribute('value');
  else if (fraction !== undefined) bar.value = fraction;
  vetroState.progress = text;
  embedNote(text, fraction, kind);
  // The screen's "starting" note must not outlive a failure.
  if (kind === 'error') $('screen-android').textContent = 'Vetro stopped: the line at the top of the page says why.';
}

/** The notes under the progress line, by kind ('profile', 'cold'), in order. */
const progressNotes = new Map();
/**
 * A note under the progress line that stays while the line changes: why
 * this start is not the usual one (`cold`: a cold boot and its reason;
 * `profile`: a device profile that does not exist). Null removes it.
 * Embedded, a note keeps the frame's note up longer (`embedNote`).
 */
/** What the page says while the phone waits for a part of its disk (ADR 0099, amendment). */
export const DISK_WAIT_TEXT = 'Waiting for the network: the phone needs a part of its disk that has not arrived, and is paused until it does. It goes on by itself when the connection is back; reloading the page resumes it from its last save.';

/** Said for a while once the phone goes on (ADR 0099, amendment). */
const DISK_RESUMED_TEXT = 'The network is back: the phone resumed.';
let diskNoteTimer = null;

function progressNote(kind, text) {
  if (text) progressNotes.set(kind, text);
  else progressNotes.delete(kind);
  const all = [...progressNotes.values()].join(' ');
  const n = $('progress-note');
  n.textContent = all;
  n.hidden = !all;
  vetroState.progressNote = all || null;
}

/** The pages a lazily restored phone lacked at first (ADR 0078). */
let lazyPages = 0;
/** When the machine's Worker last sent its stats (every 500 ms while it runs). */
let lastStatsAt = 0;
/**
 * A lazily restored phone whose machine's Worker stops sending stats is
 * blocked in a fetch of a piece of its memory (ADR 0078): the network is
 * slow or gone. The page says so; the note goes with the next stats.
 */
const LAZY_STALL_MS = 4000;
setInterval(() => {
  const l = vetroState.stats?.lazy;
  if (!l || l.done || vetroState.stopped || !lastStatsAt || performance.now() - lastStatsAt < LAZY_STALL_MS) return;
  progressNote('lazy', 'Waiting for the network: the phone needs a part of its memory that has not arrived yet. It goes on by itself when the connection is back; reloading the page keeps what has arrived.');
}, 1000);
/**
 * A lazily restored phone (`?lazy=1`, ADR 0078) says, under the progress
 * line, that it is still arriving and how much of its memory is here; the
 * note goes once all of it is.
 */
function lazyNote(l) {
  lazyPages = Math.max(lazyPages, l.pagesLeft ?? 0);
  if (l.failed) return progressNote('lazy', 'The rest of the phone could not be downloaded: reload the page.');
  if (l.done || !l.pagesLeft || !lazyPages) return progressNote('lazy', null);
  const pct = Math.floor(100 * (1 - l.pagesLeft / lazyPages));
  progressNote('lazy', `The phone is still arriving (${pct}% of its memory here): a screen it has not shown yet may pause for a moment.`);
}

// ADR 0088 (and its amendment): what the visitor is told when the phone
// cannot be saved, when it is close to what this page can hold, and when a
// disk write did not fit.
const SAVE_TITLE = $('save').title;
/** The note of a refused save: `since` is the last save's ISO time, or null. */
function saveRefusedText(since) {
  const when = since ? new Date(since).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' }) : null;
  return `This phone could not be saved in this browser: what you have done ${when ? `since ${when}` : 'in this visit'} will be lost if you reload or close this page. Keep the page open to keep it.`;
}
const STORAGE_WARNING = 'This phone is close to what this page can hold: large installs may not be saved, and a very large one may stop it.';
// ADR 0107: the phone's memory could not be had, usually because the page
// before this one (a reload) still holds its memory in the same renderer.
const MACHINE_MEMORY_TEXT = 'The browser has not given back the memory of the page before this one yet, so the phone could not start. Reload the page once more, or close this tab and open Vetro in a new one: your saved phone is kept.';
const STORAGE_FULL_TEXT = 'This page cannot hold more of the phone\'s storage, so the phone stopped before a write that did not fit. Reload the page to resume from the last saved phone.';

// ---- Page lifecycle (ADR 0091) ------------------------------------------------

/** The machine's state as the page knows it (lifecycle.mjs), once the machine lock is held. */
let lifecycle = null;

/** Diagnostics asked of the Worker, by id (ADR 0099). */
const diagWaiting = new Map();
let diagId = 0;

/**
 * Where the page and its Worker are (ADR 0099, "Where a download stops"),
 * for a test whose phone does not arrive, or a visitor's developer tools:
 * the Worker's own answer (its download's step and age, bytes received and
 * verified, the time spent hashing, writing and recording; or that it did
 * not answer within `ms`, its event loop held), the page's lifecycle and
 * progress, the storage estimate, and the origin's Web Locks (held and
 * waited for: other pages and frames of the site that run a phone).
 */
async function diagnostics({ ms = 5000, deep = false, probeMs = 30_000 } = {}) {
  const id = ++diagId;
  // ADR 0106: `deep` adds the machine's interrupts and virtio queues and the
  // guest's own view (a new adb stream, else the console): tens of seconds.
  if (deep) ms = Math.max(ms, 2 * probeMs + 15_000);
  const fromWorker = worker
    ? await new Promise((ok) => {
      const t = setTimeout(() => {
        diagWaiting.delete(id);
        ok(`no answer in ${ms / 1000} s: the Worker's event loop is held`);
      }, ms);
      diagWaiting.set(id, (d) => {
        clearTimeout(t);
        ok(d);
      });
      worker.postMessage({ type: 'diag', id, deep, probeMs });
    })
    : 'no Worker';
  const estimate = await navigator.storage?.estimate?.().catch((e) => String(e)) ?? null;
  const locks = await navigator.locks?.query?.().then((q) => ({ held: q.held.map((l) => `${l.name} (${l.mode})`), pending: q.pending.map((l) => `${l.name} (${l.mode})`) }), (e) => String(e)) ?? null;
  return {
    worker: fromWorker,
    page: { visibility: document.visibilityState, embedded: window.top !== window, lifecycle: lifecycle?.state ?? null, progress: vetroState.progress ?? null, download: androidState.prebuilt ?? null },
    storage: estimate && typeof estimate === 'object' ? { usageMiB: Math.round(estimate.usage / 2 ** 20), quotaMiB: Math.round(estimate.quota / 2 ** 20) } : estimate,
    locks,
  };
}
window.vetroDiag = diagnostics;
/** How the previous page on this site ended ('discarded', 'ended', or null), read at the start. */
let previousPage = null;
/** This visitor's last save in this browser (ISO: restored, or made in this visit), or null. */
let lastOwnSaveIso = null;
/** This page set the running marker (SESSION_KEY) and has not cleared it. */
let markerSet = false;
/** localStorage, which may be unavailable (blocked, a sandboxed frame): then no marker. */
const local = {
  get: (k) => { try { return localStorage.getItem(k); } catch { return null; } },
  set: (k, v) => { try { localStorage.setItem(k, v); } catch {} },
  del: (k) => { try { localStorage.removeItem(k); } catch {} },
};

function showLifecycle() {
  vetroState.lifecycle = { ...lifecycle.snapshot(), previous: previousPage };
  progressNote('silent', lifecycle.state === 'silent' ? SILENT_TEXT : null);
}

/** What the state machine asks for, then the page's view of it. */
function lifecycleTick() {
  if (!lifecycle) return;
  for (const a of lifecycle.tick(performance.now())) {
    if (a.type === 'ping') worker?.postMessage({ type: 'ping' });
    else if (a.type === 'save') worker?.postMessage({ type: 'save', why: a.why });
  }
  showLifecycle();
}

/**
 * Called with the machine lock held, before the Worker starts: how the
 * previous page ended, the running marker set, the browser's lifecycle
 * events followed.
 */
function startLifecycle() {
  if (lifecycle) return;
  previousPage = previousEnd(local.get(SESSION_KEY), document.wasDiscarded);
  local.set(SESSION_KEY, sessionMarker(new Date().toISOString()));
  markerSet = true;
  lifecycle = new Lifecycle({ now: performance.now(), hidden: document.visibilityState === 'hidden' });
  const on = (f) => () => {
    f(performance.now());
    lifecycleTick();
  };
  document.addEventListener('visibilitychange', on((t) => lifecycle.visibility(document.visibilityState === 'hidden', t)));
  document.addEventListener('freeze', on((t) => lifecycle.freeze(t)));
  document.addEventListener('resume', on((t) => lifecycle.resume(t)));
  // A page that goes away cleanly clears the marker; one kept in the
  // back/forward cache and shown again sets it again.
  addEventListener('pagehide', () => {
    if (markerSet) local.del(SESSION_KEY);
  });
  addEventListener('pageshow', (e) => {
    if (e.persisted && markerSet) local.set(SESSION_KEY, sessionMarker(new Date().toISOString()));
  });
  setInterval(lifecycleTick, 1000);
  showLifecycle();
}

/** The machine stopped for good: the state, and the button that reloads it. */
function machineStopped(reason) {
  if (!lifecycle) return;
  lifecycle.stop(reason, performance.now());
  // Stopped in view of the visitor: the next start is not an abrupt end.
  local.del(SESSION_KEY);
  markerSet = false;
  const b = $('resume');
  b.textContent = resumeLabel(lastOwnSaveIso);
  b.hidden = false;
  showLifecycle();
}
$('resume').addEventListener('click', () => location.reload());

// ---- Embedded phone (ADR 0052) ------------------------------------------------

const embedded = () => document.documentElement.classList.contains('embed');
let embedNoteTimer = null;
/**
 * The catalog app an embedded phone keeps its screen covered for (`app=`):
 * a restored phone with another app in front (the demo phone's front app,
 * or the visitor's last one) is never shown before the requested app is.
 * Null once it is open, or could not be (`uncover`).
 */
let cover = null;
let coverTimer = null;
/** The last frame size drawn while covered (`screenDrawn`). */
let drawnWhileCovered = null;
/**
 * Embedded, the progress line is the only text on the page: over the whole
 * screen until the guest draws (`embed-ready`) and the app asked for is in
 * front (`cover`), then a pill at the top of the screen (clear of Android's
 * navigation bar) while something is going on, gone a moment after a final
 * message (longer with a `progressNote`, so it can be read), kept for an
 * error.
 */
function embedNote(text, fraction, kind) {
  if (!embedded()) return;
  clearTimeout(embedNoteTimer);
  const note = $('embed-note');
  // The question before the download stays until it is answered (askFirst).
  if (!$('confirm').hidden) {
    note.hidden = false;
    return;
  }
  note.hidden = !text && !cover;
  const linger = vetroState.progressNote ? EMBED_NOTE_LINGER_MS : 3000;
  if (text && !cover && kind !== 'error' && fraction === undefined) embedNoteTimer = setTimeout(() => { note.hidden = true; }, linger);
}
/** How long the frame's note stays after a final message when it carries a `progressNote`. */
const EMBED_NOTE_LINGER_MS = 15_000;

/** The requested app is in front (or will not be): the screen shows. */
function uncover() {
  if (!cover) return;
  cover = null;
  clearTimeout(coverTimer);
  vetroState.covered = false;
  if (drawnWhileCovered) screenDrawn(...drawnWhileCovered);
  embedNote($('progress-text').textContent, undefined, $('progress-line').dataset.kind);
}

/**
 * A frame of `width` x `height` is on the screen: the embedded box takes its
 * aspect ratio, and its orientation (in portrait Android draws its own
 * navigation bar, so the page's buttons only show in landscape).
 */
function screenDrawn(width, height) {
  const root = document.documentElement;
  // ADR 0081: with rotation, or an image that draws its keys in landscape
  // too, the page shows its keys exactly when the system shows none
  // (systemNavBar, the same rule for every profile and rotation); otherwise
  // the rule of ADR 0052 (the shown screen landscape).
  const rule = (ROTATE || imageNavKeys) && !!screenDensity;
  const shown = screenLayout(width, height, rotation, { systemBar: rule ? systemNavBar(width, height, screenDensity, rotation, { landscapeKeys: imageNavKeys && rotationWatched }) : null });
  root.classList.toggle('keys-rule', rule);
  root.dataset.keys = shown.pageKeys ? 'page' : 'system';
  root.style.setProperty('--screen-ratio', String(shown.ratio));
  root.dataset.screen = shown.orientation;
  if (shown.turn) root.dataset.turn = shown.turn;
  else delete root.dataset.turn;
  // ADR 0081: the page around an embedded phone is told the shown size, so
  // it can give the frame the turned proportions (docs/user/embedding.md).
  const said = `${shown.width}x${shown.height}`;
  if (ROTATE && embedded() && parent !== window && said !== shownSaid) {
    shownSaid = said;
    parent.postMessage({ type: 'vetro:screen', width: shown.width, height: shown.height, rotation }, '*');
  }
  if (cover) drawnWhileCovered = [width, height];
  else root.classList.add('embed-ready');
}

const panels = new AnalysisPanels({ post: (msg, transfer = []) => worker?.postMessage(msg, transfer), setStatus, openApp: (pkg) => catalogDeps.open(pkg, null) });

// ---- Console ---------------------------------------------------------------

// While replaying the console tail of a snapshot the terminal does not
// answer (the saved session had already answered ESC[6n: repeating it
// would be an extra input for the guest).
let replaying = false;
const term = new Terminal({ onReply: (s) => !replaying && worker?.postMessage({ type: 'serial', text: s }) });
let consoleDirty = false;

function renderConsole() {
  consoleDirty = false;
  const atBottom = consoleEl.scrollTop + consoleEl.clientHeight >= consoleEl.scrollHeight - 4;
  consoleEl.textContent = term.text();
  if (atBottom) consoleEl.scrollTop = consoleEl.scrollHeight;
}

consoleEl.addEventListener('keydown', (e) => {
  const bytes = keyToBytes(e);
  if (bytes === null) return;
  e.preventDefault();
  worker?.postMessage({ type: 'serial', text: bytes });
});
consoleEl.addEventListener('paste', (e) => {
  e.preventDefault();
  const text = e.clipboardData.getData('text').replaceAll('\r\n', '\r').replaceAll('\n', '\r');
  worker?.postMessage({ type: 'serial', text });
});

// ---- Screen ----------------------------------------------------------------

/** A portrait screen as shown (device profiles, ADR 0035; a turned display, ADR 0081) fits the window's height. */
function fitScreen() {
  const shown = screenLayout(fb.width, fb.height, rotation);
  $('screen-wrap').style.maxWidth = fb.width && shown.orientation === 'portrait' ? `calc(85vh * ${shown.ratio})` : '';
}

/**
 * The guest display turned (ADR 0081): the canvas turns with it, at once
 * (the frame already drawn is the turned one, or will be shortly). A wheel
 * drag in progress was in the old frame: it ends.
 */
function setRotation(r, watching = false) {
  r = normRotation(r);
  vetroState.rotation = r;
  const first = watching && !rotationWatched;
  if (watching) vetroState.rotationWatch = rotationWatched = true;
  if (!ROTATE) return;
  if (r === rotation) {
    // The source's first word, the screen as assumed: the keys' rule may now trust the image's.
    if (first && fb.width) screenDrawn(fb.width, fb.height);
    return;
  }
  rotation = r;
  wheelTouch.end();
  fitScreen();
  if (fb.width) screenDrawn(fb.width, fb.height);
  placeCursor();
}

function placeCursor() {
  // A touchscreen guest draws no cursor; a turned canvas has none either.
  if (!cursor || !cursor.resource || !fb.width || rotation) {
    cursorCanvas.hidden = true;
    screen.classList.remove('guest-cursor');
    return;
  }
  const k = screen.clientWidth / fb.width;
  cursorCanvas.hidden = false;
  screen.classList.add('guest-cursor');
  cursorCanvas.style.width = `${64 * k}px`;
  cursorCanvas.style.height = `${64 * k}px`;
  cursorCanvas.style.left = `${(cursor.x - cursor.hotX) * k}px`;
  cursorCanvas.style.top = `${(cursor.y - cursor.hotY) * k}px`;
}
new ResizeObserver(placeCursor).observe(screen);

/** A frame of the accelerated path: an ImageBitmap drawn by WebGL2 in the Worker. */
function onFrame3d(msg) {
  if (!vetroState.firstFrame) vetroState.firstFrame = performance.now() - startedAt;
  $('screen-off').hidden = true;
  if (msg.width !== fb.width || msg.height !== fb.height) {
    fb = { width: msg.width, height: msg.height };
    renderer.resize(fb.width, fb.height);
    fitScreen();
    placeCursor();
  }
  const t = performance.now();
  renderer.drawBitmap(msg.bitmap);
  screenDrawn(msg.width, msg.height);
  msg.bitmap.close();
  const now = performance.now();
  const g = (vetroState.gpu ??= { mode: 'webgl' });
  g.frames = (g.frames ?? 0) + 1;
  // The same responsiveness record as the 2D path (a whole frame each time).
  perf.frames++;
  perf.pixels += msg.width * msg.height;
  perf.drawMs += now - t;
  perf.maxDrawMs = Math.max(perf.maxDrawMs, now - t);
  perf.frameLog.push({ t: now, x: 0, y: 0, w: msg.width, h: msg.height, workerMs: msg.at ? absNow() - msg.at : null });
  if (perf.frameLog.length > PERF_LOG) perf.frameLog.shift();
  for (const tap of perf.taps) if (tap.frameMs === null) tap.frameMs = now - tap.t;
}

function onFrame(msg) {
  if (msg.off) {
    $('screen-off').hidden = false;
    renderer.clear();
    return;
  }
  if (!vetroState.firstFrame) vetroState.firstFrame = performance.now() - startedAt;
  $('screen-off').hidden = true;
  if (msg.width !== fb.width || msg.height !== fb.height) {
    fb = { width: msg.width, height: msg.height };
    renderer.resize(fb.width, fb.height);
    fitScreen();
    placeCursor();
  }
  const t = performance.now();
  renderer.draw(msg.rect, msg.pixels);
  screenDrawn(fb.width, fb.height);
  const now = performance.now();
  const drawMs = now - t;
  perf.frames++;
  perf.pixels += msg.rect.width * msg.rect.height;
  perf.drawMs += drawMs;
  perf.maxDrawMs = Math.max(perf.maxDrawMs, drawMs);
  perf.frameLog.push({ t: now, x: msg.rect.x, y: msg.rect.y, w: msg.rect.width, h: msg.rect.height, workerMs: msg.at ? absNow() - msg.at : null });
  if (perf.frameLog.length > PERF_LOG) perf.frameLog.shift();
  for (const tap of perf.taps) if (tap.frameMs === null) tap.frameMs = now - tap.t;
}

// Scanout off: with the test kernel the guest does not draw until a program
// uses DRM. The button types in the console a command of the test guest
// that draws the known pattern of `vetro-dev drm-hold`
// (tests/boot/tests/devices.rs) and holds it until a line arrives on stdin
// (Enter in the console) or for 30 s of guest time (BusyBox `timeout`):
// the shell is free again either way, and once DRM is closed the scanout
// turns off again.
const DEMO_COMMAND = 'timeout 30 vetro-dev drm-hold';
$('screen-demo').addEventListener('click', () => {
  worker?.postMessage({ type: 'serial', text: `${DEMO_COMMAND}\r` });
  consoleEl.focus();
});

function onCursor(msg) {
  cursor = msg;
  if (msg.image) {
    cursorCanvas.getContext('2d').putImageData(new ImageData(msg.image, 64, 64), 0, 0);
  }
  placeCursor();
}

// ---- Input -----------------------------------------------------------------

// Every input carries the page's absolute time `t`: the Worker measures how
// long it waited before reaching the machine (not part of the guest input).
const send = (msg) => worker?.postMessage({ ...msg, t: absNow() });
const held = new Set();

screen.addEventListener('keydown', (e) => {
  // ADR 0098: the paste shortcut is neither sent nor prevented, so the
  // browser's paste event follows (pasteFromShortcut below).
  if (osValue() === 'android' && isPasteShortcut(e, IS_MAC)) {
    if (e.repeat) return;
    // Cmd is Meta to Android, which takes Meta pressed alone as "all apps":
    // a Ctrl press while it is down makes it a combination.
    if (META_KEYS.some((c) => held.has(c))) {
      send({ type: 'key', code: CTRL_KEYS[0], down: true });
      send({ type: 'key', code: CTRL_KEYS[0], down: false });
    }
    return;
  }
  // ADR 0098: on a Mac, Cmd+C/X/A/Z are Ctrl+letter to Android. The whole
  // press now: Chrome sends no keyup for a letter released while Cmd is down.
  const edit = osValue() === 'android' ? macEditKey(e, IS_MAC) : null;
  if (edit !== null) {
    e.preventDefault();
    if (e.repeat) return;
    pressGuestCtrl(edit, e.shiftKey);
    return;
  }
  const code = evdevCode(e.code);
  if (code === undefined) return;
  e.preventDefault();
  // Autorepeat is done by the guest (EV_REP): not the browser's repeats.
  if (e.repeat || held.has(code)) return;
  held.add(code);
  send({ type: 'key', code, down: true });
});
screen.addEventListener('keyup', (e) => {
  const code = evdevCode(e.code);
  if (code === undefined) return;
  e.preventDefault();
  held.delete(code);
  send({ type: 'key', code, down: false });
});
screen.addEventListener('blur', () => {
  for (const code of held) send({ type: 'key', code, down: false });
  held.clear();
});

// ---- Clipboard (ADR 0098) ----------------------------------------------------

const IS_MAC = /Mac|iPhone|iPad/.test(navigator.platform ?? '');
/**
 * The last text the page set as the guest's clipboard (in memory, this
 * session only): the shortcut bringing the same text again pastes the
 * guest's own clipboard, which may hold text copied in the phone since.
 */
let lastPasted = null;

/** The clipboard's actions, for the tests (vetroAndroid.state().clipboard). */
const clipLog = [];

/**
 * Ctrl+`key` on the guest's keyboard (with Shift if `shift`). A held Cmd
 * (Meta) is released after Ctrl goes down, so Android sees neither Meta
 * alone (the app list) nor Meta+Ctrl+key (its text fields act on Ctrl+key
 * with no other modifier).
 */
function pressGuestCtrl(key, shift = false) {
  const ctrlHeld = CTRL_KEYS.some((c) => held.has(c));
  const [ctrl] = PASTE_KEYS;
  const SHIFT = 42;
  if (!ctrlHeld) send({ type: 'key', code: ctrl, down: true });
  for (const c of META_KEYS) {
    if (!held.has(c)) continue;
    held.delete(c);
    send({ type: 'key', code: c, down: false });
  }
  const shiftNeeded = shift && !held.has(SHIFT);
  if (shiftNeeded) send({ type: 'key', code: SHIFT, down: true });
  send({ type: 'key', code: key, down: true });
  setTimeout(() => {
    send({ type: 'key', code: key, down: false });
    if (shiftNeeded) send({ type: 'key', code: SHIFT, down: false });
    if (!ctrlHeld) send({ type: 'key', code: ctrl, down: false });
  }, NAV_HOLD_MS);
}

/** Ctrl+V on the guest's keyboard. */
function pressGuestPaste() {
  pressGuestCtrl(PASTE_KEYS[1]);
}

/**
 * The computer's text into the phone: Android's clipboard set to it, then
 * Ctrl+V in the guest. `how` is 'shortcut' (the same text as last time only
 * presses Ctrl+V) or 'button'.
 */
async function pasteIntoPhone(text, how) {
  const entry = { op: 'paste', how, chars: text.length, at: performance.now() };
  clipLog.push(entry);
  if (!text) {
    entry.result = 'no text';
    setStatus("paste: your computer's clipboard has no text");
    return entry;
  }
  try {
    if (how === 'shortcut' && text === lastPasted) entry.result = 'guest clipboard';
    else {
      setStatus(`paste: sending ${text.length} characters to the phone`);
      const r = await adbRequest('clip-set', { text });
      lastPasted = text;
      entry.result = 'set';
      entry.ms = Math.round(performance.now() - entry.at);
      entry.via = r.via;
      entry.startMs = r.startMs;
      entry.shellMs = r.shellMs;
    }
    pressGuestPaste();
    setStatus(entry.result === 'set' ? `pasted ${text.length} characters into the phone` : "pasted the phone's own clipboard (your computer's text was already pasted)");
  } catch (e) {
    entry.result = 'error';
    entry.error = e.message;
    setStatus(`paste: ${e.message}`);
  }
  return entry;
}

// The paste shortcut on the screen: the browser hands over the text of this
// paste only (no permission needed). The target is the document: the screen
// is not an editable element.
document.addEventListener('paste', (e) => {
  if (document.activeElement !== screen || osValue() !== 'android') return;
  e.preventDefault();
  pasteIntoPhone(e.clipboardData?.getData('text/plain') ?? '', 'shortcut');
});

$('clip-paste')?.addEventListener('mousedown', (e) => e.preventDefault());
$('clip-paste')?.addEventListener('click', async () => {
  let text;
  try {
    text = await navigator.clipboard.readText();
  } catch (e) {
    clipLog.push({ op: 'paste', how: 'button', result: 'error', error: e.message });
    setStatus(`paste: the browser did not let the page read the clipboard (${e.message})`);
    return;
  }
  pasteIntoPhone(text, 'button');
});

/** Copy: the guest clipboard's text to the computer's (inside the click: the write starts now, its text follows). */
async function copyFromPhone() {
  const entry = { op: 'copy', at: performance.now() };
  clipLog.push(entry);
  const text = adbRequest('clip-get').then((r) => {
    entry.answered = performance.now() - entry.at;
    if (r.text === undefined) throw new Error(r.empty ? "the phone's clipboard is empty" : "the phone's clipboard holds no text");
    entry.chars = r.text.length;
    entry.ms = Math.round(performance.now() - entry.at);
    entry.via = r.via;
    entry.startMs = r.startMs;
    entry.shellMs = r.shellMs;
    return r.text;
  });
  try {
    entry.write = 'started';
    await navigator.clipboard.write([new ClipboardItem({ 'text/plain': text.then((t) => new Blob([t], { type: 'text/plain' })) })]);
    entry.result = 'copied';
    setStatus(`copied ${entry.chars} characters from the phone to your computer`);
  } catch (e) {
    const why = await text.then(() => e.message, (err) => err.message);
    entry.result = 'error';
    entry.error = why;
    setStatus(`copy: ${why}`);
  }
  return entry;
}
$('clip-copy')?.addEventListener('mousedown', (e) => e.preventDefault());
$('clip-copy')?.addEventListener('click', () => copyFromPhone());

/**
 * The pointer on the touchscreen's axes. The box of a turned canvas
 * (getBoundingClientRect) is the screen as shown: the position in it goes
 * back to the physical screen (ADR 0081).
 */
function abs(e) {
  const r = screen.getBoundingClientRect();
  const [x, y] = toPhysical((e.clientX - r.left) / r.width, (e.clientY - r.top) / r.height, rotation);
  return [absAxis(x), absAxis(y)];
}

/**
 * Feedback of a press drawn by the page at once: the guest may take a
 * noticeable time to redraw (it is an emulated phone), the ripple says the
 * press arrived.
 */
function ripple(e) {
  const wrap = $('screen-wrap');
  const r = wrap.getBoundingClientRect();
  const dot = document.createElement('div');
  dot.className = 'touch-ripple';
  dot.style.left = `${e.clientX - r.left}px`;
  dot.style.top = `${e.clientY - r.top}px`;
  dot.addEventListener('animationend', () => dot.remove());
  wrap.append(dot);
  perf.ripples = (perf.ripples ?? 0) + 1;
}

// Touchscreen contacts: pointerId -> slot (0..9).
const slots = new Map();
function slotFor(id) {
  if (!slots.has(id)) {
    const used = new Set(slots.values());
    let s = 0;
    while (used.has(s)) s++;
    if (s > 9) return null;
    slots.set(id, s);
  }
  return slots.get(id);
}

screen.addEventListener('pointerdown', (e) => {
  audio?.unlock();
  endWheelTouch();
  screen.focus({ preventScroll: true });
  screen.setPointerCapture(e.pointerId);
  e.preventDefault();
  const [x, y] = abs(e);
  perf.taps.push({ t: performance.now(), frameMs: null });
  if (perf.taps.length > 100) perf.taps.shift();
  ripple(e);
  if (pointerKind === 'multitouch') {
    const slot = slotFor(e.pointerId);
    if (slot !== null) send({ type: 'touch', slot, x, y, down: true });
    return;
  }
  send({ type: 'abs', x, y });
  const code = BUTTONS[e.button];
  if (code) send({ type: 'button', code, down: true });
});
screen.addEventListener('pointermove', (e) => {
  const [x, y] = abs(e);
  if (pointerKind === 'multitouch') {
    if (slots.has(e.pointerId)) send({ type: 'touch', slot: slots.get(e.pointerId), x, y, down: true });
    return;
  }
  send({ type: 'abs', x, y });
});
const release = (e) => {
  if (pointerKind === 'multitouch') {
    if (slots.has(e.pointerId)) {
      send({ type: 'touch', slot: slots.get(e.pointerId), x: 0, y: 0, down: false });
      slots.delete(e.pointerId);
    }
    return;
  }
  const code = BUTTONS[e.button];
  if (code) send({ type: 'button', code, down: false });
};
screen.addEventListener('pointerup', release);
screen.addEventListener('pointercancel', release);
screen.addEventListener('contextmenu', (e) => e.preventDefault());
// A direct touchscreen has no REL_WHEEL axis. Translate browser wheel and
// trackpad motion into a short contact on that same device, so Android scrolls
// the view under the pointer without adding a mouse or changing guest drivers.
// The contact goes down only once the motion is a drag (wheel.mjs): small
// trackpad motion is added up first, so it never becomes a tap. Its
// positions are on the screen as shown, turned back here (ADR 0081).
const wheelAt = (x, y) => toPhysical(x, y, rotation).map(absAxis);
const wheelTouch = wheelDrag({
  down(x, y) {
    const slot = slotFor('wheel');
    if (slot === null) return false;
    const [ax, ay] = wheelAt(x, y);
    send({ type: 'touch', slot, x: ax, y: ay, down: true });
  },
  move(x, y) {
    const [ax, ay] = wheelAt(x, y);
    send({ type: 'touch', slot: slots.get('wheel'), x: ax, y: ay, down: true });
  },
  up() {
    send({ type: 'touch', slot: slots.get('wheel'), x: 0, y: 0, down: false });
    slots.delete('wheel');
  },
});
const endWheelTouch = () => wheelTouch.end();
screen.addEventListener('blur', endWheelTouch);
screen.addEventListener('wheel', (e) => {
  e.preventDefault();
  if (pointerKind !== 'multitouch') {
    if (e.deltaY) send({ type: 'wheel', delta: e.deltaY < 0 ? 1 : -1 });
    return;
  }
  if (slots.size && !wheelTouch.active) return;
  const r = screen.getBoundingClientRect();
  const [dx, dy] = wheelMotion(e, r.width, r.height);
  wheelTouch.wheel(dx, dy, (e.clientX - r.left) / r.width, (e.clientY - r.top) / r.height);
}, { passive: false });

const power = $('power');
power.addEventListener('pointerdown', () => send({ type: 'power', down: true }));
power.addEventListener('pointerup', () => send({ type: 'power', down: false }));
power.addEventListener('pointerleave', (e) => e.buttons && send({ type: 'power', down: false }));

// Built-in hardware edge keys inside ?embed=1 (Vol +, Vol −, Power / Lock).
const embedPower = $('embed-power');
if (embedPower) {
  embedPower.addEventListener('mousedown', (e) => e.preventDefault());
  embedPower.addEventListener('pointerdown', () => { audio?.unlock(); send({ type: 'power', down: true }); });
  embedPower.addEventListener('pointerup', () => send({ type: 'power', down: false }));
  embedPower.addEventListener('pointerleave', (e) => e.buttons && send({ type: 'power', down: false }));
}
for (const dir of ['up', 'down']) {
  const b = $(`embed-vol-${dir}`);
  if (!b) continue;
  b.addEventListener('mousedown', (e) => e.preventDefault());
  b.addEventListener('click', () => $(`vol-${dir}`)?.click());
}

// Back, Home and Recents (Android only). The image navigates by gestures
// (the tablet taskbar): swipes from the screen's edge, hardly usable with a
// mouse on a slow guest. The buttons press keys instead (NAV_KEYS).
const NAV_HOLD_MS = 80;
for (const [name, codes] of Object.entries(NAV_KEYS)) {
  const b = $(`nav-${name}`);
  // The keyboard focus stays on the screen.
  b.addEventListener('mousedown', (e) => e.preventDefault());
  b.addEventListener('click', () => {
    audio?.unlock();
    for (const code of codes) send({ type: 'key', code, down: true });
    setTimeout(() => {
      for (const code of [...codes].reverse()) send({ type: 'key', code, down: false });
    }, NAV_HOLD_MS);
  });
}

for (const [name, codes] of Object.entries(VOLUME_KEYS)) {
  const b = $(`vol-${name}`);
  if (!b) continue;
  b.addEventListener('mousedown', (e) => e.preventDefault());
  b.addEventListener('click', () => {
    audio?.unlock();
    for (const code of codes) send({ type: 'key', code, down: true });
    setTimeout(() => {
      for (const code of [...codes].reverse()) send({ type: 'key', code, down: false });
    }, NAV_HOLD_MS);
  });
}

const muteBtn = $('mute');
if (muteBtn) {
  muteBtn.addEventListener('mousedown', (e) => e.preventDefault());
  muteBtn.addEventListener('click', () => {
    if (!audio) return;
    audio.unlock();
    const muted = audio.toggleMute();
    muteBtn.setAttribute('aria-pressed', String(muted));
    muteBtn.textContent = muted ? 'Muted' : 'Sound';
  });
}

// ---- Boot ------------------------------------------------------------------

function source(urlField, fileField) {
  const f = form.elements[fileField].files[0];
  if (f) return { file: f };
  const u = form.elements[urlField].value.trim();
  return u ? { url: new URL(u, location.href).href } : null;
}

function fmtStats(s) {
  const parts = [
    `${(s.steps / 1e6).toFixed(0)} M instructions`,
    `guest ${s.guestSecs.toFixed(2)} s`,
    `${s.mips.toFixed(1)} MIPS`,
    ...(s.speed > 1 ? [`speed ×${s.speed}`] : []),
  ];
  if (s.memory) parts.push(`memory ${(s.memory / 2 ** 20).toFixed(0)} MiB`);
  for (const [i, d] of s.disks.entries()) {
    const ov = d.overlay ? ` (persistent, gen. ${d.overlay.generation})` : '';
    parts.push(`vd${String.fromCharCode(97 + i)}: ${d.fills} blocks, ${d.http.requests} reads, cow ${d.dirtyClusters}${ov}`);
  }
  if (s.feeder.served) parts.push(`disk wait ${(s.feeder.waitMs / 1000).toFixed(1)} s`);
  if (s.jit) parts.push(`JIT ${s.jit.modules} modules`);
  return parts.join(' · ');
}

// ---- AOSP: boot phases and adb ---------------------------------------------------

const osValue = () => form.elements.os.value;

// ---- Device profiles (ADR 0035) ----------------------------------------------

/** Starter profiles (web/app/profiles), parsed, by id; a loaded file goes under its own id. */
const profiles = new Map();
const profileSelect = form.elements.profile;

/** The selected profile, or null while the starters are loading. */
const selectedProfile = () => profiles.get(profileSelect.value) ?? null;

/** Fills screen, RAM and the note from the selected profile. */
function applyProfile() {
  const p = selectedProfile();
  if (!p) return;
  const el = form.elements;
  el.width.value = String(p.screen.width);
  el.height.value = String(p.screen.height);
  el.ramMiB.value = String(p.ramMiB);
  // The ready-made snapshot note is about the profiles that have one.
  const prebuilt = PREBUILT_PROFILES.includes(p.id);
  $('prebuilt-note').hidden = !prebuilt;
  $('profile-note').textContent = `${p.description || p.name} ` + (prebuilt ? ''
    : 'Ready-made snapshots are published for the light, full-resolution and light phone profiles: with this one the first start is usually a cold boot ' +
      '(about 15 minutes with one core, about 10 with two), then later starts resume in seconds from the snapshot saved in the browser.');
}

function addProfile(p, selected = false) {
  profiles.set(p.id, p);
  let opt = [...profileSelect.options].find((o) => o.value === p.id);
  if (!opt) {
    opt = document.createElement('option');
    opt.value = p.id;
    profileSelect.append(opt);
  }
  opt.textContent = `${p.name} (${p.screen.width} x ${p.screen.height}, ${p.screen.density} dpi, ${p.ramMiB} MiB)`;
  if (selected) profileSelect.value = p.id;
}

/** Loads the starter profiles; `wanted` is an id or profile URL (`profile=`). */
async function loadProfiles(wanted) {
  for (const id of STARTER_PROFILES) {
    try {
      const r = await fetch(profileUrl(id, location.href));
      if (!r.ok) throw new Error(`status ${r.status}`);
      addProfile(parseProfile(await r.text()), id === (wanted ?? DEFAULT_PROFILE));
    } catch (e) {
      setStatus(`device profile ${id}: ${e.message ?? e}`);
    }
  }
  // A hosted app can supply the same validated profile as the file picker,
  // without changing Vetro's starter profiles or resizing an already-booted guest.
  if (wanted && !profiles.has(wanted) && /[/.]/.test(wanted)) {
    try {
      const r = await fetch(new URL(wanted, location.href));
      if (!r.ok) throw new Error(`status ${r.status}`);
      const p = parseProfile(await r.text());
      addProfile(p, true);
      wanted = p.id;
    } catch (e) {
      setStatus(`device profile ${wanted}: ${e.message ?? e}`);
    }
  }
  if (wanted && !profiles.has(wanted)) {
    // Said on the progress line when the phone starts (`start`), not only in the status.
    vetroState.profileWarning = `There is no device profile "${wanted}": the phone uses the ${selectedProfile()?.id ?? DEFAULT_PROFILE} profile`;
    setStatus(vetroState.profileWarning);
  }
  if (osValue() === 'android') {
    applyProfile();
    // An explicit `ram=` in the URL wins over the profile's RAM.
    const ram = new URLSearchParams(location.search).get('ram');
    if (ram) form.elements.ramMiB.value = ram;
  }
}

profileSelect.addEventListener('change', applyProfile);
form.elements.profileFile.addEventListener('change', async (e) => {
  const f = e.target.files[0];
  if (!f) return;
  try {
    addProfile(parseProfile(await f.text()), true);
    applyProfile();
    setStatus(`device profile ${profileSelect.value} loaded from ${f.name}`);
  } catch (err) {
    setStatus(`${f.name}: ${err.message ?? err}`);
  }
});

function showOs() {
  const android = osValue() === 'android';
  $('android-fields').hidden = !android;
  $('linux-fields').hidden = android;
  const el = form.elements;
  if (android) {
    // The default machine until the profiles are loaded (loadProfiles applies the selected one).
    el.ramMiB.value = String(ANDROID_MACHINE.ramMiB);
    el.width.value = String(ANDROID_MACHINE.width);
    el.height.value = String(ANDROID_MACHINE.height);
    applyProfile();
    el.pointer.value = 'multitouch';
    el.net.checked = true;
    if (!el.manifestUrl.value) el.manifestUrl.value = DEFAULT_MANIFEST;
    syncVersion();
    if (!rootsFromUrl) pendingRoots = ANDROID_ROOTS;
    showPrebuiltHint();
  } else {
    el.ramMiB.value = '1024';
    el.width.value = '1280';
    el.height.value = '800';
    el.pointer.value = 'tablet';
    if (!rootsFromUrl) pendingRoots = DEFAULT_ROOTS;
  }
}
for (const r of form.elements.os) r.addEventListener('change', showOs);
// The published image versions (the first is the default) in a selector that
// fills the manifest field; the field still takes any URL ("other").
form.elements.androidVersion.prepend(...ANDROID_VERSIONS.map((v) => new Option(v.label, v.manifest)));
const syncVersion = () => {
  const url = form.elements.manifestUrl.value.trim();
  form.elements.androidVersion.value = ANDROID_VERSIONS.some((v) => v.manifest === url) ? url : '';
};
/** ADR 0087: whether the image was named in the address or chosen by the visitor. */
let manifestChosen = false;
form.elements.androidVersion.addEventListener('change', () => {
  manifestChosen = true;
  const v = form.elements.androidVersion.value;
  if (!v) return;
  form.elements.manifestUrl.value = v;
  showPrebuiltHint();
});

const mibText = (n) => `${(n / 2 ** 20).toFixed(0)} MiB`;
/** Download time at a given rate (bytes/s), as text. */
const etaText = (bytes, rate) => {
  const s = bytes / rate;
  return s < 90 ? `${Math.max(1, Math.round(s))} s` : `${(s / 60).toFixed(0)} min`;
};

/**
 * The size of the prebuilt snapshot for the default image, from the hint the
 * site build writes next to the app (`android-prebuilt.json`, ADR 0031): the
 * Worker still looks it up by its own key, the hint only sets expectations.
 */
let prebuiltHint;
let prebuiltNote; // the generic text, for versions without a hint
async function showPrebuiltHint() {
  if (prebuiltHint === undefined) {
    prebuiltHint = null;
    try {
      const r = await fetch(new URL('android-prebuilt.json', location.href), { cache: 'no-cache' });
      if (r.ok) prebuiltHint = await r.json();
    } catch {}
  }
  const h = prebuiltHint;
  const manifest = form.elements.manifestUrl.value.trim() || DEFAULT_MANIFEST;
  prebuiltNote ??= $('prebuilt-note').textContent;
  if (!h?.size || new URL(h.manifest).href !== new URL(manifest, location.href).href) {
    $('prebuilt-note').textContent = prebuiltNote;
    return;
  }
  $('prebuilt-note').textContent = `First start: the home screen is downloaded as a ready-made snapshot of the machine (${mibText(h.size)}: ` +
    `about ${etaText(h.size, 25e6)} at 25 MB/s, ${etaText(h.size, 6e6)} at 6 MB/s), kept in the browser's private storage (OPFS), ` +
    'then it resumes in seconds; later starts download nothing again. The disk is read in pieces with HTTP Range as the system needs it.';
}

/** AOSP state for tests: phases, home screen, adb, installs. */
const androidState = { phases: [], booted: null, adb: { state: 'none' }, installs: [], prebuilt: null, clipboard: clipLog, drops: [] };
let adbId = 0;
const adbPending = new Map();

/**
 * An ADB request to the Worker: a Promise of the result. `onProgress(msg)`
 * receives the request's `adb-progress` messages ({ text, fraction? });
 * `onStarted()` is called when the phone starts it (one at a time).
 */
function adbRequest(op, args = {}, transfer = [], onProgress = null, onStarted = null) {
  return new Promise((ok, ko) => {
    if (!worker) return ko(new Error('machine off'));
    const id = ++adbId;
    adbPending.set(id, { ok, ko, op, onProgress, onStarted, started: false });
    worker.postMessage({ type: 'adb', id, op, ...args }, transfer);
  });
}

// ---- App catalog (ADR 0033) -------------------------------------------------------

const catalogDeps = {
  // The same Worker path as a dropped APK, without opening it (the card offers Open).
  install: async (bytes, name, onProgress) => {
    const buf = bytes.buffer.byteLength === bytes.byteLength ? bytes.buffer : bytes.slice().buffer;
    const t0 = performance.now();
    const r = await adbRequest('install', { bytes: buf, name, open: false }, [buf], onProgress);
    androidState.installs.push({ name, source: 'catalog', ...r, ms: performance.now() - t0 });
    return r;
  },
  open: async (pkg, launcher) => {
    const r = await adbRequest('open', { package: pkg, launcher });
    // The memory scanner's list follows the app, wherever it was opened from.
    panels.mem.appOpened(pkg);
    return r;
  },
  shell: (cmd) => adbRequest('shell', { cmd }),
};
const catalog = new CatalogPanel({
  box: $('catalog-box'),
  list: $('catalog-list'),
  advancedBox: $('catalog-advanced'),
  advancedList: $('catalog-advanced-list'),
  note: $('catalog-note'),
}, {
  ...catalogDeps,
  // The Installed tab, the memory scanner and the file manager name the new app too.
  install: async (...args) => {
    const r = await catalogDeps.install(...args);
    fdroid?.refresh();
    return r;
  },
});

// F-Droid catalog + Installed apps tabs: on localhost uses the local dev proxy
// if available, otherwise defaults to Vetro's R2 index + Cloudflare Worker APK
// proxy (overridable with ?fdroid= and ?fdroidApk=; disable with ?fdroid=0).
const fdroidUrlParam = new URLSearchParams(location.search);
const fdroidDisabled = fdroidUrlParam.get('fdroid') === '0';
const isLocalHost = location.hostname === '127.0.0.1' || location.hostname === 'localhost';
const fdroidIndexUrl = fdroidDisabled ? null : (fdroidUrlParam.get('fdroid') || (isLocalHost ? new URL('/fdroid/fdroid-index.json', location.href).href : FDROID_INDEX_URL));
const fdroidApkBase = fdroidDisabled ? null : (fdroidUrlParam.get('fdroidApk') || (isLocalHost ? new URL('/fdroid/apk', location.href).href : FDROID_APK_BASE));
const fdroidRepoBase = fdroidUrlParam.get('fdroidRepo') || FDROID_REPO;
let fdroid = null;
// Resolved once the page may download: at once, but on a phone or tablet only
// when the visitor says so (mustConfirm, at the end of this file).
let allow;
const goAhead = new Promise((ok) => (allow = ok));
if (fdroidIndexUrl && fdroidApkBase && $('fdroid-pane')) {
  fdroid = new FdroidPanel({
    box: $('fdroid-pane'),
    search: $('fdroid-search'),
    cats: $('fdroid-cats'),
    meta: $('fdroid-meta'),
    list: $('fdroid-list'),
    more: $('fdroid-more'),
    note: $('fdroid-note'),
    installedList: $('installed-list'),
    installedMeta: $('installed-meta'),
    installedCount: $('installed-count'),
  }, catalogDeps, {
    indexUrl: fdroidIndexUrl,
    apkBase: fdroidApkBase,
    repoBase: fdroidRepoBase,
    fallbackCatalog: catalog,
    onChanged: () => catalog.refresh(),
    onInstalledChange: (apps) => {
      panels.mem.setInstalledApps(apps);
      filePanel.setInstalledApps(apps);
    },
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
  // Activate F-Droid | Installed | Featured tabs when the index endpoint is available.
  goAhead.then(() => fetch(fdroidIndexUrl, { method: 'HEAD' })).then((r) => {
    if (r.ok) {
      $('catalog-tabs').hidden = false;
      $('catalog-box').hidden = false;
      setCatalogTab('fdroid');
    }
  }).catch(() => {});
}

window.vetroCatalog = {
  state: () => catalog.snapshot(),
  install: (id) => catalog.install(id),
  open: (id) => catalog.open(id),
  refresh: () => catalog.refresh(),
  fdroid: () => fdroid,
};

/** The catalog for the running image (its version from the image manifest). */
async function loadCatalogPanel(manifestUrl, catalogUrl) {
  let version = null;
  try {
    const r = await fetch(manifestUrl);
    if (r.ok) version = (await r.json()).version ?? null;
  } catch {}
  await catalog.load(catalogUrl, version);
  if (!catalog.loaded && plan.app) progress(`The app catalog could not be loaded (${catalog.error}). Reload the page to try again.`, undefined, 'error');
  if (androidState.adb.state === 'ready') await refreshCatalog();
}

/** Reads the phone's installed apps again, then opens the URL's app (`app=`) if it is the moment. */
async function refreshCatalog() {
  await catalog.refresh();
  await fdroid?.refresh();
  await launchApp?.();
}

async function installApk(bytes, name = 'app.apk') {
  $('apk-status').textContent = `${name}: sending to the Worker (${(bytes.byteLength / 1024).toFixed(0)} KiB)`;
  // An embedding page's ArrayBuffer belongs to another realm, so instanceof
  // fails even though it is transferable. Views still need their byte range.
  const buf = ArrayBuffer.isView(bytes) ? bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) : bytes;
  const t0 = performance.now();
  try {
    const r = await adbRequest('install', { bytes: buf, name }, [buf]);
    const entry = { name, ...r, ms: performance.now() - t0 };
    androidState.installs.push(entry);
    $('apk-status').textContent = `${r.info.package} installed (${(r.installMs / 1000).toFixed(1)} s) and opened (${(r.openMs / 1000).toFixed(1)} s): ${r.component ?? 'no main activity'}`;
    refreshCatalog();
    if (r.component) panels.mem.appOpened(r.info.package);
    screen.focus({ preventScroll: true });
    return entry;
  } catch (e) {
    androidState.installs.push({ name, error: e.message });
    $('apk-status').textContent = `${name}: ${e.message}`;
    throw e;
  }
}

// ---- Graphics diagnostics (ADR 0071) ------------------------------------------

/** Error kinds already announced (once each, a few in the status bar). */
const glAnnounced = new Set();
const mib1 = (n) => `${(n / 2 ** 20).toFixed(1)} MiB`;

/** The WebGL executor's error report: in vetroState, the console and Tools; new kinds announced once. */
function onGlErrors(errors, ring) {
  vetroState.gpu.errors = errors;
  vetroState.gpu.ring = ring;
  for (const k of errors.kinds) {
    if (glAnnounced.has(k.key)) continue;
    glAnnounced.add(k.key);
    const what = k.op ? `${k.error} in ${k.op}(${k.args.join(', ')})` : `${k.error}${k.note ? ` (${k.note})` : ''}`;
    console.warn(`vetro-gl: GL error ${what}, batch ${k.firstBatch}, frame ${k.frame}`);
    const where = k.op ? ` in ${k.op}` : '';
    const when = k.phase === 'restore' ? ' while restoring the phone' : '';
    if (glAnnounced.size <= 3) setStatus(`graphics: GL error ${k.error}${where}${when}; Tools > Capture graphics saves a file for a bug report`);
  }
  const n = errors.kinds.length;
  $('gl-diag').textContent = errors.checkEvery || errors.everyOp
    ? (n ? `GL errors: ${n} kind${n > 1 ? 's' : ''} (${errors.kinds.slice(0, 3).map((k) => k.key).join('; ')}${n > 3 ? '; …' : ''})` : 'no GL errors')
    : '';
}

/** The capture taken after the first GL error: offered for download. */
function onGlAutoCapture(msg) {
  vetroState.gpu = { ...(vetroState.gpu ?? {}), errorCapture: msg.error ? { error: msg.error } : { name: msg.name, info: msg.info } };
  if (msg.error) {
    console.warn(`vetro-gl: no capture after the error: ${msg.error}`);
    return;
  }
  $('gl-error-capture').hidden = false;
  $('gl-error-capture').title = `Captured after the first GL error: ${mib1(msg.info.size)}, ${msg.info.frames} frame(s)`;
}

/**
 * A graphics capture (web/app/gl-capture.mjs): `which` 'new' takes one now,
 * 'error' the one taken after the first GL error. Downloads it if
 * `save`; returns { name, info, bytes? }.
 */
async function glCapture({ which = 'new', frames = 3, ms = 3000, save = true, bytes = false } = {}) {
  const page = { profile: form.elements.profile?.value ?? null, url: location.href, devicePixelRatio: window.devicePixelRatio };
  const r = await panels.call('gl-capture', { which, frames, ms, page });
  const g = (vetroState.gpu ??= {});
  g.captures = [...(g.captures ?? []), { name: r.name, ...r.info }];
  if (save) download(r.bytes, r.name, 'application/gzip');
  return { name: r.name, info: r.info, ...(bytes ? { bytes: r.bytes } : {}) };
}

for (const [id, which] of [['gl-capture', 'new'], ['gl-error-capture', 'error']]) {
  $(id).addEventListener('click', async () => {
    const b = $(id);
    b.disabled = true;
    setStatus(which === 'new' ? 'graphics capture: recording the next frames…' : 'graphics capture: downloading');
    try {
      const r = await glCapture({ which });
      setStatus(`graphics capture ${r.name}: ${mib1(r.info.size)}, ${r.info.frames} frame(s), ${r.info.errors} GL error kind(s); attach it to the bug report`);
    } catch (e) {
      setStatus(`graphics capture failed: ${e.message ?? e}`);
    } finally {
      b.disabled = false;
    }
  });
}

window.vetroAndroid = {
  state: () => androidState,
  /** Graphics capture (ADR 0071): see glCapture; tools pass { save: false, bytes: true }. */
  glCapture,
  glErrors: () => vetroState.gpu?.errors ?? null,
  install: installApk,
  shell: (cmd) => adbRequest('shell', { cmd }),
  devices: () => adbRequest('devices'),
  /** ADR 0098, for the tests: what a drop of these files does (the drop handler's path). */
  drop: (files, opts) => onDroppedFiles(files, opts),
  /** ADR 0098, measurements: the next drops wait for the media scanner broadcast and time it ({ scanWait: true }). */
  dropOptions: (opts) => (dropOptions = { ...opts }),
  /** ADR 0098, for the tests: the Copy button's action (needs a user gesture in a page, not under CDP's userGesture). */
  copyFromPhone,
};

function renderPhases() {
  const list = $('phases');
  list.textContent = '';
  const seen = new Map(androidState.phases.map((p) => [p.phase, p]));
  const current = androidState.phases.at(-1)?.phase;
  for (const [name, label] of PHASES) {
    const li = document.createElement('li');
    li.textContent = label;
    const p = seen.get(name);
    if (p) {
      li.className = name === current && name !== 'booted' ? 'current' : 'done';
      const t = document.createElement('span');
      t.className = 't';
      t.textContent = `${p.guestSecs.toFixed(0)} s of guest time${p.wallMs !== undefined ? `, ${(p.wallMs / 1000).toFixed(0)} s wall` : ''}`;
      li.append(t);
    }
    list.append(li);
  }
}

/** Download of the prebuilt snapshot (ADR 0031): progress bar and text. */
/**
 * Once a phone is kept in this browser (downloaded or saved), asks it to keep
 * the site's storage under pressure (`navigator.storage.persist()`): without
 * it the browser may evict gigabytes of saved phones. Asked once;
 * `vetroState.storage` says how it went.
 */
function keepStorage() {
  if (vetroState.storage) return;
  vetroState.storage = { persisted: null };
  const s = navigator.storage;
  if (!s?.persist) {
    vetroState.storage.persisted = false;
    vetroState.storage.error = 'no navigator.storage.persist()';
    return;
  }
  s.persist().then((ok) => { vetroState.storage.persisted = ok; }, (e) => { vetroState.storage.persisted = false; vetroState.storage.error = String(e.message ?? e); });
}

function onPrebuilt(msg) {
  const box = $('prebuilt-box');
  const text = $('prebuilt-text');
  const bar = $('prebuilt-bar');
  const prev = androidState.prebuilt ?? {};
  androidState.prebuilt = { ...prev, ...msg };
  delete androidState.prebuilt.type;
  // A retry is shown until the next message (ADR 0099): bytes moving again.
  if (!msg.retry) delete androidState.prebuilt.retry;
  switch (msg.state) {
    case 'missing': {
      // In plain words: the graphics (no ready-made phone without WebGL2) or the server.
      const p = selectedProfile();
      const why = coldBootReason({ reason: msg.reason, gpu: vetroState.gpu?.mode ?? gpuMode(), why: vetroState.gpu?.why ?? null, profile: p?.name ?? p?.id ?? null, prebuilt: !!p && PREBUILT_PROFILES.includes(p.id) });
      vetroState.coldBootReason = why;
      $('boot-info').textContent = `${why}: the phone starts from scratch, about 15 minutes with one core (about 10 with two) before the home screen.`;
      // The line below changes with the boot's phases for 15 minutes: the
      // reason stays under it (and in the status line, without jargon).
      progressNote('cold', `${why}, so the phone starts from scratch.`);
      setStatus(`${why}: starting the phone from scratch`);
      progress(`${why}. Starting the phone from scratch: the first start takes about 15 minutes with one core (about 10 with two), later ones a few seconds…`, null);
      break;
    }
    case 'downloading': {
      box.hidden = false;
      if (msg.loaded === undefined) {
        bar.removeAttribute('value');
        text.textContent = `Downloading ${mibText(msg.size)}${msg.resumedFrom ? ` (resuming at ${mibText(msg.resumedFrom)})` : ''}…`;
        setStatus(text.textContent);
        progress(`Downloading the phone (${mibText(msg.size)}, only this once)…`, null);
        break;
      }
      bar.value = msg.loaded / msg.total;
      if (msg.retry) {
        // ADR 0099: the connection went quiet or broke; the download resumes
        // from its last verified piece after a pause.
        const why = msg.retry.stall ? stallText(msg.retry.ms).replace(/^n/, 'N') : 'The connection broke';
        text.textContent = `${mibText(msg.loaded)} of ${mibText(msg.total)} · ${why}: trying again (${msg.retry.attempt} of ${msg.retry.of})…`;
        progress(`Downloading the phone: ${mibText(msg.loaded)} of ${mibText(msg.total)}. ${why}: trying again (${msg.retry.attempt} of ${msg.retry.of})…`, msg.loaded / msg.total);
        break;
      }
      // No speed or time left until enough has come in to tell.
      const rate = downloadRate(msg);
      text.textContent = `${mibText(msg.loaded)} of ${mibText(msg.total)}` + (rate ? ` · ${(rate / 1e6).toFixed(1)} MB/s · about ${etaText(msg.total - msg.loaded, rate)} left` : '') +
        (msg.resumedFrom ? ` · resumed at ${mibText(msg.resumedFrom)}` : '');
      progress(`Downloading the phone: ${mibText(msg.loaded)} of ${mibText(msg.total)}` +
        (rate ? `, about ${etaText(msg.total - msg.loaded, rate)} left` : '') + ' (only this once)', msg.loaded / msg.total);
      break;
    }
    case 'done':
      keepStorage();
      bar.value = 1;
      // A lazy restore (ADR 0078) has only the part before the RAM so far.
      text.textContent = msg.lazy
        ? `Downloaded and verified the first ${mibText(msg.bytes)} of ${mibText(msg.size)} in ${(msg.ms / 1000).toFixed(0)} s; the rest arrives while the phone runs. Restoring…`
        : `Downloaded and verified: ${mibText(msg.size)} in ${(msg.ms / 1000).toFixed(0)} s${msg.retries ? ` (${msg.retries} retries)` : ''}. Restoring…`;
      setStatus(text.textContent);
      progress('Downloaded. Starting the phone…', null);
      break;
    case 'failed':
      box.hidden = false;
      text.textContent = `Download interrupted: ${msg.error}. Reload the page to resume it.`;
      progress(`The download stopped (${msg.error}). Reload the page to resume it.`, undefined, 'error');
      break;
  }
}

function onAndroidMessage(msg) {
  switch (msg.type) {
    case 'prebuilt':
      onPrebuilt(msg);
      return true;
    case 'progress':
      androidState.phases.push({ phase: msg.phase, label: msg.label, guestSecs: msg.guestSecs, wallMs: msg.wallMs });
      renderPhases();
      if (msg.phase === 'home') {
        androidState.home = { guestSecs: msg.guestSecs, wallMs: msg.wallMs, activity: msg.detail, colors: msg.colors, focusGuestSecs: msg.focusGuestSecs, scanoutReads: msg.scanoutReads };
        $('boot-info').textContent += ` · home screen at ${msg.guestSecs.toFixed(0)} s of guest time, ${(msg.wallMs / 60000).toFixed(1)} min wall`;
        setStatus('home screen up: the state is saved shortly (the next start resumes from here)');
        progressNote('cold', null);
        progress('Ready');
      } else if (msg.phase !== 'booted') {
        setStatus(`boot: ${msg.label} (${msg.guestSecs.toFixed(0)} s of guest time)`);
        progress(`Starting the phone from scratch (about 15 minutes with one core, about 10 with two, the first time): ${msg.label}…`, null);
      }
      return true;
    case 'booted':
      androidState.booted = { guestSecs: msg.guestSecs, wallMs: msg.wallMs };
      $('boot-info').textContent = `boot finished at ${msg.guestSecs.toFixed(0)} s of guest time, ${(msg.wallMs / 60000).toFixed(1)} min wall`;
      setStatus('boot finished: waiting for the home screen ("Vetro is starting…" comes first)');
      progress('Almost ready: waiting for the home screen…', null);
      return true;
    case 'adb-status': {
      const wasReady = androidState.adb.state === 'ready';
      androidState.adb = { state: msg.state, devices: msg.devices, error: msg.error, times: msg.times ?? androidState.adb.times };
      // Installed apps are read again whenever adb (re)connects (also after a
      // restore). An app the restored snapshot has opens first, without
      // waiting for that.
      if (msg.state === 'ready' && !wasReady) {
        launchApp?.();
        refreshCatalog();
        // `demo=1` without an app: the launcher must be in front; if the first
        // Home press was lost, press it again (homeAgain).
        if (vetroState.demoHome && !vetroState.homeChecked) {
          vetroState.homeChecked = true;
          adbRequest('shell', { cmd: 'dumpsys window | grep mCurrentFocus' }).then((r) => {
            vetroState.homeFocus = (r.stdout ?? '').trim();
            if (homeAgain({ demoHome: true, focus: r.stdout })) {
              vetroState.homeAgain = true;
              $('nav-home').click();
            }
          }).catch(() => {});
        }
      }
      const d = msg.devices?.[0];
      $('adb-status').textContent = msg.state === 'ready' ? `connected: ${d?.serial ?? '?'} (${d?.model ?? ''}, ${msg.banner?.props?.['ro.product.name'] ?? ''})`
        : msg.state === 'connecting' ? 'connecting to adbd…' : `waiting for adbd${msg.error ? ` (${msg.error})` : ''}`;
      return true;
    }
    case 'adb-progress': {
      const p = adbPending.get(msg.id);
      if (p?.onProgress) p.onProgress(msg);
      else $('apk-status').textContent = msg.text;
      return true;
    }
    case 'adb-started': {
      const p = adbPending.get(msg.id);
      if (p) {
        p.started = true;
        p.onStarted?.();
      }
      adbConsole.refresh();
      return true;
    }
    case 'adb-reply': {
      const p = adbPending.get(msg.id);
      adbPending.delete(msg.id);
      // The time is added only to results that are objects (not to lists).
      if (msg.ok) p?.ok(msg.result && typeof msg.result === 'object' && !Array.isArray(msg.result) ? { ...msg.result, ms: msg.ms } : msg.result);
      else p?.ko(new Error(msg.error));
      return true;
    }
  }
  return false;
}

// APK dropped on the panel or on the screen, or chosen.
async function onApkFiles(files) {
  const f = [...files].find((x) => /\.apk$/i.test(x.name)) ?? files[0];
  if (!f) return;
  let bytes;
  try {
    bytes = await f.arrayBuffer();
  } catch (e) {
    // A file the browser cannot read (moved or deleted since it was chosen,
    // too large for memory): said on the page, not an unhandled rejection.
    androidState.installs.push({ name: f.name, error: `not read: ${e.message}` });
    $('apk-status').textContent = `${f.name}: the file could not be read (${e.message})`;
    return;
  }
  await installApk(bytes, f.name).catch(() => {});
}

/** Files dropped on the phone (ADR 0098), for the tests (vetroAndroid.state().drops). */
const dropLog = androidState.drops;

/** Options of the drop handler's sends (the tests' measurement knob). */
let dropOptions = {};

/**
 * A non-APK file to the phone's Download folder (ADR 0098): the File itself
 * goes to the Worker (a handle, not its bytes), which reads it in slices.
 */
async function sendFileToPhone(file, { scanWait = false } = {}) {
  const entry = { name: file.name, size: file.size, at: performance.now() };
  dropLog.push(entry);
  const show = (t) => ($('apk-status').textContent = t);
  show(`${file.name}: sending to the phone's Download folder`);
  try {
    const r = await adbRequest('push-file', { file, name: file.name, scanWait }, [], (p) => show(p.text));
    Object.assign(entry, { ok: true, saved: r.name, path: r.path, ms: r.ms, planVia: r.planVia, planMs: r.planMs, pushMs: r.pushMs, scanMs: r.scanMs });
    show(`${file.name}: in the phone's Download folder as ${r.name} (${(r.ms / 1000).toFixed(1)} s)`);
  } catch (e) {
    Object.assign(entry, { ok: false, error: e.message });
    show(`${file.name}: not sent: ${e.message}`);
  }
  return entry;
}

/**
 * Dropped files: an APK is installed exactly as before (the first one); the
 * other files go to the Download folder, one after the other.
 */
async function onDroppedFiles(files, opts = {}) {
  const list = [...files];
  const apk = list.find((x) => /\.apk$/i.test(x.name));
  if (apk) await onApkFiles([apk]);
  for (const f of list) if (f !== apk && !/\.apk$/i.test(f.name)) await sendFileToPhone(f, opts);
}
for (const target of [$('apk-drop'), $('screen-wrap')]) {
  target.addEventListener('dragover', (e) => {
    if (osValue() !== 'android' || !e.dataTransfer?.types.includes('Files')) return;
    e.preventDefault();
    target.classList.add('over');
  });
  target.addEventListener('dragleave', () => target.classList.remove('over'));
  target.addEventListener('drop', (e) => {
    target.classList.remove('over');
    if (osValue() !== 'android' || !e.dataTransfer?.files.length) return;
    e.preventDefault();
    onDroppedFiles(e.dataTransfer.files, dropOptions);
  });
}
$('apk-file').addEventListener('change', (e) => onApkFiles(e.target.files));
const adbConsole = new AdbConsole({
  out: $('adb-out'),
  // Progress of its own: "waiting for adbd" is the entry's state, not the APK box's line.
  request: (cmd, onStarted) => adbRequest('shell', { cmd }, [], () => {}, onStarted),
  phone: () => ({
    busy: [...adbPending.values()].find((p) => p.started)?.op ?? null,
    ready: androidState.adb.state === 'ready',
    paused: panels.state.vmPaused,
    stopped: !!vetroState.stopped,
  }),
});
$('adb-shell').addEventListener('submit', (e) => {
  e.preventDefault();
  const cmd = $('adb-cmd').value.trim();
  if (!cmd) return;
  adbConsole.run(cmd);
});

/**
 * True if the threads build of vetro-wasm can run (ADR 0042): only with
 * cross-origin isolation (COOP/COEP from the server, or coi-serviceworker on
 * Pages).
 */
const isolated = () => globalThis.crossOriginIsolated === true;

// `autoCpus`, the guest cores for `auto`, lives in launch.mjs (unit-tested).
export { autoCpus };

/**
 * `auto` for this start: autoCpus(), but one core where the page is not
 * cross-origin isolated (an embedding page that is not). With Android every
 * core count restores the same ready-made phone (ADR 0074).
 */
function autoChoice() {
  return isolated() ? autoCpus() : 1;
}

/**
 * The cores of the machine to start: the form's choice; more than one only
 * where the cores can run in parallel (cross-origin isolation), otherwise one
 * (cores in turns on one thread would only be slower).
 */
function chosenCpus() {
  const v = form.elements.cpus.value;
  if (v === 'auto') return autoChoice();
  const n = Number(v) || 1;
  if (n > 1 && !isolated() && !cpuTurns()) {
    setStatus(`${n} cores need cross-origin isolation (reload with ?cpus=${v}): starting with one`);
    return 1;
  }
  return n;
}

/**
 * Measurements only (`?cputurns=1`): a machine of several cores kept in turns
 * on one thread with the build without threads, as a page without
 * cross-origin isolation would run it, even where the page is isolated.
 */
const cpuTurns = () => q.get('cputurns') === '1';

/** The graphics mode asked for by the address, or the default. */
function gpuMode() {
  const g = q.get('gpu');
  if (g === 'webgl') return 'webgl';
  if (g === 'swiftshader') return null;
  return DEFAULT_GPU;
}

async function start() {
  const el = form.elements;
  const android = osValue() === 'android';
  // The profile fills screen and RAM: wait for the starters (autostart).
  if (android) await profilesLoaded;
  const kernel = android ? null : source('kernelUrl', 'kernelFile');
  if (!kernel && !android) return setStatus('kernel missing');
  const disk = android ? null : source('diskUrl', 'diskFile');
  const chosen = chosenCpus();
  // ADR 0074: one ready-made phone for every core count. The Android machine
  // always has ANDROID_CORES cores (`?hotplug=0`: the machine of the form's
  // choice, as before); as many as this page runs in parallel are brought
  // online after adb connects (one where the page is not isolated, embeds
  // included, or with `cputurns=1`), the others stay parked, and the cores
  // stay in turns when only one is online. Any phone of the 4-core machine
  // gets that step, whatever its saved state (all on, or parked).
  const cpus = android && q.get('hotplug') !== '0' ? ANDROID_CORES : chosen;
  const hotplug = android && cpus === ANDROID_CORES;
  // The cores the page brings online (phoneOnlineCores).
  const online = hotplug ? phoneOnlineCores({ chosen, turns: cpuTurns() }) : chosen;
  const config = {
    // ADR 0042: the threads build (shared memory) for parallel cores or when
    // asked for (`?threads=1`); it needs cross-origin isolation.
    wasmUrl: new URL(isolated() && !cpuTurns() && (online > 1 || q.get('threads') === '1') ? '../wasm/vetro_wasm_threads.wasm' : '../wasm/vetro_wasm.wasm', location.href).href,
    cpus,
    cpuTurns: cpuTurns() || (hotplug && online === 1),
    hotplug,
    onlineCores: hotplug ? online : null,
    kernel,
    initrd: source('initrdUrl', 'initrdFile'),
    disks: disk ? [{ ...disk, blockSize: Number(el.blockKiB.value) << 10, readOnly: false }] : [],
    cmdline: el.cmdline.value,
    ramMiB: Number(el.ramMiB.value),
    width: Number(el.width.value),
    height: Number(el.height.value),
    pointer: el.pointer.value,
    net: el.net.checked,
    files: el.files.checked,
    jit: el.jit.checked,
    // ADR 0063: the JIT's hot region starts saved with the snapshot, seeded at
    // restore (on by default; ?jithot=0 turns it off for measurements).
    jitHot: q.get('jithot') !== '0',
    // ADR 0078 (opt-in via `?lazy=1`): a ready-made phone starts before its RAM
    // has arrived (~90 MiB head, rest on demand and in the background). Off by
    // default so first-time visitors wait for the full ~0.7 GB snapshot once
    // and get an immediately responsive phone with zero page-fault stalls.
    lazy: q.get('lazy') === '1',
    // Measurements only: `?lazybg=0` no background download (what the phone
    // touches, and the order of first use, `stats.lazy.trace`).
    lazyBackground: q.get('lazybg') !== '0',
    // Measurements only: where the disk prefetch list (ADR 0044) starts with
    // a lazy restore: `?prefetchat=restore` at once (it shares the line with
    // the RAM's download), else once the RAM is complete.
    prefetchAt: q.get('prefetchat') === 'restore' ? 'restore' : 'ram',
    // Measurements only: who takes the arriving pieces in (ADR 0078, the
    // cost on a fast line). `?lazygive=main`: the machine's Worker gives
    // them to the module (not the fetcher Worker); `?lazycheck=module`: the
    // module checks their SHA-256 (not the fetcher, with WebCrypto).
    lazyGiver: q.get('lazygive') !== 'main',
    // Tests only: `?lazybgfail=N`, the background download fails once N
    // pieces arrived (a save after a download that failed part-way).
    lazyBgFail: Number(q.get('lazybgfail')) > 0 ? Number(q.get('lazybgfail')) : 0,
    lazyHostCheck: q.get('lazycheck') !== 'module',
    // ADR 0105, measurements: `?lazyorder=0` leaves out the site's order of
    // first use (web/app/prefetch/, the side file's own order then).
    lazyOrder: q.get('lazyorder') !== '0',
    // A test knob (ADR 0099, amendment): `?diskwait=0`, a disk read the
    // network cannot serve is an I/O error for the guest, as before.
    diskWait: q.get('diskwait') !== '0',
    // A test knob (ADR 0099): `?stallms=N`, how long the ready-made phone's
    // download may receive nothing before it is asked again (default
    // STALL_MS, 30 s), so a test need not wait minutes for the give-up.
    stallMs: Number(q.get('stallms')) >= 100 ? Number(q.get('stallms')) : null,
    // A measurement and test knob: `?bgsave=0` refuses every deferred save
    // (ADR 0046), so snapshots take the foreground path, as when the
    // machine has no memory for one (tests/web/android-dip-embed.mjs --save).
    bgSave: q.get('bgsave') !== '0',
    bloodSave: q.get('bloodsave') === '1',
    // A test knob (ADR 0088): `?savelimit=MiB`, the most heap a save in the
    // foreground may ask for; above it the save is refused as when the heap
    // has no room (tests/web/android-save.mjs).
    saveLimit: Number(q.get('savelimit') ?? 0) * 2 ** 20,
    // A test knob (ADR 0097): `?phonefilepause=MS`, a pause after each 16 MiB
    // piece of an import, so a test can cut one midway.
    phoneFilePause: Number(q.get('phonefilepause') ?? 0),
    // A test knob (ADR 0091): `?automin=S`, the ceiling between the page's
    // own saves in seconds (default AUTO_SAVE_MIN_MS), so a test need not
    // wait ten minutes after the save at the start.
    autoSaveMinMs: q.has('automin') ? Number(q.get('automin')) * 1000 : null,
    // A test knob (ADR 0088, amendment): `?cowlimit=N`, at most N more
    // written disk clusters; a write past them stops the phone, unsaved
    // (tests/web/android-save.mjs --full).
    cowLimit: Number(q.get('cowlimit') ?? 0),
    // ADR 0107: a deferred save shares the disk's written clusters instead
    // of copying them; `?bgshare=0` keeps the old copy.
    bgShare: q.get('bgshare') !== '0',
    // ADR 0081: the guest's rotation watcher, for the page to turn the screen.
    // `log` (the default, rotate=1): WindowManager's own text log; `watch` (rotate=watch):
    // the app_process watcher (ADR 0081, "Candidates").
    rotate: ROTATE_SOURCE,
    // The source starts when the guest is first idle after the phone is
    // ready, or at once for an app the page opens (worker.mjs, rotationGate):
    // `?app=` opens one (or restored it in front, already open).
    rotateAtOnce: !!plan.app,
    // ADR 0064: a restored prebuilt snapshot's JIT hint, fetched from next to
    // it (on by default since image fc198d7, which publishes one per
    // snapshot); `?jithint=0` turns it off, `?jithint=URL` reads that file
    // (measurements).
    jitPrebuiltHint: q.get('jithint') === '0' ? null : !q.get('jithint') || q.get('jithint') === '1' ? true : new URL(q.get('jithint'), location.href).href,
    // Measurements (tools/aosp/live-path.mjs --jit-profile): the JIT's
    // instruction classes and FP states in the stats (`stats.jitProfile`).
    jitProfile: q.get('jitprofile') === '1',
    // (live-path.mjs --jit-count): region names in CPU profiles and the
    // counters of region calls, chains and exits, without the per-step class
    // profile (ADR 0049: that one costs ~15% of the Worker).
    jitCount: q.get('jitcount') === '1',
    // Research (docs/research/no-emulated-kernel.md, live-path.mjs): kernel
    // and user instruction counters in the stats (`stats.kstats`).
    kstats: q.get('kstats') === '1',
    // Graphics diagnostics (ADR 0071): GL error checks, the ring of recent
    // batches and the capture after the first error; ?gldiag=0 turns them
    // off, ?gldiag=ops checks after every op (slow: for developers).
    glDiag: q.get('gldiag') ?? '1',
    // Measurement knobs (tools/aosp/live-path.mjs, ADR 0041): entries before
    // a block is compiled, blocks per module, MiB of live JIT modules.
    // A fixed guest CPU speed (ADR 0051; 1 = the reference 100 MHz) instead
    // of the Worker's automatic one.
    speed: Number(q.get('speed')) || null,
    // Real time at another pace (a measurement knob): guest seconds per
    // real second, 1 by default. Below 1 a slow host behaves like a fast one
    // against the real clock (the install freeze of 2026-12-04 reproduced on
    // the build VM with it, ADR 0042).
    pace: Number(q.get('pace')) > 0 ? Number(q.get('pace')) : 1,
    jitThreshold: Number(q.get('jitthreshold')) || null,
    jitBatch: Number(q.get('jitbatch')) || null,
    jitBudget: Number(q.get('jitbudget')) ? Number(q.get('jitbudget')) << 20 : null,
    // ADR 0104 (measurement knobs): ?jittune=adopt-whole,peers-all (every
    // core's engine posted the others' modules, parked ones included, as before).
    jitTune: (q.get('jittune') ?? '').split(',').filter(Boolean),
    // ART's dexopt filter for adb installs (ADR 0067): `skip` by default;
    // ?installdexopt=guest keeps the guest's own, another value sets it.
    installDexopt: q.get('installdexopt') === 'guest' ? null : (q.get('installdexopt') || undefined),
    // ?restoreclock=0 (a measurement knob, ADR 0084): after a restore the
    // guest's clock and time zone are left as the snapshot had them.
    restoreClock: q.get('restoreclock') !== '0',
    // ?coresfirst=0 (a measurement knob, ADR 0084): the guest cores online
    // after the setup check, in the clock's shell, as before.
    coresFirst: q.get('coresfirst') !== '0',
    // ?coresvia=adb (a measurement knob, ADR 0084): the guest cores online
    // through adb only, not vetro-files.
    coresVia: q.get('coresvia') === 'adb' ? 'adb' : 'files',
    // ADR 0098 (a measurement knob): the kept clipboard helper in the
    // rotation watcher's process (the default) or, with ?clipvia=own, in a
    // process of its own.
    clipVia: q.get('clipvia') === 'own' ? 'own' : 'watcher',
    // ?clockwhen=idle (a measurement knob, ADR 0084): the guest clock and
    // time zone set once the restored guest has caught up with the real
    // clock (45 s at most) instead of as soon as adb connects. Measured: the
    // first action 2.5 s faster, the phone busy 17 s longer; not the default.
    clockWhen: q.get('clockwhen') === 'idle' ? 'idle' : 'adb',
    // ?holdinput=S (a measurement option, ADR 0084): after a restore the
    // visitor's inputs wait up to S s for the guest cores to come online.
    holdInput: Number(q.get('holdinput')) > 0 ? Math.min(30, Number(q.get('holdinput'))) : null,
    realtime: el.realtime.checked,
    opfs: el.opfs.checked,
    snapshot: el.snapshot.checked,
    persist: el.persist.checked,
    android: android ? { manifest: new URL(el.manifestUrl.value.trim() || DEFAULT_MANIFEST, location.href).href, prebuilt: !el.coldBoot.checked,
      graphics: el.fullGraphics.checked ? 'full' : 'light',
      // ?prefetchlist=URL (a measurement knob, ADR 0084): a disk prefetch list
      // to use instead of the one published next to the ready-made phone.
      prefetchList: q.get('prefetchlist') ? new URL(q.get('prefetchlist'), location.href).href : null,
      // Where to look for prebuilt snapshots (`?prebuilt=URL`, a directory
      // with snapshots/<key>.json): next to the image by default; the URL's
      // app (ADR 0052) or `demo=1` has its own folder (prebuiltRequest).
      ...prebuiltRequest(plan, q.has('prebuilt') ? new URL(q.get('prebuilt'), location.href).href : null,
        new URL(el.manifestUrl.value.trim() || DEFAULT_MANIFEST, location.href).href),
      // The catalog app asked for: its phone saved in this browser is looked
      // for first (ADR 0052, amendment of 2026-12-03).
      app: plan.app ?? null,
      // ADR 0087: a phone saved on an older published image is resumed when
      // none is saved for the default one (not with `prebuilt=`, a chosen image).
      // `?olderimage=URL` (tests, tests/web/browser-older-image.mjs): that
      // image's manifest (bucket layout, <version>/manifest.json) instead.
      older: (q.has('olderimage') ? [{ version: new URL('.', new URL(q.get('olderimage'), location.href)).pathname.split('/').at(-2), manifest: new URL(q.get('olderimage'), location.href).href }]
        : q.has('prebuilt') ? [] : olderImages(new URL(el.manifestUrl.value.trim() || DEFAULT_MANIFEST, location.href).href, { chosen: manifestChosen }))
        .map((o) => ({ ...o, prebuiltBase: prebuiltRequest(plan, null, o.manifest).prebuiltBase })) } : null,
    gpu: android ? gpuMode() : null,
    // Internet through the network gateway (ADR 0048): on by default with no
    // choice; `?net=offline` keeps the sinkhole (analysis), `?gateway=URL`
    // uses another gateway (a local one: relay/src/node.mjs).
    gateway: q.get('net') === 'offline' ? null : q.get('gateway') ? new URL(q.get('gateway'), location.href).href : DEFAULT_GATEWAY,
  };
  if (android) {
    config.net = true;
    config.pointer = 'multitouch';
    const p = selectedProfile();
    if (p) {
      config.android.profile = p.id;
      config.android.params = profileBootParams(p);
      config.android.setup = profileAdbCommands(p);
      androidState.profile = { id: p.id, params: config.android.params, setup: config.android.setup, width: config.width, height: config.height, ramMiB: config.ramMiB };
      screenDensity = p.screen.density;
    }
    imageNavKeys = landscapeNavKeys(config.android.manifest);
    config.snd = q.get('audio') === '1' || (q.get('audio') !== '0' && imageHasAudio(config.android.manifest));
  }
  pointerKind = config.pointer;
  // What this start chose, for the diagnostic report (report.mjs, ADR 0095):
  // a published image by its version, any other one only as `custom`.
  vetroState.run = {
    os: android ? 'android' : 'linux',
    image: android ? ANDROID_VERSIONS.find((v) => v.manifest === config.android.manifest)?.version ?? 'custom' : null,
    profile: android ? config.android.profile ?? null : null,
    coresChosen: chosen, cores: cpus, coresOnline: online,
    threadsBuild: config.wasmUrl.includes('_threads'),
    jit: config.jit, gpu: config.gpu ?? (android ? 'swiftshader' : null),
    lazy: config.lazy, readyMade: android ? config.android.prebuilt : null, online: !!config.gateway,
  };
  if (config.snd) {
    audio?.close();
    audio = new AudioPlayer({
      onState: (s) => { vetroState.audio = { ...(vetroState.audio ?? {}), ...s }; },
    });
    vetroState.audio = { enabled: true, receivedFrames: 0, nonZeroFrames: 0, peakSample: 0, ...audio.state() };
  }
  renderer = (el.webgpu.checked && (await WebGpuRenderer.create(screen).catch(() => null))) || new Canvas2DRenderer(screen);
  form.hidden = true;
  $('machine').hidden = false;
  $('files-box').hidden = !config.files;
  $('android-box').hidden = !android;
  $('nav').hidden = !android;
  const switcher = $('form-switch');
  if (switcher) {
    const showSwitch = android && !plan.embed;
    switcher.hidden = !showSwitch;
    if (showSwitch) {
      const curId = selectedProfile()?.id ?? DEFAULT_PROFILE;
      const isPhone = curId === EMBED_PROFILE || curId === 'phone' || curId === 'small-phone';
      const tabLink = $('form-tablet');
      const phoneLink = $('form-phone');
      tabLink.href = formSwitchHref(location.search, DEFAULT_PROFILE, DEFAULT_PROFILE);
      phoneLink.href = formSwitchHref(location.search, EMBED_PROFILE, DEFAULT_PROFILE);
      if (isPhone) {
        phoneLink.setAttribute('aria-current', 'page');
        tabLink.removeAttribute('aria-current');
      } else {
        tabLink.setAttribute('aria-current', 'page');
        phoneLink.removeAttribute('aria-current');
      }
    }
  }
  if ($('vol')) $('vol').hidden = !android || plan.embed;
  if ($('clip')) $('clip').hidden = !android || plan.embed;
  if ($('vm-pause')) $('vm-pause').hidden = plan.embed;
  if ($('mute')) $('mute').hidden = !config.snd;
  // Android without a gateway is offline (the sinkhole): one line says how to
  // get internet (Vetro Connect, ADR 0050), unless offline was asked for.
  panels.net.setOnline(!!config.gateway);
  $('net-hint').hidden = !(android && !config.gateway && q.get('net') !== 'offline');
  $('android-dev').hidden = !android;
  $('screen-demo').hidden = android;
  $('screen-linux').hidden = android;
  $('screen-android').hidden = !android;
  // With the phone the serial console is a developer's log: under Tools.
  // The Linux demo's shell is the console: it stays next to the screen.
  if (android) $('tools-body').prepend($('console-box'));
  // One machine per site on the saved data: a second tab or frame waits
  // until the page that holds the machine has gone (ADR 0091, amendment of
  // 2026-12-19), and says so if that takes long; nothing opens the saved
  // files before.
  if (config.opfs) {
    const asked = performance.now();
    vetroState.machineLock = { waiting: false, waitedMs: null };
    await holdMachineLock(undefined, MACHINE_LOCK_WAIT_MS, () => {
      vetroState.machineLock.waiting = true;
      setStatus(MACHINE_WAIT_STATUS);
      progress(MACHINE_WAIT_TEXT, null);
    });
    vetroState.machineLock = { waiting: false, waitedMs: Math.round(performance.now() - asked) };
  }
  if (config.opfs) startLifecycle();
  // The profile warning stays under the line (it changes within seconds).
  if (android && vetroState.profileWarning) progressNote('profile', `${vetroState.profileWarning}.`);
  progress(android ? (vetroState.profileWarning ? `${vetroState.profileWarning}. Starting the phone…` : 'Starting the phone…') : 'Starting Linux…', null);
  if (android) {
    renderPhases();
    const catalogLoaded = loadCatalogPanel(config.android.manifest, new URL(q.get('catalog') || CATALOG_URL, location.href).href);
    // The URL's app must be in the catalog before anything is looked up,
    // downloaded or kept under its name (a mistyped `app=` once downloaded
    // the plain phone again and saved it as that app's phone).
    if (plan.app) {
      await withTimeout(FETCH_TIMEOUT_MS, 'the app catalog', () => catalogLoaded).catch(() => {});
      const problem = appProblem(catalog, plan.app);
      if (problem) {
        setStatus(`not started: ${problem}`);
        uncover();
        progress(problem, undefined, 'error');
        return;
      }
    }
  }
  startedAt = performance.now();
  worker = new Worker(new URL('./worker.mjs', import.meta.url), { type: 'module' });
  worker.onmessage = (e) => {
    const msg = e.data;
    lifecycle?.heard(performance.now());
    if (panels.onMessage(msg) && msg.type !== 'replay-started' && msg.type !== 'replay-ended') return;
    if (onAndroidMessage(msg)) return;
    switch (msg.type) {
      case 'replay-started':
        // A line in the terminal (only in the page, the guest does not see it).
        replaying = true;
        term.feed(new TextEncoder().encode(`\r\n\x1b[7m[vetro: replay from instruction ${msg.from}${msg.target !== null ? `, stopping at ${msg.target}` : ''}]\x1b[0m\r\n`));
        replaying = false;
        renderConsole();
        setStatus(`replay from instruction ${msg.from}`);
        break;
      case 'replay-ended':
        setStatus(msg.status.state === 'Finished' ? `replay identical (${msg.steps} instructions): the machine runs free again` : `replay differs: ${msg.status.message}`);
        break;
      case 'console':
        term.feed(msg.bytes);
        if (!consoleDirty) {
          consoleDirty = true;
          requestAnimationFrame(renderConsole);
        }
        break;
      case 'frame':
        onFrame(msg);
        break;
      case 'frame3d':
        onFrame3d(msg);
        break;
      case 'diag':
        diagWaiting.get(msg.id)?.(msg.diag);
        diagWaiting.delete(msg.id);
        break;
      case 'snapshot-key':
        vetroState.snapshotKey = { key: msg.key, parts: msg.parts ?? vetroState.snapshotKey?.parts, legacy: msg.legacy ?? null };
        break;
      case 'disk-network':
        // ADR 0099, amendment: the phone waits for a part of its disk (its
        // time stopped, nothing lost); said under the progress line until
        // the reads go on.
        vetroState.diskWaiting = msg.waiting;
        clearTimeout(diskNoteTimer);
        if (msg.waiting) progressNote('disk', DISK_WAIT_TEXT);
        else {
          // Said under the progress line for a while (a save starting at the
          // same moment takes the status line), then gone.
          progressNote('disk', DISK_RESUMED_TEXT);
          diskNoteTimer = setTimeout(() => progressNote('disk', null), 15_000);
          setStatus(`the phone resumed: the network is back${msg.ms ? ` after ${(msg.ms / 1000).toFixed(0)} s` : ''}`);
        }
        break;
      case 'older-image':
        // ADR 0087: this start resumed the visitor's phone on an older image;
        // said once per newer image, never blocking.
        vetroState.olderImage = msg.version;
        try {
          const seen = `vetro-older-image-note:${DEFAULT_MANIFEST}`;
          if (!localStorage.getItem(seen)) {
            progressNote('image', olderImageNote(msg.version));
            localStorage.setItem(seen, new Date().toISOString());
          }
        } catch {
          progressNote('image', olderImageNote(msg.version));
        }
        break;
      case 'saved-phone':
        // Where this phone is kept in OPFS (the machine key, or the machine
        // key and its prebuilt source: ADR 0052, amendment of 2026-12-03).
        vetroState.savedPhone = { key: msg.key, source: msg.source, local: msg.local };
        break;
      case 'gpu':
        vetroState.gpu = { ...(vetroState.gpu ?? {}), mode: msg.mode, why: msg.why ?? null };
        $('gl-capture').hidden = msg.mode !== 'webgl';
        if (msg.mode !== 'webgl') setStatus(`accelerated graphics unavailable (${msg.why}): using SwiftShader`);
        break;
      case 'gl':
        vetroState.gpu = { ...(vetroState.gpu ?? {}), stats: msg.stats, executor: msg.executor };
        for (const l of msg.log) console.warn(`vetro-gl: ${l}`);
        (vetroState.gpu.log ??= []).push(...msg.log.slice(0, Math.max(0, 500 - vetroState.gpu.log.length)));
        if (msg.errors) onGlErrors(msg.errors, msg.ring);
        break;
      case 'gl-capture':
        onGlAutoCapture(msg);
        break;
      case 'cursor':
        onCursor(msg);
        break;
      case 'audio':
        if (audio && msg.samples) {
          let peak = vetroState.audio?.peakSample ?? 0;
          let nz = 0;
          const s = msg.samples;
          for (let i = 0; i + 1 < s.length; i += 2) {
            const a = Math.max(Math.abs(s[i]), Math.abs(s[i + 1]));
            if (a > 0) nz++;
            if (a > peak) peak = a;
          }
          vetroState.audio = {
            ...(vetroState.audio ?? {}),
            enabled: true,
            receivedFrames: (vetroState.audio?.receivedFrames ?? 0) + (s.length >> 1),
            nonZeroFrames: (vetroState.audio?.nonZeroFrames ?? 0) + nz,
            peakSample: peak,
            sampleRate: msg.sampleRate,
          };
          audio.push(s, msg.sampleRate);
        }
        break;
      case 'rotation':
        // ADR 0081: a turn posted with the guest's frame (or at the cap): how long it waited.
        if (msg.turn) (vetroState.turns ??= []).push({ rotation: msg.rotation, ...msg.turn, at: Math.round(performance.now() - startedAt) });
        setRotation(msg.rotation, msg.watching);
        break;
      case 'stats':
        $('stats').textContent = fmtStats(msg);
        vetroState.disks = msg.disks;
        vetroState.memory = Math.max(vetroState.memory ?? 0, msg.memory ?? 0);
        vetroState.stats = msg;
        lastStatsAt = performance.now();
        if (msg.lazy) lazyNote(msg.lazy);
        if (msg.jitProfile) vetroState.jitProfile = { at: performance.now(), text: msg.jitProfile };
        if (msg.input) perf.input = msg.input;
        break;
      case 'restored': {
        lastOwnSaveIso = msg.prebuilt ? null : msg.savedAt ?? null;
        lifecycle?.ready(performance.now());
        // ADR 0091: the previous page ended without closing (a discard, a crash).
        if (previousPage) {
          progressNote('previous', resumedText(previousPage, lastOwnSaveIso));
          setTimeout(() => progressNote('previous', null), 60_000);
        }
        vetroState.boot = { mode: 'snapshot', ms: performance.now() - startedAt, steps: msg.steps, size: msg.size, times: msg.times, memory: msg.memory, prebuilt: !!msg.prebuilt, app: msg.app ?? null, apps: msg.apps ?? null, front: msg.front ?? null, savedAt: msg.savedAt ?? null };
        if (msg.progress) {
          androidState.phases = msg.progress.map((p) => ({ ...p, wallMs: undefined }));
          androidState.booted = { restored: true };
          renderPhases();
          $('boot-info').textContent = msg.prebuilt ? 'resumed from the ready-made snapshot at the home screen (downloaded once, now in OPFS)'
            : 'resumed from the snapshot saved at the home screen';
          if (msg.prebuilt) $('prebuilt-text').textContent += ` Restored in ${((msg.times?.restore ?? 0) / 1000).toFixed(1)} s.`;
        }
        replaying = true;
        term.feed(msg.console);
        replaying = false;
        renderConsole();
        const t = msg.times;
        setStatus(`restored from the snapshot of ${new Date(msg.savedAt).toLocaleString()} (${(msg.size / 2 ** 20).toFixed(1)} MiB, ` +
          `restore ${(t?.restore ?? 0).toFixed(0)} ms, ready in ${(vetroState.boot.ms / 1000).toFixed(2)} s)`);
        // Embedded with another app in front: covered until the asked one is (at most 2 minutes).
        if (cover && msg.app === cover) uncover();
        if (cover) {
          coverTimer = setTimeout(uncover, 120_000);
          progress(`Opening ${catalog.entries.get(cover)?.name ?? 'the app'}…`, null);
        } else progress(android ? 'Ready' : 'Ready: the shell is in the console');
        break;
      }
      case 'cold':
        lifecycle?.ready(performance.now());
        vetroState.boot = { mode: 'cold', ms: performance.now() - startedAt, times: msg.times, android: msg.android };
        // A cold boot shows the phone starting; the app is installed after it.
        uncover();
        break;
      case 'snapshot':
        vetroState.snapshots.push({ ...msg, at: performance.now() - startedAt });
        lastOwnSaveIso = msg.savedAt ?? new Date().toISOString();
        lifecycle?.saved(performance.now());
        if (vetroState.saveRefused) {
          // Saved again: the refusal's note goes (the warning stays if there was one).
          vetroState.saveRefused = null;
          progressNote('save', vetroState.storageWarning ? STORAGE_WARNING : null);
          $('save').title = SAVE_TITLE;
        }
        keepStorage();
        $('snapinfo').textContent = msg.background
          ? `snapshot saved in the background (${msg.why}): ${(msg.size / 2 ** 20).toFixed(1)} MiB in ${(msg.writeMs / 1000).toFixed(1)} s, ${msg.saveMs.toFixed(0)} ms on the machine's thread`
          : `snapshot saved (${msg.why}): ${(msg.size / 2 ** 20).toFixed(1)} MiB in ${(msg.saveMs + msg.writeMs).toFixed(0)} ms`;
        break;
      case 'status':
        setStatus(msg.text);
        break;
      case 'files-wait':
        // ADR 0112: how long the start waited for the page before to let go of the saved files.
        vetroState.filesWaitedMs = msg.ms;
        break;
      case 'phone-file':
        onPhoneFile(msg);
        break;
      case 'save-refused':
        // A save the machine had no memory for (ADR 0088): the phone goes on
        // unsaved; the visitor is told what a reload would lose.
        vetroState.saveRefused = msg;
        progressNote('save', saveRefusedText(msg.since));
        $('save').title = saveRefusedText(msg.since);
        if (parent !== window) parent.postMessage({ type: 'vetro:save-refused', since: msg.since ?? null }, '*');
        break;
      case 'storage-warning':
        // Close to what this page can hold (ADR 0088, amendment).
        vetroState.storageWarning = msg;
        if (!vetroState.saveRefused) progressNote('save', STORAGE_WARNING);
        break;
      case 'busy':
        lifecycle?.setBusy(!!msg.text, performance.now());
        // The Worker is saving the snapshot: the guest is stopped meanwhile.
        $('screen-busy').textContent = msg.text ?? '';
        $('screen-busy').hidden = !msg.text;
        break;
      case 'files-reply': {
        const p = rpcPending.get(msg.id);
        rpcPending.delete(msg.id);
        if (msg.ok) p?.ok(msg.result);
        else p?.ko(Object.assign(new Error(msg.error), { code: msg.code }));
        break;
      }
      case 'files-event':
        filePanel.onEvent(msg.event);
        break;
      case 'files-status': {
        const first = msg.status.state === 'Ready' && filePanel.status.generation === 0;
        filePanel.onStatus(msg.status);
        if (first) filePanel.setRoots(pendingRoots);
        break;
      }
      case 'started':
        lifecycle?.ready(performance.now());
        if (!msg.restored && !android) progress('Ready: the shell is in the console');
        // `demo=1` with no app (ADR 0052, amendment of 2026-12-03): the demo
        // phone restored, its apps running behind the launcher.
        if (plan.demo && !plan.app && msg.restored) vetroState.demoHome = true;
        if (homeAfterRestore({ demo: plan.demo, app: plan.app, restored: msg.restored, front: vetroState.boot?.front })) {
          vetroState.homeAfterRestore = true;
          $('nav-home').click();
        }
        if (!msg.restored) setStatus(`running (${renderer.name}, ${config.jit ? 'JIT' : 'interpreter'}${crossOriginIsolated ? ', isolated' : ''}${config.wasmUrl.includes('_threads') ? ', threads build' : ''}${config.cpus > 1 ? `, ${config.cpus} cores` : ''})`);
        consoleEl.focus();
        break;
      case 'stopped':
        vetroState.stopped = msg;
        setStatus(`machine stopped: ${msg.reason} after ${msg.steps} instructions`);
        if (msg.storageFull) progress(STORAGE_FULL_TEXT, undefined, 'error');
        else if (msg.machineMemory) progress(MACHINE_MEMORY_TEXT, undefined, 'error');
        else progress(`Vetro stopped (${msg.reason}). Reload the page to start it again.`, undefined, 'error');
        machineStopped(msg.reason);
        break;
      case 'error':
        setStatus(`error: ${msg.text.split('\n')[0]}`);
        // A ready-made phone's download that gave up has already said so in
        // plain words ("The download stopped (…)", ADR 0099): that line stays.
        if (androidState.prebuilt?.state !== 'failed') progress(`Something went wrong: ${msg.text.split('\n')[0]}. Reload the page to try again.`, undefined, 'error');
        console.error(msg.text);
        machineStopped(msg.text.split('\n')[0]);
        break;
    }
  };
  worker.onerror = (e) => {
    setStatus(`error in the Worker: ${e.message}`);
    progress(`Something went wrong: ${e.message}. Reload the page to try again.`, undefined, 'error');
    machineStopped(`the Worker failed: ${e.message}`);
  };
  worker.postMessage({ type: 'start', config });
}

$('save').addEventListener('click', () => send({ type: 'save' }));

// ---- The saved phone to a file and back (ADR 0097) ------------------------
// Export: the first click reads the last save and says the file's size, the
// second asks where to keep it (Chrome, Edge: the save picker, written by the
// Worker as it goes) or downloads it (elsewhere: a Blob of the header and the
// saved snapshot's own file, read by the browser as it downloads). Import: a
// file chosen, checked and written by the Worker, then the page reloads.

const PHONE_EXPORT_LABEL = $('phone-export').textContent;
const mib = (n) => `${(n / 2 ** 20).toFixed(0)} MiB`;
/** The export prepared by the first click ({ size, name, savedAt }), and when it lapses. */
let phoneExport = null;
let phoneExportLapse = null;

function phoneFileInfo(text) {
  $('phone-file-info').textContent = text ?? '';
  vetroState.phoneFile = { ...(vetroState.phoneFile ?? {}), info: text ?? null };
}

function phoneExportReset() {
  clearTimeout(phoneExportLapse);
  phoneExport = null;
  $('phone-export').textContent = PHONE_EXPORT_LABEL;
  $('phone-export').disabled = false;
}

const savedTime = (iso) => {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? 'an earlier visit' : d.toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' });
};

function onPhoneFile(msg) {
  const st = (vetroState.phoneFile ??= {});
  switch (msg.op) {
    case 'progress': {
      st.progress = { what: msg.what, done: msg.done, total: msg.total };
      const verb = { check: 'Reading your saved phone', export: 'Exporting', import: 'Importing' }[msg.what] ?? msg.what;
      phoneFileInfo(`${verb}: ${mib(msg.done)} of ${mib(msg.total)}`);
      break;
    }
    case 'prepared':
      st.prepared = { size: msg.size, name: msg.name, savedAt: msg.savedAt, ms: msg.ms };
      phoneExport = st.prepared;
      $('phone-export').textContent = `Download (${mib(msg.size)})`;
      $('phone-export').disabled = false;
      phoneFileInfo(`Your saved phone from ${savedTime(msg.savedAt)}, ${mib(msg.size)}. What you did after that save is not in it: click Save state first to include it. Click Download to keep the file.`);
      clearTimeout(phoneExportLapse);
      phoneExportLapse = setTimeout(phoneExportReset, 120_000);
      break;
    case 'blob': {
      // A Blob of the header and the OPFS file: nothing copied into memory.
      const url = URL.createObjectURL(new Blob([msg.header, msg.file], { type: 'application/octet-stream' }));
      const a = document.createElement('a');
      a.href = url;
      a.download = msg.name;
      document.body.append(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 30 * 60_000);
      st.blob = { name: msg.name, size: msg.size };
      phoneExportReset();
      phoneFileInfo(`Your browser is downloading ${msg.name} (${mib(msg.size)}). Do not click Save state until the download has finished.`);
      break;
    }
    case 'exported':
      st.exported = { name: msg.name, size: msg.size, ms: msg.ms };
      phoneExportReset();
      phoneFileInfo(`Exported to ${msg.name} (${mib(msg.size)}).`);
      break;
    case 'confirm': {
      // ADR 0097 amendment: the import replaces the visitor's phone for good;
      // the page says what with, and waits for an answer.
      st.confirm = { file: msg.file, current: msg.current, used: msg.used };
      const file = `This file holds a phone saved on ${savedTime(msg.file.savedAt)} (${mib(msg.file.size)}).`;
      const lose = msg.current
        ? `Importing it replaces the phone saved in this browser on ${savedTime(msg.current.savedAt)} (${mib(msg.current.size)}) and the one running now: they cannot be brought back. To keep a copy, click Cancel, then Export saved phone.`
        : 'There is no phone saved in this browser: importing it replaces the phone running now, which cannot be brought back. To keep it, click Cancel, then Save state and Export saved phone.';
      phoneFileInfo(`${file} ${lose}`);
      $('phone-import-ask').hidden = false;
      $('phone-import-go').disabled = false;
      $('phone-import-cancel').disabled = false;
      break;
    }
    case 'cancelled':
      st.cancelled = true;
      $('phone-import-ask').hidden = true;
      $('phone-import').disabled = false;
      phoneFileInfo('Import cancelled: nothing was changed.');
      break;
    case 'imported':
      st.imported = { savedAt: msg.savedAt, size: msg.size, ms: msg.ms, reader: msg.reader };
      $('phone-import').disabled = true;
      phoneFileInfo('Imported. The page reloads to resume that phone…');
      progress('Imported. The page reloads to resume that phone…');
      setTimeout(() => location.reload(), 1500);
      break;
    case 'refused':
      st.refused = { what: msg.what, code: msg.code, text: msg.text };
      $('phone-import-ask').hidden = true;
      phoneExportReset();
      $('phone-import').disabled = false;
      phoneFileInfo(msg.text);
      setStatus(`${msg.what} refused: ${msg.code ?? msg.text}`);
      break;
  }
}

$('phone-export').addEventListener('click', async () => {
  if (!worker) return phoneFileInfo('The phone is not running.');
  const ready = phoneExport;
  if (!ready) {
    vetroState.phoneFile = { info: null };
    $('phone-export').disabled = true;
    phoneFileInfo('Reading your saved phone…');
    worker.postMessage({ type: 'phone-export', step: 'prepare' });
    return;
  }
  phoneExportReset();
  $('phone-export').disabled = true;
  // Called before any await: the picker needs this click.
  if (typeof window.showSaveFilePicker === 'function') {
    let handle = null;
    try {
      handle = await window.showSaveFilePicker({ suggestedName: ready.name, types: [{ description: 'Vetro saved phone', accept: { 'application/octet-stream': ['.vetrophone'] } }] });
    } catch (e) {
      if (e?.name === 'AbortError') {
        phoneExportReset();
        return phoneFileInfo('Export cancelled.');
      }
      // Refused here (an embedded page, a policy): the download below.
    }
    if (handle) {
      phoneFileInfo(`Exporting ${mib(ready.size)}…`);
      worker.postMessage({ type: 'phone-export', step: 'write', handle });
      return;
    }
  }
  worker.postMessage({ type: 'phone-export', step: 'blob' });
});

$('phone-import').addEventListener('click', () => $('phone-import-file').click());
/** The answer to the question before an import (ADR 0097 amendment). */
function answerImport(go) {
  $('phone-import-go').disabled = true;
  $('phone-import-cancel').disabled = true;
  if (!worker) return phoneFileInfo('The phone is not running.');
  if (go) {
    $('phone-import-ask').hidden = true;
    phoneFileInfo('Importing…');
  }
  worker.postMessage({ type: 'phone-import-answer', go });
}
$('phone-import-go').addEventListener('click', () => answerImport(true));
$('phone-import-cancel').addEventListener('click', () => answerImport(false));
$('phone-import-file').addEventListener('change', () => {
  const input = $('phone-import-file');
  const file = input.files?.[0];
  input.value = '';
  if (!file) return;
  if (!worker) return phoneFileInfo('The phone is not running.');
  vetroState.phoneFile = { info: null, importing: file.name };
  $('phone-import').disabled = true;
  phoneFileInfo(`Checking ${file.name} (${mib(file.size)})…`);
  worker.postMessage({ type: 'phone-import', file });
});

/** The OPFS folders of the saved data (snapshots, disk overlays, block cache, recordings). */
const SAVED_DATA = ['vetro-snapshots', 'vetro-overlays', 'vetro-disks', 'vetro-recordings'];

/**
 * Deletes the saved data. The Worker keeps those files open, so the machine
 * is stopped first; a file still held right after the stop is retried.
 */
async function forgetSavedData() {
  if (worker) {
    worker.terminate();
    worker = null;
    vetroState.stopped = { reason: 'saved data deleted' };
  }
  const root = await navigator.storage.getDirectory();
  for (const name of SAVED_DATA) {
    for (let attempt = 0; ; attempt++) {
      try {
        await root.removeEntry(name, { recursive: true });
        break;
      } catch (e) {
        if (e.name === 'NotFoundError') break;
        if (attempt >= 20) throw e;
        await new Promise((ok) => setTimeout(ok, 100));
      }
    }
  }
}

// Under Tools; the first click asks for a second one (the viewer has no
// confirm dialogs, and this cannot be undone).
let forgetArmed = null;
$('forget').addEventListener('click', async () => {
  const button = $('forget');
  if (!forgetArmed) {
    button.textContent = 'Click again to delete everything saved';
    forgetArmed = setTimeout(() => {
      forgetArmed = null;
      button.textContent = 'Delete saved data';
    }, 5000);
    return;
  }
  clearTimeout(forgetArmed);
  forgetArmed = null;
  button.textContent = 'Delete saved data';
  try {
    await forgetSavedData();
    setStatus('saved data deleted (snapshots, persistent disks, block cache, recordings)');
    progress('Saved data deleted. Reload the page to start again from the beginning.');
  } catch (e) {
    setStatus(`deletion failed: ${e.message ?? e}`);
    progress(`The saved data could not be deleted: ${e.message ?? e}`, undefined, 'error');
  }
});

form.addEventListener('submit', (e) => {
  e.preventDefault();
  start().catch((err) => setStatus(`error: ${err.message ?? err}`));
});

// URL parameters and the launch plan (launch.mjs).
const q = new URLSearchParams(location.search);
const plan = launchPlan(q);
document.body.dataset.mode = plan.advanced ? 'advanced' : 'simple';
form.hidden = !plan.advanced;
$('tools').open = plan.advanced;
form.elements.os.value = plan.os;
showOs();
if (plan.cmdline) form.elements.cmdline.value = plan.cmdline;
const profilesLoaded = loadProfiles(plan.profile);
if (plan.embed) {
  document.documentElement.classList.add('embed');
  $('embed-note').append($('progress-line'));
}
cover = plan.embed && plan.os === 'android' && plan.app ? plan.app : null;
vetroState.covered = !!cover;
/** The restored snapshot has app `id` installed (`meta.apps`, the demo phone's): no need to read the packages first. */
const restoredHas = (id) => !!vetroState.boot?.apps?.includes(id);
let launchApp = plan.app
  ? appLauncher({
    id: plan.app, catalog, adbReady: () => androidState.adb.state === 'ready', progress,
    // Restored from the app's own snapshot, or a shared one with this app in
    // front (ADR 0052): it is on the screen already. Behind, in Recents: opened.
    isOpen: () => vetroState.boot?.app === plan.app,
    installed: () => restoredHas(plan.app),
    done: uncover,
  })
  : null;
// The embedding page can switch apps in the running phone (ADR 0052): no
// reload, so no second machine on the saved data and no restore to wait for.
if (plan.embed && plan.os === 'android') {
  addEventListener('message', (e) => {
    if (e.source !== parent) return;
    const req = embedRequest(e.data, APP_ID);
    if (!req) return;
    vetroState.embedRequest = req;
    if (req.home) {
      uncover();
      $('nav-home').click();
    } else if (typeof req.power === 'boolean') {
      send({ type: 'power', down: req.power });
    } else if (req.volume === 'up' || req.volume === 'down') {
      $(`vol-${req.volume}`)?.click();
    } else if (req.mute) {
      $('mute')?.click();
    } else {
      if (cover) cover = req.app;
      launchApp = appLauncher({ id: req.app, catalog, adbReady: () => androidState.adb.state === 'ready', progress, installed: () => restoredHas(req.app), done: uncover });
      // Not ready yet: the next catalog refresh (adb connected) runs it.
      launchApp();
    }
  });
  // The embed protocol's handshake (docs/user/embedding.md): the embedding
  // page may send its requests from now on (a phone not running yet keeps
  // them until it can).
  if (parent !== window) parent.postMessage(EMBED_READY, '*');
}
if (q.has('manifest')) {
  form.elements.manifestUrl.value = q.get('manifest');
  syncVersion();
}
// ADR 0087: an image named in the address or picked by the visitor is the
// one they get; only the default leaves room for a phone saved on an older one.
manifestChosen = q.has('manifest');
if (osValue() === 'android') showPrebuiltHint();
form.elements.manifestUrl.addEventListener('change', () => {
  manifestChosen = true;
  syncVersion();
  showPrebuiltHint();
});
for (const [param, field] of [['kernel', 'kernelUrl'], ['initrd', 'initrdUrl'], ['disk', 'diskUrl'], ['cmdline', 'cmdline'], ['pointer', 'pointer'], ['ram', 'ramMiB'], ['cpus', 'cpus']]) {
  if (q.has(param)) form.elements[field].value = q.get(param);
}
if (q.get('webgpu') === '1') form.elements.webgpu.checked = true;
if (q.get('cold') === '1') form.elements.coldBoot.checked = true;
if (q.get('graphics') === 'full') form.elements.fullGraphics.checked = true;
if (q.get('snapshot') === '0') form.elements.snapshot.checked = false;
if (q.get('persist') === '0') form.elements.persist.checked = false;
if (q.get('nofiles') === '1') form.elements.files.checked = false;
if (q.has('files')) {
  pendingRoots = q.get('files').split(',').map((s) => s.trim()).filter(Boolean);
  rootsFromUrl = true;
}

/** Shows what this browser lacks (`browserIssues`); true if the machine cannot run here at all. */
function showSupport(issues) {
  vetroState.support = issues;
  const box = $('unsupported');
  box.hidden = issues.length === 0;
  if (!issues.length) return false;
  const fatal = issues.some((i) => i.fatal);
  box.dataset.kind = fatal ? 'error' : 'warning';
  $('unsupported-title').textContent = fatal ? 'This browser cannot run Vetro' : 'This browser may not run Vetro well';
  $('unsupported-list').replaceChildren(...issues.map((i) => Object.assign(document.createElement('li'), { textContent: i.text })));
  return fatal;
}

/** Starts the machine, a failure said on the page. */
function launchNow() {
  start().catch((err) => {
    setStatus(`error: ${err.message ?? err}`);
    progress(`Something went wrong: ${err.message ?? err}. Reload the page to try again.`, undefined, 'error');
  });
}

/** Asks the visitor of a phone or tablet before anything big is downloaded. */
function askFirst() {
  const box = $('confirm');
  $('confirm-video').href = DEMO_VIDEO;
  if (plan.embed) $('embed-note').append(box);
  // It says what the notice would.
  $('unsupported').hidden = true;
  box.hidden = false;
  progress(CONFIRM_LINE);
  $('confirm-go').addEventListener('click', () => {
    box.hidden = true;
    showSupport(issues);
    allow();
    launchNow();
  }, { once: true });
}

const browser = probeBrowser();
const issues = browserIssues(browser, plan.os);
const blocked = showSupport(issues);
const ask = !blocked && mustConfirm(browser, plan, q);
if (!ask) allow();
if (blocked) {
  progress(blockedLine(issues, plan.embed), undefined, 'error');
  // Embedded, the notice is not shown: the line links to the guide instead.
  if (plan.embed) {
    const a = Object.assign(document.createElement('a'), { id: 'blocked-help', href: new URL('../docs/troubleshooting.html', location.href).href, target: '_blank', rel: 'noopener', textContent: 'Why, and what to do' });
    $('progress-line').append(a);
  }
} else if (ask) {
  askFirst();
} else if (plan.autostart) {
  launchNow();
} else progress('Choose the options, then Start.');
