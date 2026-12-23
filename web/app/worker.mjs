// The app's Worker: the vetro-wasm machine runs here, in quanta, off the
// page's thread. It receives the configuration and the inputs (keyboard,
// pointer, touch, console, power button) as messages, and sends the page
// the console output, the changed rectangles of the scanout (transferred
// ArrayBuffers, no copies), the cursor and the statistics.
//
// Inputs reach the machine between one quantum and the next, that is at a
// precise instruction count: the `inputLog` register (instruction, event)
// is what the M10 replay will play back.
//
// Time: the guest counts instructions (10 ns each). With `realtime` the
// Worker does not let guest time run ahead of the real clock by more than
// AHEAD_MS: quanta end there (a WFI stops at the end of its quantum instead
// of jumping to its timer) and the Worker waits for the clock, woken at once
// by an input; without it, it goes at full speed. While a disk waits for
// data (`Blocked`) guest time is stopped (ADR 0014).
//
// File manager (M8, ADR 0020): with `files` the machine has virtio-vsock and
// the Worker holds the `GuestFiles` client of the guest's `vetro-files`
// daemon; the page's requests (`files` messages) are inputs like the others
// (recorded in `inputLog`), the client advances between one slice and the
// next, and replies, inotify events and status go back to the page
// (`files-reply`, `files-event`, `files-status`). After a snapshot restore
// the client is new: the connections left in the snapshot are closed.
//
// Network inspector and timeline (M7, ADR 0023): with the network the
// capture is on from boot; every ~0.7 s, if something changed, the Worker
// sends the page the list of requests and the timeline (`analysis`);
// detail, HAR and pcapng on request (`inspect`). User inputs are annotated
// by vetro-wasm; here the file manager commands are annotated (not the
// panel's reads) and, as effects, the changed files seen by the watches.
//
// Record & replay (M10, ADR 0019 and 0023): the page's commands (`rr`) run
// between one slice and the next. At the end of a recording (or after
// loading a log) the keyframes go to OPFS (`vetro-recordings/`,
// `Recording` of web/node/recording.mjs) and the log stays there for the
// next session. A replay (also a jump to an instruction) restarts from the
// nearest keyframe: during the replay the page's inputs are discarded, the
// file manager is closed, no real time and no cached snapshots; at the
// requested point the machine stops (`paused`: registers and memory are
// read with `inspect`), at the end of the replay the verdict
// (`replay-ended`: `Finished` = identical replay, `Diverged`) and the
// machine runs free again.
//
// Persistence (M6, ADR 0017):
// - the guest's writes to the disks go to the copy-on-write overlay, which
//   is saved in OPFS (`vetro-overlays/`) between one slice and the next (at
//   most once per second, and always when the guest stops waiting) and is
//   reapplied in the next session; an overlay of another base image is
//   discarded;
// - the machine snapshot is saved in OPFS (`vetro-snapshots/`) the first
//   time the guest is at rest (boot finished), and again when it is at rest
//   and the disks have changed since then, or on request from the page.
//   At rest: `Idle`, or REST_NS of guest time without console output,
//   without scanout changes, without inputs and without disk activity (the
//   kernel always has a timer, so `Idle` alone is not enough). The key
//   includes the format version, the hashes of kernel and initramfs, the
//   command line, the machine configuration and the identity of the disks;
//   the metadata hold the overlay generation of each disk at the time of
//   the save. In the next session the snapshot is restored instead of
//   booting the kernel, if the overlays are still at that generation.
//
// Vetro's AOSP image (M5/M6, ADR 0028), with `config.android`:
// - the version's manifest.json (R2 or a local server) gives the image hashes
//   (snapshot key) and their URLs; boot, vendor_boot and init_boot are
//   downloaded (checked with the sha256, kept in OPFS, `vetro-images/`) only
//   for a cold boot; the disk is the `web/disk.json` map (LayoutSource: super
//   and userdata from the sparse files with HTTP Range), with the block cache
//   in OPFS;
// - the boot phases (BootProgress) go to the page (`progress`);
// - after sys.boot_completed the ADB client (web/node/adb.mjs) connects to
//   adbd (TCP 5555 in the guest, GuestSocket), keeps the screen on, watches
//   for the home screen (launcher focused and drawn on the scanout) and
//   serves the page's requests (`adb`: shell, devices, install of a dropped
//   APK or of an app from the catalog, with push progress, and `open` of an
//   installed package, ADR 0033); the requests are inputs (recorded in
//   `inputLog`);
// - the snapshot is saved ANDROID_HOME_NS of guest time after the home screen
//   is drawn, after an APK install and on request; no console idle heuristic
//   (Android always writes). The snapshot is the unit of persistence: it
//   also holds the guest's disk writes (the copy-on-write layer), so there is
//   no separate overlay (hundreds of MiB more to write and read back). The
//   next session resumes from the last snapshot: writes made after it are
//   lost, like going back to the last saved state; without a snapshot the
//   first boot runs again. Snapshots go to and come from OPFS in chunks.
//
// Deferred snapshots (ADR 0046): a save only copies on this thread. The
// machine is captured as it is (devices and disk copy-on-write copied, the RAM
// trapped copy-on-write: a page the guest writes is copied first), the guest
// goes on at once, and between slices the RAM goes, page by page, to the
// saver Worker (web/app/save-worker.mjs), which compresses it with our LZ and
// writes the file to OPFS; the file is the one a synchronous save at that
// instant writes, and replaces the previous snapshot only once complete. The
// pieces are handed over only after SAVE_QUIET_MS without user inputs
// (unless the kept pages pass KEPT_MAX), at most WINDOW bytes ahead of the
// saver. Without a saver (no Worker, small level) the save is synchronous as
// before.
//
// Internet access (ADR 0048), with `config.gateway` (the default gateway of
// web/node/relay.mjs or `?gateway=URL`; `?net=offline` keeps the sinkhole):
// the machine's uplink goes online at start and after every restore or
// replay (a DOWN first: the connections recorded in the machine do not
// exist at the gateway). Between one slice and the next the frames the
// guest produced go to the gateway (GatewayClient: WebSocket lanes), and the
// gateway's frames enter the machine with relayPush, a recorded input; in
// replay the frames come from the log and the outputs are discarded.
//
// Accelerated graphics (ADR 0037), with `config.gpu === 'webgl'` and Android:
// the machine's GPU offers 3D (DEV.GPU_3D) with the gfxstream decoder, the
// image gets GFXSTREAM_PARAMS (gfxstream EGL instead of SwiftShader), and the
// decoder's op batches run here on a WebGL2 context of an OffscreenCanvas
// (web/app/gl.mjs). A presented scanout reaches the page as an ImageBitmap
// (`frame3d`), not as RGBA rectangles. Without WebGL2 or with limits below
// the fixed profile the Worker falls back to SwiftShader (`gpu` status).
// Snapshots include the decoder's state and the GPU's contents (read back from
// WebGL2 at save time, uploaded to a fresh context at restore); their key
// differs from the SwiftShader path's (devices and boot parameters).

import { DEV, INOTIFY, INPUT, instantiate, Machine, setGlExecutor, setLazySource, setLazyWaitHook, TIMELINE_EFFECT, TIMELINE_INPUT, trapFrames } from '../node/vetro.mjs';
import { WebGlExecutor } from './gl.mjs';
import { BatchRing, encodeCapture, gzip } from './gl-capture.mjs';
import { Recording, recordRefusedText } from '../node/recording.mjs';
import { BlobSource, DiskFeeder, LayoutSource, MemoryCache, OpfsCache, prefetchBlocks, RangeSource } from '../node/disk.mjs';
import { AdbClient } from '../node/adb.mjs';
import { adbDiagState, deepDiag, noteAdb } from './adb-diag.mjs';
import { ROTATION_DEX_PATH, ROTATION_LOG, ROTATION_TURN, ROTATION_TURN_CLIP, ROTATION_TURN_DEX_PATH, ROTATION_WATCH, rotationDex, rotationTurnDex } from '../node/rotation-watch.mjs';
import { parseRotationLine, parseTurnLine, RotationGate, TurnOnFrame } from './rotation.mjs';
import { CLIP_DEX_PATH, CLIP_MAX_BYTES, CLIP_SERVE, ClipServer, clipDex } from '../node/clipboard.mjs';
import { DROP_DIR, dropPlanCommand, dropRefusal, nameCandidates, parseDropPlan, safeFileName, scanCommand } from '../node/file-drop.mjs';
import { noPrefetchRecord } from '../node/prebuilt.mjs';
import { prefetchWhyNot, sitePrefetchList } from '../node/prebuilt.mjs';
import { SITE_LAZY_ORDERS, SITE_PREFETCH_LISTS } from './prefetch/lists.mjs';
import { apkInfo } from '../node/apk.mjs';
import { nextSpeed, speedBackoff, SPEED_WINDOW_MS } from './speed.mjs';
import { afterRestoreShells, AUDIO_PARAMS, CLOCK_DEFER_MS, clockDue, coresThroughFiles, ANDROID_DISK, ANDROID_HOME_NS, adbSetupCommands, restoreMarks, coresOnlineCommand, coresStatus, LEGACY_CORES, ANDROID_PARAMS, forgetRetired, publishedAndroid, BootProgress, GFXSTREAM_PARAMS, gridColors, HOME_DRAW_NS, HOME_MIN_COLORS, HOME_POLL_NS, HOME_QUERY, isHome, clockCommand, machineDevices, openAppCommand, resolveAndOpenCommand, ScanoutReads, SETUP_PROP, setupMark, timeZoneCommand, tuningCommand } from '../node/android.mjs';
import { checkPhoneFile, configHashHex, exportHeader, exportName, importPhoneFile, PhoneFileRefusal, refusalText, writePhoneFile } from '../node/phonefile.mjs';
import { autoSaveDue, DiskOverlay, lifecycleSaveWait, lifecycleSaveWanted, fromBase64, opfsFile, SAVE_QUIET_MS, sha256Hex, SnapshotStore, snapshotKey, staleReason, toBase64 } from '../node/persist.mjs';
import { BackgroundSave, startSaver } from '../node/background-save.mjs';
import { down as relayDown, GatewayClient, online as relayOnline } from '../node/relay.mjs';
import { FILES_LOCK, FILES_WAIT_STATUS, holdFiles, openSync, SAVER_LOCK, waitForFiles } from '../node/opfs-wait.mjs';
import { LazyPhone, lazyIndexUrl, lazyOrderPieces, lazyStopText } from '../node/lazy.mjs';
import { fetchBytes, STALL_MS, stallText } from '../node/stall.mjs';
import { androidSnapshotKey, downloadPrebuilt, fetchJitHint, FETCH_TIMEOUT_MS, findLegacyPhone, findOlderPhone, findPhone, findSavedPhone, prebuiltSource, JIT_HINT_ENTRY, jitHintForRestore, phoneOrigin, PREBUILT_CHUNK, prebuiltBlocksUrl, prebuiltJitUrl, prebuiltSnapUrl, prefetchDue, saveJitHint, withTimeout, downloadTrace, STEP_MS } from '../node/prebuilt.mjs';

/**
 * The system JIT's defaults: entries with the interpreter before a block is
 * compiled, and blocks per module (`?jitthreshold=`, `?jitbatch=` and
 * `?jitbudget=` MiB change them for measurements).
 *
 * 256 entries, not the 64 of the benchmarks: while an Android app opens, 64
 * compiles 70-80 MiB of wasm every 30 s against a budget of 96 (CODE_BUDGET),
 * so modules are evicted and translated again all the time; 256 compiles
 * half of it and evicts nothing (hosted runner, 2026-11-16: the app on
 * screen in 11 s instead of 17-18, installed in 28 s instead of 41-44). The
 * Linux guest's boot is 7% slower with it (1.67 s against 1.56 s).
 */
const JIT_THRESHOLD = 256;
const JIT_BATCH = 16;

// The guest CPU speed (ADR 0051, ADR 0103): the rule is `nextSpeed`
// (speed.mjs), applied once every SPEED_WINDOW_MS, also with the cores in
// parallel. Every change is a machine input (recorded when a recording
// runs, which needs the cores in turns). `?speed=N` fixes it instead.

/** Largest quantum (instructions). */
const QUANTUM = 1_000_000;
/**
 * Wall time a quantum should take: the page's messages (inputs) get in only
 * between slices, and a slice ends after the quantum that crosses SLICE_MS.
 * With Android in the browser the guest runs at a few tens of MIPS, so a
 * fixed 1M-instruction quantum took 20-200 ms: quanta are sized from the
 * measured speed instead.
 */
const QUANTUM_MS = 3;
const SLICE_MS = 12;
/**
 * Real time: how far (ms) guest time may run ahead of the real clock. Past
 * it the Worker waits for the clock, woken at once by an input, instead of
 * running more quanta: a guest early by seconds would then crawl for as
 * long after an input (one quantum per wait), which the user feels as taps
 * doing nothing.
 */
const AHEAD_MS = 4;
/** Instructions per millisecond of guest time (10 ns each). */
const STEPS_PER_MS = 100_000;
/** Smallest quantum, so a quantum always makes progress. */
const MIN_QUANTUM = 20_000;
/** Measured guest speed (instructions per ms of wall time), for QUANTUM_MS. */
let stepsPerMs = 50_000;
/**
 * A deferred save (ADR 0046) hands its pages over regardless of the user's
 * inputs once the guest has written this many bytes of pages it still has to
 * take (each written page is kept until then).
 */
const KEPT_MAX = 256 << 20;
/** Overlays are saved at most every this many ms while the guest works. */
const PERSIST_MS = 1000;
/** Guest time without activity after which the guest is at rest (1.5 s). */
const REST_NS = 1_500_000_000n;
/** Console tail kept for the snapshot (the page shows it again). */
const CONSOLE_TAIL = 64 * 1024;
/** If the home screen does not come within this long after sys.boot_completed, the snapshot is saved anyway. */
const HOME_GIVE_UP_NS = 3000_000_000_000n;
/** Wait (guest time) before trying to connect to adbd again. */
const ADB_RETRY_NS = 5_000_000_000n;
const EV_SYN = 0;
const EV_REL = 2;
const REL_WHEEL = 8;

let m = null;
let exports = null;
let feeder = null;
/** The JIT's host side (web/node/jit-engine.mjs): its compile times go into the stats. */
let jitHost = null;
let jitProfileOn = false;
// ?kstats=1 (research): kernel and user counters in the stats.
let kstatsOn = false;
let cfg = null;
let running = false;
const inbox = [];
let wake = null;
const inputLog = [];
/** Persistent overlay of each disk (or null). */
let overlays = [];
let store = null;
/** The machine's snapshot key: the prebuilt snapshots' key on the server too (ADR 0031). */
let snapKey = null;
/** The parts `snapKey` was made of (an export names them, to explain a mismatch: ADR 0097). */
let snapKeyParts = null;
/**
 * Where this machine's phone is kept in OPFS: `snapKey`, or `snapKey-<source>`
 * for a phone that started from an app's or the demo's prebuilt snapshot
 * (`savedPhoneKey`, ADR 0052 amendment of 2026-12-03). Every local read and
 * write of the snapshot and its JIT hint uses it.
 */
let phoneKey = null;
/**
 * A ready-made phone restored lazily (`?lazy=1`, ADR 0078): its RAM still
 * arriving (web/node/lazy.mjs LazyPhone), and the promise of its end.
 */
let lazyPhone = null;
let lazyDone = null;
/** The catalog apps of the saved phone's prebuilt snapshot (`meta.apps`), kept in its later saves. */
let phoneApps = null;
/** Where the restored prebuilt snapshot came from (its prefetch list is there too). */
let prebuiltFrom = null;
/** The compiled vetro-wasm module (the saver Worker instantiates it too). */
let wasmModule = null;
/** The saver Worker (ADR 0046): a promise of it, or of null if there is none. */
let saver = null;
/** The deferred save in progress (BackgroundSave), or null. */
let bgSave = null;
/** A save in the foreground in progress (its promise), or null. */
let savingNow = null;
/**
 * ADR 0097: an export or an import of the saved phone in progress
 * ({ what }: the page's saves wait meanwhile), and whether a phone was
 * imported (then this page saves nothing more: the running machine would
 * overwrite it; the page reloads to restore it).
 */
let phoneTransfer = null;
let phoneImported = false;
/**
 * The JIT hint of ADR 0063: region starts seeded at restore (and where they
 * came from: `local`, or `prebuilt` for the one published next to the
 * prebuilt snapshot, ADR 0064), the last one saved.
 */
const jitHint = { seeded: null, from: null, saved: null };
/** ADR 0074: the guest cores set online after adb connected ({ wanted, online, ms, afterStartMs }). */
let coresOnline = null;
/** ADR 0084: the clock, time zone and tuning shell after adb connects: when sent, wall ms, guest seconds per command. */
let restoreShell = null;
/** ADR 0084: the cores asked of vetro-files right after a restore (a promise of coresThroughFiles), or null. */
let coresFiles = null;
/** ADR 0084: the clock's shell waiting for the guest to catch up ({ send, deadline }), or null. */
let deferredRest = null;
/**
 * ADR 0081, "The default": when and why the rotation source started
 * ({ source, why, startedMs, firstLineMs }, ms from the start), or null.
 */
let rotationStarted = null;
/** The prebuilt snapshot's JIT hint, fetched while the snapshot downloads (ADR 0064). */
let prebuiltHint = null;
/** The ready-made phone downloaded on this visit, `{ bytes, ms }` (ADR 0090: its rate decides the prefetch). */
let phoneDownload = null;
/** Metadata of the last snapshot saved or restored in this session. */
let lastSnapshot = null;
/**
 * When this visitor's phone was last saved in this browser (ISO), for a
 * refused save's note (ADR 0088 amendment); null when the phone came from
 * the ready-made one and has not been saved since ("in this visit").
 */
let lastOwnSave = null;
let saveRequested = false;
/** When (performance.now()) the pending snapshot was requested. */
let saveRequestedAt = 0;
/** Last user input reaching the machine (performance.now()). */
let lastUserInputAt = -Infinity;
/** Why the requested snapshot is saved (for the page). */
let saveWhy = 'requested';
/**
 * ADR 0091: when (performance.now()) the state the last save (or the
 * restore) holds was taken, and when anything last reached the machine
 * (inputs, adb commands): a save the page asks for on its own is taken only
 * if the second is later (`lifecycleSaveWanted`).
 */
let lastSaveAt = -Infinity;
let lastChangeAt = -Infinity;
/**
 * When the state of the last save this page wrote was taken (any kind; a
 * restore is not a write), for the ceiling on the page's own saves
 * (`lifecycleSaveWait`), and such a save waiting for it ({ why }) or null.
 */
let lastWrittenAt = -Infinity;
let autoWaiting = null;
/** Android state (config.android), or null with the test kernel. */
let android = null;
let startT0 = 0;
let consoleTail = [];
let consoleTailLen = 0;
/** File manager client (GuestFiles) and last status sent to the page. */
let files = null;
let filesKey = '';
/** Folder watched for each wd (for the timeline's file effects). */
const watchPaths = new Map();
/** 'live', 'replay' (replays the log), 'paused' (stopped at the requested point). */
let mode = 'live';
/** Timestamp (performance.now) when the user paused the VM manually, or 0. */
let vmPauseAt = 0;
/** Last timestamp frozen memory values were re-applied. */
let lastFreezeAt = 0;
/** Instruction to stop at during the replay (BigInt) or null. */
let target = null;
/** Recording and replay commands, run between one slice and the next. */
const control = [];
/** Out-of-band memory scanner operations, run between slices (also while paused). */
const memQueue = [];
/** Non-Android kernel bytes (kept so Memory Scanner can parse kallsyms/BTF on demand). */
let bootKernelBytes = null;
let recording = null;
/** Attribution window of the timeline (µs, 0 = vetro-analysis's default). */
let windowUs = 0;
let lastAnalysis = -1n;
let lastAnalysisAt = 0;
let ignoredNotice = false;
/** Real-time reference (reset when guest time jumps). */
const clock = { t0: 0, g0: 0n, paused: 0 };

/** Page inputs: how long they waited in the Worker before reaching the machine (ms). */
const inputWait = { count: 0, lastMs: 0, maxMs: 0, sumMs: 0 };
/** Absolute time (ms since the epoch), comparable with the page's. */
const absNow = () => performance.timeOrigin + performance.now();

const post = (msg, transfer = []) => postMessage(msg, transfer);

/** Waits up to `ms` (Infinity: no limit), or until a message wakes the loop (`wake`). */
function rest(ms) {
  return new Promise((ok) => {
    const timer = Number.isFinite(ms) ? setTimeout(ok, ms) : null;
    wake = () => {
      if (timer !== null) clearTimeout(timer);
      ok();
    };
  }).finally(() => (wake = null));
}

// A task boundary without setTimeout's clamp (at least 4 ms once timeouts
// nest, a quarter of every 12 ms slice): the page's messages get in, and the
// machine goes on at once. A message to ourselves queues behind the page's
// messages; scheduler.yield() is not used: its continuation runs ahead of
// other tasks, so it could keep the page's inputs waiting.
const yieldChannel = new MessageChannel();
const yieldQueue = [];
yieldChannel.port1.onmessage = () => yieldQueue.shift()?.();
const yieldToEvents = () => new Promise((ok) => {
  yieldQueue.push(ok);
  yieldChannel.port2.postMessage(0);
});
const status = (text) => post({ type: 'status', text });

/** The ready-made phone's download trace (downloadPrebuilt's), or null. */
let dlTrace = null;

/** What the Worker is doing, for the page's diagnostics (ADR 0099). */
function workerDiag() {
  const now = performance.now();
  return {
    running, mode: typeof mode === 'string' ? mode : null, machine: !!m,
    download: dlTrace ? { ...dlTrace, ageMs: Math.round(now - dlTrace.since), since: undefined } : null,
    feeder: feeder ? { ...feeder.stats } : null,
    lazy: lazyPhone ? { done: lazyPhone.done } : null,
    // The save being started (which step, for how long) and the core Workers.
    saving: saveAt ? { step: saveAt.step, ageMs: Math.round(now - saveAt.since) } : null,
    cores: m?.parallelState?.() ?? null,
    // ADR 0106: the page's adb client and the request in progress.
    adb: android ? adbDiagState(android, now) : null,
  };
}

/** The console's output while deep diagnostics read it (ADR 0106), else null. */
let diagConsole = null;

/** The bytes of a chosen file or of a URL. */
async function bytesOf(src, what) {
  if (!src) return null;
  if (src.file) return new Uint8Array(await src.file.arrayBuffer());
  status(`downloading ${what}: ${src.url}`);
  return fetchFile(src.url);
}

/**
 * The whole body of `url`: a network error, or a connection that sends
 * nothing for STALL_MS (ADR 0099), asked again up to 3 attempts in all; an
 * HTTP error is not.
 */
async function fetchFile(url) {
  for (let attempt = 1; ; attempt++) {
    try {
      const { res, bytes } = await fetchBytes((...a) => fetch(...a), url);
      if (!res.ok) throw Object.assign(new Error(`${url}: status ${res.status}`), { http: true });
      return bytes;
    } catch (e) {
      if (e.http || attempt >= 3) throw e;
      status(`download asked again: ${e.stall ? stallText() : 'the connection broke'} (${attempt + 1} of 3)`);
      await new Promise((ok) => setTimeout(ok, 500 << attempt));
    }
  }
}

/** A disk read asked again (ADR 0099), on the status line. */
const diskRetry = ({ stall, attempt, of }) => {
  status(`disk read asked again: ${stall ? stallText() : 'the connection broke'} (${attempt} of ${of})`);
  diskWaitShown(true);
};

/** Whether the page was told the phone waits for the network (ADR 0099, amendment). */
let diskWaiting = false;
function diskWaitShown(on, ms = null) {
  if (on === diskWaiting) return;
  diskWaiting = on;
  post({ type: 'disk-network', waiting: on, ms });
}

/** The DiskFeeder's network waits: on the status line and the page's note. */
function diskNetwork({ waiting, attempt, ms }) {
  if (waiting) {
    status(`disk reads waiting for the network: nothing could be read for ${(ms / 1000).toFixed(0)} s (try ${attempt})`);
    diskWaitShown(true);
  } else {
    status(`disk reads resumed after ${(ms / 1000).toFixed(0)} s without the network`);
    diskWaitShown(false, ms);
  }
}

async function openDisk(d, i, sources) {
  const source = sources[i] ?? (d.file ? new BlobSource(d.file) : d.layout ? await new LayoutSource(d.layout, { onRetry: diskRetry }).open() : await new RangeSource(d.url, { onRetry: diskRetry }).open());
  sources[i] = source;
  let cache = null;
  if (d.url || d.layout) {
    if (cfg.opfs) {
      try {
        const size = Math.floor(source.size / 512) * 512;
        cache = await OpfsCache.open(source.key, d.blockSize, Math.ceil(size / d.blockSize), size);
      } catch (e) {
        status(`OPFS not available (${e.message ?? e}): in-memory cache`);
      }
    }
    cache ??= new MemoryCache();
  }
  const index = feeder.add(source, { cache, blockSize: d.blockSize, maxBlocks: d.maxBlocks ?? 0, readOnly: d.readOnly, readahead: d.readahead ?? 1 });
  status(`disk ${i}: ${d.url ?? d.layout ?? d.file.name}, ${(source.size / 2 ** 20).toFixed(1)} MiB, ${d.blockSize >> 10} KiB blocks`);
  overlays[index] = null;
  // With Android the unit of persistence is the snapshot (which also holds
  // the guest's writes): no separate overlay (see the top of the file).
  if (cfg.persist && cfg.opfs && !d.readOnly && !android) {
    try {
      const file = await opfsFile('vetro-overlays', `${(await sha256Hex(source.key)).slice(0, 32)}.cow`);
      const o = DiskOverlay.open(m, index, file, source.key);
      overlays[index] = o;
      const info = o.info;
      if (o.opened.code === 'Mismatch' || o.opened.code === 'Corrupt') status(`disk ${i}: ${o.opened.message}`);
      else if (o.opened.code === 'Loaded') status(`disk ${i}: persistent overlay, ${info.clusters} clusters written in previous sessions`);
    } catch (e) {
      status(`disk ${i}: persistent overlay not available (${e.message ?? e}): writes in memory only`);
    }
  }
  return index;
}

const devicesOf = (c) => machineDevices(DEV, c);

/** The WebGL2 executor of the accelerated path (ADR 0037), or null. */
let glExec = null;
let glStatsAt = 0;
/** Graphics diagnostics (ADR 0071): bytes of the ring of recent batches. */
const GL_RING_BYTES = 16 << 20;
/** Contents a capture's keyframe may read back (asked for, after an error). */
const GL_KEYFRAME_MAX = 512 << 20;
const GL_KEYFRAME_MAX_AUTO = 128 << 20;
/** A capture in progress (a Promise), the one taken after the first GL error, and whether it was tried. */
let glCapturing = null;
let glErrorCapture = null;
let glAutoCaptureTried = false;
let glReportVersion = -1;

/** Diagnostics of `exec` per `?gldiag=` ('0' off, 'ops' a check after every op, else on). */
function setGlDiag(exec, mode) {
  exec.diag.checkEvery = mode === '0' ? 0 : 1;
  exec.diag.everyOp = mode === 'ops';
  exec.ring = mode === '0' ? null : new BatchRing(GL_RING_BYTES);
}

/**
 * A graphics capture (ADR 0071, web/app/gl-capture.mjs): the keyframe, then
 * the next `frames` presents (at most `ms`), the ring's history and the first
 * failing batch, with the device, the errors and `page` (what the page knows:
 * profile, URL). Returns { bytes (gzip), name, info }.
 */
async function glCapture({ reason = 'asked', frames = 3, ms = 3000, page = {}, maxBytes = GL_KEYFRAME_MAX } = {}) {
  if (!glExec || !m) throw new Error('no WebGL graphics in this session (gpu=webgl)');
  // One at a time: after the one in progress (the automatic one, say).
  while (glCapturing) await glCapturing.catch(() => {});
  let release;
  glCapturing = new Promise((ok) => { release = ok; });
  try {
    // Before the keyframe: its readbacks would end the history.
    const history = glExec.ring?.snapshot() ?? null;
    const t0 = performance.now();
    const key = m.glCaptureKeyframe(maxBytes);
    const keyframeMs = performance.now() - t0;
    if (!key) throw new Error(`no keyframe: no 3D renderer, or its contents exceed ${maxBytes >> 20} MiB`);
    const done = glExec.startCapture(key, { maxFrames: frames });
    const timer = setTimeout(() => glExec.finishCapture('time'), ms);
    const r = await done;
    clearTimeout(timer);
    const replay = new Uint8Array(r.bytes);
    let p = 0;
    for (const b of r.parts) {
      replay.set(b, p);
      p += b.byteLength;
    }
    const sections = [{ name: 'replay', bytes: replay, keyframeBytes: r.keyframeBytes, batches: r.batches, frames: r.frames, stoppedBy: r.why }];
    if (history) sections.push({ name: 'history', bytes: history.bytes, batches: history.batches, ms: Math.round(history.ms), dropped: glExec.ring.dropped });
    const eb = glExec.diag.errorBatch;
    if (eb) sections.push({ name: 'error-batch', bytes: eb.bytes, batch: eb.batch, errors: eb.errors });
    // The live page's last frame: the replay's last frame must match it.
    if (r.screen) sections.push({ name: 'screen', bytes: r.screen.rgba, width: r.screen.width, height: r.screen.height, format: 'RGBA rows from the top' });
    const header = {
      format: 'vetro-gl-capture', created: new Date().toISOString(), reason, keyframeMs: Math.round(keyframeMs),
      device: glExec.deviceInfo(), errors: glExec.errorReport(), executor: { ...glExec.stats }, decoder: m.glStats(),
      app: { ...page, cpus: cfg?.cpus ?? 1, width: cfg?.width, height: cfg?.height, manifest: android?.manifestUrl ?? null, snapshotKey: snapKey ?? null, userAgent: navigator.userAgent },
    };
    const raw = encodeCapture(header, sections);
    const t1 = performance.now();
    const bytes = await gzip(raw);
    const info = {
      reason, size: bytes.byteLength, raw: raw.byteLength, keyframeBytes: r.keyframeBytes, keyframeMs: Math.round(keyframeMs),
      gzipMs: Math.round(performance.now() - t1), batches: r.batches, frames: r.frames, stoppedBy: r.why,
      history: history ? { batches: history.batches, bytes: history.bytes.byteLength, ms: Math.round(history.ms) } : null,
      errors: header.errors.kinds.length,
    };
    const name = `vetro-gl-${new Date().toISOString().replace(/[:.]/g, '-')}.vglcap.gz`;
    return { bytes, name, info };
  } finally {
    glCapturing = null;
    release();
  }
}

/** The first GL error of the session: a capture, kept for the page to download (once). */
function glAutoCapture() {
  if (glAutoCaptureTried || !glExec?.diag.checkEvery) return;
  glAutoCaptureTried = true;
  glCapture({ reason: 'first GL error', maxBytes: GL_KEYFRAME_MAX_AUTO }).then((r) => {
    glErrorCapture = r;
    post({ type: 'gl-capture', auto: true, name: r.name, info: r.info });
  }, (e) => post({ type: 'gl-capture', auto: true, error: String(e.message ?? e) }));
}

/**
 * WebGL2 for the accelerated path: an executor on an OffscreenCanvas, or the
 * reason why not (then the image keeps SwiftShader).
 */
function makeGlExecutor(c) {
  if (typeof OffscreenCanvas === 'undefined') return { why: 'no OffscreenCanvas in the Worker' };
  try {
    const probe = new OffscreenCanvas(1, 1).getContext('webgl2');
    if (!probe) return { why: 'no WebGL2' };
    const short = WebGlExecutor.check(probe);
    probe.getExtension('WEBGL_lose_context')?.loseContext();
    if (short.length) return { why: `WebGL2 limits below the profile: ${short.join(', ')}` };
    const exec = new WebGlExecutor(new OffscreenCanvas(c.width, c.height), (bitmap, width, height) => {
      turnWithFrame('frame');
      post({ type: 'frame3d', bitmap, width, height, at: performance.timeOrigin + performance.now() }, [bitmap]);
    });
    return { exec };
  } catch (e) {
    return { why: String(e.message ?? e) };
  }
}

/** ADR 0107: how long a new machine waits for its RAM, and how often it asks. */
const RAM_WAIT_MS = 20_000;
const RAM_RETRY_MS = 1000;

/**
 * The machine, its RAM asked for fallibly (ADR 0107). Right after a reload
 * the page before this one may still hold its memory in the same renderer:
 * the RAM is asked for again every RAM_RETRY_MS for RAM_WAIT_MS, then the
 * page is told in words (`code: 'MachineMemory'`), never a trap.
 */
async function newMachine(c) {
  const t0 = performance.now();
  for (let n = 1; ; n++) {
    try {
      const made = new Machine(exports, { ramSize: BigInt(c.ramMiB) << 20n, devices: devicesOf(c), width: c.width, height: c.height, cpus: c.cpus ?? 1 });
      if (n > 1) status(`the phone's memory was had after ${n} tries, ${((performance.now() - t0) / 1000).toFixed(1)} s`);
      return made;
    } catch (e) {
      if (e.code !== 'Memory') throw e;
      const waited = performance.now() - t0;
      if (waited >= RAM_WAIT_MS) {
        status(`no memory for the phone after ${n} tries in ${(waited / 1000).toFixed(1)} s: ${e.message}`);
        throw Object.assign(new Error(e.message), { code: 'MachineMemory' });
      }
      if (n === 1) status(`waiting for the browser to give back the memory of the page before this one (${e.message})`);
      await new Promise((ok) => setTimeout(ok, RAM_RETRY_MS));
    }
  }
}

/** New machine with the disks (and their overlays). */
async function build(c, sources) {
  bgSave?.cancel('new machine');
  for (const o of overlays) o?.close();
  overlays = [];
  m?.free();
  // The disks' OPFS caches are opened again below: their files are released
  // first (a sync access handle is exclusive: opening them while the last
  // machine's are open fails, and the disk would fall back to an in-memory
  // cache that downloads again what OPFS has, e.g. after restoring a phone
  // saved with another core count).
  feeder?.close();
  m = await newMachine(c);
  if (c.bgShare) m.snapshotBgShare(true);
  if (glExec) m.glEnable();
  // ADR 0099, amendment: a guest read the network cannot serve waits (the
  // guest's time stopped) instead of an I/O error; `?diskwait=0` (a test
  // knob) keeps the error.
  feeder = new DiskFeeder(m, { waitForNetwork: c.diskWait !== false, onNetwork: diskNetwork });
  for (const [i, d] of (c.disks ?? []).entries()) await openDisk(d, i, sources);
}

/** Saves the changed overlays; returns whether it wrote anything. */
function persistOverlays() {
  let wrote = false;
  for (const o of overlays) if (o?.persist()) wrote = true;
  return wrote;
}

const generations = () => overlays.map((o) => (o ? o.generation : null));

// ---- Parallel cores (ADR 0042) --------------------------------------------

/** Workers' reports of the last parallel stretch. */
let coreReports = [];

/**
 * Cores 1..n back in turns (deterministic) before what needs it: a
 * snapshot, a recording or a replay. Resolves at once with one core.
 */
async function pauseCores() {
  if (m?.parallel) coreReports = await m.stopParallel();
}

/**
 * Cores 1..n in their Workers again (if the machine has several, the page
 * is isolated and no recording or replay is in progress). With the
 * accelerated graphics the GPU is serviced on this Worker, which owns the
 * WebGL context, by core 0 (ADR 0069): the other cores leave it to it.
 */
/** ADR 0104: a JIT measurement knob of `?jittune=` is on. */
const jitTune = (k) => (cfg?.jitTune ?? []).includes(k);

async function resumeCores() {
  if (!m || m.parallel || (cfg.cpus ?? 1) < 2 || mode !== 'live' || !exports.module || cfg.cpuTurns) return;
  if (m.rrStatus?.().state === 'Recording') return;
  try {
    // The core Workers' script from the app's own folder: inside the scope
    // of coi-serviceworker where it provides the isolation (core-worker.mjs).
    // ADR 0104: the JIT measurement knobs (?jittune=).
    const tune = { adoptWhole: jitTune('adopt-whole'), sharePeers: jitTune('peers-all') ? 'all' : 'running' };
    const n = await m.startParallel({
      jit: cfg.jit ? { threshold: cfg.jitThreshold ?? JIT_THRESHOLD, batch: cfg.jitBatch ?? JIT_BATCH, adoptWhole: tune.adoptWhole } : null,
      sharePeers: tune.sharePeers,
      // ADR 0078: a core that needs a page still absent fetches it itself.
      lazy: lazyPhone && !lazyPhone.done ? lazyPhone.coreSource : null,
      workerUrl: new URL('./core-worker.mjs', import.meta.url),
      // ADR 0102: the JIT's code budget split by the cores that run, not by
      // the parked ones (ADR 0074).
      running: cfg.hotplug ? cfg.onlineCores : null,
    });
    showCores(n + 1, true);
  } catch (e) {
    status(`cores in turns: ${e.message ?? e}`);
  }
}

/**
 * The status line about the cores (`coresStatus`): with the 4-core phone,
 * what the page is bringing online until the guest says which are.
 */
function showCores(cores, parallel) {
  const line = coresStatus({ cores, parallel, hotplug: !!cfg.hotplug, wanted: cfg.onlineCores ?? 1, online: coresOnline?.online ?? null });
  if (line) status(line);
}

/** The step of the save being started, for the diagnostics: { step, since }, or null. */
let saveAt = null;
const saveStep = (step) => (saveAt = step ? { step, since: performance.now() } : null);

/** Machine snapshot in OPFS, together with the overlays (saved first). */
async function saveSnapshot(why) {
  // ADR 0091: a periodic save runs only in the background (a save in the
  // foreground stops the phone for seconds, and the visitor is looking).
  if (why === 'periodic' && (cfg.bgSave === false || !(await getSaver()))) {
    status('periodic save skipped: only deferred saves run while the page is visible');
    return;
  }
  // A save reads the whole RAM: with a lazily restored phone it waits for
  // the rest to arrive in the background (otherwise the module would fetch
  // every missing piece at once, blocking, ADR 0078).
  if (lazyPhone && !lazyPhone.done) {
    status('the save waits for the phone to finish arriving');
    await lazyDone?.catch(() => {});
  }
  // Still not whole (no background download, or it failed): the save writes
  // the file the download was kept in, so the download stops being kept, and
  // the module brings the missing pieces in itself.
  if (lazyPhone && !lazyPhone.done && !lazyPhone.abandoned) {
    status('the phone is saved before all of it arrived: the rest is fetched now');
    lazyPhone.abandon();
  }
  saveStep('stopping the cores');
  await pauseCores();
  // A trap inside vetro-wasm (out of memory, a panic) may leave the board's
  // lock held: the cores would then wait for it for good and the phone would
  // freeze (VM job 00120, ADR 0088). Such a machine is not run again.
  let trapped = false;
  try {
    // ADR 0063: the JIT's hot region starts next to the snapshot, a hint for
    // the next restore (`?jithot=0` turns it off).
    if (cfg.jit && cfg.jitHot) {
      saveStep('writing the JIT hint');
      const t = performance.now();
      // An empty one (the cores in their own Workers) keeps the previous hint.
      const hot = m.jitHot();
      const saved = await saveJitHint(store, phoneKey, hot).catch((e) => status(`JIT hint not saved: ${e.message ?? e}`));
      jitHint.saved = { bytes: saved ? hot.length : 0, ms: performance.now() - t };
    }
    saveStep('starting the saver');
    if (!(await saveSnapshotBackground(why))) {
      saveStep('saving in the foreground');
      await saveSnapshotNow(why);
    }
  } catch (e) {
    trapped = e instanceof WebAssembly.RuntimeError;
    throw e;
  } finally {
    saveStep('resuming the cores');
    if (!trapped) await resumeCores();
    saveStep(null);
  }
}

/** The saver Worker, started once; null if it cannot run (then saves are synchronous). */
function getSaver() {
  if (typeof Worker === 'undefined' || !wasmModule) return (saver ??= Promise.resolve(null));
  saver ??= startSaver(new URL('./save-worker.mjs', import.meta.url), {
    module: wasmModule,
    dir: 'vetro-snapshots',
    onReply: (msg) => {
      if (bgSave) {
        bgSave.reply(msg);
        wake?.();
      } else if (msg.type === 'error') status(`snapshots in the foreground: ${msg.message}`);
    },
    onFail: (text, started) => {
      if (!started) return status(`snapshots in the foreground: no saver Worker (${text})`);
      status(`snapshots in the foreground: saver Worker failed (${text})`);
      bgSave?.cancel('saver Worker failed');
      saver = Promise.resolve(null);
    },
  });
  return saver;
}

/**
 * Starts a deferred save (ADR 0046): false if there is no saver or the
 * machine refuses it (then the caller saves synchronously).
 */
async function saveSnapshotBackground(why) {
  // With accelerated graphics the save's first part also holds the GPU's
  // contents, uncompressed: vetro-wasm refuses the deferred save when they do
  // not fit in its memory, and the save is then done in the foreground.
  if (cfg.bgSave === false) {
    status('snapshot in the foreground: deferred saves off (?bgsave=0)');
    return false;
  }
  const w = await getSaver();
  if (!w) return false;
  persistOverlays();
  const meta = snapshotMeta(why);
  const memory = m.memoryBytes;
  let bg;
  try {
    bg = new BackgroundSave(m, (msg, transfer) => w.postMessage(msg, transfer), phoneKey, meta);
  } catch (e) {
    status(`snapshot in the foreground: ${e.message ?? e}`);
    return false;
  }
  bgSave = bg;
  const takenAt = performance.now();
  status(`saving the snapshot in the background (${why}, ${(bg.total / 2 ** 20).toFixed(0)} MiB to compress)`);
  bg.done.then(
    (r) => {
      lastSnapshot = meta;
      lastOwnSave = meta.savedAt;
      lastSaveAt = Math.max(lastSaveAt, takenAt);
      lastWrittenAt = Math.max(lastWrittenAt, takenAt);
      post({
        type: 'snapshot', why, savedAt: meta.savedAt, steps: Number(meta.steps), size: r.size, background: true,
        // On this thread (copies) and in the saver (compression and writes, its wall time).
        saveMs: bg.beginMs + bg.pumpMs, writeMs: r.wallMs, beginMs: bg.beginMs, pumpMs: bg.pumpMs, assembleMs: r.ms,
        keptMax: bg.keptMax, raw: bg.total, generations: meta.generations, memory: Math.max(memory, m.memoryBytes),
      });
    },
    (e) => status(`snapshot not saved: ${e.message ?? e}`),
  ).finally(() => {
    if (bgSave === bg) bgSave = null;
  });
  return true;
}

/**
 * ADR 0091: a save the page asked for on its own (`page hidden`,
 * `periodic`), past the ceiling: requested only if something reached the
 * machine after the state the last save or restore holds, then saved like
 * the other automatic saves (once the inputs pause and the guest rests).
 */
function requestAutoSave(why, now) {
  if (lifecycleSaveWanted({ lastChangeAt: Math.max(lastChangeAt, lastUserInputAt), lastSaveAt, pending: saveRequested || !!bgSave })) {
    saveRequested = true;
    saveRequestedAt = now;
    saveWhy = why;
  } else post({ type: 'save-skipped', why });
}

/** Metadata kept with a snapshot (as of now). */
function snapshotMeta(why) {
  const meta = {
    steps: String(m.steps),
    generations: generations(),
    console: toBase64(joinTail()),
    savedAt: new Date().toISOString(),
    why,
  };
  if (android) {
    meta.progress = android.progress.events;
    // The image it is for: snapshots of retired images are deleted.
    meta.image = android.manifest.version;
    // Which saved phone it is (ADR 0052, amendment of 2026-12-03): the apps
    // of its prebuilt snapshot (an app start finds it by them) and the folder
    // that served it (its prefetch list and JIT hint are there).
    if (phoneApps) meta.apps = phoneApps;
    if (prebuiltFrom) meta.from = prebuiltFrom;
    // The display turned (ADR 0081): a restore shows it turned at once.
    if (android.rotation) meta.rotation = android.rotation;
  }
  return meta;
}

async function saveSnapshotNow(why) {
  persistOverlays();
  const meta = snapshotMeta(why);
  // In chunks, straight to OPFS: with Android it is hundreds of MiB, which
  // whole would not fit in the module's memory (ADR 0028).
  const t0 = performance.now();
  let writeMs = 0;
  const memory = m.memoryBytes;
  if (cfg.saveLimit) m.setSaveLimit(cfg.saveLimit);
  const busy = 'saving the phone: the screen answers again when it is done';
  post({ type: 'busy', text: busy });
  let size;
  let written = 0;
  let shown = 0;
  try {
    size = await store.saveStream(phoneKey, meta, (write) => m.snapshotSaveTo((b, at) => {
      const tw = performance.now();
      write(b, at);
      writeMs += performance.now() - tw;
      // What has been written so far, on the page (ADR 0088): a long save
      // must not look like a dead phone.
      written += b.length;
      if (written - shown >= 32 << 20) {
        shown = written;
        post({ type: 'busy', text: `${busy} (${(written / 2 ** 20).toFixed(0)} MiB written)` });
      }
    }));
  } catch (e) {
    // Refused for lack of memory (ADR 0088): nothing written, the phone goes on.
    if (e.code === 'Memory') post({ type: 'save-refused', reason: e.message, since: lastOwnSave });
    throw e;
  } finally {
    post({ type: 'busy', text: null });
  }
  const saveMs = performance.now() - t0 - writeMs;
  lastSnapshot = meta;
  lastOwnSave = meta.savedAt;
  lastSaveAt = Math.max(lastSaveAt, t0);
  lastWrittenAt = Math.max(lastWrittenAt, t0);
  post({ type: 'snapshot', why, savedAt: meta.savedAt, steps: Number(m.steps), size, saveMs, writeMs, generations: meta.generations, memory: Math.max(memory, m.memoryBytes) });
}

function joinTail() {
  const out = new Uint8Array(consoleTailLen);
  let at = 0;
  for (const c of consoleTail) {
    out.set(c, at);
    at += c.length;
  }
  return out;
}

function keepTail(bytes) {
  consoleTail.push(bytes.slice());
  consoleTailLen += bytes.length;
  while (consoleTailLen - consoleTail[0].length >= CONSOLE_TAIL) consoleTailLen -= consoleTail.shift().length;
}

async function start(c) {
  cfg = c;
  const t0 = performance.now();
  startT0 = t0;
  const times = {};
  status('loading vetro-wasm');
  // ADR 0112: the page before this one is gone, but its Workers may not be:
  // nothing of the saved data is opened or read before they are. Asked now,
  // so that a start with nobody there waits for nothing.
  const leftover = c.opfs ? waitForFiles({ onWait: () => status(FILES_WAIT_STATUS) }) : null;
  const filesMine = leftover ? holdFiles(FILES_LOCK).then(async (ok) => ok && holdFiles(SAVER_LOCK, { keep: false })) : null;
  const wasm = await (await fetch(c.wasmUrl)).arrayBuffer();
  let jitEngine;
  // Compiled once: the saver Worker instantiates the same module (ADR 0046).
  wasmModule = await WebAssembly.compile(wasm);
  ({ exports, jit: jitEngine } = await instantiate(wasmModule, c.jitBudget ? { jitBudget: c.jitBudget } : {}));
  jitHost = jitEngine;
  jitEngine.adoptWhole = (c.jitTune ?? []).includes('adopt-whole');
  times.wasm = performance.now() - t0;
  if (c.gpu === 'webgl') {
    const g = c.android ? makeGlExecutor(c) : { why: 'only with the AOSP image' };
    if (g.exec) {
      glExec = g.exec;
      setGlDiag(glExec, c.glDiag ?? '1');
      setGlExecutor(glExec);
      post({ type: 'gpu', mode: 'webgl' });
    } else {
      c.gpu = null;
      post({ type: 'gpu', mode: 'swiftshader', why: g.why });
    }
  }
  if (leftover && !(await filesMine)) {
    status('snapshot cache not available (a page before this one still has it open): nothing is saved in this visit');
    c.opfs = false;
  }
  const sources = [];
  if (c.android) android = await prepareAndroid(c, sources);
  const kernel = android ? null : await bytesOf(c.kernel, 'the kernel');
  bootKernelBytes = kernel;
  const initrd = android ? null : await bytesOf(c.initrd, 'the initramfs');
  times.files = performance.now() - t0 - times.wasm;
  await build(c, sources);
  let restored = null;
  let prebuilt = false;
  if (c.snapshot && c.opfs) {
    try {
      store = await SnapshotStore.opfs();
      const t1 = performance.now();
      const common = {
        format: m.snapshotVersion,
        ramMiB: c.ramMiB,
        width: c.width,
        height: c.height,
        devices: devicesOf(c),
        disks: sources.map((s, i) => ({ identity: s.key, size: Math.floor(s.size / 512) * 512, readOnly: !!c.disks[i].readOnly })),
      };
      // Android: the key does not depend on where the image is served from,
      // and is the prebuilt snapshot's key too (ADR 0031).
      if (android) {
        const k = await androidSnapshotKey(m, { machine: c, devices: devicesOf(c), manifest: android.manifest, images: android.images, params: android.params, layout: sources[0] });
        snapKey = k.key;
        snapKeyParts = k.parts;
        // For tools (tools/aosp/prebuilt-chrome.mjs): the key and its parts.
        post({ type: 'snapshot-key', key: k.key, parts: k.parts });
      } else {
        snapKeyParts = { ...common, kernel: await sha256Hex(kernel), initrd: initrd ? await sha256Hex(initrd) : null, cmdline: c.cmdline };
        snapKey = await snapshotKey(snapKeyParts);
      }
      times.key = performance.now() - t1;
      const t2 = performance.now();
      let meta;
      if (android) {
        // The phone saved in this browser for this start, else the server's
        // (ADR 0052, amendment of 2026-12-03): the plain phone and an app's or
        // the demo's are kept apart although their machine key is the same.
        // One phone for every core count (ADR 0074): a phone this visitor
        // saved with another core count before is found and restored with
        // it, rather than downloading the new one.
        const keyArgs = { machine: c, devices: devicesOf(c), manifest: android.manifest, images: android.images, params: android.params, layout: sources[0] };
        let legacy = null;
        if (c.hotplug) {
          const keys = [];
          for (const n of LEGACY_CORES) {
            const lk = n === c.cpus ? null : await androidSnapshotKey(m, { ...keyArgs, cpus: n });
            if (lk) keys.push({ cpus: n, key: lk.key });
          }
          legacy = await findLegacyPhone({ store, key: snapKey, legacy: keys, manifestUrl: android.manifestUrl, base: c.android.prebuiltBase ?? null, app: c.android.app ?? null });
        }
        if (legacy) {
          status(`your phone, saved with ${legacy.cpus} core${legacy.cpus > 1 ? 's' : ''}`);
          Object.assign(c, { cpus: legacy.cpus, hotplug: false, cpuTurns: false });
          await build(c, sources);
          snapKey = legacy.key;
          post({ type: 'snapshot-key', key: snapKey, legacy: legacy.cpus });
        }
        // ADR 0087: no phone saved for this (default) image, but one saved on
        // an older published image: that phone is resumed, on its image.
        let older = null;
        if (!legacy && c.android.older?.length
          && !await findSavedPhone(store, snapKey, { source: await prebuiltSource(android.manifestUrl, c.android.prebuiltBase ?? null), app: c.android.app ?? null })) {
          older = await findOlderPhone({
            store, older: c.android.older, app: c.android.app ?? null,
            keysOf: async (image) => {
              const req = { ...c.android, manifest: image.manifest, prebuiltBase: image.prebuiltBase ?? null };
              const cc = { ...c, android: req };
              const src = [];
              const a = await prepareAndroid(cc, src);
              const args = { machine: c, devices: devicesOf(c), manifest: a.manifest, images: a.images, params: a.params, layout: src[0] };
              const keys = [{ cpus: c.cpus, key: (await androidSnapshotKey(m, args)).key }];
              if (c.hotplug) for (const n of LEGACY_CORES) if (n !== c.cpus) keys.push({ cpus: n, key: (await androidSnapshotKey(m, { ...args, cpus: n })).key });
              return { keys, source: await prebuiltSource(a.manifestUrl, req.prebuiltBase), android: a, disk: src[0], disks: cc.disks, req };
            },
          });
          if (older) {
            status(`your phone, saved on ${older.image.version}`);
            android = older.opened.android;
            sources[0] = older.opened.disk;
            c.disks = older.opened.disks;
            c.android = older.opened.req;
            const cpusBefore = c.cpus;
            if (older.cpus !== c.cpus) Object.assign(c, { cpus: older.cpus, hotplug: false, cpuTurns: false });
            await build(c, sources);
            snapKey = older.machineKey;
            post({ type: 'snapshot-key', key: snapKey, ...(older.cpus !== cpusBefore ? { legacy: older.cpus } : {}) });
            post({ type: 'older-image', version: older.image.version });
          } else {
            // The default image's own (findOlderPhone opened none, or none had the phone).
            status(`Android image: ${android.manifestUrl}`);
          }
        }
        const phone = legacy ?? older?.phone ?? await findPhone({
          store, key: snapKey, manifestUrl: android.manifestUrl, base: c.android.prebuiltBase ?? null,
          // Without WebGL2 there is no ready-made phone to look for (ADR
          // 0047, amendment of 2026-12-03: published for WebGL2 only, and
          // the key says which): no lookup, no 404s in the console.
          fallback: !!c.android.prebuiltFallback, app: c.android.app ?? null, download: c.android.prebuilt !== false && c.gpu === 'webgl',
        });
        phoneKey = phone.key;
        post({ type: 'saved-phone', key: phoneKey, source: phone.source, local: !!phone.meta });
        // A phone about to be downloaded: its info file says whether a
        // prefetch list is published next to it (`infoPrefetch`), so the
        // first restore does not ask for one that is not there (a 404).
        if (phone.found) {
          const record = noPrefetchRecord(phone.found.info);
          if (record !== undefined) await store.saveNoPrefetch(phoneKey, record).catch(() => {});
        }
        meta = phone.meta ?? null;
        times.read = performance.now() - t2;
        if (phone.meta) {
          ({ apps: phoneApps, from: prebuiltFrom } = phoneOrigin(phone.meta));
        } else if (phone.found) {
          times.prebuiltLookup = times.read;
          // `?lazy=1` (ADR 0078): the phone starts before its RAM has
          // arrived, if the side file is published next to it.
          const lazy = c.lazy ? await lazyPrebuilt(times, phone.found) : null;
          if (lazy) {
            prebuilt = true;
            restored = { meta: lazy, size: lazy.size, prebuilt: true, lazy: true };
          } else {
            meta = await fetchPrebuilt(times, phone.found);
            if (meta) prebuilt = true;
          }
        } else if (phone.missing) {
          times.prebuiltLookup = times.read;
          // The page says why in plain words (coldBootReason).
          post({ type: 'prebuilt', state: 'missing', reason: phone.missing });
        } else if (c.android.prebuilt !== false && c.gpu !== 'webgl') {
          post({ type: 'prebuilt', state: 'missing', reason: 'no ready-made phone without WebGL2 graphics' });
        }
      } else {
        phoneKey = snapKey;
        meta = await store.loadMeta(phoneKey);
        times.read = performance.now() - t2;
      }
      const stale = meta && staleReason(meta, overlays);
      if (meta && stale) {
        status(`snapshot not used: ${stale}`);
        forgetPhoneOrigin();
      }
      if (meta && !stale) {
        status(`restoring the snapshot (${(meta.size / 2 ** 20).toFixed(0)} MiB)`);
        const t3 = performance.now();
        try {
          // In chunks from OPFS: only the part before the RAM goes into the
          // module's memory (ADR 0028).
          const reader = await store.openReader(phoneKey);
          let readMs = 0;
          try {
            m.snapshotRestoreStream(reader.size, (view, at) => {
              const tr = performance.now();
              reader.readAt(view, at);
              readMs += performance.now() - tr;
            });
          } finally {
            reader.close();
          }
          times.readSnapshot = readMs;
          times.restore = performance.now() - t3 - readMs;
          restored = { meta, size: meta.size, prebuilt };
        } catch (e) {
          status(`snapshot not used: ${e.message}`);
          forgetPhoneOrigin();
          // With 'Corrupt' the machine must be discarded: start over.
          if (e.code === 'Corrupt' || e.code === 'Memory') await build(c, sources);
        }
      }
    } catch (e) {
      if (e.prebuilt) throw e;
      status(`snapshot cache not available (${e.message ?? e})`);
      store = null;
    }
  }
  if (restored) {
    lastSnapshot = restored.meta;
    lastSaveAt = performance.now();
    lastOwnSave = restored.prebuilt ? null : restored.meta.savedAt ?? null;
    const tail = fromBase64(restored.meta.console ?? '');
    if (tail.length) keepTail(tail);
    if (android) {
      for (const ev of restored.meta.progress ?? []) android.progress.events.push(ev);
      android.progress.index = android.progress.events.length - 1;
      android.bootedNs = m.guestNs;
      if (android.progress.phase === 'home') android.homeNs = android.focusNs = m.guestNs;
      android.savedBoot = true;
    }
    times.total = performance.now() - t0;
    post({ type: 'restored', steps: Number(m.steps), size: restored.size, times, savedAt: restored.meta.savedAt, console: tail, prebuilt: restored.prebuilt, app: restored.meta.app ?? null,
      apps: Array.isArray(restored.meta.apps) ? restored.meta.apps : null, front: restored.meta.front ?? null,
      progress: android?.progress.events ?? null, memory: m.memoryBytes }, [tail.buffer]);
    // Saved with its display turned (ADR 0081): the page turns before the watcher runs.
    // The saved rotation is the one the page showed, which matches the frame
    // saved with it (TurnOnFrame), so the restored frame is shown with it.
    if (android && restored.meta.rotation) {
      android.turn = new TurnOnFrame(restored.meta.rotation, { waitShown: cfg.rotate === 'turn' });
      post({ type: 'rotation', rotation: (android.rotation = android.turn.shown) });
    }
  } else if (android) {
    if (prebuilt) status('the prebuilt snapshot could not be restored: cold boot');
    const [boot, vendorBoot, initBoot] = await androidImages(android);
    times.images = performance.now() - t0 - times.wasm - times.files;
    const desc = m.loadAndroid({ boot, vendorBoot, initBoot, params: android.params });
    status(`Android images loaded: ${desc.split(';')[0]}`);
    times.total = performance.now() - t0;
    post({ type: 'cold', times, android: desc });
  } else {
    m.loadLinux(kernel, initrd, c.cmdline);
    times.total = performance.now() - t0;
    post({ type: 'cold', times });
  }
  // ?jitprofile=1 and ?jitcount=1 name the regions and count their calls,
  // chains and exits (ADR 0041, 0049); only ?jitprofile=1 counts the classes.
  if (c.jit) m.setJit(c.jitThreshold ?? JIT_THRESHOLD, c.jitBatch ?? JIT_BATCH, { profile: !!c.jitProfile, names: !!(c.jitProfile || c.jitCount) });
  // ?kstats=1 (research): kernel and user counters from here on.
  kstatsOn = !!c.kstats;
  if (kstatsOn) m.kstatsEnable();
  // ADR 0063: the region starts that were hot when the snapshot was saved
  // are compiled the first time they are entered.
  if (c.jit && c.jitHot && restored && store) {
    // ADR 0064 (`?jithint=1` or `=URL`): a prebuilt snapshot without a hint
    // of its own here gets the one published next to it, kept in OPFS.
    const { hot, from } = await jitHintForRestore({ store, key: phoneKey, prebuilt: !!(android && restored.meta.prebuilt && wantsPrebuiltHint(c)), url: prebuiltHintUrl(), pending: prebuiltHint });
    if (hot) m.jitSeed(hot);
    jitHint.seeded = hot ? hot.length / JIT_HINT_ENTRY : 0;
    jitHint.from = from;
  }
  prebuiltHint = null;
  jitProfileOn = !!(c.jit && c.jitProfile);
  // The uplink's mode before the cores go parallel: its inputs enter the
  // machine while the cores are still in turns, and the cores' status line
  // (which tests/web/browser-smp.mjs waits for) is not replaced by the
  // network's.
  if (c.net) m.capture(true);
  if (c.net) startGateway(c);
  // `?speed=N` (ADR 0051) before the cores go parallel: the machine refuses a
  // change of speed while they are (the loop's own setSpeed came too late).
  if (c.speed && c.speed !== m.speed) m.setSpeed(c.speed);
  await resumeCores();
  if (c.files) openFiles();
  // ADR 0084: the guest cores online right after the restore through the
  // file manager's daemon (already running in the restored guest), not adb;
  // adb does it if the daemon cannot (an older image).
  coresFiles = null;
  if (restored && android && c.hotplug && files && c.coresFirst !== false && c.coresVia !== 'adb') {
    const t = performance.now();
    coresFiles = coresThroughFiles({ files, wanted: c.onlineCores ?? 1 }).then((r) => {
      if (r.via === 'files') {
        coresOnline = { wanted: c.onlineCores ?? 1, online: r.online, ms: r.ms, afterStartMs: Math.round(performance.now() - startT0), via: 'files' };
        showCores(c.cpus ?? 1, !!m?.parallel);
      } else status(`cores through adb (vetro-files: ${r.why})`);
      return { ...r, sentAfterStartMs: Math.round(t - startT0) };
    });
  }
  try {
    recording = new Recording(m, c.opfs ? await SnapshotStore.opfs('vetro-recordings') : SnapshotStore.memory());
    const info = await recording.restore();
    if (info && !info.sameMachine) status('saved recording of a differently configured machine: it cannot be replayed here');
  } catch (e) {
    status(`recording archive not available (${e.message ?? e}): in memory`);
    recording = new Recording(m, SnapshotStore.memory());
  }
  postRr();
  post({ type: 'started', pointer: c.pointer, restored: !!restored });
  running = true;
  // A test knob (ADR 0088, amendment): `?cowlimit=N`, at most N more written
  // disk clusters than the phone has now; a write past them stops the phone.
  if (c.cowLimit > 0) {
    for (let i = 0; i < feeder.disks.length; i++) m.setDiskLimit(i, (m.diskStats(i)?.dirtyClusters ?? 0) + c.cowLimit);
  }
  loop().catch((e) => {
    running = false;
    // A lazily restored phone whose memory could not be had (ADR 0078):
    // said in words, with the way out.
    const lazyText = lazyStopText(e, lazyPhone);
    if (lazyText) {
      post({ type: 'stopped', reason: lazyText, steps: Number(m?.steps ?? 0) });
      return;
    }
    // A trap inside vetro-wasm (ADR 0088): said plainly, with the way out;
    // the last saved phone is intact (a save writes a new file and replaces
    // the old one only when it is complete).
    if (e instanceof WebAssembly.RuntimeError) {
      // Where it trapped (the Rust frames under the panic), for the
      // diagnostic report and the status line (ADR 0107).
      status(`trap: ${trapFrames(e.stack)}`);
      post({ type: 'stopped', reason: `the machine failed (${e.message}); reload the page to resume from the last saved phone`, steps: Number(m?.steps ?? 0) });
      return;
    }
    post({ type: 'error', text: e.stack ?? String(e) });
  });
  // The start is over: from here a file open elsewhere is not waited for.
  leftover?.end();
  if (leftover) post({ type: 'files-wait', ms: Math.round(leftover.waitedMs) });
  if (lazyPhone && c.lazyBackground !== false) finishLazy();
  // The disk's prefetch list waits for the RAM of a lazily restored phone
  // (ADR 0078): one line, and a missing RAM page stops a core, a missing
  // disk block only the request that reads it.
  if (restored && android) {
    // Once the module has the whole RAM, not after the kept file's check;
    // `?prefetchat=restore` (measurements): at once, beside the RAM's download.
    if (lazyPhone && c.prefetchAt === 'restore') {
      lazyPhone.stats.prefetchAtMs = performance.now() - lazyPhone.t0;
      startPrefetch(sources[0]);
    } else if (lazyDone) {
      lazyPhone.ramDone.then(() => {
        lazyPhone.stats.prefetchAtMs = performance.now() - lazyPhone.t0;
        startPrefetch(sources[0]);
      }, () => {});
    }
    else if (!lazyPhone) startPrefetch(sources[0]);
  }
  if (android && c.opfs) forgetRetiredImages().catch((e) => status(`old images' data not deleted: ${e.message ?? e}`));
}

/**
 * The phone was not restored (a stale or damaged snapshot): the machine
 * cold boots, and its saves must not carry the apps and prebuilt folder of
 * the snapshot that failed (`meta.apps`, `meta.from`).
 */
function forgetPhoneOrigin() {
  ({ apps: phoneApps, from: prebuiltFrom } = phoneOrigin(null));
}

/**
 * Deletes what this browser keeps for Android images no longer published
 * (`forgetRetired`), once this machine started: only with one of the
 * published images (not a `?manifest=` of one's own), never its own files.
 */
async function forgetRetiredImages() {
  if (!publishedAndroid(android.manifest.version)) return;
  const n = await forgetRetired({ store, keep: phoneKey, images: android.images, blockSize: ANDROID_DISK.blockSize });
  if (n.snapshots || n.files) status(`deleted the saved data of images no longer published: ${n.snapshots} snapshots, ${n.files} files`);
}

/**
 * After restoring an Android snapshot: the prefetch list published next to
 * the prebuilt snapshot (`snapshots/<key>.blocks.json`, the disk blocks a
 * restored guest reads first on the common paths: the home screen, the app
 * drawer, Settings, an app opened) is fetched into the OPFS block cache in
 * the background, behind the guest's own requests (DiskFeeder.prefetch).
 * Blocks already cached are skipped, so later sessions cost nothing. No list
 * (404) or another disk: nothing happens, and the phone's store remembers it
 * (`saveNoPrefetch`): its restores in the next days do not ask again (each
 * 404 is a red line in the browser's console). A list the site ships for
 * the phone (ADR 0090, web/app/prefetch/lists.mjs) comes before the bucket's.
 */
async function startPrefetch(layout) {
  const key = phoneKey;
  // ?prefetchlist=URL (a measurement knob, ADR 0084): this list instead of
  // the published one, even where the info file says there is none.
  const given = cfg.android?.prefetchList ?? null;
  // ADR 0090: none when the browser asks to save data (Save-Data).
  const off = given ? null : prefetchWhyNot({ saveData: !!self.navigator?.connection?.saveData });
  if (off) return status(`prefetch list not used: ${off}`);
  const base = prebuiltFrom ?? cfg.android?.prebuiltBase ?? android.manifestUrl;
  const bucket = prebuiltBlocksUrl(base, snapKey);
  // ADR 0090: else the list the site ships for this phone, on the visit that
  // downloaded the phone on a line fast enough; else the bucket's.
  const shipped = sitePrefetchList(bucket, android.manifest.version, SITE_PREFETCH_LISTS);
  const slow = shipped ? prefetchWhyNot({ download: phoneDownload, site: true }) : null;
  if (slow) status(`the site's prefetch list not used: ${slow}`);
  const site = slow ? null : shipped;
  if (!given && !site && !prefetchDue(await store?.loadNoPrefetch(key).catch(() => null))) return;
  const url = given ?? (site ? new URL(`prefetch/${site}`, import.meta.url).href : bucket);
  try {
    // Not awaited by the start; still bounded, like every small file.
    const json = await withTimeout(FETCH_TIMEOUT_MS, url, async (signal) => {
      const res = await fetch(url, { cache: 'no-cache', signal });
      if (res.status === 404 && url === bucket) store?.saveNoPrefetch(key, new Date().toISOString()).catch(() => {});
      return res.ok ? res.json() : null;
    });
    if (!json) return;
    const d = feeder.disks[0];
    const list = prefetchBlocks(json, { sha256: layout.sha256, blockSize: d.blockSize, blocks: d.blocks });
    if (list.why) return status(`prefetch list not used: ${list.why}`);
    const t0 = performance.now();
    const n = await feeder.prefetch(0, list.blocks, { stop: () => !running });
    if (n) status(`prefetch: ${n} disk blocks cached in ${((performance.now() - t0) / 1000).toFixed(0)} s`);
  } catch (e) {
    status(`prefetch list not used: ${e.message ?? e}`);
  }
}

// ---- Vetro's AOSP image (ADR 0028) ----------------------------------------------

/**
 * Reads the version's manifest.json and prepares the configuration: the
 * disks (the map next to the manifest) and the image URLs.
 */
async function prepareAndroid(c, sources) {
  const url = new URL(c.android.manifest, location.href).href;
  status(`Android image: ${url}`);
  const layout = new URL(c.android.layout ?? 'web/disk.json', url).href;
  // Both are needed: a server that does not answer stops the start with a
  // message instead of a page waiting forever.
  const [manifest, disk] = await withTimeout(FETCH_TIMEOUT_MS, 'the server of the phone\'s image', (signal) => Promise.all([
    fetch(url, { signal }).then((res) => {
      if (!res.ok) throw new Error(`${url}: status ${res.status}`);
      return res.json();
    }),
    new LayoutSource(layout, { onRetry: diskRetry }).open({ probeFiles: false }),
  ])).catch((e) => {
    throw e.timeout ? new Error(`${e.message}: check the connection and reload the page`) : e;
  });
  sources[0] = disk;
  const file = (path) => {
    const f = manifest.files.find((x) => x.path === path);
    if (!f) throw new Error(`manifest without ${path}`);
    return { ...f, url: new URL(path, url).href };
  };
  const images = ['boot.img', 'vendor_boot.img', 'init_boot.img'].map(file);
  c.disks = [{ layout, ...ANDROID_DISK }];
  return {
    manifest,
    manifestUrl: url,
    images,
    params: [c.android.params ?? ANDROID_PARAMS, c.gpu === 'webgl' ? GFXSTREAM_PARAMS : '', c.snd ? AUDIO_PARAMS : ''].filter(Boolean).join(' '),
    progress: new BootProgress(),
    bootedNs: null,
    homeNs: null,
    focusNs: null,
    focusDetail: '',
    homeReads: new ScanoutReads(),
    homeColors: 0,
    homePollNs: 0n,
    homeQuery: false,
    savedBoot: false,
    adb: null,
    adbReady: false,
    adbRetryNs: 0n,
    ops: [],
    busy: false,
    // ADR 0081 (`rotate`): the display's rotation and the guest's watcher.
    rotation: 0,
    rotationWatch: null,
    rotationRetryNs: 0n,
    // When the source may start (RotationGate, ADR 0081 "The default"); at
    // once with `?app=` (the page opens that app).
    rotationGate: new RotationGate({ asked: !!c.rotateAtOnce }),
    // The rotation the page shows, turned with the guest's next frame (ADR
    // 0081, "Turning with the frame"); `rotation` is its `shown`.
    turn: new TurnOnFrame(0, { waitShown: c.rotate === 'turn' }),
  };
}

/**
 * The prebuilt snapshot at the home screen (ADR 0031), looked up by this
 * machine's key next to the image and downloaded into the snapshot cache
 * (verified chunk by chunk, resumed after an interruption). Returns the
 * snapshot's metadata as the cache keeps it, or null if there is none for this
 * vetro-wasm and image (cold boot). A download that fails stops the start:
 * reloading the page resumes it.
 */
async function fetchPrebuilt(times, found) {
  const t0 = performance.now();
  // Found by `findPhone` (with the machine key): `prebuilt=` or the URL's app
  // (ADR 0052) first, the image's own snapshot after it when the page allows
  // the fallback (an app's snapshot not made). It is kept under `phoneKey`.
  const { base, info } = found;
  ({ apps: phoneApps, from: prebuiltFrom } = phoneOrigin({ ...info.meta, from: base }));
  // ADR 0064 (`?jithint=`): its JIT hint, fetched while the snapshot downloads.
  if (cfg.jit && cfg.jitHot && wantsPrebuiltHint(cfg)) prebuiltHint = fetchJitHint(prebuiltHintUrl());
  const target = await store.downloadTarget(phoneKey);
  const resumed = target.resume?.sha256 === info.sha256 ? target.resume.verified * PREBUILT_CHUNK : 0;
  post({ type: 'prebuilt', state: 'downloading', size: info.size, resumedFrom: resumed, key: snapKey });
  status(`downloading the home-screen snapshot (${(info.size / 2 ** 20).toFixed(0)} MiB${resumed ? `, resuming at ${(resumed / 2 ** 20).toFixed(0)} MiB` : ''})`);
  let last = 0;
  // ADR 0099: the retries so far, and how many were a connection gone quiet.
  let tries = { retries: 0, stalls: 0 };
  const stallMs = cfg.stallMs ?? STALL_MS;
  dlTrace = downloadTrace();
  try {
    const r = await downloadPrebuilt(info, prebuiltSnapUrl(base, snapKey), target.file, {
      resume: target.resume,
      saveResume: (s, note) => target.saveResume({ ...s, image: android.manifest.version }, note),
      onProgress: (p) => {
        const now = performance.now();
        if (now - last < 250) return;
        last = now;
        post({ type: 'prebuilt', state: 'downloading', ...p, ...tries, ms: now - t0 });
      },
      // ADR 0099: STALL_MS, or `?stallms=` (a test knob).
      stallMs,
      trace: dlTrace,
      // The page says it is trying again, and why, until bytes move again.
      onRetry: (x) => {
        tries = { retries: x.retries, stalls: x.stalls };
        status(`Download ${x.stall ? 'stalled' : 'interrupted'}: ${x.stall ? stallText(stallMs) : 'the connection broke'}; resuming at ${(x.loaded / 2 ** 20).toFixed(0)} MiB (try ${x.attempt} of ${x.of})`);
        post({ type: 'prebuilt', state: 'downloading', loaded: x.loaded, total: x.total, ...tries, retry: { stall: x.stall, attempt: x.attempt, of: x.of, ms: stallMs }, ms: performance.now() - t0 });
      },
    });
    const meta = { ...info.meta, image: android.manifest.version, from: base };
    // ADR 0099: the cache's own record of the phone, with a limit (a
    // storage that does not answer stops the start with a sentence).
    meta.size = await withTimeout(STEP_MS, "the browser's storage", () => target.finish(meta));
    if (r.records.pending || r.records.maxMs > 5000) status(`resume record slow: ${JSON.stringify(r.records)}`);
    times.prebuilt = performance.now() - t0;
    phoneDownload = { bytes: r.bytes, ms: r.ms };
    post({ type: 'prebuilt', state: 'done', size: info.size, bytes: r.bytes, ms: times.prebuilt, resumedFrom: r.resumedFrom, retries: r.retries, stalls: r.stalls, records: r.records });
    return meta;
  } catch (e) {
    target.close();
    post({ type: 'prebuilt', state: 'failed', error: String(e.message ?? e), retries: e.retries ?? tries.retries, stalls: e.stalls ?? tries.stalls, stall: !!e.stall });
    throw Object.assign(new Error(`downloading the prebuilt snapshot failed (${e.message ?? e}): reload the page to resume the download, or choose a cold boot`), { prebuilt: true });
  }
}

/**
 * `?lazy=1` (ADR 0078): the ready-made phone restored before its RAM has
 * arrived. The side file next to it (`<key>.lazy`) is fetched; without one
 * (null) the phone is downloaded whole as before. Downloads and checks the
 * chunks holding the part before the RAM, restores the machine from them,
 * and returns the metadata the cache will keep once the rest is in
 * (finishLazy).
 */
async function lazyPrebuilt(times, found) {
  const t0 = performance.now();
  const { base, info } = found;
  // ADR 0105: without cross-origin isolation there is no shared memory, so
  // no fetcher Worker: the machine's own Worker would download the rest
  // between slices (adb after 398 s and more on a 4-thread host). The whole
  // phone instead, said in the status line.
  if (typeof SharedArrayBuffer === 'undefined') {
    status('lazy restore not used: this page is not cross-origin isolated (one core); the whole phone is downloaded');
    return null;
  }
  let index = null;
  try {
    index = await withTimeout(FETCH_TIMEOUT_MS, 'the lazy-restore side file', async (signal) => {
      const r = await fetch(lazyIndexUrl(base, snapKey), { cache: 'no-cache', signal });
      return r.ok ? new Uint8Array(await r.arrayBuffer()) : null;
    });
  } catch {}
  if (!index) {
    status('no side file for a lazy restore: the whole phone is downloaded');
    return null;
  }
  ({ apps: phoneApps, from: prebuiltFrom } = phoneOrigin({ ...info.meta, from: base }));
  if (cfg.jit && cfg.jitHot && wantsPrebuiltHint(cfg)) prebuiltHint = fetchJitHint(prebuiltHintUrl());
  const firstUse = cfg.lazyOrder === false ? null : await siteLazyOrder(base, index);
  const target = await store.downloadTarget(phoneKey);
  let lp;
  try {
    lp = new LazyPhone({ firstUse, m, info, url: prebuiltSnapUrl(base, snapKey), index, file: target.file, resume: target.resume,
      // The background download in a Worker of its own (needs the isolation's SharedArrayBuffer).
      fetcher: () => new Worker(new URL('./lazy-fetcher.mjs', import.meta.url), { type: 'module' }),
      hostCheck: cfg.lazyHostCheck !== false, giver: cfg.lazyGiver !== false,
      saveResume: (s) => target.saveResume({ ...s, image: android.manifest.version }) });
  } catch (e) {
    // A side file for another snapshot (another length): the whole phone.
    target.close();
    status(`side file not used (${e.message ?? e}): the whole phone is downloaded`);
    return null;
  }
  post({ type: 'prebuilt', state: 'downloading', size: lp.headLen, lazy: true, key: snapKey });
  status(`downloading the phone's first ${(lp.headLen / 2 ** 20).toFixed(0)} MiB (of ${(info.size / 2 ** 20).toFixed(0)}); the rest arrives while it runs`);
  try {
    await lp.restore();
  } catch (e) {
    target.close();
    // Refused by the module before the machine changed: the whole phone.
    if (e.sideFile) {
      status(`side file not used (${e.message ?? e}): the whole phone is downloaded`);
      return null;
    }
    post({ type: 'prebuilt', state: 'failed', error: String(e.message ?? e) });
    throw Object.assign(new Error(`downloading the prebuilt snapshot failed (${e.message ?? e}): reload the page to try again`), { prebuilt: true });
  }
  setLazySource(lp.source());
  setLazyWaitHook((ms, bytes) => lp.noteWait(ms, bytes));
  times.prebuilt = performance.now() - t0;
  times.lazyHead = lp.stats.headMs;
  // ADR 0105: the head was downloaded on this visit, so its rate is the
  // line's for the site's disk prefetch list (ADR 0090's rule), as the whole
  // phone's is for an eager download (a resumed head counts what it fetched).
  const fetched = lp.headLen - Math.min(lp.headLen, lp.resumed ?? 0);
  if (fetched > 16 << 20 && lp.stats.headMs > 0) phoneDownload = { bytes: fetched, ms: lp.stats.headMs };
  times.restore = lp.stats.restoreMs ?? Math.max(0, times.prebuilt - (lp.stats.headMs ?? 0));
  post({ type: 'prebuilt', state: 'done', size: info.size, bytes: lp.headLen, ms: times.prebuilt, lazy: true });
  lazyPhone = lp;
  lp.target = target;
  lp.meta = { ...info.meta, image: android.manifest.version, from: base };
  return { ...lp.meta, size: info.size };
}

/**
 * ADR 0105: the order of first use the site ships for this phone's side
 * file (web/app/prefetch/, `SITE_LAZY_ORDERS`), as piece numbers, or null
 * (none for this phone, or not this side file's: then the side file's own
 * order). Never fails the start.
 */
async function siteLazyOrder(base, index) {
  const at = sitePrefetchList(lazyIndexUrl(base, snapKey).replace(/\.lazy$/, '.lazy-order.json'), android.manifest.version, SITE_LAZY_ORDERS);
  if (!at) return null;
  try {
    const url = new URL(`prefetch/${at}`, import.meta.url).href;
    const json = await withTimeout(FETCH_TIMEOUT_MS, url, async (signal) => {
      const { res, bytes } = await fetchBytes((...a) => fetch(...a), url, { cache: 'no-cache', signal });
      return res.ok ? JSON.parse(new TextDecoder().decode(bytes)) : null;
    });
    return json ? lazyOrderPieces(json, index) : null;
  } catch (e) {
    status(`the site's order for the lazy restore not used: ${e.message ?? e}`);
    return null;
  }
}

/** The rest of a lazily restored phone, in the background; then kept as a whole in the cache. */
function finishLazy() {
  const lp = lazyPhone;
  lazyDone = lp.run({ failAfter: cfg.lazyBgFail ?? 0 }).then(async () => {
    setLazySource(null);
    if (!lp.abandoned) await lp.target.finish(lp.meta);
    status(`the phone has fully arrived (${(lp.stats.completeMs / 1000).toFixed(1)} s, ${lp.stats.waits} waits for ${(lp.stats.waitMs / 1000).toFixed(1)} s)`);
    post({ type: 'lazy', state: 'done', stats: { ...lp.stats } });
  }, (e) => {
    lp.stats.failed = String(e.message ?? e);
    status(`the rest of the phone could not be downloaded: ${e.message ?? e}`);
    post({ type: 'lazy', state: 'failed', error: String(e.message ?? e) });
    throw e;
  });
}

/**
 * Whether a prebuilt snapshot's published JIT hint is asked for (ADR 0064):
 * with `?jithint=` on (the default), for the one phone of the 4-core machine
 * (`hotplug`, ADR 0074: made with cores 1-3 parked, its hint published next
 * to it, whatever number of cores this page runs) and for one core. The old
 * ready-made phones with 2 or 4 cores in parallel had none (`?hotplug=0`); a
 * `?jithint=URL` is always fetched (measurements).
 */
function wantsPrebuiltHint(c) {
  if (typeof c.jitPrebuiltHint === 'string') return true;
  return !!c.jitPrebuiltHint && (!!c.hotplug || (c.cpus ?? 1) <= 1);
}

/** Where the prebuilt snapshot's JIT hint is: next to it, or `?jithint=URL` (measurements). */
function prebuiltHintUrl() {
  if (!android) return null;
  if (typeof cfg.jitPrebuiltHint === 'string') return cfg.jitPrebuiltHint;
  return prebuiltJitUrl(prebuiltFrom ?? cfg.android?.prebuiltBase ?? android.manifestUrl, snapKey);
}

/** Reads one Android boot image from OPFS cache or downloads, verifies, and caches it. */
async function loadAndroidImageFile(f, { reportStatus = false } = {}) {
  const dir = cfg.opfs ? await navigator.storage.getDirectory().then((r) => r.getDirectoryHandle('vetro-images', { create: true })).catch(() => null) : null;
  let bytes = null;
  if (dir) {
    try {
      const h = await openSync(await dir.getFileHandle(`${f.sha256}.img`));
      try {
        if (h.getSize() === f.size) {
          bytes = new Uint8Array(f.size);
          h.read(bytes, { at: 0 });
        }
      } finally {
        h.close();
      }
    } catch {}
  }
  if (!bytes) {
    if (reportStatus) status(`downloading ${f.path} (${(f.size / 2 ** 20).toFixed(0)} MiB)`);
    bytes = await fetchFile(f.url);
    const got = await sha256Hex(bytes);
    if (got !== f.sha256) throw new Error(`${f.path}: sha256 ${got}, the manifest says ${f.sha256}`);
    if (dir) {
      try {
        const h = await openSync(await dir.getFileHandle(`${f.sha256}.img`, { create: true }));
        h.truncate(0);
        h.write(bytes, { at: 0 });
        h.flush();
        h.close();
      } catch {}
    }
  }
  return bytes;
}

/** The three boot images: from OPFS if there, otherwise downloaded and checked. */
async function androidImages(a) {
  const out = [];
  for (const f of a.images) out.push(await loadAndroidImageFile(f, { reportStatus: true }));
  return out;
}

/** Loads the kernel kallsyms + BTF profile once from boot.img (Android) or kernel bytes. */
async function ensureMemKernel() {
  if (m.memHasKernel()) return;
  if (android?.images?.[0]) {
    const bootBytes = await loadAndroidImageFile(android.images[0]);
    const r = m.memLoadKernel(bootBytes);
    if (!r?.ok) throw new Error(r?.error ?? 'failed to load Android kernel profile');
    return;
  }
  if (bootKernelBytes) {
    const r = m.memLoadKernel(bootKernelBytes);
    if (!r?.ok) throw new Error(r?.error ?? 'failed to load kernel profile');
  }
}

/** Runs one queued memory scanner operation safely between execution slices. */
async function handleMemOp(msg) {
  try {
    if (msg.op !== 'mem-clear' && msg.op !== 'mem-freeze' && !m.memHasKernel()) {
      await ensureMemKernel();
    }
    const wasParallel = !!m.parallel;
    if (wasParallel) await pauseCores();
    try {
      let res;
      if (msg.op === 'mem-processes') res = m.memProcesses();
      else if (msg.op === 'mem-scan') res = m.memScan({ pid: msg.pid, type: msg.valType, mode: msg.mode, writableOnly: msg.writableOnly, bytes: msg.bytes ? new Uint8Array(msg.bytes) : null });
      else if (msg.op === 'mem-read') res = m.memRead(msg.pid, msg.va, msg.length ?? 128);
      else if (msg.op === 'mem-write') res = { ok: m.memWrite(msg.pid, msg.va, new Uint8Array(msg.bytes)) };
      else if (msg.op === 'mem-freeze') res = { ok: true, count: m.memFreeze(msg.pid, msg.va, msg.bytes ? new Uint8Array(msg.bytes) : null, !!msg.enable) };
      else { m.memClear(!!msg.clearFreezes); res = { ok: true }; }
      post({ type: 'inspect-reply', id: msg.id, ok: true, result: res });
    } finally {
      if (wasParallel && mode === 'live') wantCores = true;
    }
  } catch (err) {
    post({ type: 'inspect-reply', id: msg.id, ok: false, error: String(err.message ?? err) });
  }
}

const latin1 = new TextDecoder('latin1');

/** The boot phases read from the console output. */
function androidConsole(bytes) {
  for (const ev of android.progress.feed(latin1.decode(bytes), Number(m.guestNs) / 1e9)) {
    post({ type: 'progress', ...ev, wallMs: performance.now() - startT0 });
  }
}

/** Connection to adbd, the page's requests, the snapshot after the boot. */
function androidTick() {
  const a = android;
  if (a.progress.phase === 'booted' && a.bootedNs === null) {
    a.bootedNs = m.guestNs;
    post({ type: 'booted', guestSecs: Number(m.guestNs) / 1e9, wallMs: performance.now() - startT0 });
  }
  if (a.bootedNs === null || mode !== 'live') return;
  if (!a.adb && m.guestNs >= a.adbRetryNs) {
    const sock = m.connectGuest(5555);
    const adb = new AdbClient(sock);
    a.adb = adb;
    // Where the time to a ready adb goes (wall ms): attempts since the first,
    // then each setup step of the attempt that connects.
    const t = (a.adbTimes ??= { firstTry: performance.now() - startT0, attempts: 0 });
    t.attempts++;
    const t0 = performance.now();
    const step = async (name, f) => {
      const s0 = performance.now();
      await f();
      t[name] = Math.round(performance.now() - s0);
    };
    post({ type: 'adb-status', state: 'connecting' });
    noteAdb(a, 'connecting');
    adb.connect().then(async (banner) => {
      t.connect = Math.round(performance.now() - t0);
      // ADR 0084: first, alone, as many guest cores online as this page runs
      // in parallel (the others parked, ADR 0074): for any phone of the
      // 4-core machine, whatever its saved state. Until it ends the restored
      // phone has one core, and everything else (the setup check, the clock,
      // the visitor's first action) waits behind it there.
      // `?coresfirst=0` (a measurement knob): the order before ADR 0084, the
      // cores at the start of the clock's shell after the setup check.
      const coresCmd = cfg.hotplug ? coresOnlineCommand(cfg.onlineCores ?? 1) : null;
      const { cores } = afterRestoreShells({ cores: cfg.coresFirst === false ? null : coresCmd });
      // ADR 0084: done by vetro-files already (or it is still trying: adb
      // waits for its answer, at most CORES_FILES_WAIT_MS).
      const viaFiles = coresFiles ? await coresFiles : null;
      if (cores && viaFiles?.via !== 'files') {
        await step('cores', async () => {
          const tc = performance.now();
          // A failure leaves the cores as they were; adb goes on.
          const r = await adb.shell(cores).catch(() => null);
          const online = /online=(\S*)/.exec(r?.stdout ?? '')?.[1];
          if (online === undefined) return;
          coresOnline = { wanted: cfg.onlineCores ?? 1, online, ms: Math.round(performance.now() - tc), afterStartMs: Math.round(performance.now() - startT0), via: 'adb' };
          showCores(cfg.cpus ?? 1, !!m?.parallel);
        });
      }
      // The setup below is idempotent and stays in the guest: in /data, and
      // the screen on. A restored machine had it done already (40-60 s of
      // guest work after a restore, measured): a property in the guest's RAM,
      // saved in its snapshots, says which setup ran, and a getprop skips it.
      const [wake, graphics, ...profileSetup] = adbSetupCommands(cfg.android.graphics, cfg.android.setup ?? []);
      const mark = setupMark([wake, graphics, ...profileSetup]);
      let done = false;
      await step('check', async () => { done = (await adb.shell(`getprop ${SETUP_PROP}`)).stdout.trim() === mark; });
      t.skipped = done;
      if (!done) {
        // A virtual machine in the page: the screen stays on.
        await step('wake', () => adb.shell(wake));
        // Lighter graphics unless the page asked for Android's own (ADR 0039).
        await step('graphics', () => adb.shell(graphics));
        // The device profile's settings kept in /data (ADR 0035).
        await step('profile', async () => { for (const c of profileSetup) await adb.shell(c); });
        await adb.shell(`setprop ${SETUP_PROP} ${mark}`);
      }
      // A restored VM retains the snapshot's wall clock. TLS certificates
      // and expiring server sessions must instead use the visitor's time,
      // and the status bar the visitor's time zone (its name only, from
      // Intl; docs/user/privacy.md). In the same shell, the guest tuning
      // once (ADR 0070). Nothing waits for it (adb is ready meanwhile); the
      // guest seconds each command took are in the stats (`restoreShell`).
      const zone = cfg.restoreClock === false ? null : timeZoneCommand(Intl.DateTimeFormat().resolvedOptions().timeZone);
      const { rest } = afterRestoreShells({ clock: cfg.restoreClock === false ? null : clockCommand(Date.now()), zone, tuning: tuningCommand() });
      const late = cfg.coresFirst === false && coresCmd ? coresCmd : null;
      const sendRest = () => {
        const tr = performance.now();
        restoreShell = { sentMs: Math.round(tr - startT0), ms: null, guestS: null };
        adb.shell([late, rest].filter(Boolean).join('; ')).then((r) => {
          restoreShell = { ...restoreShell, ms: Math.round(performance.now() - tr), guestS: restoreMarks(r.stdout) };
          const online = late ? /online=(\S*)/.exec(r.stdout ?? '')?.[1] : undefined;
          if (online === undefined) return;
          coresOnline = { wanted: cfg.onlineCores ?? 1, online, ms: Math.round(performance.now() - tr), afterStartMs: Math.round(performance.now() - startT0) };
          showCores(cfg.cpus ?? 1, !!m?.parallel);
        }).catch(() => {});
      };
      // `?clockwhen=idle` (ADR 0084, measured, not the default): the clock
      // and time zone once the restored guest has caught up with the real
      // clock, at most CLOCK_DEFER_MS after the restore, at once with a
      // network path (clockDue); the status bar shows the saved phone's time
      // until then. By default at once, as before.
      if (rest && !late && cfg.clockWhen === 'idle') deferredRest = { send: sendRest, deadline: loopStartedAt + CLOCK_DEFER_MS };
      else if (rest || late) sendRest();
      a.adbReady = true;
      noteAdb(a, 'ready');
      t.ready = Math.round(performance.now() - startT0);
      a.adbTimes = null;
      const devices = await adb.devices();
      post({ type: 'adb-status', state: 'ready', banner, devices, times: t });
    }).catch((e) => {
      sock.release();
      if (a.adb === adb) a.adb = null;
      a.adbReady = false;
      a.adbRetryNs = m.guestNs + ADB_RETRY_NS;
      post({ type: 'adb-status', state: 'waiting', error: String(e.message ?? e) });
      noteAdb(a, 'failed', String(e.message ?? e));
    });
  }
  a.adb?.pump();
  if (cfg.rotate && a.adbReady && a.rotationGate.why && !a.rotationWatch && m.guestNs >= a.rotationRetryNs) a.rotationWatch = watchRotation(a);
  if (a.adb?.lost && a.adbReady) {
    const why = a.adb.lost;
    a.adbReady = false;
    a.adb = null;
    a.rotationWatch = null;
    a.adbRetryNs = m.guestNs + ADB_RETRY_NS;
    post({ type: 'adb-status', state: 'waiting', error: `connection closed (${why})` });
    noteAdb(a, 'lost', why);
  }
  // The home screen: the focused window becomes the launcher, and the scanout
  // shows it (FallbackHome can stay for tens of seconds of guest time first).
  if (a.focusNs !== null && a.homeNs === null) {
    const size = m.displaySize();
    const is3d = size && m.displayIs3d();
    // A 3D scanout is read back only after a new frame (ScanoutReads).
    if (size && (!is3d || a.homeReads.due(m.guestNs, glExec?.stats.frames ?? 0))) {
      const px = is3d ? m.displayRead3d() : m.displayPixels();
      a.homeColors = px ? gridColors(px, size.width, size.height) : 0;
    }
    const colors = a.homeColors;
    if (colors >= HOME_MIN_COLORS || m.guestNs - a.focusNs >= HOME_DRAW_NS) {
      a.homeNs = m.guestNs;
      for (const ev of a.progress.mark('home', Number(m.guestNs) / 1e9)) {
        post({ type: 'progress', ...ev, wallMs: performance.now() - startT0, detail: a.focusDetail, colors, focusGuestSecs: Number(a.focusNs) / 1e9, scanoutReads: a.homeReads.reads });
      }
    }
  }
  if (a.adbReady && a.focusNs === null && !a.homeQuery && !a.busy && m.guestNs >= a.homePollNs) {
    a.homeQuery = true;
    a.adb.shell(HOME_QUERY).then((r) => {
      if (isHome(r.stdout) && a.focusNs === null) {
        a.focusNs = m.guestNs;
        a.focusDetail = r.stdout.trim();
      }
    }).catch(() => {}).finally(() => {
      a.homeQuery = false;
      a.homePollNs = m.guestNs + HOME_POLL_NS;
    });
  }
  if (a.adbReady && !a.busy && !a.homeQuery && a.ops.length) runAdbOp(a.ops.shift());
  const homeReady = a.homeNs !== null && m.guestNs - a.homeNs >= ANDROID_HOME_NS;
  if (store && !a.savedBoot && (homeReady || m.guestNs - a.bootedNs >= HOME_GIVE_UP_NS)) {
    a.savedBoot = true;
    if (!lastSnapshot) {
      saveRequested = true;
      saveRequestedAt = performance.now();
      saveWhy = homeReady ? 'home screen' : 'boot finished (home screen not seen)';
    }
  }
}

/**
 * The guest display's rotation as it changes (ADR 0081, on unless `?rotate=0`): the
 * watcher's dex pushed, then run on its own adb stream for as long as the
 * connection lasts (web/node/rotation-watch.mjs). Each change is posted to
 * the page (`rotation`) and kept for the snapshot's metadata. If the
 * watcher ends (it should not), it starts again after ADB_RETRY_NS.
 */
function watchRotation(a) {
  const adb = a.adb;
  const w = { adb };
  if (!rotationStarted) rotationStarted = { source: cfg.rotate, why: a.rotationGate.why, startedMs: Math.round(performance.now() - startT0), firstLineMs: null };
  // `turn` (the default): RotationTurn, which also says when the composition
  // has the rotation (`shown`); `watch`: RotationWatch; `log`: WindowManager's log.
  const src = cfg.rotate;
  // ADR 0098: the clipboard helper in the same process (the default source).
  let clip = src === 'turn' && clipVia() === 'watcher';
  if (clip) {
    w.clip = new ClipServer((bytes) => {
      if (!w.stream) throw new Error('the rotation watcher has no stream yet');
      w.stream.send(bytes);
    });
  }
  // The clipboard's dex failing to arrive never stops the rotation: then the
  // watcher alone, and the clipboard fails with the reason.
  const clipDexReady = clip ? clipHelper().then(() => true, (e) => {
    clip = false;
    w.clip.end(`the clipboard helper could not be copied to the phone: ${e.message ?? e}`);
    return false;
  }) : null;
  const push = src === 'turn' ? Promise.all([adb.push(ROTATION_TURN_DEX_PATH, rotationTurnDex()), clipDexReady]) : src === 'watch' ? adb.push(ROTATION_DEX_PATH, rotationDex()) : Promise.resolve();
  push
    .then(() => adb.lines(src === 'turn' ? (clip ? ROTATION_TURN_CLIP : ROTATION_TURN) : src === 'watch' ? ROTATION_WATCH : ROTATION_LOG, (line) => {
      if (w.clip?.line(line)) return;
      const t = src === 'turn' ? parseTurnLine(line) : null;
      const r = src === 'turn' ? (t ? t.rotation : null) : parseRotationLine(line);
      if (r === null || a.adb !== adb) return;
      if (rotationStarted.firstLineMs === null) rotationStarted.firstLineMs = Math.round(performance.now() - startT0);
      // A change waits for the composition (`shown`, the turn source) and the
      // guest's next frame (TurnOnFrame: turnWithFrame).
      if (t?.kind === 'shown') a.turn.composed(r, Number(m.guestNs) / 1e6);
      else a.turn.report(r, Number(m.guestNs) / 1e6);
      // The first line tells the page the source runs, with what it shows now.
      if (!w.seen) post({ type: 'rotation', rotation: a.turn.shown, watching: true });
      w.seen = true;
    }))
    .then((s) => {
      w.stream = s;
      return s.done;
    })
    .catch(() => {})
    .finally(() => {
      w.clip?.end('the rotation watcher ended');
      if (a.rotationWatch !== w) return;
      a.rotationWatch = null;
      a.rotationRetryNs = m.guestNs + ADB_RETRY_NS;
    });
  return w;
}

/**
 * ADR 0081, "Turning with the frame": a rotation the guest reported is
 * posted to the page right before the guest's next frame (`frame`, called
 * where frames are posted) or at TURN_CAP_GUEST_MS of guest time without
 * one (`cap`, from the loop), so the page never shows the old frame turned.
 */
function turnWithFrame(why) {
  const a = android;
  if (!a?.turn.pending) return;
  const guestMs = Number(m.guestNs) / 1e6;
  const t = why === 'frame' ? a.turn.frame(guestMs) : a.turn.tick(guestMs);
  if (!t) return;
  a.rotation = t.rotation;
  post({ type: 'rotation', rotation: t.rotation, watching: true, turn: { why: t.why, waitedGuestMs: Math.round(t.waitedMs) } });
}

/** An ADB request from the page (one at a time). */
function runAdbOp(msg) {
  const a = android;
  a.busy = true;
  a.current = { op: msg.op, cmd: msg.cmd ? String(msg.cmd).slice(0, 120) : undefined, at: performance.now() };
  // ADR 0098: a paste's text and a dropped file are not logged, only their size.
  inputLog.push([Number(m.steps), { type: 'adb', op: msg.op, name: msg.name, cmd: msg.cmd, package: msg.package, ...(msg.text === undefined ? {} : { length: msg.text.length }), ...(msg.file ? { size: msg.file.size } : {}) }]);
  const reply = (r) => post({ type: 'adb-reply', id: msg.id, ...r });
  // The page shows which request runs and which wait (web/app/adb-console.mjs).
  post({ type: 'adb-started', id: msg.id });
  const t0 = performance.now();
  // ADR 0081: an app the page opens or installs may turn the screen, so the
  // rotation source starts now rather than when the guest is idle.
  if (msg.op === 'install' || msg.op === 'open') a.rotationGate.ask();
  let p;
  switch (msg.op) {
    case 'shell':
      m.timelineInput(TIMELINE_INPUT.OTHER, `adb shell ${msg.cmd}`);
      p = a.adb.shell(msg.cmd);
      break;
    case 'devices':
      p = a.adb.devices();
      break;
    case 'install':
      p = adbInstall(new Uint8Array(msg.bytes), msg);
      break;
    case 'open':
      p = adbOpen(msg.package, msg.launcher ?? null, msg);
      break;
    case 'clip-set':
      m.timelineInput(TIMELINE_INPUT.OTHER, 'paste into the guest clipboard');
      p = clipSet(msg.text);
      break;
    case 'clip-get':
      m.timelineInput(TIMELINE_INPUT.OTHER, 'copy from the guest clipboard');
      p = clipGet();
      break;
    case 'push-file':
      p = pushFile(msg.file, msg);
      break;
    default:
      p = Promise.reject(new Error(`unknown adb operation ${msg.op}`));
  }
  p.then((result) => reply({ ok: true, result, ms: performance.now() - t0 }), (e) => reply({ ok: false, error: String(e.message ?? e), ms: performance.now() - t0 }))
    .finally(() => {
      a.busy = false;
      a.current = null;
    });
}

/**
 * Installs an APK with adb (push + pm install) and opens its main activity
 * (unless `msg.open === false`, as the app catalog does: it offers Open
 * after). Progress: `adb-progress` messages with the text and, while the APK
 * is pushed, `fraction`.
 */
async function adbInstall(bytes, msg) {
  const adb = android.adb;
  const info = await apkInfo(bytes);
  m.timelineInput(TIMELINE_INPUT.OTHER, `install ${info.package}`);
  const kib = (bytes.length / 1024).toFixed(0);
  post({ type: 'adb-progress', id: msg.id, text: `installing ${info.package} (${kib} KiB)`, fraction: 0 });
  const t0 = performance.now();
  const onProgress = (sent, total) => post({ type: 'adb-progress', id: msg.id, text: sent < total ? `sending ${info.package} to the device (${(sent / 1024).toFixed(0)} of ${kib} KiB)` : `pm install ${info.package}`, fraction: sent / total });
  const output = await adb.install(bytes, { name: `${info.package}.apk`, onProgress, dexopt: cfg?.installDexopt });
  const installMs = performance.now() - t0;
  let component = null;
  let start = null;
  if (msg.open !== false) ({ component, start } = await adbOpen(info.package, info.launcher, msg));
  else if (info.launcher) component = `${info.package}/${info.launcher}`;
  if (store && msg.save !== false) {
    saveRequested = true;
    saveRequestedAt = performance.now();
    saveWhy = 'app installed';
  }
  return { info, output, component, start, installMs, openMs: performance.now() - t0 - installMs };
}

/** ADR 0098: the clipboard helper's dex pushed in this session (a Promise), or null. */
let clipDexPushed = null;

/** The clipboard helper in the guest, pushed once per session. */
function clipHelper() {
  clipDexPushed ??= android.adb.push(CLIP_DEX_PATH, clipDex()).catch((e) => {
    clipDexPushed = null;
    throw e;
  });
  return clipDexPushed;
}

/** ADR 0098: Android's clipboard set to `text` (on the helper's stdin, never a command line). */
/** ADR 0098: the kept helper as a process of its own (a ClipServer), or null. */
let ownClip = null;

/** ADR 0098: where the kept helper runs: in the rotation watcher's process (the default source only) or its own. */
function clipVia() {
  return cfg.clipVia === 'own' || cfg.rotate !== 'turn' ? 'own' : 'watcher';
}

/**
 * ADR 0098: the kept clipboard helper, started on the first request that
 * needs it: the rotation watcher (asked to start now if it has not yet), or
 * a process of its own on its own stream. Resolves once it said "ready".
 */
async function clipServer() {
  const a = android;
  if (clipVia() === 'watcher') {
    a.rotationGate.ask();
    const t0 = performance.now();
    for (;;) {
      const c = a.rotationWatch?.clip;
      if (c && !c.ended) {
        await c.ready;
        return c;
      }
      if (performance.now() - t0 > CLIP_START_MS) throw new Error('the rotation watcher (and its clipboard helper) did not start');
      await new Promise((ok) => setTimeout(ok, 50));
    }
  }
  if (ownClip && !ownClip.ended) {
    await ownClip.ready;
    return ownClip;
  }
  await clipHelper();
  let stream = null;
  const srv = new ClipServer((bytes) => {
    if (!stream) throw new Error('the clipboard helper has no stream yet');
    stream.send(bytes);
  });
  ownClip = srv;
  try {
    stream = await a.adb.lines(CLIP_SERVE, (l) => srv.line(l));
    stream.done.then(() => srv.end());
  } catch (e) {
    srv.end(String(e.message ?? e));
  }
  await srv.ready;
  return srv;
}

/** At most this long for the kept helper to start (ms). */
const CLIP_START_MS = 240_000;

/** ADR 0098: Android's clipboard set to `text` (base64 on the kept helper's stdin, never a command line). */
async function clipSet(text) {
  text = String(text ?? '');
  const bytes = new TextEncoder().encode(text).length;
  if (bytes > CLIP_MAX_BYTES) throw new Error(`the text is too long to paste: ${(bytes / 1024).toFixed(0)} KiB, at most ${CLIP_MAX_BYTES / 1024} KiB`);
  const t0 = performance.now();
  const srv = await clipServer();
  const t1 = performance.now();
  await srv.set(text);
  return { bytes, via: clipVia(), startMs: Math.round(t1 - t0), shellMs: Math.round(performance.now() - t1) };
}

/** ADR 0098: Android clipboard's text: { text } or { empty } or { notText }. */
async function clipGet() {
  const t0 = performance.now();
  const srv = await clipServer();
  const t1 = performance.now();
  return { ...(await srv.get()), via: clipVia(), startMs: Math.round(t1 - t0), shellMs: Math.round(performance.now() - t1) };
}

/**
 * ADR 0098: a dropped file (a File or Blob, read in slices, never whole) to
 * the guest's Download folder under a safe name that does not exist yet,
 * then the media scanner told. Progress as `adb-progress`.
 */
async function pushFile(file, msg) {
  const adb = android.adb;
  const size = file.size;
  const early = dropRefusal(size);
  if (early) throw new Error(early);
  const safe = safeFileName(msg.name ?? file.name);
  const tPlan = performance.now();
  // The name and the room: asked of the kept clipboard helper if it already
  // runs (no program started), else one shell line (ADR 0098).
  const kept = [android.rotationWatch?.clip, ownClip].find((c) => c?.isReady && !c.ended);
  let plan = null;
  let planVia = 'helper';
  if (kept) plan = await kept.plan(DROP_DIR, nameCandidates(safe)).catch(() => null);
  if (!plan) {
    planVia = 'shell';
    plan = parseDropPlan((await adb.shell(dropPlanCommand(nameCandidates(safe)))).stdout);
  }
  const planMs = performance.now() - tPlan;
  const late = dropRefusal(size, plan.freeBytes);
  if (late) throw new Error(late);
  if (!plan.name) throw new Error(`${safe}: too many files with that name in Download`);
  const name = safeFileName(plan.name);
  if (name !== plan.name) throw new Error(`unexpected name from the guest: ${plan.name}`);
  const path = `${DROP_DIR}/${name}`;
  m.timelineInput(TIMELINE_INPUT.OTHER, `file to ${path}`);
  const kib = (size / 1024).toFixed(0);
  post({ type: 'adb-progress', id: msg.id, text: `sending ${name} (${kib} KiB)`, fraction: 0 });
  const t0 = performance.now();
  await adb.push(path, file, {
    // The file's own time (not the clock: ADR 0098 keeps the guest's inputs host data only).
    mtime: Math.floor((file.lastModified ?? 0) / 1000),
    onProgress: (sent, total) => post({ type: 'adb-progress', id: msg.id, text: `sending ${name} (${(sent / 1024).toFixed(0)} of ${kib} KiB)`, fraction: total ? sent / total : 1 }),
  });
  const pushMs = performance.now() - t0;
  // The media scanner told (an `am`: a runtime start of seconds), on its own
  // stream after the answer: the drop is done when the bytes are there, the
  // gallery lists the file a few seconds later. `scanWait` (a measurement
  // knob) waits for it and times it.
  let scanMs = null;
  const t1 = performance.now();
  const scan = adb.shell(scanCommand(path)).catch(() => null);
  if (msg.scanWait) {
    await scan;
    scanMs = Math.round(performance.now() - t1);
  }
  if (store && msg.save !== false) {
    saveRequested = true;
    saveRequestedAt = performance.now();
    saveWhy = 'file added';
  }
  return { name, path, size, planVia, planMs: Math.round(planMs), pushMs: Math.round(pushMs), scanMs };
}

/** Launcher activities resolved in this session (package to component): later openings skip the lookup. */
const launchers = new Map();

/**
 * Opens an installed package: its launcher activity (`launcher`, a full
 * class name, if known, or resolved earlier in this session, else asked to
 * the package manager in the same shell) with `openAppCommand`, which
 * returns once the app has drawn.
 */
async function adbOpen(pkg, launcher, msg) {
  if (!/^[A-Za-z0-9_.]+$/.test(pkg ?? '')) throw new Error(`not a package name: ${pkg}`);
  const adb = android.adb;
  let component = launcher && /^[A-Za-z0-9_.$]+$/.test(launcher) ? `${pkg}/${launcher}` : launchers.get(pkg) ?? null;
  m.timelineInput(TIMELINE_INPUT.OTHER, `open ${pkg}`);
  post({ type: 'adb-progress', id: msg.id, text: `opening ${component ?? pkg}` });
  let r;
  if (component) r = await adb.shell(openAppCommand(component));
  else {
    r = await adb.shell(resolveAndOpenCommand(pkg));
    component = /^component=(\S+\/\S+)$/m.exec(r.stdout)?.[1] ?? null;
    if (!component) throw new Error(`${pkg} has no launcher activity`);
  }
  launchers.set(pkg, component);
  return { component, start: `${r.stdout}${r.stderr}`.trim() };
}

function apply(msg) {
  if (mode !== 'live') {
    // During the replay the inputs come from the log.
    if (!ignoredNotice) status('replay in progress: the page\'s inputs do not reach the guest');
    ignoredNotice = true;
    return;
  }
  if (msg.t !== undefined) {
    // The page's timestamp is a measurement, not part of the guest input.
    const waited = absNow() - msg.t;
    inputWait.count++;
    inputWait.lastMs = waited;
    inputWait.maxMs = Math.max(inputWait.maxMs, waited);
    inputWait.sumMs += waited;
    msg = { ...msg };
    delete msg.t;
  }
  inputLog.push([Number(m.steps), msg]);
  if (msg.type !== 'files' && msg.type !== 'resize') lastUserInputAt = performance.now();
  switch (msg.type) {
    case 'serial':
      m.consoleWrite(msg.text);
      break;
    case 'key':
      m.key(msg.code, msg.down);
      break;
    case 'abs':
      m.pointerMove(msg.x, msg.y);
      break;
    case 'button':
      m.pointerButton(msg.code, msg.down);
      break;
    case 'wheel':
      m.inputEvents(INPUT.POINTER, [[EV_REL, REL_WHEEL, msg.delta], [EV_SYN, 0, 0]]);
      break;
    case 'touch':
      m.touch(msg.slot, msg.down ? [msg.x, msg.y] : null);
      break;
    case 'power':
      m.gpio(msg.down);
      break;
    case 'resize':
      m.displayResize(msg.width, msg.height);
      break;
    case 'files':
      filesRequest(msg);
      break;
    default:
      inputLog.pop();
      break;
  }
}

/** File manager operations requested by the page. */
const FILE_OPS = {
  stat: (a) => files.stat(a.path),
  list: (a) => files.list(a.path),
  read: (a) => files.read(a.path, a.offset ?? 0, a.length ?? null),
  write: (a) => files.writeFile(a.path, a.bytes, a.mode ?? 0o644),
  mkdir: (a) => files.mkdir(a.path, a.mode ?? 0o755),
  create: (a) => files.create(a.path, a.mode ?? 0o644),
  delete: (a) => files.delete(a.path, { recursive: !!a.recursive }),
  rename: (a) => files.rename(a.path, a.to),
  watch: (a) => files.watch(a.path).then((wd) => {
    watchPaths.set(wd, a.path);
    return wd;
  }),
  unwatch: (a) => files.unwatch(a.wd),
  // SQL in the guest with the real engine, as the owner of the database (ADR 0021).
  sql: (a) => files.sql(a.path, a.sql, a.params ?? [], { expect: a.expect ?? null, readonly: !!a.readonly }),
};

/** The file manager commands that are user actions (timeline). */
const FILE_COMMANDS = {
  write: (a) => `save ${a.path}`,
  mkdir: (a) => `new folder ${a.path}`,
  create: (a) => `new file ${a.path}`,
  delete: (a) => `delete ${a.path}`,
  rename: (a) => `rename ${a.path} → ${a.to}`,
  sql: (a) => (a.readonly ? null : `SQL on ${a.path}: ${a.sql.length > 80 ? `${a.sql.slice(0, 80)}…` : a.sql}`),
};

/** The inotify events that change files, with their name in the timeline. */
const FILE_CHANGES = [
  [INOTIFY.CREATE, 'created'], [INOTIFY.CLOSE_WRITE, 'written'], [INOTIFY.MOVED_TO, 'moved here'],
  [INOTIFY.MOVED_FROM, 'moved away'], [INOTIFY.DELETE, 'deleted'],
];

function fileEffect(e) {
  const change = FILE_CHANGES.find(([bit]) => e.mask & bit);
  if (!change || e.name.startsWith('.vetro-tmp.')) return;
  const dir = watchPaths.get(e.wd) ?? `wd ${e.wd}`;
  const path = e.name ? `${dir.replace(/\/$/, '')}/${e.name}` : dir;
  m.timelineEffect(TIMELINE_EFFECT.FILE, `${change[1]}${e.mask & INOTIFY.ISDIR ? ' (folder)' : ''} ${path}`);
}

function openFiles() {
  files = m.files();
  watchPaths.clear();
  files.onEvent = (event) => {
    fileEffect(event);
    post({ type: 'files-event', event });
  };
}

function filesRequest(msg) {
  const reply = (r) => post({ type: 'files-reply', id: msg.id, ...r }, r.result?.data ? [r.result.data.buffer] : []);
  const op = FILE_OPS[msg.op];
  if (!files || !op) return reply({ ok: false, error: files ? `unknown operation ${msg.op}` : 'file manager off' });
  const label = FILE_COMMANDS[msg.op]?.(msg.args);
  if (label) m.timelineInput(TIMELINE_INPUT.FILES, label);
  op(msg.args).then((result) => reply({ ok: true, result }), (e) => reply({ ok: false, error: e.message, code: e.code }));
}

/** Advances the file manager; sends the status to the page if it changed. */
function pumpFiles() {
  if (!files) return;
  files.pump();
  const st = files.status();
  const key = `${st.state}/${st.generation}`;
  if (key !== filesKey) {
    filesKey = key;
    post({ type: 'files-status', status: st });
  }
}

let lastUpdates = -1;
let lastCursor = -1;
let lastCursorResource = -1;

/** Console, frame, cursor; returns whether the guest showed anything. */
function flush() {
  let active = false;
  const out = m.consoleRead();
  if (out.length) {
    active = true;
    if (diagConsole !== null && diagConsole.length < 256 * 1024) diagConsole += latin1.decode(out);
    if (android) androidConsole(out);
    keepTail(out);
    post({ type: 'console', bytes: out }, [out.buffer]);
  }
  const updates = m.displayUpdates();
  if (updates !== lastUpdates) {
    active = true;
    lastUpdates = updates;
    const size = m.displaySize();
    if (!size) {
      post({ type: 'frame', off: true });
    } else if (m.displayIs3d()) {
      // Drawn by the WebGL2 executor: frames arrive as `frame3d`.
    } else {
      const rect = m.displayTakeDirty();
      if (rect) {
        turnWithFrame('frame');
        const pixels = m.displayCopy(rect);
        post({ type: 'frame', width: size.width, height: size.height, rect, pixels, at: absNow() }, [pixels.buffer]);
      }
    }
  }
  if (glExec && performance.now() - glStatsAt > 1000) {
    glStatsAt = performance.now();
    const log = m.glTakeLog();
    const errors = glExec.errorReport();
    post({ type: 'gl', stats: m.glStats(), executor: { ...glExec.stats }, log: [...log, ...glExec.log.splice(0)], errors,
      ring: glExec.ring ? { bytes: glExec.ring.bytes, batches: glExec.ring.batches, held: glExec.ring.held, capacity: glExec.ring.capacity } : null });
    if (errors.version !== glReportVersion) {
      glReportVersion = errors.version;
      if (errors.kinds.length && !errors.contextLost) glAutoCapture();
    }
  }
  const c = m.cursor();
  if (c && c.updates !== lastCursor) {
    lastCursor = c.updates;
    const msg = { type: 'cursor', ...c };
    if (c.resource !== lastCursorResource || c.updates === 1) {
      msg.image = m.cursorImage();
      lastCursorResource = c.resource;
    }
    post(msg, msg.image ? [msg.image.buffer] : []);
  }
  return active;
}

/** Resets the real-time reference (at the start and when guest time jumps). */
function resetClock() {
  clock.t0 = performance.now();
  clock.g0 = m.guestNs;
  clock.paused = 0;
}

/** Recording and replay status for the page. */
function postRr(extra = {}) {
  if (!m) return;
  post({ type: 'rr', status: m.rrStatus(), info: m.logInfo(), meta: recording?.meta ?? null, mode, steps: Number(m.steps),
    target: target === null ? null : Number(target), ...extra });
}

/**
 * HTTPS in clear from outside (ADR 0092): after each slice (SLICE_MS of the
 * guest), the memory search advances for at most TLS_PUMP_MS, a quarter of
 * the Worker's time, so the phone keeps answering (at 12 ms, half of it, the
 * guest ran at 41% of its speed and adb answered in 2.2 s instead of 0.6 s);
 * the state goes to the page when it changes (at most every 700 ms).
 */
const TLS_PUMP_MS = 4;
const tls = { on: false, posted: '', at: 0, searchMs: 0, pumps: 0, heldCores: false, holds: 0 };
/** One step of the search; true while a search goes on. */
function tlsTick(force = false) {
  if (!tls.on) {
    if (force) post({ type: 'tls', state: { on: false, connections: [] } });
    return false;
  }
  const t0 = performance.now();
  let busy;
  while ((busy = m.tlsPump(256 << 10)) && performance.now() - t0 < TLS_PUMP_MS) tls.pumps++;
  tls.searchMs += performance.now() - t0;
  // A search goes on even while the guest waits for input.
  if (busy) setTimeout(() => wake?.(), 20);
  const now = performance.now();
  if (!force && now - tls.at < 700) return busy;
  tls.at = now;
  const state = m.tlsState();
  const key = JSON.stringify(state);
  if (!force && key === tls.posted) return busy;
  tls.posted = key;
  post({ type: 'tls', state: { ...state, searchMs: Math.round(tls.searchMs), coreHolds: tls.holds } });
  postAnalysis(true);
  return busy;
}

/**
 * ADR 0109: the search relies on the guest standing still between two
 * slices (ADR 0092: the library zeroes a connection's secrets when it is
 * done with them). With the cores in parallel, cores 1..n kept running
 * through the search and the secrets were often gone before it reached
 * them ("secrets not found"). While a search goes on the cores run in turns
 * again, as on a single-core host; they go back to parallel when it ends.
 */
async function tlsHoldCores(searching) {
  if (searching && m.parallel && mode === 'live') {
    await pauseCores();
    tls.heldCores = true;
    tls.holds++;
  } else if (!searching && tls.heldCores) {
    tls.heldCores = false;
    wantCores = true;
  }
}

/** Inspector list and timeline, if they changed (at most every 700 ms, or at once with `force`). */
function postAnalysis(force = false) {
  const now = performance.now();
  if (!force && now - lastAnalysisAt < 700) return;
  lastAnalysisAt = now;
  const v = m.timelineVersion();
  if (!force && v === lastAnalysis) return;
  lastAnalysis = v;
  post({ type: 'analysis', requests: m.inspectRequests(), timeline: m.timeline(windowUs), capture: m.captureStats() });
}

/** At the requested point of the replay: stops and sends registers and state. */
function pause() {
  mode = 'paused';
  target = null;
  status(`replay stopped at instruction ${m.steps}: registers and memory in the Recording panel`);
  post({ type: 'paused', steps: Number(m.steps), registers: m.registersText() });
  postAnalysis(true);
  postRr();
}

/** End of the replay (identical or not): the machine runs free again. */
function replayEnded(st) {
  mode = 'live';
  target = null;
  ignoredNotice = false;
  resetClock();
  if (cfg.files) openFiles();
  goOnline();
  post({ type: 'replay-ended', status: st, steps: Number(m.steps) });
  postAnalysis(true);
  postRr();
  // The cores go parallel again at the next turn of the loop (ADR 0042).
  wantCores = true;
}

/** The network gateway's client (ADR 0048), or null offline. */
let gateway = null;

function startGateway(c) {
  if (c.gateway) gateway = new GatewayClient(c.gateway, { onData: () => wake?.() });
  goOnline();
  status(gateway ? `network: online through ${new URL(c.gateway).host}` : 'network: offline (sinkhole)');
}

/**
 * The machine's uplink online if there is a gateway, offline otherwise (a
 * snapshot or a replay may have left it either way), its old gateway
 * connections dropped.
 */
function goOnline() {
  gateway?.reset();
  m.relayPush(relayDown());
  m.relayPush(relayOnline(!!gateway));
}

/**
 * Frames between the machine and the gateway, between two slices. Returns
 * true if the gateway gave the machine something (an input).
 */
function pumpRelay() {
  if (!gateway) return false;
  const out = m.relayTake();
  // In replay the gateway's frames come from the log: outputs are dropped.
  if (mode !== 'live') return false;
  if (out.length) gateway.fromMachine(out);
  const frames = gateway.take();
  for (const f of frames) m.relayPush(f);
  return frames.length > 0;
}

/** Drains virtio-snd PCM output and transfers it to the page's AudioPlayer. */
function pumpAudio() {
  if (!cfg?.snd || mode !== 'live') return;
  const chunk = m.audioTake();
  if (chunk) post({ type: 'audio', samples: chunk.samples, sampleRate: chunk.sampleRate }, [chunk.samples.buffer]);
}

/** Set when the cores may go parallel again (after a replay). */
let wantCores = false;

async function startReplay(step, stopAt) {
  if (m.rrStatus().state === 'Recording') {
    m.recordStop();
    await recording.store();
  }
  await recording.ensureKeyframe(step);
  try {
    m.replayStart(step);
  } finally {
    recording.dropKeyframes();
  }
  // vetro-wasm has already removed the file manager client (its
  // operations are in the log): here the pending requests are rejected.
  files?.close();
  files = null;
  filesKey = '';
  gateway?.reset();
  post({ type: 'files-status', status: { state: 'None', pending: 0, generation: 0, maxChunk: 0, selinux: false } });
  mode = 'replay';
  target = stopAt ? BigInt(step) : null;
  lastUpdates = -1;
  resetClock();
  post({ type: 'replay-started', from: Number(m.steps), target: stopAt ? Number(step) : null });
  if (target !== null && m.steps >= target) pause();
}

/** Pause (ADR 0109): only the file manager's requests stay in the inbox, in order. */
function keepWhilePaused(inbox) {
  const kept = inbox.filter((msg) => msg.type === 'files');
  inbox.length = 0;
  inbox.push(...kept);
}

/** A recording or replay command. */
async function rr(cmd) {
  // Recording and replay need the cores in turns (deterministic); they run
  // in parallel again once both are over.
  await pauseCores();
  let refusal = null;
  try {
    switch (cmd.op) {
      case 'record-start':
        if (mode !== 'live') throw new Error('finish the replay first');
        try {
          m.recordStart(cmd.keyframeEvery);
        } catch (e) {
          // ADR 0109: refused before anything was taken; the phone runs on.
          if (e.code === 'Memory') throw Object.assign(new Error(recordRefusedText(!!android)), { detail: e.message, refused: true });
          throw e;
        }
        status(`recording (keyframe every ${cmd.keyframeEvery / 1e6} M instructions)`);
        break;
      case 'record-stop': {
        if (!m.recordStop()) throw new Error('no recording in progress');
        const meta = await recording.store();
        status(`recording finished: ${meta.events} inputs, ${meta.keyframes} keyframes saved`);
        break;
      }
      case 'load-log': {
        const meta = await recording.load(new Uint8Array(cmd.bytes));
        status(`log loaded: ${meta.events} inputs, ${meta.keyframes} keyframes`);
        break;
      }
      case 'replay':
        await startReplay(cmd.step ?? 0, !!cmd.pause);
        break;
      case 'continue':
        if (mode === 'paused') {
          mode = 'replay';
          target = cmd.step !== undefined ? BigInt(cmd.step) : null;
        }
        break;
      case 'vm-pause':
        if (mode === 'live') {
          mode = 'paused';
          vmPauseAt = performance.now();
          status('paused');
          post({ type: 'vm-paused', paused: true, steps: Number(m.steps) });
        }
        break;
      case 'vm-resume':
        if (mode === 'paused' && vmPauseAt) {
          clock.paused += performance.now() - vmPauseAt;
          vmPauseAt = 0;
          mode = 'live';
          status('running');
          post({ type: 'vm-paused', paused: false, steps: Number(m.steps) });
        }
        break;
    }
  } catch (e) {
    // A trap inside vetro-wasm (ADR 0088, 0109): the machine is not trusted
    // (the board's lock may be held), so the cores are not resumed; the run
    // loop ends and the page shows the phone stopped, with the way out.
    if (e instanceof WebAssembly.RuntimeError) throw e;
    if (e.refused) {
      refusal = `${e.message} (${e.detail})`;
      status(refusal);
      post({ type: 'rr-error', op: cmd.op, message: e.message, detail: e.detail, refused: true });
    } else {
      status(`${cmd.op}: ${e.message ?? e}`);
      post({ type: 'rr-error', op: cmd.op, message: String(e.message ?? e) });
    }
  }
  postRr();
  if (mode === 'live' && m.rrStatus().state !== 'Recording') await resumeCores();
  // The refusal stays the last word (the cores' own line comes after it).
  if (refusal) status(refusal);
}

/** ADR 0088, amendment: the module's limit (wasm32), the warning's threshold, how often it is checked. */
const HEAP_MAX = 4 * 2 ** 30;
const STORAGE_WARN_BYTES = 3.5 * 2 ** 30;
const STORAGE_CHECK_MS = 10_000;
let storageWarned = false;
let lastStorageCheck = 0;

/** ADR 0107: the heap's live bytes now and a save's need, read at most every 5 s. */
let heapNeed = { at: -Infinity, saveNeed: null };
function heapStats(now) {
  if (now - heapNeed.at > 5000) heapNeed = { at: now, saveNeed: m.saveNeed() };
  return { used: m.heapUsed, saveNeed: heapNeed.saveNeed };
}

/** ?holdinput=S: the end of the hold (performance.now()), or null. */
let holdInput = null;
/** ADR 0084: how long the first held input waited (ms), and why it went. */
const inputHold = { ms: null, until: null };
let heldSince = null;
function heldInput(now) {
  if (heldSince === null) heldSince = now;
  if (coresOnline === null && now < holdInput) return true;
  inputHold.ms = Math.round(now - heldSince);
  inputHold.until = coresOnline === null ? 'cap' : 'cores';
  holdInput = null;
  return false;
}

/** The automatic speed's changes (ADR 0103), for the stats. */
// `ms`, `maxMs`: the Worker's time inside the changes (with the cores in
// parallel, the pause), in all and the longest.
const speedChanges = { turns: 0, turnsRefused: 0, parallel: 0, parallelRefused: 0, ms: 0, maxMs: 0 };

/** When the machine loop started (performance.now()): the restore's end. */
let loopStartedAt = 0;

async function loop() {
  resetClock();
  loopStartedAt = performance.now();
  if (cfg.holdInput > 0 && cfg.hotplug && android) holdInput = performance.now() + cfg.holdInput * 1000;
  const guestMs = () => Number(m.guestNs - clock.g0) / 1e6;
  // The guest CPU speed (ADR 0051): the machine's (a snapshot keeps it), a
  // fixed one if asked for, and the window of its automatic adjustment.
  let speed = m.speed;
  if (cfg.speed && cfg.speed !== speed && m.setSpeed(cfg.speed)) speed = cfg.speed;
  // Instructions really executed: the clock's steps without the idle time it skipped.
  const executed = () => Number(m.steps) - (m.perf()?.wfiSteps ?? 0);
  // `g` and `paused`: guest time and the host's waits at the window's start.
  // `refused`, `skip`: changes refused in a row, windows still to wait (speedBackoff).
  const speedWindow = { t: performance.now(), x: executed(), runMs: 0, lower: 0, g: m.guestNs, paused: clock.paused, refused: 0, skip: 0 };
  /** Share of the last speed window the Worker spent running the machine. */
  let busy = 1;
  const adjustSpeed = (now) => {
    const w = speedWindow;
    if (now - w.t < SPEED_WINDOW_MS) return;
    // The machine's own value: a replay or a restore may have changed it.
    speed = m.speed;
    const x = executed();
    const g = m.guestNs;
    // Not while replaying (the changes come from the log). With the cores in
    // parallel too (ADR 0103): the machine pauses them for the change.
    if (w.skip > 0) w.skip--;
    else if (!cfg.speed && mode === 'live') {
      // Per core that shares guest time: in turns the cores that are on, so
      // the cores parked with CPU hotplug do not count (ADR 0074); in
      // parallel all of them (the clock's divisor).
      const next = nextSpeed({
        speed,
        ran: x - w.x,
        runMs: w.runMs,
        timeCores: m.timeCores ?? cfg.cpus ?? 1,
        guestMs: Number(g - w.g) / 1e6,
        wallMs: (now - w.t - (clock.paused - w.paused)) * (cfg.pace ?? 1),
        lower: w.lower,
      });
      w.lower = next.lower;
      if (next.speed !== speed) {
        const t0 = performance.now();
        const ok = m.setSpeed(next.speed);
        const took = performance.now() - t0;
        speedChanges.ms = Math.round((speedChanges.ms + took) * 10) / 10;
        speedChanges.maxMs = Math.max(speedChanges.maxMs, Math.round(took * 10) / 10);
        speedChanges[`${m.parallel ? 'parallel' : 'turns'}${ok ? '' : 'Refused'}`]++;
        if (ok) speed = next.speed;
        // After a refusal, wait 1, 2, 4… windows before the next attempt.
        w.refused = ok ? 0 : w.refused + 1;
        w.skip = speedBackoff(w.refused);
      }
    }
    busy = w.runMs / (now - w.t);
    w.t = now;
    w.x = x;
    w.g = g;
    w.paused = clock.paused;
    w.runMs = 0;
  };
  /** Guest time ahead of the real clock (ms). */
  // `pace`: guest seconds per real second (a measurement knob, 1 by default).
  const pace = cfg.pace ?? 1;
  const aheadMs = () => guestMs() - (performance.now() - clock.t0 - clock.paused) * pace;
  let lastStats = 0;
  let lastProfile = 0;
  let lastPersist = performance.now();
  // Last guest activity (guest time) and rest already used.
  let activeNs = m.guestNs;
  let rested = false;
  const activity = () => {
    activeNs = m.guestNs;
    rested = false;
  };
  let steps0 = m.steps;
  let wall0 = performance.now();
  for (;;) {
    while (control.length) await rr(control.shift());
    while (memQueue.length) await handleMemOp(memQueue.shift());
    if (wantCores) {
      wantCores = false;
      await resumeCores();
    }
    if (mode === 'paused') {
      // Paused by the visitor: taps and keys are dropped (the phone must not
      // get them later), but the file manager's requests wait for Play: they
      // are answered by the guest's own service, which is frozen meanwhile,
      // and a dropped one would never be answered (ADR 0109).
      if (vmPauseAt) keepWhilePaused(inbox);
      else while (inbox.length) apply(inbox.shift());
      if (!control.length && !memQueue.length) await new Promise((ok) => (wake = ok));
      wake = null;
      continue;
    }
    if (mode === 'live' && m.memFreezeCount() > 0) {
      const nowF = performance.now();
      if (nowF - lastFreezeAt >= 80) {
        m.memApplyFreezes();
        lastFreezeAt = nowF;
      }
    }
    // ?holdinput=S (ADR 0084, a measurement option): the visitor's inputs
    // wait, at most S s from the start of the loop, until the guest cores
    // are online, so a first action does not run on one core.
    const held = holdInput !== null && inbox.length > 0 && heldInput(performance.now());
    const input = inbox.length > 0 && !held;
    if (input) activity();
    if (!held) while (inbox.length) apply(inbox.shift());
    pumpFiles();
    const relayed = pumpRelay();
    if (relayed) activity();
    const realtime = cfg.realtime && mode === 'live';
    // Real time: a guest ahead of the clock waits for it (at most AHEAD_MS
    // and a quantum: a WFI stops at the end of the quantum), and an input
    // ends the wait at once.
    if (realtime && !input && !relayed) {
      const ahead = aheadMs();
      if (ahead > AHEAD_MS) {
        await rest(Math.min(ahead - AHEAD_MS, 50));
        adjustSpeed(performance.now());
        continue;
      }
    }
    const slice = performance.now();
    let stop;
    for (;;) {
      // The quantum's bounds are stretches of guest time (10 ms at most, 0.2
      // ms at least): in instructions they grow with the guest CPU speed
      // (ADR 0051). Unscaled, an idle guest at speed 16 would need 1600
      // slices for a second of its time, each with its bookkeeping and its
      // messages to the page.
      const size = Math.max(MIN_QUANTUM * speed, Math.min(QUANTUM * speed, Math.round(stepsPerMs * QUANTUM_MS)));
      let budget = target === null ? size : Math.min(size, Number(target - m.steps));
      // Real time: no further than AHEAD_MS past the clock.
      if (realtime) budget = Math.min(budget, Math.max(MIN_QUANTUM * speed, Math.floor((AHEAD_MS - aheadMs()) * STEPS_PER_MS * speed)));
      const q0 = performance.now();
      const s0 = m.steps;
      stop = budget > 0 ? m.run(budget) : 'Budget';
      const qMs = performance.now() - q0;
      // Speed from whole quanta that took measurable time (a WFI jump counts
      // as fast: the next quantum corrects it).
      if (stop === 'Budget' && qMs > 0.5) stepsPerMs = 0.7 * stepsPerMs + 0.3 * (Number(m.steps - s0) / qMs);
      speedWindow.runMs += qMs;
      if (stop === 'Blocked') {
        activity();
        const w = performance.now();
        await feeder.serve();
        clock.paused += performance.now() - w;
        // A read asked again by its source and then served: the note goes.
        if (diskWaiting && !feeder.waitingForNetwork) {
          status('disk reads resumed');
          diskWaitShown(false, performance.now() - w);
        }
        continue;
      }
      if (mode === 'replay') {
        const st = m.rrStatus();
        if (st.state !== 'Replaying') {
          flush();
          replayEnded(st);
          break;
        }
        if (target !== null && m.steps >= target) {
          flush();
          pause();
          break;
        }
      }
      if (stop !== 'Budget' || performance.now() - slice > SLICE_MS) break;
      if (realtime && aheadMs() > AHEAD_MS) break;
    }
    if (mode === 'paused') continue;
    // A disk write the copy-on-write layer could not hold (ADR 0088,
    // amendment): the machine stops here, unsaved; that write was never
    // acknowledged to the guest, so the last saved phone is intact.
    if (stop === 'StorageFull') {
      running = false;
      bgSave?.cancel('storage full');
      post({ type: 'stopped', reason: 'StorageFull', storageFull: true, steps: Number(m.steps) });
      return;
    }
    adjustSpeed(performance.now());
    if (flush()) activity();
    if (pumpRelay()) activity();
    pumpAudio();
    pumpFiles();
    if (android) androidTick();
    if (android?.turn.pending) turnWithFrame('cap');
    // ADR 0081: the rotation source waits for the guest's first idle after
    // the phone is ready (ADR 0084's rule, clockDue, in a live real-time run
    // only), at most ROTATE_CAP_MS, or for an app the page opens.
    if (android && cfg.rotate && !android.rotationGate.why) {
      const now = performance.now();
      android.rotationGate.tick({ now, adb: android.adbReady, home: android.homeNs !== null, caughtUp: realtime && clockDue({ aheadMs: aheadMs(), now, deadline: Infinity }) });
    }
    if (deferredRest && clockDue({ online: !!gateway, aheadMs: aheadMs(), now: performance.now(), deadline: deferredRest.deadline })) {
      const { send } = deferredRest;
      deferredRest = null;
      send();
    }
    const now = performance.now();
    // With Android there is no separate overlay (see the top of the file).
    if (!android && (stop !== 'Budget' || now - lastPersist > PERSIST_MS)) {
      if (persistOverlays()) activity();
      lastPersist = now;
    }
    // Snapshot: the first time the guest is at rest (boot finished), then at
    // rest if the disks have changed, or on request. Android: see androidTick.
    const atRest = !android && (stop === 'Idle' || (!rested && m.guestNs - activeNs >= REST_NS));
    if (atRest && stop !== 'Idle') {
      rested = true;
      if (persistOverlays()) activity();
    }
    // An automatic snapshot waits for a pause in the user's inputs and for the
    // guest at rest (autoSaveDue).
    // ADR 0091: a save the page asked for, past the ceiling now, is
    // requested if something still needs saving.
    if (autoWaiting && !saveRequested && !bgSave && lifecycleSaveWait({ now, lastWrittenAt, minMs: cfg.autoSaveMinMs ?? undefined }) === 0) {
      const why = autoWaiting.why;
      autoWaiting = null;
      requestAutoSave(why, now);
    }
    const saveNow = saveRequested && autoSaveDue({ why: saveWhy, sinceInputMs: now - lastUserInputAt, sinceRequestMs: now - saveRequestedAt, busy });
    // A deferred save in progress (ADR 0046): its next pieces once the inputs
    // pause, or when the guest has written too many of the pages it still has
    // to take. Another save waits for it.
    // One piece per slice while the guest runs (a few ms of copies), as many
    // as the saver takes while the guest waits.
    if (bgSave) bgSave.pump(stop === 'Idle' ? Infinity : now - lastUserInputAt >= SAVE_QUIET_MS || m.snapshotKept > KEPT_MAX ? 1 : 0);
    if (store && mode === 'live' && !bgSave && !phoneTransfer && !phoneImported && (saveNow || (!saveRequested && atRest && (!lastSnapshot || String(generations()) !== String(lastSnapshot.generations))))) {
      const why = saveNow ? saveWhy : lastSnapshot ? 'disks changed' : 'boot finished';
      saveRequested = false;
      saveWhy = 'requested';
      status(`saving the snapshot (${why})`);
      savingNow = saveSnapshot(why);
      await savingNow.catch((e) => {
        // A trap (ADR 0088): the machine stops, the loop ends (start's catch).
        if (e instanceof WebAssembly.RuntimeError) throw e;
        status(`snapshot not saved: ${e.message ?? e}`);
      }).finally(() => {
        savingNow = null;
      });
    }
    // After a replay the counter can go back.
    if (m.steps < steps0) {
      steps0 = m.steps;
      wall0 = now;
    }
    // Close to what the module can hold (ADR 0088, amendment): once a save
    // of the phone as it is would no longer fit in 4 GiB, or the module has
    // passed 3.5 GiB, the page says so, once.
    if (!storageWarned && now - lastStorageCheck > STORAGE_CHECK_MS) {
      lastStorageCheck = now;
      const memory = m.memoryBytes;
      const need = m.saveNeed();
      if (memory + need > HEAP_MAX || memory > STORAGE_WARN_BYTES) {
        storageWarned = true;
        post({ type: 'storage-warning', memory, need });
      }
    }
    if (now - lastStats > 500) {
      const mips = Number(m.steps - steps0) / ((now - wall0) * 1000);
      post({
        type: 'stats',
        steps: Number(m.steps),
        guestSecs: Number(m.guestNs) / 1e9,
        mips,
        disks: feeder.disks.map((d, i) => ({ ...m.diskStats(i), http: d.source.stats, overlay: overlays[i]?.info ?? null })),
        feeder: feeder.stats,
        // ADR 0099, amendment: the guest's reads that waited for the network.
        diskNetwork: feeder.network,
        // The blocks fetched from the network, in order (prefetch lists, tools/aosp/live-path.mjs).
        diskTrace: feeder.disks.map((d) => d.trace),
        // ADR 0078: the lazy restore's waits and what is still missing.
        // With `?lazybg=0` (measurements) also the pieces in the order of first use.
        lazy: lazyPhone ? { ...lazyPhone.stats, done: lazyPhone.done, resumed: lazyPhone.resumed ?? 0, ...m.lazyStats(), ...(cfg.lazyBackground === false ? { trace: m.lazyTrace() } : {}) } : null,
        jit: m.jitStats(),
        // ?kstats=1 (research): kernel and user counters (Machine::kstats_flat) and
        // the machine's step counters.
        kstats: kstatsOn ? Array.from(m.kstatsRaw() ?? [], Number) : undefined,
        perf: kstatsOn ? m.perf() : undefined,
        jitHost: jitHost?.stats ?? null,
        // ADR 0104: what each engine holds and what V8 freed of what it let
        // go: core 0's (this thread) and every core Worker's (last pong).
        jitMemory: jitHost ? [jitHost.memory(), ...(m.parallel ? m.coreJit() : [])] : null,
        jitHint,
        // The network gateway (ADR 0048): state, lanes, connections, counters.
        gateway: gateway ? { ...gateway.status(), machine: m.relayState() } : null,
        // With ?jitprofile=1, every 5 s: the report of the classes run by
        // the interpreter and by env.simd (cumulative), for live-path.mjs.
        jitProfile: jitProfileOn && now - lastProfile > 5000 ? ((lastProfile = now), m.jitProfile(400)) : undefined,
        inputs: inputLog.length,
        // The machine's cores running in their own Workers now (ADR 0042), 1
        // in turns. On the 4-core phone (ADR 0074) the parked ones count
        // too (their Workers sleep): which cores run the guest's work is
        // `coresOnline` (the status line says both, coresStatus).
        parallelCores: m.parallel ? (cfg.cpus ?? 1) : 1,
        // The cores guest time is shared by (ADR 0074): in turns the cores on.
        timeCores: m.timeCores,
        // ADR 0074: the cores brought online (or parked) after adb connected.
        coresOnline,
        restoreShell,
        inputHold,
        rotationStarted,
        memory: m.memoryBytes,
        // ADR 0107: the heap's live bytes (the rest of `memory` is the
        // allocator's slack) and what a save in the foreground would need
        // now (the GPU's contents and 32 MiB; every 5 s).
        heap: heapStats(now),
        input: { ...inputWait },
        quantum: Math.round(stepsPerMs * QUANTUM_MS),
        // The guest CPU speed (ADR 0051): instructions per 10 ns of guest time;
        // its changes made and refused (with the cores in parallel a core that
        // did not pause in time, ADR 0103), in parallel or in turns.
        speed,
        speedChanges,
        // Guest time ahead of the real clock (ms; > 0: the guest is early).
        aheadMs: aheadMs(),
        // The deferred save in progress (ADR 0046): raw bytes handed over and
        // in all, guest pages kept, ms on this thread.
        save: bgSave ? { sent: bgSave.sent, total: bgSave.total, kept: m.snapshotKept, pumpMs: bgSave.pumpMs } : null,
      });
      if (mode !== 'live' || m.rrStatus().state === 'Recording') postRr();
      lastStats = now;
      steps0 = m.steps;
      wall0 = now;
    }
    postAnalysis();
    if (tls.on) await tlsHoldCores(tlsTick());
    if (stop === 'Idle' && mode === 'live') {
      status('the guest is waiting for input');
      // A deferred snapshot is saved once the inputs pause (SAVE_QUIET_MS); a
      // save in progress goes on when the saver answers (it wakes the loop).
      if (!inbox.length && !control.length && !memQueue.length) await rest(saveRequested || bgSave || autoWaiting ? SAVE_QUIET_MS : Infinity);
      continue;
    }
    if (stop !== 'Budget') {
      running = false;
      post({ type: 'stopped', reason: stop, steps: Number(m.steps) });
      return;
    }
    // Lets the page's messages in (inputs, reads): real time waits at the
    // top of the loop.
    await yieldToEvents();
  }
}

const enc = new TextEncoder();

/** The page's reads: detail, exports, registers, memory, timeline window. */
async function inspect(msg) {
  switch (msg.op) {
    case 'gl-capture': {
      // The one taken after the first error, or a new one.
      const r = msg.which === 'error' ? glErrorCapture : await glCapture({ frames: msg.frames, ms: msg.ms, page: msg.page ?? {} });
      if (!r) throw new Error('no capture was taken after an error');
      const bytes = r.bytes.slice();
      return { result: { bytes, name: r.name, info: r.info }, transfer: [bytes.buffer] };
    }
    case 'request':
      return { result: m.inspectRequest(msg.index) };
    case 'har': {
      const bytes = enc.encode(m.inspectHar(msg.epochUs ?? 0));
      return { result: bytes, transfer: [bytes.buffer] };
    }
    case 'pcapng': {
      const bytes = m.inspectPcapng(msg.epochUs ?? 0);
      return { result: bytes, transfer: [bytes.buffer] };
    }
    case 'log': {
      const bytes = await recording.encodeFull();
      return { result: bytes, transfer: [bytes.buffer] };
    }
    case 'events':
      return { result: m.logEvents() };
    case 'registers':
      return { result: { steps: Number(m.steps), text: m.registersText() } };
    case 'memory': {
      const va = BigInt(msg.va);
      const r = m.readVirt(va, msg.length);
      if (!r.bytes) return { result: { va: msg.va, fault: `0x${r.fault.toString(16)}` } };
      return { result: { va: msg.va, bytes: r.bytes, pa: m.translate(va)?.toString(16) ?? null } };
    }
    case 'window':
      windowUs = msg.us;
      postAnalysis(true);
      return { result: true };
    // HTTPS in clear from outside (ADR 0092).
    case 'tls-set': {
      // The kernel profile of the Memory Scanner (from boot.img on Android).
      if (msg.on) await ensureMemKernel();
      const r = m.tlsSet(!!msg.on);
      tls.on = !!msg.on && !r.error;
      tls.posted = '';
      tlsTick(true);
      // Off during a search: the cores go back to parallel (ADR 0109).
      if (!tls.on && tls.heldCores) {
        tls.heldCores = false;
        wantCores = true;
      }
      return { result: r };
    }
    case 'tls-keylog': {
      const bytes = enc.encode(m.tlsKeylog());
      return { result: bytes, transfer: [bytes.buffer] };
    }
    case 'tls-streams':
      return { result: m.tlsStreams() };
    case 'pcapng-keys': {
      const bytes = m.inspectPcapngKeys(msg.epochUs ?? 0);
      return { result: bytes, transfer: [bytes.buffer] };
    }
    case 'capture-clear':
      m.captureClear();
      postAnalysis(true);
      return { result: true };
    case 'timeline-clear':
      m.timelineClear();
      postAnalysis(true);
      return { result: true };
    default:
      throw new Error(`unknown read ${msg.op}`);
  }
}

// ---- The saved phone to a file and back (ADR 0097) ------------------------

/** What the file must match: this page's phone (phonefile.mjs checkIdentity). */
function phonePage() {
  return {
    os: android ? 'android' : 'linux', image: android ? android.manifest.version : null, key: phoneKey, machineKey: snapKey,
    keyParts: snapKeyParts, snapshotFormat: m.snapshotVersion, configHash: configHashHex(m.snapshotConfigHash),
  };
}

/** The page's saves wait from now until `phoneTransfer` is cleared; a save in progress ends first. */
async function holdSaves(what) {
  if (phoneImported) throw new PhoneFileRefusal('imported');
  if (phoneTransfer) throw new PhoneFileRefusal('busy');
  phoneTransfer = { what };
  await savingNow?.catch(() => {});
  while (bgSave) {
    await bgSave.done.catch(() => {});
    await new Promise((ok) => setTimeout(ok, 0));
  }
}

/** Whether the phone can be exported or imported now (throws the refusal). */
function phoneFileReady() {
  if (!store || !phoneKey) throw new PhoneFileRefusal('no-store');
  if (!running) throw new PhoneFileRefusal('not-running');
  if (lazyPhone && !lazyPhone.done) throw new PhoneFileRefusal('arriving');
  // A machine with its disks kept apart (persistent overlays, ADR 0017).
  if (overlays.some(Boolean)) throw new PhoneFileRefusal('disks-apart');
}

/** The header of the last save's export: { header, bytes, size, meta }. */
async function exportPrepare() {
  const meta = await store.loadMeta(phoneKey);
  if (!meta) throw new PhoneFileRefusal('nothing-saved');
  const reader = await store.openReader(phoneKey);
  try {
    const out = await exportHeader({
      page: phonePage(), meta, readAt: reader.readAt,
      onProgress: (done, total) => post({ type: 'phone-file', op: 'progress', what: 'check', done, total }),
    });
    return { ...out, meta };
  } finally {
    reader.close();
  }
}

/** The export prepared last (`step: 'prepare'`), used again while the saved phone has not changed. */
let exportReady = null;

/**
 * An export (`phone-export`, `step`: 'prepare' computes the header and says
 * the file's size; 'write' writes the file through `handle`, a
 * FileSystemFileHandle from the page's save picker; 'blob' gives the page
 * the header and the saved snapshot's File to download) or an import
 * (`phone-import`, `file`). The answers are `phone-file` messages.
 */
/**
 * An import checked and waiting for the visitor's answer (ADR 0097,
 * amendment): { file }. Nothing is written until the answer is to go ahead.
 */
let importAsked = null;

/** What an import must match and where it reads its room (checkPhoneFile, importPhoneFile). */
const importArgs = () => ({
  page: phonePage(),
  origin: android ? new URL(android.manifestUrl).origin : null,
  estimate: async () => (await navigator.storage?.estimate?.().catch(() => null)) ?? null,
});

async function phoneFile(msg) {
  phoneFileReady();
  if (msg.type === 'phone-import' && !msg.go) {
    // The checks that write nothing, then the question: the import replaces
    // the phone saved here and ends this session, for good.
    if (phoneImported) throw new PhoneFileRefusal('imported');
    if (phoneTransfer) throw new PhoneFileRefusal('busy');
    importAsked = null;
    const { header, meta } = await checkPhoneFile({ file: msg.file, ...importArgs() });
    const current = await store.loadMeta(phoneKey);
    // No phone saved in this browser and nothing done on this one since it
    // started: nothing to lose, no question.
    if (current || lastUserInputAt > -Infinity) {
      importAsked = { file: msg.file };
      post({
        type: 'phone-file', op: 'confirm',
        file: { savedAt: meta.savedAt ?? null, size: header.parts[0].size },
        current: current ? { savedAt: current.savedAt ?? null, size: current.size } : null,
        used: lastUserInputAt > -Infinity,
      });
      return;
    }
    msg = { ...msg, go: true };
  }
  if (msg.type === 'phone-import-answer') {
    const asked = importAsked;
    importAsked = null;
    if (!asked) throw new PhoneFileRefusal('not-asked');
    if (!msg.go) {
      status('import cancelled: nothing changed');
      post({ type: 'phone-file', op: 'cancelled' });
      return;
    }
    msg = { type: 'phone-import', file: asked.file, go: true };
  }
  await holdSaves(msg.type === 'phone-import' ? 'import' : 'export');
  try {
    if (msg.type === 'phone-import') {
      const t0 = performance.now();
      status(`importing a saved phone from ${msg.file?.name ?? 'a file'} (${((msg.file?.size ?? 0) / 2 ** 20).toFixed(0)} MiB)`);
      const r = await importPhoneFile({
        file: msg.file, store, ...importArgs(),
        onProgress: (done, total) => post({ type: 'phone-file', op: 'progress', what: 'import', done, total }),
        pause: cfg.phoneFilePause > 0 ? () => new Promise((ok) => setTimeout(ok, cfg.phoneFilePause)) : null,
      });
      // From here this page saves nothing: the reload restores the file's phone.
      phoneImported = true;
      exportReady = null;
      status(`saved phone imported (${(r.size / 2 ** 20).toFixed(0)} MiB in ${((performance.now() - t0) / 1000).toFixed(1)} s): reload to resume it`);
      post({ type: 'phone-file', op: 'imported', savedAt: r.meta.savedAt ?? null, size: r.size, ms: performance.now() - t0, reader: r.reader });
      return;
    }
    const meta = await store.loadMeta(phoneKey);
    if (!meta) throw new PhoneFileRefusal('nothing-saved');
    if (msg.step === 'prepare' || !exportReady || exportReady.meta.savedAt !== meta.savedAt || exportReady.meta.size !== meta.size) {
      const t0 = performance.now();
      exportReady = await exportPrepare();
      exportReady.ms = performance.now() - t0;
    }
    const { header, bytes, size } = exportReady;
    const name = exportName(header);
    if (msg.step === 'prepare') {
      post({ type: 'phone-file', op: 'prepared', size, name, savedAt: exportReady.meta.savedAt ?? null, ms: exportReady.ms });
      return;
    }
    if (msg.step === 'blob') {
      // The download reads the OPFS file itself as it goes (ADR 0097).
      const file = await store.snapFile(phoneKey);
      post({ type: 'phone-file', op: 'blob', header: bytes, file, name, size });
      return;
    }
    const t0 = performance.now();
    const out = await msg.handle.createWritable();
    const reader = await store.openReader(phoneKey);
    try {
      await writePhoneFile({
        header, bytes, readAt: reader.readAt, write: (v) => out.write(v),
        onProgress: (done, total) => post({ type: 'phone-file', op: 'progress', what: 'export', done, total }),
      });
      await out.close();
    } catch (e) {
      await out.abort().catch(() => {});
      throw e;
    } finally {
      reader.close();
    }
    status(`saved phone exported to ${msg.handle.name} (${(size / 2 ** 20).toFixed(0)} MiB in ${((performance.now() - t0) / 1000).toFixed(1)} s)`);
    post({ type: 'phone-file', op: 'exported', name: msg.handle.name, size, ms: performance.now() - t0 });
  } finally {
    phoneTransfer = null;
  }
}

onmessage = (e) => {
  const msg = e.data;
  if (msg.type === 'start') {
    if (running) return;
    start(msg.config).catch((err) => {
      // No memory for the phone's RAM after waiting for it (ADR 0107): words, not a trap.
      if (err.code === 'MachineMemory') post({ type: 'stopped', reason: 'MachineMemory', machineMemory: true, steps: 0 });
      else post({ type: 'error', text: err.stack ?? String(err) });
    });
    return;
  }
  // ADR 0091: the page's liveness check, answered from the event loop.
  if (msg.type === 'ping') return post({ type: 'pong' });
  // ADR 0099: where the Worker is, for a page (or a test) whose phone does
  // not arrive: answered from the event loop, so no answer at all says the
  // loop itself is held.
  if (msg.type === 'diag' && !msg.deep) return post({ type: 'diag', id: msg.id, diag: workerDiag() });
  // ADR 0106: with `deep`, also the machine's interrupts and queues and the
  // guest's own view (a new adb stream, else the console), seconds later.
  if (msg.type === 'diag') {
    const con = { write: (t) => m?.consoleWrite(t), take: () => { const t = diagConsole ?? ''; diagConsole = ''; return t; } };
    diagConsole = '';
    deepDiag({ m, a: android, console: m ? con : null, probeMs: msg.probeMs ?? 30_000 })
      .then((deep) => post({ type: 'diag', id: msg.id, diag: { ...workerDiag(), deep } }), (e) => post({ type: 'diag', id: msg.id, diag: { ...workerDiag(), deep: String(e?.stack ?? e) } }))
      .finally(() => (diagConsole = null));
    return;
  }
  // ADR 0097: answered even before the machine runs (with a refusal then).
  if (msg.type === 'phone-export' || msg.type === 'phone-import' || msg.type === 'phone-import-answer') {
    phoneFile(msg).catch((e) => post({ type: 'phone-file', op: 'refused', what: msg.type === 'phone-export' ? 'export' : 'import', code: e?.code ?? null, text: refusalText(e) }));
    return;
  }
  if (!m) return;
  if (msg.type === 'rr') {
    control.push(msg);
    wake?.();
    return;
  }
  if (msg.type === 'inspect') {
    if (msg.op?.startsWith('mem-')) {
      memQueue.push(msg);
      wake?.();
      return;
    }
    // Reads that do not touch the guest: at once, between one slice and the next.
    inspect(msg).then(
      ({ result, transfer = [] }) => post({ type: 'inspect-reply', id: msg.id, ok: true, result }, transfer),
      (err) => post({ type: 'inspect-reply', id: msg.id, ok: false, error: String(err.message ?? err) }),
    );
    return;
  }
  if (msg.type === 'adb') {
    lastChangeAt = performance.now();
    if (!android) return post({ type: 'adb-reply', id: msg.id, ok: false, error: 'adb needs the Android image' });
    android.ops.push(msg);
    if (!android.adbReady) post({ type: 'adb-progress', id: msg.id, text: 'waiting for adbd (end of the boot)' });
    wake?.();
    return;
  }
  if (msg.type === 'save') {
    // Not a guest input: it is saved between two slices.
    const why = msg.why ?? 'requested';
    if (!store) status('snapshot cache not active');
    else if (why === 'requested') {
      saveRequested = true;
      saveRequestedAt = performance.now();
      saveWhy = 'requested';
    } else if (lazyPhone && !lazyPhone.done) {
      // A save waits for a lazily restored phone to arrive whole (saveSnapshot).
      status(`no save (${why}): the phone is still arriving`);
    } else if (lifecycleSaveWait({ now: performance.now(), lastWrittenAt, minMs: cfg.autoSaveMinMs ?? undefined }) > 0) {
      // Within the ceiling: taken once it has passed (the run loop), if
      // something still needs saving then.
      autoWaiting = { why };
    } else requestAutoSave(why, performance.now());
    wake?.();
    return;
  }
  inbox.push(msg);
  wake?.();
};
