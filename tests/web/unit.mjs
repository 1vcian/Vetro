#!/usr/bin/env node
// Unit tests of the JS pieces of the web app (without a kernel or browser):
// server with Range (tools/web-serve.mjs), sources and DiskFeeder
// (web/node/disk.mjs), key map (web/app/keymap.mjs), terminal
// (web/app/terminal.mjs), persistence (web/node/persist.mjs), SQLite
// reader (also with the WAL) and file manager viewers
// (web/app/sqlite.mjs, web/app/files.mjs, M8), panel SQL and SharedPreferences,
// non-UTF-8 names and SQL arguments of vetro.mjs (ADR 0021),
// formats of the analysis panels (web/app/analysis.mjs, M7/M10), the disk
// rebuilt from a map, Android boot phases and APK manifests
// (web/node/disk.mjs, android.mjs, apk.mjs, M5/M6), the resource table and
// icon of an APK, the app catalog's parsing, minimum image version, SHA-256
// check, download and install states (web/node/catalog.mjs, ADR 0033), the
// zero-choice launch plan and the browser check (web/app/launch.mjs, M10),
// the address of Connect's local display (relay/py/vetro_connect/viewer),
// the diagnostic report's allow-list and reducer (web/app/report.mjs, ADR 0095).
//
//   node tests/web/unit.mjs

import { execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { runInNewContext } from 'node:vm';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { deflateRawSync } from 'node:zlib';
import { inline, linkTarget, markdownToHtml, slug } from '../../tools/pages/markdown.mjs';
import { join } from 'node:path';
import { BlobSource, composePlan, composeRead, DiskFeeder, hashName, LayoutSource, MemoryCache, OpfsCache, parseLayout, PREFETCH_FORMAT, prefetchBlocks, RangeSource, systemRanges } from '../../web/node/disk.mjs';
import { adbSetupCommands, AUDIO_PARAMS, imageHasAudio, landscapeNavKeys, afterRestoreShells, REREAD_COMMAND, REREAD_PROP, coresThroughFiles, CORES_FILES_WAIT_MS, restoreMarks, CLOCK_CAUGHT_UP_MS, CLOCK_DEFER_MS, clockDue, ANDROID_CORES, coresStatus, cpuListCount, forgetRetired, phoneOnlineCores, ANDROID_GRAPHICS, coresOnlineCommand, ANDROID_MACHINE, ANDROID_WAKE, ANDROID_PARAMS, ANDROID_VERSIONS, BootProgress, clockCommand, colorSeen, DEFAULT_MANIFEST, gridColors, HOME_QUERY, HOME_READ_NS, HOME_REREAD_NS, isHome, OPEN_APP, openAppCommand, PHASES, publishedAndroid, RETIRED_ANDROID, retiredDiskKeys, retiredImageNames, retiredSnapshot, resolveAndOpenCommand, ScanoutReads, SETUP_PROP, setupMark, ANDROID_TUNING, TUNING_PROP, timeZoneCommand, tuningCommand, WEBVIEW_BACKGROUND, olderImageNote, olderImages, machineDevices } from '../../web/node/android.mjs';
import { AudioRing, resampleStereo } from '../../web/app/audio.mjs';
import { HIDDEN_SAVE_MS, Lifecycle, PERIOD_MS, PING_MS, previousEnd, resumedText, resumeLabel, sessionMarker, SILENT_MS } from '../../web/app/lifecycle.mjs';
import { VOLUME_KEYS } from '../../web/app/keymap.mjs';
import { DEV } from '../../web/node/vetro.mjs';
import { ApkError, apkIcon, apkInfo, parseArsc, parseAxml, RESOLVE_BUDGET, resolveResource, ZIP_READ_MAX, zipEntries, zipRead } from '../../web/node/apk.mjs';
import {
  CATALOG_FORMAT, downloadApk, imageRelease, imageSatisfies, initialState, nextState, parseCatalog, parseEntry, parsePackages, removeEntry, sizeText, STATES, verifyApk,
} from '../../web/node/catalog.mjs';
import {
  DEFAULT_PROFILE, parseProfile, parseProfileReport, PROFILE_REPORT, profileAdbCommands, profileAndroidParams, profileBootParams, ProfileError,
  PREBUILT_PROFILES, profileMachine, profileMismatches, profileUrl, STARTER_PROFILES,
} from '../../web/node/profiles.mjs';
import { parseRange, serve } from '../../tools/web-serve.mjs';
import { absAxis, BUTTONS, evdevCode, isPasteShortcut, macEditKey } from '../../web/app/keymap.mjs';
import { b64ToText, CLIP_DEX_SHA256, CLIP_GET, CLIP_PROCESS, CLIP_SERVE, CLIP_SET, ClipServer, clipDex, clipGetResult, textToB64 } from '../../web/node/clipboard.mjs';
import { ROTATION_TURN_CLIP } from '../../web/node/rotation-watch.mjs';
import { dropPlanCommand, dropRefusal, FILE_DROP_MAX, nameCandidates, parseDropPlan, safeFileName, scanCommand, shellQuote } from '../../web/node/file-drop.mjs';
import { fetchBytes, STALL_MS, stallGuard, stallText } from '../../web/node/stall.mjs';
import { Cdp, EVAL_MS, Page, WAIT_GRACE_MS, within } from './chrome.mjs';
import { keyToBytes, Terminal } from '../../web/app/terminal.mjs';
import { AUTO_SAVE_MIN_MS, autoSaveDue, fromBase64, lifecycleSaveWait, lifecycleSaveWanted, MemFile, readAll, SAVE_DEFER_MAX_MS, SAVE_QUIET_MS, sha256Hex, SnapshotStore, snapshotKey, staleReason, toBase64 } from '../../web/node/persist.mjs';
import { PhoneStore } from '../../web/node/phonestore.mjs';
import { waitForRam } from '../../web/node/ram-wait.mjs';
import { FILES_LOCK, heldElsewhere, holdFiles, SAVER_LOCK, waitForFiles } from '../../web/node/opfs-wait.mjs';
import { deleteRowSql, formatValue, insertRowSql, isSqlite, parseCreateTable, SqliteDb, updateCellSql, varint, walPages } from '../../web/app/sqlite.mjs';
import {
  asText, checkPrefValue, detectView, displayName, hexDump, imageType, javaFloatString, modeString, parseHex, parsePrefs, parseXml,
  prefsToXml, sizeString,
} from '../../web/app/files.mjs';
import { encodeSqlArgs, pathBytes, pathString, sharePairs, sqlValue, trapFrames } from '../../web/node/vetro.mjs';
import { bodyCell, duration, fromB64, guestTime, hexdump, isProcessOf, stoppedApps, typeText } from '../../web/app/analysis.mjs';
import { adbStateText } from '../../web/app/adb-console.mjs';
import { checkSample, SAMPLE_HOST } from '../../web/app/sample-traffic.mjs';
import { appLauncher, appProblem, EMBED_READY, embedRequest, homeAfterRestore, homeAgain, prebuiltRequest } from '../../web/app/embed.mjs';
import { autoCpus, blockedLine, browserIssues, coldBootReason, downloadRate, EMBED_PROFILE, ETA_MIN_BYTES, ETA_MIN_MS, formProfile, formSwitchHref, holdMachineLock, launchPlan, MACHINE_LOCK, MACHINE_NUDGE_MS, MACHINE_WAIT_STATUS, MACHINE_WAIT_TEXT, mustConfirm, LINUX_DEMO_CMDLINE, MEMORY_GB, probeBrowser, SIMD_PROBE, TAIL_CALL_PROBE } from '../../web/app/launch.mjs';
import { AdbClient, INSTALL_DEXOPT, installCommand } from '../../web/node/adb.mjs';
import { nextSpeed, speedBackoff, SPEED_BACKOFF_MAX, SPEED_MAX, SPEED_MIN_STEPS } from '../../web/app/speed.mjs';
import { check, Fail, makeZip, root, run } from './lib.mjs';
import { WdPage } from './webdriver.mjs';
import { chainArsc, cyclicArsc, exampleArsc, makeAxml, overlappingPoolAxml, zeroSizeAttributesAxml } from './apk-build.mjs';
import { busyUntil, median, profileShares } from '../../tools/aosp/first-action-summary.mjs';
import { followFrames } from '../../tools/aosp/follow-frames.mjs';
import { installsVerdict, sessionVerdict } from '../../tools/aosp/soak-verdict.mjs';
import { watchdog } from '../../tools/aosp/watchdog.mjs';
import { KNOWN_CRASHES, mergeEntries, plainTitle, settingsEntries, settingsVerdict } from './settings-entries.mjs';
import { navGlyphs, navKeys, navKeysDrawn } from './navkeys.mjs';
import { BatchRing, batchesOf, copyBatch, decodeCapture, encodeCapture, gunzipMaybe, gzip, isCapture } from '../../web/app/gl-capture.mjs';
import { displayUrl, touchesAfterFailure } from '../../relay/py/vetro_connect/viewer/display-url.js';
import { connectLocalUrl, LOCAL_KEY, peekLocalKey, takeLocalKey } from '../../web/app/local-key.mjs';
import { allowed, buildReport, gather, leafPaths, LOG_LINES, logLine, REPORT_FIELDS, scrub } from '../../web/app/report.mjs';
import { CODE_BUDGET, engineBudget, JitEngine } from '../../web/node/jit-engine.mjs';
import { attachStore, fetchPieces, firstUseOrder, groupPieces, LAZY_ORDER_FORMAT, LazyPhone, lazyIndexHead, lazyIndexPieces, lazyIndexSum, lazyOrderPieces, lazyStopText, PieceStore, Ranges, syncRangeFetcher } from '../../web/node/lazy.mjs';
import { stepToward, WHEEL_START, WHEEL_STEP, wheelBeginsDrag, wheelDrag, wheelMotion, wheelScale } from '../../web/app/wheel.mjs';
import { normRotation, parseRotationLine, ROTATE_CAP_MS, ROTATE_IDLE_MS, rotateSource, RotationGate, rotationStart, parseTurnLine, SHOWN_GRACE_GUEST_MS, TURN_CAP_GUEST_MS, TurnOnFrame, screenLayout, shownSize, systemNavBar, toPhysical, toShown, turnDegrees } from '../../web/app/rotation.mjs';
import { ROTATION_DEX_PATH, ROTATION_DEX_SHA256, ROTATION_LOG, ROTATION_PROCESS, ROTATION_TURN, ROTATION_TURN_DEX_PATH, ROTATION_TURN_DEX_SHA256, ROTATION_WATCH, rotationDex, rotationTurnDex } from '../../web/node/rotation-watch.mjs';
import {
  downloadPrebuilt, downloadTrace, STEP_MS, fetchJitHint, findLegacyPhone, findOlderPhone, findPhone, findPrebuilt, findPrebuiltIn, findSavedPhone, JIT_HINT_MAX, jitHintForRestore, prebuiltAppBase, prebuiltBlocksUrl, PREBUILT_CHUNK, PREBUILT_FORMAT, prebuiltInfoUrl, prebuiltJitUrl,
  DEMO_PHONE, infoPrefetch, withPrefetch, noPrefetchRecord, phoneOrigin, PREFETCH_RECHECK_MS, prefetchDue, prebuiltProblem, prefetchWhyNot, sitePrefetchList, SITE_PREFETCH_MIN_MBPS, prebuiltSnapUrl, prebuiltSource, saveJitHint, savedPhoneKey, sharedPrebuiltInfos, snapshotApps, withTimeout,
} from '../../web/node/prebuilt.mjs';
import { SITE_LAZY_ORDERS, SITE_PREFETCH_LISTS } from '../../web/app/prefetch/lists.mjs';
import { checkPhoneFile, encodeHeader, exportHeader, exportName, importMeta, importPhoneFile, PHONE_CHUNK, PhoneFileRefusal, readPhoneHeader, refusalText, SNAPSHOT_HEAD, writePhoneFile } from '../../web/node/phonefile.mjs';

import {
  BUCKET_AOSP, checkUrl, ghCommand, guideTable, imageAssetName, withGuideTable, imageShort, parseSums, parseTarHeader, phoneBaseName, phoneUrl, planRelease, releaseIndex, releaseNotes, releaseTag, sha256sums,
  siteConnectData, siteImageData, tarEntries, tarHeader, tarSize, writeTar,
} from '../../tools/release/lib.mjs';
const eq = (a, b, what) => check(JSON.stringify(a) === JSON.stringify(b), `${what}: ${JSON.stringify(a)} instead of ${JSON.stringify(b)}`);
let count = 0;
const cases = [];
const test = (name, f) => cases.push([name, f]);

test('automatic snapshots wait for the guest at rest', () => {
  const q = SAVE_QUIET_MS;
  // Asked for by the user: at once, busy or not.
  check(autoSaveDue({ why: 'requested', sinceInputMs: 0, sinceRequestMs: 0, busy: 1 }), 'requested');
  // After an install, inputs quiet but the app still opening: not yet.
  check(!autoSaveDue({ why: 'app installed', sinceInputMs: q, sinceRequestMs: q, busy: 0.95 }), 'busy guest');
  // Quiet and at rest: now.
  check(autoSaveDue({ why: 'app installed', sinceInputMs: q, sinceRequestMs: q, busy: 0.1 }), 'at rest');
  // At rest but the user is still tapping: not yet.
  check(!autoSaveDue({ why: 'app installed', sinceInputMs: q - 1, sinceRequestMs: q, busy: 0.1 }), 'inputs');
  // A guest that never rests still gets its snapshot.
  check(autoSaveDue({ why: 'home screen', sinceInputMs: 0, sinceRequestMs: SAVE_DEFER_MAX_MS, busy: 1 }), 'deferred at most');
});

test('page lifecycle: the machine states and their transitions (web/app/lifecycle.mjs, ADR 0091)', () => {
  const states = (l) => l.log.map((x) => x.to);
  // Starting, then ready in a visible page: running; hidden and back.
  let l = new Lifecycle({ now: 0 });
  eq(l.state, 'starting', 'a new machine is starting');
  eq(l.tick(100_000), [], 'nothing asked for while starting');
  l.visibility(true, 10);
  eq(l.state, 'starting', 'hidden while starting: still starting');
  l.ready(20);
  eq(l.state, 'hidden', 'ready in a hidden page: hidden');
  l.visibility(false, 30);
  eq(l.state, 'running', 'shown: running');
  l.visibility(true, 40);
  l.visibility(false, 50);
  eq(states(l), ['hidden', 'running', 'hidden', 'running'], 'transitions logged');
  // Frozen and resumed, by visibility; a freeze while starting or stopped is ignored.
  l.freeze(60);
  eq(l.state, 'frozen', 'frozen');
  eq(l.tick(1e9), [], 'nothing asked for while frozen');
  l.visibility(true, 70);
  eq(l.state, 'frozen', 'hidden while frozen: still frozen');
  l.resume(80);
  eq(l.state, 'hidden', 'resumed in a hidden page: hidden');
  check(new Lifecycle({ now: 0 }).freeze(1) === undefined, 'freeze while starting');
  // Stopped is final.
  l.stop('a core was lost', 90);
  for (const f of [() => l.visibility(false, 91), () => l.resume(92), () => l.ready(93), () => l.heard(94), () => l.freeze(95)]) f();
  eq([l.state, l.reason], ['stopped', 'a core was lost'], 'stopped stays stopped');
  eq(l.tick(1e9), [], 'nothing asked for once stopped');
});

test('page lifecycle: a hidden page asks for one save, a silent Worker is noticed, pings while visible (web/app/lifecycle.mjs, ADR 0091)', () => {
  const saves = (acts) => acts.filter((a) => a.type === 'save').map((a) => a.why);
  let l = new Lifecycle({ now: 0 });
  l.ready(0);
  eq(l.tick(0), [{ type: 'ping' }], 'a ping at once');
  eq(l.tick(PING_MS - 1), [], 'not before PING_MS');
  eq(l.tick(PING_MS), [{ type: 'ping' }], 'then every PING_MS');
  l.visibility(true, 10_000);
  eq(l.tick(10_000 + HIDDEN_SAVE_MS - 1), [], 'hidden for less than HIDDEN_SAVE_MS: no save, no ping');
  eq(saves(l.tick(10_000 + HIDDEN_SAVE_MS)), ['page hidden'], 'hidden long enough: one save');
  eq(saves(l.tick(10_000 + 10 * HIDDEN_SAVE_MS)), [], 'only one per hidden period');
  l.visibility(false, 500_000);
  l.visibility(true, 500_100);
  eq(saves(l.tick(500_100 + HIDDEN_SAVE_MS)), ['page hidden'], 'hidden again: one more');
  // The Worker silent while visible: noticed after SILENT_MS, gone with its next message.
  l = new Lifecycle({ now: 0 });
  l.ready(0);
  l.tick(SILENT_MS - 1);
  eq(l.state, 'running', 'quiet for less than SILENT_MS');
  l.tick(SILENT_MS);
  eq(l.state, 'silent', 'silent after SILENT_MS');
  l.heard(SILENT_MS + 1);
  eq(l.state, 'running', 'any message: running again');
  // Not while it saves in the foreground, not while hidden, and a fresh
  // grace period once the page is shown again or resumed.
  l.setBusy(true, 100_000);
  l.tick(100_000 + 10 * SILENT_MS);
  eq(l.state, 'running', 'a foreground save is not silence');
  l.setBusy(false, 500_000);
  l.visibility(true, 500_000);
  l.tick(500_000 + 10 * SILENT_MS);
  eq(l.state, 'hidden', 'hidden: not checked');
  l.visibility(false, 1_000_000);
  l.tick(1_000_000 + SILENT_MS - 1);
  eq(l.state, 'running', 'shown again: a new grace period');
  l.freeze(1_100_000);
  l.resume(2_000_000);
  l.tick(2_000_000 + SILENT_MS - 1);
  eq(l.state, 'running', 'resumed: a new grace period');
  // A silent machine hidden is hidden; shown again, running with a new grace period.
  l.tick(2_000_000 + SILENT_MS);
  eq(l.state, 'silent', 'silent');
  l.visibility(true, 2_100_000);
  eq(l.state, 'hidden', 'silent then hidden: hidden');
  // A periodic save, when enabled, while visible only, counted from the last save.
  l = new Lifecycle({ now: 0, periodMs: 600_000 });
  l.ready(0);
  l.saved(100_000);
  eq(saves(l.tick(650_000)), [], 'not before a period from the last save');
  eq(saves(l.tick(700_000)), ['periodic'], 'a period after the last save');
  l.visibility(true, 800_000);
  eq(saves(l.tick(800_000 + 600_000)), ['page hidden'], 'hidden: the hidden save, not a periodic one');
  eq(saves(new Lifecycle({ now: 0 }).tick(1e12)), [], 'no periodic save while starting');
  const d = new Lifecycle({ now: 0 });
  d.ready(0);
  eq([saves(d.tick(PERIOD_MS - 1)), saves(d.tick(PERIOD_MS))], [[], ['periodic']], 'the default period');
  eq(saves(new Lifecycle({ now: 0, periodMs: Infinity }).tick(1e12)), [], 'Infinity: no periodic save');
});

test('page lifecycle: how the previous page ended, and what the visitor is told (web/app/lifecycle.mjs, ADR 0091)', () => {
  eq(previousEnd(null, false), null, 'no marker: closed cleanly, or the first visit');
  eq(previousEnd(sessionMarker('2026-12-18T10:00:00Z'), false), 'ended', 'the marker left set: it ended abruptly');
  eq(previousEnd(null, true), 'discarded', 'a discarded tab reloaded');
  eq(previousEnd(sessionMarker('2026-12-18T10:00:00Z'), true), 'discarded', 'discarded wins');
  eq(previousEnd('{not json', false), null, 'an unreadable marker is ignored');
  eq(resumedText(null, '2026-12-18T10:00:00Z'), null, 'nothing to say after a clean end');
  check(/closed this tab while it was in the background/.test(resumedText('discarded', '2026-12-18T10:00:00Z')) && /resumed from its last save/.test(resumedText('discarded', '2026-12-18T10:00:00Z')), 'a discard, resumed from a save');
  check(/ended without closing/.test(resumedText('ended', null)) && /ready-made/.test(resumedText('ended', null)), 'an abrupt end with no save of the visitor\'s');
  check(/^Resume from the last save \(/.test(resumeLabel('2026-12-18T10:00:00Z')) && resumeLabel(null) === 'Start again', 'the resume button');
  // An automatic save only if something reached the machine after the last
  // saved state, never in place of a pending one.
  check(lifecycleSaveWanted({ lastChangeAt: 10, lastSaveAt: 5, pending: false }), 'an input after the save');
  check(!lifecycleSaveWanted({ lastChangeAt: 4, lastSaveAt: 5, pending: false }), 'nothing since');
  check(!lifecycleSaveWanted({ lastChangeAt: -Infinity, lastSaveAt: -Infinity, pending: false }), 'nothing ever');
  check(!lifecycleSaveWanted({ lastChangeAt: 10, lastSaveAt: 5, pending: true }), 'a save already pending keeps its reason');
  // The ceiling: nothing written yet in this page (a restore is not a
  // write): at once; then no sooner than AUTO_SAVE_MIN_MS after the last write.
  eq(lifecycleSaveWait({ now: 1000, lastWrittenAt: -Infinity }), 0, 'the first save of a page: at once');
  eq(lifecycleSaveWait({ now: 60_000, lastWrittenAt: 0 }), AUTO_SAVE_MIN_MS - 60_000, 'a minute after a save: the rest of the ceiling');
  eq(lifecycleSaveWait({ now: AUTO_SAVE_MIN_MS, lastWrittenAt: 0 }), 0, 'past the ceiling: now');
  eq(lifecycleSaveWait({ now: 6000, lastWrittenAt: 0, minMs: 5000 }), 0, 'a shorter ceiling (?automin=)');
  // Worst case: saves of 724 MiB, as often as the ceiling allows.
  check((3_600_000 / AUTO_SAVE_MIN_MS) * 724 / 1024 <= 4.3, 'at most about 4.3 GiB an hour of automatic saves');
});

/**
 * An OPFS directory (as a Worker sees it, with `move`) that dies at its
 * `killAt`-th operation: that one and every later one throw, as nothing
 * runs in a killed page. `restart()` is the next page: the files as they
 * were left, none open.
 */
class KillableDir {
  files = new Map();
  ops = 0;
  killAt = Infinity;
  dead = false;
  op() {
    if (this.dead || ++this.ops >= this.killAt) {
      this.dead = true;
      throw Object.assign(new Error('killed'), { killed: true });
    }
  }
  restart() {
    this.dead = false;
    this.killAt = Infinity;
    for (const f of this.files.values()) f.open = false;
  }
  async *keys() {
    this.op();
    yield* [...this.files.keys()];
  }
  async removeEntry(name) {
    this.op();
    if (!this.files.has(name)) throw Object.assign(new Error(`${name}: not found`), { name: 'NotFoundError' });
    this.files.delete(name);
  }
  async getFileHandle(name, { create = false } = {}) {
    this.op();
    if (!this.files.has(name)) {
      if (!create) throw Object.assign(new Error(`${name}: not found`), { name: 'NotFoundError' });
      this.files.set(name, { bytes: new Uint8Array(0), open: false });
    }
    const dir = this;
    const f = this.files.get(name);
    return {
      async move(to) {
        dir.op();
        const from = [...dir.files].find(([, x]) => x === f)?.[0];
        if (from === undefined) throw Object.assign(new Error('gone'), { name: 'NotFoundError' });
        dir.files.delete(from);
        dir.files.set(to, f);
      },
      async createSyncAccessHandle() {
        dir.op();
        if (f.open) throw Object.assign(new Error('already open'), { name: 'NoModificationAllowedError' });
        f.open = true;
        return {
          getSize: () => (dir.op(), f.bytes.length),
          read(buf, { at = 0 } = {}) {
            dir.op();
            const n = Math.max(0, Math.min(buf.length, f.bytes.length - at));
            buf.set(f.bytes.subarray(at, at + n));
            return n;
          },
          write(buf, { at = 0 } = {}) {
            dir.op();
            if (at + buf.length > f.bytes.length) {
              const g = new Uint8Array(at + buf.length);
              g.set(f.bytes);
              f.bytes = g;
            }
            f.bytes.set(buf, at);
            return buf.length;
          },
          truncate(n) {
            dir.op();
            const g = new Uint8Array(n);
            g.set(f.bytes.subarray(0, n));
            f.bytes = g;
          },
          flush: () => dir.op(),
          close() {
            f.open = false;
            dir.op();
          },
        };
      },
    };
  }
}

test('a save killed at any step leaves the previous snapshot or the new one, never neither (web/node/persist.mjs, ADR 0091)', async () => {
  const fill = (n, v) => new Uint8Array(n).fill(v);
  const saves = {
    // The foreground save (Machine.snapshotSaveTo through saveStream).
    stream: (store) => store.saveStream('p', { gen: 'new' }, (write) => {
      write(fill(1500, 2), 0);
      write(fill(500, 2), 1500);
      return 2000;
    }),
    // The deferred save (ADR 0046: the saver Worker writes, then finish).
    target: async (store) => {
      const t = await store.saveTarget('p');
      t.file.write(fill(2000, 2), { at: 0 });
      t.file.write(fill(100, 9), { at: 2000 });
      await t.finish({ gen: 'new' }, 2000);
    },
  };
  for (const [name, save] of Object.entries(saves)) {
    let outcomes = new Set();
    for (let k = 1; k < 500; k++) {
      const dir = new KillableDir();
      await new SnapshotStore(dir, null).saveStream('p', { gen: 'old' }, (write) => (write(fill(1000, 1), 0), 1000));
      dir.ops = 0;
      dir.killAt = k;
      try {
        await save(new SnapshotStore(dir, null));
      } catch (e) {
        if (!dir.dead) throw e;
      }
      const killed = dir.dead;
      dir.restart();
      // The next page.
      const store = new SnapshotStore(dir, null);
      const meta = await store.loadMeta('p');
      check(meta?.gen === 'old' || meta?.gen === 'new', `${name}, killed at step ${k}: the saved phone is gone (${JSON.stringify(meta)}; files ${[...dir.files.keys()]})`);
      const r = await store.openReader('p');
      const got = new Uint8Array(r.size);
      r.readAt(got, 0);
      r.close();
      check(r.size === meta.size && got.every((b) => b === (meta.gen === 'old' ? 1 : 2)), `${name}, killed at step ${k}: the ${meta.gen} snapshot's bytes`);
      check(!dir.files.has('p.next'), `${name}, killed at step ${k}: the swap's leftover is gone after the load`);
      const listed = (await store.entries()).map((e) => e.key);
      eq(listed, ['p'], `${name}, killed at step ${k}: one snapshot listed`);
      outcomes.add(meta.gen);
      if (!killed) {
        eq(meta.gen, 'new', `${name}: not killed, the new snapshot`);
        break;
      }
    }
    eq([...outcomes].sort(), ['new', 'old'], `${name}: both outcomes met across the kill points`);
  }
});

test('parseRange', () => {
  eq(parseRange(undefined, 100), null, 'without Range');
  eq(parseRange('bytes=0-9', 100), { start: 0, end: 9 }, 'range');
  eq(parseRange('bytes=90-', 100), { start: 90, end: 99 }, 'open');
  eq(parseRange('bytes=-10', 100), { start: 90, end: 99 }, 'suffisso');
  eq(parseRange('bytes=95-200', 100), { start: 95, end: 99 }, 'beyond the end');
  eq(parseRange('bytes=100-', 100), 'invalid', 'from the end');
  eq(parseRange('bytes=5-2', 100), 'invalid', 'rovesciato');
  eq(parseRange('bytes=0-1,4-5', 100), 'invalid', 'multiple');
  eq(parseRange('items=0-1', 100), 'invalid', 'unit');
});

test('server: Range, HEAD, isolation, paths', async () => {
  const dir = join(root, 'target/web-test');
  mkdirSync(join(dir, 'www'), { recursive: true });
  const data = new Uint8Array(1000).map((_, i) => i % 251);
  writeFileSync(join(dir, 'www/a.bin'), data);
  writeFileSync(join(dir, 'www/index.html'), '<p>ciao</p>');
  writeFileSync(join(dir, 'segreto.txt'), 'no');
  const log = [];
  const srv = await serve({ mounts: [['/w/', join(dir, 'www')], ['/x.bin', join(dir, 'www/a.bin')]], onRequest: (r) => log.push(r) });
  try {
    let r = await fetch(`${srv.url}/w/a.bin`, { headers: { Range: 'bytes=10-19' } });
    eq(r.status, 206, 'status');
    eq(r.headers.get('content-range'), 'bytes 10-19/1000', 'Content-Range');
    eq([...new Uint8Array(await r.arrayBuffer())], [...data.subarray(10, 20)], 'byte');
    eq(r.headers.get('cross-origin-opener-policy'), 'same-origin', 'COOP');
    eq(r.headers.get('cross-origin-embedder-policy'), 'require-corp', 'COEP');
    r = await fetch(`${srv.url}/x.bin`);
    eq([r.status, (await r.arrayBuffer()).byteLength], [200, 1000], 'whole');
    r = await fetch(`${srv.url}/x.bin`, { headers: { Range: 'bytes=5000-' } });
    eq([r.status, r.headers.get('content-range')], [416, 'bytes */1000'], '416');
    r = await fetch(`${srv.url}/x.bin`, { method: 'HEAD' });
    eq([r.status, r.headers.get('content-length'), r.headers.get('accept-ranges')], [200, '1000', 'bytes'], 'HEAD');
    r = await fetch(`${srv.url}/w/`);
    eq([r.status, r.headers.get('content-type'), await r.text()], [200, 'text/html; charset=utf-8', '<p>ciao</p>'], 'index');
    r = await fetch(`${srv.url}/w/..%2fsegreto.txt`);
    eq(r.status, 404, 'outside the root');
    r = await fetch(`${srv.url}/altro`);
    eq(r.status, 404, 'not mounted');

    // Sources.
    const src = await new RangeSource(`${srv.url}/w/a.bin`).open();
    eq(src.size, 1000, 'size from the Content-Range');
    check(src.key.includes('|1000|"'), `key with ETag: ${src.key}`);
    eq([...(await src.read(995, 5))], [...data.subarray(995)], 'read');
    eq(src.stats, { requests: 2, bytes: 5 }, 'counters');
    let failed = false;
    await src.read(990, 20).catch(() => (failed = true));
    check(failed, 'a read beyond the end must fail');
    failed = false;
    await new RangeSource(`${srv.url}/nessuno`).open().catch(() => (failed = true));
    check(failed, 'a source without a file must fail');
  } finally {
    await srv.close();
  }
  const blob = new BlobSource(new Blob([new Uint8Array([1, 2, 3, 4])]), 'b');
  eq([...(await blob.read(1, 2))], [2, 3], 'BlobSource');
});

/** A fake Machine: records the deliveries and gives requested blocks on command. */
class FakeMachine {
  wanted = [];
  filled = [];
  failed = [];
  addDisk(size, opt) {
    this.opt = { size, ...opt };
    return 0;
  }
  diskWanted() {
    return this.wanted.splice(0);
  }
  diskFill(disk, block, bytes) {
    this.filled.push([disk, block, bytes.length, bytes[0]]);
  }
  diskFail(disk, block) {
    this.failed.push([disk, block]);
  }
}

class FakeSource {
  reads = [];
  constructor(size, fail = false) {
    this.size = size;
    this.fail = fail;
  }
  async read(offset, length) {
    this.reads.push([offset, length]);
    if (this.fail) throw new Error('network down');
    return new Uint8Array(length).map((_, i) => ((offset + i) >> 12) & 0xff);
  }
}

test('DiskFeeder: cache, contiguous blocks, read-ahead, errors', async () => {
  const m = new FakeMachine();
  const f = new DiskFeeder(m);
  const src = new FakeSource(10 * 4096 + 700); // 10 blocks and a short one (512 after rounding)
  const cache = new MemoryCache();
  cache.put(3, new Uint8Array(4096).fill(33));
  eq(f.add(src, { cache, blockSize: 4096, readahead: 1 }), 0, 'index');
  eq(m.opt, { size: 10 * 4096 + 512, blockSize: 4096, maxBlocks: 0, readOnly: false }, 'disk added');
  eq(await f.serve(), 0, 'nothing to do');
  m.wanted = [{ disk: 0, block: 1 }, { disk: 0, block: 2 }, { disk: 0, block: 3 }, { disk: 0, block: 10 }];
  eq(await f.serve(), 4, 'requested');
  // 1 and 2 together, 3 from the cache, 4 ahead (after 3), 10 (last, short).
  eq(src.reads, [[4096, 2 * 4096], [4 * 4096, 4096], [10 * 4096, 512]], 'reads');
  eq(m.filled.map((x) => x[1]).sort((a, b) => a - b), [1, 2, 3, 4, 10], 'delivered');
  eq(m.filled.find((x) => x[1] === 3)[3], 33, 'block 3 comes from the cache');
  eq(m.filled.find((x) => x[1] === 10)[2], 512, 'short last block');
  check(cache.has(1) && cache.has(4) && cache.has(10), 'downloaded blocks put in the cache');
  eq(f.stats.fromCache, 1, 'from cache');
  eq(f.stats.readahead, 1, 'in anticipo');

  const bad = new FakeMachine();
  const g = new DiskFeeder(bad);
  const orig = console.error;
  console.error = () => {};
  try {
    g.add(new FakeSource(8192, true), { blockSize: 4096, readahead: 1 });
    bad.wanted = [{ disk: 0, block: 0 }];
    await g.serve();
  } finally {
    console.error = orig;
  }
  eq(bad.failed, [[0, 0]], 'only the requested block fails (not the read-ahead one)');
});

test('DiskFeeder: a guest read waits for the network, never an I/O error for it (ADR 0099, amendment)', async () => {
  const limited = (p, what) => within(p, 20_000, what);
  /** A source whose first `down` reads fail as the network does (`network`), or as the server answers. */
  class Flaky extends FakeSource {
    constructor(size, down, network = true) {
      super(size);
      this.down = down;
      this.network = network;
    }
    async read(offset, length) {
      if (this.down-- > 0) {
        this.reads.push([offset, length]);
        throw Object.assign(new Error(this.network ? 'fetch failed' : 'status 404'), { network: this.network });
      }
      return super.read(offset, length);
    }
  }
  // Down for 5 attempts: the read waits, then the guest gets its bytes.
  let m = new FakeMachine();
  const said = [];
  let f = new DiskFeeder(m, { pause: () => 10, onNetwork: (x) => said.push([x.waiting, x.attempt ?? null]) });
  let src = new Flaky(8 * 4096, 5);
  f.add(src, { blockSize: 4096 });
  m.wanted = [{ disk: 0, block: 2 }];
  const pending = f.serve();
  await new Promise((ok) => setTimeout(ok, 25));
  check(f.waitingForNetwork, 'waiting for the network while the reads fail');
  eq(await limited(pending, 'a read that waits'), 1, 'served');
  eq([m.failed, m.filled.map((x) => x[1])], [[], [2]], 'no I/O error, the block delivered');
  eq(said, [[true, 1], [true, 2], [true, 3], [true, 4], [true, 5], [false, null]], 'told at each attempt, then that it went on');
  check(!f.waitingForNetwork && f.network.waits === 1 && f.network.waitMs > 0, `the wait counted: ${JSON.stringify(f.network)}`);
  // Several runs waiting at once: one "went on" when the last is served.
  m = new FakeMachine();
  said.length = 0;
  f = new DiskFeeder(m, { pause: () => 10, onNetwork: (x) => said.push(x.waiting) });
  f.add(new Flaky(64 << 20, 3), { blockSize: 1 << 20 });
  m.wanted = [{ disk: 0, block: 1 }, { disk: 0, block: 20 }, { disk: 0, block: 40 }];
  await limited(f.serve(), 'three runs that wait');
  eq([m.failed.length, m.filled.length, said.filter((w) => !w).length, said.at(-1)], [0, 3, 1, false], 'three runs: one end of the wait');
  // An answer of the server (not the network): still an I/O error.
  m = new FakeMachine();
  f = new DiskFeeder(m, { pause: () => 10 });
  f.add(new Flaky(8192, 1, false), { blockSize: 4096 });
  m.wanted = [{ disk: 0, block: 0 }];
  const orig = console.error;
  console.error = () => {};
  try {
    await limited(f.serve(), 'a 404');
    eq(m.failed, [[0, 0]], 'a server error is an I/O error');
    // `waitForNetwork: false` (?diskwait=0): the network's failure is an I/O error, as before.
    m = new FakeMachine();
    f = new DiskFeeder(m, { waitForNetwork: false });
    f.add(new Flaky(8192, 1), { blockSize: 4096 });
    m.wanted = [{ disk: 0, block: 1 }];
    await limited(f.serve(), 'no wait');
    eq(m.failed, [[0, 1]], 'waitForNetwork false: an I/O error');
    // A source that never answered in this session (a wrong address, CORS): an I/O error, as before.
    m = new FakeMachine();
    f = new DiskFeeder(m, { pause: () => 10 });
    const never = new Flaky(8192, 1);
    never.answered = false;
    f.add(never, { blockSize: 4096 });
    m.wanted = [{ disk: 0, block: 1 }];
    await limited(f.serve(), 'never answered');
    eq(m.failed, [[0, 1]], 'a source that never answered: an I/O error');
  } finally {
    console.error = orig;
  }

  // RangeSource says which failures are the network's: a closed connection, no answer, a 5xx; not a 404.
  const srv = createServer((req, res) => {
    if (req.url.startsWith('/off')) return req.socket.destroy();
    if (req.url.startsWith('/quiet')) return;
    res.writeHead(req.url.startsWith('/busy') ? 503 : 404).end();
  });
  const sockets = new Set();
  srv.on('connection', (s) => sockets.add(s));
  await new Promise((ok) => srv.listen(0, '127.0.0.1', ok));
  const base = `http://127.0.0.1:${srv.address().port}`;
  try {
    const t0 = performance.now();
    const off = await limited(new RangeSource(`${base}/off/d.img`).read(0, 4096).catch((e) => e), 'offline');
    const offMs = performance.now() - t0;
    check(off?.network === true, `a closed connection: network (${off?.message})`);
    // Offline uses its 3 attempts in well under a second (100 + 200 ms of pause).
    check(offMs < 2000, `offline: 3 attempts in ${offMs.toFixed(0)} ms`);
    const quiet = await limited(new RangeSource(`${base}/quiet/d.img`, { stallMs: 100 }).read(0, 4096).catch((e) => e), 'quiet');
    check(quiet?.network === true && quiet.stall, `no answer: network (${quiet?.message})`);
    const busy = await limited(new RangeSource(`${base}/busy/d.img`).read(0, 4096).catch((e) => e), '503');
    check(busy?.network === true, `a 503: network (${busy?.message})`);
    const gone = await limited(new RangeSource(`${base}/gone/d.img`).read(0, 4096).catch((e) => e), '404');
    check(gone && !gone.network, `a 404: not the network (${gone?.message})`);
    const src404 = new RangeSource(`${base}/gone/d.img`);
    await src404.read(0, 4096).catch(() => {});
    const srcOff = new RangeSource(`${base}/off/d.img`);
    await srcOff.read(0, 4096).catch(() => {});
    eq([src404.answered, srcOff.answered], [true, false], 'answered: a server that answered (even a 404), not one never reached');
    console.log(`  offline: the 3 attempts of a disk read used up in ${offMs.toFixed(0)} ms`);
  } finally {
    for (const s of sockets) s.destroy();
    await new Promise((ok) => srv.close(ok));
  }
  // The page's wiring.
  const worker = readFileSync(join(root, 'web/app/worker.mjs'), 'utf8');
  check(worker.includes("new DiskFeeder(m, { waitForNetwork: c.diskWait !== false, onNetwork: diskNetwork })"), 'worker.mjs: the feeder waits for the network');
  for (const line of ['disk reads waiting for the network: nothing could be read for 12 s (try 3)', 'disk reads resumed after 63 s without the network', 'disk reads resumed', 'the phone resumed: the network is back after 63 s']) {
    check(logLine(`1.0 ${line}`) === `1.0 ${line}`, `the report keeps: ${line}`);
  }
});

/** A source whose reads wait until released, counting how many are in flight. */
class SlowSource extends FakeSource {
  inFlight = 0;
  maxInFlight = 0;
  #gates = [];
  async read(offset, length) {
    this.inFlight++;
    this.maxInFlight = Math.max(this.maxInFlight, this.inFlight);
    await new Promise((ok) => this.#gates.push(ok));
    this.inFlight--;
    return super.read(offset, length);
  }
  release() {
    for (const ok of this.#gates.splice(0)) ok();
  }
  async drain(p) {
    let done = false;
    p.then(() => (done = true));
    while (!done) {
      this.release();
      await new Promise((ok) => setTimeout(ok, 1));
    }
    return p;
  }
}

test('DiskFeeder: parallel requests, prefetch list, blocks on their way, trace', async () => {
  // Scattered requested blocks: one request each, all in flight together (up to 6).
  const m = new FakeMachine();
  const f = new DiskFeeder(m);
  const src = new SlowSource(64 * 4096);
  f.add(src, { cache: new MemoryCache(), blockSize: 4096 });
  m.wanted = [0, 10, 20, 30, 40, 50, 60, 62].map((block) => ({ disk: 0, block }));
  eq(await src.drain(f.serve()), 8, 'requested');
  eq(src.maxInFlight, 6, 'six requests in flight at once');
  eq(m.filled.map((x) => x[1]).sort((a, b) => a - b), [0, 10, 20, 30, 40, 50, 60, 62], 'all delivered');
  eq(f.disks[0].trace.slice().sort((a, b) => a - b), [0, 10, 20, 30, 40, 50, 60, 62], 'trace of the fetched blocks');

  // The prefetch list goes to the cache only, skips what is there, waits for the guest.
  const pm = new FakeMachine();
  const p = new DiskFeeder(pm);
  const ps = new SlowSource(64 * 4096);
  const cache = new MemoryCache();
  eq(await p.prefetch(0, [1]), 0, 'no disk: nothing');
  p.add(ps, { cache, blockSize: 4096 });
  eq(await p.prefetch(0, [1, 2]), 0, 'a cache that is not persistent: no prefetch');
  cache.persistent = true;
  cache.put(5, new Uint8Array(4096).fill(55));
  // The guest asks for block 9 first: the prefetch waits for it.
  pm.wanted = [{ disk: 0, block: 9 }];
  const serving = p.serve();
  const pre = p.prefetch(0, [3, 2, 5, 7, 9, 8]);
  await new Promise((ok) => setTimeout(ok, 5));
  eq(ps.reads.length, 0, 'nothing read before the release');
  eq(ps.inFlight, 1, 'only the guest\'s request in flight');
  await ps.drain(serving);
  eq(await ps.drain(pre), 4, 'prefetched blocks');
  // 9 was already given; 5 in the cache; 2-3 together, 7-8 together.
  eq(ps.reads, [[9 * 4096, 4096], [2 * 4096, 2 * 4096], [7 * 4096, 2 * 4096]], 'reads');
  eq(pm.filled.map((x) => x[1]), [9], 'prefetch delivers nothing to the machine');
  check([2, 3, 7, 8].every((b) => cache.has(b)), 'prefetched blocks in the cache');
  eq(p.stats.prefetched, 4, 'stats.prefetched');
  eq(p.stats.prefetchPending, 0, 'stats.prefetchPending');

  // A block the guest asks for while the prefetch is fetching it: awaited, not read twice.
  const pre2 = p.prefetch(0, [20]);
  await new Promise((ok) => setTimeout(ok, 1));
  eq(ps.inFlight, 1, 'prefetch of 20 in flight');
  pm.wanted = [{ disk: 0, block: 20 }];
  await ps.drain(Promise.all([p.serve(), pre2]));
  eq(ps.reads.filter(([o]) => o === 20 * 4096).length, 1, 'block 20 read once');
  eq(pm.filled.at(-1)[1], 20, 'block 20 delivered');
});

test('prefetch list: checks', () => {
  const disk = { sha256: 'ab', blockSize: 1 << 20, blocks: 10 };
  const list = { format: PREFETCH_FORMAT, version: 1, disk: 'ab', blockSize: 1 << 20, blocks: [3, 1, 3, 12, -1, 2.5, 0] };
  eq(prefetchBlocks(list, disk), { blocks: [3, 1, 0] }, 'in order, without duplicates and blocks outside the disk');
  eq(prefetchBlocks({ ...list, disk: 'cd' }, disk).why, 'for another disk', 'another disk');
  check(prefetchBlocks({ ...list, blockSize: 4096 }, disk).why.startsWith('for 4096-byte blocks'), 'another block size');
  eq(prefetchBlocks({ format: 'x' }, disk).why, 'not a prefetch list', 'format');
});

test('no prefetch on Save-Data or a slow line (prefetchWhyNot, ADR 0090)', () => {
  const fast = { bytes: 728 * 2 ** 20, ms: 9000 };
  eq(prefetchWhyNot({ saveData: true }), 'the browser asks to save data', 'Save-Data: no list from the bucket either');
  eq(prefetchWhyNot({ saveData: true, download: fast, site: true }), 'the browser asks to save data', 'Save-Data: not the site\'s');
  eq(prefetchWhyNot({}), null, 'the bucket\'s list: as before');
  eq(prefetchWhyNot({ download: null, site: true }), 'no phone downloaded on this visit', 'a later visit: not the site\'s');
  eq(prefetchWhyNot({ download: { bytes: 0, ms: 10 }, site: true }), 'no phone downloaded on this visit', 'nothing downloaded');
  eq(prefetchWhyNot({ download: fast, site: true, minMbps: 100 }), null, '678 Mbit/s: fetched');
  const slow = { bytes: 50e6 / 8 * 10, ms: 10_000 };
  eq(prefetchWhyNot({ download: slow, site: true, minMbps: 100 }), 'the phone arrived at 50 Mbit/s, under 100', 'a slower line: not fetched');
  eq(prefetchWhyNot({ download: { bytes: 100e6 / 8, ms: 1000 }, site: true, minMbps: 100 }), null, 'exactly the limit: fetched');
  eq(prefetchWhyNot({ download: slow, site: true }), prefetchWhyNot({ download: slow, site: true, minMbps: SITE_PREFETCH_MIN_MBPS }), 'the default limit');
  // The measured lines of ADR 0090: the phone (728 MiB) in 304 s at 20 Mbit/s, 122 s at 50.
  const phone = 728 * 2 ** 20;
  check(prefetchWhyNot({ download: { bytes: phone, ms: 304_000 }, site: true })?.startsWith('the phone arrived at 20 Mbit/s'), '20 Mbit/s: no list (the drawer was slower with it)');
  eq(prefetchWhyNot({ download: { bytes: phone, ms: 122_000 }, site: true }), null, '50 Mbit/s: the list');
});

test('prefetch lists shipped with the site: lookup and contents (web/node/prebuilt.mjs, web/app/prefetch, ADR 0090)', () => {
  const v = 'android-15.0.0_r36-BP1A.250505.005.D1-160cb2d';
  const key = '4fb6b9a2c85dc2cefd4b15e50f1ee653';
  const lists = [`${v}/apps/demo/snapshots/${key}.blocks.json`];
  const cdn = `https://cdn.1vcian.me/aosp/${v}/`;
  // The demo phone and the image's own phone share the key: the folder tells them apart.
  eq(sitePrefetchList(prebuiltBlocksUrl(`${cdn}apps/demo/`, key), v, lists), lists[0], 'the demo phone: its list');
  eq(sitePrefetchList(prebuiltBlocksUrl(`${cdn}manifest.json`, key), v, lists), null, 'the plain phone, same key: not the demo\'s list');
  eq(sitePrefetchList(prebuiltBlocksUrl(`${cdn}apps/flowit/`, key), v, lists), null, 'another app\'s folder: none');
  eq(sitePrefetchList(prebuiltBlocksUrl(`http://127.0.0.1:8080/mirror/aosp/${v}/apps/demo/`, key), v, lists), lists[0], 'a mirror of the bucket: the same list');
  eq(sitePrefetchList(prebuiltBlocksUrl(`${cdn}apps/demo/`, 'f'.repeat(32)), v, lists), null, 'another key: none');
  eq(sitePrefetchList(prebuiltBlocksUrl(`https://cdn.1vcian.me/aosp/other/apps/demo/`, key), v, lists), null, 'another image: none');
  eq(sitePrefetchList('not a url', v, lists), null, 'not a URL');
  eq(sitePrefetchList(prebuiltBlocksUrl(`${cdn}apps/demo/`, key), '', lists), null, 'no version');
  // What the site ships: every list named, every one named shipped, each valid for its phone.
  const dir = join(root, 'web/app/prefetch');
  const files = [];
  const walk = (d) => { for (const e of readdirSync(join(dir, d), { withFileTypes: true })) { const p = d ? `${d}/${e.name}` : e.name; if (e.isDirectory()) walk(p); else if (p.endsWith('.blocks.json')) files.push(p); } };
  walk('');
  eq(files.sort(), [...SITE_PREFETCH_LISTS].sort(), 'web/app/prefetch/lists.mjs names exactly the lists shipped');
  // SHA-256 of each image's web/disk.json (the page's disk identity) and its size in bytes.
  const disks = { [v]: { sha256: '886259161b87cdd623dc4e75c28c6eb3e2e20e1b5fb9104fe077c76cedc653fb', size: 16177430528 } };
  const downloads = readFileSync(join(root, 'web/site/downloads/data.json'), 'utf8');
  for (const rel of SITE_PREFETCH_LISTS) {
    const [version, ...rest] = rel.split('/');
    const k = rest.at(-1).replace('.blocks.json', '');
    check(!!disks[version], `${rel}: an image this test knows`);
    check(downloads.includes(`/${version}/${rest.slice(0, -1).join('/')}/${k}.snap`), `${rel}: a published phone (the Downloads page lists it)`);
    const list = JSON.parse(readFileSync(join(dir, rel), 'utf8'));
    eq(list.key, k, `${rel}: names the phone it is for`);
    const used = prefetchBlocks(list, { sha256: disks[version].sha256, blockSize: 1 << 20, blocks: Math.ceil(disks[version].size / (1 << 20)) });
    eq(used.why, undefined, `${rel}: the page uses it`);
    eq(used.blocks.length, list.blocks.length, `${rel}: every block inside the disk, none twice`);
    check(list.blocks.length <= 400, `${rel}: ${list.blocks.length} MiB`);
    // The first visits it was made from: every block they fetched is in it.
    const traces = join(root, 'tools/aosp/prefetch-traces', rel.replace('.blocks.json', ''));
    const at = new Set(list.blocks);
    const tf = readdirSync(traces);
    check(tf.length > 0, `${rel}: its traces are kept`);
    for (const f of tf) eq(JSON.parse(readFileSync(join(traces, f), 'utf8')).filter((b) => !at.has(b)), [], `${rel}: ${f} covered`);
  }
});

/**
 * A fake of the browser's OPFS (navigator.storage.getDirectory()) as a
 * dedicated Worker sees it: directories, files, and sync access handles
 * that are exclusive (a second one on an open file throws
 * NoModificationAllowedError, as in Chrome), with read, write (a write past
 * the end extends the file with zeros), getSize, truncate, flush, close.
 */
class FakeOpfsDir {
  entries = new Map();
  async getDirectoryHandle(name, { create = false } = {}) {
    if (!this.entries.has(name)) {
      if (!create) throw Object.assign(new Error(`${name}: not found`), { name: 'NotFoundError' });
      this.entries.set(name, new FakeOpfsDir());
    }
    return this.entries.get(name);
  }
  async getFileHandle(name, { create = false } = {}) {
    if (!this.entries.has(name)) {
      if (!create) throw Object.assign(new Error(`${name}: not found`), { name: 'NotFoundError' });
      this.entries.set(name, new FakeOpfsFile());
    }
    return this.entries.get(name);
  }
  async removeEntry(name) {
    const e = this.entries.get(name);
    if (!e) throw Object.assign(new Error(`${name}: not found`), { name: 'NotFoundError' });
    if (e.open) throw Object.assign(new Error(`${name}: open`), { name: 'NoModificationAllowedError' });
    this.entries.delete(name);
  }
}

class FakeOpfsFile {
  bytes = new Uint8Array(0);
  open = false;
  async createSyncAccessHandle() {
    if (this.open) throw Object.assign(new Error('already open'), { name: 'NoModificationAllowedError' });
    this.open = true;
    const f = this;
    let closed = false;
    const live = () => {
      if (closed) throw Object.assign(new Error('closed'), { name: 'InvalidStateError' });
    };
    return {
      getSize: () => (live(), f.bytes.length),
      read(buf, { at = 0 } = {}) {
        live();
        const n = Math.max(0, Math.min(buf.length, f.bytes.length - at));
        buf.set(f.bytes.subarray(at, at + n));
        return n;
      },
      write(buf, { at = 0 } = {}) {
        live();
        if (at + buf.length > f.bytes.length) {
          const grown = new Uint8Array(at + buf.length);
          grown.set(f.bytes);
          f.bytes = grown;
        }
        f.bytes.set(buf, at);
        return buf.length;
      },
      truncate(n) {
        live();
        const t = new Uint8Array(n);
        t.set(f.bytes.subarray(0, n));
        f.bytes = t;
      },
      flush: () => live(),
      close() {
        if (!closed) f.open = false;
        closed = true;
      },
    };
  }
}

/** Runs `fn(root)` with a fake OPFS as `navigator.storage`. */
async function withFakeOpfs(fn) {
  const root = new FakeOpfsDir();
  const had = Object.getOwnPropertyDescriptor(navigator, 'storage');
  Object.defineProperty(navigator, 'storage', { value: { getDirectory: async () => root }, configurable: true });
  try {
    return await fn(root);
  } finally {
    if (had) Object.defineProperty(navigator, 'storage', had);
    else delete navigator.storage;
  }
}

test("the saved phone while a page before this one still holds its files: waited for, never taken for missing (web/node/opfs-wait.mjs, ADR 0112)", async () => {
  const dir = new KillableDir();
  const store = new SnapshotStore(dir, null);
  const bytes = new Uint8Array(64).fill(7);
  await store.save('p', { savedAt: 'mine' }, bytes);
  const later = (ms, f) => setTimeout(f, ms);
  // Outside a start nothing waits: a file open elsewhere is refused at once.
  const hold = async (name) => (await dir.getFileHandle(name)).createSyncAccessHandle();
  let h = await hold('p.snap');
  let t0 = performance.now();
  let e = await store.loadMeta('p').then(() => null, (x) => x);
  check(heldElsewhere(e), `a snapshot open elsewhere is not "no snapshot" (that would replace the visitor's phone): ${e}`);
  check(performance.now() - t0 < 100, 'outside a start: no wait');
  // In a start: the Worker of the page before ends, the phone is found.
  let said = 0;
  let s = waitForFiles({ ms: 5000, onWait: () => said++ });
  later(400, () => h.close());
  eq((await store.loadMeta('p')).savedAt, 'mine', 'the phone, once its file came free');
  check(s.waitedMs >= 350 && said === 1, `the wait is counted and said once (${s.waitedMs} ms, ${said})`);
  // The metadata's file, and a short wait: not said again.
  h = await hold('p.json');
  later(60, () => h.close());
  eq((await store.loadMeta('p')).savedAt, 'mine', 'the metadata too');
  eq(said, 1, 'said once');
  s.end();
  // The limit is one for the whole start: past it, files are refused at once.
  s = waitForFiles({ ms: 150 });
  h = await hold('p.snap');
  t0 = performance.now();
  check(heldElsewhere(await store.loadMeta('p').catch((x) => x)), 'still held at the limit: refused');
  const first = performance.now() - t0;
  t0 = performance.now();
  check(heldElsewhere(await store.openReader('p').catch((x) => x)), 'and again');
  check(first >= 140 && first < 1500 && performance.now() - t0 < 100, `one limit in all (${first} ms, then ${performance.now() - t0})`);
  h.close();
  s.end();
  // A swap cut short (ADR 0091) whose new file is still held: left as it is.
  const next = new TextEncoder().encode(JSON.stringify({ savedAt: 'newer', size: 3 }));
  for (const [name, b] of [['p.next', next], ['p.new', new Uint8Array([1, 2, 3])]]) {
    const f = await (await dir.getFileHandle(name, { create: true })).createSyncAccessHandle();
    f.write(b, { at: 0 });
    f.close();
  }
  h = await hold('p.new');
  check(heldElsewhere(await store.loadMeta('p').catch((x) => x)), 'the newer save is held: not decided');
  check(dir.files.has('p.next') && dir.files.has('p.new') && dir.files.has('p.snap'), 'nothing of either save thrown away');
  h.close();
  eq((await store.loadMeta('p')).savedAt, 'newer', 'once free, the newer save is finished');
});

test("a start that waits for the page before it twice, for its files and for its memory (ADRs 0112 and 0107): neither uses up nor hides the other's wait", async () => {
  const dir = new KillableDir();
  const store = new SnapshotStore(dir, null);
  await store.save('p', { savedAt: 'mine' }, new Uint8Array(64).fill(7));
  const said = [];
  const noRam = () => Object.assign(new Error('no memory'), { code: 'Memory' });
  const after = (ms) => {
    const at = performance.now() + ms;
    return () => {
      if (performance.now() < at) throw noRam();
      return 'machine';
    };
  };
  const files = waitForFiles({ ms: 500, onWait: () => said.push('files') });
  // The memory takes longer than the files' whole limit...
  eq(await waitForRam(after(700), { ms: 5000, retryMs: 20, status: (t) => said.push(t), files }), 'machine', 'the RAM, once it is given back');
  // ...and a file still open then is waited for all the same.
  const h = await (await dir.getFileHandle('p.snap')).createSyncAccessHandle();
  setTimeout(() => h.close(), 400);
  eq((await store.loadMeta('p')).savedAt, 'mine', 'the phone is found after both waits');
  files.end();
  check(said.length === 3 && /^waiting for the browser to give back the memory/.test(said[0]) && /memory was had after/.test(said[1]) && said[2] === 'files', `each wait said in its turn: ${JSON.stringify(said)}`);
  // At its limit: words for the page, not a trap; another error is not waited for.
  let e = await waitForRam(() => { throw noRam(); }, { ms: 60, retryMs: 20 }).catch((x) => x);
  eq(e.code, 'MachineMemory', 'never given back');
  let n = 0;
  e = await waitForRam(() => { n++; throw new Error('5 cores not supported'); }, { ms: 5000, retryMs: 20 }).catch((x) => x);
  eq([n, e.message], [1, '5 cores not supported'], 'another failure at once');
  // A machine built again without memory ends the start; it does not go on
  // with the machine just freed, or cold over the saved phone.
  const w = readFileSync(join(root, 'web/app/worker.mjs'), 'utf8');
  check(w.includes("if (e.prebuilt || e.code === 'MachineMemory') throw e;"), 'the snapshot part of the start lets it through');
});

test('one Worker at a time on the saved files: the next one waits for the last to end, with a limit (holdFiles, ADR 0112)', async () => {
  // Web Locks as a Worker sees them: exclusive and shared, `signal`, and
  // `end(k)`: Worker `k` gone, its locks released.
  const held = [];
  const queue = [];
  const free = (q) => !held.some((x) => x.name === q.name && (x.mode === 'exclusive' || q.mode === 'exclusive'));
  const serve = () => {
    for (const q of [...queue]) {
      if (!free(q)) continue;
      queue.splice(queue.indexOf(q), 1);
      held.push(q);
      Promise.resolve(q.cb()).then(() => { if (held.includes(q)) held.splice(held.indexOf(q), 1); serve(); q.ok(); });
    }
  };
  const worker = (who) => ({
    request: (name, { mode = 'exclusive', signal } = {}, cb) => new Promise((ok, ko) => {
      const q = { who, name, mode, cb, ok };
      signal?.addEventListener('abort', () => {
        if (!queue.includes(q)) return;
        queue.splice(queue.indexOf(q), 1);
        ko(Object.assign(new Error('aborted'), { name: 'AbortError' }));
      });
      queue.push(q);
      serve();
    }),
  });
  const end = (who) => {
    for (const q of held.filter((x) => x.who === who)) held.splice(held.indexOf(q), 1);
    serve();
  };
  eq(await holdFiles(FILES_LOCK, { locks: worker('old') }), true, 'nobody there: at once');
  eq([await holdFiles(SAVER_LOCK, { locks: worker('saver'), shared: true }), await holdFiles(SAVER_LOCK, { locks: worker('saver2'), shared: true })], [true, true], 'savers of one page do not wait for each other');
  let s = waitForFiles({ ms: 100 });
  eq(await holdFiles(FILES_LOCK, { locks: worker('new') }), false, 'the old machine still there at the limit: not taken');
  eq(queue.length, 0, 'and no longer asked for');
  s.end();
  s = waitForFiles({ ms: 5000 });
  let got = false;
  const taking = holdFiles(FILES_LOCK, { locks: worker('new') }).then((ok) => ok && holdFiles(SAVER_LOCK, { locks: worker('new'), keep: false })).then((ok) => (got = ok));
  setTimeout(() => end('old'), 60);
  await new Promise((ok) => setTimeout(ok, 120));
  eq(got, false, 'the old machine ended, its saver not yet: still waiting');
  end('saver');
  end('saver2');
  eq(await taking, true, 'both ended');
  await new Promise((ok) => setTimeout(ok, 5));
  eq(held.map((x) => [x.who, x.name]), [['new', FILES_LOCK]], 'the new machine holds the files; the saver lock is left to its own saver');
  s.end();
  eq(await holdFiles(FILES_LOCK, { locks: undefined }), true, 'no Web Locks (or no navigator): the files themselves decide');
});

test('OPFS block cache: a second visit gets every block it downloaded from the cache, not the network (web/node/disk.mjs)', async () => {
  await withFakeOpfs(async (root) => {
    // Like the phone's disk: many blocks, and the guest reads a few, none near
    // the end, so the map file (one byte per 8 blocks, written where a block's
    // bit is) is much shorter than the whole disk's map. Until 2026-12-04 such
    // a map was ignored at every open: every visit downloaded it all again.
    const bs = 4096;
    const blocks = 1000;
    const size = blocks * bs - 3584; // the last block 512 bytes
    const key = 'layout:https://r2.example/aosp/v1/web/disk.json|x|y';
    const session = async (wanted) => {
      const m = new FakeMachine();
      const f = new DiskFeeder(m);
      const src = new FakeSource(size);
      const cache = await OpfsCache.open(key, bs, blocks, size);
      f.add(src, { cache, blockSize: bs, readahead: 0 });
      m.wanted = wanted.map((block) => ({ disk: 0, block }));
      await f.serve();
      f.close();
      return { src, m, f };
    };
    const first = await session([3, 10, 11, 40, 199]);
    eq(first.src.reads.length, 4, 'first visit: from the network (10-11 together)');
    const dir = await root.getDirectoryHandle('vetro-disks');
    const name = await hashName(`${key}|${bs}`);
    const mapLen = dir.entries.get(`${name}.map`).bytes.length;
    check(mapLen === 25 && mapLen < Math.ceil(blocks / 8), `the map as the code writes it: up to block 199's byte (${mapLen} bytes, the disk's map has ${Math.ceil(blocks / 8)})`);
    const second = await session([3, 10, 11, 40, 199]);
    eq(second.src.reads, [], 'second visit: nothing from the network');
    eq(second.f.stats.fromCache, 5, 'all five from the cache');
    eq(second.m.filled.map((x) => [x[1], x[2], x[3]]), first.m.filled.map((x) => [x[1], x[2], x[3]]).sort((a, b) => a[0] - b[0]), 'the same bytes delivered');
    // The last (short) block too, and a block never read is still fetched.
    await session([blocks - 1]);
    const third = await session([blocks - 1, 500]);
    eq(third.src.reads, [[500 * bs, bs]], 'only the block never read');
    eq(third.m.filled.find((x) => x[1] === blocks - 1)?.[2], 512, 'the short last block from the cache');
  });
});

test('OPFS block cache: a damaged or truncated cache never gives a block it does not hold; files released for the next open, deleted by name (web/node/disk.mjs)', async () => {
  await withFakeOpfs(async (root) => {
    const bs = 4096;
    const blocks = 100;
    const key = 'k';
    const c = await OpfsCache.open(key, bs, blocks);
    for (const b of [1, 2, 20, 60]) c.put(b, new Uint8Array(bs).fill(b));
    // Open twice: the files are exclusive, as in the browser (another tab or
    // a machine built again without releasing them).
    let refused = null;
    await OpfsCache.open(key, bs, blocks).catch((e) => (refused = e.name));
    eq(refused, 'NoModificationAllowedError', 'a second open while the first is open is refused');
    c.close();
    c.close();
    const dir = await root.getDirectoryHandle('vetro-disks');
    const name = await hashName(`${key}|${bs}`);
    const img = dir.entries.get(`${name}.img`);
    const map = dir.entries.get(`${name}.map`);
    check(!img.open && !map.open, 'a refused open leaves nothing open; close releases both files');
    // Only the map held elsewhere: the data file opened first is released again.
    const held = await map.createSyncAccessHandle();
    refused = null;
    await OpfsCache.open(key, bs, blocks).catch((e) => (refused = e.name));
    check(refused === 'NoModificationAllowedError' && !img.open, 'the map refused: the data file is not left open');
    held.close();
    const present = (cache) => [...Array(blocks).keys()].filter((b) => cache.has(b));
    let r = await OpfsCache.open(key, bs, blocks);
    eq(present(r), [1, 2, 20, 60], 'reopened: the blocks written');
    eq(r.get(20, bs)[0], 20, 'their bytes');
    r.close();
    // The data file cut short (block 60 lost): its bit is not trusted.
    img.bytes = img.bytes.slice(0, 21 * bs);
    r = await OpfsCache.open(key, bs, blocks);
    eq(present(r), [1, 2, 20], 'a block past the end of the data file is downloaded again');
    r.close();
    // The map cut short: only bits are lost.
    map.bytes = map.bytes.slice(0, 1);
    r = await OpfsCache.open(key, bs, blocks);
    eq(present(r), [1, 2], 'a short map: the blocks after it are downloaded again');
    r.close();
    // Garbage past the disk's last block (bits 100-103 of byte 12) and past the map's length.
    map.bytes = new Uint8Array(40).fill(0xff);
    r = await OpfsCache.open(key, bs, blocks);
    check(present(r).every((b) => b < blocks && (b + 1) * bs <= img.bytes.length), 'no bit past the disk or the data file');
    r.close();
    // An empty map (a cache from before any put, or cleared): nothing.
    map.bytes = new Uint8Array(0);
    r = await OpfsCache.open(key, bs, blocks);
    eq(present(r), [], 'an empty map: nothing');
    r.close();
    // Deleted by name (the retired images' caches, Delete saved data).
    eq(await OpfsCache.remove(key, bs), 2, 'both files deleted');
    eq(await OpfsCache.remove(key, bs), 0, 'nothing left');
    eq(await forgetRetired({ store: null, keep: null, images: [], blockSize: bs }), { snapshots: 0, files: 0 }, 'retired images: nothing of theirs here, nothing deleted');
  });
  // A machine built again (a phone saved with another core count, a damaged
  // snapshot) opens the disk again: the last one's files are released first.
  const w = readFileSync(join(root, 'web/app/worker.mjs'), 'utf8');
  check(/m\?\.free\(\);\n(?:\s*\/\/.*\n)*\s*feeder\?\.close\(\);\n\s*m = null;\n\s*m = await newMachine\(/.test(w), 'build() releases the last DiskFeeder\'s caches before opening them again');
  check(w.includes('cache = await OpfsCache.open(source.key, d.blockSize, Math.ceil(size / d.blockSize), size);'), 'the worker gives the disk\'s size (the short last block)');
});

test('keymap', () => {
  eq([evdevCode('KeyA'), evdevCode('Enter'), evdevCode('Space'), evdevCode('ArrowUp'), evdevCode('MetaLeft')], [30, 28, 57, 103, 125], 'codes');
  eq([evdevCode('Digit1'), evdevCode('Digit0'), evdevCode('F12'), evdevCode('NumpadEnter')], [2, 11, 88, 96], 'other codes');
  eq(evdevCode('toString'), undefined, 'no prototype');
  eq(evdevCode('Nessuno'), undefined, 'unknown');
  eq([BUTTONS[0], BUTTONS[1], BUTTONS[2]], [0x110, 0x112, 0x111], 'buttons');
  eq([absAxis(0), absAxis(1), absAxis(0.5), absAxis(-1), absAxis(2)], [0, 32767, 16384, 0, 32767], 'assi');
});

test('terminal', () => {
  const replies = [];
  const t = new Terminal({ onReply: (s) => replies.push(s) });
  const feed = (s) => t.feed(new TextEncoder().encode(s));
  feed('abc\r\nriga due\rRIGA\n');
  eq(t.lines, ['abc', 'RIGA due', ''], 'CR e LF');
  feed('~ # \x1b[6n');
  eq(replies, ['\x1b[3;5R'], 'reply to ESC[6n');
  feed('xyz\b\b\x1b[K!');
  eq(t.lines[2], '~ # x!', 'backspace and erase');
  feed('\x1b[1;32mverde\x1b[0m\x1b]0;titolo\x07.');
  eq(t.lines[2], '~ # x!verde.', 'colours and OSC ignored');
  const e = new TextEncoder().encode('è');
  t.feed(e.subarray(0, 1));
  t.feed(e.subarray(1));
  eq(t.lines[2].endsWith('è'), true, 'split UTF-8');
  feed('\ta');
  eq(t.lines[2].length, 17, 'tabulazione');
  const k = (key, o = {}) => keyToBytes({ key, ctrlKey: false, altKey: false, metaKey: false, ...o });
  eq([k('a'), k('Enter'), k('Backspace'), k('ArrowUp'), k('c', { ctrlKey: true }), k('Shift'), k('v', { metaKey: true })],
    ['a', '\r', '\x7f', '\x1b[A', '\x03', null, null], 'keys');
});

test('persistence: MemFile, snapshot cache, keys', async () => {
  const f = new MemFile();
  f.write(new Uint8Array([1, 2, 3]), { at: 5000 });
  eq(f.getSize(), 5003, 'write beyond the end');
  eq([...readAll(f).subarray(4998)], [0, 0, 1, 2, 3], 'zeroed hole');
  f.truncate(4999);
  f.truncate(5001);
  eq([...readAll(f).subarray(4998)], [0, 0, 0], 'truncated and extended again with zeros');
  const buf = new Uint8Array(4);
  eq(f.read(buf, { at: 4999 }), 2, 'short read at the end');

  const store = SnapshotStore.memory();
  eq(await store.load('k'), null, 'missing key');
  await store.save('k', { generations: [3, null], console: toBase64(new Uint8Array([0, 255, 10])) }, new Uint8Array([9, 8, 7]));
  const r = await store.load('k');
  eq([...r.bytes], [9, 8, 7], 'bytes read back');
  eq(r.meta.size, 3, 'size in the metadata');
  eq([...fromBase64(r.meta.console)], [0, 255, 10], 'console in base64');
  eq(staleReason(r.meta, [{ generation: 3 }, null]), null, 'same generation: valid');
  check(staleReason(r.meta, [{ generation: 4 }, null])?.includes('generation 4'), 'disk moved on: not valid');
  await store.remove('k');
  eq(await store.load('k'), null, 'removed');

  const a = await snapshotKey({ v: 2, disks: [{ id: 'x', size: 1 }], ram: 1024 });
  const b = await snapshotKey({ ram: 1024, disks: [{ size: 1, id: 'x' }], v: 2 });
  const c = await snapshotKey({ ram: 1024, disks: [{ size: 1, id: 'x' }], v: 3 });
  eq(a === b && a !== c && a.length === 32, true, 'key stable with respect to order, different for one value');
});

test('autoCpus: 4 cores from 8 host threads, 2 from 6 or 7, 1 below 6 (launch.mjs, ADR 0042 amendment of 2026-12-06)', () => {
  const want = [1, 1, 1, 1, 1, 2, 2, 4, 4, 4, 4, 4, 4, 4, 4, 4];
  eq(Array.from({ length: 16 }, (_, i) => autoCpus(i + 1)), want, 'threads 1..16');
  eq([autoCpus(0), autoCpus(64)], [1, 4], 'below one and far above eight');
  const main = readFileSync(join(root, 'web/app/main.mjs'), 'utf8');
  check(main.includes('export { autoCpus };') && main.includes('isolated() ? autoCpus() : 1'), 'the page uses it for auto');
});

test('the 4-core phone with auto: the cores autoCpus() chose (the one-core hold of 2026-12-04 is over)', () => {
  eq([phoneOnlineCores({ chosen: 4 }), phoneOnlineCores({ chosen: 2 }), phoneOnlineCores({ chosen: 1 })], [4, 2, 1], 'auto: the count autoCpus() chose, as for an explicit one');
  eq([phoneOnlineCores({ chosen: 2 }), phoneOnlineCores({ chosen: 4 }), phoneOnlineCores({ chosen: 8 })], [2, 4, 4], '?cpus=2 and ?cpus=4 as asked');
  eq(phoneOnlineCores({ chosen: 4, turns: true }), 1, 'cputurns=1: one');
  const main = readFileSync(join(root, 'web/app/main.mjs'), 'utf8');
  check(main.includes("phoneOnlineCores({ chosen, turns: cpuTurns() })"), 'the page uses it for the phone');
});

test('the status line says what the cores do at every moment: ?cpus=2 on the 4-core phone (web/node/android.mjs, worker.mjs, ADR 0074)', () => {
  eq([cpuListCount('0'), cpuListCount('0-1'), cpuListCount('0-3'), cpuListCount('0-1,3'), cpuListCount(''), cpuListCount('x'), cpuListCount('3-1'), cpuListCount(null)], [1, 2, 4, 3, null, null, null, null], 'Linux CPU lists');
  // ?cpus=2: the machine has 4 cores, each in its Worker; the page brings 2 online.
  const phone = { cores: 4, hotplug: true, wanted: 2 };
  const atStart = coresStatus({ ...phone, parallel: true, online: null });
  eq(atStart, "bringing 2 of the phone's 4 cores online", 'when the cores go parallel, before adb');
  check(!/4 cores in parallel/.test(atStart), 'never "4 cores in parallel" with 2 asked for');
  eq(coresStatus({ ...phone, parallel: true, online: '0-1' }), "2 of the phone's 4 cores online, in parallel", 'once the guest says which');
  eq(coresStatus({ cores: 4, hotplug: true, wanted: 4, parallel: true, online: '0-3' }), "4 of the phone's 4 cores online, in parallel", '?cpus=4');
  eq(coresStatus({ cores: 4, hotplug: true, wanted: 1, parallel: false, online: '0' }), "1 of the phone's 4 cores online", 'one core, in turns');
  eq(coresStatus({ cores: 4, hotplug: true, wanted: 1, parallel: false, online: null }), null, 'one core before adb: nothing to say');
  eq(coresStatus({ ...phone, parallel: true, online: 'odd' }), 'guest cores online: odd', 'an unexpected answer shown as it is');
  // Without hotplug (Linux, a phone saved with 2 cores before ADR 0074): as before.
  eq(coresStatus({ cores: 2, parallel: true }), '2 cores in parallel', 'Linux with 2 cores (tests/web/browser-smp.mjs waits for it)');
  eq(coresStatus({ cores: 1, parallel: false }), null, 'one core');
  const w = readFileSync(join(root, 'web/app/worker.mjs'), 'utf8');
  check(!w.includes('cores in parallel`') && !w.includes('status(`guest cores online'), 'the worker writes no core count of its own');
  check(/const n = await m\.startParallel\([\s\S]{0,600}?\n\s*showCores\(n \+ 1, true\);/.test(w), 'when the cores go parallel (also after every save)');
  check(/coresOnline = \{ wanted: cfg\.onlineCores \?\? 1, online,[^\n]*\n\s*showCores\(cfg\.cpus \?\? 1, !!m\?\.parallel\);/.test(w), 'when the guest says which are online');
  check(w.includes("online: coresOnline?.online ?? null"), 'with what the guest said');
});

test('one phone for every core count: cores online, phones saved before (ADR 0074)', async () => {
  eq(ANDROID_CORES, 4, 'the Android machine has 4 cores');
  eq(coresOnlineCommand(1), "su 0 sh -c 'echo 0 > /sys/devices/system/cpu/cpu1/online; echo 0 > /sys/devices/system/cpu/cpu2/online; echo 0 > /sys/devices/system/cpu/cpu3/online; echo online=$(cat /sys/devices/system/cpu/online)'", 'one: the others parked');
  eq(coresOnlineCommand(2, { before: 'date -u @5' }), "su 0 sh -c 'date -u @5; echo 1 > /sys/devices/system/cpu/cpu1/online; echo 0 > /sys/devices/system/cpu/cpu2/online; echo 0 > /sys/devices/system/cpu/cpu3/online; echo online=$(cat /sys/devices/system/cpu/online)'", 'two, after the clock');
  check(coresOnlineCommand(9).includes('echo 1 > /sys/devices/system/cpu/cpu3/online') && coresOnlineCommand(0).includes('echo 0 > /sys/devices/system/cpu/cpu1/online'), 'clamped to 1..4');
  const manifest = 'https://r2.example/aosp/v1/manifest.json';
  const [k4, k1, k2] = ['a', 'b', 'c'].map((c) => c.repeat(32));
  const legacy = [{ cpus: 1, key: k1 }, { cpus: 2, key: k2 }];
  const store = SnapshotStore.memory();
  eq(await findLegacyPhone({ store, key: k4, legacy, manifestUrl: manifest }), null, 'nothing saved: the new phone is downloaded');
  await store.save(k1, { why: 'home' }, new Uint8Array(4));
  const one = await findLegacyPhone({ store, key: k4, legacy, manifestUrl: manifest });
  eq([one?.cpus, one?.key, !!one?.meta], [1, k1, true], 'a one-core phone saved before is used, with one core');
  const app = await findLegacyPhone({ store, key: k4, legacy, manifestUrl: manifest, base: 'https://r2.example/aosp/v1/apps/flowit/', app: 'flowit' });
  eq(app, null, 'an app start does not take the plain one-core phone');
  await store.save(k4, { why: 'home' }, new Uint8Array(4));
  eq(await findLegacyPhone({ store, key: k4, legacy, manifestUrl: manifest }), null, 'a phone under the new key wins');
});

test('a phone saved on an older published image is kept after the default moves on (ADR 0087)', async () => {
  // The rule: only for the default image, nobody's choice.
  eq(olderImages(DEFAULT_MANIFEST), ANDROID_VERSIONS.slice(1).map((v) => ({ version: v.version, manifest: v.manifest })), 'the default: every other published image, newest first');
  eq(olderImages(DEFAULT_MANIFEST, { chosen: true }), [], 'an image the visitor chose: no other');
  eq(olderImages('https://example.org/x/manifest.json'), [], 'another manifest: no other');
  const older = [{ version: 'v-new1', manifest: 'https://r2.example/aosp/v-new1/manifest.json' }, { version: 'v-old', manifest: 'https://r2.example/aosp/v-old/manifest.json' }];
  const [kOld4, kOld1, kNew] = ['d', 'e', 'f'].map((c) => c.repeat(32));
  let opened = [];
  const keysOf = async (image) => {
    opened.push(image.version);
    if (image.version === 'v-new1') return null; // its server did not answer
    return { keys: [{ cpus: 4, key: kOld4 }, { cpus: 1, key: kOld1 }], source: null };
  };
  const store = SnapshotStore.memory();
  eq(await findOlderPhone({ store, older, keysOf }), null, 'a new visitor: nothing');
  eq(opened, [], 'and no image opened (no fetch)');
  await store.save(kNew, { why: 'home', progress: [], image: 'v-other' }, new Uint8Array(4));
  eq(await findOlderPhone({ store, older, keysOf }), null, 'a phone of an image not offered is not taken');
  eq(opened, [], 'nor any image opened for it');
  await store.save(kOld1, { why: 'home', progress: [], image: 'v-old' }, new Uint8Array(4));
  const got = await findOlderPhone({ store, older, keysOf });
  eq([got?.image.version, got?.cpus, got?.machineKey, got?.phone.key, !!got?.phone.meta], ['v-old', 1, kOld1, kOld1, true], 'the visitor\'s phone on the old image, with its core count');
  opened = [];
  await store.save(kOld4, { why: 'home', progress: [], image: 'v-old' }, new Uint8Array(4));
  eq((await findOlderPhone({ store, older, keysOf }))?.machineKey, kOld4, 'the start\'s own core count first');
  eq(opened, ['v-old'], 'only the image the browser has a phone of is opened');
  eq(await findOlderPhone({ store, older, keysOf: async () => ({ keys: [{ cpus: 4, key: kOld4 }], source: 'demo' }), app: 'flowit' }), null, 'a demo start does not take the plain phone');
  eq(await findOlderPhone({ store, older: [], keysOf }), null, 'nothing to look at');
  check(olderImageNote('android-15.0.0_r36-BP1A.250505.005.D1-fc198d7').includes('image fc198d7') && olderImageNote('x-fc198d7').includes('Delete saved data'), 'the note names the image and the way to move');
  // Wiring: the page passes the older images only for an unchosen default, the Worker looks
  // only when no phone is saved for the default image, and the page says it once.
  const w = readFileSync(join(root, 'web/app/worker.mjs'), 'utf8');
  const mm = readFileSync(join(root, 'web/app/main.mjs'), 'utf8');
  check(/if \(!legacy && c\.android\.older\?\.length\s*&& !await findSavedPhone\(store, snapKey/.test(w), 'the Worker looks only without a phone for the default image');
  check(w.includes('const phone = legacy ?? older?.phone ?? await findPhone({'), 'an older phone wins over the download');
  check(mm.includes(": q.has('prebuilt') ? [] : olderImages(") && mm.includes('{ chosen: manifestChosen }'), 'the page passes them for an unchosen default only');
  check(/case 'older-image':[\s\S]{0,400}localStorage\.getItem\(seen\)/.test(mm), 'the note once');
});

test('Settings entries: known crashes per image, by fragment (tests/web/browser-settings-entries.mjs)', () => {
  const CD = 'com.android.settings.connecteddevice.ConnectedDeviceDashboardFragment';
  const e = (title, fragment, result) => ({ title, fragment, result });
  const base = [e('Network', 'a.Net', 'opened'), e('Apps', 'a.Apps', 'opened'), e('Display', 'a.Disp', 'opened'), e('Google', null, 'opened')];
  eq(KNOWN_CRASHES['android-15.0.0_r36-BP1A.250505.005.D1-c60d1ad'], [CD, 'com.android.settings.accessibility.AccessibilitySettings', 'com.android.settings.emergency.EmergencyDashboardFragment'], 'c60d1ad: Connected devices, Accessibility, Safety & emergency');
  eq(KNOWN_CRASHES['android-15.0.0_r36-BP1A.250505.005.D1-next'], undefined, 'any other image: none');
  eq(settingsVerdict([...base, e('Security', null, 'anr')], []).ok, false, 'an ANR fails');
  eq(settingsVerdict([...base, e('Connected devices', CD, 'crash'), e('System', null, 'not on screen')], [CD]).ok, false, 'an entry not reached fails (everything else must open)');
  // A recorded run judged with a rerun of one entry in its place.
  const recorded = [...base, e('Connected devices', CD, 'crash'), e('Security &amp; privacy', null, 'left Settings')];
  eq(settingsVerdict(recorded, [CD]).ok, false, 'recorded: Security & privacy left Settings');
  const merged = mergeEntries(recorded, [e('Security & privacy', null, 'opened')]);
  eq([merged.length, merged.at(-1).result, merged.at(-1).rerun], [recorded.length, 'opened', true], 'the rerun replaces the recorded result, by plain title');
  eq(settingsVerdict(merged, [CD]).ok, true, 'and the verdict passes');
  eq(plainTitle('Network &amp; internet'), 'Network & internet', 'XML entities');
  eq(settingsVerdict([e('Security & privacy', null, 'opened')], [CD], { minEntries: 1, only: true }).ok, true, '--only: one entry, the known list not required');
  eq(settingsVerdict([...base, e('Connected devices', CD, 'crash')], [CD]).ok, true, 'the listed crash: pass');
  eq(settingsVerdict([...base, e('Connected devices', CD, 'crash')], []).ok, false, 'an image with no list: any crash fails (the gate)');
  const fixed = settingsVerdict([...base, e('Connected devices', CD, 'opened')], [CD]);
  eq([fixed.ok, fixed.fixed.length], [true, 1], 'a listed entry that opens: reported fixed, not a failure');
  eq(settingsVerdict([...base, e('Connected devices', CD, 'crash'), e('Battery', 'a.Bat', 'crash')], [CD]).ok, false, 'a crash not listed fails');
  eq(settingsVerdict([...base, e('Connected devices', CD, 'crash'), e('Sound', 'a.Snd', 'left Settings')], [CD]).ok, false, 'back to the launcher without a crash record fails');
  eq(settingsVerdict(base, [CD]).ok, false, 'a listed entry not found at all fails');
  const xml = '<node index="0" text="Apps" resource-id="android:id/title" class="android.widget.TextView" bounds="[100,400][300,440]" /><node text="Hidden" resource-id="android:id/title" bounds="[0,0][0,0]" />';
  eq(settingsEntries(xml), [{ title: 'Apps', x: 200, y: 420 }], 'entries from a dump, empty bounds skipped');
});

test('navigation keys found in the guest\'s frame (tests/web/navkeys.mjs, ADR 0081)', () => {
  // A 960x600 frame, dark; the bar 546..600; glyphs as light squares on its middle line.
  const W = 960, H = 600, bar = [0, 546, W, H];
  const frame = (xs, y = 573, size = 16) => {
    const d = new Uint8Array(W * H * 4).fill(30);
    for (const x0 of xs) for (let y1 = y - size / 2; y1 < y + size / 2; y1++) for (let x = x0; x < x0 + size; x++) d.set([255, 255, 255], (y1 * W + x) * 4);
    return d;
  };
  const keys = navGlyphs(frame([190, 470, 752]), W, bar);
  eq(keys.map((r) => r.from), [190, 470, 752], 'three glyphs where Back, Home and Recents are');
  eq(navKeysDrawn(keys, bar), true, 'drawn');
  eq(navKeysDrawn(navGlyphs(frame([]), W, bar), bar), false, 'an empty bar (fc198d7 on light): not drawn');
  eq(navKeysDrawn(navGlyphs(frame([190, 230, 270]), W, bar), bar), false, 'three glyphs bunched together: not the keys');
  eq(navGlyphs(frame([240, 700], 553), W, bar).length, 0, 'hotseat labels at the bar\'s edge are not on its middle line');
  // Dark keys on a light bar (an app's light theme, the screen turned).
  const lightBar = (xs) => {
    const d = new Uint8Array(W * H * 4).fill(245);
    for (const x0 of xs) for (let y1 = 565; y1 < 581; y1++) for (let x = x0; x < x0 + 16; x++) d.set([40, 40, 40], (y1 * W + x) * 4);
    return d;
  };
  eq(navKeysDrawn(navGlyphs(lightBar([190, 470, 752]), W, bar), bar), true, 'dark keys on a light bar');
  eq(navKeysDrawn(navGlyphs(lightBar([]), W, bar), bar), false, 'a plain light bar: none');
  // A tablet's taskbar (tablet-light, image 160cb2d): the apps button and three apps in the
  // middle, the three keys right-aligned at the end.
  const tablet = { minSpread: 0.12, ends: 0.3 };
  const taskbar = navGlyphs(lightBar([362, 444, 508, 572, 786, 846, 905]), W, bar);
  eq(taskbar.length, 7, 'seven glyphs in the taskbar');
  eq(navKeysDrawn(taskbar, bar), false, 'seven glyphs are not three keys without ends');
  eq(navKeys(taskbar, bar, tablet)?.map((r) => r.from), [786, 846, 905], 'the three keys at the taskbar\'s end');
  eq(navKeysDrawn(navGlyphs(lightBar([362, 444, 508, 572]), W, bar), bar, tablet), false, 'the taskbar\'s apps without keys: none');
  eq(navKeysDrawn(navGlyphs(lightBar([60, 120, 180, 444, 508]), W, bar), bar, tablet), true, 'the keys at the other end (the screen turned)');
});

test('SQLite: varint and CREATE TABLE', () => {
  eq(varint([0x05], 0).map(String), ['5', '1'], 'un byte');
  eq(varint([0x81, 0x00], 0).map(String), ['128', '2'], 'due byte');
  eq(varint([0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff], 0).map(String), ['18446744073709551615', '9'], 'nine bytes');
  eq(parseCreateTable('CREATE TABLE t (id INTEGER PRIMARY KEY, "a b" TEXT, [c] INT, `d`, CHECK (c > 0))'),
    { columns: ['id', 'a b', 'c', 'd'], rowidAlias: 0, withoutRowid: false, pk: [0] }, 'rowid alias and quotes');
  eq(parseCreateTable('CREATE TABLE t (id INT PRIMARY KEY, x)').rowidAlias, -1, 'INT is not an alias');
  eq(parseCreateTable('CREATE TABLE t (k TEXT, v, PRIMARY KEY (k)) WITHOUT ROWID'),
    { columns: ['k', 'v'], rowidAlias: -1, withoutRowid: true, pk: [0] }, 'WITHOUT ROWID');
  eq(formatValue(new Uint8Array([0, 255])), "x'00ff' (2 bytes)", 'BLOB');
  eq(formatValue(null), 'NULL', 'NULL');
});

test('SQLite: real database (tests/web/testdata/prova.sqlite)', () => {
  const bytes = new Uint8Array(readFileSync(join(root, 'tests/web/testdata/prova.sqlite')));
  check(isSqlite(bytes) && !isSqlite(bytes.subarray(0, 50)), 'riconoscimento');
  const db = new SqliteDb(bytes);
  eq(db.pageSize, 1024, 'pages');
  eq(db.tables().map((t) => t.name), ['valori', 'molte righe', 'prefs'], 'tables');
  const v = db.rows('valori');
  eq(v.columns, ['id', 'nome', 'n', 'x', 'dati'], 'columns');
  eq(v.rows.length, 7, 'righe');
  eq(v.rows[0], [1, 'nullo', null, null, null], 'NULL');
  eq(v.rows[1][2] === 0 && v.rows[1][3] === 1.5 && [...v.rows[1][4]].join() === '0,255', true, 'zero, real, BLOB');
  eq(v.rows[2][2] === 1 && v.rows[2][3] === -2.25 && v.rows[2][4].length === 0, true, 'one, empty BLOB');
  check(v.rows[3][2] === 9007199254740993n, `8-byte integer beyond 2^53: ${v.rows[3][2]}`);
  eq([v.rows[4][2], v.rows[4][3]], [-300000, 1e300], '3-byte negative, large real');
  eq(v.rows[5][1], 'àèìòù €', 'UTF-8');
  eq(v.rows[6][1], 'L'.repeat(5000), 'text with overflow pages');
  const m = db.rows('molte righe', 1000);
  eq(m.columns, ['rowid', 'chiave', 'valore'], 'rowid without an alias');
  eq(m.rows.length, 600, 'multi-level b-tree');
  eq(m.rows[599], [600, 'riga-0599', 599 * 599], 'last row');
  eq(db.rows('molte righe', 10).rows.length, 10, 'limit');
  eq(db.rows('prefs').rows, [['anna', 'lingua', 'en'], ['anna', 'tema', 'scuro'], ['bruno', 'lingua', 'it']], 'WITHOUT ROWID in key order');
  let err = null;
  try {
    new SqliteDb(new Uint8Array(200));
  } catch (e) {
    err = e.message;
  }
  eq(err, 'not an SQLite 3 database', 'file that is not SQLite');
});

test('SQLite: WAL (tests/web/testdata/wal.sqlite and -wal)', () => {
  const bytes = new Uint8Array(readFileSync(join(root, 'tests/web/testdata/wal.sqlite')));
  const wal = new Uint8Array(readFileSync(join(root, 'tests/web/testdata/wal.sqlite-wal')));
  // Without WAL: as it was at the last checkpoint.
  const old = new SqliteDb(bytes);
  eq(old.rows('t').rows, [[1, 'base-1'], [2, 'base-2'], [3, 'base-3'], [4, 'base-4'], [5, 'base-5']], 'without WAL');
  eq(old.tables().map((t) => t.name), ['t'], 'tables without WAL');
  const db = new SqliteDb(bytes, wal);
  check(db.walFrames > 0 && db.pageCount > old.pageCount, `WAL applied: ${db.walFrames} frames, ${db.pageCount} pages`);
  const t = db.rows('t');
  eq(t.rows, [[1, 'base-1'], [2, 'dal-wal'], [3, 'base-3'], [4, 'base-4'], [6, 'nuova']], 'rows with the WAL (like sqlite3)');
  eq(t.rowids, [1, 2, 3, 4, 6], 'rowid');
  eq(t.types[0], ['integer', 'text'], 'types');
  eq(db.tables().map((x) => x.name), ['t', 'altra'], 'table created in the WAL');
  eq(db.rows('altra').rows.map((r) => r[1].length), [900, 900, 900, 900], 'rows of the new table');
  // The damaged frame at the end doesn't count; a WAL cut halfway through the first
  // frame is not valid; a WAL with another page size is ignored.
  const w = walPages(wal, 1024);
  check((wal.length - 32) / (24 + 1024) === w.frames + 1, `valid frames ${w.frames} of ${(wal.length - 32) / 1048}`);
  eq(walPages(wal.subarray(0, 32 + 600), 1024), null, 'frame tagliato');
  eq(walPages(wal, 4096), null, 'another page size');
  const bad = wal.slice();
  bad[40] ^= 1;
  eq(walPages(bad, 1024), null, 'damaged salt in the first frame');
});

test('SQLite: SQL of the panel edits', () => {
  const db = new SqliteDb(new Uint8Array(readFileSync(join(root, 'tests/web/testdata/prova.sqlite'))));
  const v = db.rows('valori');
  eq(v.types[1], ['integer', 'text', 'integer', 'real', 'blob'], 'types of a row');
  const u = updateCellSql(v, 1, 3, { type: 'real', value: 2 });
  eq(u.sql, 'UPDATE "valori" SET "x" = ?1 WHERE rowid = ?2', 'UPDATE with alias');
  eq(u.params[1], 2, 'rowid');
  const m = db.rows('molte righe');
  eq(updateCellSql(m, 0, 2, 'z').sql, 'UPDATE "molte righe" SET "valore" = ?1 WHERE rowid = ?2', 'without an alias: column moved by the rowid');
  let err = null;
  try {
    updateCellSql(m, 0, 0, 1);
  } catch (e) {
    err = e.message;
  }
  check(err?.includes('rowid'), 'the rowid without an alias cannot be changed');
  const pr = db.rows('prefs');
  const d = deleteRowSql(pr, 0);
  eq([d.sql, d.params], ['DELETE FROM "prefs" WHERE "utente" IS ?1 AND "chiave" IS ?2', ['anna', 'lingua']], 'WITHOUT ROWID: key');
  eq(deleteRowSql(v, 0), { sql: 'DELETE FROM "valori" WHERE rowid = ?1', params: [1] }, 'DELETE');
  eq(insertRowSql(v.table, { nome: 'n', x: 1.5 }), { sql: 'INSERT INTO "valori" ("nome", "x") VALUES (?1, ?2)', params: ['n', 1.5] }, 'INSERT');
  eq(insertRowSql({ name: 'a"b' }, {}).sql, 'INSERT INTO "a""b" DEFAULT VALUES', 'empty INSERT and quotes');
});

test('SharedPreferences: Android XML', () => {
  // A file as Android writes it (FastXmlSerializer), with all the types.
  const xml = "<?xml version='1.0' encoding='utf-8' standalone='yes' ?>\n<map>\n" +
    '    <string name="nome">Vetro &amp; &lt;co&gt; &quot;x&quot; &#10;riga</string>\n' +
    '    <int name="avvii" value="3" />\n' +
    '    <long name="ultimo" value="-9223372036854775808" />\n' +
    '    <float name="scala" value="1.5" />\n' +
    '    <boolean name="primo" value="true" />\n' +
    '    <set name="etichette">\n        <string>a</string>\n        <string>b c</string>\n    </set>\n' +
    '    <set name="vuoto" />\n' +
    '    <null name="niente" />\n' +
    '    <string name="vuota"></string>\n' +
    '</map>\n';
  const p = parsePrefs(xml);
  eq(p.map((e) => e.type), ['string', 'int', 'long', 'float', 'boolean', 'set', 'set', 'null', 'string'], 'types');
  eq(p[0].value, 'Vetro & <co> "x" \nriga', 'entities');
  eq(p[5].value, ['a', 'b c'], 'set');
  eq(prefsToXml(p), xml, 'read back and rewritten: same bytes');
  eq(prefsToXml([]), "<?xml version='1.0' encoding='utf-8' standalone='yes' ?>\n<map />\n", 'empty map');
  eq(prefsToXml([{ type: 'string', name: 't', value: 'fine\n' }]).split('\n')[2], '    <string name="t">fine&#10;    </string>', 'text ending with \\n (like FastXmlSerializer)');
  eq(parsePrefs('<a/>'), null, 'root other than map');
  eq(parsePrefs('<map><int-array name="x" num="0" /></map>'), null, 'unhandled type');
  eq(parsePrefs('<!-- c --><map>\n<string name="a"><![CDATA[<x>]]></string></map>')[0].value, '<x>', 'commento e CDATA');
  for (const bad of ['<map>', '<map><int name="a" value="1"></map>', '<map a=1/>', '<map>&nope;</map>', '<map/><x/>']) {
    let e = null;
    try {
      parseXml(bad);
    } catch (x) {
      e = x.message;
    }
    check(e?.startsWith('invalid XML'), `broken XML accepted: ${bad}`);
  }
  eq(['7', '+7', '-2147483648'].map((x) => checkPrefValue('int', x)), ['7', '7', '-2147483648'], 'int');
  eq(checkPrefValue('long', '9223372036854775807'), '9223372036854775807', 'long');
  eq(['1', '1.5f', '0.1', '1e10', '-0', '1e-5', '3.4028235e38', 'NaN'].map((x) => checkPrefValue('float', x)),
    ['1.0', '1.5', '0.1', '1.0E10', '-0.0', '1.0E-5', '3.4028235E38', 'NaN'], 'float like Float.toString');
  eq([javaFloatString(100), javaFloatString(1234567), javaFloatString(0.001), javaFloatString(1 / 3)], ['100.0', '1234567.0', '0.001', '0.33333334'], 'Float.toString');
  for (const [t, x] of [['int', '2147483648'], ['int', '1.0'], ['long', '9223372036854775808'], ['float', 'abc'], ['boolean', 'True']]) {
    let e = null;
    try {
      checkPrefValue(t, x);
    } catch (y) {
      e = y;
    }
    check(e !== null, `${t} ${x} accepted`);
  }
});

test('non-UTF-8 names and SQL arguments (vetro.mjs)', () => {
  const raw = new Uint8Array([0x2f, 0x61, 0xff, 0x62, 0xc3, 0xa0, 0xc3, 0xed, 0xb2, 0x80]);
  const s = pathString(raw);
  eq(s, '/a\udcffbà\udcc3\udced\udcb2\udc80', 'surrogateescape');
  eq([...pathBytes(s)], [...raw], 'andata e ritorno');
  eq(displayName(s), '/a\\xffbà\\xc3\\xed\\xb2\\x80', 'shown with \\xNN');
  eq([...pathBytes('😀/à')], [...new TextEncoder().encode('😀/à')], 'UTF-8 with surrogate pairs');
  eq(displayName('😀'), '😀', 'surrogate pair intact');
  eq(JSON.parse('"a\\udcff"'), 'a\udcff', 'vetro-wasm JSON');
  // Same bytes as proto::encode_sql_args (Rust tests sql_e_nomi / wasm).
  eq([...encodeSqlArgs('S', [1n, 'x'])], [1, 0, 0, 0, 83, 2, 0, 1, 1, 0, 0, 0, 0, 0, 0, 0, 3, 1, 0, 0, 0, 120], 'format');
  const all = encodeSqlArgs('', [null, 2, 2.5, true, new Uint8Array([7]), { type: 'real', value: 3 }, { type: 'integer', value: -1n }]);
  eq([...all.subarray(4, 6)], [7, 0], 'number of parameters');
  eq([all[6], all[7], all[16], all[25], all[34]], [0, 1, 2, 1, 4], 'inferred types');
  check(sqlValue(['i', '9223372036854775807']) === 9223372036854775807n, 'large integer');
  eq([sqlValue(['i', '-3']), sqlValue(['f', '1.0']), sqlValue(['f', 'inf']), sqlValue(['t', 'x']), sqlValue(null)], [-3, 1, null, 'x', null], 'values');
  eq(sqlValue(['f', '-inf']), -Infinity, 'minus infinity');
  eq([...sqlValue(['b', '00ab'])], [0, 0xab], 'BLOB');
});

test('JIT engines of parallel cores share their modules (ADR 0068)', async () => {
  // (module (func (export "b0") (param i32) (result i32) local.get 0 i32.const 1 i32.add))
  const bytes = new Uint8Array([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0, 1, 6, 1, 0x60, 1, 0x7f, 1, 0x7f, 3, 2, 1, 0,
    7, 6, 1, 2, 0x62, 0x30, 0, 0, 10, 9, 1, 7, 0, 0x20, 0, 0x41, 1, 0x6a, 0x0b]);
  const vetro = { memory: new WebAssembly.Memory({ initial: 1 }), vetro_jit_ld: () => 0n, vetro_jit_st: () => 0, vetro_jit_resolve: () => 0 };
  const turn = () => new Promise((ok) => setTimeout(ok, 20));
  const mk = () => {
    const e = new JitEngine({ sharedTable: true });
    e.attach(vetro);
    return e;
  };
  const [a, b] = [mk(), mk()];
  const alone = mk();
  eq(alone.share(alone.compile(bytes), 5), 0, 'not connected: nothing posted');
  const ch = new MessageChannel();
  a.connect(ch.port1);
  b.connect(ch.port2);
  const id = a.compile(bytes);
  eq(b.adopt(7), -1, 'nothing posted yet');
  eq(a.share(id, 7), 1, 'posted');
  await turn();
  const got = b.adopt(7);
  check(got >= 0, `adopted: ${got}`);
  eq(b.run(got, 0, 41), 42, 'the adopted module runs');
  eq([b.stats.modules, b.stats.received, b.stats.adopted], [0, 1, 1], 'nothing compiled by the second engine');
  // The budget counts an adopted module's share per region: a module of 16
  // regions fits where its whole size would not.
  const d = new JitEngine({ sharedTable: true, budget: bytes.length + 4 });
  d.attach(vetro);
  const ch3 = new MessageChannel();
  a.connect(ch3.port1);
  d.connect(ch3.port2);
  d.compile(bytes);
  eq(a.share(a.compile(bytes), 8), 1, 'posted to both');
  await turn();
  eq(d.adopt(8, 1), -1, 'the whole module does not fit');
  check(d.adopt(8, 16) >= 0, 'one region of sixteen fits');
  d.disconnect();
  // The publisher drops it: the other engine stops offering it, its instance stays.
  a.drop(id);
  await turn();
  eq(b.adopt(7), -1, 'withdrawn');
  eq(b.run(got, 0, 1), 2, 'the instance taken before still runs');
  // Own tables (V8 before 13): the code names table entries, nothing is posted.
  const c = new JitEngine({ sharedTable: false });
  c.attach(vetro);
  const ch2 = new MessageChannel();
  c.connect(ch2.port1);
  eq(c.share(c.compile(bytes), 9), 0, 'own tables share nothing');
  a.disconnect();
  b.disconnect();
  c.disconnect();
  ch2.port2.close();
});

test('a JIT engine counts what it holds and what it let go (ADR 0104)', async () => {
  // (module (func (export "b0") (param i32) (result i32) local.get 0 i32.const 1 i32.add))
  const bytes = new Uint8Array([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0, 1, 6, 1, 0x60, 1, 0x7f, 1, 0x7f, 3, 2, 1, 0,
    7, 6, 1, 2, 0x62, 0x30, 0, 0, 10, 9, 1, 7, 0, 0x20, 0, 0x41, 1, 0x6a, 0x0b]);
  const vetro = { memory: new WebAssembly.Memory({ initial: 1 }), vetro_jit_ld: () => 0n, vetro_jit_st: () => 0, vetro_jit_resolve: () => 0 };
  const turn = () => new Promise((ok) => setTimeout(ok, 20));
  const mk = () => {
    const e = new JitEngine({ sharedTable: true });
    e.attach(vetro);
    return e;
  };
  const [a, b] = [mk(), mk()];
  const ch = new MessageChannel();
  a.connect(ch.port1);
  b.connect(ch.port2);
  const ids = [a.compile(bytes), a.compile(bytes), a.compile(bytes)];
  a.share(ids[0], 1);
  a.share(ids[1], 2);
  await turn();
  const m0 = a.memory();
  eq([m0.live, m0.liveBytes, m0.released], [3, 3 * bytes.length, 0], 'three live modules');
  eq([b.memory().held, b.memory().received], [2, 2], 'two offered to the other engine');
  a.drop(ids[0]);
  await turn();
  const m1 = a.memory();
  eq([m1.live, m1.liveBytes, m1.released, m1.releasedBytes], [2, 2 * bytes.length, 1, bytes.length], 'one dropped');
  check(m1.pending + m1.collected === 1, `released = pending + collected: ${JSON.stringify(m1)}`);
  eq([b.memory().held, b.stats.forgotten], [1, 1], 'the dropped module is withdrawn from the other engine');
  a.reset();
  await turn();
  const m2 = a.memory();
  eq([m2.live, m2.liveBytes, m2.released], [0, 0, 3], 'a reset releases the rest');
  eq(b.memory().held, 0, 'and withdraws them');
  a.disconnect();
  b.disconnect();
  // An adopted module counts one region's share while its publisher holds it,
  // and whole (adoptWhole) once the publisher dropped it: then this engine
  // alone keeps its code alive.
  for (const whole of [false, true]) {
    const [p, r] = [mk(), mk()];
    r.adoptWhole = whole;
    const c2 = new MessageChannel();
    p.connect(c2.port1);
    r.connect(c2.port2);
    const pid = p.compile(bytes);
    p.share(pid, 11);
    await turn();
    const rid = r.adopt(11, 16);
    check(rid >= 0, 'adopted');
    const share = Math.ceil(bytes.length / 16);
    eq([r.memory().liveBytes, r.memory().adoptedLive, r.memory().adoptedFullBytes], [share, 1, bytes.length], 'one region of sixteen counted');
    p.drop(pid);
    await turn();
    eq(r.memory().liveBytes, whole ? bytes.length : share, whole ? 'counted whole once the publisher dropped it' : 'still a share (adoptWhole off)');
    r.drop(rid);
    eq(r.memory().liveBytes, 0, 'dropped: nothing counted');
    p.disconnect();
    r.disconnect();
  }
});

test('only the JIT engines of the cores that run share modules; a parked core is posted nothing (ADR 0104)', () => {
  // The 4-core phone with two cores online: engines 0 and 1 run, 2 and 3 are
  // parked (their Workers wait in Rust and never read their messages).
  eq(sharePairs(4, 2), [[0, 1]], 'two online of four: one pair');
  eq(sharePairs(4, 4), [[0, 1], [0, 2], [0, 3], [1, 2], [1, 3], [2, 3]], 'four online: every pair');
  eq(sharePairs(4, 1), [], 'one online: nothing posted');
  eq(sharePairs(4, null), sharePairs(4, 4), 'unknown: all run');
  eq(sharePairs(4, 9), sharePairs(4, 4), 'more than there are: all');
  eq(sharePairs(4, 2, 'all').length, 6, 'peers-all: every pair, parked ones included (before ADR 0104)');
  // The page passes the cores it brings online and keeps the default.
  const w = readFileSync(join(root, 'web/app/worker.mjs'), 'utf8');
  check(/running: cfg\.hotplug \? cfg\.onlineCores : null/.test(w) && /sharePeers: jitTune\('peers-all'\) \? 'all' : 'running'/.test(w), 'the page shares among the running cores');
});

test('the JIT code budget is split by the cores that run, not by the parked ones (ADR 0102)', () => {
  // The 4-core phone with two cores online (ADR 0074): core 0 and core 1
  // compile, cores 2 and 3 are parked. Split by every Worker, each running
  // engine had a quarter (24 MiB) and thrashed.
  eq(engineBudget(CODE_BUDGET, 2), 48 << 20, 'two running engines: half each');
  eq(engineBudget(CODE_BUDGET, 4), 24 << 20, 'four running engines: a quarter each');
  eq(engineBudget(CODE_BUDGET, 1), CODE_BUDGET, 'one');
  eq(engineBudget(CODE_BUDGET, 0), CODE_BUDGET, 'never divided by zero');
  eq(engineBudget(CODE_BUDGET, null), CODE_BUDGET, 'unknown: one');
});

test('the guest CPU speed: the same rule in turns and with the cores in parallel (ADR 0051, ADR 0103)', () => {
  // A window of one second in which the Worker spent `runMs` in Machine.run,
  // the guest keeping up with real time.
  const win = (o) => nextSpeed({ speed: 1, ran: 0, runMs: 1000, timeCores: 1, guestMs: 1000, wallMs: 1000, lower: 0, ...o });
  // One core whose host thread runs 300 M instructions per second: 2.55 of
  // speed 1's 100 M, so speed 4.
  eq(win({ ran: 300e6 }), { speed: 4, lower: 0 }, 'one core, a fast host: raised at once');
  // Two cores in parallel, one busy: the clock counts its steps twice
  // (cores / running), divided by the two cores that share guest time.
  eq(win({ ran: 600e6, timeCores: 2 }), { speed: 4, lower: 0 }, 'two cores, one busy on the same host: the same speed');
  // Both busy on one free host thread: each gets half of it.
  eq(win({ ran: 300e6, timeCores: 2 }), { speed: 2, lower: 0 }, 'two busy cores sharing one host thread: lower');
  // The 4-core phone with all four cores in parallel and two online, one busy.
  eq(win({ ran: 1200e6, timeCores: 4 }), { speed: 4, lower: 0 }, 'four cores, one busy: the same again');
  eq(win({ ran: 2e9, speed: 4 }).speed, SPEED_MAX, 'at most SPEED_MAX');
  // A guest behind real time by more than a factor of two is not pushed
  // further, however fast the time in run says the host is.
  eq(win({ ran: 600e6, timeCores: 2, guestMs: 400 }), { speed: 1, lower: 0 }, 'behind real time: no raise');
  eq(win({ ran: 600e6, timeCores: 2, guestMs: 500 }), { speed: 4, lower: 0 }, 'at half of real time: raised');
  // Down only after two windows that agree, then at once to the target.
  const one = win({ ran: 150e6, timeCores: 2, speed: 8 });
  eq(one, { speed: 8, lower: 1 }, 'a first window that wants less: kept');
  eq(win({ ran: 150e6, timeCores: 2, speed: 8, lower: one.lower }), { speed: 1, lower: 0 }, 'the second: lowered');
  eq(win({ ran: 1.5e9, timeCores: 2, speed: 8, lower: 1 }), { speed: 8, lower: 0 }, 'a window that agrees with the speed resets the count');
  // Behind real time, lowering is allowed (it brings the guest back).
  eq(win({ ran: 150e6, timeCores: 2, speed: 8, lower: 1, guestMs: 100 }).speed, 1, 'behind: lowered all the same');
  // A window with little work says nothing: an idle guest keeps its speed.
  eq(win({ ran: SPEED_MIN_STEPS - 1, speed: 8, lower: 1 }), { speed: 8, lower: 1 }, 'idle: nothing changes');
  eq(win({ ran: 300e6, runMs: 100 }), { speed: 1, lower: 0 }, 'too little time in run: nothing changes');
  // Refused changes (a core that did not pause in time): back off.
  eq([0, 1, 2, 3, 4, 5, 6, 9].map(speedBackoff), [0, 1, 2, 4, 8, 16, 16, SPEED_BACKOFF_MAX], 'windows skipped after refusals in a row');
});

test('file manager: viewers', () => {
  const enc = new TextEncoder();
  const bytes = new Uint8Array(40).map((_, i) => (i * 37) & 0xff);
  const dump = hexDump(bytes);
  eq(dump.split('\n').length, 3, 'righe da 16 byte');
  eq(dump.split('\n')[0], '00000000  00 25 4a 6f 94 b9 de 03 28 4d 72 97 bc e1 06 2b  |.%Jo....(Mr....+|', 'first line');
  eq([...parseHex(dump)], [...bytes], 'andata e ritorno');
  eq([...parseHex('00000000  41 42 |AB|\n00000002  43 ff 00\n')], [0x41, 0x42, 0x43, 0xff, 0x00], 'bytes added');
  let err = null;
  try {
    parseHex('00000000  41 4g');
  } catch (e) {
    err = e.message;
  }
  eq(err, 'line 1: "4g" is not a hexadecimal byte', 'error with the line');
  eq(modeString('file', 0o100640), '-rw-r-----', 'mode of a file');
  eq(modeString('dir', 0o40755), 'drwxr-xr-x', 'mode of a folder');
  eq(sizeString(2048), '2.0 KiB', 'size');
  eq(asText(enc.encode('ciao')), 'ciao', 'text');
  eq(asText(new Uint8Array([0xc3])), null, 'invalid UTF-8');
  eq(imageType(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 13, 10])), 'image/png', 'PNG');
  const sqlite = new Uint8Array(readFileSync(join(root, 'tests/web/testdata/prova.sqlite')));
  eq([
    detectView('a.json', enc.encode('{"a": 1}')),
    detectView('dati', enc.encode(' [1, 2]')),
    detectView('prefs.xml', enc.encode('<?xml version="1.0"?><map/>')),
    detectView('x', enc.encode('<map><int name="n" value="1" /></map>')),
    detectView('note.txt', enc.encode('{ non json')),
    detectView('bin', new Uint8Array([1, 0, 2])),
    detectView('img', new Uint8Array([0xff, 0xd8, 0xff, 0xe0])),
    detectView('app.db', sqlite),
  ], ['json', 'json', 'xml', 'xml', 'text', 'hex', 'image', 'sqlite'], 'detection');
});

test('analysis panels: times, durations, dump', () => {
  eq(guestTime(1_234_567), '1.234 s', 'guest time');
  eq(guestTime(5), '0.000 s', 'small time');
  eq([duration(null), duration(999), duration(1500), duration(25_000), duration(3_200_000)], ['–', '999 µs', '1.50 ms', '25.0 ms', '3.20 s'], 'durations');
  eq([...fromB64('AAH/')], [0, 1, 255], 'base64');
  const d = hexdump(new Uint8Array([0x41, 0x00, 0x7f, 0x42, ...new Array(14).fill(0x2e)]), 0xffff800080010800n);
  eq(d.split('\n'), [
    'ffff800080010800  41 00 7f 42 2e 2e 2e 2e 2e 2e 2e 2e 2e 2e 2e 2e  A..B............',
    'ffff800080010810  2e 2e                                            ..',
  ], 'hex dump');
  eq(hexdump(new Uint8Array(40), 0n, 16).split('\n').at(-1), '… 24 more bytes', 'truncated dump');
});

test('inspector: body and type cells', () => {
  eq([bodyCell(0, 'empty'), bodyCell(12, 'json'), bodyCell(2048, 'binary'), bodyCell(5, '-'), bodyCell(null, '-'), bodyCell(undefined)],
    ['0 B', '12 B json', '2.0 KiB binary', '5 B', '–', '–'], 'bodies');
  const t = (r) => typeText(r).text;
  eq([
    t({ mime: 'application/json', status: 200, respBytes: 2, respKind: 'json' }),
    t({ mime: null, status: 200, respBytes: 0, respKind: 'empty' }),
    t({ mime: null, status: 200, respBytes: 7, respKind: 'text' }),
    t({ mime: null, status: null, respBytes: 0, respKind: '-' }),
  ], ['application/json', 'empty', 'text', '–'], 'type');
});

test('disk map: the range the guest never writes, given to the machine (ADR 0113)', () => {
  const map = (partitions) => parseLayout({ format: 'vetro-disk-layout', version: 1, size: 1 << 20, partitions, files: [{ path: 'a' }], extents: [[0, 4096, 0, 0], [65536, 4096, 0, 0], [131072, 8192, 0, 0], [524288, 4096, 0, 0]] });
  const parts = [{ name: 'metadata', start: 32768, size: 32768 }, { name: 'super', start: 65536, size: 262144 }, { name: 'userdata', start: 327680, size: 524288 }];
  const want = [[0, 32768], [65536, 327680], [851968, 1 << 20]];
  eq(systemRanges(map(parts)), want, 'the partition tables, and super');
  eq(systemRanges(map(undefined)), [], 'a map without partitions');
  eq(systemRanges(map([parts[0], { name: 'super' }])), [], 'a partition without numbers');
  eq(systemRanges(undefined), [], 'a source without a map');
  const said = [];
  const machine = { addDisk: () => 3, diskBaseOnly: (...a) => said.push(a) };
  const source = { size: 1 << 20, layout: map(parts) };
  new DiskFeeder(machine).add(source);
  new DiskFeeder(machine).add({ size: 1 << 20 });
  eq(said, want.map((r) => [3, ...r]), 'declared when the disk is added');
});

test('disk map: extents, fills, holes, LayoutSource over HTTP', async () => {
  const dir = join(root, 'target/web-test/layout');
  mkdirSync(join(dir, 'web'), { recursive: true });
  const head = new Uint8Array(3000).map((_, i) => (i * 7 + 1) & 0xff);
  const big = new Uint8Array(20000).map((_, i) => (i * 13 + 5) & 0xff);
  writeFileSync(join(dir, 'web/head.bin'), head);
  writeFileSync(join(dir, 'big.img'), big);
  const layout = {
    format: 'vetro-disk-layout', version: 1, size: 65536,
    files: [{ path: 'head.bin', size: head.length }, { path: '../big.img', size: big.length }],
    extents: [[0, 1000, 0, 0], [1000, 500, 0, 2000], [4096, 8192, 1, 100], [12288, 4096, 1, 8292], [20000, 6, -2, 0x04030201], [30000, 100, -1, 0], [60000, 5536, 1, 1000]],
  };
  // The expected disk, byte by byte.
  const want = new Uint8Array(65536);
  want.set(head.subarray(0, 1000), 0);
  want.set(head.subarray(2000, 2500), 1000);
  want.set(big.subarray(100, 100 + 8192), 4096);
  want.set(big.subarray(8292, 8292 + 4096), 12288);
  for (let k = 20000; k < 20006; k++) want[k] = [1, 2, 3, 4][k & 3];
  want.set(big.subarray(1000, 1000 + 5536), 60000);
  writeFileSync(join(dir, 'web/disk.json'), JSON.stringify(layout));
  const l = parseLayout(layout);
  // Two extents contiguous in the disk and in the file: a single piece.
  eq(composePlan(l, 4096, 12288), [{ at: 0, length: 12288, file: 1, fileOffset: 100 }], 'pieces merged');
  const files = [head, big];
  for (const [off, len] of [[0, 65536], [999, 3], [4000, 200], [19990, 20], [59999, 5537], [30000, 100]]) {
    const got = composeRead(l, off, len, (f, o, n) => files[f].subarray(o, o + n));
    eq(Buffer.compare(Buffer.from(got), Buffer.from(want.subarray(off, off + len))), 0, `composeRead ${off}+${len}`);
  }
  for (const [bad, what] of [
    [{ ...layout, extents: [[0, 10, 0, 0], [5, 10, 0, 0]] }, 'overlapping'],
    [{ ...layout, extents: [[65530, 10, 0, 0]] }, 'beyond the disk'],
    [{ ...layout, extents: [[0, 10, 0, 2995]] }, 'beyond the file'],
    [{ ...layout, extents: [[0, 10, 5, 0]] }, 'unknown file'],
    [{ ...layout, version: 2 }, 'version'],
  ]) {
    let threw = false;
    try {
      parseLayout(bad);
    } catch {
      threw = true;
    }
    check(threw, `map rejected: ${what}`);
  }
  const srv = await serve({ mounts: [['/l/', dir]] });
  try {
    const src = await new LayoutSource(`${srv.url}/l/web/disk.json`).open();
    eq(src.size, 65536, 'size from the map');
    check(src.key.startsWith(`layout:${srv.url}/l/web/disk.json|65536|`), 'key with the map URL and hash');
    const got = await src.read(0, 65536);
    eq(Buffer.compare(Buffer.from(got), Buffer.from(want)), 0, 'whole disk over HTTP Range');
    // With the DiskFeeder and 4 KiB blocks: the same bytes.
    const fed = new Map();
    const machine = { addDisk: () => 0, diskWanted: () => [...Array(16).keys()].map((b) => ({ disk: 0, block: b })), diskFill: (_d, b, bytes) => fed.set(b, bytes.slice()), diskFail: () => { throw new Error('failed'); } };
    const feeder = new DiskFeeder(machine);
    feeder.add(src, { blockSize: 4096 });
    await feeder.serve();
    for (let b = 0; b < 16; b++) eq(Buffer.compare(Buffer.from(fed.get(b)), Buffer.from(want.subarray(b * 4096, (b + 1) * 4096))), 0, `block ${b}`);
    const deferred = await new LayoutSource(`${srv.url}/l/web/disk.json`).open({ probeFiles: false });
    eq(deferred.stats.requests, 1, 'only the map is needed before snapshot restore');
    eq(deferred.key, src.key, 'same snapshot and cache identity');
    eq(Buffer.compare(Buffer.from(await deferred.read(0, 65536)), Buffer.from(want)), 0, 'deferred reads match the disk');
    // A size change must be detected even for a range that still exists.
    writeFileSync(join(dir, 'big.img'), big.subarray(0, 15000));
    let mismatch = false;
    try {
      await deferred.read(4096, 100);
    } catch (e) {
      mismatch = e.message.includes('Content-Range');
    }
    check(mismatch, 'read rejects bytes from a file of the wrong size');
    // A server file differing from the map: rejected on open.
    writeFileSync(join(dir, 'big.img'), big.subarray(0, 100));
    let threw = false;
    try {
      await new LayoutSource(`${srv.url}/l/web/disk.json`).open();
    } catch {
      threw = true;
    }
    check(threw, 'file shorter than the map: rejected');
  } finally {
    await srv.close();
  }
});

test('Android graphics setup only writes changed or missing settings', () => {
  const current = ['window_animation_scale=0', 'transition_animation_scale=0', 'animator_duration_scale=0', 'disable_window_blurs=1'];
  const writes = (profile, lines) => execFileSync('sh', ['-c', `
    settings() {
      if [ "$1" = list ]; then printf '%s\\n' "$LIST"; else echo "$@"; fi
    }
    ${ANDROID_GRAPHICS[profile]}
  `], { encoding: 'utf8', env: { ...process.env, LIST: lines.join('\n') } }).trim();
  eq(writes('light', current), '', 'matching settings are left alone');
  eq(writes('light', [...current.slice(0, 2), 'other_animator_duration_scale=0.5', 'disable_window_blurs=10']),
    'put global animator_duration_scale 0\nput global disable_window_blurs 1', 'whole key and value matches');
  eq(writes('full', []), 'put global window_animation_scale 1\nput global transition_animation_scale 1\nput global animator_duration_scale 1\nput global disable_window_blurs 0',
    'all full graphics settings applied with an empty listing');
});

test('home screen query reads dumpsys to the end', () => {
  // A pipe closed early (grep -m1, head) kills dumpsys in the middle of its
  // binder transaction: binder errors on the console at every poll.
  check(!/grep\s+(-\w*m|--max-count)|\|\s*head\b/.test(HOME_QUERY), `HOME_QUERY closes the pipe early: ${HOME_QUERY}`);
  check(HOME_QUERY.includes('mCurrentFocus'), 'HOME_QUERY asks for the focused window');
  check(isHome('  mCurrentFocus=Window{8d59ee8 u0 com.android.launcher3/com.android.launcher3.uioverrides.QuickstepLauncher}'), 'isHome');
});

test('Android boot phases (BootProgress)', () => {
  const p = new BootProgress();
  eq(p.phase, null, 'no phase at the start');
  eq(p.feed('[    0.000000][    T0] Booting Linux on physical CPU 0x0\n[    1.1][    T1] Run /init as ', 1).map((e) => e.phase), ['kernel'], 'split line');
  eq(p.feed('init process\n', 2).map((e) => e.phase), ['init'], 'line completed');
  // A zygote line without the second stage: skipped phases count as seen.
  eq(p.feed("[   84.3][    T1] init: starting service 'zygote'...\r\n", 84).map((e) => e.phase), ['init2', 'zygote'], 'skipped phases');
  eq(p.feed("init: starting service 'zygote'...\n", 90).length, 0, 'phase already seen');
  eq(p.feed("init: Control message: Processed ctl.start for 'idmap2d' from pid: 794 (system_server)\n", 193).map((e) => e.phase), ['surfaceflinger', 'system_server'], 'system_server');
  eq(p.feed('init: processing action (persist.sys.zram_enabled=1 && sys-boot-completed-set) from (x)\n', 585).map((e) => e.phase), ['booted'], 'boot finished');
  eq([p.phase, p.label, p.events.length, p.events.at(-1).guestSecs], ['booted', 'boot finished', PHASES.length - 1, 585], 'end of the boot');
  // The home screen is marked by whoever has adb (focused window).
  check(isHome('  mCurrentFocus=Window{5d2 u0 com.android.launcher3/com.android.launcher3.uioverlay.QuickstepLauncher}') && !isHome('  mCurrentFocus=Window{a1 u0 com.android.settings/com.android.settings.FallbackHome}'), 'home screen recognised from the launcher');
  eq(p.mark('home', 1600).map((e) => e.phase), ['home'], 'home screen marked');
  eq(p.mark('home', 1700).length, 0, 'home screen already marked');
  eq([p.phase, p.events.length], ['home', PHASES.length], 'final state');
  // Home screen drawn: distinct colours on the grid.
  const img = new Uint8Array(64 * 32 * 4);
  eq(gridColors(img, 64, 32), 1, 'black screen: one colour');
  for (let i = 0; i < 64 * 32; i++) img.set([i & 255, (i >> 3) & 255, 7], i * 4);
  eq(gridColors(img, 64, 32), 8, '16-pixel grid: 4x2 samples');
});

test('the home-screen check reads a 3D scanout only after a new frame', () => {
  // One-core cold boot, smp-webgl run 47077270991: 79 s of guest time from
  // the launcher's focus to its first drawn frame, the check on every slice
  // (here every 10 ms of guest time), 182 frames presented in all.
  const r = new ScanoutReads();
  let frames = 0;
  for (let ns = 0n; ns < 79_000_000_000n; ns += 10_000_000n) {
    if (ns % 1_000_000_000n === 0n) frames++;
    r.due(ns, frames);
  }
  check(r.reads <= 79 + 79 / 5 + 1, `one read per new frame (and every 5 s), not per slice: ${r.reads}`);
  check(r.reads >= 79, `every new frame is read: ${r.reads}`);
  const s = new ScanoutReads();
  eq(s.due(100n, 3), true, 'the first check reads');
  eq(s.due(100n + HOME_READ_NS, 3), false, 'no new frame: no read');
  eq(s.due(100n + HOME_READ_NS - 1n, 4), false, 'a new frame, too soon');
  eq(s.due(100n + HOME_READ_NS, 4), true, 'a new frame: read');
  eq(s.due(100n + HOME_READ_NS + HOME_REREAD_NS, 4), true, 'read anyway after HOME_REREAD_NS');
});

test('Android image versions and app colours (ADR 0032)', () => {
  eq(DEFAULT_MANIFEST, ANDROID_VERSIONS[0].manifest, 'the first version is the default');
  check(DEFAULT_MANIFEST.endsWith('/aosp/android-15.0.0_r36-BP1A.250505.005.D1-160cb2d/manifest.json'), `default image 160cb2d: ${DEFAULT_MANIFEST}`);
  for (const gone of ['8b519e5', '64fcd35', 'bd09e2f', '9d91633', 'fc198d7', 'c60d1ad', '558acf7']) {
    check(!ANDROID_VERSIONS.some((v) => v.version.endsWith(`-${gone}`)), `${gone} no longer offered (removed from R2)`);
  }
  // The test app's blue: the right order only (the default image converts to BGRX).
  const blue = [0x15, 0x65, 0xc0];
  check(colorSeen([0x15, 0x65, 0xc0], blue) && colorSeen([0x1a, 0x60, 0xc6], blue), 'blue, also within the tolerance');
  check(!colorSeen([0xc0, 0x65, 0x15], blue), 'red and blue swapped is not the app colour any more');
  check(!colorSeen(null, blue) && !colorSeen([0x15, 0x65, 0xd0], blue), 'no pixel, or too far');
});

test('Connect\'s local display goes through the gateway\'s own port (viewer/display-url.js)', () => {
  // One `ssh -L 8787:127.0.0.1:8787` is enough: no second, random port.
  eq(displayUrl(new URL('http://127.0.0.1:8787/machine/'), 'k3y_-x'), 'ws://127.0.0.1:8787/machine/display?key=k3y_-x', 'site or Connect page');
  eq(displayUrl('http://127.0.0.1:41234/machine/', 'a b'), 'ws://127.0.0.1:41234/machine/display?key=a+b', 'another port, escaped key');
});

test('a failed touch POST never loses a lifted finger (viewer/display-url.js)', () => {
  const b = ['begin', 1, 1], u = ['update', 2, 2], e = ['end', 3, 3], b2 = ['begin', 4, 4], u2 = ['update', 5, 5];
  eq(touchesAfterFailure([b, u, e]), [e], 'the end is sent again');
  eq(touchesAfterFailure([e]), [e], 'the end itself failed');
  eq(touchesAfterFailure([u, e, b2, u2]), [e, b2, u2], 'and a touch begun after it');
  eq(touchesAfterFailure([b, e, b2, e]), [e], 'the last end');
  eq(touchesAfterFailure([b, u]), [], 'a finger still down: its own end comes later');
  eq(touchesAfterFailure([]), [], 'nothing');
});

test('the local phone\'s key leaves the address bar and the history (web/app/local-key.mjs)', () => {
  const env = (hash, navigation = 'navigate', stored = null) => {
    const data = new Map(stored ? [[LOCAL_KEY, stored]] : []);
    const replaced = [];
    return {
      replaced, data,
      location: {hash, pathname: '/Vetro/app/', search: '?gateway=http://127.0.0.1:8787'},
      history: {state: null, replaceState: (state, title, url) => replaced.push(url)},
      storage: {getItem: (k) => data.get(k) ?? null, setItem: (k, v) => data.set(k, v)},
      navigation,
    };
  };
  const key = 'Abcdefghijklmnop_-0123456789';
  const site = env('#local=' + key);
  eq(peekLocalKey(site), key, 'seen without a change');
  eq(site.replaced, [], 'peek changes nothing');
  eq(takeLocalKey(site), key, 'the site\'s form');
  eq(site.replaced, ['/Vetro/app/?gateway=http://127.0.0.1:8787'], 'the fragment removed, the rest kept');
  eq(site.data.get(LOCAL_KEY), key, 'kept for this tab');
  const own = env('#' + key);
  eq(takeLocalKey(own), key, 'Connect\'s own page');
  eq(own.replaced.length, 1);
  eq(takeLocalKey(env('', 'reload', key)), key, 'a reload finds it again');
  eq(takeLocalKey(env('', 'back_forward', key)), key, 'and back or forward');
  eq(takeLocalKey(env('', 'navigate', key)), '', 'a new visit in the same tab does not');
  eq(takeLocalKey(env('#local=short')), '', 'not a key');
  const blocked = env('#local=' + key);
  blocked.storage = {getItem() { throw Error('blocked'); }, setItem() { throw Error('blocked'); }};
  eq(takeLocalKey(blocked), key, 'storage blocked: the key still read');
  eq(blocked.replaced.length, 1, 'and removed from the address');
});

test('zero-choice launch plan: URL to what starts (web/app/launch.mjs)', () => {
  const plan = (s) => launchPlan(new URLSearchParams(s));
  const none = { embed: false, app: null, demo: false, profile: null };
  eq(plan(''), { advanced: false, os: 'android', autostart: true, cmdline: null, ...none }, 'app/: the phone starts at once, nothing to choose');
  eq(plan('?os=android'), plan(''), 'os=android is the default');
  eq(plan('?os=linux'), { advanced: false, os: 'linux', autostart: true, cmdline: LINUX_DEMO_CMDLINE, ...none }, 'the Linux demo: straight to the shell');
  eq(plan('?os=linux&cmdline=console%3DttyAMA0').cmdline, null, "the URL's command line wins");
  eq(plan('?os=linux&disk=/d.img&autostart=1').autostart, true, 'test URLs keep starting');
  eq(plan('?advanced=1'), { advanced: true, os: 'android', autostart: false, cmdline: null, ...none }, 'advanced: the form, not started');
  eq(plan('?advanced=1&os=linux&autostart=1'), { advanced: true, os: 'linux', autostart: true, cmdline: null, ...none }, 'advanced with autostart');
  eq(plan('?os=windows').os, 'android', 'an unknown system is the default one');
  eq(launchPlan('?cpus=2&gpu=webgl'), plan(''), 'string query; other parameters do not change the plan');
  eq(plan('?profile=phone').profile, 'phone', 'the URL names the profile');
  // Embedded phones (ADR 0052).
  eq(plan('?embed=1'), { ...plan(''), embed: true, profile: EMBED_PROFILE }, 'embedded: started at once, the light phone');
  eq(EMBED_PROFILE, 'phone-light', 'the embedded profile is a starter with a prebuilt snapshot');
  check(STARTER_PROFILES.includes(EMBED_PROFILE), 'the embedded profile is a starter');
  eq(plan('?embed=1&profile=tablet').profile, 'tablet', "the URL's profile wins when embedded");
  eq(plan('?embed=1&os=linux').profile, null, 'the Linux demo has no device profile');
  eq(plan('?embed=1&advanced=1').embed, false, 'the setup form is never embedded');
  eq(plan('?embed=1&app=minesweeper').app, 'minesweeper', 'a catalog app to open');
  eq(plan('?app=minesweeper').app, 'minesweeper', 'app= works without embed= too');
  for (const bad of ['', 'Mine', '../x', 'a b', 'x'.repeat(41), 'com.example.app']) eq(plan(`?app=${encodeURIComponent(bad)}`).app, null, `not a catalog id: ${JSON.stringify(bad)}`);
  eq(plan('?os=linux&app=minesweeper').app, null, 'no catalog on Linux');
  eq([plan('?embed=1&demo=1').demo, plan('?demo=1').demo, plan('?embed=1').demo, plan('?os=linux&demo=1').demo], [true, true, false, false], 'demo=1: the shared demo phone (Android only)');
});

test('embedded phone: the URL\'s app installed once and opened (web/app/embed.mjs, ADR 0052)', async () => {
  const fakeCatalog = (phase) => {
    const calls = [];
    let release;
    const gate = new Promise((ok) => { release = ok; });
    const c = {
      loaded: false,
      entries: new Map([['minesweeper', { id: 'minesweeper', name: 'Minesweeper' }]]),
      states: new Map([['minesweeper', { phase }]]),
      calls,
      release,
      async install(id) { calls.push(`install ${id}`); await gate; c.states.set(id, { phase: c.installFails ? 'failed' : 'installed', error: c.installFails ? 'no space' : null }); return c.states.get(id); },
      async open(id) { calls.push(`open ${id}`); return { component: 'x/y' }; },
    };
    return c;
  };
  const lines = [];
  const progress = (text, fraction, kind = '') => lines.push(`${kind || (fraction === null ? 'busy' : 'done')}: ${text}`);
  // Catalog loaded and adb ready can each trigger the launch, in either order and together.
  let adb = false;
  const c = fakeCatalog('absent');
  const run = appLauncher({ id: 'minesweeper', catalog: c, adbReady: () => adb, progress });
  eq(await run(), false, 'nothing loaded yet: not claimed');
  c.loaded = true;
  eq(await run(), false, 'adb not ready: not claimed');
  adb = true;
  const first = run();
  const second = run();
  c.release();
  eq([await first, await second], [true, false], 'the first ready call opens the app, the concurrent one does nothing');
  eq(c.calls, ['install minesweeper', 'open minesweeper'], 'installed once, then opened');
  eq(lines, ['busy: Installing Minesweeper…', 'busy: Opening Minesweeper…', 'done: Minesweeper is ready'], 'progress');
  eq(await run(), false, 'later refreshes (adb reconnects) do nothing');
  // Already on the phone (a restored saved phone): only opened.
  const installed = fakeCatalog('installed');
  installed.loaded = true;
  eq(await appLauncher({ id: 'minesweeper', catalog: installed, adbReady: () => true, progress: () => {} })(), true, 'installed: opened');
  eq(installed.calls, ['open minesweeper'], 'not installed again');
  // Restored from the app's own snapshot: already open, not started again.
  const restored = fakeCatalog('installed');
  restored.loaded = true;
  lines.length = 0;
  eq(await appLauncher({ id: 'minesweeper', catalog: restored, adbReady: () => true, progress, isOpen: () => true })(), true, 'app snapshot: ready');
  eq([restored.calls, lines], [[], ['done: Minesweeper is ready']], 'nothing installed or opened');
  // Failures are said on the progress line.
  const failing = fakeCatalog('absent');
  failing.loaded = true;
  failing.installFails = true;
  failing.release();
  lines.length = 0;
  eq(await appLauncher({ id: 'minesweeper', catalog: failing, adbReady: () => true, progress })(), false, 'install failed');
  eq(lines.at(-1), 'error: Minesweeper could not be installed: no space', 'install error shown');
  eq(failing.calls, ['install minesweeper'], 'not opened after a failed install');
  lines.length = 0;
  eq(await appLauncher({ id: 'nope', catalog: installed, adbReady: () => true, progress })(), false, 'unknown app');
  eq(lines, ['error: There is no app "nope" in Vetro\'s catalog for this phone.'], 'unknown app explained');
});

test('embedded phone: an app the restored phone has opens at once, the screen covered until then (web/app/embed.mjs, main.mjs)', async () => {
  // The demo phone (meta.apps) with Flowit in front, Minesweeper asked for:
  // opened as soon as adb is ready, before the packages are read (the
  // catalog still says absent), never installed.
  const calls = [];
  const c = {
    loaded: true,
    entries: new Map([['minesweeper', { id: 'minesweeper', name: 'Minesweeper' }]]),
    states: new Map([['minesweeper', { phase: 'absent' }]]),
    async install(id) { calls.push(`install ${id}`); return { phase: 'installed' }; },
    async open(id) { calls.push(`open ${id}`); return { component: 'x/y' }; },
  };
  const done = [];
  eq(await appLauncher({ id: 'minesweeper', catalog: c, adbReady: () => true, progress: () => {}, installed: () => true, done: (ok) => done.push(ok) })(), true, 'opened');
  eq([calls, done], [['open minesweeper'], [true]], 'opened without install, done once');
  const failed = [];
  eq(await appLauncher({ id: 'nope', catalog: c, adbReady: () => true, progress: () => {}, done: (ok) => failed.push(ok) })(), false, 'unknown');
  eq(failed, [false], 'done(false) on a failure: the screen is shown with the error');
  const notYet = [];
  eq(await appLauncher({ id: 'minesweeper', catalog: c, adbReady: () => false, progress: () => {}, done: (ok) => notYet.push(ok) })(), false, 'adb not ready');
  eq(notYet, [], 'not done before it is claimed');
  // The page: covered while another app is in front, the launch on adb ready.
  const main = readFileSync(join(root, 'web/app/main.mjs'), 'utf8');
  check(/cover = plan\.embed && plan\.os === 'android' && plan\.app \? plan\.app : null;/.test(main), 'covered for the URL\'s app');
  check(/if \(cover\) drawnWhileCovered = \[width, height\];\n\s*else root\.classList\.add\('embed-ready'\);/.test(main), 'the screen not shown while covered');
  check(/if \(cover && msg\.app === cover\) uncover\(\);/.test(main), 'restored with the app in front: shown at once');
  check(/installed: \(\) => restoredHas\(plan\.app\),\n\s*done: uncover,/.test(main), 'the URL\'s app: opened from the snapshot\'s apps, uncovered when done');
  check(/if \(msg\.state === 'ready' && !wasReady\) \{\n\s*launchApp\?\.\(\);\n\s*refreshCatalog\(\);/.test(main), 'opened on adb ready, before the packages are read');
  check(/apps: Array\.isArray\(restored\.meta\.apps\) \? restored\.meta\.apps : null,/.test(readFileSync(join(root, 'web/app/worker.mjs'), 'utf8')), 'the Worker says which apps the restored phone has');
});

test('a URL\'s app not in the catalog: nothing looked up, downloaded or saved under its name (web/app/embed.mjs, main.mjs)', () => {
  const c = { loaded: true, entries: new Map([['minesweeper', {}]]), error: null };
  eq(appProblem(c, 'minesweeper'), null, 'a catalog app');
  eq(appProblem(c, 'doesnotexist'), 'There is no app "doesnotexist" in Vetro\'s catalog for this phone.', 'not in the catalog');
  check(/could not be loaded \(Failed to fetch\)/.test(appProblem({ loaded: false, entries: new Map(), error: 'Failed to fetch' }, 'minesweeper')), 'no catalog: said');
  const main = readFileSync(join(root, 'web/app/main.mjs'), 'utf8');
  const check1 = main.indexOf('const problem = appProblem(catalog, plan.app);');
  check(check1 > 0 && check1 < main.indexOf("worker = new Worker(new URL('./worker.mjs'"), 'checked before the Worker starts');
});

test('the published JIT hint is asked for where one is published: the 4-core phone and one core (web/app/worker.mjs, ADR 0064, 0074)', () => {
  const w = readFileSync(join(root, 'web/app/worker.mjs'), 'utf8');
  const body = /function wantsPrebuiltHint\(c\) \{([\s\S]*?)\n\}/.exec(w)?.[1];
  check(body, 'wantsPrebuiltHint');
  const wants = new Function('c', body);
  eq([wants({ jitPrebuiltHint: true }), wants({ jitPrebuiltHint: true, cpus: 1 }), wants({ jitPrebuiltHint: true, cpus: 2 }), wants({ jitPrebuiltHint: null, cpus: 1 }), wants({ jitPrebuiltHint: 'https://x/y.jit', cpus: 4 })],
    [true, true, false, false, true], 'one core: yes; two in parallel (?hotplug=0): no; off: no; an explicit URL: yes');
  // ADR 0074: the 4-core machine's one phone has its hint, with any number online.
  eq([1, 2, 4].map((n) => wants({ jitPrebuiltHint: true, cpus: 4, hotplug: true, onlineCores: n })), [true, true, true], 'the 4-core phone: yes, 1, 2 or 4 online');
  check((w.match(/wantsPrebuiltHint\((c|cfg)\)/g) ?? []).length === 4 && !/cfg\.jitHot && cfg\.jitPrebuiltHint\)/.test(w), 'the fetches (whole or lazy, ADR 0078) and the restore ask it');
});

test('opening an app: the launcher resolved and started in one shell, then remembered (web/node/android.mjs, worker.mjs)', () => {
  const cmd = resolveAndOpenCommand('com.example.app');
  check(cmd.includes('resolve-activity') && cmd.includes('LAUNCHER com.example.app') && cmd.includes(`echo "component=$c" && ${OPEN_APP} "$c"`), `one shell: ${cmd}`);
  // In a real sh, with a fake cmd: the component line first, then the start; no launcher: an error.
  const sh = (resolved) => {
    const fake = `cmd() { case $2 in resolve-activity) printf '%s\\n' 'priority=0' '${resolved}' ;; start-activity) echo "started $5" ;; esac; }\n`;
    try {
      return execFileSync('sh', ['-c', fake + cmd], { encoding: 'utf8' }).trim();
    } catch (e) {
      return `exit ${e.status}: ${e.stdout.trim()}`;
    }
  };
  eq(sh('com.example.app/.Main'), 'component=com.example.app/.Main\nstarted com.example.app/.Main', 'resolved and started');
  eq(sh('No activity found'), 'exit 1: no launcher: No activity found', 'no launcher: not started');
  const w = readFileSync(join(root, 'web/app/worker.mjs'), 'utf8');
  check(/launchers\.get\(pkg\)/.test(w) && /launchers\.set\(pkg, component\)/.test(w), 'remembered for the next openings');
  check(/adb\.shell\(resolveAndOpenCommand\(pkg\)\)/.test(w) && !/resolve-activity/.test(w), 'no separate lookup round trip');
});

test('embedded phone: requests from the embedding page (web/app/embed.mjs, ADR 0052)', () => {
  const id = /^[a-z0-9][a-z0-9-]{0,39}$/;
  eq(embedRequest({ type: 'vetro:open-app', app: 'flowit' }, id), { app: 'flowit' }, 'open an app');
  eq(embedRequest({ type: 'vetro:home' }, id), { home: true }, 'home screen');
  eq(embedRequest({ type: 'vetro:power', down: true }, id), { power: true }, 'power button down');
  eq(embedRequest({ type: 'vetro:power', down: false }, id), { power: false }, 'power button up');
  eq(embedRequest({ type: 'vetro:volume', dir: 'up' }, id), { volume: 'up' }, 'volume up');
  eq(embedRequest({ type: 'vetro:volume', dir: 'down' }, id), { volume: 'down' }, 'volume down');
  eq(embedRequest({ type: 'vetro:mute' }, id), { mute: true }, 'mute toggle');
  for (const bad of [null, 'vetro:home', {}, { type: 'vetro:open-app' }, { type: 'vetro:open-app', app: '../x' }, { type: 'vetro:open-app', app: 7 }, { type: 'vetro:power', down: 'yes' }, { type: 'vetro:volume', dir: 'max' }, { type: 'other', app: 'flowit' }]) {
    eq(embedRequest(bad, id), null, `ignored: ${JSON.stringify(bad)}`);
  }
});

test('one machine per site: the second page waits for the first, and says so (web/app/launch.mjs, ADR 0052, ADR 0091 amendment)', async () => {
  // A fake of navigator.locks: one holder per name, waiting requests served
  // in order, and `gone()`: the holder's page torn down (its lock released
  // by the browser, as Chrome does when a document goes away).
  const held = new Map();
  const locks = {
    request(name, ...args) {
      const cb = args.at(-1);
      return new Promise((ok) => {
        const grant = () => {
          held.set(name, { waiters: held.get(name)?.waiters ?? [] });
          Promise.resolve(cb({ name })).then(() => locks.gone(name));
          ok();
        };
        if (held.has(name)) held.get(name).waiters.push(grant);
        else grant();
      });
    },
    gone(name) {
      const h = held.get(name);
      held.delete(name);
      const next = h?.waiters.shift();
      if (next) {
        held.set(name, { waiters: h.waiters });
        next();
      }
    },
  };
  // A fake BroadcastChannel: a message reaches the other channels of the name.
  const channels = new Set();
  let posts = 0;
  const channel = (name) => {
    const c = { name, onmessage: null, postMessage(data) { posts++; for (const o of channels) if (o !== c && o.name === name) o.onmessage?.({ data }); }, close() { channels.delete(c); } };
    channels.add(c);
    return c;
  };
  const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));
  const page = (waitMs) => {
    const r = { got: false, said: 0 };
    r.done = holdMachineLock(locks, waitMs, () => r.said++, channel).then((v) => { r.got = v; return v; });
    return r;
  };
  const first = page(50);
  eq(await first.done, true, 'the first page gets the machine');
  await sleep(80);
  eq(first.said, 0, 'and says nothing about waiting');
  check(held.has(MACHINE_LOCK), 'and keeps holding it');
  // The case of CI run 50504342709: the page before is still going away
  // when the wait is over. The new page says why it waits, keeps waiting,
  // and starts by itself when the lock comes free.
  const second = page(50);
  await sleep(120);
  eq([second.got, second.said], [false, 1], 'after the wait: not started, told once');
  eq(held.get(MACHINE_LOCK).waiters.length, 1, 'still asking for the lock');
  locks.gone(MACHINE_LOCK);
  eq(await second.done, true, 'the holder let go after the wait: the page starts by itself');
  await sleep(80);
  eq(second.said, 1, 'told once only');
  // A holder that lets go within the wait: started, nothing said.
  const third = page(200);
  await sleep(20);
  locks.gone(MACHINE_LOCK);
  eq(await third.done, true, 'the page that reloads gets the machine when the old one leaves');
  await sleep(250);
  eq(third.said, 0, 'nothing said when the wait was short');
  // A second page next to one that stays open: told, never started, and
  // its requests on the channel change nothing.
  const fourth = page(0);
  await sleep(50);
  eq([fourth.got, fourth.said], [false, 1], 'another page that stays: waiting, told');
  check(posts > 0, 'the waiting page asks on the machine channel');
  await sleep(MACHINE_NUDGE_MS + 200);
  eq(fourth.got, false, 'an open holder keeps the machine');
  locks.gone(MACHINE_LOCK);
  eq(await fourth.done, true, 'and the waiting page starts once it is closed');
  // A holder in the back/forward cache (the visitor went to another page:
  // Chrome keeps it, with its lock, until something evicts it; a message on
  // a BroadcastChannel it listens on does). The new page asks at once and
  // starts within the wait, without a word.
  const holders = [...channels].filter((c) => c.onmessage);
  check(holders.length >= 1, 'the holder listens on the machine channel');
  for (const c of holders) c.onmessage = () => locks.gone(MACHINE_LOCK);
  const fifth = page(1000);
  eq(await Promise.race([fifth.done, sleep(500).then(() => 'still waiting')]), true, 'a holder in the back/forward cache is asked to go, and goes');
  eq(fifth.said, 0, 'nothing said');
  locks.gone(MACHINE_LOCK);
  eq(await holdMachineLock(undefined), true, 'no Web Locks: go ahead');
  eq(await holdMachineLock({ request: () => Promise.reject(new Error('SecurityError')) }, 50, null, channel), true, 'Web Locks refused: go ahead');
  eq(await holdMachineLock({ request: () => { throw new Error('SecurityError'); } }, 50, null, channel), true, 'Web Locks throwing: go ahead');
  // The words: known to the diagnostic report (report.mjs's LOG_LINES).
  check(logLine(`3.0 ${MACHINE_WAIT_TEXT}`) !== null && logLine(`3.0 ${MACHINE_WAIT_STATUS}`) !== null, 'the waiting lines are on LOG_LINES');
  check(!/reload this page/i.test(MACHINE_WAIT_TEXT) && /starts by itself/.test(MACHINE_WAIT_TEXT), `the waiting text: ${MACHINE_WAIT_TEXT}`);
});

test('app snapshots: looked up first, the image\'s snapshot after (web/node/prebuilt.mjs, ADR 0052)', async () => {
  const manifest = 'https://r2.example/aosp/v1/manifest.json';
  eq(prebuiltAppBase(manifest, 'minesweeper'), 'https://r2.example/aosp/v1/apps/minesweeper/', 'app folder next to the manifest');
  const key = 'a'.repeat(32);
  const info = { format: PREBUILT_FORMAT, version: 1, key, size: 1, chunk: PREBUILT_CHUNK, chunks: ['x'], meta: {} };
  const asked = [];
  const fetchWith = (have) => async (url) => {
    asked.push(url);
    return have.some((b) => url.startsWith(b)) ? { ok: true, status: 200, json: async () => info } : { ok: false, status: 404 };
  };
  const app = prebuiltAppBase(manifest, 'minesweeper');
  const both = await findPrebuiltIn([app, manifest], key, { fetch: fetchWith([app, 'https://r2.example/aosp/v1/snapshots/']) });
  eq([both.base, asked], [app, [`${app}snapshots/${key}.json`]], 'the app\'s own snapshot wins');
  asked.length = 0;
  const generic = await findPrebuiltIn([app, manifest], key, { fetch: fetchWith(['https://r2.example/aosp/v1/snapshots/']) });
  eq([generic.base, asked.length], [manifest, 2], 'no app snapshot: the image\'s');
  const none = await findPrebuiltIn([app, manifest], key, { fetch: fetchWith([]) });
  check(!none.info && none.missing === 'no prebuilt snapshot for this vetro-wasm and image', `neither: the same reason once (${none.missing})`);
});

test('a shared demo snapshot: one snapshot, found from each of its apps\' folders (web/node/prebuilt.mjs, ADR 0052 2026-12-03)', async () => {
  const manifest = 'https://r2.example/aosp/v1/manifest.json';
  const key = 'b'.repeat(32);
  eq(snapshotApps('minesweeper,flowit'), { apps: ['minesweeper', 'flowit'], front: 'flowit' }, 'the last one opened is in front');
  eq(snapshotApps('flowit'), { apps: ['flowit'], front: 'flowit' }, 'one app');
  for (const bad of ['', 'a,,b', 'Mines', 'a,b,a', '../x']) {
    let threw = false;
    try {
      snapshotApps(bad);
    } catch {
      threw = true;
    }
    check(threw, `refused: ${JSON.stringify(bad)}`);
  }
  const shared = { format: PREBUILT_FORMAT, version: 1, key, size: 1, sha256: 's', chunk: PREBUILT_CHUNK, chunks: ['x'], meta: { app: 'flowit', apps: ['minesweeper', 'flowit'] } };
  const copies = sharedPrebuiltInfos(shared, 'demo');
  eq(copies.map((c) => c.app), ['minesweeper', 'flowit'], 'one info file per app');
  for (const c of copies) eq([c.info.base, c.info.sha256, c.info.chunks, c.info.meta], ['../../demo/', 's', ['x'], shared.meta], `${c.app}: the same snapshot, its folder named`);
  eq(shared.base, undefined, 'the shared info itself is left alone');
  for (const [info, folder] of [[shared, 'flowit'], [shared, '../x'], [{ ...shared, meta: { app: 'flowit' } }, 'demo'], [{ ...shared, meta: { app: 'other', apps: ['minesweeper', 'flowit'] } }, 'demo']]) {
    let threw = false;
    try {
      sharedPrebuiltInfos(info, folder);
    } catch {
      threw = true;
    }
    check(threw, `not shared: ${folder} ${JSON.stringify(info.meta)}`);
  }
  // The page's lookup is unchanged: ?app=<id> asks for apps/<id>/ only, and
  // the copy sends snapshot and prefetch list to apps/demo/.
  const files = new Map(copies.map((c) => [`https://r2.example/aosp/v1/apps/${c.app}/snapshots/${key}.json`, c.info]));
  files.set(`https://r2.example/aosp/v1/apps/demo/snapshots/${key}.json`, shared);
  const asked = [];
  const f = async (url) => {
    asked.push(url);
    return files.has(url) ? { ok: true, status: 200, json: async () => files.get(url) } : { ok: false, status: 404 };
  };
  for (const app of ['minesweeper', 'flowit']) {
    asked.length = 0;
    const found = await findPrebuiltIn([prebuiltAppBase(manifest, app), manifest], key, { fetch: f });
    eq(asked, [`https://r2.example/aosp/v1/apps/${app}/snapshots/${key}.json`], `${app}: one request, as for a per-app snapshot`);
    eq(found.base, 'https://r2.example/aosp/v1/apps/demo/', `${app}: the shared folder`);
    eq(prebuiltSnapUrl(found.base, key), `https://r2.example/aosp/v1/apps/demo/snapshots/${key}.snap`, `${app}: one snapshot file for both`);
    eq(prebuiltBlocksUrl(found.base, key), `https://r2.example/aosp/v1/apps/demo/snapshots/${key}.blocks.json`, `${app}: its prefetch list`);
    eq(found.info.meta.app, 'flowit', `${app}: the front app is in the metadata (the launcher's isOpen)`);
  }
  // An app outside the shared snapshot keeps today's lookup.
  asked.length = 0;
  files.set(`https://r2.example/aosp/v1/snapshots/${key}.json`, { ...shared, meta: {} });
  const other = await findPrebuiltIn([prebuiltAppBase(manifest, 'other'), manifest], key, { fetch: f });
  eq([other.base, asked.length], [manifest, 2], 'another app: the image\'s snapshot');
  // A base elsewhere, or not a folder, is refused.
  files.set(`https://r2.example/aosp/v1/apps/evil/snapshots/${key}.json`, { ...copies[0].info, base: 'https://elsewhere.example/x/' });
  const evil = await findPrebuilt(prebuiltAppBase(manifest, 'evil'), key, { fetch: f });
  check(!evil.info && /another origin/.test(evil.missing), `cross-origin base: ${JSON.stringify(evil)}`);
  check(prebuiltProblem({ ...copies[0].info, base: '../../demo' }, key) === 'bad base', 'a base that is not a folder');
  check(prebuiltProblem({ ...copies[0].info, base: 7 }, key) === 'bad base', 'a base that is not a string');
});

test('saved phones: a page before ADR 0113 neither finds nor replaces a phone saved now (web/node/phonestore.mjs)', async () => {
  const b = (t) => new TextEncoder().encode(t);
  const text = async (st, key) => { const r = await st.load(key); return r && new TextDecoder().decode(r.bytes); };
  // The files, seen by an older page (`before`) and by this one (`now`).
  const before = SnapshotStore.memory();
  const now = new PhoneStore(before);
  const [K, D] = ['e'.repeat(32), `${'e'.repeat(32)}-demo`];
  await before.save(K, { why: 'home' }, b('old'));
  await before.saveJitHot(K, b('hint'));
  eq([await text(now, K), new TextDecoder().decode(await now.loadJitHot(K)), (await now.entries()).map((e) => e.key)], ['old', 'hint', [K]], 'a phone saved before is found');
  let r = await now.openReader(K);
  eq(r.size, 3, 'and read');
  // A save that fails leaves it; one that ends replaces it.
  const bad = await now.saveTarget(K);
  await bad.abort();
  eq(await text(now, K), 'old', 'an aborted save');
  const t = await now.saveTarget(K);
  t.file.write(b('new!'), { at: 0 });
  await t.finish({ why: 'request' }, 4);
  eq([await text(now, K), await before.loadMeta(K)], ['new!', null], 'the first save replaces it, under its own name');
  // The older page: no phone here, by key or by app; its own is kept apart.
  await now.saveStream(D, { apps: ['flowit'] }, (w) => (w(b('demo'), 0), 4));
  eq([await findSavedPhone(before, K), await findSavedPhone(before, K, { source: 'flowit', app: 'flowit' })], [null, null], 'an older page finds neither');
  await before.save(K, { why: 'home' }, b('its own'));
  eq([await text(now, K), (await now.entries()).map((e) => e.key).sort()], ['new!', [K, D]], 'its phone does not take the place of this one');
  await now.save(K, { why: 'request' }, b('newer'));
  eq([await text(now, K), await text(before, K)], ['newer', 'its own'], 'nor is it deleted');
  eq((await findSavedPhone(now, K, { source: 'flowit', app: 'flowit' })).key, D, 'this page finds an app\'s phone');
  // A download cut short, resumed, then complete; both names removed.
  const L = 'f'.repeat(32);
  let d = await now.downloadTarget(L);
  d.file.write(b('ab'), { at: 0 });
  await d.saveResume({ verified: 1 });
  d.close();
  d = await now.downloadTarget(L);
  eq([d.resume, await now.loadMeta(L), (await now.entries()).find((e) => e.key === L)?.resume], [{ verified: 1 }, null, { verified: 1 }], 'a download goes on');
  await d.finish({ prebuilt: true });
  eq(await text(now, L), 'ab', 'and ends');
  await now.remove(K);
  eq([await now.loadMeta(K), await before.loadMeta(K)], [null, null], 'removed');
});

test('saved phones: the plain one and the demo one kept apart, the server asked with the machine key (web/node/prebuilt.mjs, ADR 0052 2026-12-03)', async () => {
  const manifest = 'https://r2.example/aosp/v1/manifest.json';
  const key = 'c'.repeat(32);
  const app = (id) => prebuiltAppBase(manifest, id);
  // Storage keys: the machine key for the plain phone, a suffix for the others.
  eq(savedPhoneKey(key, null), key, 'plain phone: the machine key (phones saved before the change stay usable)');
  eq(savedPhoneKey(key, 'demo'), `${key}-demo`, 'demo phone');
  eq(await prebuiltSource(manifest, null), null, 'no folder: plain');
  eq(await prebuiltSource(manifest, manifest), null, 'the image\'s own folder: plain');
  eq(await prebuiltSource(manifest, 'https://r2.example/aosp/v1/'), null, 'the image\'s folder named directly: plain');
  eq(await prebuiltSource(manifest, app('demo')), 'demo', 'apps/demo/');
  eq(await prebuiltSource(manifest, app('flowit')), 'flowit', 'apps/flowit/');
  const own = await prebuiltSource(manifest, 'https://author.example/snaps/');
  check(/^p[0-9a-f]{12}$/.test(own) && own !== await prebuiltSource(manifest, 'https://author.example/other/'), `?prebuilt=URL: a hash of the folder (${own})`);
  check(!/[.]/.test(savedPhoneKey(key, own)), 'no dot in a storage key (SnapshotStore.entries splits `.part.json`)');

  // The server: the plain phone next to the image, the shared demo phone in
  // apps/demo/, found from apps/minesweeper/ and apps/flowit/ (copies with base).
  const plainInfo = { format: PREBUILT_FORMAT, version: 1, key, size: 4, sha256: 'p', chunk: PREBUILT_CHUNK, chunks: ['x'], meta: { why: 'prebuilt', prebuilt: true } };
  const demoInfo = { ...plainInfo, sha256: 'd', meta: { why: 'prebuilt', prebuilt: true, app: 'flowit', apps: ['minesweeper', 'flowit'] } };
  const files = new Map([[`https://r2.example/aosp/v1/snapshots/${key}.json`, plainInfo], [`${app('demo')}snapshots/${key}.json`, demoInfo]]);
  for (const c of sharedPrebuiltInfos(demoInfo, 'demo')) files.set(`${app(c.app)}snapshots/${key}.json`, c.info);
  const asked = [];
  const f = async (url) => {
    asked.push(url);
    return files.has(url) ? { ok: true, status: 200, json: async () => files.get(url) } : { ok: false, status: 404 };
  };
  const store = SnapshotStore.memory();
  // One start as the worker makes it: the phone found, downloaded into its
  // storage key if it is not saved here, then saved by the visitor.
  const start = async (id, { download = true } = {}) => {
    asked.length = 0;
    const phone = await findPhone({ store, key, manifestUrl: manifest, base: id ? app(id) : null, fallback: true, app: id, download, fetch: f });
    for (const u of asked) check(u.endsWith(`/snapshots/${key}.json`), `the server is asked with the machine key: ${u}`);
    if (phone.found) {
      const bytes = new TextEncoder().encode(phone.found.info.sha256.padEnd(4, '.'));
      await store.save(phone.key, { ...phone.found.info.meta, from: phone.found.base }, bytes);
    }
    const meta = phone.meta ?? (await store.loadMeta(phone.key));
    return { ...phone, what: meta ? new TextDecoder().decode((await store.load(phone.key)).bytes)[0] : null, downloaded: !!phone.found, meta };
  };
  // The owner's report: a home-screen start first, then Flowit.
  let s = await start(null);
  eq([s.key, s.what, s.downloaded], [key, 'p', true], 'home screen: the plain phone, under the machine key');
  s = await start('flowit');
  eq([s.key, s.what, s.downloaded, s.source], [`${key}-demo`, 'd', true, 'demo'], 'Flowit after it: the demo phone downloaded, not the plain one reused');
  check(s.meta.apps.includes('flowit') && s.meta.from === app('demo'), 'its metadata: the apps and the folder that served it');
  s = await start('minesweeper');
  eq([s.key, s.what, s.downloaded, asked.length], [`${key}-demo`, 'd', false, 0], 'Minesweeper: the same demo phone, from this browser, no request');
  s = await start(null);
  eq([s.key, s.what, s.downloaded, asked.length], [key, 'p', false, 0], 'home screen again: the plain phone, without Flowit');
  // The demo phone as the visitor left it (saved later: apps carried by the worker).
  await store.save(`${key}-demo`, { why: 'request', apps: ['minesweeper', 'flowit'] }, new TextEncoder().encode('dUSR'));
  s = await start('flowit');
  eq([s.key, s.what, s.downloaded], [`${key}-demo`, 'd', false], 'the visitor\'s own demo phone is resumed');

  // The other order (a demo start first, then home screen), in a new browser.
  const fresh = SnapshotStore.memory();
  const p1 = await findPhone({ store: fresh, key, manifestUrl: manifest, base: app('flowit'), fallback: true, app: 'flowit', fetch: f });
  await fresh.save(p1.key, { ...p1.found.info.meta }, new Uint8Array(4));
  const p2 = await findPhone({ store: fresh, key, manifestUrl: manifest, base: null, app: null, fetch: f });
  eq([p2.key, !!p2.found, p2.found?.base], [key, true, manifest], 'home screen after a demo start: the plain phone downloaded');

  // A third-party app without a snapshot of its own: the plain phone is
  // downloaded, kept under the app's key (the app is installed on it), and
  // the visitor's plain phone stays clean.
  s = await start('third');
  eq([s.key, s.what, s.downloaded, s.source], [`${key}-third`, 'p', true, 'third'], 'an app without a snapshot: the plain phone, kept as that app\'s');
  s = await start('third');
  eq([s.key, s.downloaded], [`${key}-third`, false], 'its next start resumes it');
  eq((await findSavedPhone(store, key, { source: 'third', app: 'third' })).key, `${key}-third`, 'found by its own key');
  eq(await findSavedPhone(store, key, { source: 'other', app: 'other' }), null, 'another app: nothing saved');

  // A phone saved before the change under the machine key (a demo one, say):
  // still the plain start's; an app start downloads its own once.
  const old = SnapshotStore.memory();
  await old.save(key, { why: 'home', app: 'flowit', apps: ['minesweeper', 'flowit'] }, new Uint8Array(4));
  const o1 = await findPhone({ store: old, key, manifestUrl: manifest, base: null, fetch: f });
  eq([o1.key, !!o1.meta], [key, true], 'existing visitors: the phone under the machine key resumes a plain start');
  const o2 = await findPhone({ store: old, key, manifestUrl: manifest, base: app('minesweeper'), fallback: true, app: 'minesweeper', fetch: f });
  eq([o2.key, o2.found?.base], [`${key}-demo`, app('demo')], 'existing visitors: an app start downloads the demo phone once');

  // A cold boot asked for: nothing downloaded, the phone kept by its source.
  const c = await findPhone({ store: SnapshotStore.memory(), key, manifestUrl: manifest, base: app('flowit'), fallback: true, app: 'flowit', download: false, fetch: f });
  eq([c.key, c.found, c.missing], [`${key}-flowit`, undefined, undefined], 'cold boot: no lookup, the requested source');
  // Nothing on the server: cold boot, the reason given.
  const m = await findPhone({ store: SnapshotStore.memory(), key: 'd'.repeat(32), manifestUrl: manifest, base: app('flowit'), fallback: true, app: 'flowit', fetch: f });
  check(m.key === `${'d'.repeat(32)}-flowit` && /no prebuilt/.test(m.missing), `nothing published: ${JSON.stringify(m)}`);
  // A phone already kept for the serving folder (its metadata without apps)
  // is resumed, never overwritten by a download.
  const kept = SnapshotStore.memory();
  await kept.save(`${key}-demo`, { why: 'request' }, new Uint8Array(4));
  const k = await findPhone({ store: kept, key, manifestUrl: manifest, base: app('minesweeper'), fallback: true, app: 'minesweeper', fetch: f });
  eq([k.key, !!k.meta, k.found], [`${key}-demo`, true, undefined], 'the demo phone kept here is not downloaded again');
});

test('the live demo\'s home screen: the demo phone, its apps behind the launcher (web/app/embed.mjs, ADR 0052 2026-12-03)', async () => {
  const manifest = 'https://r2.example/aosp/v1/manifest.json';
  const plan = (s) => launchPlan(new URLSearchParams(s));
  const req = (s, prebuilt = null) => prebuiltRequest(plan(s), prebuilt, manifest);
  const demo = prebuiltAppBase(manifest, DEMO_PHONE);
  eq(demo, 'https://r2.example/aosp/v1/apps/demo/', 'the demo phone\'s folder');
  eq(req('?embed=1&demo=1'), { prebuiltBase: demo, prebuiltFallback: true }, 'demo=1: the demo phone\'s folder, the plain one if it is missing');
  eq(req('?embed=1'), { prebuiltBase: null, prebuiltFallback: true }, 'plain embed (other sites): the plain phone, never the demo');
  eq(req('?embed=1&app=flowit&demo=1').prebuiltBase, prebuiltAppBase(manifest, 'flowit'), 'an app named: its own lookup');
  eq(req('?embed=1&app=minesweeper').prebuiltBase, prebuiltAppBase(manifest, 'minesweeper'), 'app= as before');
  eq(req('?demo=1', 'https://author.example/s/'), { prebuiltBase: 'https://author.example/s/', prebuiltFallback: false }, 'prebuilt= wins, no fallback outside an embed');
  eq(req('?embed=1', 'https://author.example/s/').prebuiltFallback, true, 'an embed always falls back');
  // Home pressed once after the restore only for demo=1 without an app.
  eq(homeAfterRestore({ demo: true, app: null, restored: true }), true, 'demo=1, restored: Home');
  eq(homeAfterRestore({ demo: true, app: null, restored: false }), false, 'a cold boot ends at the launcher anyway');
  eq(homeAfterRestore({ demo: true, app: 'flowit', restored: true }), false, 'an app named: brought forward instead');
  eq(homeAfterRestore({ demo: false, app: null, restored: true }), false, 'a plain phone is resumed as it was left');
  eq(homeAfterRestore({ demo: true, app: null, restored: true, front: 'launcher' }), false, 'saved at the launcher: no press, nothing changes on screen');
  eq(homeAfterRestore({ demo: true, app: null, restored: true, front: null }), true, 'an older demo phone (Flowit in front): Home pressed');
  // The safety once adb answers (live demo, 2026-12-04: Flowit stayed in front).
  const flowit = '  mCurrentFocus=Window{508a58c u0 com.bytehamster.flowitgame/com.bytehamster.flowitgame.Main}';
  const launcher = '  mCurrentFocus=Window{1642b2c u0 com.android.launcher3/com.android.launcher3.uioverrides.QuickstepLauncher}';
  eq([homeAgain({ demoHome: true, focus: flowit }), homeAgain({ demoHome: true, focus: launcher }), homeAgain({ demoHome: false, focus: flowit }), homeAgain({ demoHome: true, focus: '' })],
    [true, false, false, false], 'Home again only when the demo start is not at the launcher');
  const mainSrc = readFileSync(join(root, 'web/app/main.mjs'), 'utf8');
  check(/homeAgain\(\{ demoHome: true, focus: r\.stdout \}\)\) \{\s*vetroState\.homeAgain = true;\s*\$\('nav-home'\)\.click\(\);/.test(mainSrc), 'the page presses Home again after adb');
  // One saved demo phone for Home, Minesweeper and Flowit, in any order.
  const key = 'f'.repeat(32);
  const demoInfo = { format: PREBUILT_FORMAT, version: 1, key, size: 4, sha256: 'd', chunk: PREBUILT_CHUNK, chunks: ['x'], meta: { app: 'flowit', apps: ['minesweeper', 'flowit'] } };
  const plainInfo = { ...demoInfo, sha256: 'p', meta: {} };
  const files = new Map([[`https://r2.example/aosp/v1/snapshots/${key}.json`, plainInfo], [`${demo}snapshots/${key}.json`, demoInfo]]);
  for (const c of sharedPrebuiltInfos(demoInfo, DEMO_PHONE)) files.set(`${prebuiltAppBase(manifest, c.app)}snapshots/${key}.json`, c.info);
  const f = async (url) => (files.has(url) ? { ok: true, status: 200, json: async () => files.get(url) } : { ok: false, status: 404 });
  for (const order of [['?embed=1&demo=1', '?embed=1&app=flowit', '?embed=1&app=minesweeper', '?embed=1&demo=1'], ['?embed=1&app=minesweeper', '?embed=1&demo=1', '?embed=1&app=flowit']]) {
    const store = SnapshotStore.memory();
    const keys = [];
    let downloads = 0;
    for (const s of order) {
      const r = req(s);
      const phone = await findPhone({ store, key, manifestUrl: manifest, base: r.prebuiltBase, fallback: r.prebuiltFallback, app: plan(s).app, fetch: f });
      if (phone.found) {
        downloads++;
        check(phone.found.info.sha256 === 'd', `${s}: the demo phone downloaded`);
        await store.save(phone.key, { ...phone.found.info.meta, from: phone.found.base }, new Uint8Array(4));
      }
      keys.push(phone.key);
    }
    eq([new Set(keys).size, keys[0], downloads], [1, `${key}-demo`, 1], `${order.join(' → ')}: one saved demo phone, downloaded once`);
    const plain = await findPhone({ store, key, manifestUrl: manifest, ...{ base: req('?embed=1').prebuiltBase, fallback: true }, app: null, fetch: f });
    eq([plain.key, plain.found?.info.sha256], [key, 'p'], 'a plain embed afterwards: the plain phone, kept apart');
  }
  // The live page: Home preselected, the demo phone asked for, the snippet plain.
  const live = readFileSync(join(root, 'web/site/live/index.html'), 'utf8');
  check(/data-app="" aria-pressed="true"/.test(live) && !/data-app="[a-z]+" aria-pressed="true"/.test(live), 'live demo: Home screen preselected');
  check(/let app = '';/.test(live), 'live demo: the frame starts with Home');
  check(/'app\/\?embed=1' \+ \(app \? '&app=' \+ app : '&demo=1'\)/.test(live), 'live demo: the frame asks for the demo phone');
  check(/publicUrl = \(app\) => 'https:\/\/1vcian\.me\/Vetro\/app\/\?embed=1' \+ \(app \? '&app=' \+ app : ''\)/.test(live), 'live demo: the snippet stays plain');
});

test('saved phones: the worker keeps the machine key for the server and the storage key for OPFS (web/app/worker.mjs, ADR 0052 2026-12-03)', () => {
  const w = readFileSync(join(root, 'web/app/worker.mjs'), 'utf8');
  for (const call of ['loadMeta', 'openReader', 'downloadTarget', 'saveStream']) {
    const uses = [...w.matchAll(new RegExp(`store\\.${call}\\(([a-zA-Z]+)`, 'g'))].map((x) => x[1]);
    check(uses.length > 0 && uses.every((k) => k === 'phoneKey'), `store.${call} with the storage key: ${uses}`);
  }
  check(/saveJitHint\(store, phoneKey,/.test(w), 'the JIT hint saved with the storage key');
  check(/new BackgroundSave\(m, .*, phoneKey, meta\);/.test(w), 'the background save writes the storage key');
  check(/jitHintForRestore\(\{ store, key: phoneKey,/.test(w), 'the JIT hint kept next to the saved phone');
  check(/forgetRetired\(\{ store, keep: phoneKey,/.test(w), 'the running phone is never deleted');
  check(/post\(\{ type: 'snapshot-key', key: k\.key,/.test(w), 'tools get the machine key (publishing)');
  check(/prebuiltSnapUrl\(base, snapKey\)/.test(w) && /prebuiltBlocksUrl\(base, snapKey\)/.test(w) && /prebuiltJitUrl\([^;]*, snapKey\)/.test(w), 'the server\'s files by the machine key');
  check(/findPhone\(\{\s*store, key: snapKey,/.test(w), 'the lookup with the machine key');
});

test('a shared demo snapshot: the requested app is brought forward, the front one left alone (web/app/embed.mjs, ADR 0052)', async () => {
  // Restored from minesweeper+flowit with flowit in front; both installed.
  const fake = () => ({
    loaded: true,
    entries: new Map([['minesweeper', { name: 'Minesweeper' }], ['flowit', { name: 'Flowit' }]]),
    states: new Map([['minesweeper', { phase: 'installed' }], ['flowit', { phase: 'installed' }]]),
    calls: [],
    async install(id) { this.calls.push(`install ${id}`); return { phase: 'installed' }; },
    async open(id) { this.calls.push(`open ${id}`); return { component: 'x/y' }; },
  });
  const front = 'flowit';
  for (const [id, calls] of [['flowit', []], ['minesweeper', ['open minesweeper']]]) {
    const c = fake();
    eq(await appLauncher({ id, catalog: c, adbReady: () => true, progress: () => {}, isOpen: () => front === id })(), true, `${id}: ready`);
    eq(c.calls, calls, `${id}: ${calls.length ? 'opened (brought forward), not installed' : 'nothing done'}`);
  }
  // Brought forward, not started again: the page and the generator start
  // apps with the same intent.
  eq(openAppCommand('a.b/.Main'), "cmd activity start-activity -W -n 'a.b/.Main'", 'the open command (am start -W -n without the am script)');
  const worker = readFileSync(join(root, 'web/app/worker.mjs'), 'utf8');
  const tool = readFileSync(join(root, 'tools/aosp/prebuilt-chrome.mjs'), 'utf8');
  check(/adb\.shell\(openAppCommand\(component\)\)/.test(worker), 'the page opens apps with openAppCommand');
  check(/openAppCommand\(component\)/.test(tool) && !/am start -W -n/.test(tool), 'the snapshot generator too');
});

test('the embedded screen never scrolls the page around it (web/app/main.mjs, ADR 0052)', () => {
  // focus() on an element of an iframe scrolls the embedding page to it
  // (seen on the portfolio: the page jumped by ~2400 px when an app was
  // installed). Every focus of the screen passes preventScroll.
  const main = readFileSync(join(root, 'web/app/main.mjs'), 'utf8');
  const calls = main.match(/\bscreen\.focus\([^)]*\)/g) ?? [];
  check(calls.length > 0, 'the screen is focused somewhere');
  eq(calls.filter((c) => !c.includes('preventScroll: true')), [], 'screen.focus() without preventScroll');
});

test('browser check: notice instead of a silent failure (web/app/launch.mjs)', () => {
  check(WebAssembly.validate(SIMD_PROBE), 'the SIMD probe validates in V8');
  check(WebAssembly.validate(TAIL_CALL_PROBE), 'the tail call probe validates in V8');
  const node = probeBrowser();
  check(node.wasm && node.simd && node.tailCall && node.bigint, `Node's V8: ${JSON.stringify(node)}`);
  const chrome = { wasm: true, simd: true, tailCall: true, worker: true, bigint: true, opfs: true, memoryGB: 8, brands: ['Not.A/Brand', 'Chromium', 'Google Chrome'], mobile: false };
  eq(browserIssues(chrome), [], 'desktop Chrome with 8 GB: nothing to say');
  eq(browserIssues({ ...chrome, brands: ['Microsoft Edge', 'Chromium'] }), [], 'desktop Edge');
  eq(browserIssues({ ...chrome, memoryGB: null }), [], 'memory unknown: no warning');
  const ids = (b, os) => browserIssues(b, os).map((i) => `${i.id}${i.fatal ? '!' : ''}`);
  eq(ids({ ...chrome, simd: false }), ['simd!'], 'no SIMD: cannot run');
  // The JIT's regions chain with tail calls (ADR 0049).
  eq(ids({ ...chrome, tailCall: false }), ['tailcall!'], 'no tail calls: cannot run');
  eq(ids({ ...chrome, simd: false, tailCall: false }), ['simd!'], 'one reason at a time');
  check(browserIssues({ ...chrome, tailCall: false })[0].text.includes('tail calls'), 'the notice names the missing feature');
  const noTail = probeBrowser({ WebAssembly: { instantiate() {}, validate: (b) => b !== TAIL_CALL_PROBE }, navigator: {} });
  eq([noTail.simd, noTail.tailCall], [true, false], 'probe of an engine with SIMD and without tail calls');
  eq(ids({ ...chrome, wasm: false, simd: false }), ['wasm!'], 'no WebAssembly at all');
  eq(ids({ ...chrome, worker: false, bigint: false }), ['worker!', 'bigint!'], 'no Workers, no BigInt64Array');
  eq(ids({ ...chrome, brands: null }), ['browser'], 'Safari or another non-Chromium desktop browser (no userAgentData): a warning');
  eq(ids({ ...chrome, brands: null, firefox: true }), [], 'desktop Firefox: tested, no warning (ADR 0101, amendment of 2026-12-20)');
  eq(browserIssues({ ...chrome, brands: null })[0].text, 'Vetro is made for desktop Chrome and Edge, and also runs in Firefox. If it does not start or is very slow in this browser, you can try Vetro Connect on your computer.', 'the warning names the browsers Vetro is made for, Firefox, and Vetro Connect');
  check(!browserIssues({ ...chrome, brands: null })[0].fatal, 'the browser notice is a warning');
  eq(ids({ ...chrome, mobile: true }), ['mobile'], 'a phone: a warning');
  eq(ids({ ...chrome, opfs: false }), ['opfs'], 'no OPFS: nothing is saved');
  eq(ids({ ...chrome, memoryGB: 4 }), ['memory'], 'the phone with 4 GB');
  eq(ids({ ...chrome, memoryGB: 4 }, 'linux'), [], 'the Linux demo with 4 GB');
  eq(ids({ ...chrome, memoryGB: MEMORY_GB.linux / 2 }, 'linux'), ['memory'], 'the Linux demo with 1 GB');
  check(browserIssues({ ...chrome, simd: false })[0].text.includes('Chrome or Edge'), 'the notice says what to use');
  // A stand-in for a browser without SIMD and without userAgentData.
  const old = probeBrowser({ WebAssembly: { instantiate() {}, validate: () => false }, navigator: { userAgent: 'Mozilla/5.0 (iPhone)' } });
  eq([old.simd, old.tailCall, old.worker, old.opfs, old.memoryGB, old.brands, old.mobile], [false, false, false, false, null, null, true], 'probe of an old phone browser');
  // Without userAgentData (not a secure context) the UA string tells Chromium from the others.
  const ua = (userAgent) => probeBrowser({ navigator: { userAgent } }).brands;
  eq(ua('Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36 Edg/140.0.0.0'), ['Chromium'], 'Edge by its UA');
  eq(ua('Mozilla/5.0 (X11; Linux x86_64; rv:140.0) Gecko/20100101 Firefox/140.0'), null, 'Firefox by its UA');
  eq(ua('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15'), null, 'Safari by its UA');
  // Every mobile/tablet row of docs/user/troubleshooting.md (B10): iPad
  // desktop-class Safari (touch points on Macintosh) and Android tablets
  // (`userAgentData.mobile === false`, still Android in UA).
  const full = { WebAssembly: { instantiate() {}, validate: () => true }, Worker() {}, BigInt64Array };
  const probe = (nav) => probeBrowser({ ...full, navigator: { storage: { getDirectory() {} }, deviceMemory: 8, ...nav } });
  const SAFARI_MAC = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15';
  eq(ids(probe({ userAgent: SAFARI_MAC, maxTouchPoints: 5 })), ['mobile'], 'iPad desktop-class Safari: mobile warning');
  eq(ids(probe({ userAgent: SAFARI_MAC, maxTouchPoints: 0 })), ['browser'], 'Mac Safari: browser warning');
  check(browserIssues(probe({ userAgent: SAFARI_MAC, maxTouchPoints: 0 }))[0].text.startsWith('Vetro is made for desktop Chrome and Edge, and also runs in Firefox.'), 'Mac Safari: the new sentence');
  eq(ids(probe({ userAgent: 'Mozilla/5.0 (Android 15; Mobile; rv:140.0) Gecko/140.0 Firefox/140.0', maxTouchPoints: 5 })), ['mobile'], 'Firefox on an Android phone: mobile warning');
  eq(ids(probe({ userAgent: 'Mozilla/5.0 (Android 15; Tablet; rv:140.0) Gecko/140.0 Firefox/140.0', maxTouchPoints: 5 })), ['mobile'], 'Firefox on an Android tablet: mobile warning');
  eq(ids(probe({ userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) FxiOS/140.0 Mobile/15E148 Safari/605.1.15', maxTouchPoints: 5 })), ['mobile'], 'Firefox on an iPhone: mobile warning');
  eq(ids(probe({ userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:140.0) Gecko/20100101 Firefox/140.0', maxTouchPoints: 0 })), [], 'Mac Firefox: no browser warning');
  eq(ids(probe({ userAgent: 'Mozilla/5.0 (Linux; Android 15; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Mobile Safari/537.36', userAgentData: { brands: [{ brand: 'Google Chrome' }], mobile: true } })), ['mobile'], 'Android phone Chrome: mobile warning');
  eq(ids(probe({ userAgent: 'Mozilla/5.0 (Linux; Android 15; Pixel Tablet) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36', userAgentData: { brands: [{ brand: 'Google Chrome' }], mobile: false } })), ['mobile'], 'Android tablet Chrome (userAgentData.mobile=false): mobile warning');
  eq(ids(probe({ userAgent: 'Mozilla/5.0 (X11; Linux x86_64; rv:140.0) Gecko/20100101 Firefox/140.0', maxTouchPoints: 0 })), [], 'desktop Firefox: no browser warning (ADR 0101, amendment of 2026-12-20)');

  // The default page: no setup form, the developer panels behind a closed Tools toggle.
  const html = readFileSync(join(root, 'web/app/index.html'), 'utf8');
  check(/<form id="setup" hidden>/.test(html), 'the setup form is hidden until ?advanced=1');
  check(/<details id="tools">/.test(html), 'Tools: a toggle, closed by default');
  const tools = html.slice(html.indexOf('<details id="tools">'), html.indexOf('</details>\n  </main>'));
  for (const id of ['analysis-box', 'files-box', 'android-dev', 'forget', 'save', 'adb-shell']) check(tools.includes(`id="${id}"`), `#${id} under Tools`);
  const form = html.slice(html.indexOf('<form id="setup"'), html.indexOf('</form>'));
  check(!form.includes('id="forget"'), '"Delete saved data" only under Tools');
  for (const id of ['power', 'catalog-box', 'apk-drop', 'progress-text', 'unsupported']) check(html.includes(`id="${id}"`) && !tools.includes(`id="${id}"`), `#${id} outside Tools`);
});

test('device profiles: starters, boot parameters, adb commands, rejections (ADR 0035)', () => {
  const load = (id) => parseProfile(readFileSync(join(root, 'web/app/profiles', `${id}.json`), 'utf8'));
  // The same strings as the Rust twin (vetro_machine::profile tests, EXPECTED).
  const expected = {
    light: 'androidboot.lcd_density=180',
    default: '',
    phone: 'androidboot.lcd_density=320 androidboot.serialno=VETROPHONE01 androidboot.hardware.sku=phone',
    'phone-light': 'androidboot.serialno=VETROPHONE01 androidboot.hardware.sku=phone',
    'small-phone': 'androidboot.serialno=VETROSMALL01 androidboot.hardware.sku=small-phone',
    tablet: 'androidboot.lcd_density=213 androidboot.serialno=VETROTABLET1 androidboot.hardware.sku=tablet',
    'tablet-light': 'androidboot.lcd_density=160 androidboot.serialno=VETROTABLET1 androidboot.hardware.sku=tablet',
  };
  eq(STARTER_PROFILES, Object.keys(expected), 'starter list');
  eq(DEFAULT_PROFILE, 'tablet-light', 'the app\'s default profile (native sw600dp tablet)');
  const light = load('light');
  eq(profileMachine(light), { ...ANDROID_MACHINE, width: 960, height: 600 }, 'light machine');
  eq(profileAdbCommands(light), [], 'light adb commands');
  for (const id of STARTER_PROFILES) {
    const p = load(id);
    eq(p.id, id, `${id}: id`);
    eq(profileAndroidParams(p), expected[id], `${id}: androidboot parameters`);
    eq(profileBootParams(p), [ANDROID_PARAMS, expected[id]].filter(Boolean).join(' '), `${id}: bootloader parameters`);
  }
  // The default profile keeps the prebuilt snapshot's key (ADR 0031): same machine, same parameters, no adb commands.
  const def = load('default');
  eq(profileMachine(def), ANDROID_MACHINE, 'default machine');
  eq(profileBootParams(def), ANDROID_PARAMS, 'default parameters');
  eq(profileAdbCommands(def), [], 'default adb commands');
  const phone = load('phone');
  eq(profileMachine(phone), { ...ANDROID_MACHINE, ramMiB: 2048, width: 720, height: 1280 }, 'phone machine');
  eq(profileAdbCommands(phone), ['cmd alarm set-timezone UTC', "settings put global device_name 'Vetro Phone'"], 'phone adb commands');
  eq(profileMachine(load('small-phone')).ramMiB, 1536, 'small phone RAM');
  eq(profileMachine(load('phone-light')), { ...ANDROID_MACHINE, width: 540, height: 960 }, 'light phone machine (ADR 0052)');
  eq(profileAdbCommands(load('phone-light')), profileAdbCommands(phone), 'light phone: the phone\'s identity');
  const tlight = load('tablet-light');
  eq(profileMachine(tlight), { ...ANDROID_MACHINE, width: 960, height: 600 }, 'tablet-light machine: 960x600');
  eq(systemNavBar(tlight.screen.width, tlight.screen.height, tlight.screen.density, 0), true, 'tablet-light at 160 dpi is native sw600dp (rotation 0)');
  eq(systemNavBar(tlight.screen.width, tlight.screen.height, tlight.screen.density, 1), true, 'tablet-light at 160 dpi is native sw600dp (rotation 1)');
  eq(formProfile('phone'), 'phone-light', '?form=phone selects phone-light');
  eq(formProfile('tablet', 'tablet-light'), 'tablet-light', '?form=tablet selects tablet default');
  eq(formProfile('unknown'), null, 'unknown ?form= ignored');
  eq(launchPlan('?embed=1&form=tablet').profile, DEFAULT_PROFILE, 'embed ?form=tablet overrides phone-light default');
  eq(launchPlan('?embed=1&form=tablet&profile=phone-light').profile, 'phone-light', 'explicit ?profile= overrides ?form=');
  eq(formSwitchHref('?cpus=4&profile=phone-light', 'light', 'light'), '?cpus=4', 'switching back to default drops profile= and keeps cpus=');
  eq(formSwitchHref('?cpus=4', 'phone-light', 'light'), '?cpus=4&profile=phone-light', 'switching to phone adds profile=phone-light');
  eq(formSwitchHref('?form=phone', 'light', 'light'), './', 'clearing only form= gives clean ./');
  // What the guest reports, read back.
  const report = parseProfileReport('size=720x1280\ndensity=320\nserial=VETROPHONE01\nsku=phone\ntimezone=UTC\ndeviceName=Vetro Phone\n');
  eq(profileMismatches(phone, report), [], 'matching report');
  eq(profileMismatches(phone, { ...report, size: '1280x800' }), ['size: "1280x800" instead of "720x1280"'], 'wrong size');
  check(PROFILE_REPORT.includes('wm size') && PROFILE_REPORT.includes('ro.sf.lcd_density'), 'report command');
  // Defaults, locale and time zone.
  const minimal = { vetroProfile: 1, id: 'x', name: 'X', screen: { width: 720, height: 1280, density: 320 }, ramMiB: 2048 };
  const m = parseProfile(JSON.stringify(minimal));
  eq([m.locale, m.timezone, m.device], ['en-US', null, { name: null, serial: 'VETRO00001', sku: null }], 'image defaults');
  eq(profileAndroidParams(m), 'androidboot.lcd_density=320', 'only the density');
  eq(profileAdbCommands(parseProfile({ ...minimal, locale: 'it-IT', timezone: 'Europe/Rome' })),
    ['cmd alarm set-timezone Europe/Rome', 'su 0 setprop persist.sys.locale it-IT'], 'locale and time zone');
  for (const ok of ['en', 'en-US', 'zh-Hant-TW', 'es-419', 'sr-Latn']) parseProfile({ ...minimal, locale: ok });
  for (const ok of ['UTC', 'Europe/Rome', 'America/Argentina/Buenos_Aires', 'Etc/GMT+3']) parseProfile({ ...minimal, timezone: ok });
  // Rejections: the field of the error (the same cases as the Rust tests).
  const error = (x) => {
    try {
      parseProfile(x);
    } catch (e) {
      check(e instanceof ProfileError, `not a ProfileError: ${e}`);
      return e;
    }
    return { field: 'accepted', message: '' };
  };
  const field = (x) => error(x).field;
  const v2 = error({ ...minimal, vetroProfile: 2 });
  eq(v2.field, 'vetroProfile', 'newer version');
  check(/needs a newer Vetro/.test(v2.message), `newer version message: ${v2.message}`);
  const { vetroProfile, ...noVersion } = minimal;
  check(vetroProfile === 1, 'minimal version');
  const cases = [
    ['[1]', '(file)'], ['{', '(file)'], [noVersion, 'vetroProfile'], [{ ...minimal, vetroProfile: '1' }, 'vetroProfile'], [{ ...minimal, vetroProfile: 0 }, 'vetroProfile'],
    [{ ...minimal, colour: 1 }, 'colour'], [{ ...minimal, screen: { ...minimal.screen, dpi: 1 } }, 'screen.dpi'],
    [{ ...minimal, id: 'Phone' }, 'id'], [{ ...minimal, id: undefined }, 'id'], [{ ...minimal, name: "it's" }, 'name'],
    [{ ...minimal, screen: { ...minimal.screen, width: 721 } }, 'screen.width'], [{ ...minimal, screen: { ...minimal.screen, width: 100 } }, 'screen.width'],
    [{ ...minimal, screen: { ...minimal.screen, height: 1280.5 } }, 'screen.height'], [{ ...minimal, screen: { width: 720, density: 320 } }, 'screen.height'],
    [{ ...minimal, screen: { ...minimal.screen, density: 1000 } }, 'screen.density'],
    [{ ...minimal, ramMiB: 2000 }, 'ramMiB'], [{ ...minimal, ramMiB: 8192 }, 'ramMiB'], [{ ...minimal, ramMiB: '2048' }, 'ramMiB'],
    [{ ...minimal, locale: 'english' }, 'locale'], [{ ...minimal, timezone: 'Rome' }, 'timezone'], [{ ...minimal, timezone: 'Europe/Rome; reboot' }, 'timezone'],
    [{ ...minimal, device: { serial: 'VETRO 1' } }, 'device.serial'], [{ ...minimal, device: { sku: 'a b' } }, 'device.sku'],
    [{ ...minimal, device: { name: '$(reboot)' } }, 'device.name'], [{ ...minimal, device: { model: 'x' } }, 'device.model'],
  ];
  for (const [x, f] of cases) eq(field(typeof x === 'string' ? x : JSON.stringify(x)), f, `rejected ${typeof x === 'string' ? x : JSON.stringify(x)}`);
  eq(profileUrl('phone', 'https://example.org/app/'), 'https://example.org/app/profiles/phone.json', 'starter URL');
});

test('user guide Markdown (tools/pages/markdown.mjs)', () => {
  eq(inline('**bold**, _it_, *em*, `a<b>` and [x](phone.md#touch) ![alt](images/a.jpg) snake_case_name'),
    '<strong>bold</strong>, <em>it</em>, <em>em</em>, <code>a&lt;b&gt;</code> and <a href="phone.html#touch">x</a> <img src="images/a.jpg" alt="alt" loading="lazy"> snake_case_name', 'inline');
  eq([linkTarget('README.md'), linkTarget('faq.md#memory'), linkTarget('https://x.org/a.md'), linkTarget('#top'), linkTarget('../x/README.md#a')],
    ['index.html', 'faq.html#memory', 'https://x.org/a.md', '#top', '../x/index.html#a'], 'link targets');
  eq(slug("What's in the browser? (OPFS)"), 'whats-in-the-browser-opfs', 'slug');
  const md = [
    '# Getting started', '', 'One line', 'and two.', '', '## A `code` heading', '',
    '- one', '- two', '  continued', '  - nested', '- three', '', '1. first', '2. second', '',
    '> **Note:** quoted', '', '| a | b |', '|---|---|', '| 1 | `x|` |', '', '```sh', 'echo <hi>', '```', '', '---',
  ].join('\n');
  const { html, title } = markdownToHtml(md);
  eq(title, 'Getting started', 'title');
  eq(html.split('\n'), [
    '<h1 id="getting-started">Getting started</h1>',
    '<p>One line and two.</p>',
    '<h2 id="a-code-heading">A <code>code</code> heading</h2>',
    '<ul><li>one</li><li>two continued<ul><li>nested</li></ul></li><li>three</li></ul>',
    '<ol><li>first</li><li>second</li></ol>',
    '<blockquote><p><strong>Note:</strong> quoted</p></blockquote>',
    '<div class="table"><table><thead><tr><th>a</th><th>b</th></tr></thead><tbody><tr><td>1</td><td><code>x|</code></td></tr></tbody></table></div>',
    '<pre><code class="language-sh">echo &lt;hi&gt;</code></pre>',
    '<hr>',
  ], 'blocks');
  // Every page of the guide converts, and every relative link points at a page or image that exists.
  const dir = join(root, 'docs/user');
  const pages = readdirSync(dir).filter((f) => f.endsWith('.md'));
  check(pages.includes('README.md') && pages.length >= 10, `docs/user: ${pages}`);
  const guide = new Map(pages.map((f) => [linkTarget(f), markdownToHtml(readFileSync(join(dir, f), 'utf8'))]));
  const ids = (name) => new Set([...guide.get(name).html.matchAll(/ id="([^"]+)"/g)].map((m) => m[1]));
  for (const [name, { html: h, title: t }] of guide) {
    check(t, `${name}: no level-1 heading`);
    for (const [, href, anchor] of h.matchAll(/(?:href|src)="([^"#]*)(?:#([^"]*))?"/g)) {
      if (/^[a-z]+:/.test(href) || href.startsWith('../')) continue;
      const target = href || name;
      check(guide.has(target) || existsSync(join(dir, target)), `${name}: broken link ${href}`);
      if (anchor) check(ids(target).has(anchor), `${name}: no #${anchor} in ${target}`);
    }
  }
  // Every page is one click from the guide's index.
  const index = guide.get('index.html').html;
  for (const name of guide.keys()) {
    if (name !== 'index.html') check(index.includes(`href="${name}"`), `docs/user/README.md does not link ${name}`);
  }
});

test('image-release.mjs --guide writes the guide\'s table from the release: the same table the guide has (tools/release/lib.mjs)', () => {
  const md = readFileSync(join(root, 'docs/user/speed-and-cores.md'), 'utf8');
  const data = JSON.parse(readFileSync(join(root, 'web/site/downloads/data.json'), 'utf8'));
  const table = guideTable({ phones: data.image.phones });
  eq(withGuideTable(md, table), md, 'regenerated from data.json: unchanged');
  const older = guideTable({ phones: [{ profile: 'light', cores: 1 }, { profile: 'light', cores: 2 }, { profile: 'phone-light', cores: 1, variant: 'demo' }] });
  eq(older, '| Profile | 1 core | 2 cores |\n|---|---|---|\n| `light` (the default, 960 x 600) | yes | yes |\n| The demo phone (`phone-light` with Minesweeper and Flowit running, `demo=1`) | yes | no |', 'a release of several core counts');
  check(withGuideTable(md, older).includes('| 1 core | 2 cores |') && withGuideTable(md, older).split('## Which ready-made phones exist')[0] === md.split('## Which ready-made phones exist')[0], 'only the table changes');
});

test('the guide\'s ready-made phones are the published ones (docs/user/speed-and-cores.md, web/site/downloads/data.json)', () => {
  // The table "Which ready-made phones exist": one row per profile (and the
  // demo phone), "yes"/"no" per core count. It must say exactly what the
  // image release lists, and its 4-core profiles are the app's
  // PREBUILT_PROFILES (what the page promises a ready-made phone for).
  const md = readFileSync(join(root, 'docs/user/speed-and-cores.md'), 'utf8');
  const section = md.slice(md.indexOf('## Which ready-made phones exist'), md.indexOf('## One core or more'));
  const lines = section.split('\n').filter((l) => l.startsWith('|'));
  const cores = lines[0].split('|').slice(2, -1).map((c) => Number.parseInt(c, 10));
  check(cores.length && cores.every(Number.isInteger), `core columns: ${lines[0]}`);
  const documented = new Set();
  for (const row of lines.slice(2)) {
    const cells = row.split('|').slice(1, -1).map((c) => c.trim());
    const id = /demo phone/i.test(cells[0]) ? 'phone-light+demo' : /^`([a-z-]+)`/.exec(cells[0])?.[1];
    check(id, `row without a profile: ${row}`);
    cells.slice(1).forEach((c, i) => {
      check(c === 'yes' || c === 'no', `${id}: "${c}"`);
      if (c === 'yes') documented.add(`${id}/${cores[i]}`);
    });
  }
  const data = JSON.parse(readFileSync(join(root, 'web/site/downloads/data.json'), 'utf8'));
  const published = new Set(data.image.phones.map((p) => `${p.profile}${p.variant ? `+${p.variant}` : ''}/${p.cores}`));
  eq([...documented].sort(), [...published].sort(), 'ready-made phones in the guide against the release');
  // ADR 0074: every ready-made phone is the 4-core machine's.
  eq(PREBUILT_PROFILES.slice().sort(), [...documented].filter((k) => k.endsWith(`/${ANDROID_CORES}`) && !k.includes('+')).map((k) => k.split('/')[0]).sort(), 'the profiles against PREBUILT_PROFILES');
});

test('APK: ZIP and binary manifest (testdata/tocco-manifest.axml)', async () => {
  const axml = new Uint8Array(readFileSync(join(root, 'tests/web/testdata/tocco-manifest.axml')));
  const els = parseAxml(axml);
  eq(els[0].name, 'manifest', 'first element');
  eq(els[0].attrs.package, 'it.vetro.tocco', 'package');
  // A ZIP with the manifest compressed (deflate) and an uncompressed file.
  const deflated = new Uint8Array(await new Response(new Blob([axml]).stream().pipeThrough(new CompressionStream('deflate-raw'))).arrayBuffer());
  const zip = makeZip([['classes.dex', new TextEncoder().encode('dex\n035'), 0], ['AndroidManifest.xml', deflated, 8, axml.length]]);
  eq([...zipEntries(zip).keys()], ['classes.dex', 'AndroidManifest.xml'], 'ZIP files');
  eq(await apkInfo(zip), { package: 'it.vetro.tocco', versionName: '1.0', versionCode: 1, label: 'Tocco', launcher: 'it.vetro.tocco.Main', minSdk: 21, targetSdk: 35, icon: null, abis: [] }, 'information');
  const withLib = makeZip([['AndroidManifest.xml', axml, 0], ['lib/arm64-v8a/libx.so', new Uint8Array(4), 0], ['lib/armeabi-v7a/libx.so', new Uint8Array(4), 0]]);
  eq((await apkInfo(withLib)).abis, ['arm64-v8a', 'armeabi-v7a'], 'native code ABIs');
  let threw = false;
  try {
    await apkInfo(new Uint8Array(100));
  } catch {
    threw = true;
  }
  check(threw, 'not a ZIP: rejected');
});

/** What `p` rejects with (or throws), or null if it resolves. */
async function rejection(f) {
  try {
    await f();
  } catch (e) {
    return e;
  }
  return null;
}

test('APK: what a crafted APK cannot make the parser do (ADR 0100, amendment of 2026-12-19)', async () => {
  const axml = new Uint8Array(readFileSync(join(root, 'tests/web/testdata/tocco-manifest.axml')));
  const refused = async (what, f, pattern) => {
    const e = await rejection(f);
    check(e instanceof ApkError && pattern.test(e.message), `${what}: ${e?.stack ?? 'not refused'}`);
    return e;
  };
  // A deflated manifest that expands past what it states: refused as soon
  // as the output passes the stated size, without holding the expansion
  // (the parser used to inflate everything first: 256 MiB from a 255 KB
  // APK, 854 MiB of memory in Node).
  const zeros = deflateRawSync(Buffer.alloc(64 * 2 ** 20), { level: 9 });
  const bomb = makeZip([['AndroidManifest.xml', new Uint8Array(zeros), 8, 1000]]);
  const rss0 = process.memoryUsage().rss;
  let peak = rss0;
  const sampler = setInterval(() => (peak = Math.max(peak, process.memoryUsage().rss)), 1);
  await refused('a manifest that expands past its size', () => apkInfo(bomb), /^the APK is damaged or incomplete \(AndroidManifest\.xml expands past the 1000 bytes it states\)$/);
  clearInterval(sampler);
  check(peak - rss0 < 32 * 2 ** 20, `a 64 MiB expansion held ${((peak - rss0) / 2 ** 20).toFixed(0)} MiB`);
  // A stated size past the cap: refused before inflating; a caller can raise the cap.
  const big = makeZip([['AndroidManifest.xml', new Uint8Array(zeros), 8, 64 * 2 ** 20 + 1]]);
  await refused('a manifest over the cap', () => apkInfo(big), /^the APK's AndroidManifest\.xml is too large to read \(64 MiB; the limit is 64 MiB\)$/);
  const e = zipEntries(big).get('AndroidManifest.xml');
  await refused('raised cap, wrong size', () => zipRead(big, e, { max: 2 ** 32 }), /is 67108864 bytes, not the 67108865 it states/);
  eq(ZIP_READ_MAX, 64 * 2 ** 20, 'the cap');
  // Shorter than stated, cut short, not deflate.
  const deflated = new Uint8Array(deflateRawSync(axml));
  await refused('shorter than stated', () => apkInfo(makeZip([['AndroidManifest.xml', deflated, 8, axml.length + 1]])), /AndroidManifest\.xml is 1876 bytes, not the 1877 it states/);
  await refused('not deflate', () => apkInfo(makeZip([['AndroidManifest.xml', new Uint8Array(64).fill(0xff), 8, 1876]])), /AndroidManifest\.xml does not decompress/);
  // Every prefix of a real APK is refused with a sentence, never a RangeError.
  const zip = makeZip([['classes.dex', new TextEncoder().encode('dex\n035'), 0], ['AndroidManifest.xml', deflated, 8, axml.length]]);
  for (let n = 0; n < zip.length; n += 7) {
    await refused(`the first ${n} bytes`, () => apkInfo(zip.subarray(0, n)), /^(not an APK, or an APK cut short: there is no ZIP directory at its end|the APK is damaged or incomplete \(.+\))$/);
  }
  await refused('a ZIP without a manifest', () => apkInfo(makeZip([['hello.txt', new Uint8Array(3), 0]])), /^not an APK: there is no AndroidManifest\.xml inside$/);
  await refused('a text manifest', () => apkInfo(makeZip([['AndroidManifest.xml', new TextEncoder().encode('<manifest package="a.b"/>'), 0]])), /^the APK's manifest is not binary XML/);
  // A package that is a number, an activity name that is a number: refused, or no launcher (no TypeError).
  const numeric = makeAxml(['manifest', { package: [0x10, 7] }]);
  await refused('a numeric package', () => apkInfo(makeZip([['AndroidManifest.xml', numeric, 0]])), /^the APK's manifest names no package$/);
  const launcherless = makeAxml(['manifest', { package: [0x03, 'a.b'] }, [['application', {}, [['activity', { name: [0x10, 5] }, [['intent-filter', {}, [['action', { name: [0x03, 'android.intent.action.MAIN'] }], ['category', { name: [0x03, 'android.intent.category.LAUNCHER'] }]]]]]]]]]);
  eq((await apkInfo(makeZip([['AndroidManifest.xml', launcherless, 0]]))).launcher, null, 'an activity whose name is a number: no launcher');
  // A string pool whose strings overlap: decoded once per string, it read
  // the pool over and over (2048 strings in 49 KB: 2.5 s and 1.9 GB; 8192 in
  // 98 KB: Node out of memory at 4 GB).
  await refused('overlapping strings', () => parseAxml(overlappingPoolAxml(64)), /a string pool's strings overlap/);
  // Shared offsets are not overlaps: one string, decoded once.
  // Attributes of size 0 outside their element: 65535 reads per 56 bytes.
  await refused('attributes outside their element', () => parseAxml(zeroSizeAttributesAxml(4)), /an element's attributes lie outside it/);
  // resources.arsc: a reference cycle is not followed round again, and a
  // chain that fans out is refused past RESOLVE_BUDGET (a cycle in 6
  // configurations: ten million values, 4.4 s, 1.5 GiB before).
  const cyc = parseArsc(cyclicArsc(3));
  const values = resolveResource(cyc, 0x7f010000);
  eq(values.length, 9, 'a cycle in 3 configurations: 3 x 3 values');
  check(values.every((v) => v.dataType === 1 && v.data === 0x7f010000), 'the reference back to the start is kept, not followed');
  const work = { configs: 0 };
  eq(resolveResource(parseArsc(chainArsc(2)), 0x7f010000, work).length, 2 ** 9, 'a chain of 9 in 2 configurations');
  eq(work.configs, 2 ** 10 - 2, 'configurations looked at');
  await refused('a chain that fans out', () => resolveResource(parseArsc(chainArsc(4)), 0x7f010000), new RegExp(`more than ${RESOLVE_BUDGET} values`));
});

test('a dropped APK the browser cannot read: said on the page, no unhandled rejection (web/app/main.mjs)', async () => {
  const main = readFileSync(join(root, 'web/app/main.mjs'), 'utf8');
  const from = main.indexOf('async function onApkFiles(files) {');
  const src = main.slice(from, main.indexOf('\n}\n', from) + 2);
  const status = { textContent: '' };
  const ctx = { androidState: { installs: [] }, $: () => status, installed: [], installApk: async (b, name) => ctx.installed.push(name) };
  const onApkFiles = runInNewContext(`(${src})`, ctx);
  const unreadable = { name: 'gone.apk', arrayBuffer: () => Promise.reject(new Error('the file was moved')) };
  await onApkFiles([unreadable]);
  eq([status.textContent, ctx.androidState.installs], ['gone.apk: the file could not be read (the file was moved)', [{ name: 'gone.apk', error: 'not read: the file was moved' }]], 'said, and recorded for the tests');
  await onApkFiles([{ name: 'ok.apk', arrayBuffer: async () => new ArrayBuffer(4) }]);
  eq(ctx.installed, ['ok.apk'], 'a readable file goes on to the install');
});

test('APK: resources.arsc and the icon (catalog tool, ADR 0033)', async () => {
  const arsc = exampleArsc();
  const table = parseArsc(arsc);
  eq(table.strings.length, 5, 'global strings');
  const icon = resolveResource(table, 0x7f010000).map((r) => [r.density, r.string]);
  eq(icon, [[160, 'res/mdpi.png'], [640, 'res/xxxhdpi.webp'], [0xfffe, 'res/anydpi.xml']], 'id 0x7f010000: dense, 16-bit offsets, anydpi');
  eq(resolveResource(table, 0x7f010001).map((r) => [r.density, r.string]), [[160, 'res/anydpi.xml'], [240, 'res/hdpi.png']], 'id 0x7f010001: missing in one config, sparse in another');
  eq(resolveResource(table, 0x7f020000).map((r) => r.string), ['res/mdpi.png', 'res/xxxhdpi.webp', 'res/anydpi.xml'], 'a reference is followed');
  eq(resolveResource(table, 0x7f020001).map((r) => r.string), ['res/compact.png'], 'compact entry (Android 14)');
  eq(resolveResource(table, 0x7f030000), [], 'unknown type');
  // The icon: the densest raster present in the ZIP, never the XML.
  // Recognised by content, not by name (shrunk APKs have no extensions).
  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const webp = new TextEncoder().encode('RIFF\x04\x00\x00\x00WEBP');
  const zip = makeZip([['resources.arsc', arsc, 0], ['res/mdpi.png', png, 0], ['res/xxxhdpi.webp', webp, 0], ['res/anydpi.xml', new Uint8Array(2), 0]]);
  const got = await apkIcon(zip, { icon: 0x7f010000 });
  eq([got.path, got.type, got.density, [...got.bytes]], ['res/xxxhdpi.webp', 'image/webp', 640, [...webp]], 'icon: highest density raster');
  const notImage = makeZip([['resources.arsc', arsc, 0], ['res/mdpi.png', png, 0], ['res/xxxhdpi.webp', new Uint8Array(12), 0]]);
  eq((await apkIcon(notImage, { icon: 0x7f010000 })).path, 'res/mdpi.png', 'icon: a file that is no image is skipped');
  const onlyMdpi = makeZip([['resources.arsc', arsc, 0], ['res/mdpi.png', png, 0]]);
  eq((await apkIcon(onlyMdpi, { icon: 0x7f010000 })).path, 'res/mdpi.png', 'icon: files missing from the ZIP are skipped');
  eq(await apkIcon(makeZip([['resources.arsc', arsc, 0]]), { icon: 0x7f010000 }), null, 'icon: no raster, null');
  eq(await apkIcon(zip, { icon: null }), null, 'icon: none in the manifest');
  // Adaptive icon (id 0x7f010001 = res/anydpi.xml, its raster res/hdpi.png
  // absent): a colour background and a raster foreground (0x7f010000) become an SVG.
  const adaptive = (bg) => makeAxml(['adaptive-icon', {}, [['background', { drawable: bg }], ['foreground', { drawable: [0x01, 0x7f010000] }]]]);
  eq(parseAxml(adaptive([0x1c, 0xff112233]))[2].attrs.drawable, 0x7f010000, 'binary XML builder');
  const zipA = (xml) => makeZip([['resources.arsc', arsc, 0], ['res/anydpi.xml', xml, 0], ['res/xxxhdpi.webp', webp, 0]]);
  const svg = await apkIcon(zipA(adaptive([0x1c, 0xff112233])), { icon: 0x7f010001 });
  const text = new TextDecoder().decode(svg.bytes);
  eq([svg.type, svg.path], ['image/svg+xml', 'res/anydpi.xml'], 'adaptive icon: an SVG');
  check(text.includes('fill="#112233"') && text.includes(`data:image/webp;base64,${btoa(String.fromCharCode(...webp))}`) && text.includes('viewBox="18 18 72 72"'), `adaptive icon SVG: ${text}`);
  // A foreground that is itself XML without a raster (a vector): no icon.
  const vector = makeAxml(['adaptive-icon', {}, [['foreground', { drawable: [0x01, 0x7f010001] }]]]);
  eq(await apkIcon(zipA(vector), { icon: 0x7f010001 }), null, 'adaptive icon with a vector foreground: null');
  const white = new TextDecoder().decode((await apkIcon(zipA(adaptive([0x01, 0x0106000b])), { icon: 0x7f010001 })).bytes);
  check(white.includes('fill="#ffffff"'), 'adaptive icon: a framework colour (android:color/white) as background');
});

/** A valid catalog entry (the fields of catalog/v1.json). */
const catalogEntry = (over = {}) => ({
  id: 'flowit', name: 'Flowit', package: 'com.bytehamster.flowitgame', version: '4.3', versionCode: 403, apk: 'apks/flowit/flowit-403.apk',
  size: 3135618, sha256: 'a'.repeat(64), license: 'GPL-3.0-only', source: 'https://f-droid.org/packages/com.bytehamster.flowitgame/',
  icon: 'icons/flowit-403.png', description: 'Block puzzle', minImage: 'android-15.0.0_r36', advanced: false, ...over,
});

test('catalog: parsing and validation (ADR 0033)', () => {
  const base = 'https://r2.example/catalog/v1.json';
  const e = parseEntry(catalogEntry(), base);
  eq([e.apk, e.icon, e.origin, e.advanced], ['https://r2.example/catalog/apks/flowit/flowit-403.apk', 'https://r2.example/catalog/icons/flowit-403.png', null, false], 'URLs resolved against the catalog');
  const bad = [
    [{ id: 'Flowit' }, 'id'], [{ package: 'flowit' }, 'package'], [{ size: 0 }, 'size'], [{ size: 1.5 }, 'size'], [{ sha256: 'xyz' }, 'sha256'],
    [{ license: 'GPL 3' }, 'license'], [{ source: 'http://x.example/' }, 'source'], [{ apk: 'ftp://x/a.apk' }, 'apk'], [{ minImage: '15' }, 'minImage'],
    [{ advanced: 'yes' }, 'advanced'], [{ name: '' }, 'name'], [{ description: undefined }, 'description'], [{ versionCode: '403' }, 'versionCode'],
  ];
  for (const [over, field] of bad) {
    let msg = null;
    try {
      parseEntry(catalogEntry(over), base);
    } catch (err) {
      msg = err.message;
    }
    check(msg?.includes(field), `bad ${field} not rejected (${msg})`);
  }
  eq(parseEntry(catalogEntry({ license: 'MIT OR Apache-2.0', icon: null, minImage: null, sha256: 'A'.repeat(64) }), base).sha256, 'a'.repeat(64), 'SPDX expression, no icon, sha256 lowercased');
  const apps = [catalogEntry(), catalogEntry({ id: 'x', sha256: '1' }), catalogEntry({ id: 'dup' }), catalogEntry({ id: 'two', package: 'org.example.two', advanced: true }), 7];
  const c = parseCatalog(JSON.stringify({ format: CATALOG_FORMAT, updated: '2026-09-27', apps, extra: 1 }), base);
  eq(c.apps.map((a) => a.id), ['flowit', 'two'], 'valid entries kept in order');
  eq(c.problems.length, 3, 'bad, duplicate and non-object entries named');
  for (const [json, what] of [[{ format: 2, apps: [] }, 'format'], [{ format: 1 }, 'app list'], ['null', 'not an object']]) {
    let threw = false;
    try {
      parseCatalog(typeof json === 'string' ? json : JSON.stringify(json), base);
    } catch {
      threw = true;
    }
    check(threw, `catalog without ${what} accepted`);
  }
});

test('catalog: removing an entry (tools/catalog/remove.mjs)', () => {
  const base = 'https://r2.example/catalog/v1.json';
  const jenny = catalogEntry({ id: 'jenny', package: 'com.example.jenny', apk: 'apks/jenny/jenny-16.apk', icon: 'icons/jenny-16.svg' });
  const mines = catalogEntry({ id: 'minesweeper', package: 'org.example.mines', apk: 'apks/minesweeper/m-100.apk', icon: 'icons/minesweeper-100.png' });
  const chromium = catalogEntry({ id: 'chromium', package: 'org.chromium.chrome', advanced: true, icon: null, apk: 'apks/chromium/c.apk' });
  const old = { format: CATALOG_FORMAT, apps: [jenny, catalogEntry(), mines, chromium], updated: '2026-11-30T18:44:48.820Z', extra: 'kept' };
  const copy = JSON.stringify(old);
  const { catalog, removed, orphans } = removeEntry(old, 'jenny', '2026-12-03T00:00:00.000Z');
  eq(JSON.stringify(old), copy, 'the input catalog is not changed');
  eq(removed, jenny, 'the removed entry');
  eq(catalog.apps.map((a) => a.id), ['flowit', 'minesweeper', 'chromium'], 'the other entries, in order');
  eq(JSON.stringify(catalog.apps), JSON.stringify([catalogEntry(), mines, chromium]), 'the other entries unchanged');
  eq([catalog.format, catalog.updated, catalog.extra], [CATALOG_FORMAT, '2026-12-03T00:00:00.000Z', 'kept'], 'format and unknown fields kept, updated set');
  eq(orphans, ['apks/jenny/jenny-16.apk', 'icons/jenny-16.svg'], 'APK and icon left behind');
  const c = parseCatalog(catalog, base);
  eq([c.apps.length, c.problems.length], [3, 0], 'the result passes the page parser');
  // An icon still named by another entry is not an orphan; an entry without an icon has only the APK.
  const shared = removeEntry({ format: 1, apps: [catalogEntry({ id: 'a', icon: 'icons/x.png' }), catalogEntry({ id: 'b', package: 'org.example.b', apk: 'apks/b/b.apk', icon: 'icons/x.png' })] }, 'a');
  eq(shared.orphans, ['apks/flowit/flowit-403.apk'], 'shared icon kept out of the orphans');
  eq(removeEntry(old, 'chromium').orphans, ['apks/chromium/c.apk'], 'no icon: only the APK');
  eq(removeEntry({ format: 1, apps: [catalogEntry()] }, 'flowit').catalog.apps, [], 'the last entry: an empty list');
  for (const [cat, what, msg] of [[old, 'nothing', 'no entry nothing'], [{ format: 1 }, 'x', 'no app list'], [{ format: 1, apps: [catalogEntry(), catalogEntry()] }, 'flowit', 'more than once']]) {
    let err = null;
    try {
      removeEntry(cat, what);
    } catch (e) {
      err = e.message;
    }
    check(err?.includes(msg), `removeEntry(${what}): ${err}`);
  }
});

test('catalog: minimum image version', () => {
  eq(imageRelease('android-15.0.0_r36-BP1A.250505.005.D1-bd09e2f'), [15, 0, 0, 36], 'release of an image version');
  eq(imageRelease('android-15.0.0_r36'), [15, 0, 0, 36], 'bare release');
  eq(imageRelease('local-build'), null, 'not a release');
  const img = 'android-15.0.0_r36-BP1A.250505.005.D1-bd09e2f';
  const mins = [null, 'android-15.0.0_r36', 'android-15.0.0_r35', 'android-14.0.0_r50', 'android-15.0.0_r37', 'android-15.1.0_r1', 'android-16.0.0_r1'];
  eq(mins.map((m) => imageSatisfies(m, img)), [true, true, true, true, false, false, false], 'comparison by release');
  eq([imageSatisfies('android-16.0.0_r1', null), imageSatisfies('android-16.0.0_r1', 'my-image')], [true, true], 'unknown image version: pm decides');
});

test('catalog: SHA-256 check and verified download', async () => {
  const apk = new TextEncoder().encode('PK\x03\x04 not really an APK, but bytes');
  const entry = { id: 't', apk: 'https://r2.example/t.apk', size: apk.length, sha256: createHash('sha256').update(apk).digest('hex') };
  await verifyApk(apk, entry);
  const fails = async (p, what, text) => {
    let msg = null;
    try {
      await p;
    } catch (err) {
      msg = err.message;
    }
    check(msg?.includes(text), `${what}: ${msg}`);
  };
  const other = apk.slice();
  other[5] ^= 1;
  await fails(verifyApk(other, entry), 'one byte changed', 'SHA-256');
  await fails(verifyApk(apk.subarray(1), entry), 'shorter', 'bytes instead of');
  // A fake fetch with a body in pieces.
  const fakeFetch = (body, status = 200) => async () => new Response(new ReadableStream({
    start(ctl) {
      for (let at = 0; at < body.length; at += 7) ctl.enqueue(body.slice(at, at + 7));
      ctl.close();
    },
  }), { status });
  const seen = [];
  const got = await downloadApk(entry, { fetch: fakeFetch(apk), onProgress: (p) => seen.push(p.loaded) });
  eq([...got], [...apk], 'downloaded bytes');
  check(seen[0] === 0 && seen.at(-1) === apk.length && seen.every((x, i) => i === 0 || x > seen[i - 1]), `progress: ${seen}`);
  await fails(downloadApk(entry, { fetch: fakeFetch(other) }), 'tampered download', 'SHA-256');
  await fails(downloadApk(entry, { fetch: fakeFetch(new Uint8Array(apk.length + 10)) }), 'longer download', 'longer');
  await fails(downloadApk(entry, { fetch: fakeFetch(apk.subarray(3)) }), 'truncated download', 'bytes instead of');
  await fails(downloadApk(entry, { fetch: fakeFetch(apk, 404) }), 'status 404', 'status 404');
});

test('catalog: install states and installed packages', () => {
  eq(STATES, ['absent', 'downloading', 'installing', 'installed', 'failed'], 'states');
  const e = { id: 'flowit', package: 'com.bytehamster.flowitgame', size: 1000, versionCode: 403 };
  let st = initialState();
  const step = (ev) => (st = nextState(st, ev, e));
  const same = (ev, what) => {
    const before = st;
    check(nextState(st, ev, e) === before, `${what}: state changed`);
  };
  same({ type: 'progress', loaded: 5 }, 'progress while absent');
  same({ type: 'installed' }, 'installed while absent');
  same({ type: 'failed', error: 'x' }, 'failure while absent');
  step({ type: 'download', total: 1000 });
  eq([st.phase, st.fraction], ['downloading', 0], 'download started');
  same({ type: 'download' }, 'second download while downloading');
  same({ type: 'packages', packages: new Map() }, 'package list while busy');
  step({ type: 'progress', loaded: 250 });
  eq([st.loaded, st.fraction], [250, 0.25], 'progress');
  step({ type: 'downloaded' });
  eq([st.phase, st.fraction], ['installing', null], 'verified: installing');
  step({ type: 'pushing', fraction: 0.5 });
  eq(st.fraction, 0.5, 'push progress');
  step({ type: 'installed', versionCode: 403 });
  eq([st.phase, st.installedCode], ['installed', 403], 'installed');
  step({ type: 'packages', packages: new Map() });
  eq(st.phase, 'absent', 'removed from the device: absent again');
  step({ type: 'download' });
  step({ type: 'failed', error: 'SHA-256 differs' });
  eq([st.phase, st.error], ['failed', 'SHA-256 differs'], 'failure while downloading');
  step({ type: 'packages', packages: new Map() });
  eq(st.phase, 'failed', 'a failure stays until retried');
  step({ type: 'download' });
  eq([st.phase, st.error], ['downloading', null], 'retry from failed');
  step({ type: 'downloaded' });
  step({ type: 'failed', error: 'INSTALL_FAILED' });
  eq(st.phase, 'failed', 'failure while installing');
  const pk = parsePackages('package:com.android.settings versionCode:35\npackage:com.bytehamster.flowitgame versionCode:402\r\npackage:org.old\nnoise\n');
  eq([...pk], [['com.android.settings', 35], ['com.bytehamster.flowitgame', 402], ['org.old', null]], 'pm list packages');
  st = nextState(initialState(), { type: 'packages', packages: pk }, e);
  eq([st.phase, st.outdated, st.installedCode], ['absent', true, 402], 'older version installed: Update');
  st = nextState(initialState(), { type: 'packages', packages: new Map([[e.package, 403]]) }, e);
  eq(st.phase, 'installed', 'same version installed');
  st = nextState(initialState(), { type: 'packages', packages: new Map([[e.package, null]]) }, e);
  eq(st.phase, 'installed', 'installed, version unknown');
  eq([sizeText(900), sizeText(1_468_006), sizeText(75_509_560), sizeText(381_736_755)], ['1 KiB', '1.4 MiB', '72 MiB', '364 MiB'], 'sizes');
});

test('adb setup mark: a restored guest that had the setup skips it (web/node/android.mjs)', () => {
  const a = setupMark(['svc power stayon true', 'settings put global x 1']);
  check(/^[0-9a-f]{8}$/.test(a), `mark ${a}`);
  eq(setupMark(['svc power stayon true', 'settings put global x 1']), a, 'the same setup, the same mark');
  check(setupMark(['svc power stayon true', 'settings put global x 0']) !== a, 'a changed setting runs the setup again');
  check(setupMark(['svc power stayon true; settings put global x 1']) !== a, 'the commands, not only their text, count');
  check(setupMark([ANDROID_GRAPHICS.light]) !== setupMark([ANDROID_GRAPHICS.full]), 'graphics light and full differ');
  check(SETUP_PROP.startsWith('debug.'), 'a property adb\'s shell may set');
});

test('adb setup: the page and the prebuilt snapshot run the same commands (ADR 0062)', () => {
  const light = profileAdbCommands(parseProfile(readFileSync(join(root, 'web/app/profiles/light.json'), 'utf8')));
  eq(adbSetupCommands('light', light), [ANDROID_WAKE, ANDROID_GRAPHICS.light, ...light], 'wake, graphics, the profile\'s commands');
  eq(adbSetupCommands(undefined, light), adbSetupCommands('light', light), 'light graphics by default (the prebuilt\'s)');
  eq(adbSetupCommands('nonsense'), [ANDROID_WAKE, ANDROID_GRAPHICS.light], 'an unknown mode is light');
  check(setupMark(adbSetupCommands('full', light)) !== setupMark(adbSetupCommands('light', light)), 'full graphics: another mark');
});

test('guest tuning: no compaction of cached apps, once per guest, outside the setup mark (ADR 0070)', () => {
  check(ANDROID_TUNING.includes('device_config put activity_manager use_compaction false'), 'compaction of cached apps off');
  const cmd = tuningCommand();
  check(cmd.includes(`getprop ${TUNING_PROP}`) && cmd.includes(`setprop ${TUNING_PROP} ${setupMark(ANDROID_TUNING)}`), 'guarded by its own mark');
  check(cmd.indexOf('use_compaction false') < cmd.indexOf('setprop'), 'the mark after the settings');
  check(tuningCommand(['x']) !== cmd, 'a changed tuning runs again');
  check(TUNING_PROP.startsWith('debug.') && TUNING_PROP !== SETUP_PROP, 'its own property, one adb\'s shell may set');
  const light = profileAdbCommands(parseProfile(readFileSync(join(root, 'web/app/profiles/light.json'), 'utf8')));
  check(!adbSetupCommands('light', light).some((c) => c.includes('use_compaction')), 'the setup and its mark unchanged (no rerun after a prebuilt restore)');
  // The page runs it after every adb connection, the prebuilt tool before its snapshot.
  check(readFileSync(join(root, 'web/app/worker.mjs'), 'utf8').includes('tuning: tuningCommand() })'), 'the page applies it');
  check(readFileSync(join(root, 'tools/aosp/prebuilt-snapshot.mjs'), 'utf8').includes('tuningCommand()'), 'the prebuilt tool applies it');
});

test('guest tuning: the WebView\'s background downloads off (ADR 0075)', () => {
  eq(WEBVIEW_BACKGROUND, ['org.chromium.android_webview.services.AwVariationsSeedFetcher', 'org.chromium.android_webview.nonembedded.AwComponentUpdateService'], 'variations seed and component updater');
  for (const c of WEBVIEW_BACKGROUND) {
    check(ANDROID_TUNING.some((t) => t.startsWith('pm disable ') && t.includes(`com.android.webview/${c}`)), `${c} disabled`);
  }
  const cmd = tuningCommand();
  check(cmd.indexOf('AwComponentUpdateService') < cmd.indexOf(`setprop ${TUNING_PROP}`), 'before the mark (set only once they are applied)');
  check(!ANDROID_TUNING.some((t) => /rkpd|statementservice/.test(t)), 'key provisioning and app-link verification stay (apps see them)');
});

test('wheel scrolling on a touchscreen guest: a drag, never a tap (web/app/wheel.mjs)', () => {
  // A trackpad's first events (a pixel or two on a 680-pixel screen) do not
  // put the contact down: down and up within Android's touch slop is a tap
  // on whatever is under the pointer.
  check(!wheelBeginsDrag(0, 2 / 680), 'a 2-pixel trackpad motion is not a drag');
  check(!wheelBeginsDrag(0, 8 / 680), 'nor are 8 pixels');
  check(wheelBeginsDrag(0, 100 / 680), 'a 100-pixel wheel tick is');
  check(wheelBeginsDrag(WHEEL_START * 0.8, WHEEL_START * 0.8), 'diagonal motion adds up');
  // Above the slop: 1.3 % of the screen is 8 dp at 240 dpi on 960 pixels.
  check(WHEEL_START > 0.013, `start threshold ${WHEEL_START}`);
  eq([wheelScale(0, 680), wheelScale(1, 680), wheelScale(2, 680)], [1, 16, 680], 'pixels, lines, pages');
  // The contact reaches its target exactly, in bounded steps, so the drag ends.
  for (const [from, to] of [[0.1, 0.3], [0.7, 0.1], [0.3333, 0.3334], [0.9, 0.9]]) {
    let x = from;
    let n = 0;
    while (x !== to && n < 1000) {
      const next = stepToward(x, to);
      check(Math.abs(next - x) <= WHEEL_STEP + 1e-12, 'a bounded step');
      x = next;
      n++;
    }
    check(x === to && n <= Math.ceil(Math.abs(to - from) / WHEEL_STEP) + 1, `from ${from} to ${to}: ${n} steps, at ${x}`);
  }
});

test('wheel scrolling: the contact\'s life (wheelDrag, shared with Vetro Connect\'s local Android)', () => {
  // A fake clock: frames run when the test says.
  let t = 1000;
  let frames = [];
  const clock = { now: () => t, frame: (f) => frames.push(f), cancel: () => { frames = []; } };
  const tick = (ms = 16) => {
    t += ms;
    const run = frames;
    frames = [];
    for (const f of run) f(t);
  };
  const log = [];
  let free = true;
  const drag = wheelDrag({
    down: (x, y) => (free ? void log.push(['down', x, y]) : false),
    move: (x, y) => log.push(['move', x, y]),
    up: () => log.push(['up']),
  }, clock);
  // Small trackpad motion is only added up: nothing touches the screen.
  drag.wheel(0, -0.005, 0.5, 0.5);
  drag.wheel(0, 0, 0.5, 0.5);
  eq(log, [], 'below the threshold: no contact');
  check(!drag.active, 'not down yet');
  // A pause starts over: the earlier motion is forgotten.
  t += 400;
  drag.wheel(0, -0.02, 0.5, 0.5);
  eq(log, [], 'after a pause the motion starts over');
  // No free contact: the drag waits, the motion is kept.
  free = false;
  drag.wheel(0, -0.01, 0.5, 0.5);
  eq(log, [], 'no slot: no contact');
  free = true;
  // Enough motion: down under the pointer, then bounded steps to the target.
  drag.wheel(0, -0.1, 0.5, 0.5);
  eq(log, [['down', 0.5, 0.5]], 'down where the pointer is');
  check(drag.active, 'down');
  const target = 0.5 - 0.13;
  for (let i = 0; i < 5; i++) tick();
  const moves = log.filter((e) => e[0] === 'move');
  check(moves.length >= Math.ceil(0.13 / WHEEL_STEP), `a drag of several steps (${moves.length})`);
  check(moves.every((m, i) => Math.abs(m[2] - (i ? moves[i - 1][2] : 0.5)) <= WHEEL_STEP + 1e-12), 'bounded steps');
  check(Math.abs(moves.at(-1)[2] - target) < 1e-12 && moves.at(-1)[1] === 0.5, `arrives at ${target}: ${moves.at(-1)}`);
  check(log.at(-1)[0] === 'move', 'still down right after the motion');
  // 150 ms after the last motion, arrived: up.
  for (let i = 0; i < 12; i++) tick();
  eq(log.at(-1), ['up'], 'lifted after the motion stops');
  check(!drag.active && frames.length === 0, 'no frame left');
  // The pointer's position and the target stay away from the edges.
  log.length = 0;
  drag.wheel(0, 0.5, 0.99, 0.01);
  eq(log, [['down', 0.92, 0.08]], 'down inside the edge band');
  tick();
  eq(log.at(-1), ['move', 0.92, 0.08 + WHEEL_STEP], 'one step towards the target');
  // A real press (or a blur) lifts it at once.
  drag.end();
  eq(log.at(-1), ['up'], 'end() lifts the contact');
  check(frames.length === 0, 'and stops its frames');
  drag.end();
  eq(log.filter((e) => e[0] === 'up').length, 1, 'a second end() does nothing');
  // wheelMotion: the finger moves against the wheel, in fractions of the screen.
  eq(wheelMotion({ deltaX: 0, deltaY: 100, deltaMode: 0 }, 400, 800), [-0, -0.125], 'pixels');
  eq(wheelMotion({ deltaX: -2, deltaY: 0, deltaMode: 1 }, 320, 800), [0.1, -0], 'lines');
  eq(wheelMotion({ deltaX: 0, deltaY: 1, deltaMode: 2 }, 400, 800), [-0, -1], 'pages');
});

test('adb install: ART\'s install-time dexopt skipped before pm install (ADR 0067)', async () => {
  eq(INSTALL_DEXOPT, 'skip', 'the page skips dex2oat at install');
  const cmd = installCommand('/data/local/tmp/a.apk');
  const at = (s) => cmd.indexOf(s);
  check(at('setprop pm.dexopt.install skip') >= 0 && at('setprop pm.dexopt.install-fast skip') >= 0, `both install reasons set: ${cmd}`);
  check(at('setprop pm.dexopt.install skip') < at('pm install -r /data/local/tmp/a.apk'), 'set before pm install');
  check(/rm -f \/data\/local\/tmp\/a\.apk; exit \$e$/.test(cmd), 'the APK removed, pm\'s exit code kept');
  eq(installCommand('/x.apk', { dexopt: null }), 'pm install -r /x.apk; e=$?; rm -f /x.apk; exit $e', 'null keeps the guest\'s default');
  let bad = null;
  try { installCommand('/x.apk', { dexopt: 'skip; reboot' }); } catch (e) { bad = e; }
  check(/not a compiler filter/.test(bad?.message), 'a filter from the URL cannot add commands');
  // AdbClient.install sends that command after the push.
  const sent = [];
  const fake = { push: async (p) => sent.push(`push ${p}`), shell: async (c) => (sent.push(c), { stdout: 'Success\n', stderr: '', exitCode: 0 }) };
  eq(await AdbClient.prototype.install.call(fake, new Uint8Array(4), { name: 'org.x.apk' }), 'Success', 'pm said Success');
  eq(sent, ['push /data/local/tmp/org.x.apk', installCommand('/data/local/tmp/org.x.apk')], 'push, then the install command');
});

test('snapshot cache: metadata and reading into a given buffer', async () => {
  const store = SnapshotStore.memory();
  await store.save('k', { why: 'prova' }, new Uint8Array([5, 6, 7, 8]));
  const meta = await store.loadMeta('k');
  eq([meta.size, meta.why], [4, 'prova'], 'metadata');
  const view = new Uint8Array(4);
  await store.readInto('k', view);
  eq([...view], [5, 6, 7, 8], 'bytes in the buffer');
  eq(await store.loadMeta('altro'), null, 'missing key');
});

test('snapshot cache: the JIT hint next to a snapshot, removed with it (ADR 0063)', async () => {
  const store = SnapshotStore.memory();
  await store.save('k', { why: 'test' }, new Uint8Array([1, 2]));
  eq(await store.loadJitHot('k'), null, 'no hint yet');
  await store.saveJitHot('k', new Uint8Array([9, 8, 7]));
  eq([...(await store.loadJitHot('k'))], [9, 8, 7], 'hint read back');
  eq(await store.loadJitHot('other'), null, 'another key has none');
  await store.remove('k');
  eq(await store.loadJitHot('k'), null, 'removed with the snapshot');
});

test('saved data of retired images: which snapshots and disk caches go', async () => {
  const current = ANDROID_VERSIONS[0].version;
  const old = RETIRED_ANDROID[0].version;
  check(publishedAndroid(current) && !publishedAndroid(old), 'the default image is published, the retired one is not');
  const store = SnapshotStore.memory();
  const bytes = new Uint8Array([1, 2, 3]);
  await store.save('android-old', { progress: [], why: 'home' }, bytes); // saved before the tag: f08b79e
  await store.save('android-old-tagged', { progress: [], image: old }, bytes);
  await store.save('android-now', { progress: [], image: current }, bytes);
  await store.save('android-own', { progress: [], image: 'my-own-build' }, bytes); // ?manifest= of one's own
  await store.save('linux', { why: 'home' }, bytes); // no boot progress: not Android
  await store.saveJitHot('android-old', new Uint8Array([9]));
  const target = await store.downloadTarget('partial-old');
  await target.saveResume({ sha256: 'x', verified: 1 });
  const target2 = await store.downloadTarget('partial-now');
  await target2.saveResume({ sha256: 'y', verified: 1, image: current });
  const entries = await store.entries();
  eq(entries.map((e) => e.key).sort(), ['android-now', 'android-old', 'android-old-tagged', 'android-own', 'linux', 'partial-now', 'partial-old'], 'entries');
  const gone = entries.filter(retiredSnapshot).map((e) => e.key).sort();
  eq(gone, ['android-old', 'android-old-tagged', 'partial-old'], 'retired snapshots');
  for (const k of gone) await store.remove(k);
  eq(await store.loadJitHot('android-old'), null, 'its JIT hint goes with it');
  eq((await store.entries()).map((e) => e.key).sort(), ['android-now', 'android-own', 'linux', 'partial-now'], 'kept');
  // The block cache name of a retired disk is the one LayoutSource gave it.
  const url = DEFAULT_MANIFEST.replace(current, old).replace(/manifest\.json$/, 'web/disk.json');
  eq(retiredDiskKeys()[0], `layout:${url}|${RETIRED_ANDROID[0].disk.size}|${RETIRED_ANDROID[0].disk.sha256}`, 'retired disk cache key');
});

test('prebuilt snapshot: lookup, verified download, retries, resume, damage (ADR 0031)', async () => {
  const dir = join(root, 'target/web-test/prebuilt/snapshots');
  mkdirSync(dir, { recursive: true });
  const size = 2 * PREBUILT_CHUNK + 12345;
  const data = new Uint8Array(size);
  let x = 1;
  for (let i = 0; i < size; i += 4) {
    x = (x * 1103515245 + 12345) >>> 0;
    data[i] = x >>> 24;
  }
  const key = 'k'.repeat(32);
  const chunks = [];
  for (let at = 0; at < size; at += PREBUILT_CHUNK) chunks.push(createHash('sha256').update(data.subarray(at, at + PREBUILT_CHUNK)).digest('hex'));
  const info = { format: PREBUILT_FORMAT, version: 1, key, size, sha256: createHash('sha256').update(data).digest('hex'), chunk: PREBUILT_CHUNK, chunks, meta: { why: 'prebuilt', steps: '7' } };
  writeFileSync(join(dir, `${key}.snap`), data);
  writeFileSync(join(dir, `${key}.json`), JSON.stringify(info));
  const bad = data.slice();
  bad[PREBUILT_CHUNK + 5] ^= 1;
  writeFileSync(join(dir, 'bad.snap'), bad);
  const log = [];
  const srv = await serve({ mounts: [['/img/', join(root, 'target/web-test/prebuilt')]], onRequest: (r) => log.push(r) });
  const manifest = `${srv.url}/img/manifest.json`;
  /** A fetch whose bodies break after `after` bytes (the first `times` times). */
  const breaking = (after, times) => async (url, opts) => {
    const res = await fetch(url, opts);
    if (times-- <= 0) return res;
    const reader = res.body.getReader();
    let sent = 0;
    return new Response(new ReadableStream({
      async pull(c) {
        const { done, value } = await reader.read();
        if (done) return c.close();
        if (sent + value.length > after) {
          reader.cancel();
          return c.error(new TypeError('network error'));
        }
        sent += value.length;
        c.enqueue(value);
      },
    }), { status: res.status, headers: res.headers });
  };
  try {
    eq(prebuiltInfoUrl(manifest, key), `${srv.url}/img/snapshots/${key}.json`, 'info URL next to the manifest');
    const none = await findPrebuilt(manifest, 'x'.repeat(32));
    check(!none.info && /no prebuilt snapshot/.test(none.missing), `404: ${JSON.stringify(none)}`);
    const found = await findPrebuilt(manifest, key);
    check(found.info?.size === size, `found: ${JSON.stringify(found.missing)}`);
    check(prebuiltProblem(info, 'y'.repeat(32))?.includes('key'), 'another key is refused');
    check(prebuiltProblem({ ...info, chunks: chunks.slice(1) }, key) !== null, 'chunk list of the wrong length');
    const url = prebuiltSnapUrl(manifest, key);

    // A break in the middle: retried with a Range from the verified chunk.
    let store = SnapshotStore.memory();
    let t = await store.downloadTarget(key);
    let seen = 0;
    const r1 = await downloadPrebuilt(info, url, t.file, { resume: t.resume, saveResume: t.saveResume, fetch: breaking(PREBUILT_CHUNK + (1 << 20), 1), onProgress: (p) => (seen = p.loaded) });
    eq([r1.retries, seen <= size], [1, true], 'one retry');
    await t.finish(info.meta);
    const meta = await store.loadMeta(key);
    eq([meta.size, meta.why], [size, 'prebuilt'], 'metadata written at the end');
    const got = new Uint8Array(size);
    await store.readInto(key, got);
    check(Buffer.compare(got, data) === 0, 'same bytes after a retry');
    check(log.some((r) => r.range === `bytes=${PREBUILT_CHUNK}-`), `range from the first unverified chunk: ${JSON.stringify(log.map((r) => r.range))}`);

    // Interrupted for good, then resumed in a new session.
    store = SnapshotStore.memory();
    t = await store.downloadTarget(key);
    let err = null;
    await downloadPrebuilt(info, url, t.file, { resume: t.resume, saveResume: t.saveResume, fetch: breaking(PREBUILT_CHUNK + (1 << 20), 99), retries: 0 }).catch((e) => (err = e));
    check(err, 'gives up without retries');
    t.close();
    eq(await store.loadMeta(key), null, 'no snapshot before it is complete');
    t = await store.downloadTarget(key);
    eq(t.resume, { sha256: info.sha256, verified: 1 }, 'resume state');
    log.length = 0;
    const r2 = await downloadPrebuilt(info, url, t.file, { resume: t.resume, saveResume: t.saveResume });
    eq(r2.resumedFrom, PREBUILT_CHUNK, 'resumed after the verified chunk');
    eq(r2.bytes, size - PREBUILT_CHUNK, 'only the rest downloaded');
    await t.finish(info.meta);
    await store.readInto(key, got);
    check(Buffer.compare(got, data) === 0, 'same bytes after resuming');

    // A damaged chunk is never written.
    store = SnapshotStore.memory();
    t = await store.downloadTarget(key);
    err = null;
    await downloadPrebuilt(info, `${srv.url}/img/snapshots/bad.snap`, t.file, { resume: t.resume, saveResume: t.saveResume }).catch((e) => (err = e));
    check(/chunk 1: sha256/.test(err?.message), `damaged chunk: ${err?.message}`);
    eq(t.file.getSize(), PREBUILT_CHUNK, 'only the good chunk written');
  } finally {
    await srv.close();
  }
});

test('downloads that go quiet: abandoned, resumed, said (ADR 0099)', async () => {
  // Each case is bounded here: without the quiet limit it would wait for ever.
  const limited = (p, what, ms = 20_000) => within(p, ms, `${what} (a download that went quiet was awaited for ever)`);
  eq([STALL_MS, stallText()], [30_000, 'nothing arrived for 30 s'], 'the limit and its sentence');
  // A guard: a step that takes longer than the limit fails with `stall`, even if the promise ignores the signal.
  let g = stallGuard(50, 'x');
  let err = await g.step(new Promise(() => {})).catch((e) => e);
  check(err?.stall && err.message === 'x: nothing arrived for 50 ms' && g.signal.aborted, `the guard: ${err?.message}`);
  g = stallGuard(200);
  eq(await g.step(new Promise((ok) => setTimeout(() => ok(7), 50))), 7, 'a step in time');
  g.done();

  // The ready-made phone: a small fake snapshot of 2 chunks and a bit.
  const size = 2 * PREBUILT_CHUNK + 4096;
  const data = new Uint8Array(size);
  for (let i = 0; i < size; i += 4093) data[i] = (i / 4093) & 0xff;
  const chunks = [];
  for (let at = 0; at < size; at += PREBUILT_CHUNK) chunks.push(createHash('sha256').update(data.subarray(at, at + PREBUILT_CHUNK)).digest('hex'));
  const info = { size, sha256: 'q'.repeat(64), chunks };
  const requests = [];
  /**
   * A fetch of `data` whose answer number k (from 0) does `modes[k]`: 'ok',
   * 'mid' (headers and 1 MiB past the first verified chunk, then nothing,
   * the signal ignored), 'never' (no answer), 'slow' (pieces of 4 MiB with
   * a pause of `pause` ms between them).
   */
  const faulty = (modes, pause = 0) => async (url, opts = {}) => {
    const k = requests.length;
    const start = Number(/bytes=(\d+)-/.exec(opts.headers?.Range ?? '')?.[1] ?? 0);
    requests.push(start);
    const mode = modes[k] ?? 'ok';
    if (mode === 'never') return new Promise(() => {});
    let at = start;
    const stopAt = mode === 'mid' ? Math.min(size, start + PREBUILT_CHUNK + (1 << 20)) : size;
    const step = mode === 'slow' ? 4 << 20 : 1 << 20;
    return new Response(new ReadableStream({
      async pull(c) {
        if (at >= stopAt) {
          if (mode === 'mid') return new Promise(() => {});
          return c.close();
        }
        if (mode === 'slow' && at > start) await new Promise((ok) => setTimeout(ok, pause));
        const n = Math.min(step, stopAt - at);
        c.enqueue(data.slice(at, at + n));
        at += n;
      },
    }), { status: start ? 206 : 200 });
  };
  const file = () => {
    const out = new Uint8Array(size);
    let len = 0;
    return { out, truncate(n) { len = n; }, write(b, { at }) { out.set(b, at); len = Math.max(len, at + b.length); return b.length; }, flush() {}, getSize: () => len };
  };

  // Silent mid-stream: abandoned after the limit, resumed from the verified chunk, told.
  let f = file();
  const retried = [];
  let r = await limited(downloadPrebuilt(info, 'http://x/a.snap', f, { fetch: faulty(['mid']), stallMs: 300, onRetry: (x) => retried.push(x) }), 'silent mid-stream');
  check(Buffer.compare(f.out, data) === 0, 'silent mid-stream: the same bytes in the end');
  eq([r.retries, r.stalls, requests], [1, 1, [0, PREBUILT_CHUNK]], 'silent mid-stream: one stall, resumed at the verified chunk');
  eq(retried.map((x) => [x.stall, x.attempt, x.of, x.loaded, x.error]), [[true, 2, 7, PREBUILT_CHUNK, 'nothing arrived for 300 ms']], 'silent mid-stream: the retry said');

  // No answer at all, every time: gives up with a plain sentence and the counts.
  requests.length = 0;
  err = await limited(downloadPrebuilt(info, 'http://x/a.snap', file(), { fetch: faulty(['never', 'never', 'never']), stallMs: 200, retries: 2 }).catch((e) => e), 'never answers');
  check(err instanceof Error && err.stall, `never answers: an error with stall: ${err?.message}`);
  eq([err.message, err.retries, err.stalls, requests.length], ['nothing arrived for 200 ms, 3 times in a row', 2, 3, 3], 'never answers: the sentence and the counts');

  // Slow but moving: pauses shorter than the limit, a download longer than it, never cut.
  requests.length = 0;
  f = file();
  const t0 = performance.now();
  r = await limited(downloadPrebuilt(info, 'http://x/a.snap', f, { fetch: faulty(['slow'], 150), stallMs: 400 }), 'slow but moving');
  check(performance.now() - t0 > 800 && r.retries === 0 && r.stalls === 0 && requests.length === 1, `slow but moving: ${JSON.stringify({ ms: performance.now() - t0, ...r })}`);
  check(Buffer.compare(f.out, data) === 0, 'slow but moving: the same bytes');

  // Over real TCP: a server that sends the headers and some bytes then nothing, one that never answers.
  const sockets = new Set();
  const silent = createServer((req, res) => {
    if (req.url.startsWith('/never')) return;
    res.writeHead(req.headers.range ? 206 : 200, { 'Content-Length': String(size), 'Content-Range': `bytes 0-${size - 1}/${size}` });
    res.write(Buffer.alloc(4096));
  });
  silent.on('connection', (s) => sockets.add(s));
  await new Promise((ok) => silent.listen(0, '127.0.0.1', ok));
  const base = `http://127.0.0.1:${silent.address().port}`;
  try {
    for (const path of ['/mid/a.snap', '/never/a.snap']) {
      err = await limited(downloadPrebuilt(info, `${base}${path}`, file(), { stallMs: 300, retries: 1 }).catch((e) => e), `TCP ${path}`);
      eq([err?.stall, err?.message, err?.stalls], [true, 'nothing arrived for 300 ms, 2 times in a row', 2], `TCP ${path}`);
    }
    // The disk on demand: a read asked again, then an error for the guest, never a wait for ever.
    const asked = [];
    const src = new RangeSource(`${base}/mid/disk.img`, { stallMs: 200, onRetry: (x) => asked.push([x.stall, x.attempt, x.of]) });
    err = await limited(src.read(0, 1 << 20).catch((e) => e), 'RangeSource.read');
    check(err?.stall && /bytes=0-1048575: nothing arrived for 200 ms$/.test(err.message), `RangeSource.read: ${err?.message}`);
    eq([asked, src.retried], [[[true, 2, 3], [true, 3, 3]], { retries: 2, stalls: 2 }], 'RangeSource.read: asked again twice');
    err = await limited(new RangeSource(`${base}/never/disk.img`, { stallMs: 200 }).open().catch((e) => e), 'RangeSource.open');
    check(err?.stall, `RangeSource.open: ${err?.message}`);
    err = await limited(new LayoutSource(`${base}/never/disk.json`, { stallMs: 200 }).open().then(() => null, (e) => e), 'LayoutSource.open');
    check(err?.stall && err.message.endsWith(stallText(200)), `LayoutSource.open: ${err?.message}`);
  } finally {
    for (const s of sockets) s.destroy();
    await new Promise((ok) => silent.close(ok));
  }
  // A disk read whose first answer goes quiet: asked again, and the guest gets its bytes.
  const disk = new Uint8Array(1 << 16).map((_, i) => i & 0xff);
  let n = 0;
  const once = async (url, opts) => {
    if (n++ === 0) return new Promise(() => {});
    const [a, b] = /bytes=(\d+)-(\d+)/.exec(opts.headers.Range).slice(1).map(Number);
    return new Response(disk.slice(a, b + 1), { status: 206, headers: { 'Content-Range': `bytes ${a}-${b}/${disk.length}` } });
  };
  const rs = new RangeSource('http://x/d.img', { fetch: once, stallMs: 200 });
  const got = await limited(rs.read(100, 1000, disk.length), 'a read asked again');
  check(Buffer.compare(got, disk.subarray(100, 1100)) === 0 && rs.retried.stalls === 1, 'a read asked again: the right bytes');
  // The lazy restore's pieces and the Worker's files go through fetchBytes.
  err = await limited(fetchBytes(() => new Promise(() => {}), 'http://x/p', {}, { ms: 100 }).catch((e) => e), 'fetchBytes');
  check(err?.stall && err.message === 'http://x/p: nothing arrived for 100 ms', `fetchBytes: ${err?.message}`);
  const { bytes } = await fetchBytes(async () => new Response(new Uint8Array([1, 2, 3])), 'http://x/q');
  eq([...bytes], [1, 2, 3], 'fetchBytes: a body read whole');
  for (const f of ['web/app/worker.mjs', 'web/node/lazy.mjs']) check(!/await res\.arrayBuffer\(\)/.test(readFileSync(join(root, f), 'utf8')), `${f}: a body read with no quiet limit`);
});

test('a download step that is not the network never waits for ever, and says where it is (ADR 0099)', async () => {
  const size = PREBUILT_CHUNK + 4096;
  const data = new Uint8Array(size).map((_, i) => (i * 7) & 0xff);
  const chunks = [createHash('sha256').update(data.subarray(0, PREBUILT_CHUNK)).digest('hex'), createHash('sha256').update(data.subarray(PREBUILT_CHUNK)).digest('hex')];
  const info = { size, sha256: 'h'.repeat(64), chunks };
  const fetchAll = async () => new Response(data.slice(), { status: 200 });
  const file = () => ({ truncate() {}, write: (b) => b.length, flush() {}, getSize: () => size });
  const limited = (p, what) => within(p, 10_000, `${what} (a step awaited for ever)`);
  // The record of what is verified never written (a storage that does not
  // answer, seen in android-save, run 50470578880): the download completes
  // all the same, the record left pending in its trace (ADR 0099, amendment).
  let trace = downloadTrace();
  const asked = [];
  const r = await limited(downloadPrebuilt(info, 'http://x/a.snap', file(), { fetch: fetchAll, saveResume: (st, note) => { asked.push(st.verified); note('createSyncAccessHandle'); return new Promise(() => {}); }, trace }), 'a resume record that never answers');
  eq([trace.step, trace.verified, asked, r.records.written, r.records.skipped, r.records.pending?.verified, r.records.pending?.step], ['done', 2, [1], 1, 0, 1, 'createSyncAccessHandle'], 'a record that never answers: the download completes, the record pending, where');
  // Records that answer: each written once the previous one ended, the newest kept.
  trace = downloadTrace();
  const written = [];
  await downloadPrebuilt(info, 'http://x/a.snap', file(), { fetch: fetchAll, saveResume: async (st) => { await new Promise((ok) => setTimeout(ok, 5)); written.push(st.verified); }, trace });
  await new Promise((ok) => setTimeout(ok, 50));
  eq([written, trace.recorded, trace.record], [[1, 2], 2, null], 'records written in order, the last one kept');
  let err;
  // The digest never ends.
  trace = downloadTrace();
  err = await limited(downloadPrebuilt(info, 'http://x/a.snap', file(), { fetch: fetchAll, digest: () => new Promise(() => {}), stepMs: 200, trace }).catch((e) => e), 'digest');
  eq([err?.message, trace.step, trace.verified], ['checking a piece of the phone: no answer in 200 ms', 'digest', 0], 'a digest that never ends: said, where');
  // A normal download: the trace's counters.
  trace = downloadTrace();
  await downloadPrebuilt(info, 'http://x/a.snap', file(), { fetch: fetchAll, trace });
  check(trace.step === 'done' && trace.verified === 2 && trace.requests === 1 && trace.got === size && trace.digestMs > 0 && trace.maxSaveResumeMs >= 0, `the trace: ${JSON.stringify(trace)}`);
  eq(STEP_MS, 60_000, 'the steps\' limit');
  // The page and the tests read it: the Worker answers `diag` from its event loop, chrome.mjs prints it.
  // ADR 0106: the plain answer at once; `deep` (the machine's interrupts, the guest's view) later.
  check(readFileSync(join(root, 'web/app/worker.mjs'), 'utf8').includes("if (msg.type === 'diag' && !msg.deep) return post({ type: 'diag', id: msg.id, diag: workerDiag() });"), 'worker.mjs answers diag');
  check(readFileSync(join(root, 'tests/web/chrome.mjs'), 'utf8').includes('window.vetroDiag ? window.vetroDiag({ ms: 5000 }) : null'), 'chrome.mjs prints the diagnostics');
});

test('downloads that go quiet: the report and the page say it (ADR 0099)', () => {
  for (const line of ['Download stalled: nothing arrived for 30 s; resuming at 112 MiB (try 2 of 7)', 'disk read asked again: nothing arrived for 30 s (2 of 3)',
    'download asked again: the connection broke (2 of 3)', 'Downloading the phone: 112 MiB of 708 MiB. Nothing arrived for 30 s: trying again (2 of 7)…',
    'The download stopped (nothing arrived for 30 s, 7 times in a row). Reload the page to resume it.']) check(logLine(`1.0 ${line}`) === `1.0 ${line}`, `the report keeps: ${line}`);
  const rep = buildReport({ state: {}, android: { prebuilt: { state: 'failed', size: 708 * 2 ** 20, retries: 6, stalls: 7, error: 'nothing arrived for 30 s, 7 times in a row' } }, now: new Date(0) });
  eq([rep.fields.download.retries, rep.fields.download.stalls, rep.fields.download.error], [6, 7, 'nothing arrived for 30 s, 7 times in a row'], 'the report: the stalls');
  check(rep.text.includes('stalls: 7'), `the report's text:\n${rep.text}`);
  const main = readFileSync(join(root, 'web/app/main.mjs'), 'utf8');
  check(main.includes('trying again (${msg.retry.attempt} of ${msg.retry.of})') && main.includes("if (!msg.retry) delete androidState.prebuilt.retry")
    && main.includes("if (androidState.prebuilt?.state !== 'failed') progress(`Something went wrong"), 'main.mjs: the progress line says a retry, and a download given up keeps its line');
});

test('Chrome tests: a lost answer fails with a sentence (tests/web/chrome.mjs, ADR 0099)', async () => {
  // A fake DevTools socket: answers nothing, so every command stays pending.
  const sent = [];
  const ws = { send: (t) => sent.push(JSON.parse(t)), close() {} };
  const cdp = new Cdp(ws);
  const inFrame = cdp.send('Runtime.evaluate', { expression: '1' }, 'frame-1').catch((e) => e);
  const inPage = cdp.send('Runtime.evaluate', { expression: '2' }, 'page-1');
  ws.onmessage({ data: JSON.stringify({ method: 'Target.detachedFromTarget', params: { sessionId: 'frame-1' } }) });
  const e1 = await within(inFrame, 1000, 'a command of a detached session');
  check(/^DevTools Runtime\.evaluate: the target detached$/.test(e1?.message), `a detached session's command: ${e1?.message}`);
  ws.onmessage({ data: JSON.stringify({ id: sent[1].id, result: { result: { value: 2 } } }) });
  eq((await inPage).result.value, 2, 'the other session still answered');
  // An evaluation that never returns: a sentence after its limit.
  const page = new Page(cdp, 'page-1');
  let err = await page.eval('new Promise(() => {})', { ms: 100 }).catch((e) => e);
  check(/^an evaluation in the page \(new Promise\(\(\) => \{\}\)\): no answer in 0\.1 s$/.test(err?.message), `eval: ${err?.message}`);
  // waitFor whose predicate never returns: fails past its limit plus the grace, with its sentence.
  page.grace = 100;
  const t0 = Date.now();
  err = await page.waitFor('the thing', () => new Promise(() => {}), 200).catch((e) => e);
  check(Date.now() - t0 < 15_000 && /^the thing: did not arrive in 0\.2 s: an evaluation in the page never returned \(state: \(no answer: /.test(err?.message), `waitFor: ${err?.message}`);
  eq([EVAL_MS, WAIT_GRACE_MS], [600_000, 30_000], 'the limits');
});

test('graphics capture: ring of recent batches, capture file (ADR 0071)', async () => {
  const batch = (k, blobLen) => [new Uint32Array([(5 << 16) | 2, k]), new Uint8Array(blobLen).fill(k & 0xff), new Uint8Array(k % 3)];
  // Recorder format: header, words, blob, out.
  const one = copyBatch(...batch(7, 5));
  eq(one.length, 12 + 8 + 5 + 1, 'batch bytes');
  eq([...batchesOf(one)].map((b) => [Array.from(b.words), b.blob.length, b.out.length]), [[[(5 << 16) | 2, 7], 5, 1]], 'batch read back');
  // The ring keeps the newest batches, in order, across wraps.
  const ring = new BatchRing(1000);
  for (let k = 0; k < 200; k++) ring.push(...batch(k, 10 + (k % 40)), k);
  const snap = ring.snapshot();
  const ks = [...batchesOf(snap.bytes)].map((b) => b.words[1]);
  check(ks.length > 5 && ks.length === snap.batches, `ring batches: ${ks.length}`);
  eq(ks, ks.map((_, i) => 200 - ks.length + i), 'the newest batches, in order');
  check(snap.bytes.length <= 1000 && ring.held === snap.bytes.length, `held ${ring.held} of 1000`);
  eq(snap.ms, ks.at(-1) - ks[0], 'time covered');
  for (const b of batchesOf(snap.bytes)) check(b.blob.every((x) => x === (b.words[1] & 0xff)), 'contents intact');
  // A batch over a quarter of the ring keeps its words only.
  ring.push(...batch(999, 600), 999);
  eq(ring.dropped, 1, 'dropped contents');
  const last = [...batchesOf(ring.snapshot().bytes)].at(-1);
  eq([last.words[1], last.blob.length, last.out.length], [999, 0, 0], 'words kept');
  // The file: header, sections; gzip round trip.
  const replay = new Uint8Array([...one, ...one]);
  const file = encodeCapture({ format: 'vetro-gl-capture', device: { renderer: 'x' } }, [{ name: 'replay', bytes: replay, frames: 2 }, { name: 'history', bytes: snap.bytes }]);
  check(isCapture(file) && !isCapture(replay), 'magic');
  const d = decodeCapture(await gunzipMaybe(await gzip(file)));
  eq(d.header.device.renderer, 'x', 'header');
  eq(d.header.sections.map((x) => [x.name, x.bytes, x.frames ?? null]), [['replay', replay.length, 2], ['history', snap.bytes.length, null]], 'sections');
  eq(Array.from(d.sections.get('replay')), Array.from(replay), 'replay section');
  eq(await gunzipMaybe(replay), replay, 'not gzip: as it is');
  let err = null;
  try { decodeCapture(file.subarray(0, file.length - 1)); } catch (e) { err = e; }
  check(/truncated/.test(err?.message), `truncated file: ${err?.message}`);
});

test('prebuilt snapshot: its JIT hint fetched, checked, kept, never in the way (ADR 0064)', async () => {
  const dir = join(root, 'target/web-test/prebuilt-hint/snapshots');
  mkdirSync(dir, { recursive: true });
  const key = 'h'.repeat(32);
  const hint = new Uint8Array(9 * 4).map((_, i) => i);
  writeFileSync(join(dir, `${key}.jit`), hint);
  writeFileSync(join(dir, 'odd.jit'), hint.subarray(0, 10));
  writeFileSync(join(dir, 'empty.jit'), new Uint8Array(0));
  const requests = [];
  const srv = await serve({ mounts: [['/img/', join(root, 'target/web-test/prebuilt-hint')]], onRequest: (r) => requests.push(r.path) });
  const manifest = `${srv.url}/img/manifest.json`;
  const url = prebuiltJitUrl(manifest, key);
  try {
    eq(url, `${srv.url}/img/snapshots/${key}.jit`, 'hint URL next to the snapshot');
    eq([...(await fetchJitHint(url))], [...hint], 'hint fetched');
    eq(await fetchJitHint(prebuiltJitUrl(manifest, 'x'.repeat(32))), null, '404: no hint');
    eq(await fetchJitHint(`${srv.url}/img/snapshots/odd.jit`), null, 'not a whole number of entries');
    eq(await fetchJitHint(`${srv.url}/img/snapshots/empty.jit`), null, 'empty');
    eq(await fetchJitHint(url, { max: 27 }), null, 'larger than the limit (declared length)');
    const undeclared = async (u, o) => {
      const res = await fetch(u, o);
      return new Response(res.body, { status: res.status });
    };
    eq(await fetchJitHint(url, { max: 27, fetch: undeclared }), null, 'larger than the limit (no declared length)');
    eq(await fetchJitHint(url, { fetch: async () => new Response('denied', { status: 403 }) }), null, '403: no hint');
    eq(await fetchJitHint(url, { fetch: async () => { throw new TypeError('Failed to fetch'); } }), null, 'network or CORS error: no hint');
    check(JIT_HINT_MAX >= 1 << 20, 'the limit leaves room for a real hint (~0.4 MiB)');

    // A prebuilt restore with no hint of its own: fetched, seeded, kept.
    const store = SnapshotStore.memory();
    await store.save(key, { prebuilt: true }, new Uint8Array([1]));
    let r = await jitHintForRestore({ store, key, prebuilt: true, url });
    eq([r.from, [...r.hot]], ['prebuilt', [...hint]], 'the published hint');
    eq([...(await store.loadJitHot(key))], [...hint], 'kept next to the snapshot');
    // The next restore takes the kept one and asks the network nothing.
    requests.length = 0;
    r = await jitHintForRestore({ store, key, prebuilt: true, url });
    eq([r.from, requests.length], ['local', 0], 'the kept hint, no request');
    // A hint already under way (fetched during the download) is used as is.
    const other = SnapshotStore.memory();
    r = await jitHintForRestore({ store: other, key, prebuilt: true, url: 'http://127.0.0.1:1/never', pending: Promise.resolve(hint.subarray(0, 9)) });
    eq([r.from, r.hot.length], ['prebuilt', 9], 'the pending fetch');
    // A visitor's own snapshot without a hint: nothing fetched.
    requests.length = 0;
    r = await jitHintForRestore({ store: SnapshotStore.memory(), key, prebuilt: false, url });
    eq([r.hot, r.from, requests.length], [null, null, 0], 'not a prebuilt snapshot: no fetch');
    // None published (an older snapshot): no hint, nothing kept, no error.
    const bare = SnapshotStore.memory();
    r = await jitHintForRestore({ store: bare, key: 'x'.repeat(32), prebuilt: true, url: prebuiltJitUrl(manifest, 'x'.repeat(32)) });
    eq([r.hot, r.from, await bare.loadJitHot('x'.repeat(32))], [null, null, null], 'no published hint');
  } finally {
    await srv.close();
  }
});

/** `p`, or a failure after `ms`: a test of a timeout must not hang when the timeout is missing. */
const settlesWithin = (p, ms, what) => Promise.race([p, new Promise((_, fail) => setTimeout(() => fail(new Error(`${what}: still waiting after ${ms} ms`)), ms))]);

test('the start never waits forever for the network: JIT hint, info file, prefetch list, manifest (web/node/prebuilt.mjs, web/app/worker.mjs)', async () => {
  const never = () => new Promise(() => {});
  let aborted = null;
  const watching = (url, init) => {
    init.signal.addEventListener('abort', () => { aborted = init.signal.reason; });
    return never();
  };
  // The published JIT hint: a fetch that never answers is no hint.
  eq(await settlesWithin(fetchJitHint('https://r2.example/x.jit', { fetch: watching, timeout: 50 }), 2000, 'fetchJitHint'), null, 'hanging hint fetch: no hint');
  check(aborted?.timeout === true, 'the hanging fetch is aborted');
  // A hint still on its way at restore (fetched while the snapshot downloaded): not waited for.
  const store = SnapshotStore.memory();
  const r = await settlesWithin(jitHintForRestore({ store, key: 'k'.repeat(32), prebuilt: true, url: 'https://r2.example/x.jit', pending: never(), wait: 50 }), 2000, 'jitHintForRestore');
  eq([r.hot, r.from, await store.loadJitHot('k'.repeat(32))], [null, null, null], 'pending hint never settles: the phone starts without one');
  // The info file lookup: no answer is a missing snapshot (cold boot), headers or body.
  const noHeaders = await settlesWithin(findPrebuilt('https://r2.example/aosp/v1/manifest.json', 'k'.repeat(32), { fetch: never, timeout: 50 }), 2000, 'findPrebuilt');
  check(!noHeaders.info && /no answer in/.test(noHeaders.missing), `no answer: ${JSON.stringify(noHeaders)}`);
  const noBody = await settlesWithin(findPrebuiltIn(['https://r2.example/aosp/v1/manifest.json'], 'k'.repeat(32), { fetch: async () => ({ ok: true, status: 200, json: never }), timeout: 50 }), 2000, 'findPrebuiltIn');
  check(!noBody.info && /no answer in/.test(noBody.missing), `body never ends: ${JSON.stringify(noBody)}`);
  // withTimeout itself: the result in time, an error saying what did not answer otherwise.
  eq(await withTimeout(1000, 'x', async () => 7), 7, 'in time');
  let err = null;
  await withTimeout(20, 'the server', never).catch((e) => { err = e; });
  check(err?.timeout && /the server: no answer in/.test(err.message), `timeout error: ${err}`);
  // The Worker bounds the image's manifest and disk map (required: a clear
  // error) and the prefetch list (optional, not awaited by the start).
  const w = readFileSync(join(root, 'web/app/worker.mjs'), 'utf8');
  check(/withTimeout\(FETCH_TIMEOUT_MS, 'the server of the phone\\'s image', \(signal\) => Promise\.all\(\[\n\s*fetch\(url, \{ signal \}\)/.test(w), 'the manifest and disk map are bounded');
  check(/check the connection and reload the page/.test(w), 'a clear message when they do not answer');
  check(/const json = await withTimeout\(FETCH_TIMEOUT_MS, url,/.test(w), 'the prefetch list is bounded');
});

test('an empty JIT hint is no hint: not taken over the published one, never saved (ADR 0063, 0064)', async () => {
  const key = 'k'.repeat(32);
  const hint = new Uint8Array(18).fill(3);
  const store = SnapshotStore.memory();
  await store.saveJitHot(key, new Uint8Array(0)); // as a save with the cores in parallel left it
  const r = await jitHintForRestore({ store, key, prebuilt: true, url: 'https://r2.example/x.jit', pending: Promise.resolve(hint) });
  eq([r.from, r.hot?.length], ['prebuilt', 18], 'the published hint, not the empty local file');
  eq([...(await store.loadJitHot(key))], [...hint], 'and kept for the next restore');
  eq(await saveJitHint(store, key, new Uint8Array(0)), false, 'an empty hint is not written');
  eq((await store.loadJitHot(key)).length, 18, 'the previous hint stays');
  eq(await saveJitHint(store, key, hint.subarray(0, 9)), true, 'a hint is written');
  eq((await store.loadJitHot(key)).length, 9, 'replaced');
  const w = readFileSync(join(root, 'web/app/worker.mjs'), 'utf8');
  check(/await saveJitHint\(store, phoneKey, hot\)/.test(w) && !/store\.saveJitHot\(/.test(w), 'the page saves through saveJitHint');
});

test('a phone not restored forgets the failed snapshot\'s apps and folder (web/app/worker.mjs, ADR 0052)', () => {
  eq(phoneOrigin({ apps: ['minesweeper', 'flowit'], from: 'https://r2.example/aosp/v1/apps/demo/' }), { apps: ['minesweeper', 'flowit'], from: 'https://r2.example/aosp/v1/apps/demo/' }, 'a demo phone');
  eq(phoneOrigin({ apps: 'flowit' }), { apps: null, from: null }, 'not a list');
  eq(phoneOrigin(null), { apps: null, from: null }, 'no snapshot: nothing');
  const w = readFileSync(join(root, 'web/app/worker.mjs'), 'utf8');
  // Restoring failed (Corrupt, Memory, any error) or the snapshot is stale:
  // the machine cold boots and its saves carry no meta.apps / meta.from.
  check(/status\(`snapshot not used: \$\{e\.message\}`\);\n\s*forgetPhoneOrigin\(\);/.test(w), 'after a failed restore');
  check(/status\(`snapshot not used: \$\{stale\}`\);\n\s*forgetPhoneOrigin\(\);/.test(w), 'after a stale snapshot');
  check(/function forgetPhoneOrigin\(\) \{\n\s*\(\{ apps: phoneApps, from: prebuiltFrom \} = phoneOrigin\(null\)\);/.test(w), 'both reset');
  check(/if \(phoneApps\) meta\.apps = phoneApps;/.test(w) && /if \(prebuiltFrom\) meta\.from = prebuiltFrom;/.test(w), 'the saves take them from there');
});

test('retired images: only their own boot images go, never one a published image uses (web/node/android.mjs)', () => {
  const fc198d7 = ['802c8760fb05f0956756e528ffa7716ff7702d9e4e605426f9e744d40b59f21f', '44320cbaaef2dee61fa7f7a1cb0be0dd5cd08c7c6482282374a1948efd6d5f54', 'cba559afd4127511edc40288bbab7f666dbf40fee5e3af06a097169848e89f42'];
  const names = retiredImageNames(fc198d7.map((sha256) => ({ sha256 })));
  check(names.includes('ebd007876c1a255669e7385a097ec9e9da0c6e73f4a66d7e73f5d4291126d7cd.img'), 'f08b79e\'s vendor_boot.img goes');
  check(!fc198d7.some((h) => names.includes(`${h}.img`)), 'none of the published image\'s (boot.img is shared)');
  check(names.every((n) => /^[0-9a-f]{64}\.img$/.test(n)), 'names of vetro-images/');
  eq(retiredImageNames([{ sha256: 'ebd007876c1a255669e7385a097ec9e9da0c6e73f4a66d7e73f5d4291126d7cd' }]).includes('ebd007876c1a255669e7385a097ec9e9da0c6e73f4a66d7e73f5d4291126d7cd.img'), false, 'never the running image\'s');
  for (const r of RETIRED_ANDROID) check(!publishedAndroid(r.version), `${r.version} is not published`);
  eq(retiredDiskKeys().length, RETIRED_ANDROID.filter((r) => r.disk).length, 'a block cache only for the disks known');
  // Untagged Android snapshots are taken for the retired image's: the documented limitation.
  check(retiredSnapshot({ key: 'x', meta: { progress: [] }, resume: null }), 'untagged Android snapshot');
  check(readFileSync(join(root, 'docs/user/snapshots-and-data.md'), 'utf8').includes('do not\nrecord which image they are for'), 'the limitation is documented');
});

test('guest tuning: the mark only after every setting applied, as the shell user or as root (ADR 0070)', () => {
  // The command in a real sh, with fake getprop, setprop, device_config, su.
  const sh = (mode, prop = '') => {
    const fakes = `prop='${prop}'; ran=''
getprop() { echo "$prop"; }
setprop() { prop=$2; }
su() { shift; root=1; "$@"; r=$?; root=; return $r; }
device_config() { ran="$ran device_config\${root:+(root)}"; case ${mode} in ok|nowebview|pmfail) return 0 ;; root) [ -n "$root" ] ;; *) return 1 ;; esac; }
pm() { ran="$ran pm-$1\${root:+(root)}"; case ${mode} in nowebview) return 1 ;; pmfail) [ "$1" = path ] ;; *) [ "$1" = path ] || [ -n "$root" ] ;; esac; }
`;
    return execFileSync('sh', ['-c', `${fakes}${tuningCommand()}\necho "prop=$prop ran=$ran"`], { encoding: 'utf8' }).trim();
  };
  const mark = setupMark(ANDROID_TUNING);
  // The WebView's components (ADR 0075): pm refuses them to the shell user,
  // root disables them; without the WebView package they count as done; a
  // refusal even as root leaves the mark unset (tried at the next start).
  const pms = ' pm-disable pm-path pm-disable(root)'.repeat(WEBVIEW_BACKGROUND.length);
  eq(sh('ok'), `prop=${mark} ran= device_config${pms}`, 'as the shell user');
  eq(sh('root'), `prop=${mark} ran= device_config device_config(root)${pms}`, 'refused to the shell user: as root');
  eq(sh('nowebview'), `prop=${mark} ran= device_config${' pm-disable pm-path'.repeat(WEBVIEW_BACKGROUND.length)}`, 'no WebView package: done, the mark set');
  eq(sh('pmfail'), 'prop= ran= device_config pm-disable pm-path pm-disable(root) pm-path', 'refused as root too: no mark, the command ends');
  eq(sh('fail'), 'prop= ran= device_config device_config(root)', 'failed: no mark, tried again next time');
  eq(sh('fail', mark), `prop=${mark} ran=`, 'applied already: nothing runs');
});

test('Vetro Connect\'s local phone never registers the isolation service worker (web/app/isolation.js)', async () => {
  const src = readFileSync(join(root, 'web/app/isolation.js'), 'utf8');
  const decide = (url, { nav = 'navigate', stored = null, blocked = false, threads = 8 } = {}) => {
    const u = new URL(url);
    const window = {};
    window.top = window;
    const sessionStorage = { getItem: (k) => { if (blocked) throw new Error('blocked'); return k === 'vetro.local-key' ? stored : null; } };
    const performance = { getEntriesByType: (t) => (t === 'navigation' ? [{ type: nav }] : []) };
    const navigator = { hardwareConcurrency: threads };
    runInNewContext(src, { window, location: { pathname: u.pathname, search: u.search, hash: u.hash }, URLSearchParams, sessionStorage, performance, navigator });
    return window.coi.shouldRegister();
  };
  check(decide('https://1vcian.me/Vetro/app/?cpus=2'), 'two cores: isolation');
  check(!decide('https://1vcian.me/Vetro/app/?cpus=1'), 'one core: none');
  check(decide('https://1vcian.me/Vetro/app/'), 'the default (auto) from 6 threads: isolation');
  check(!decide('https://1vcian.me/Vetro/app/', { threads: 2 }), 'auto below 6 threads: none');
  for (let threads = 1; threads <= 16; threads++) {
    eq(decide('https://1vcian.me/Vetro/app/', { threads }), autoCpus(threads) > 1, `auto with ${threads} threads: isolated exactly where autoCpus gives more than one core`);
  }
  check(decide('https://1vcian.me/Vetro/app/?embed=1&cpus=4'), 'embed=1 opened at the top level: isolation as any page (frames: the DIP test below)');
  check(!decide('https://1vcian.me/Vetro/app/#local=abc'), 'Connect\'s local phone with auto: none');
  check(!decide('https://1vcian.me/Vetro/app/?cpus=2&gateway=http://127.0.0.1:8787#local=abc'), 'Connect\'s local phone with cpus: none');
  check(!decide('https://1vcian.me/Vetro/app/?threads=1#local=abc'), 'Connect\'s local phone with threads: none');
  check(decide('https://1vcian.me/Vetro/app/?cpus=2#other'), 'another fragment: isolation');
  // web/app/local-key.mjs (Connect 0.1.1-rc.5) moves the key to sessionStorage and drops the fragment.
  const key = 'k'.repeat(32);
  check(!decide('https://1vcian.me/Vetro/app/?cpus=2&gateway=http://127.0.0.1:8787', { nav: 'reload', stored: key }), 'a reload of the local phone (key in sessionStorage): none');
  check(!decide('https://1vcian.me/Vetro/app/?cpus=2', { nav: 'back_forward', stored: key }), 'back/forward to it: none');
  check(decide('https://1vcian.me/Vetro/app/?cpus=2', { nav: 'navigate', stored: key }), 'a new visit in that tab: isolation');
  check(decide('https://1vcian.me/Vetro/app/?cpus=2', { nav: 'reload', stored: null }), 'a reload of another page: isolation');
  check(decide('https://1vcian.me/Vetro/app/?cpus=2', { nav: 'reload', blocked: true }), 'storage blocked: isolation as asked');
  check(src.includes('local-key.mjs') && src.includes("'vetro.local-key'"), 'the same rule and key as web/app/local-key.mjs');
  if (existsSync(join(root, 'web/app/local-key.mjs'))) {
    const { LOCAL_KEY } = await import('../../web/app/local-key.mjs');
    eq(LOCAL_KEY, 'vetro.local-key', 'local-key.mjs keeps the key under the name isolation.js reads');
  }
});

test('Document-Isolation-Policy in frames (ADR 0076): who registers the worker (isolation.js), which headers it adds (coi-serviceworker.js)', async () => {
  const src = readFileSync(join(root, 'web/app/isolation.js'), 'utf8');
  const decide = (url, { framed = false, brands = null, mobile = false, threads = 8 } = {}) => {
    const u = new URL(url);
    const window = {};
    window.top = framed ? {} : window;
    const navigator = { hardwareConcurrency: threads, ...(brands ? { userAgentData: { brands, mobile } } : {}) };
    const performance = { getEntriesByType: () => [{ type: 'navigate' }] };
    runInNewContext(src, { window, navigator, location: { pathname: u.pathname, search: u.search, hash: u.hash }, URLSearchParams, sessionStorage: { getItem: () => null }, performance });
    return window.coi.shouldRegister();
  };
  const chromium = (v) => [{ brand: 'Not.A/Brand', version: '99' }, { brand: 'Chromium', version: String(v) }, { brand: 'Google Chrome', version: String(v) }];
  const edge = (v) => [{ brand: 'Microsoft Edge', version: String(v) }, { brand: 'Chromium', version: String(v) }];
  const embed = 'https://1vcian.me/Vetro/app/?embed=1';
  check(decide(embed, { framed: true, brands: chromium(137) }), 'a frame, Chromium 137, auto: the worker (it adds DIP)');
  check(decide(`${embed}&app=minesweeper`, { framed: true, brands: chromium(158) }), 'a frame with app=: the worker');
  check(decide(`${embed}&demo=1`, { framed: true, brands: edge(140) }), 'a frame in Edge 140 with demo=1: the worker');
  check(!decide(`${embed}&dip=0`, { framed: true, brands: chromium(158) }), 'dip=0: no worker, one core, no reload');
  check(!decide(embed, { framed: true, brands: chromium(136) }), 'Chromium 136: no worker, no wasted reload');
  check(!decide(embed, { framed: true }), 'no client hints (not Chromium): no worker');
  check(!decide(embed, { framed: true, brands: chromium(158), mobile: true }), 'mobile: no worker');
  check(!decide(embed, { framed: true, brands: chromium(158), threads: 2 }), 'auto below 4 threads: no worker, as at the top level');
  check(!decide(`${embed}&cpus=1`, { framed: true, brands: chromium(158) }), 'cpus=1: no worker');
  check(decide('https://1vcian.me/Vetro/app/?cpus=2', { brands: chromium(120) }), 'top level, old browser: COOP/COEP as before');
  check(decide('https://1vcian.me/Vetro/app/?dip=0'), 'top level: dip=0 changes nothing');

  // The service worker: a frame's navigation gets DIP and no COOP/COEP; a
  // top-level one COOP/COEP; dip=0 COOP/COEP; subresources as before.
  const sw = readFileSync(join(root, 'web/app/coi-serviceworker.js'), 'utf8');
  const handlers = {};
  const self = { location: { origin: 'https://1vcian.me' }, addEventListener: (t, f) => (handlers[t] = f) };
  runInNewContext(sw, { self, fetch: async () => new Response('x', { headers: { 'Content-Type': 'text/html' } }), Request, Response, Headers, URL, console });
  const headers = async (url, mode, destination) => {
    let p;
    handlers.fetch({ request: { url, mode, destination, cache: 'default' }, respondWith: (x) => (p = x) });
    if (!p) return null;
    const h = Object.fromEntries((await p).headers);
    return [h['document-isolation-policy'], h['cross-origin-embedder-policy'], h['cross-origin-opener-policy']];
  };
  eq(await headers(embed, 'navigate', 'iframe'), ['isolate-and-require-corp', undefined, undefined], 'a frame');
  eq(await headers('https://1vcian.me/Vetro/app/?cpus=2', 'navigate', 'document'), [undefined, 'credentialless', 'same-origin'], 'the top level');
  eq(await headers(`${embed}&dip=0`, 'navigate', 'iframe'), [undefined, 'credentialless', 'same-origin'], 'a frame with dip=0');
  eq(await headers('https://1vcian.me/Vetro/app/main.mjs', 'cors', 'script'), [undefined, 'credentialless', 'same-origin'], 'a subresource');
  eq(await headers('https://f-droid.org/repo/org.example/en-US/icon.png', 'no-cors', 'image'), null, 'cross-origin image passes through untouched');
});

test('the app waits for the isolation reload before it starts (isolation.js vetroIsolation, ADR 0076)', async () => {
  const src = readFileSync(join(root, 'web/app/isolation.js'), 'utf8');
  // `sw`: what the browser's service worker container does: 'refused'
  // (register rejects), 'reload' (uncontrolled; coi-serviceworker reloads),
  // 'stale' (controlled, still not isolated), null (no service workers).
  // `storage`: sessionStorage's 'vetro-coi-reload' (null: never reloaded in
  // this tab), or 'throws'.
  const outcome = async ({ sw, isolated = false, framed = true, storage = null }) => {
    const window = { crossOriginIsolated: isolated, isSecureContext: true };
    window.top = framed ? {} : window;
    let reloads = 0;
    const listeners = {};
    const container = sw && {
      controller: sw === 'stale' ? {} : null,
      register: () => (sw === 'refused' ? Promise.reject(new Error('denied')) : Promise.resolve({})),
      ready: Promise.resolve({}),
      addEventListener: (t, f) => (listeners[t] = f),
    };
    const navigator = { hardwareConcurrency: 8, userAgentData: { brands: [{ brand: 'Chromium', version: '158' }], mobile: false }, ...(container ? { serviceWorker: container } : {}) };
    const u = new URL('https://1vcian.me/Vetro/app/?embed=1');
    const refuse = () => { throw new Error('SecurityError'); };
    const sessionStorage = storage === 'throws' ? { getItem: refuse, setItem: refuse } : { getItem: () => storage, setItem: (_k, v) => (storage = v) };
    runInNewContext(src, { window, navigator, location: { pathname: u.pathname, search: u.search, hash: u.hash, href: u.href, reload: () => reloads++ }, document: { currentScript: { src: 'https://1vcian.me/Vetro/app/isolation.js' } }, URLSearchParams, URL, sessionStorage, performance: { getEntriesByType: () => [] }, setTimeout, Promise });
    if (sw === 'reload') setTimeout(() => window.coi.doReload(), 10);
    const r = await Promise.race([window.vetroIsolation.then(() => 'started'), new Promise((ok) => setTimeout(() => ok('waiting'), 1500))]);
    return { r, reloads };
  };
  eq(await outcome({ sw: 'reload' }), { r: 'waiting', reloads: 1 }, 'a reload under way: the app is not started');
  eq(await outcome({ sw: 'refused' }), { r: 'started', reloads: 0 }, 'service workers refused in the frame: started at once, no reload');
  eq(await outcome({ sw: null }), { r: 'started', reloads: 0 }, 'no service workers: started at once');
  // The worker claimed the page before isolation.js ran (a first visit,
  // tests/web/isolation-first-visit.mjs): reloaded once per tab, not started.
  eq(await outcome({ sw: 'stale' }), { r: 'waiting', reloads: 1 }, 'controlled and not isolated, first time in the tab: one reload, the app not started');
  eq(await outcome({ sw: 'stale', storage: '1' }), { r: 'started', reloads: 0 }, 'controlled and not isolated after that reload: started after a moment');
  eq(await outcome({ sw: 'stale', storage: 'throws' }), { r: 'started', reloads: 0 }, 'controlled and not isolated, sessionStorage refused: no reload (no loop), started');
  eq(await outcome({ sw: 'reload', isolated: true }), { r: 'started', reloads: 0 }, 'already isolated: started at once');
  const start = readFileSync(join(root, 'web/app/start.mjs'), 'utf8');
  check(/await globalThis\.vetroIsolation;\s*await import\('\.\/main\.mjs'\)/.test(start), 'start.mjs waits for it before it loads the app');
});

test('product strings: the cold boot\'s measured time, Vetro never presented as Android (web/app)', () => {
  for (const f of ['web/app/main.mjs', 'web/app/index.html']) {
    const t = readFileSync(join(root, f), 'utf8');
    check(!/45 minutes/.test(t), `${f}: the old cold boot time`);
    check(/about 15 minutes with one core,? \(?about 10 with two/.test(t), `${f}: the time measured (ADR 0069)`);
  }
  const html = readFileSync(join(root, 'web/app/index.html'), 'utf8');
  check(!/faster Android/.test(html), 'the Connect guide does not sell "faster Android"');
});

test('embed protocol: the phone says when it takes requests (web/app/embed.mjs, docs/user/embedding.md)', () => {
  eq(EMBED_READY, { type: 'vetro:ready' }, 'the ready message');
  const main = readFileSync(join(root, 'web/app/main.mjs'), 'utf8');
  check(/if \(parent !== window\) parent\.postMessage\(EMBED_READY, '\*'\);/.test(main), 'the embedded app posts it to its parent');
  check(main.indexOf("addEventListener('message'") < main.indexOf('parent.postMessage(EMBED_READY'), 'after its listener is there');
  check(readFileSync(join(root, 'docs/user/embedding.md'), 'utf8').includes("{ type: 'vetro:ready' }"), 'documented');
});

test('the guest clock after a restore: AlarmManager first (the status bar follows at once), date as root after (web/node/android.mjs)', () => {
  const ms = 1796330000123;
  const cmd = clockCommand(ms);
  eq(cmd, 'cmd alarm set-time 1796330000123 >/dev/null 2>&1 || su 0 date -u @1796330000', 'the command, milliseconds computed in JS (the guest shell is 32-bit)');
  const sh = (alarmOk) => execFileSync('sh', ['-c', `cmd() { echo "alarm $3" >&2; return ${alarmOk ? 0 : 1}; }\nsu() { shift; echo "root $*"; }\n${cmd}`], { encoding: 'utf8' }).trim();
  eq(sh(true), '', 'AlarmManager set it: nothing else');
  eq(sh(false), 'root date -u @1796330000', 'refused: date as root');
  const worker = readFileSync(join(root, 'web/app/worker.mjs'), 'utf8');
  check(worker.includes("afterRestoreShells({ reread: rereadSystem ? REREAD_COMMAND : null, clock: cfg.restoreClock === false ? null : clockCommand(Date.now()), zone, tuning: tuningCommand() })"), 'the page sets it after every adb connection (after the cores, ADR 0074, 0084)');
});

test('live-path follows frames: the canvas is read only after a new frame, a change timed at its frame (tools/aosp/follow-frames.mjs)', async () => {
  // A fake page: frames drawn at the given page times; the screen's
  // signature is that of the last frame drawn. 100 ms polls, page clock = wall clock.
  const page = (frames, sigs, start = 1000) => {
    let now = start;
    let reads = 0;
    const drawn = () => frames.filter((t) => t <= now).length;
    return {
      f0: { n: 0, t: null, now: start },
      frame: async () => ({ n: drawn(), t: drawn() ? frames[drawn() - 1] : null, now }),
      sig: async () => { reads++; return sigs[drawn()]; },
      sleep: async (ms) => { now += ms; },
      wall: () => now,
      reads: () => reads,
    };
  };
  const A = [0, 0, 0, 0], B = [1, 1, 0, 0], C = [1, 1, 1, 1];
  // Frames at +130 ms (B) and +460 ms (C), then nothing: changed at the
  // first frame's time, settled at the last one's, 2 canvas reads in all.
  let p = page([1130, 1460], [A, B, C]);
  let r = await followFrames({ ...p, before: A, stillMs: 2000, limitMs: 10_000 });
  eq([r.changed, r.settled, r.frames, r.reads], [130, 460, 2, 2], 'timed at the frames, two reads');
  eq(p.reads(), 2, 'no canvas read without a new frame (the timer read it every 100 ms: about 25 times here)');
  // No frame at all: no canvas read, ends at the limit.
  p = page([], [A]);
  r = await followFrames({ ...p, before: A, limitMs: 3000 });
  eq([r.changed, r.settled, r.reads], [null, null, 0], 'nothing drawn, nothing read');
  // `until` already true before any frame: done at once, the end conditions unchanged.
  p = page([1250], [A, C]);
  let calls = 0;
  r = await followFrames({ ...p, before: A, until: async () => { calls++; return true; }, stillMs: 1000, limitMs: 10_000 });
  eq([r.done, r.changed, r.settled], [100, 250, 250], 'until at the first look, then the change at its frame');
  check(calls <= 1, `until evaluated ${calls} times after it held`);
  // A small change below minChange does not count as changed.
  p = page([1100], [A, [1, 0, 0, 0]]);
  r = await followFrames({ ...p, before: A, minChange: 0.3, limitMs: 2000 });
  eq(r.changed, null, 'below minChange');
});

test('live-path never hangs: a deadline that names what it waited for, a limit per wait (tools/aosp/watchdog.mjs)', async () => {
  const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));
  let hung = [];
  const w = watchdog({ deadlineMs: 120, onHang: (m) => hung.push(m) });
  w.waitingFor('adb shell: top -b');
  await sleep(200);
  eq(hung.length, 1, 'the deadline fired once');
  check(/^HUNG: not done after [\d.]+ min, waiting for adb shell: top -b since \d+ s$/.test(hung[0]), hung[0]);
  // A wait that never answers is cut at its limit, naming it; one that answers is not.
  const never = new Promise(() => {});
  const err = await w.limit(never, 50, 'page eval x').then(() => null, (e) => e.message);
  eq(err, 'no answer in 0.05 s: page eval x', 'limited');
  eq(await w.limit(Promise.resolve(7), 50, 'y'), 7, 'an answer in time passes');
  // stop() disarms it.
  hung = [];
  const w2 = watchdog({ deadlineMs: 50, onHang: (m) => hung.push(m) });
  w2.stop();
  await sleep(100);
  eq(hung.length, 0, 'stopped');
  const src = readFileSync(join(root, 'tools/aosp/live-path.mjs'), 'utf8');
  check(src.includes("const ev = (e, ms = EVAL_MS) => dog.limit(page.eval(e), ms") && !/await page\.waitFor\(/.test(src), 'live-path: every eval limited, every wait named');
});

test("a trap's Rust frames, the panic machinery left out (web/node/vetro.mjs, ADR 0107)", () => {
  const stack = ['RuntimeError: unreachable', '    at vetro_wasm.wasm.__rust_abort (wasm://w:wasm-function[1]:0x1)', '    at vetro_wasm.wasm.rust_panic (wasm://w:wasm-function[2]:0x2)',
    '    at vetro_wasm.wasm.core_panicking_panic_fmt (wasm://w:wasm-function[3]:0x3)', '    at vetro_wasm.wasm.Ram_with_consumers (wasm://w:wasm-function[4]:0x4)',
    '    at vetro_wasm.wasm.Board_with_cpus (wasm://w:wasm-function[5]:0x5)', '    at Machine.run (http://x/node/vetro.mjs:1:1)'].join('\n');
  eq(trapFrames(stack), 'vetro_wasm.wasm.Ram_with_consumers < vetro_wasm.wasm.Board_with_cpus', 'the frames under the panic, in order');
  eq(trapFrames('Error: core 1 failed\n    at x (y.mjs:1:1)'), 'Error: core 1 failed', 'no wasm frame: the first line');
});

test('first-action summary: when the restored phone stopped being busy, Worker shares (tools/aosp/first-action-summary.mjs, ADR 0084)', () => {
  const tl = [[0.4, -300], [3, -2700], [20, -18000], [38, -30000], [41, -8000], [43.7, 4], [45, 4], [46.5, 4], [48, 4], [49, 4], [51.5, -683], [54, 4]].map(([fromShownS, ahead]) => ({ fromShownS, ahead }));
  eq(busyUntil(tl), 43.7, 'the first point that stays within 0.5 s of the clock for 5 s');
  eq(busyUntil(tl.slice(0, 5)), null, 'never caught up');
  eq(median([3, null, 1, 2]), 2, 'median without nulls');
  const p = profileShares({ workers: [{ categories: { idle: 100, 'JIT modules (regions, dispatcher, runtime)': 450, 'vetro-wasm: vetro_cpu': 300, 'vetro-wasm: vetro_jit': 150, other: 0 } }] });
  eq([p.idle, p.translated, p.interpreter, p.compile], [0.1, 0.5, 0.333, 0.167], 'shares of the busy time');
});

test("vetro-files' CPU operation: cores 1-3 online or parked in place, nothing else (guest/kernel/initramfs/vetro-files.c, ADR 0084)", () => {
  const src = readFileSync(join(root, 'guest/kernel/initramfs/vetro-files.c'), 'utf8');
  const op = /\/\* cpu-op begin[^\n]*\n([\s\S]*?)\/\* cpu-op end \*\//.exec(src)?.[1];
  check(op && src.includes('case T_CPU:') && /T_CPU = 15,/.test(src), 'the operation, type 15');
  const dir = join(root, 'target', 'tmp', `cpu-op-${process.pid}`);
  mkdirSync(dir, { recursive: true });
  const sys = join(dir, 'sys');
  for (const c of [1, 2, 3]) {
    mkdirSync(join(sys, `cpu${c}`), { recursive: true });
    writeFileSync(join(sys, `cpu${c}`, 'online'), 'x');
  }
  writeFileSync(join(sys, 'online'), '0-2\n');
  writeFileSync(join(dir, 't.c'), `#include <errno.h>\n#include <fcntl.h>\n#include <stdio.h>\n#include <stdlib.h>\n#include <string.h>\n#include <unistd.h>\n${op}
int main(int argc, char **argv) { char m[64]; int e = cpu_set((unsigned)atoi(argv[1]), (unsigned)atoi(argv[2]), m, sizeof m); printf("%d %s", e, e ? "" : m); return 0; }\n`);
  execFileSync('cc', ['-Wall', '-Werror', `-DCPU_SYSFS="${sys}"`, '-o', join(dir, 't'), join(dir, 't.c')]);
  const run = (core, on) => execFileSync(join(dir, 't'), [String(core), String(on)], { encoding: 'utf8' });
  eq(run(3, 1), '0 0-2', 'core 3 online: written, the mask read back');
  eq(readFileSync(join(sys, 'cpu3', 'online'), 'utf8'), '1', 'in place: the file holds "1"');
  eq(run(1, 0), '0 0-2', 'core 1 parked');
  eq(readFileSync(join(sys, 'cpu1', 'online'), 'utf8'), '0', 'in place: "0"');
  for (const [core, on] of [[0, 1], [0, 0], [4, 1], [9, 1], [2, 2], [2, 255]]) eq(run(core, on), '22 ', `core ${core} value ${on}: EINVAL`);
  eq(readFileSync(join(sys, 'cpu2', 'online'), 'utf8'), 'x', 'refused: nothing written');
  const spec = readFileSync(join(root, 'docs/specs/files.md'), 'utf8');
  check(spec.includes('| 15 CPU |') && /without a version change/.test(spec) && /#define VERSION 2\n/.test(src), 'in the spec, the protocol version unchanged');
});

test('after a restore the cores come online through vetro-files, adb when the daemon cannot (web/node/android.mjs, ADR 0084)', async () => {
  // A fake daemon: the online mask after each request, or an older one (ENOSYS).
  const fake = (mode) => {
    const on = [true, false, false, false];
    const asked = [];
    return {
      asked,
      cpu(core, value) {
        asked.push([core, value]);
        if (mode === 'enosys') return Promise.reject(Object.assign(new Error('ENOSYS (38)'), { code: 'ENOSYS', errno: 38 }));
        if (mode === 'silent') return new Promise(() => {});
        on[core] = value;
        return Promise.resolve(on.map((v, i) => (v ? i : null)).filter((v) => v !== null).join(','));
      },
    };
  };
  const four = fake('ok');
  const r = await coresThroughFiles({ files: four, wanted: 4 });
  eq([r.via, r.online], ['files', '0,1,2,3'], 'four online through the daemon');
  eq(four.asked, [[1, true], [2, true], [3, true]], 'cores 1-3 asked at once');
  const two = fake('ok');
  eq((await coresThroughFiles({ files: two, wanted: 2 })).online, '0,1', 'two: cores 2-3 parked');
  eq(two.asked, [[1, true], [2, false], [3, false]], 'the others parked');
  const old = await coresThroughFiles({ files: fake('enosys'), wanted: 4 });
  eq([old.via, old.why], [null, 'ENOSYS'], 'an older daemon: adb does it');
  eq((await coresThroughFiles({ files: null, wanted: 4 })).why, 'no files channel', 'no files channel: adb');
  const silent = await coresThroughFiles({ files: fake('silent'), wanted: 4, waitMs: 30 });
  check(silent.via === null && /no answer/.test(silent.why), 'no answer in time: adb too');
  check(CORES_FILES_WAIT_MS >= 5000, 'a restored guest has seconds to answer');
  // The page: asked right after the restore; the adb shell only if the daemon did not.
  const w = readFileSync(join(root, 'web/app/worker.mjs'), 'utf8');
  check(w.indexOf('coresThroughFiles({ files, wanted: c.onlineCores ?? 1 })') > w.indexOf('if (c.files) openFiles();'), 'after the files channel opens at the restore');
  check(w.includes("if (cores && viaFiles?.via !== 'files')"), 'adb only as the fallback');
});

test('?clockwhen=idle: the guest clock waits for the guest to catch up, unless the phone is online (ADR 0084)', () => {
  const deadline = 100_000;
  check(clockDue({ online: true, aheadMs: -30_000, now: 0, deadline }), 'a network path: at once (TLS needs the date)');
  check(!clockDue({ online: false, aheadMs: -30_000, now: 50_000, deadline }), 'busy and behind the clock: it waits');
  check(clockDue({ online: false, aheadMs: -CLOCK_CAUGHT_UP_MS, now: 50_000, deadline }), 'caught up with the clock: set');
  check(clockDue({ online: false, aheadMs: 4, now: 50_000, deadline }), 'ahead (resting): set');
  check(clockDue({ online: false, aheadMs: -30_000, now: deadline, deadline }), 'never idle: set at the cap');
  check(CLOCK_DEFER_MS >= 30_000 && CLOCK_DEFER_MS <= 60_000, 'the cap: tens of seconds, not minutes');
  const worker = readFileSync(join(root, 'web/app/worker.mjs'), 'utf8');
  check(worker.includes('deadline: loopStartedAt + CLOCK_DEFER_MS') && worker.includes('clockDue({ online: !!gateway, aheadMs: aheadMs(), now: performance.now(), deadline: deferredRest.deadline })'), 'the page defers it by that rule');
  check(worker.includes("cfg.clockWhen === 'idle'"), 'only with ?clockwhen=idle (measured: the phone busy longer, ADR 0084)');
});

test('after a restore the cores come online first, in an adb shell of their own (ADR 0084)', () => {
  const cores = coresOnlineCommand(4);
  const { cores: first, rest } = afterRestoreShells({ cores, clock: clockCommand(1796330000123), zone: timeZoneCommand('Europe/Rome'), tuning: tuningCommand() });
  eq(first, cores, 'the cores command alone');
  check(!rest.includes('/sys/devices/system/cpu'), 'not in the clock shell');
  check(rest.indexOf('set-time') < rest.indexOf('set-timezone') && rest.indexOf('set-timezone') < rest.indexOf(TUNING_PROP), 'clock, zone, tuning in that order');
  eq(afterRestoreShells({ cores }).rest, null, 'nothing else: no second shell');
  eq(afterRestoreShells({ clock: 'true' }).cores, null, 'no hotplug: no cores shell');
  // The marks run in a real shell: guest seconds per command.
  const out = execFileSync('sh', ['-c', afterRestoreShells({ clock: 'true', zone: 'true', tuning: 'true' }).rest.replaceAll('/proc/uptime', '"$F"')], { encoding: 'utf8', env: { ...process.env, F: '/dev/null' } });
  eq(out.split('\n').filter(Boolean).map((l) => l.split(' ')[0]), ['at:start', 'at:clock', 'at:zone', 'at:tuning'], 'a mark after each');
  eq(restoreMarks('at:start 100.00\nat:clock 104.50\nat:zone 105.00\nat:tuning 105.25\n'), { clock: 4.5, zone: 0.5, tuning: 0.25 }, 'seconds per command');
  // ADR 0113: a damaged phone's cache dropped first, once.
  const dir = mkdtempSync(join(tmpdir(), 'reread-'));
  const fake = (name, body) => writeFileSync(join(dir, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  fake('getprop', `cat ${dir}/prop 2>/dev/null`);
  fake('setprop', `echo "$2" > ${dir}/prop`);
  fake('su', `echo "$*" >> ${dir}/su.log`);
  for (let i = 0; i < 2; i++) execFileSync('sh', ['-c', REREAD_COMMAND], { env: { ...process.env, PATH: `${dir}:${process.env.PATH}` } });
  eq(readFileSync(join(dir, 'su.log'), 'utf8'), '0 sh -c echo 3 > /proc/sys/vm/drop_caches\n', 'run once');
  rmSync(dir, { recursive: true });
  const all = afterRestoreShells({ reread: REREAD_COMMAND, clock: 'true' }).rest;
  check(all.indexOf(REREAD_PROP) > 0 && all.indexOf(REREAD_PROP) < all.indexOf('at:clock'), 'before the clock');
  // The page: the cores shell is awaited before the setup check, the rest after it.
  const worker = readFileSync(join(root, 'web/app/worker.mjs'), 'utf8');
  const i = worker.indexOf('await adb.shell(cores)');
  check(i > 0 && i < worker.indexOf('getprop ${SETUP_PROP}') && worker.indexOf('getprop ${SETUP_PROP}') < worker.indexOf('afterRestoreShells({ reread:'), 'cores, then the setup check, then the clock');
});

test("vetro-files' CPU operation: cores 1-3 online or parked in place, nothing else (guest/kernel/initramfs/vetro-files.c, ADR 0084)", () => {
  const src = readFileSync(join(root, 'guest/kernel/initramfs/vetro-files.c'), 'utf8');
  const op = /\/\* cpu-op begin[^\n]*\n([\s\S]*?)\/\* cpu-op end \*\//.exec(src)?.[1];
  check(op && src.includes('case T_CPU:') && /T_CPU = 15,/.test(src), 'the operation, type 15');
  const dir = join(root, 'target', 'tmp', `cpu-op-${process.pid}`);
  mkdirSync(dir, { recursive: true });
  const sys = join(dir, 'sys');
  for (const c of [1, 2, 3]) {
    mkdirSync(join(sys, `cpu${c}`), { recursive: true });
    writeFileSync(join(sys, `cpu${c}`, 'online'), 'x');
  }
  writeFileSync(join(sys, 'online'), '0-2\n');
  writeFileSync(join(dir, 't.c'), `#include <errno.h>\n#include <fcntl.h>\n#include <stdio.h>\n#include <stdlib.h>\n#include <string.h>\n#include <unistd.h>\n${op}
int main(int argc, char **argv) { char m[64]; int e = cpu_set((unsigned)atoi(argv[1]), (unsigned)atoi(argv[2]), m, sizeof m); printf("%d %s", e, e ? "" : m); return 0; }\n`);
  execFileSync('cc', ['-Wall', '-Werror', `-DCPU_SYSFS="${sys}"`, '-o', join(dir, 't'), join(dir, 't.c')]);
  const run = (core, on) => execFileSync(join(dir, 't'), [String(core), String(on)], { encoding: 'utf8' });
  eq(run(3, 1), '0 0-2', 'core 3 online: written, the mask read back');
  eq(readFileSync(join(sys, 'cpu3', 'online'), 'utf8'), '1', 'in place: the file holds "1"');
  eq(run(1, 0), '0 0-2', 'core 1 parked');
  eq(readFileSync(join(sys, 'cpu1', 'online'), 'utf8'), '0', 'in place: "0"');
  for (const [core, on] of [[0, 1], [0, 0], [4, 1], [9, 1], [2, 2], [2, 255]]) eq(run(core, on), '22 ', `core ${core} value ${on}: EINVAL`);
  eq(readFileSync(join(sys, 'cpu2', 'online'), 'utf8'), 'x', 'refused: nothing written');
  const spec = readFileSync(join(root, 'docs/specs/files.md'), 'utf8');
  check(spec.includes('| 15 CPU |') && /without a version change/.test(spec) && /#define VERSION 2\n/.test(src), 'in the spec, the protocol version unchanged');
});

test('no requests that can only fail: no prebuilt lookup without WebGL2, a missing prefetch list not asked again for a week (web/app/worker.mjs)', async () => {
  const now = Date.parse('2026-12-03T22:00:00Z');
  check(prefetchDue(null, now) && prefetchDue(undefined, now) && prefetchDue('nonsense', now) && prefetchDue(42, now), 'no record: asked');
  check(!prefetchDue('2026-12-03T21:00:00.000Z', now), 'missing an hour ago: not asked');
  check(!prefetchDue(new Date(now - PREFETCH_RECHECK_MS + 1000).toISOString(), now), 'missing six days ago: not asked');
  check(prefetchDue(new Date(now - PREFETCH_RECHECK_MS).toISOString(), now), 'a week later: asked again (a list published since is found)');
  check(prefetchDue('2027-01-01T00:00:00Z', now), 'a time in the future (clock changed): asked');
  const w = readFileSync(join(root, 'web/app/worker.mjs'), 'utf8');
  check(/async function startPrefetch\(layout\) \{\n\s*const key = phoneKey;\n(\s*\/\/.*\n)*\s*const given = cfg\.android\?\.prefetchList \?\? null;\n(.*\n){1,12}\s*const site = slow \? null : shipped;\n\s*if \(!given && !site && !prefetchDue\(await store\?\.loadNoPrefetch\(key\)/.test(w), 'the restore checks it first (unless ?prefetchlist= or the site gives one, ADR 0090)');
  check(w.includes('const url = given ?? (site ? new URL(`prefetch/${site}`, import.meta.url).href : bucket);'), 'order: ?prefetchlist=, the site\'s list, the bucket\'s (ADR 0090)');
  check(w.includes('const off = given ? null : prefetchWhyNot({ saveData: !!self.navigator?.connection?.saveData });\n  if (off) return'), 'Save-Data: no list fetched (ADR 0090)');
  check(w.includes('const slow = shipped ? prefetchWhyNot({ download: phoneDownload, site: true }) : null;'), 'the site\'s list only on the visit that downloaded the phone fast enough (ADR 0090)');
  check(w.includes('phoneDownload = { bytes: r.bytes, ms: r.ms };'), 'the phone\'s download is measured');
  check(w.includes("if (res.status === 404 && url === bucket) store?.saveNoPrefetch(key, new Date().toISOString())"), 'a 404 of the bucket\'s list is recorded next to the phone (not only in its next save: a phone restored as downloaded is never saved again)');
  const store = SnapshotStore.memory();
  await store.save('k', { size: 1 }, new Uint8Array(1));
  eq(await store.loadNoPrefetch('k'), null, 'nothing recorded');
  await store.saveNoPrefetch('k', '2026-12-03T21:00:00.000Z');
  eq(await store.loadNoPrefetch('k'), '2026-12-03T21:00:00.000Z', 'recorded');
  eq((await store.entries()).map((e) => e.key), ['k'], 'not a snapshot of its own');
  await store.saveNoPrefetch('k', null);
  eq(await store.loadNoPrefetch('k'), null, 'cleared');
  await store.saveNoPrefetch('k', '2026-12-03T21:00:00.000Z');
  await store.remove('k');
  eq(await store.loadNoPrefetch('k'), null, 'deleted with the phone');
  check(w.includes("download: c.android.prebuilt !== false && c.gpu === 'webgl'"), 'no lookup without WebGL2');
  check(w.includes("post({ type: 'prebuilt', state: 'missing', reason: 'no ready-made phone without WebGL2 graphics' });"), 'the cold boot still says why');
  check(!w.includes('status(`cold boot: ${phone.missing}`)'), 'no jargon in the status line');
  check(/Ready-made phones need the browser's WebGL2 graphics/.test(coldBootReason({ reason: 'no ready-made phone without WebGL2 graphics', gpu: null })), 'said in plain words');
});

test('the makers and stamp-prefetch.mjs write the info file\'s prefetch field (web/node/prebuilt.mjs, tools/aosp, ADR 0044)', () => {
  const info = { format: PREBUILT_FORMAT, version: 1, key: 'k'.repeat(32), size: 4, sha256: 's', chunk: PREBUILT_CHUNK, chunks: ['x'], meta: { app: 'flowit', apps: ['minesweeper', 'flowit'] }, measures: {} };
  const stamped = withPrefetch(info, false);
  eq(Object.keys(stamped), [...Object.keys(info), 'prefetch'], 'every field kept, in its order, the field last');
  eq([infoPrefetch(stamped), infoPrefetch(withPrefetch(stamped, true))], [false, true], 'read back; stamped again in place');
  eq(Object.keys(withPrefetch(withPrefetch(info, true), false)).filter((k) => k === 'prefetch').length, 1, 'once');
  let threw = 0;
  try { withPrefetch(info, 'no'); } catch { threw++; }
  try { withPrefetch({ format: 'x' }, false); } catch { threw++; }
  eq(threw, 2, 'a non-boolean and a non-info file refused');
  eq(sharedPrebuiltInfos(stamped, 'demo').map((c) => c.info.prefetch), [false, false], 'shared copies inherit it');
  for (const f of ['tools/aosp/prebuilt-chrome.mjs', 'tools/aosp/prebuilt-snapshot.mjs']) check(/prefetch: false \}/.test(readFileSync(join(root, f), 'utf8')), `${f} writes prefetch: false`);
  check(readFileSync(join(root, 'tools/aosp/upload-prefetch.sh'), 'utf8').includes('stamp-prefetch.mjs true'), 'upload-prefetch.sh says to stamp true and upload the info file again');
});

test('the info file says whether a prefetch list is published: no request for one that is not there (web/node/prebuilt.mjs, worker.mjs)', async () => {
  eq([infoPrefetch({ prefetch: true }), infoPrefetch({ prefetch: false }), infoPrefetch({}), infoPrefetch({ prefetch: 'yes' }), infoPrefetch(null)], [true, false, null, null, null], 'the field');
  const now = Date.parse('2026-12-04T10:00:00Z');
  eq(noPrefetchRecord({ prefetch: false }, now), '2026-12-04T10:00:00.000Z', 'none published: recorded as missing now');
  eq(noPrefetchRecord({ prefetch: true }, now), null, 'one published: a record of an earlier 404 cleared');
  eq(noPrefetchRecord({}, now), undefined, 'an info file made before the field: left as it is');
  // The first restore of a downloaded phone, as the worker runs it.
  const firstRestoreAsks = async (info, earlier = null) => {
    const store = SnapshotStore.memory();
    if (earlier) await store.saveNoPrefetch('phone', earlier);
    const record = noPrefetchRecord(info, now);
    if (record !== undefined) await store.saveNoPrefetch('phone', record);
    return prefetchDue(await store.loadNoPrefetch('phone'), now);
  };
  eq(await firstRestoreAsks({ prefetch: false }), false, 'prefetch: false: not asked (no 404)');
  eq(await firstRestoreAsks({ prefetch: true }, '2026-12-03T10:00:00Z'), true, 'prefetch: true: asked, even after an earlier 404 of the same phone');
  eq(await firstRestoreAsks({}), true, 'no field: asked, as before');
  eq(await firstRestoreAsks({}, '2026-12-03T10:00:00Z'), false, 'no field and a 404 this week: not asked, as before');
  // A week later the page asks again: a list published since is found.
  check(prefetchDue(noPrefetchRecord({ prefetch: false }, now), now + PREFETCH_RECHECK_MS), 'asked again a week later');
  // The field travels with the info file: its shared copies, and the lookup accepts it.
  const info = { format: PREBUILT_FORMAT, version: 1, key: 'k', size: 1, sha256: 's', chunk: PREBUILT_CHUNK, chunks: ['c'], meta: { apps: ['a', 'b'], app: 'b' }, prefetch: false };
  eq(prebuiltProblem(info, 'k'), null, 'an info file with the field is a usable one');
  check(sharedPrebuiltInfos(info, 'demo').every((x) => x.info.prefetch === false), 'the shared copies say it too');
  const w = readFileSync(join(root, 'web/app/worker.mjs'), 'utf8');
  check(/if \(phone\.found\) \{\n\s*const record = noPrefetchRecord\(phone\.found\.info\);\n\s*if \(record !== undefined\) await store\.saveNoPrefetch\(phoneKey, record\)/.test(w), 'the worker records it under the phone\'s key before the restore');
  const at = w.indexOf('noPrefetchRecord(phone.found.info)');
  check(at > 0 && at < w.indexOf('meta = await fetchPrebuilt(times, phone.found)'), 'before the download and the restore');
  check(/async function startPrefetch\(layout\) \{\n\s*const key = phoneKey;/.test(w), 'the prefetch reads the same key');
});

test("the guest's time zone is the visitor's, a checked IANA name only (web/node/android.mjs)", () => {
  eq(timeZoneCommand('Europe/Rome'), '[ "$(getprop persist.sys.timezone)" = Europe/Rome ] || { cmd alarm set-timezone Europe/Rome >/dev/null 2>&1 || su 0 cmd alarm set-timezone Europe/Rome >/dev/null 2>&1; }', 'the command');
  for (const tz of ['UTC', 'America/Argentina/Buenos_Aires', 'Etc/GMT+1', 'Etc/GMT-14', 'America/Port-au-Prince', 'America/North_Dakota/New_Salem']) {
    check(timeZoneCommand(tz)?.includes(` ${tz} `), `${tz} accepted`);
  }
  for (const tz of [undefined, null, '', 'Europe/Rome; reboot', '$(reboot)', '`id`', 'Europe/../x', '/etc/passwd', '-rf', 'Europe Rome', 'a/b/c/d/e', 'Europe/Rome\n', 'x'.repeat(65), 42]) {
    eq(timeZoneCommand(tz), null, `${JSON.stringify(tz)} refused`);
  }
  // In a shell: AlarmManager as adb's user first, as root if refused.
  const sh = (ok, zone = 'UTC') => execFileSync('sh', ['-c', `getprop() { echo ${zone}; }\ncmd() { echo "shell $*"; return ${ok ? 0 : 1}; }\nsu() { shift; echo "root $*"; }\n${timeZoneCommand('Asia/Tokyo').replaceAll(' >/dev/null 2>&1', '')}`], { encoding: 'utf8' }).trim();
  eq(sh(true), 'shell alarm set-timezone Asia/Tokyo', 'the shell user sets it');
  eq(sh(false), 'shell alarm set-timezone Asia/Tokyo\nroot cmd alarm set-timezone Asia/Tokyo', 'refused: as root');
  eq(sh(true, 'Asia/Tokyo'), '', 'already the guest\'s zone: nothing (no TIMEZONE_CHANGED, ADR 0084)');
  const worker = readFileSync(join(root, 'web/app/worker.mjs'), 'utf8');
  check(worker.includes('timeZoneCommand(Intl.DateTimeFormat().resolvedOptions().timeZone)'), "the page gives the visitor's zone");
  check(/time zone/i.test(readFileSync(join(root, 'docs/user/privacy.md'), 'utf8')), 'said in the privacy page');
});

test('the progress line in plain words: why a cold boot, no early download estimate, the blocked browser in a frame (web/app/launch.mjs)', async () => {
  check(/WebGL2 graphics, which this browser cannot give Vetro \(no WebGL2\)/.test(coldBootReason({ reason: 'no prebuilt snapshot for this vetro-wasm and image', gpu: 'swiftshader', why: 'no WebGL2' })), 'no WebGL2: the real reason');
  check(/asked for software graphics \(gpu=swiftshader\)/.test(coldBootReason({ reason: 'x', gpu: null })), 'gpu=swiftshader');
  eq(coldBootReason({ reason: 'no prebuilt snapshot for this vetro-wasm and image', gpu: 'webgl' }), 'There is no ready-made phone for this version of Vetro yet', 'no jargon');
  check(!/vetro-wasm/.test(coldBootReason({ reason: 'no prebuilt snapshot for this vetro-wasm and image', gpu: 'webgl' })), 'no "vetro-wasm"');
  eq(coldBootReason({ reason: 'no prebuilt snapshot for this vetro-wasm and image', gpu: 'webgl', profile: 'My tablet', prebuilt: false }), 'There is no ready-made phone for the "My tablet" device profile', 'the cause is the profile, not the version');
  eq(coldBootReason({ reason: 'no prebuilt snapshot for this vetro-wasm and image', gpu: 'webgl', profile: 'Light', prebuilt: true }), 'There is no ready-made phone for this version of Vetro yet', 'a published profile: the version');
  // The same reason from the app's folder and the image's is said once.
  const f = async (url) => ({ ok: false, status: 404, url });
  const r = await findPrebuiltIn(['https://r2.example/aosp/v1/apps/demo/', 'https://r2.example/aosp/v1/manifest.json'], 'k'.repeat(32), { fetch: f });
  eq(r.missing, 'no prebuilt snapshot for this vetro-wasm and image', 'one reason, not two');
  // The download estimate: none from the first half second.
  eq(downloadRate({ loaded: 13 << 20, resumedFrom: 0, ms: 500 }), null, '13 MiB in 0.5 s: too early');
  eq(downloadRate({ loaded: 64 << 20, resumedFrom: 0, ms: 1000 }), null, 'one second: too early');
  eq(downloadRate({ loaded: ETA_MIN_BYTES - 1, resumedFrom: 0, ms: 60_000 }), null, 'a few bytes in a minute: too early');
  eq(downloadRate({ loaded: (64 << 20) + (10 << 20), resumedFrom: 10 << 20, ms: 4000 }), (64 << 20) / 4, 'bytes since the resume, per second');
  check(ETA_MIN_MS >= 2000, 'at least two seconds');
  // A browser that cannot run Vetro: the frame says why (no notice below it there).
  const issues = browserIssues({ wasm: true, simd: false, tailCall: true, worker: true, bigint: true, mobile: false, brands: ['Google Chrome'], opfs: true, memoryGB: 8 });
  check(/see the notice below/.test(blockedLine(issues, false)), 'the page: the notice');
  check(/no WebAssembly SIMD/.test(blockedLine(issues, true)) && !/notice below/.test(blockedLine(issues, true)), 'the frame: the reason itself');
  const main = readFileSync(join(root, 'web/app/main.mjs'), 'utf8');
  check(/progress\(blockedLine\(issues, plan\.embed\), undefined, 'error'\);/.test(main) && /'\.\.\/docs\/troubleshooting\.html'/.test(main), 'the frame links to the troubleshooting guide');
  check(/const rate = downloadRate\(msg\);/.test(main) && /coldBootReason\(\{ reason: msg\.reason/.test(main), 'the page uses them');
  check(/vetroState\.profileWarning = `There is no device profile/.test(main) && /vetroState\.profileWarning \? `\$\{vetroState\.profileWarning\}\. Starting the phone…`/.test(main), 'an unknown profile is said on the progress line');
  check(/s\.persist\(\)\.then\(\(ok\) => \{ vetroState\.storage\.persisted = ok; \}/.test(main) && (main.match(/keepStorage\(\);/g) ?? []).length === 2, 'persistent storage asked once a phone is kept (download or save)');
});

test('the live demo warns phones and small computers before the download (web/site/live)', () => {
  const html = readFileSync(join(root, 'web/site/live/index.html'), 'utf8');
  const warnAt = html.indexOf('const fewGB = typeof navigator.deviceMemory');
  check(warnAt > 0 && warnAt < html.indexOf("document.getElementById('start').onclick"), 'decided on load, before Start');
  check(/navigator\.deviceMemory < 8/.test(html) && /userAgentData\?\.mobile/.test(html), 'memory and mobile');
  check(/textContent = 'Start anyway'/.test(html), 'the button says it');
});

test('image release: names, plan, index, sums, notes, site data (tools/release, ADR 0073)', () => {
  const V = 'android-15.0.0_r36-BP1A.250505.005.D1-fc198d7';
  eq([imageShort(V), releaseTag(V), releaseTag(V, 2)], ['fc198d7', 'image-fc198d7', 'image-fc198d7-r2'], 'short name and tags');
  let threw = false;
  try { releaseTag(V, 0); } catch { threw = true; }
  check(threw, 'revision 0 refused');
  eq(['boot.img', 'SHA256SUMS', 'web/disk.json', 'sources/README'].map(imageAssetName), ['boot.img', 'image-SHA256SUMS', 'web-disk.json', null], 'image asset names');
  const k = (c) => c.repeat(32);
  eq(phoneBaseName({ profile: 'phone-light', cores: 1, variant: 'demo', key: k('a') }), 'ready-phone-light-1core-demo-aaaaaaaa', 'demo phone');
  eq(phoneBaseName({ profile: 'light', cores: 4, key: k('b') }), 'ready-light-4core-bbbbbbbb', 'plain phone');
  const info = (key, profile, cpus, extra = {}) => ({
    key, size: 100 + cpus, sha256: k('c').repeat(2), chunk: 16 << 20, chunks: ['x'],
    parts: { android: V, width: profile === 'light' ? 960 : 540, height: profile === 'light' ? 600 : 960, config: 'cfg', format: 4, disk: { sha256: k('d').repeat(2), size: 1 } },
    meta: { savedAt: '2026-12-03T11:00:00.000Z', ...extra.meta }, measures: { profile, cpus, ...(cpus === 1 ? { jitHint: { bytes: 7 } } : {}) },
  });
  const def = {
    version: V, revision: 1,
    phones: [
      { key: k('1'), folder: 'snapshots', jit: true },
      { key: k('2'), folder: 'snapshots' },
      { key: k('1'), folder: 'apps/demo/snapshots', jit: true, variant: 'demo', aliases: ['apps/minesweeper/snapshots', 'apps/flowit/snapshots'] },
    ],
  };
  const infos = {
    [`${k('1')}@snapshots`]: info(k('1'), 'phone-light', 1),
    [`${k('2')}@snapshots`]: info(k('2'), 'light', 2),
    [`${k('1')}@apps/demo/snapshots`]: info(k('1'), 'phone-light', 1, { meta: { app: 'flowit', apps: ['minesweeper', 'flowit'] } }),
  };
  const manifest = { version: V, files: [{ path: 'boot.img', size: 5, sha256: k('e').repeat(2) }, { path: 'SHA256SUMS', size: 3, sha256: k('f').repeat(2) }, { path: 'sources/README', size: 600, sha256: k('9').repeat(2) }] };
  const plan = planRelease(def, manifest, infos, { diskJsonSha: k('d').repeat(2), diskHead: { size: 2, sha256: k('8').repeat(2) } });
  eq(plan.tag, 'image-fc198d7', 'tag');
  eq(plan.assets.map((a) => a.name), [
    'manifest.json', 'boot.img', 'image-SHA256SUMS', 'web-disk.json', 'web-disk-head.bin', 'gpl-sources-fc198d7.tar',
    'ready-phone-light-1core-11111111.snap', 'ready-phone-light-1core-11111111.json', 'ready-phone-light-1core-11111111.jit',
    'ready-light-2core-22222222.snap', 'ready-light-2core-22222222.json',
    'ready-phone-light-1core-demo-11111111.snap', 'ready-phone-light-1core-demo-11111111.json', 'ready-phone-light-1core-demo-11111111.jit',
    'ready-phone-light-1core-demo-11111111.minesweeper.json', 'ready-phone-light-1core-demo-11111111.flowit.json',
  ], 'every asset, flat and unique');
  const at = (n) => plan.assets.find((a) => a.name === n);
  eq(at('ready-phone-light-1core-demo-11111111.snap').paths, [`apps/demo/snapshots/${k('1')}.snap`], 'the demo phone on the bucket');
  eq(at('ready-phone-light-1core-demo-11111111.flowit.json').paths, [`apps/flowit/snapshots/${k('1')}.json`], 'its alias for Flowit');
  eq(at('ready-phone-light-1core-11111111.jit').size, 7, 'JIT hint size from the info file');
  eq(at('gpl-sources-fc198d7.tar').size, 512 + 1024 + 1024, 'the sources archive: header, data padded, end blocks');
  eq(plan.phones.map((p) => phoneUrl(p)), ['https://1vcian.me/Vetro/app/?profile=phone-light', 'https://1vcian.me/Vetro/app/?cpus=2', 'https://1vcian.me/Vetro/app/?demo=1&profile=phone-light'], 'start links');
  check(/Minesweeper and Flowit installed and running/.test(plan.phones[2].what), `demo phone described: ${plan.phones[2].what}`);
  // Refusals: a phone of another image, two phones with one name, an asset over 2 GiB.
  const bad = (f, what) => { let t = false; try { f(); } catch { t = true; } check(t, what); };
  bad(() => planRelease(def, manifest, { ...infos, [`${k('2')}@snapshots`]: { ...info(k('2'), 'light', 2), parts: { ...info(k('2'), 'light', 2).parts, android: 'other-abcdef0' } } }), 'another image refused');
  bad(() => planRelease({ ...def, phones: [def.phones[0], { ...def.phones[0] }] }, manifest, infos), 'a duplicate phone refused');
  bad(() => planRelease(def, { ...manifest, files: [{ path: 'super.img', size: 2 ** 31, sha256: 'x' }] }, infos), 'over 2 GiB refused');
  bad(() => planRelease(def, manifest, infos, { diskJsonSha: k('7').repeat(2) }), 'a phone for another disk map refused');
  // Index, sums, notes, gh command, site data.
  for (const a of plan.assets) a.sha256 ??= k('0').repeat(2), a.size ??= 1;
  const verification = { date: '2026-12-03T23:00:00.000Z', vetroCommit: '77232fe', chrome: '142', host: 'vm', source: 'release files', phones: plan.phones.map((p) => ({ name: p.name, pass: true, readySecs: 30, settingsSecs: 2, frames: 40, glErrors: 0 })) };
  const index = releaseIndex(plan, { verification, buildInfo: { vetro_rev: 'fc198d7', build_id: 'BP1A.250505.005.D1' } });
  check(index.verification.passed && index.phones.every((p) => p.verified?.pass), 'verification recorded per phone');
  const sums = sha256sums(plan.assets);
  eq(parseSums(sums).get('boot.img'), k('e').repeat(2), 'SHA256SUMS round trip');
  check(sums.split('\n').filter(Boolean).length === plan.assets.length, 'one line per asset');
  const notes = releaseNotes(index);
  for (const s of ['AOSP 15', 'ready-light-2core-22222222', 'gpl-sources-fc198d7.tar', 'GPL-2.0', 'fetch-image.mjs --tag image-fc198d7', '?manifest=', 'sha256sum -c SHA256SUMS', 'the live site runs', '| `ready-light-2core-22222222` | pass | ? s | 30 s |']) check(notes.includes(s), `notes mention ${s}`);
  check(!/Android image/i.test(notes), 'the notes do not call it an Android image');
  const cmd = ghCommand(index, '/s', { target: 'abc' });
  check(cmd.startsWith("gh release create 'image-fc198d7' --repo '1vcian/Vetro' --target 'abc'") && cmd.includes('--latest=false') && !cmd.includes('--prerelease') && cmd.endsWith("'/s/assets'/*"), cmd);
  const site = siteImageData(index);
  eq(site.phones[2].snap.url, 'https://github.com/1vcian/Vetro/releases/download/image-fc198d7/ready-phone-light-1core-demo-11111111.snap', 'site data: GitHub link');
  eq(site.phones[2].snap.mirror, `https://cdn.1vcian.me/aosp/${V}/apps/demo/snapshots/${k('1')}.snap`, 'site data: bucket mirror');
  eq(site.sources.name, 'gpl-sources-fc198d7.tar', 'site data: sources');
  const connect = siteConnectData({ tagName: 'connect-v1.0.0-rc.1', name: 'Vetro Connect 1.0.0-rc.1', isPrerelease: true, publishedAt: '2026-12-03T20:00:00Z', url: 'u', assets: [
    { name: 'vetro-connect-linux-x64.tar.gz', size: 3, digest: `sha256:${k('a').repeat(2)}`, url: 'l' }, { name: 'vetro-connect-windows-arm64.exe', size: 2, url: 'w' },
    { name: 'SHA256SUMS.txt', size: 1, url: 's' }, { name: 'other.bin', size: 1, url: 'o' }] }, { tagName: 'connect-v0.9.0', url: 'st' });
  eq(connect.files.map((f) => [f.os, f.arch, f.sha256]), [['windows', 'arm64', null], ['linux', 'x64', k('a').repeat(2)]], 'Connect files by platform, digest kept');
  eq([connect.version, connect.prerelease, connect.sums, connect.stable.version], ['1.0.0-rc.1', true, 's', '0.9.0'], 'Connect release');
});

test('image release: phones made with cores parked (tools/release, ADR 0074)', () => {
  const V = 'android-15.0.0_r36-BP1A.250505.005.D1-fc198d7';
  const k = (c) => c.repeat(32);
  const info = (key, profile, extra = {}) => ({
    key, size: 104, sha256: k('c').repeat(2), chunk: 16 << 20, chunks: ['x'],
    parts: { android: V, width: profile === 'light' ? 960 : 540, height: profile === 'light' ? 600 : 960, config: 'cfg', format: 4, disk: { sha256: k('d').repeat(2), size: 1 } },
    meta: { savedAt: '2026-12-04T11:00:00.000Z', ...extra.meta }, measures: { profile, cpus: 4, park: { online: '0', ms: 60000, topApp: '0' }, jitHint: { bytes: 9 } },
  });
  const def = { version: V, revision: 2, phones: [{ key: k('3'), folder: 'snapshots', jit: true }, { key: k('4'), folder: 'apps/demo/snapshots', jit: true, variant: 'demo', aliases: ['apps/flowit/snapshots'] }] };
  const infos = { [`${k('3')}@snapshots`]: info(k('3'), 'light'), [`${k('4')}@apps/demo/snapshots`]: info(k('4'), 'phone-light', { meta: { app: 'flowit', apps: ['minesweeper', 'flowit'] } }) };
  const manifest = { version: V, files: [{ path: 'boot.img', size: 5, sha256: k('e').repeat(2) }, { path: 'sources/README', size: 600, sha256: k('9').repeat(2) }] };
  const plan = planRelease(def, manifest, infos);
  eq([plan.tag, plan.phones.map((p) => [p.name, p.parked])], ['image-fc198d7-r2', [['ready-light-4core-33333333', 3], ['ready-phone-light-4core-demo-44444444', 3]]], 'four cores, three parked');
  eq(plan.phones.map((p) => phoneUrl(p)), ['https://1vcian.me/Vetro/app/', 'https://1vcian.me/Vetro/app/?demo=1&profile=phone-light'], 'start links leave the cores to the page');
  check(/3 of them parked/.test(plan.phones[0].what) && /started by default|starts by default/.test(plan.phones[0].what), `described: ${plan.phones[0].what}`);
  for (const a of plan.assets) a.sha256 ??= k('0').repeat(2), a.size ??= 1;
  const run = (name, label, pass = true) => ({ name, run: label, pass, why: pass ? null : 'x', readySecs: 30, settingsSecs: 2, frames: 40, glErrors: 0 });
  const runs = ['4 online', '2 online', '1 online', 'embed'];
  const verification = { date: '2026-12-04T23:00:00.000Z', vetroCommit: 'abc1234', chrome: '154', host: 'vm', source: 'release files', phones: [
    ...runs.map((r) => run(plan.phones[0].name, r)), ...runs.map((r, i) => run(plan.phones[1].name, r, i !== 3)),
  ] };
  const index = releaseIndex(plan, { verification });
  eq(index.phones.map((p) => [p.verified.pass, p.verified.runs.length]), [[true, 4], [false, 4]], 'every run counts');
  check(!index.verification.passed, 'one failed run: not publishable');
  const notes = releaseNotes(index);
  check(notes.includes('| `ready-light-4core-33333333` (2 online) | pass |') && notes.includes('(embed) | FAIL: x |') && notes.includes('every core count'), 'notes: one row per run');
  eq(siteImageData(index).phones.map((p) => p.parked), [3, 3], 'site data says parked');
  const noted = releaseIndex(plan, { verification: { ...verification, note: 'Checked with parallel cores held at one by default.' } });
  check(noted.verification.note && releaseNotes(noted).includes('Checked with parallel cores held at one by default.'), 'the verification note reaches the notes');
  check(!notes.includes('## Known issues'), 'no known issues: no section');
  const withIssues = releaseIndex({ ...plan, knownIssues: ['Three Settings screens close Settings on this phone.'] }, { verification });
  check(releaseNotes(withIssues).includes('## Known issues\n\n- Three Settings screens close Settings on this phone.'), 'the release definition\'s known issues reach the notes');
  const c60 = JSON.parse(readFileSync(join(root, "tools/release/image-c60d1ad.json"), "utf8"));
  check(/Connected devices, Accessibility, Safety & emergency/.test(c60.knownIssues[0]), 'c60d1ad names its three Settings screens');
  // check-phones.mjs's addresses: the embedded run names the phone's profile
  // (an embed without it starts phone-light: the light phone cold booted).
  const at = { app: 'http://127.0.0.1:1/app/', manifest: 'http://127.0.0.1:1/m.json' };
  const q = (u) => Object.fromEntries(new URL(u).searchParams);
  eq(q(checkUrl(plan.phones[0], { embed: true }, at)), { manifest: at.manifest, embed: '1', profile: 'light' }, 'light, embedded: profile named');
  eq(q(checkUrl(plan.phones[0], { cpus: 2 }, at)), { manifest: at.manifest, cpus: '2' }, 'light with 2 cores');
  eq(q(checkUrl(plan.phones[1], { embed: true }, at)), { manifest: at.manifest, embed: '1', profile: 'phone-light', demo: '1' }, 'the demo phone, embedded');
  eq(q(checkUrl(plan.phones[1], { embed: true, app: 'flowit' }, at)), { manifest: at.manifest, embed: '1', profile: 'phone-light', app: 'flowit' }, 'one of its apps, embedded as a site does');
  eq(q(checkUrl(plan.phones[1], { embed: true, app: 'flowit' }, { ...at, catalog: 'http://127.0.0.1:1/catalog/v1.json' })).catalog, 'http://127.0.0.1:1/catalog/v1.json', 'with the catalog the checker serves');
});

test('image release: the sources archive is plain, reproducible ustar (tools/release/lib.mjs)', async () => {
  const dir = join(root, 'target/tmp/release-tar');
  mkdirSync(join(dir, 'in'), { recursive: true });
  const long = `sources/aosp/vetro-patches/${'d'.repeat(60)}/${'e'.repeat(40)}/0001-a-patch-with-a-long-name.patch`;
  const files = [{ path: 'sources/README', body: 'readme\n' }, { path: long, body: 'x'.repeat(513) }, { path: 'sources/empty', body: '' }];
  files.forEach((f, i) => writeFileSync(join(dir, 'in', String(i)), f.body));
  const list = files.map((f, i) => ({ path: f.path, file: join(dir, 'in', String(i)) }));
  const a = await writeTar(join(dir, 'a.tar'), list);
  const b = await writeTar(join(dir, 'b.tar'), list);
  eq(a, b, 'same bytes twice');
  eq(readFileSync(join(dir, 'a.tar')).length, tarSize(files.map((f) => ({ size: f.body.length }))), 'size as planned');
  const entries = tarEntries(join(dir, 'a.tar'));
  eq(entries.map((e) => [e.path, e.size]), files.map((f) => [f.path, f.body.length]), 'entries back, long path through the prefix field');
  const buf = readFileSync(join(dir, 'a.tar'));
  eq(buf.subarray(entries[1].offset, entries[1].offset + 513).toString(), 'x'.repeat(513), 'data where the entry says');
  // The system's tar reads it too.
  const listed = execFileSync('tar', ['-tf', join(dir, 'a.tar')], { encoding: 'utf8' }).trim().split('\n');
  eq(listed, files.map((f) => f.path), 'tar -t lists it');
  const h = tarHeader('sources/README', 7);
  h[0] ^= 1;
  let threw = false;
  try { parseTarHeader(h); } catch { threw = true; }
  check(threw, 'a damaged header is refused');
  let deep = false;
  try { tarHeader(`${'p/'.repeat(90)}${'n'.repeat(101)}`, 1); } catch { deep = true; }
  check(deep, 'a path ustar cannot hold is refused');
});

test('the Downloads data has no link to a folder of the bucket, which has no listing (web/site/downloads/data.json, tools/release/lib.mjs)', () => {
  const data = JSON.parse(readFileSync(join(root, 'web/site/downloads/data.json'), 'utf8'));
  const links = [];
  const walk = (v) => {
    if (typeof v === 'string' && /^https?:\/\//.test(v)) links.push(v);
    else if (v && typeof v === 'object') Object.values(v).forEach(walk);
  };
  walk(data);
  const bucketHost = new URL(BUCKET_AOSP).host;
  eq(links.filter((u) => new URL(u).host === bucketHost && u.endsWith('/')), [], 'bucket links end in a file');
  check(links.some((u) => u.endsWith('/manifest.json') && new URL(u).host === bucketHost), 'the image\'s manifest on the bucket is linked');
  const page = readFileSync(join(root, 'web/site/downloads/index.html'), 'utf8');
  check(page.includes('m.bucketManifest') && !page.includes('m.bucket}'), 'the page links the manifest');
});

test('the Downloads page renders from its data, links on this site only for the app (web/site/downloads)', () => {
  const html = readFileSync(join(root, 'web/site/downloads/index.html'), 'utf8');
  const data = JSON.parse(readFileSync(join(root, 'web/site/downloads/data.json'), 'utf8'));
  check(/fetch\('data\.json'/.test(html) && !/api\.github\.com/.test(html), 'reads data.json, never the GitHub API');
  check(!/<script[^>]+src=/.test(html) && !/<link[^>]+stylesheet/.test(html), 'nothing loaded from elsewhere');
  check(data.connect?.files?.length >= 6 && data.connect.files.every((f) => /^[0-9a-f]{64}$/.test(f.sha256) && f.url.startsWith(`https://github.com/1vcian/Vetro/releases/download/${data.connect.tag}/`)), 'Connect: six files with sha256 and release links');
  check(!/Android image/i.test(html), 'no "Android image" on the page');
  if (data.image) {
    // AOSP 0.2 (ADR 0074 + native tablet-light): one four-core phone per prebuilt profile, and the demo phone.
    check(data.image.phones.length === 3 && data.image.phones.every((p) => p.cores === 4 && p.parked === 3 && p.snap.url.startsWith(`https://github.com/1vcian/Vetro/releases/download/${data.image.tag}/`)), 'the phone image: three phones, cores parked, release links');
    check(new Set(data.image.phones.map((p) => p.name)).size === 3, 'phone names unique');
  }
});

test('lazy restore: ranges, grouped pieces, side file head, blocking fetcher, background download (web/node/lazy.mjs, ADR 0078)', async () => {
  const r = new Ranges();
  r.add(10, 20);
  r.add(30, 40);
  r.add(20, 25);
  eq(r.list, [[10, 25], [30, 40]], 'merged');
  check(r.has(12, 25) && !r.has(24, 31), 'has');
  eq(r.gaps(0, 50), [[0, 10], [25, 30], [40, 50]], 'gaps');
  r.add(0, 50);
  eq(r.gaps(0, 50), [], 'no gaps');
  eq(groupPieces([{ piece: 3, at: 100, len: 10 }, { piece: 4, at: 110, len: 10 }, { piece: 9, at: 500, len: 5 }, { piece: 5, at: 120, len: 10 }], 25).map((g) => [g.at, g.len, g.pieces.length]),
    [[100, 20, 2], [500, 5, 1], [120, 10, 1]], 'contiguous pieces in order, at most 25 bytes');

  // A file of 3 chunks of 16 MiB + a tail: head = the first 20 MiB + 7 bytes,
  // then pieces of 1 MiB to the end.
  const size = 3 * PREBUILT_CHUNK + 12345;
  const snap = new Uint8Array(size);
  for (let i = 0; i < size; i += 4096) snap[i] = (i / 4096) & 255;
  const headLen = 20 * 2 ** 20 + 7;
  const side = new Uint8Array(60);
  side.set(new TextEncoder().encode('VETROLZY'));
  const dv = new DataView(side.buffer);
  dv.setUint32(8, 1, true);
  dv.setBigUint64(12, BigInt(size), true);
  dv.setBigUint64(36, BigInt(headLen), true);
  eq(lazyIndexHead(side), { snapLen: size, headLen }, 'side file head');
  let bad = false;
  try {
    lazyIndexHead(new Uint8Array(60));
  } catch {
    bad = true;
  }
  check(bad, 'not a side file');
  const chunks = [];
  for (let a = 0; a < size; a += PREBUILT_CHUNK) chunks.push(createHash('sha256').update(snap.subarray(a, Math.min(size, a + PREBUILT_CHUNK))).digest('hex'));
  const info = { size, chunks };
  const pieces = [];
  for (let at = headLen + 16, i = 0; at < size; at += 2 ** 20, i++) pieces.push({ piece: i, at, len: Math.min(2 ** 20, size - at) });
  // The module, as far as the download sees it: pieces in an order of first
  // use (backwards), each given once with the right bytes.
  const given = new Map();
  let restored = null;
  const m = {
    snapshotRestoreLazy: (head, index) => (restored = { head: head.slice(), index }),
    lazyNext: (max) => pieces.slice().reverse().filter((p) => !given.has(p.piece)).slice(0, max),
    lazyGive: (piece, bytes) => {
      const p = pieces[piece];
      // The module refuses a piece whose bytes are not its own.
      if (Buffer.compare(Buffer.from(bytes), Buffer.from(snap.subarray(p.at, p.at + p.len))) !== 0) throw new Error(`piece ${piece}: SHA-256 differs`);
      check(!given.has(piece), `piece ${piece} given twice`);
      given.set(piece, true);
      return 1;
    },
  };
  const requests = [];
  const fetchRange = async (url, { headers }) => {
    const [, a, b] = /bytes=(\d+)-(\d+)/.exec(headers.Range);
    requests.push([+a, +b + 1]);
    return { status: 206, arrayBuffer: async () => snap.slice(+a, +b + 1).buffer };
  };
  const file = new MemFile();
  const lp = new LazyPhone({ m, info, url: 'https://example.invalid/x.snap', index: side, file, fetch: fetchRange, digest: async (b) => createHash('sha256').update(b).digest('hex') });
  await lp.restore();
  check(restored && restored.head.length === headLen && Buffer.compare(Buffer.from(restored.head), Buffer.from(snap.subarray(0, headLen))) === 0, 'restored from the head');
  eq(requests, [[0, PREBUILT_CHUNK], [PREBUILT_CHUNK, 2 * PREBUILT_CHUNK]], 'whole checked chunks for the head');
  // A fault on the machine's thread: a blocking fetch, kept in the target.
  class FakeXhr {
    open(_m, _u, async) {
      check(async === false, 'synchronous');
    }
    setRequestHeader(_n, v) {
      [, this.a, this.b] = /bytes=(\d+)-(\d+)/.exec(v).map(Number);
    }
    send() {
      this.status = 206;
      this.response = snap.slice(this.a, this.b + 1).buffer;
    }
  }
  const src = lp.source(FakeXhr);
  check(given.has(0) && pieces.filter((p) => p.at + p.len <= 2 * PREBUILT_CHUNK).every((p) => given.has(p.piece)), 'pieces inside the head\'s chunks given at once');
  const p0 = pieces.find((p) => p.at >= 2 * PREBUILT_CHUNK);
  const view = new Uint8Array(p0.len);
  check(src(p0.piece, p0.at, view) && view[4096 - ((p0.at) % 4096)] === snap[p0.at + 4096 - (p0.at % 4096)], 'blocking fetch');
  given.set(p0.piece, true); // the module filled it from those bytes
  eq(lp.stats.waits, 1, 'one wait');
  requests.length = 0;
  await lp.run();
  check(lp.done && given.size === pieces.length, 'every piece given');
  check(requests.length && requests[0][0] === pieces[pieces.length - 1].at, 'in the order of first use');
  check(!requests.some(([a, b]) => a < p0.at + p0.len && b > p0.at && a >= p0.at), 'the faulted piece not fetched again');
  check(Buffer.compare(Buffer.from(file.bytes()), Buffer.from(snap)) === 0, 'the whole file kept, checked');
  // A reload half-way: what was kept is used again (the head's chunks
  // checked, not fetched), the rest arrives as before.
  {
    let saved = null;
    const half = new MemFile();
    const given2 = new Map();
    const m2 = { ...m, snapshotRestoreLazy: () => {}, lazyNext: (max) => pieces.filter((p) => !given2.has(p.piece)).slice(0, max), lazyGive: (piece) => given2.set(piece, true) };
    const a = new LazyPhone({ m: m2, info, url: 'x', index: side, file: half, fetch: fetchRange, digest: async (b) => createHash('sha256').update(b).digest('hex'), saveResume: async (st) => (saved = st) });
    await a.restore();
    check(saved?.lazy && saved.sha256 === undefined, 'resume state saved (no sha256 in this info)');
    requests.length = 0;
    given2.clear();
    const b2 = new LazyPhone({ m: m2, info, url: 'x', index: side, file: half, fetch: fetchRange, digest: async (b) => createHash('sha256').update(b).digest('hex'), resume: saved });
    await b2.restore();
    eq(requests, [], 'the head not fetched again after a reload');
    check(b2.resumed >= 2 * PREBUILT_CHUNK, `kept bytes used: ${b2.resumed}`);
  }
  // The background download in a fetcher "Worker" (here in-process) through
  // the shared pool: every piece given once, in the order of first use, the
  // whole file kept; a fault takes its piece from the pool. Three ways
  // (ADR 0078, the cost on a fast line): the module checks and the machine's
  // thread gives; the fetcher checks (WebCrypto) and the machine's thread
  // gives the piece as checked; the fetcher checks and gives it itself. A
  // piece damaged on the way is refused by the fetcher's check, then
  // fetched again and checked by the module.
  for (const mode of ['module checks', 'host checks', 'fetcher gives']) {
    given.clear();
    requests.length = 0;
    const file2 = new MemFile();
    const checkedGives = [];
    const sums = new Uint8Array(32 * pieces.length);
    for (const p of pieces) sums.set(createHash('sha256').update(snap.subarray(p.at, p.at + p.len)).digest(), 32 * p.piece);
    const mm = { ...m,
      lazySums: () => sums,
      lazyGive: (piece, bytes, checked) => {
        if (checked) checkedGives.push(piece);
        return m.lazyGive(piece, bytes);
      },
      lazyGiver: mode === 'fetcher gives' ? () => ({ fake: true }) : () => null,
      lazyGiverFree: () => {},
    };
    // One piece arrives damaged the first time it is asked for.
    const damaged = pieces[pieces.length - 3];
    let spoiled = false;
    const spoiling = async (url, opts) => {
      const r = await fetchRange(url, opts);
      const [, a, b] = /bytes=(\d+)-(\d+)/.exec(opts.headers.Range).map(Number);
      if (spoiled || a > damaged.at || b < damaged.at) return r;
      spoiled = true;
      const body = new Uint8Array(await r.arrayBuffer());
      body[damaged.at - a] ^= 1;
      return { status: 206, arrayBuffer: async () => body.buffer };
    };
    let workerStats = null;
    const fakeWorker = () => {
      const w = {
        terminate() {},
        postMessage(msg) {
          const store = attachStore(msg.shared, msg.lens);
          // The giver: the fake module's give from the fetcher's side.
          const give = msg.giver ? (piece, bytes) => m.lazyGive(piece, bytes) : null;
          const stats = {};
          fetchPieces({ url: msg.url, store, order: msg.order, inFlight: 2, fetch: spoiling, sums: msg.sums, give, stats,
            onArrived: (pieces, how) => w.onmessage({ data: { type: 'arrived', pieces, how } }) })
            .then(() => {
              workerStats = stats;
              w.onmessage({ data: { type: 'done', stats } });
            });
        },
      };
      return w;
    };
    const lp2 = new LazyPhone({ m: mm, info, url: 'x', index: side, file: file2, fetch: fetchRange, digest: async (b) => createHash('sha256').update(b).digest('hex'), fetcher: fakeWorker,
      hostCheck: mode !== 'module checks', giver: mode === 'fetcher gives' });
    await lp2.restore();
    check(lp2.store && lp2.coreSource.shared, 'a shared pool for the core Workers');
    const pf = pieces.find((p) => p.at >= 2 * PREBUILT_CHUNK && !given.has(p.piece));
    const running = lp2.run();
    // A fault while the fetcher runs: the pool, a wait for it, or its own fetch.
    const v = new Uint8Array(pf.len);
    check(lp2.source(FakeXhr)(pf.piece, pf.at, v) && Buffer.compare(Buffer.from(v), Buffer.from(snap.subarray(pf.at, pf.at + pf.len))) === 0, 'a fault gets its piece');
    given.set(pf.piece, true);
    await running;
    check(lp2.done && given.size === pieces.length, `${mode}: every piece given once`);
    check(lp2.stats.background > 0, `${mode}: pieces from the fetcher`);
    eq(lp2.stats.mode, mode, 'the mode');
    check(Buffer.compare(Buffer.from(file2.bytes()), Buffer.from(snap)) === 0, `${mode}: the whole file kept, checked`);
    check(spoiled, `${mode}: a piece arrived damaged`);
    if (mode === 'module checks') check(!checkedGives.length && workerStats.hashRefused === 0 && lp2.stats.refused === 1, 'nothing given as checked; the damaged piece refused by the module');
    else check(workerStats.hashRefused === 1 && !checkedGives.includes(damaged.piece), `${mode}: the damaged piece refused by the fetcher, given later unchecked`);
    if (mode === 'host checks') check(checkedGives.length > 0, 'pieces given as checked by the machine\'s thread');
    if (mode === 'fetcher gives') check(!checkedGives.length, 'the machine\'s thread gave none as checked: the fetcher gave them');
    check(lp2.stats.ramDoneMs > 0 && lp2.stats.ramDoneMs <= lp2.stats.completeMs, `${mode}: the RAM complete before the file's check`);
  }
  // A trap while giving (out of memory, a panic: the instance and maybe the
  // lazy lock in an unknown state): never called into again, and the
  // background download stops with the reason, on the fetcher's side and on
  // the machine's.
  {
    const store = PieceStore.create(pieces.length, 64, Math.max(...pieces.map((p) => p.len)));
    store.lens = pieces.map((p) => p.len);
    let calls = 0;
    let err = null;
    try {
      await fetchPieces({ url: 'x', store, order: pieces, inFlight: 1, fetch: fetchRange, onArrived: (ps) => ps.forEach((q) => store.take(q)),
        give: () => {
          calls++;
          throw new WebAssembly.RuntimeError('unreachable');
        } });
    } catch (e) {
      err = e;
    }
    check(/lazy giver trapped/.test(err?.message) && calls === 1, `the fetcher stops at a trap of its giver (${calls} calls, ${err?.message})`);
    let trapNow = false;
    let trapCalls = 0;
    const trapping = { ...m, lazySums: () => null, lazyGive: (piece, bytes) => {
      if (trapNow) {
        trapCalls++;
        throw new WebAssembly.RuntimeError('unreachable');
      }
      return m.lazyGive(piece, bytes);
    } };
    const fakeWorker = () => {
      const w = {
        terminate() {},
        postMessage(msg) {
          const st = attachStore(msg.shared, msg.lens);
          fetchPieces({ url: msg.url, store: st, order: msg.order, inFlight: 1, fetch: fetchRange, onArrived: (ps, how) => w.onmessage({ data: { type: 'arrived', pieces: ps, how } }) })
            .then(() => w.onmessage({ data: { type: 'done' } }), () => {});
        },
      };
      return w;
    };
    given.clear();
    const lp5 = new LazyPhone({ m: trapping, info, url: 'x', index: side, file: new MemFile(), fetch: fetchRange, digest: async (b) => createHash('sha256').update(b).digest('hex'), fetcher: fakeWorker, hostCheck: false });
    await lp5.restore();
    trapNow = true;
    let runErr = null;
    await lp5.run().catch((e) => (runErr = e));
    check(runErr instanceof WebAssembly.RuntimeError && trapCalls === 1, `the machine's side stops at the first trap while giving: ${runErr}, ${trapCalls} calls`);
  }
  // The machine stopped while the memory was still arriving (a blocking
  // fetch gave up): the page says why in words, not "unreachable".
  {
    const trap = new WebAssembly.RuntimeError('unreachable');
    check(/could not be downloaded \(no network for 10 minutes\); reload the page/.test(lazyStopText(trap, { done: false })), 'a trap while arriving: said in words');
    check(/could not be downloaded/.test(lazyStopText(new Error('core 2 stopped: RuntimeError: unreachable'), { done: false })), 'a core Worker\'s stop too');
    check(lazyStopText(trap, { done: true }) === null && lazyStopText(trap, null) === null && lazyStopText(new Error('other'), { done: false }) === null, 'otherwise the error as it is');
    const w = readFileSync(join(root, 'web/app/worker.mjs'), 'utf8');
    check(/const lazyText = lazyStopText\(e, lazyPhone\);\n\s*if \(lazyText\) \{\n\s*post\(\{ type: 'stopped', reason: lazyText/.test(w), 'the machine\'s stop uses it');
  }
  // A side file the module refuses (another snapshot's) is marked so the
  // page downloads the whole phone instead; one for another length is
  // refused before anything is downloaded.
  {
    const refusing = { ...m, snapshotRestoreLazy: () => {
      throw Object.assign(new Error('vetro_snapshot_restore_lazy: Corrupt: the side file is not this snapshot\'s'), { code: 'Corrupt' });
    } };
    const lp4 = new LazyPhone({ m: refusing, info, url: 'x', index: side, file: new MemFile(), fetch: fetchRange, digest: async (b) => createHash('sha256').update(b).digest('hex') });
    let err = null;
    try {
      await lp4.restore();
    } catch (e) {
      err = e;
    }
    check(err?.sideFile === true, `a refused side file is marked: ${err}`);
    let sized = null;
    try {
      new LazyPhone({ m, info: { ...info, size: info.size + 1 }, url: 'x', index: side, file: new MemFile() });
    } catch (e) {
      sized = e;
    }
    check(/side file for/.test(sized?.message), 'a side file for another length refused at once');
    const w = readFileSync(join(root, 'web/app/worker.mjs'), 'utf8');
    check(/if \(e\.sideFile\) \{\n\s*status\([^\n]*\n\s*return null;/.test(w), 'the page downloads the whole phone after a refused side file');
  }
  // A save while pieces are still missing (no background download): the
  // download stops being kept (its file closed: the save writes that file),
  // and a fault still gets its piece through the blocking fetch.
  {
    given.clear();
    const file3 = new MemFile();
    let closed = 0;
    const f3 = { getSize: () => file3.getSize(), read: (d, o) => file3.read(d, o), write: (b, o) => file3.write(b, o), truncate: (n) => file3.truncate(n), flush: () => {}, close: () => closed++ };
    const lp3 = new LazyPhone({ m, info, url: 'x', index: side, file: f3, fetch: fetchRange, digest: async (b) => createHash('sha256').update(b).digest('hex') });
    await lp3.restore();
    lp3.abandon();
    lp3.abandon();
    eq(closed, 1, 'the kept file closed once');
    const size = file3.getSize();
    const p3 = pieces.find((p) => p.at >= 2 * PREBUILT_CHUNK);
    const v3 = new Uint8Array(p3.len);
    check(lp3.source(FakeXhr)(p3.piece, p3.at, v3) && Buffer.compare(Buffer.from(v3), Buffer.from(snap.subarray(p3.at, p3.at + p3.len))) === 0, 'a fault after the abandon gets its piece');
    eq(file3.getSize(), size, 'nothing written after the abandon');
    const workerJs = readFileSync(join(root, 'web/app/worker.mjs'), 'utf8');
    check(/lazyPhone\.abandon\(\)/.test(workerJs) && /if \(!lp\.abandoned\) await lp\.target\.finish/.test(workerJs), 'a save before the whole phone arrived gives up keeping the download');
  }
  // A broken connection for a blocking fetch: retried, then given up.
  let calls = 0;
  class DeadXhr extends FakeXhr {
    send() {
      calls++;
      throw new Error('offline');
    }
  }
  const dead = syncRangeFetcher({ url: 'x', xhr: DeadXhr, giveUpMs: 300 });
  check(!dead(0, new Uint8Array(8)) && calls >= 2, `given up after ${calls} attempts`);
  // Each attempt has a timeout (a connection that stops answering), and the
  // page says it waits for the network when the machine's Worker is blocked.
  let timeout = null;
  class TimedXhr extends FakeXhr {
    send() {
      timeout = this.timeout;
      super.send();
    }
  }
  check(syncRangeFetcher({ url: 'x', xhr: TimedXhr, attemptMs: 1234 })(0, new Uint8Array(8)) && timeout === 1234, 'a timeout per attempt');
  const mainJs = readFileSync(join(root, 'web/app/main.mjs'), 'utf8');
  // Where the disk prefetch starts with a lazy restore: once the RAM is
  // complete by default, at once with `?prefetchat=restore` (measurements).
  {
    const w = readFileSync(join(root, 'web/app/worker.mjs'), 'utf8');
    check(/lazy: q\.get\('lazy'\) === '1'/.test(mainJs), 'lazy restore is opt-in by default (?lazy=1 enables)');
    check(/times\.restore = lp\.stats\.restoreMs/.test(w), 'lazyPrebuilt records times.restore for the restored status message');
    check(/prefetchAt: q\.get\('prefetchat'\) === 'restore' \? 'restore' : 'ram'/.test(mainJs), '?prefetchat parsed, ram the default');
    check(/if \(lazyPhone && c\.prefetchAt === 'restore'\) \{[^]*?startPrefetch\(sources\[0\]\);\n\s*\} else if \(lazyDone\) \{\n\s*lazyPhone\.ramDone\.then/.test(w), 'restore: at once; otherwise when the RAM is complete');
  }
  check(/msg\.lazy\s*\?\s*`Downloaded and verified the first \$\{mibText\(msg\.bytes\)\}/.test(mainJs), 'a lazy restore does not say the whole phone was downloaded');
  check(/performance\.now\(\) - lastStatsAt < LAZY_STALL_MS/.test(mainJs) && /progressNote\('lazy', 'Waiting for the network/.test(mainJs), 'the page says it waits for the network');
});

test('lazy restore: the order of first use shipped with the site (web/node/lazy.mjs, web/app/prefetch, ADR 0105)', async () => {
  // A side file as far as the order list sees it: its head, its piece count, its own SHA-256 at the end.
  const sideOf = (pieces, seed) => {
    const b = new Uint8Array(200);
    b.set(new TextEncoder().encode('VETROLZY'));
    const dv = new DataView(b.buffer);
    dv.setUint32(8, 1, true);
    dv.setUint32(52, pieces, true);
    b[100] = seed;
    b.set(createHash('sha256').update(b.subarray(0, 168)).digest(), 168);
    return b;
  };
  const side = sideOf(10, 1);
  eq(lazyIndexPieces(side), 10, 'piece count');
  eq(lazyIndexSum(side), createHash('sha256').update(side.subarray(0, 168)).digest('hex'), 'the side file\'s own SHA-256');
  const list = (o) => ({ format: LAZY_ORDER_FORMAT, version: 1, side: lazyIndexSum(side), pieces: 10, ...o });
  eq(lazyOrderPieces(list({ order: [[7, 2], [2, 1], [8, 1], 0] }), side), [7, 8, 2, 0], 'runs, repeats dropped');
  const refused = (o, s = side) => {
    try {
      lazyOrderPieces(o, s);
      return null;
    } catch (e) {
      return e.message;
    }
  };
  check(/another side file/.test(refused(list({ order: [] }), sideOf(10, 2))), 'another side file (same piece count): refused');
  check(/for 9 pieces/.test(refused(list({ pieces: 9, order: [] }))), 'another piece count: refused');
  check(/run/.test(refused(list({ order: [[9, 2]] }))) && /run/.test(refused(list({ order: [[-1, 1]] }))) && /run/.test(refused(list({ order: [[1.5, 1]] }))), 'a run outside the side file: refused');
  check(/not a lazy order/.test(refused({ ...list({ order: [] }), format: 'x' })) && /not a lazy order/.test(refused({ ...list({ order: [] }), version: 2 })), 'another format or version: refused');
  check(/without runs/.test(refused(list({ order: null }))), 'no runs: refused');
  // The background download's order: the site's first, then the module's.
  const ps = [0, 1, 2, 3, 4, 5].map((p) => ({ piece: p, at: 100 * p, len: 100 }));
  eq(firstUseOrder(ps, [4, 9, 1]).map((p) => p.piece), [4, 1, 0, 2, 3, 5], 'first use first; a piece the module has not listed skipped');
  eq(firstUseOrder(ps, null), ps, 'no order: unchanged');
  // LazyPhone without the fetcher Worker: its requests follow the site's order first.
  {
    const size = PREBUILT_CHUNK + 8 * 4096;
    const snap = new Uint8Array(size);
    for (let i = 0; i < size; i++) snap[i] = (i * 31) & 255;
    const headLen = PREBUILT_CHUNK - 16 - 4096;
    const head = new Uint8Array(200);
    head.set(sideOf(9, 3));
    const dv = new DataView(head.buffer);
    dv.setBigUint64(12, BigInt(size), true);
    dv.setBigUint64(36, BigInt(headLen), true);
    const pieces = [];
    for (let i = 0, at = headLen + 16; at < size; i++, at += 4096) pieces.push({ piece: i, at, len: Math.min(4096, size - at) });
    const given = new Set();
    const m = { snapshotRestoreLazy: () => {}, lazyNext: (max) => pieces.filter((p) => !given.has(p.piece)).slice(0, max), lazyGive: (p) => given.add(p) };
    const info = { size, chunks: [PREBUILT_CHUNK, size].map((b, c) => createHash('sha256').update(snap.subarray(c * PREBUILT_CHUNK, Math.min(size, b))).digest('hex')) };
    const requests = [];
    const fetchRange = async (url, { headers }) => {
      const [, a, b] = /bytes=(\d+)-(\d+)/.exec(headers.Range).map(Number);
      requests.push(a);
      return { status: 206, arrayBuffer: async () => snap.slice(a, b + 1).buffer };
    };
    const lp = new LazyPhone({ m, info, url: 'x', index: head, file: new MemFile(), fetch: fetchRange, digest: async (b) => createHash('sha256').update(b).digest('hex'), inFlight: 1, firstUse: [6, 3, 7] });
    await lp.restore();
    eq(lp.stats.firstUse, 3, 'the order counted');
    requests.length = 0;
    await lp.run();
    // Piece 0 lies in the head's chunk (given at once); then 6, 3, 7; then the rest.
    eq(requests.slice(0, 3), [pieces[6].at, pieces[3].at, pieces[7].at], 'the site\'s pieces first, in its order');
    check(lp.done && given.size === pieces.length, 'every piece given');
  }
  // The fetcher's requests on one event loop: a request waiting for pool
  // slots must not hold the response of one already on its way (a fault may
  // be waiting for that piece while the pool waits for the fault's thread).
  {
    const ps = Array.from({ length: 8 }, (_, i) => ({ piece: i, at: 100 * i, len: 100 }));
    const store = PieceStore.create(ps.length, 3, 100);
    store.lens = ps.map((p) => p.len);
    const t0 = performance.now();
    let landed = null;
    let freeing = false;
    const slow = async (url, { headers }) => {
      const [, a, b] = /bytes=(\d+)-(\d+)/.exec(headers.Range).map(Number);
      await new Promise((ok) => setTimeout(ok, a === 100 ? 300 : 5));
      return { status: 206, arrayBuffer: async () => new Uint8Array(b + 1 - a).buffer };
    };
    // Another thread frees the pool after 1.5 s whatever happens (so a
    // fetcher that blocks its own thread ends, late, instead of hanging).
    const { Worker: ThreadWorker } = await import('node:worker_threads');
    const freer = new ThreadWorker(`const { workerData: { sab, n, slots } } = require('node:worker_threads');
      const own = new Int32Array(sab, 4 * n, slots); const ctl = new Int32Array(sab, 4 * (n + slots), 4); const st = new Int32Array(sab, 0, n);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1500);
      for (let p = 0; p < n; p++) { const x = Atomics.load(st, p); if (x >= 0) { Atomics.store(st, p, -3); Atomics.store(own, x, -1); Atomics.add(ctl, 1, 1); Atomics.add(ctl, 0, 1); Atomics.notify(ctl, 0); } }`,
    { eval: true, workerData: store.shared });
    await fetchPieces({ url: 'x', store, order: ps, inFlight: 2, maxGroup: 100, fetch: slow,
      onArrived: (got) => {
        if (got.includes(1)) (landed = performance.now() - t0), (freeing = true);
        // Nobody takes the pieces until piece 1 is in (the machine's Worker blocked on it).
        if (freeing) for (let p = 0; p < ps.length; p++) store.take(p);
      } });
    await freer.terminate();
    check(landed !== null && landed < 700, `a piece on its way lands while another request waits for slots (${landed?.toFixed(0)} ms; 1000 ms and more when the wait blocked the fetcher)`);
  }
  // What the site ships: every order named, every one named shipped, each
  // bound to the side file published next to its phone (their SHA-256 and
  // piece counts, read from the bucket on 2026-12-19), and holding every
  // piece of the traces it was made from.
  const sides = {
    'android-15.0.0_r36-BP1A.250505.005.D1-160cb2d/snapshots/7d11bd86292c75a1667c5062cd80648a': ['4f42f603848c7b82dc0bd40291f77750fc27740b072f107a725f0a07f7129726', 9740],
    'android-15.0.0_r36-BP1A.250505.005.D1-160cb2d/snapshots/4fb6b9a2c85dc2cefd4b15e50f1ee653': ['503616e592bf1a45a6a18fc0e99d779d26fc328b68720477a010238bed246273', 9726],
    'android-15.0.0_r36-BP1A.250505.005.D1-160cb2d/apps/demo/snapshots/4fb6b9a2c85dc2cefd4b15e50f1ee653': ['5c343f3826043325eae640e9b43d53d968d50148b32833293b37ac3c9a286fe1', 9833],
  };
  const dir = join(root, 'web/app/prefetch');
  const files = [];
  const walk = (d) => { for (const e of readdirSync(join(dir, d), { withFileTypes: true })) { const p = d ? `${d}/${e.name}` : e.name; if (e.isDirectory()) walk(p); else if (p.endsWith('.lazy-order.json')) files.push(p); } };
  walk('');
  eq(files.sort(), [...SITE_LAZY_ORDERS].sort(), 'web/app/prefetch/lists.mjs names exactly the orders shipped');
  for (const rel of SITE_LAZY_ORDERS) {
    const phone = rel.replace('.lazy-order.json', '');
    check(!!sides[phone], `${rel}: a published side file this test knows`);
    const [sum, n] = sides[phone];
    const json = JSON.parse(readFileSync(join(dir, rel), 'utf8'));
    eq([json.format, json.version, json.side, json.pieces], [LAZY_ORDER_FORMAT, 1, sum, n], `${rel}: bound to its side file`);
    const fake = sideOf(n, 0);
    fake.set(Buffer.from(sum, 'hex'), 168);
    const order = lazyOrderPieces(json, fake);
    check(order.length > 0 && order.length < n, `${rel}: ${order.length} of ${n} pieces`);
    const at = new Set(order);
    const traces = join(root, 'tools/aosp/lazy-traces', phone);
    const tf = readdirSync(traces);
    check(tf.length > 0, `${rel}: its traces are kept`);
    for (const f of tf) {
      const t = JSON.parse(readFileSync(join(traces, f), 'utf8'));
      const miss = t.filter((p) => !at.has(p)).length;
      eq(miss, 0, `${rel}: every piece of ${f} is in it`);
    }
  }
  // The page: `?lazyorder=0` leaves it out; the Worker asks for it next to the disk lists.
  const w = readFileSync(join(root, 'web/app/worker.mjs'), 'utf8');
  check(/lazyOrder: q\.get\('lazyorder'\) !== '0'/.test(readFileSync(join(root, 'web/app/main.mjs'), 'utf8')), '?lazyorder=0 parsed, on by default');
  check(/cfg\.lazyOrder === false \? null : await siteLazyOrder\(base, index\)/.test(w) && /sitePrefetchList\(lazyIndexUrl\(base, snapKey\)\.replace\(/.test(w), 'the Worker looks up the site\'s order for the side file it restores with');
  check(/async function lazyPrebuilt\([^]*?if \(typeof SharedArrayBuffer === 'undefined'\) \{\n\s*status\('lazy restore not used: this page is not cross-origin isolated[^]*?return null;[^]*?lazyIndexUrl\(base, snapKey\)/.test(w), 'a page that is not cross-origin isolated downloads the whole phone, before asking for the side file');
  check(/if \(fetched > 16 << 20 && lp\.stats\.headMs > 0\) phoneDownload = \{ bytes: fetched, ms: lp\.stats\.headMs \};/.test(w), 'a lazy restore\'s head download gives the line\'s rate for the site\'s disk list');
});

test('screen rotation: the turned canvas and the touch mapping agree in all four rotations (ADR 0081)', () => {
  // Where a physical point of a w x h frame appears when the canvas is
  // turned by turnDegrees (CSS rotate: clockwise on the page, y down) about
  // its centre, in the shown box: what the visitor sees under the pointer.
  const onPage = (px, py, w, h, r) => {
    const a = (turnDegrees(r) * Math.PI) / 180;
    const x = px * w - w / 2;
    const y = py * h - h / 2;
    const [W, H] = shownSize(w, h, r);
    return [(x * Math.cos(a) - y * Math.sin(a) + W / 2) / W, (x * Math.sin(a) + y * Math.cos(a) + H / 2) / H];
  };
  const near = (a, b, what) => check(Math.abs(a[0] - b[0]) < 1e-9 && Math.abs(a[1] - b[1]) < 1e-9, `${what}: ${a} instead of ${b}`);
  for (const [w, h] of [[960, 600], [540, 960]]) {
    for (const r of [0, 1, 2, 3]) {
      for (const [px, py] of [[0, 0], [1, 0], [0, 1], [0.25, 0.1], [0.9, 0.7], [0.5, 0.5]]) {
        const seen = onPage(px, py, w, h, r);
        near(toShown(px, py, r), seen, `${w}x${h} rotation ${r}: (${px}, ${py}) shown`);
        // A press where the visitor sees that point reaches it.
        near(toPhysical(seen[0], seen[1], r), [px, py], `${w}x${h} rotation ${r}: a press on (${seen}) lands`);
      }
    }
  }
  // Android's ROTATION_90 is the display turned a quarter counterclockwise:
  // the page turns the canvas a quarter counterclockwise too (CSS 270
  // degrees), and the physical top-right corner is shown top-left. Which
  // way is right was checked on the guest (tests/web/browser-rotation.mjs).
  eq([0, 1, 2, 3].map(turnDegrees), [0, 270, 180, 90], 'CSS angles');
  eq(toShown(1, 0, 1), [0, 0], 'ROTATION_90: the physical top-right corner shown top-left');
  eq(toShown(0, 0, 3), [1, 0], 'ROTATION_270: the physical top-left corner shown top-right');
  eq(toPhysical(0.5, 0.5, 1), [0.5, 0.5], 'the centre stays');
  eq([normRotation(4), normRotation('3'), normRotation(-1), normRotation(null)], [0, 3, 0, 0], 'normRotation');
});

test('screen rotation: the layout rule (shown size, orientation, the page\'s keys)', () => {
  const light = (r, o) => screenLayout(960, 600, r, o);
  eq(light(0), { width: 960, height: 600, ratio: 1.6, orientation: 'landscape', turn: '', pageKeys: true }, 'light, not turned');
  eq(light(1), { width: 600, height: 960, ratio: 0.625, orientation: 'portrait', turn: '270', pageKeys: false }, 'light turned for a portrait app');
  eq(light(3).turn, '90', 'light turned the other way');
  eq(light(2), { width: 960, height: 600, ratio: 1.6, orientation: 'landscape', turn: '180', pageKeys: true }, 'upside down');
  const phone = screenLayout(540, 960, 1);
  eq([phone.orientation, phone.pageKeys, phone.turn], ['landscape', true, '270'], 'phone-light turned for a landscape app');
  eq(screenLayout(540, 960, 0).pageKeys, false, 'portrait: Android draws its own bar');
  // When the page knows whether the system draws its bar, that decides.
  eq([light(0, { systemBar: true }).pageKeys, light(1, { systemBar: false }).pageKeys], [false, true], 'systemBar decides');
});

test('screen rotation: the guest watcher (dex and command)', () => {
  const dex = rotationDex();
  eq(new TextDecoder().decode(dex.subarray(0, 4)), 'dex\n', 'a dex file');
  eq(createHash('sha256').update(dex).digest('hex'), ROTATION_DEX_SHA256, 'the dex build.sh wrote');
  check(dex.length < 4096, `small: ${dex.length} bytes`);
  // The default source's watcher (RotationTurn): its dex as build.sh wrote it, its command, its lines.
  const turnDex = rotationTurnDex();
  eq(new TextDecoder().decode(turnDex.subarray(0, 4)), 'dex\n', 'the turn watcher: a dex file');
  eq(createHash('sha256').update(turnDex).digest('hex'), ROTATION_TURN_DEX_SHA256, 'the turn watcher: the dex build.sh wrote');
  check(turnDex.length < 8192, `the turn watcher: small: ${turnDex.length} bytes`);
  check(ROTATION_TURN.startsWith(`kill -9 $(pidof ${ROTATION_PROCESS}) 2>/dev/null; `) && ROTATION_TURN.includes(`CLASSPATH=${ROTATION_TURN_DEX_PATH} exec app_process / --nice-name=${ROTATION_PROCESS} RotationTurn`), ROTATION_TURN);
  const turnSrc = readFileSync(join(root, 'web/node/rotation-watch/RotationTurn.java'), 'utf8');
  check(/out\("rotation " \+/.test(turnSrc) && /out\("shown " \+/.test(turnSrc) && /WindowInfosListener/.test(turnSrc) && /listener = null;/.test(turnSrc), 'RotationTurn prints rotation and shown, and drops its listener after a turn');
  // An old watcher (a restored phone's) stopped by name, not the shell running this.
  check(ROTATION_WATCH.startsWith(`kill -9 $(pidof ${ROTATION_PROCESS}) 2>/dev/null; `) && ROTATION_WATCH.includes(`CLASSPATH=${ROTATION_DEX_PATH} exec app_process / --nice-name=${ROTATION_PROCESS} RotationWatch`), ROTATION_WATCH);
  // The default source (rotate=1): an old logcat of this kind stopped first, WindowManager's text log
  // turned on, the current rotation read once in the watcher's format, then only new lines.
  check(ROTATION_LOG.startsWith('for p in $(pidof logcat)') && ROTATION_LOG.includes('enable-text WM_DEBUG_ORIENTATION')
    && ROTATION_LOG.includes("sed 's/mRotation=/rotation /'") && /exec logcat -v raw -T "\$t" .*'Display id=0 rotation changed to'$/.test(ROTATION_LOG), ROTATION_LOG);
  eq(parseRotationLine('rotation 1'), 1, 'the first line of either source');
  const src = readFileSync(join(root, 'web/node/rotation-watch/RotationWatch.java'), 'utf8');
  check(/watchRotation\(/.test(src) && /"rotation " \+/.test(src), 'the source prints what parseRotationLine reads');
});

test('the system\'s navigation keys: one rule for every profile and rotation (ADR 0081)', () => {
  // Measured on image fc198d7: light (533 dp, naturally landscape) has an
  // empty bar in every rotation (turned for Flowit: an empty 54-pixel bar
  // along the side); phone-light (portrait) draws its keys; tablet (600 dp)
  // by Launcher3's tablet rule (not measured: it has no ready-made phone).
  const P = { light: [960, 600, 180], default: [1280, 800, 240], 'phone-light': [540, 960, 240], phone: [720, 1280, 320], tablet: [1280, 800, 213] };
  const bar = (id, r) => systemNavBar(...P[id], r);
  eq([0, 1, 2, 3].map((r) => bar('light', r)), [false, false, false, false], 'light');
  eq([0, 1, 3].map((r) => bar('default', r)), [false, false, false], 'default');
  eq([0, 1, 3].map((r) => bar('phone-light', r)), [true, true, true], 'phone-light');
  eq([0, 1].map((r) => bar('tablet', r)), [true, true], 'tablet');
  eq(systemNavBar(960, 600, 160, 0), true, 'light at 160 dpi is a tablet (600 dp)');
  // The page's keys exactly when the system has none.
  eq(screenLayout(540, 960, 1, { systemBar: bar('phone-light', 1) }).pageKeys, false, 'phone-light turned: the system\'s side bar, no page keys');
  eq(screenLayout(960, 600, 0, { systemBar: bar('light', 0) }).pageKeys, true, 'light: page keys');
  eq(screenLayout(960, 600, 3, { systemBar: bar('light', 3) }).pageKeys, true, 'light turned for Flowit: still the page keys (the system\'s bar is empty)');
  // An image that draws its keys in landscape (Launcher3 patched; measured on c60d1ad): on a naturally
  // landscape phone they are there while it is not turned, and the bar along its side is empty when it is.
  eq([0, 1, 2, 3].map((r) => systemNavBar(...P.light, r, { landscapeKeys: true })), [true, false, false, false], 'light, patched image: the system\'s keys only unturned');
  eq([0, 1, 3].map((r) => systemNavBar(...P.default, r, { landscapeKeys: true })), [true, false, false], 'default, patched image');
  eq([0, 1, 3].map((r) => systemNavBar(...P['phone-light'], r, { landscapeKeys: true })), [true, true, true], 'phone-light, patched image: as before');
  eq(screenLayout(960, 600, 0, { systemBar: systemNavBar(...P.light, 0, { landscapeKeys: true }) }).pageKeys, false, 'light, patched image: no page keys on the home screen');
  eq(screenLayout(960, 600, 1, { systemBar: systemNavBar(...P.light, 1, { landscapeKeys: true }) }).pageKeys, true, 'light, patched image, turned by an app: the page keys');
  eq(landscapeNavKeys(DEFAULT_MANIFEST), false, '160cb2d uses native sw600dp tablet-light (Android handles nav bar natively)');
  eq(landscapeNavKeys('https://example.org/other/manifest.json'), false, 'an unknown image: the page keeps its keys');
  eq(landscapeNavKeys(`http://127.0.0.1:18080/aosp/${ANDROID_VERSIONS[0].version}/manifest.json`), false, 'the same image from a mirror (the version\'s directory): the same answer');
  eq(landscapeNavKeys(`http://127.0.0.1:18080/aosp/${ANDROID_VERSIONS[0].version}-x/manifest.json`), false, 'another directory is another image');

  // Connect local-viewer fallback URL for browsers (such as Safari) that block HTTPS-to-loopback.
  eq(connectLocalUrl('http://127.0.0.1:42951', 'abcdefghijklmnop'), 'http://127.0.0.1:42951/machine/app/#abcdefghijklmnop', 'connectLocalUrl builds same-origin loopback URL');
  eq(connectLocalUrl('http://127.0.0.1:42951/', 'abcdefghijklmnop'), 'http://127.0.0.1:42951/machine/app/#abcdefghijklmnop', 'connectLocalUrl trims trailing slash');
  eq(connectLocalUrl('https://evil.example:42951', 'abcdefghijklmnop'), null, 'connectLocalUrl rejects non-loopback gateway');
  eq(connectLocalUrl('http://127.0.0.1:42951', 'short'), null, 'connectLocalUrl rejects short/missing key');
  check(/Vetro Connect/.test(browserIssues({ wasm: true, simd: true, tailCall: true, worker: true, bigint: true, opfs: true, memoryGB: 8, brands: null, mobile: false })[0]?.text ?? ''), 'non-Chromium desktop notice mentions Vetro Connect');
});

test('screen rotation: the watcher\'s lines', () => {
  eq(['rotation 0', 'rotation 3', 'rotation 3\r', 'rotation 4', 'x rotation 1', ''].map(parseRotationLine), [0, 3, 3, null, null, null], 'lines');
  eq(['V/WindowManager(  608): Display id=0 rotation changed to 3 from 0, lastOrientation=1', 'Display id=2 rotation changed to 1 from 0, lastOrientation=1',
    'Display id=0 selected orientation SCREEN_ORIENTATION_PORTRAIT (1), got rotation ROTATION_270 (3)'].map(parseRotationLine), [3, null, null], 'WindowManager\'s text log');
});

test('screen rotation: on by default, ?rotate=0 off, the named sources (ADR 0081)', () => {
  eq([null, '', '1', 'log', 'watch', 'turn', '0', 'yes'].map(rotateSource), ['turn', 'turn', 'log', 'log', 'watch', 'turn', null, 'turn'], 'rotate= values');
  // The page reads it through rotateSource, and nothing else turns it on or off.
  const main = readFileSync(join(root, 'web/app/main.mjs'), 'utf8');
  check(/const ROTATE_SOURCE = rotateSource\(new URLSearchParams\(location\.search\)\.get\('rotate'\)\);/.test(main) && /const ROTATE = !!ROTATE_SOURCE;/.test(main), 'main.mjs: ROTATE from rotateSource');
  // The live page passes its own rotate= to the phone, and only a plain word.
  const live = readFileSync(join(root, 'web/site/live/index.html'), 'utf8');
  check(/rotate && \/\^\\w\+\$\/\.test\(rotate\) \? '&rotate=' \+ rotate : ''/.test(live), 'the live page passes rotate= through');
});

test('screen rotation: when the source starts (idle, cap, an app opened; ADR 0081)', () => {
  // The bare rule.
  eq(rotationStart({ adb: false, asked: true }), null, 'never before adb');
  eq(rotationStart({ adb: true, readyMs: null, asked: true }), 'app', 'an app opened: at once, even before the home screen');
  eq(rotationStart({ adb: true, readyMs: null, caughtUpMs: 1e6 }), null, 'idle before the phone is ready does not count');
  eq(rotationStart({ adb: true, readyMs: 1000, caughtUpMs: ROTATE_IDLE_MS - 1 }), null, 'idle, but not long enough');
  eq(rotationStart({ adb: true, readyMs: 1000, caughtUpMs: ROTATE_IDLE_MS }), 'idle', 'idle long enough');
  eq(rotationStart({ adb: true, readyMs: ROTATE_CAP_MS - 1 }), null, 'busy, before the cap');
  eq(rotationStart({ adb: true, readyMs: ROTATE_CAP_MS }), 'cap', 'busy until the cap');
  check(ROTATE_IDLE_MS >= 1000 && ROTATE_CAP_MS >= 45_000 && ROTATE_CAP_MS <= 180_000, 'idle hold and cap in range');

  // Over time: a restored phone, adb ready at 1 s, home already (restored at home).
  const run = (ticks, opts) => {
    const g = new RotationGate(opts);
    let at = null;
    for (const t of ticks) {
      if (t.ask) g.ask();
      const why = g.tick(t);
      if (why && at === null) at = { now: t.now, why };
    }
    return at;
  };
  const every = (from, to, f) => Array.from({ length: Math.floor((to - from) / 250) + 1 }, (_, i) => ({ now: from + i * 250, ...f(from + i * 250) }));
  // Caught up for a moment right after adb (before the flood), busy until 40 s, then idle.
  const restored = every(0, 120_000, (t) => ({ adb: t >= 1000, home: true, caughtUp: (t >= 1000 && t < 2000) || t >= 40_000 }));
  eq(run(restored), { now: 40_000 + ROTATE_IDLE_MS, why: 'idle' }, 'a restore: the first idle that lasts, not the blip after adb');
  // Never idle (a visitor who keeps the phone busy): the cap, from when the phone was ready.
  eq(run(every(0, 200_000, (t) => ({ adb: t >= 1000, home: true, caughtUp: false }))), { now: 1000 + ROTATE_CAP_MS, why: 'cap' }, 'never idle: the cap');
  // An app opened by the page at 10 s: at once.
  eq(run(every(0, 60_000, (t) => ({ adb: t >= 1000, home: true, caughtUp: false, ask: t === 10_000 }))), { now: 10_000, why: 'app' }, 'an app opened');
  // `?app=`: at once when adb is ready.
  eq(run(every(0, 60_000, (t) => ({ adb: t >= 1000, home: false, caughtUp: false })), { asked: true }), { now: 1000, why: 'app' }, '?app=');
  // A cold boot: idle before the home screen does not count; the cap runs from the home screen.
  eq(run(every(0, 300_000, (t) => ({ adb: t >= 5000, home: t >= 100_000, caughtUp: t < 100_000 }))), { now: 100_000 + ROTATE_CAP_MS, why: 'cap' }, 'a cold boot');
  // Once given, kept (a new adb connection restarts the source without waiting again).
  const g = new RotationGate({ asked: true });
  g.tick({ now: 0, adb: true });
  eq(g.tick({ now: 1, adb: false }), 'app', 'kept');

  // The Worker: the source starts only through the gate; the page's install and open ask for it.
  const worker = readFileSync(join(root, 'web/app/worker.mjs'), 'utf8');
  check(/if \(cfg\.rotate && a\.adbReady && a\.rotationGate\.why && !a\.rotationWatch/.test(worker), 'the Worker starts the source behind the gate');
  check(/if \(msg\.op === 'install' \|\| msg\.op === 'open'\) a\.rotationGate\.ask\(\);/.test(worker), 'install and open ask for it');
  check(/caughtUp: realtime && clockDue\(\{ aheadMs: aheadMs\(\), now, deadline: Infinity \}\)/.test(worker), 'idle is ADR 0084\'s rule, in a live real-time run');
  check(/rotateAtOnce: !!plan\.app,/.test(readFileSync(join(root, 'web/app/main.mjs'), 'utf8')), '?app= starts it at once');
});

test('screen rotation: the page turns with the guest\'s next frame (ADR 0081)', () => {
  // Event before frame: nothing until the frame, then the turn with it.
  let t = new TurnOnFrame(0);
  t.report(1, 1000);
  eq([t.shown, t.tick(1500)], [0, null], 'reported, no frame yet: still the old rotation');
  eq(t.frame(1800), { rotation: 1, why: 'frame', waitedMs: 800 }, 'the next frame turns it');
  eq([t.shown, t.frame(1900)], [1, null], 'later frames change nothing');
  // Frame before event: a frame drawn before the report does not turn anything.
  t = new TurnOnFrame(0);
  eq(t.frame(500), null, 'a frame with nothing reported');
  t.report(3, 600);
  eq(t.shown, 0, 'the report alone does not turn');
  eq(t.frame(700)?.rotation, 3, 'the frame after it does');
  // No frame until the cap: turned at the cap (guest time), not before.
  t = new TurnOnFrame(0);
  t.report(1, 10_000);
  eq(t.tick(10_000 + TURN_CAP_GUEST_MS - 1), null, 'before the cap');
  eq(t.tick(10_000 + TURN_CAP_GUEST_MS), { rotation: 1, why: 'cap', waitedMs: TURN_CAP_GUEST_MS }, 'at the cap');
  check(TURN_CAP_GUEST_MS >= 4000 && TURN_CAP_GUEST_MS <= 10_000, 'the cap is a few times the measured 1.7-2.0 guest s');
  // Two turns in a row before a frame: the last one wins, timed from the first.
  t = new TurnOnFrame(0);
  t.report(1, 100);
  t.report(3, 200);
  eq(t.frame(300), { rotation: 3, why: 'frame', waitedMs: 200 }, 'the newer report replaces the older');
  // Turned and back before any frame: nothing to show.
  t = new TurnOnFrame(0);
  t.report(1, 100);
  t.report(0, 150);
  eq([t.frame(200), t.tick(100_000), t.shown], [null, null, 0], 'turned and back before a frame');
  // The same rotation again keeps its first time (the cap is not pushed back).
  t = new TurnOnFrame(0);
  t.report(1, 0);
  t.report(1, 2000);
  eq(t.tick(TURN_CAP_GUEST_MS)?.why, 'cap', 'a repeated report does not restart the wait');
  // Restored turned: shown from the start (the saved rotation matches the saved frame).
  eq(new TurnOnFrame(3).shown, 3, 'restored turned');

  // The turn source (waitShown): the frames before `shown` are the old
  // orientation (job 00112), so only a frame after it turns the page.
  t = new TurnOnFrame(0, { waitShown: true });
  t.report(1, 1000);
  eq([t.frame(1100), t.frame(2000), t.tick(2500), t.shown], [null, null, null, 0], 'frames before shown: still the old rotation');
  t.composed(1, 2700);
  eq(t.frame(2750), { rotation: 1, why: 'frame', waitedMs: 1750 }, 'the first frame after shown turns it');
  // shown, and the turned frame already came before the line: turned at the grace.
  t = new TurnOnFrame(0, { waitShown: true });
  t.report(1, 0);
  t.composed(1, 1800);
  eq(t.tick(1800 + SHOWN_GRACE_GUEST_MS - 1), null, 'shown, waiting for a frame');
  eq(t.tick(1800 + SHOWN_GRACE_GUEST_MS), { rotation: 1, why: 'shown', waitedMs: 1800 + SHOWN_GRACE_GUEST_MS }, 'shown and no frame: turned after the grace');
  check(SHOWN_GRACE_GUEST_MS > 0 && SHOWN_GRACE_GUEST_MS < 1000, 'the grace is a fraction of a second');
  // shown never comes: the cap, in guest time.
  t = new TurnOnFrame(0, { waitShown: true });
  t.report(3, 500);
  eq([t.frame(600), t.tick(500 + TURN_CAP_GUEST_MS - 1)], [null, null], 'no shown: frames do not turn it');
  eq(t.tick(500 + TURN_CAP_GUEST_MS)?.why, 'cap', 'no shown: turned at the cap');
  // Retarget: turned to 1, then to 3 before shown; a shown for 1 does not turn the page.
  t = new TurnOnFrame(0, { waitShown: true });
  t.report(1, 0);
  t.report(3, 100);
  t.composed(1, 900);
  eq([t.frame(950), t.shown], [null, 0], 'shown for a rotation no longer wanted');
  t.composed(3, 1500);
  eq(t.frame(1600)?.rotation, 3, 'shown for the newer one turns it');
  // Turned and back before shown: nothing; and a shown whose report was lost counts as both.
  t = new TurnOnFrame(0, { waitShown: true });
  t.report(1, 0);
  t.report(0, 100);
  t.composed(0, 300);
  eq([t.frame(400), t.shown], [null, 0], 'turned and back before shown');
  t.composed(2, 500);
  eq(t.frame(600)?.rotation, 2, 'a shown without its report');
  // The source's lines.
  eq(['rotation 1', 'shown 3', 'shown 1 1766085', 'calls 7 1766086', 'rotation 4', 'shown'].map(parseTurnLine),
    [{ kind: 'rotation', rotation: 1 }, { kind: 'shown', rotation: 3 }, { kind: 'shown', rotation: 1 }, null, null, null], 'turn source lines');
  // The Worker posts the turn right before a frame and at the cap; the snapshot saves what is shown.
  const worker = readFileSync(join(root, 'web/app/worker.mjs'), 'utf8');
  check((worker.match(/turnWithFrame\('frame'\);\n\s+(post\(\{ type: 'frame3d'|const pixels = m\.displayCopy)/g) ?? []).length === 2, 'turnWithFrame before both frame paths');
  check(/a\.turn\.report\(r, /.test(worker) && /a\.turn\.composed\(r, /.test(worker) && !/post\(\{ type: 'rotation', rotation: r,/.test(worker), 'a reported rotation is never posted directly');
  check(/new TurnOnFrame\(0, \{ waitShown: c\.rotate === 'turn' \}\)/.test(worker), 'the turn source waits for shown');
});

test('soak verdicts (B5 repeated installs, B7 30-minute session: tools/aosp/soak-verdict.mjs)', () => {
  // Contract check: worker.mjs publishes guestSecs (not guestNs) in stats.
  const workerSrc = readFileSync(join(root, 'web/app/worker.mjs'), 'utf8');
  check(/\bguestSecs\s*:/.test(workerSrc), 'worker.mjs stats payload emits guestSecs');

  const step = (i, over = {}) => ({ round: Math.floor(i / 3) + 1, app: ['minesweeper', 'flowit', 'chromium'][i % 3], installed: true, opened: true, guestSecs: (i + 1) * 10, parallelCores: 4, stopped: null, ...over });
  const nine = Array.from({ length: 9 }, (_, i) => step(i));
  check(installsVerdict(nine, { expected: 9, minCores: 4 }).ok, '9 clean 4-core installs pass');
  check(!installsVerdict(nine.slice(0, 8), { expected: 9, minCores: 4 }).ok, 'fewer than 9 installs fail');
  check(!installsVerdict([step(0), step(1, { guestSecs: 10 })], { expected: 2, minCores: 4 }).ok, 'stalled guest clock fails B5');
  check(!installsVerdict([step(0), step(1, { guestSecs: null })], { expected: 2, minCores: 4 }).ok, 'missing guest clock fails B5');
  check(!installsVerdict([step(0), step(1, { opened: false })], { expected: 2, minCores: 4 }).ok, 'unopened app fails B5');
  check(!installsVerdict([step(0), step(1, { stopped: { reason: 'StorageFull' } })], { expected: 2, minCores: 4 }).ok, 'stopped machine fails B5');
  check(!installsVerdict([step(0, { parallelCores: 1 })], { expected: 1, minCores: 4 }).ok, 'too few cores fails B5');

  const ticks = [
    { atS: 0, adbOk: true, tapAnswered: true, guestSecs: 10, parallelCores: 4, stopped: null },
    { atS: 900, adbOk: true, tapAnswered: true, guestSecs: 910, parallelCores: 4, stopped: null },
    { atS: 1800, adbOk: true, tapAnswered: true, guestSecs: 1810, parallelCores: 4, stopped: null },
  ];
  check(sessionVerdict(ticks, { minDurationS: 1770, minCores: 4 }).ok, '30-minute session with moving clock and answered taps passes');
  check(!sessionVerdict(ticks.slice(0, 2), { minDurationS: 1770, minCores: 4 }).ok, 'short session fails B7');
  check(!sessionVerdict([ticks[0], { ...ticks[1], tapAnswered: false }, ticks[2]], { minDurationS: 1770, minCores: 4 }).ok, 'unanswered tap fails B7');
  check(!sessionVerdict([ticks[0], { ...ticks[1], guestSecs: ticks[0].guestSecs }, ticks[2]], { minDurationS: 1770, minCores: 4 }).ok, 'stalled clock fails B7');
  check(!sessionVerdict([ticks[0], { ...ticks[1], adbOk: false }, ticks[2]], { minDurationS: 1770, minCores: 4 }).ok, 'dead adb fails B7');
});

test('virtio-snd audio playback and volume keys (ABI 28: web/app/audio.mjs, keymap.mjs, android.mjs)', () => {
  eq(VOLUME_KEYS, { down: [114], up: [115] }, 'hardware volume keys match Linux KEY_VOLUMEDOWN/UP');
  eq(AUDIO_PARAMS, 'androidboot.audio.tinyalsa.ignore_output=false snd_aloop.index=1', 'tinyalsa output boot param');
  eq(imageHasAudio(DEFAULT_MANIFEST), true, '160cb2d enables virtio-snd audio by default');
  eq(imageHasAudio('https://example.org/other/manifest.json'), false, 'unknown/older image keeps DEV.SND off by default');
  check((machineDevices(DEV, { pointer: 'multitouch', net: true, files: true, gpu: 'webgl', snd: false }) & DEV.SND) === 0, 'snd off omits DEV.SND');
  check((machineDevices(DEV, { pointer: 'multitouch', net: true, files: true, gpu: 'webgl', snd: true }) & DEV.SND) === DEV.SND, 'snd on adds DEV.SND');

  // Same sample rate returns the input untouched.
  const same = new Float32Array([0.25, -0.25, 0.5, -0.5]);
  check(resampleStereo(same, 48000, 48000) === same, 'same-rate stereo resample is zero-copy');
  // 24 kHz -> 48 kHz doubles frame count and interpolates smoothly.
  const up = resampleStereo(new Float32Array([0, 1, 1, 0]), 24000, 48000);
  eq(up.length, 8, '2x upsample doubles interleaved stereo length');
  check(Math.abs(up[0] - 0) < 1e-6 && Math.abs(up[1] - 1) < 1e-6, 'first frame preserved');
  check(Math.abs(up[2] - 0.5) < 1e-6 && Math.abs(up[3] - 0.5) < 1e-6, 'midpoint linearly interpolated');

  // Ring buffer preserves order, pads silence on underrun, and caps latency.
  const ring = new AudioRing(8, 6);
  ring.push(new Float32Array([0.1, -0.1, 0.2, -0.2, 0.3, -0.3]));
  const l = new Float32Array(4);
  const r = new Float32Array(4);
  ring.pull(l, r);
  check(Math.abs(l[0] - 0.1) < 1e-6 && Math.abs(l[2] - 0.3) < 1e-6 && l[3] === 0 && r[3] === 0, 'pull drains in order and zero-pads underrun');
  ring.push(new Float32Array(20)); // 10 frames > trimFrames (6)
  eq(ring.len, 6, 'ring trims excess frames to cap latency');
  check(ring.droppedFrames === 4, `dropped excess frames (${ring.droppedFrames})`);
});

// ---- A saved phone exported to a file and imported back (ADR 0097) ----------

/** A synthetic snapshot of `size` bytes: the container's header (VETROSNP), then bytes from `seed`. */
function fakeSnap(size, seed, { format = 4, config = 0x0123456789abcdefn } = {}) {
  const b = new Uint8Array(size);
  for (let i = SNAPSHOT_HEAD; i < size; i++) b[i] = (i * 31 + seed) & 255;
  b.set(new TextEncoder().encode('VETROSNP'));
  const dv = new DataView(b.buffer);
  dv.setUint32(8, format, true);
  dv.setBigUint64(12, config, true);
  dv.setBigUint64(20, BigInt(size - SNAPSHOT_HEAD), true);
  return b;
}

const PF_KEY = 'a'.repeat(32);
const pfPage = (over = {}) => ({
  os: 'android', image: 'img-a', key: PF_KEY, machineKey: PF_KEY,
  keyParts: { width: 960, height: 600, ramMiB: 4096 }, snapshotFormat: 4, configHash: '0123456789abcdef', ...over,
});

/** The saved phone `key` of `store` exported as a Blob (both passes, as the Worker does). */
async function pfExport(store, page, key = page.key) {
  const meta = await store.loadMeta(key);
  const r = await store.openReader(key);
  try {
    const { header, bytes, size } = await exportHeader({ page, meta, readAt: r.readAt, now: new Date('2026-12-19T10:20:00Z') });
    const parts = [];
    await writePhoneFile({ header, bytes, readAt: r.readAt, write: async (v) => parts.push(v.slice()) });
    const blob = new Blob(parts);
    eq(blob.size, size, 'the file is the size the export announced');
    return { blob, header, dataAt: bytes.length };
  } finally {
    r.close();
  }
}

/** The same file with its header changed by `mutate` (a deep copy), the data as it was (or `data`). */
function pfRewrite({ blob, header, dataAt }, mutate, data = blob.slice(dataAt)) {
  const h = structuredClone(header);
  mutate(h);
  return new Blob([encodeHeader(h), data]);
}

/** Refused with `code`: returns the refusal. */
async function pfRefused(p, code, what) {
  let err = null;
  try {
    await p;
  } catch (e) {
    err = e;
  }
  check(err instanceof PhoneFileRefusal, `${what}: not refused (${err?.stack ?? 'went through'})`);
  eq(err.code, code, `${what}: the refusal`);
  return err;
}

test('saved phone file: export, then import into an empty browser, byte for byte (web/node/phonefile.mjs, ADR 0097)', async () => {
  const size = 2 * PHONE_CHUNK + 12345;
  const snap = fakeSnap(size, 7);
  const a = SnapshotStore.memory();
  await a.save(PF_KEY, { savedAt: '2026-12-19T10:00:00.000Z', why: 'requested', image: 'img-a', steps: '123', generations: [null], extra: 'dropped', from: 'https://evil.example/x/' }, snap);
  const { blob, header } = await pfExport(a, pfPage());
  eq(header.parts[0].sha256.length, 3, 'one hash per 16 MiB piece');
  eq([header.format, header.version, header.image, header.parts[0].size], ['vetro-phone', 2, 'img-a', size], 'the header states format, image and size');
  eq(exportName(header).replace(/-\d{4}\.vetrophone$/, ''), 'vetro-phone-img-a-2026-12-19', 'the file name');
  // The checks the page makes before it asks the visitor: nothing written (no store given).
  const checked = await checkPhoneFile({ file: blob, page: pfPage(), origin: 'https://bucket.example' });
  eq([checked.meta.savedAt, checked.header.parts[0].size], ['2026-12-19T10:00:00.000Z', size], 'checked before the question: its save time and size');
  await pfRefused(checkPhoneFile({ file: blob, page: pfPage({ image: 'img-b' }) }), 'other-image', 'checked before the question: another image');
  // Another browser: nothing saved there.
  const b = SnapshotStore.memory();
  const progress = [];
  const r = await importPhoneFile({ file: blob, page: pfPage(), store: b, origin: 'https://bucket.example', onProgress: (done, total) => progress.push([done, total]) });
  eq(r.key, PF_KEY, 'imported under the page key');
  const got = await b.load(PF_KEY);
  check(got && got.bytes.length === size && got.bytes.every((x, i) => x === snap[i]), 'the snapshot bytes, identical');
  eq(got.meta, { savedAt: '2026-12-19T10:00:00.000Z', why: 'requested', image: 'img-a', steps: '123', generations: [null], size }, 'the metadata: known fields only, `from` of another origin dropped');
  eq(progress.at(-1), [size, size], 'progress up to the whole part');
  // A file made before ADR 0113 (version 1) is still read.
  const bytes = new Uint8Array(await blob.arrayBuffer());
  const { dataAt } = await readPhoneHeader(blob);
  const older = encodeHeader({ ...header, version: 1 });
  new DataView(older.buffer).setUint32(8, 1, true);
  const c = SnapshotStore.memory();
  await importPhoneFile({ file: new Blob([older, bytes.subarray(dataAt)]), page: pfPage(), store: c });
  check((await c.load(PF_KEY)).bytes.every((x, i) => x === snap[i]), 'a version 1 file, imported');
  // Over a phone already saved there: replaced.
  await b.save(PF_KEY, { savedAt: 'old' }, fakeSnap(5000, 1));
  await importPhoneFile({ file: blob, page: pfPage(), store: b });
  eq((await b.loadMeta(PF_KEY)).savedAt, '2026-12-19T10:00:00.000Z', 'the older saved phone replaced');
});

test('saved phone file: every malformed, lying, foreign or damaged file is refused before the saved phone changes (ADR 0097)', async () => {
  const size = 2 * PHONE_CHUNK + 999;
  const src = SnapshotStore.memory();
  await src.save(PF_KEY, { savedAt: 'exported', image: 'img-a', generations: [null] }, fakeSnap(size, 3));
  const file = await pfExport(src, pfPage());
  const { blob, dataAt } = file;
  // The visitor's own saved phone, in an OPFS-like directory.
  const dir = new KillableDir();
  const store = new SnapshotStore(dir, null);
  const own = fakeSnap(4096 + 77, 9);
  await store.saveStream(PF_KEY, { savedAt: 'own' }, (write) => (write(own, 0), own.length));
  const untouched = async (what) => {
    const l = await store.load(PF_KEY);
    check(l?.meta.savedAt === 'own' && l.bytes.length === own.length && l.bytes.every((x, i) => x === own[i]), `${what}: the saved phone changed`);
    eq([...dir.files.keys()].sort(), [`${PF_KEY}.json`, `${PF_KEY}.snap`], `${what}: nothing left beside it`);
  };
  const imp = (f, page = pfPage(), more = {}) => importPhoneFile({ file: f, page, store, ...more });
  const prefix = (magic, version, hlen) => {
    const b = new Uint8Array(16);
    b.set(new TextEncoder().encode(magic));
    new DataView(b.buffer).setUint32(8, version, true);
    new DataView(b.buffer).setUint32(12, hlen, true);
    return b;
  };
  const cases = [
    ['empty', new Blob([]), 'not-phone-file'],
    ['a few bytes', new Blob([new Uint8Array(10)]), 'not-phone-file'],
    ['another file (a PNG)', new Blob([new Uint8Array([0x89, 0x50, 0x4e, 0x47, 13, 10, 26, 10, 0, 0, 0, 0, 0, 0, 0, 0, 1, 2])]), 'not-phone-file'],
    ['a snapshot itself, not an export', new Blob([fakeSnap(5000, 1)]), 'not-phone-file'],
    ['version 3 (newer)', new Blob([prefix('VETROPHN', 3, 2), '{}']), 'newer'],
    ['version 0', new Blob([prefix('VETROPHN', 0, 2), '{}']), 'not-phone-file'],
    ['header length past 1 MiB', new Blob([prefix('VETROPHN', 1, (1 << 20) + 1), new Uint8Array(100)]), 'damaged-header'],
    ['header cut', new Blob([prefix('VETROPHN', 1, 5000), '{"format":']), 'incomplete'],
    ['header not JSON', new Blob([prefix('VETROPHN', 1, 4), 'abcd']), 'damaged-header'],
    ['header not UTF-8', new Blob([prefix('VETROPHN', 1, 2), new Uint8Array([0xff, 0xfe])]), 'damaged-header'],
    ['header of another format', new Blob([prefix('VETROPHN', 1, 14), '{"format":"x"}']), 'not-phone-file'],
    ['truncated by one byte', blob.slice(0, blob.size - 1), 'incomplete'],
    ['truncated in half', blob.slice(0, Math.floor(blob.size / 2)), 'incomplete'],
    ['one byte too many', new Blob([blob, new Uint8Array(1)]), 'longer'],
    ['states a smaller part (lying size)', pfRewrite(file, (h) => { h.parts[0].size -= 1; h.meta.size -= 1; }), 'longer'],
    ['states a larger part (lying size)', pfRewrite(file, (h) => { h.parts[0].size += PHONE_CHUNK; h.meta.size += PHONE_CHUNK; h.parts[0].sha256.push('0'.repeat(64)); }), 'incomplete'],
    ['metadata size differs from the part', pfRewrite(file, (h) => { h.meta.size = 5; }), 'damaged-header'],
    ['hash list one short', pfRewrite(file, (h) => { h.parts[0].sha256.pop(); }), 'damaged-header'],
    ['a hash not hex', pfRewrite(file, (h) => { h.parts[0].sha256[0] = 'z'.repeat(64); }), 'damaged-header'],
    ['other piece size', pfRewrite(file, (h) => { h.parts[0].chunk = 1 << 20; }), 'damaged-header'],
    ['two parts', pfRewrite(file, (h) => { h.parts.push(h.parts[0]); }), 'damaged-header'],
    ['a part of another name', pfRewrite(file, (h) => { h.parts[0].name = 'overlay'; }), 'damaged-header'],
    ['key not a key', pfRewrite(file, (h) => { h.key = '../../x'; }), 'damaged-header'],
    ['key of another machine than it states', pfRewrite(file, (h) => { h.key = 'b'.repeat(32); }), 'damaged-header'],
    ['oversized (9 GiB stated)', pfRewrite(file, (h) => { h.parts[0].size = 9 * 2 ** 30; h.meta.size = h.parts[0].size; }), 'too-big'],
    ['another image', pfRewrite(file, (h) => { h.image = 'img-old'; }), 'other-image'],
    ['the Linux demo', pfRewrite(file, (h) => { h.os = 'linux'; h.image = null; }), 'other-os'],
    ['another snapshot format', pfRewrite(file, (h) => { h.snapshot.format = 3; }), 'other-vetro'],
    ['another device profile', pfRewrite(file, (h) => { h.machineKey = 'c'.repeat(32); h.key = h.machineKey; h.keyParts = { width: 1080, height: 2400, ramMiB: 4096 }; }), 'other-profile'],
    ['another machine', pfRewrite(file, (h) => { h.machineKey = 'c'.repeat(32); h.key = h.machineKey; }), 'other-machine'],
    ["an app's phone", pfRewrite(file, (h) => { h.key = `${PF_KEY}-minesweeper`; }), 'other-phone'],
    ['another configuration hash', pfRewrite(file, (h) => { h.snapshot.configHash = 'f'.repeat(16); }), 'other-machine'],
    ['disks kept apart', pfRewrite(file, (h) => { h.meta.generations = [3]; }), 'disks-apart'],
  ];
  for (const [what, f, code] of cases) {
    const e = await pfRefused(imp(f), code, what);
    check(/Your saved phone was not changed\.$/.test(refusalText(e)), `${what}: the sentence ends saying so: ${refusalText(e)}`);
    await untouched(what);
  }
  // The visitor's words for another image (ADR 0087).
  const other = await pfRefused(imp(pfRewrite(file, (h) => { h.image = 'img-old'; })), 'other-image', 'another image');
  eq(refusalText(other), 'This file holds a phone of system img-old, and this page runs system img-a. A saved phone runs only on the system it was saved with. Your saved phone was not changed.', 'the sentence for another image');
  // The snapshot inside, with hashes that match (a crafted file): its own header is checked.
  const crafted = async (edit) => {
    const bytes = new Uint8Array(await blob.slice(dataAt).arrayBuffer());
    edit(new DataView(bytes.buffer), bytes);
    const sha = [];
    for (let at = 0; at < bytes.length; at += PHONE_CHUNK) sha.push(await sha256Hex(bytes.subarray(at, Math.min(bytes.length, at + PHONE_CHUNK))));
    return pfRewrite(file, (h) => { h.parts[0].sha256 = sha; }, bytes);
  };
  for (const [what, edit] of [
    ['inner magic', (dv, b) => { b[0] = 0; }],
    ['inner version', (dv) => dv.setUint32(8, 5, true)],
    ['inner configuration', (dv) => dv.setBigUint64(12, 1n, true)],
    ['inner length', (dv) => dv.setBigUint64(20, 10n, true)],
  ]) {
    await pfRefused(imp(await crafted(edit)), 'not-snapshot', what);
    await untouched(what);
  }
  // A damaged piece (no new hashes): refused while writing, the partial file removed.
  const bytes = new Uint8Array(await blob.arrayBuffer());
  bytes[dataAt + PHONE_CHUNK + 5] ^= 1;
  const dmg = await pfRefused(imp(new Blob([bytes])), 'damaged-data', 'a damaged piece');
  eq(dmg.details.at, PHONE_CHUNK, 'the damaged piece named');
  await untouched('a damaged piece');
  // The file cannot be read any more halfway (the visitor deleted it).
  let reads = 0;
  const vanishing = { size: blob.size, slice: (a, b) => ({ arrayBuffer: async () => { if (++reads > 4) throw new Error('NotFoundError'); return blob.slice(a, b).arrayBuffer(); } }) };
  await pfRefused(imp(vanishing), 'read-failed', 'a file gone halfway');
  await untouched('a file gone halfway');
  // No room (ADR 0088): refused before writing.
  const room = await pfRefused(imp(blob, pfPage(), { estimate: async () => ({ quota: 100 << 20, usage: 90 << 20 }) }), 'no-room', 'no room');
  check(/not enough room/.test(refusalText(room)), 'the words for no room');
  await untouched('no room');
  // With room, and nothing else wrong: it goes through.
  await imp(blob, pfPage(), { estimate: async () => ({ quota: 2 ** 40, usage: 0 }) });
  eq((await store.loadMeta(PF_KEY)).savedAt, 'exported', 'the valid file imported after all the refusals');
  // An export of a phone whose disks are kept apart (the Linux demo with overlays): refused.
  const lin = SnapshotStore.memory();
  await lin.save(PF_KEY, { generations: [4] }, fakeSnap(5000, 1));
  await pfRefused(pfExport(lin, pfPage({ os: 'linux', image: null })), 'disks-apart', 'export with overlays');
});

test('saved phone file: an import killed at any step leaves the saved phone, old or new, whole (ADR 0097, ADR 0091 swap)', async () => {
  const size = PHONE_CHUNK + 500;
  const src = SnapshotStore.memory();
  await src.save(PF_KEY, { savedAt: 'new' }, fakeSnap(size, 2));
  const { blob } = await pfExport(src, pfPage());
  const own = fakeSnap(3000, 1);
  const outcomes = new Set();
  let k = 1;
  for (; k < 500; k++) {
    const dir = new KillableDir();
    await new SnapshotStore(dir, null).saveStream(PF_KEY, { savedAt: 'old' }, (write) => (write(own, 0), own.length));
    dir.ops = 0;
    dir.killAt = k;
    try {
      await importPhoneFile({ file: blob, page: pfPage(), store: new SnapshotStore(dir, null) });
    } catch (e) {
      if (!dir.dead) throw e;
    }
    const killed = dir.dead;
    dir.restart();
    const store = new SnapshotStore(dir, null);
    const l = await store.load(PF_KEY);
    check(l?.meta.savedAt === 'old' || l?.meta.savedAt === 'new', `killed at step ${k}: no saved phone (${JSON.stringify(l?.meta)}; files ${[...dir.files.keys()]})`);
    const want = l.meta.savedAt === 'old' ? own : fakeSnap(size, 2);
    check(l.bytes.length === want.length && l.bytes.every((x, i) => x === want[i]), `killed at step ${k}: the ${l.meta.savedAt} phone's bytes`);
    outcomes.add(l.meta.savedAt);
    if (!killed) break;
  }
  eq([...outcomes].sort(), ['new', 'old'], `both outcomes met across ${k} kill points`);
});

test('saved phone file: export and import stream, 512 MiB through 16 MiB pieces (ADR 0097)', () => {
  // In a Node of its own with the collector at hand: the ArrayBuffers held
  // above the start while a 512 MiB snapshot, which exists nowhere whole
  // (each piece made when read), is exported and imported.
  const lib = new URL('../../web/node/phonefile.mjs', import.meta.url).href;
  const code = `
    import { exportHeader, importPhoneFile, PHONE_CHUNK, SNAPSHOT_HEAD, writePhoneFile } from ${JSON.stringify(lib)};
    const size = 32 * PHONE_CHUNK;
    const piece = (view, at) => {
      view.fill((at / PHONE_CHUNK) & 255);
      if (at !== 0) return;
      view.set(new TextEncoder().encode('VETROSNP'));
      const dv = new DataView(view.buffer, view.byteOffset);
      dv.setUint32(8, 4, true);
      dv.setBigUint64(12, 0x0123456789abcdefn, true);
      dv.setBigUint64(20, BigInt(size - SNAPSHOT_HEAD), true);
    };
    const page = { os: 'linux', image: null, key: 'a'.repeat(32), machineKey: 'a'.repeat(32), keyParts: null, snapshotFormat: 4, configHash: '0123456789abcdef' };
    gc();
    const base = process.memoryUsage().arrayBuffers;
    let peak = 0;
    const sample = () => (peak = Math.max(peak, process.memoryUsage().arrayBuffers - base));
    const { header, bytes } = await exportHeader({ page, meta: { size }, readAt: piece, onProgress: sample });
    let written = 0;
    await writePhoneFile({ header, bytes, readAt: piece, write: async (v) => { written += v.length; sample(); } });
    const file = {
      size: bytes.length + size,
      slice: (a, b) => ({ arrayBuffer: async () => {
        if (b <= bytes.length) return bytes.slice(a, b).buffer;
        const v = new Uint8Array(b - a);
        piece(v, a - bytes.length);
        return v.buffer;
      } }),
    };
    let imported = 0;
    const store = { importTarget: async () => ({ file: { write: (v) => (sample(), imported += v.length, v.length) }, finish: async () => {}, abort: async () => {} }) };
    await importPhoneFile({ file, page, store, onProgress: sample });
    console.log(JSON.stringify({ written, imported, peak }));
  `;
  const r = JSON.parse(execFileSync(process.execPath, ['--expose-gc', '--input-type=module', '-e', code], { encoding: 'utf8' }).trim().split('\n').at(-1));
  check(r.written > 32 * PHONE_CHUNK && r.imported === 32 * PHONE_CHUNK, `the whole part exported and imported: ${JSON.stringify(r)}`);
  console.log(`  512 MiB exported and imported: at most ${(r.peak / 2 ** 20).toFixed(0)} MiB of ArrayBuffers above the start`);
  check(r.peak < 160 << 20, `the reader and writer held ${(r.peak / 2 ** 20).toFixed(0)} MiB at most, which is not streaming`);
});

test('saved phone file: the imported metadata keeps only known fields of the right type (ADR 0097)', () => {
  const m = importMeta({
    savedAt: 's', why: 'w', image: 'i', steps: '12', console: 'QUJD', generations: [null, 2], rotation: 1, prebuilt: true,
    apps: ['minesweeper', 'flowit'], app: 'flowit', front: 'launcher', from: 'https://bucket.example/aosp/v/apps/demo/',
    progress: [{ phase: 'kernel', label: 'Kernel', guestSecs: 1.5, extra: 1 }, { phase: 3 }], size: 1, x: { y: 1 },
  }, { origin: 'https://bucket.example', size: 999 });
  eq(m, {
    savedAt: 's', why: 'w', image: 'i', steps: '12', console: 'QUJD', generations: [null, 2], progress: [{ phase: 'kernel', label: 'Kernel', guestSecs: 1.5 }],
    apps: ['minesweeper', 'flowit'], app: 'flowit', front: 'launcher', from: 'https://bucket.example/aosp/v/apps/demo/', rotation: 1, prebuilt: true, size: 999,
  }, 'known fields kept');
  eq(importMeta({ steps: '1e9', console: '<script>', apps: ['../x'], app: 'A', front: '../', from: 'javascript:alert(1)', rotation: 7, prebuilt: 'yes', generations: [-1] }, { origin: 'https://bucket.example', size: 5 }), { size: 5 }, 'wrong types dropped');
  eq(importMeta({ from: 'https://bucket.example/x/' }, { origin: null, size: 5 }), { size: 5 }, '`from` dropped without an origin to check it against');
  eq(importMeta(null, { size: 5 }), { size: 5 }, 'no metadata');
});


test('diagnostic report: the allow-list, nothing from the guest, free text reduced (web/app/report.mjs, ADR 0095)', () => {
  // Guest data and the visitor's own, planted everywhere the page keeps state.
  const SECRET = ['GUEST-TYPED-7f3a', 'com.secret.banking', 'Secret Banking', 'CLIPBOARD-9c1e', '/data/data/com.secret.banking/files/x.db',
    'tracker.example.net', '192.168.7.42', 'fe80::1ff:fe23:4567:890a', 'q=hunter2', 'my-photo.apk', 'adb-stdout-55aa'];
  const state = {
    run: { os: 'android', image: 'android-15.0.0_r36-BP1A.250505.005.D1-160cb2d', profile: 'tablet-light', coresChosen: 2, cores: 4, coresOnline: 2, threadsBuild: true, jit: true, gpu: 'webgl', lazy: false, readyMade: true, online: true },
    progress: 'Ready', progressNote: null,
    statusLog: [
      '1.2 loading vetro-wasm',
      '2.0 downloading the home-screen snapshot (724 MiB)',
      '3.1 Android image: https://pub.example.r2.dev/aosp/v1/manifest.json?token=q=hunter2#frag',
      '4.0 network: online through 192.168.7.42:8443',
      '5.5 restored from the snapshot of 19/12/2026, 10:00:00 (724.0 MiB, restore 900 ms, ready in 3.20 s)',
      '6.0 my-photo.apk: sending to the Worker (120 KiB)',
      '7.0 com.secret.banking installed (3.1 s) and opened',
      '8.0 Installing Secret Banking…',
      '9.0 error: failed reading /data/data/com.secret.banking/files/x.db from fe80::1ff:fe23:4567:890a',
      '9.5 adb-stdout-55aa',
    ],
    stats: {
      guestSecs: 123.45, mips: 88.8, parallelCores: 2, timeCores: 2, coresOnline: { online: 2, via: 'files' },
      jit: { calls: 10, blocks: 20, modules: 3, name: 'com.secret.banking' },
      gateway: { hosts: ['tracker.example.net'], connections: 3 },
      disks: [{ http: { url: 'https://x/disk?q=hunter2' } }],
      lazy: { waits: 1, waitMs: 20, trace: [1, 2, 3] },
    },
    boot: { mode: 'snapshot', ms: 3200, prebuilt: true, size: 724 * 2 ** 20, times: { restore: 900, fetch: 1200 }, apps: ['com.secret.banking'], app: 'com.secret.banking', front: 'com.secret.banking/.Main' },
    gpu: { mode: 'webgl', why: null, stats: { batches: 5, frames: 4 }, errors: { contextLost: false, kinds: [{ error: 'INVALID_OPERATION', frame: 3 }] }, log: ['GUEST-TYPED-7f3a'] },
    lifecycle: { state: 'running', reason: null, hidden: false, previous: 'ended', log: [{ t: 1000, from: 'starting', to: 'running', why: null }] },
    storage: { persisted: true }, saveRefused: null, storageWarning: null,
    snapshots: [{ why: 'app installed', background: true, size: 724 * 2 ** 20, saveMs: 200, writeMs: 9000, at: 60000, apps: ['com.secret.banking'] }],
    support: [{ id: 'opfs', fatal: false, text: 'This browser has no private storage' }],
    memory: 3 * 2 ** 30, firstFrame: 2100,
    clipboard: 'CLIPBOARD-9c1e', typed: 'GUEST-TYPED-7f3a', homeFocus: 'com.secret.banking/.Main', embedRequest: { app: 'Secret Banking' },
    stopped: null,
  };
  const android = {
    prebuilt: { state: 'done', size: 724 * 2 ** 20, ms: 41000, retries: 1 },
    installs: [{ name: 'my-photo.apk', info: { package: 'com.secret.banking' } }],
    adb: { devices: [{ serial: 'adb-stdout-55aa' }] },
    profile: { id: 'tablet-light', setup: ['settings put secure x GUEST-TYPED-7f3a'] },
  };
  const env = {
    build: 'abc123def456', origin: 'https://1vcian.me', path: '/Vetro/app/', mode: 'simple', embedded: false, uptimeMs: 65000,
    userAgent: 'Mozilla/5.0 (X11; Linux x86_64) Chrome/143.0.0.0', brands: ['Chromium 143', 'Google Chrome 143'], platform: 'Linux', mobile: false,
    threads: 8, memoryGB: 8, gpu: 'ANGLE (Apple, M2 Pro)', crossOriginIsolated: true, sharedArrayBuffer: true, opfs: true, webgl2: true, webgpu: true, serviceWorker: true,
  };
  const input = { state, android, env, storage: { usage: 900 * 2 ** 20, quota: 100 * 2 ** 30 }, errors: ['unhandled: cannot open http://192.168.7.42/x?q=hunter2'], now: new Date('2026-12-19T10:00:00Z') };

  // Every field the builder gathers is on the list: a new field must be added there.
  const outside = leafPaths(gather(input)).filter((p) => !allowed(p));
  eq(outside, [], 'fields gathered outside REPORT_FIELDS');
  check(REPORT_FIELDS.every((f) => /^[a-zA-Z0-9.[\]*]+$/.test(f)), 'REPORT_FIELDS: plain paths');
  check(!allowed('jit.name.x') && !allowed('gateway.hosts[]') && !allowed('boot.apps[]') && allowed('jit.calls'), 'allowed(): `*` is one name, unlisted paths are out');

  const { fields, text } = buildReport(input);
  for (const sec of SECRET) check(!text.includes(sec), `the report holds ${sec}:\n${text}`);
  check(!/[?#](?!…)/.test(text.replace(/\?…/g, '')), `a query string or fragment in the report:\n${text}`);
  // What should be there is.
  for (const want of ['build: abc123def456', 'origin: https://1vcian.me', 'version: android-15.0.0_r36-BP1A.250505.005.D1-160cb2d', 'profile: tablet-light',
    'coresChosen: 2', 'threads: 8', 'memoryGB: 8', 'crossOriginIsolated: true', 'mode: webgl', 'errors: INVALID_OPERATION', 'state: running', 'previous: ended',
    'usageMiB: 900', 'times.restore: 900', 'jit: ', 'calls: 10', 'blocks: 20', 'state: done', 'retries: 1', 'why=app installed', 'loading vetro-wasm',
    'Android image: https://pub.example.r2.dev/aosp/v1/manifest.json', 'network: online through [ip]:8443', '[guest path]', 'unhandled: cannot open http://[ip]/x']) {
    check(text.includes(want), `the report lacks "${want}":\n${text}`);
  }
  eq(fields.jit, { calls: 10, blocks: 20, modules: 3 }, 'JIT counters: numbers only');
  eq(fields.log.withheld, 4, 'log lines not on LOG_LINES are withheld');
  eq(fields.log.lines.length, 6, 'known log lines kept');
  check(!('gateway' in fields.machine) && !fields.boot.apps && !fields.saves[0].apps, 'no gateway, no app lists');

  // The free-text reducer.
  eq(scrub('see https://a.example/p/q.json?x=1#y and ?cpus=4'), 'see https://a.example/p/q.json and ?…', 'scrub: queries and fragments');
  eq(scrub('from 10.0.2.15 and 2001:db8:0:0:0:0:2:1 and ::1'), 'from [ip] and [ip] and [ip]', 'scrub: IP addresses');
  eq(scrub('at 12:30:45, 1.5 s, worker.mjs:12'), 'at 12:30:45, 1.5 s, worker.mjs:12', 'scrub: times and file positions stay');
  eq(scrub('org.fdroid.fdroid crashed in /sdcard/Download/a.apk'), '[package] crashed in [guest path]', 'scrub: packages and guest paths');
  eq(scrub('file:///Users/lucy/x.json /home/bob/y C:\\Users\\Ann\\z'), 'file:///Users/lucy/x.json [home]/y [home]\\z', 'scrub: home folders (a file URL keeps its path)');
  check(scrub('x'.repeat(1000)).length === 300, 'scrub: at most 300 characters');
  check(logLine('3.0 Installing Secret Banking…') === null && logLine('3.0 boot: zygote (40 s of guest time)') === '3.0 boot: zygote (40 s of guest time)', 'logLine: templates only');
  check(LOG_LINES.every((re) => re instanceof RegExp && re.source.startsWith('^')), 'LOG_LINES: anchored');
  // Safari before 16.4 cannot parse a regex lookbehind: the module must load there (ADR 0095).
  check(!/\(\?<[=!]/.test(readFileSync(join(root, 'web/app/report.mjs'), 'utf8')), 'report.mjs uses a regex lookbehind');
  check(/import\('\.\/report\.mjs'\)[^;]*\.catch\(/.test(readFileSync(join(root, 'web/app/start.mjs'), 'utf8')), 'start.mjs must load report.mjs with a caught dynamic import');

  // The app never loaded (main.mjs failed, or an unsupported browser before it): still a report.
  const bare = buildReport({ state: null, env: { build: 'dev', origin: 'http://127.0.0.1:8080', path: '/app/', userAgent: 'UA' }, errors: ['TypeError: x is not a function (main.mjs:12)'], now: new Date(0) });
  check(bare.text.includes('appLoaded: false') && bare.text.includes('origin: http://127.0.0.1:8080') && bare.text.includes('TypeError: x is not a function (main.mjs:12)'), `the bare report:\n${bare.text}`);
  eq(leafPaths(bare.fields).filter((p) => !allowed(p)), [], 'the bare report: allowed paths only');
  // An IP address as the page's host is not shown.
  check(buildReport({ env: { origin: 'http://192.168.1.5:8080' }, now: new Date(0) }).fields.page.origin === 'http://[ip]:8080', 'page origin: an IP host is replaced');
  // An unsupported browser: the problem ids, not their text.
  const unsup = buildReport({ state: { support: [{ id: 'simd', fatal: true, text: 'no SIMD' }], progress: 'Vetro cannot run in this browser: see the notice below.' }, env: { progressKind: 'error' }, now: new Date(0) });
  eq(unsup.fields.support, [{ id: 'simd', fatal: true }], 'unsupported: the problem ids');
  check(unsup.text.includes('\nsupport: id=simd, fatal=true\n'), `unsupported: the problem's line:\n${unsup.text}`);
  check(unsup.text.includes('kind: error') && unsup.text.includes('text: Vetro cannot run in this browser'), `unsupported:\n${unsup.text}`);
});

test('file drop (ADR 0098): hostile names made safe', () => {
  const SAFE = /^[\p{L}\p{N}\p{M} _\-.,()[\]+=@]+$/u;
  const hostile = [
    "$(touch /data/local/tmp/pwned).png", '`reboot`.txt', "a'; rm -rf / #.txt", 'x"y.txt', 'a;b|c&d>e<f.txt',
    '../../../../data/local/tmp/evil.sh', '..\\..\\windows.ini', '-rf', '--help.txt', '.bashrc', '..', '.', '',
    'line\nbreak.txt', 'tab\there.txt', 'nul\u0000byte.txt', 'bell\u0007.txt', 'del\u007f.txt', 'c1\u0085.txt',
    '%s%n.txt', '{a,b}.txt', 'star*.txt', 'q?.txt', 'bang!.txt', 'hash#.txt', 'tilde~.txt', 'colon:.txt', 'back\\slash.txt',
    '\u202etxt.exe', 'zero\u200bwidth.txt', ' spaced  name .txt ', 'x'.repeat(400) + '.jpg', 'é'.repeat(300), '😀'.repeat(80) + '.png',
  ];
  for (const h of hostile) {
    const s = safeFileName(h);
    check(s.length > 0 && SAFE.test(s), `safe characters only: ${JSON.stringify(h.slice(0, 30))} -> ${JSON.stringify(s)}`);
    check(!/^[.\- ]/.test(s) && !s.includes('/') && s !== '.' && s !== '..', `no leading dot, dash or slash: ${JSON.stringify(s)}`);
    check(new TextEncoder().encode(s).length <= 200, `at most 200 bytes: ${new TextEncoder().encode(s).length}`);
    eq(safeFileName(s), s, `safe names stay as they are (${JSON.stringify(s.slice(0, 30))})`);
  }
  eq(safeFileName('Holiday photo (2).JPG'), 'Holiday photo (2).JPG', 'an ordinary name is kept');
  eq(safeFileName('Résumé — final.pdf'), 'Résumé _ final.pdf', 'accented letters kept, a dash sign that is not ASCII made _');
  eq(safeFileName('C:\\Users\\me\\notes.txt'), 'notes.txt', 'last component of a Windows path');
  eq(safeFileName('../../etc/passwd'), 'passwd', 'no path traversal');
  eq(safeFileName('$(reboot).txt'), '_(reboot).txt', 'no command substitution');
  eq(safeFileName('.hidden'), 'hidden', 'not hidden');
  eq(safeFileName('-rf'), 'rf', 'not an option');
  eq(safeFileName("'''"), 'file', 'nothing left: file');
  check(safeFileName('x'.repeat(400) + '.jpg').endsWith('.jpg'), 'a long name keeps its extension');
  eq(nameCandidates('a b.tar.gz', 3), ['a b.tar.gz', 'a b.tar (1).gz', 'a b.tar (2).gz'], 'candidates');
  eq(nameCandidates('README', 2), ['README', 'README (1)'], 'candidates without an extension');
  check(scanCommand('/sdcard/Download/a b (1).txt').includes("-d 'file:///sdcard/Download/a%20b%20(1).txt'"), scanCommand('/sdcard/Download/a b (1).txt'));
  const DF = 'Filesystem     1K-blocks    Used Available Use% Mounted on\n/dev/fuse       5000000 4876544    123456  98% /storage/emulated\n';
  eq(parseDropPlan(`${DF}--\nphoto (1).png\n`), { freeBytes: 123456 * 1024, name: 'photo (1).png' }, 'the plan');
  eq(parseDropPlan(`${DF}--\n`), { freeBytes: 123456 * 1024, name: null }, 'every candidate taken');
  eq(parseDropPlan(''), { freeBytes: null, name: null }, 'no df answer');
  check(dropRefusal(FILE_DROP_MAX + 1)?.startsWith('too large: 256 MiB'), dropRefusal(FILE_DROP_MAX + 1));
  check(dropRefusal(100 << 20, 120 << 20)?.startsWith('not enough room in the phone'), dropRefusal(100 << 20, 120 << 20));
  eq(dropRefusal(10 << 20, 1 << 30), null, 'room enough');
  eq(dropRefusal(FILE_DROP_MAX), null, 'the limit itself is allowed');
});

test('file drop (ADR 0098): names quoted for a real shell, no injection', () => {
  const dir = mkdtempSync(join(tmpdir(), 'vetro-drop-'));
  try {
    // Raw hostile strings, not made safe first: the quoting alone must hold.
    // An injection would create the file `pwned` in the shell's directory.
    const raw = ['$(touch pwned)', '`touch pwned`', "'; touch pwned; '", '"; touch pwned; "', 'a\'b"c$d\\e', '\n; touch pwned', '*', '-n'];
    const work = join(dir, 'Download x');
    mkdirSync(work);
    const injected = () => existsSync(join(dir, 'pwned')) || existsSync(join(work, 'pwned'));
    for (const r of raw) {
      const out = execFileSync('sh', ['-c', `printf '%s' ${shellQuote(r)}`], { encoding: 'utf8', cwd: dir });
      eq(out, r, `shellQuote round trip: ${JSON.stringify(r)}`);
    }
    // The plan command in a real shell, a directory standing for Download:
    // the first candidates exist, the next free one is printed as given.
    const cands = raw.slice(0, 4);
    writeFileSync(join(work, cands[0]), '');
    writeFileSync(join(work, cands[1]), '');
    const plan = parseDropPlan(execFileSync('sh', ['-c', dropPlanCommand(cands, work)], { encoding: 'utf8', cwd: dir }));
    eq(plan.name, cands[2], 'the plan picks the first free candidate, quoted');
    check(plan.freeBytes > 0, `the plan reads the free space (${plan.freeBytes})`);
    check(!injected(), 'no command ran from a name');
    // And a made-safe name of each hostile one through the plan.
    const safe = cands.map(safeFileName);
    const plan2 = parseDropPlan(execFileSync('sh', ['-c', dropPlanCommand(safe, work)], { encoding: 'utf8', cwd: dir }));
    eq(plan2.name, safe[0], 'a safe name through the plan');
    check(!injected(), 'still no command ran');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('clipboard (ADR 0098): the helper, its commands and answers, the shortcut', () => {
  const dex = clipDex();
  eq(new TextDecoder().decode(dex.subarray(0, 4)), 'dex\n', 'a dex file');
  eq(createHash('sha256').update(dex).digest('hex'), CLIP_DEX_SHA256, 'the dex build.sh wrote');
  check(dex.length < 8192, `small: ${dex.length} bytes`);
  check(CLIP_SET.endsWith('VetroClip set') && CLIP_GET.endsWith('VetroClip get') && !/\$|`/.test(CLIP_SET), `${CLIP_SET} / ${CLIP_GET}`);
  const src = readFileSync(join(root, 'web/node/clipboard-helper/VetroClip.java'), 'utf8');
  check(/readAll\(System\.in\)/.test(src), 'set takes the text on stdin, never a command line');
  eq(clipGetResult({ stdout: 'héllo\n😀', stderr: '', exitCode: 0 }), { text: 'héllo\n😀' }, 'text as printed');
  eq(clipGetResult({ stdout: '', stderr: 'vetro-clip: the clipboard is empty\n', exitCode: 3 }), { empty: true }, 'empty');
  eq(clipGetResult({ stdout: '', stderr: '', exitCode: 4 }), { notText: true }, 'not text');
  let err = null;
  try {
    clipGetResult({ stdout: '', stderr: 'java.lang.SecurityException: no\n\tat x', exitCode: 1 });
  } catch (e) {
    err = e.message;
  }
  eq(err, 'clipboard: java.lang.SecurityException: no', 'an error with its first line');
  // The kept helper (ADR 0098): one process per stream, a restored phone's stopped by name.
  check(CLIP_SERVE.startsWith(`kill -9 $(pidof ${CLIP_PROCESS}) 2>/dev/null; `) && CLIP_SERVE.endsWith('VetroClip serve'), CLIP_SERVE);
  check(ROTATION_TURN_CLIP.startsWith('kill -9 $(pidof vetro-rotation) 2>/dev/null; kill -9 $(pidof vetro-clip) 2>/dev/null; ') && ROTATION_TURN_CLIP.includes('vetro-rotation-turn.dex:/data/local/tmp/vetro-clip.dex exec app_process / --nice-name=vetro-rotation VetroClip serve RotationTurn'), ROTATION_TURN_CLIP);
  check(/System\.setIn/.test(src) && /ended\.countDown\(\)/.test(src), 'serve: the other class gets a stdin that ends when the real one ends');
  for (const t of ['', 'a', 'héllo\n😀\tx', 'x'.repeat(100_000) + '中']) eq(b64ToText(textToB64(t)), t, `base64 round trip (${t.length} chars)`);
});

test('clipboard (ADR 0098): ClipServer, the kept helper\'s line protocol', async () => {
  const sent = [];
  const srv = new ClipServer((b) => sent.push(new TextDecoder().decode(b)));
  const early = srv.set('é\nx');
  // Nothing is sent before "clip ready"; other lines (RotationTurn's) are not its own.
  eq(sent, [], 'waits for ready');
  eq([srv.line('rotation 0 1234'), srv.line('shown 0 1240'), srv.line('clip ready')], [false, false, true], 'its lines only');
  await Promise.resolve();
  await Promise.resolve();
  eq(sent, [`set ${textToB64('é\nx')}\n`], 'set: the text as base64 on one line');
  const get = srv.get();
  check(srv.line('clip ok'), 'ok taken');
  await early;
  await Promise.resolve();
  eq(sent.at(-1), 'get\n', 'get');
  srv.line(`clip text ${textToB64('copied 😀')}`);
  eq(await get, { text: 'copied 😀' }, 'the answers in order');
  const e1 = srv.get();
  await Promise.resolve();
  srv.line('clip empty');
  eq(await e1, { empty: true }, 'empty');
  const e2 = srv.get();
  await Promise.resolve();
  srv.line('clip notext');
  eq(await e2, { notText: true }, 'not text');
  const bad = srv.set('x');
  await Promise.resolve();
  srv.line('clip err java.lang.SecurityException: denied');
  eq(await bad.then(() => null, (e) => e.message), 'clipboard: java.lang.SecurityException: denied', 'an error answer');
  const hang = srv.get();
  await Promise.resolve();
  srv.end('the rotation watcher ended');
  eq(await hang.then(() => null, (e) => e.message), 'the rotation watcher ended', 'the stream\'s end fails what waits');
  eq(await srv.get().then(() => null, (e) => e.message), 'the rotation watcher ended', 'and what comes after');
  const never = new ClipServer(() => {});
  never.line('clip err no clipboard service');
  eq(await never.ready.then(() => null, (e) => e.message), 'clipboard: no clipboard service', 'an error before ready fails ready');
});

test('clipboard (ADR 0098): the paste shortcut', () => {
  const k = (code, mods = {}) => ({ code, ctrlKey: false, metaKey: false, altKey: false, shiftKey: false, ...mods });
  eq([isPasteShortcut(k('KeyV', { ctrlKey: true }), false), isPasteShortcut(k('KeyV', { metaKey: true }), true)], [true, true], 'Ctrl+V; Cmd+V on a Mac');
  eq([isPasteShortcut(k('KeyV', { ctrlKey: true }), true), isPasteShortcut(k('KeyV', { metaKey: true }), false)], [false, false], 'Ctrl+V on a Mac and Meta+V elsewhere go to the guest');
  eq([isPasteShortcut(k('KeyV', { ctrlKey: true, shiftKey: true }), false), isPasteShortcut(k('KeyV', { ctrlKey: true, altKey: true }), false), isPasteShortcut(k('KeyC', { ctrlKey: true }), false), isPasteShortcut(k('KeyV'), false)], [false, false, false, false], 'not with Shift or Alt, not another key, not V alone');
  eq(['KeyC', 'KeyX', 'KeyA', 'KeyZ'].map((c) => macEditKey(k(c, { metaKey: true }), true)), [46, 45, 30, 44], 'Cmd+C/X/A/Z on a Mac: Ctrl+letter to Android');
  eq(macEditKey(k('KeyZ', { metaKey: true, shiftKey: true }), true), 44, 'Cmd+Shift+Z (redo)');
  eq([macEditKey(k('KeyC', { metaKey: true }), false), macEditKey(k('KeyC', { ctrlKey: true }), true), macEditKey(k('KeyV', { metaKey: true }), true), macEditKey(k('KeyB', { metaKey: true }), true), macEditKey(k('KeyC', { metaKey: true, altKey: true }), true)],
    [null, null, null, null, null], 'not elsewhere, not Ctrl, not V (the paste), not other letters, not with Alt');
});

test('first visit (ADR 0110): a phone or tablet is asked before the download, never a desktop', () => {
  const ask = (b, url) => mustConfirm(b, launchPlan(url), url);
  const [phone, desktop] = [{ mobile: true }, { mobile: false }];
  eq(['', '?embed=1', '?embed=1&app=flowit', '?profile=phone-light', '?advanced=1&autostart=1'].map((u) => ask(phone, u)), [true, true, true, true, true], 'a mobile device, whatever starts the phone by itself');
  eq(['', '?embed=1', '?embed=1&app=flowit'].map((u) => ask(desktop, u)), [false, false, false], 'a desktop starts at once');
  eq([ask(phone, '?embed=1&confirmed=1'), ask(phone, '?os=linux'), ask(phone, '?advanced=1')], [false, false, false], 'asked already by the embedding page; the small Linux demo; the form, which has its own Start');
});

test('first visit (ADR 0110): the state of a command on the adb line', () => {
  eq(adbStateText({ busy: 'install', seconds: 12.7 }), 'queued, 12 s: waiting for an app install', 'behind an install');
  eq(adbStateText({ busy: 'shell' }), 'queued: waiting for another command', 'behind a command');
  eq(adbStateText({}), 'queued', 'nothing known to wait for');
  eq(adbStateText({ ready: false }), 'queued: waiting for the phone to finish starting', 'before adb');
  eq(adbStateText({ started: true, seconds: 3, busy: 'shell' }), 'running, 3 s', 'its own turn');
  eq([adbStateText({ paused: true }), adbStateText({ paused: true, started: true })], ['queued: the phone is paused', 'running: the phone is paused'], 'paused');
  eq(adbStateText({ started: true, stopped: true }), 'no answer: the phone stopped', 'the machine gone');
});

test('first visit (ADR 0110): installed apps that are not running', () => {
  const installed = new Map([['org.b.app', 'Zebra'], ['org.a.game', 'apple'], ['org.c.runs', 'Runs'], ['com.long.package.service', 'Long']]);
  const processes = [{ pid: 5, uid: 10001, comm: 'org.c.runs', name: 'org.c.runs:remote' }, { pid: 6, uid: 10002, comm: 'package.service', name: 'package.service' }, { pid: 7, uid: 1000, comm: 'org.a.game', name: 'org.a.gameplay' }];
  eq(stoppedApps(installed, processes).map((p) => [p.name, p.label, p.stopped]), [['org.a.game', 'apple', true], ['org.b.app', 'Zebra', true]], 'those without a process, by name');
  check(isProcessOf(processes[1], 'com.long.package.service'), 'a process known only by its truncated comm');
  check(!isProcessOf({ pid: 8, uid: 1000, comm: 'package.service', name: 'package.service' }, 'com.long.package.service'), 'not a system process with such a name');
});

test('the Network tab\'s sample capture (ADR 0110): the test server\'s traffic only, small', () => {
  const text = readFileSync(join(root, 'web/app/sample-traffic.json'), 'utf8');
  check(text.length < 200_000, `the sample is small (${text.length} bytes)`);
  const s = checkSample(JSON.parse(text));
  check(s.requests.requests.some((r) => r.method === 'POST' && r.status === 200) && s.requests.requests.some((r) => r.method === 'GET' && r.status === 200), 'a POST and a GET, answered');
  check(s.connections.length === 2 && s.connections.every((c) => /^decrypted [1-9]\d*\/\d+ records/.test(c.status)), `two connections decrypted: ${s.connections.map((c) => c.status)}`);
  for (const d of s.details) {
    const length = d.response.headers.find(([k]) => k.toLowerCase() === 'content-length')[1];
    eq([d.row.complete, d.response.body.size, d.response.body.truncated ?? false], [true, Number(length), false], `${d.row.method} ${d.row.path}: the whole response`);
  }
  // No other site, and no address outside the emulated network and the test's own.
  const hosts = [...text.matchAll(/https?:\/\/([^/"\\\s]+)/g)].map((x) => x[1]);
  check(hosts.length > 0 && hosts.every((h) => h === SAMPLE_HOST), `hosts named: ${[...new Set(hosts)]}`);
  const ips = [...new Set([...text.matchAll(/\b\d{1,3}(?:\.\d{1,3}){3}\b/g)].map((x) => x[0]))].filter((x) => !/^(10\.0\.2\.15|93\.184\.215\.14)$/.test(x));
  eq(ips, [], 'addresses');
  // An older Vetro Connect loads its own analysis.mjs into this page: what that one does not know stays hidden.
  const page = readFileSync(join(root, 'web/app/index.html'), 'utf8');
  check(/<div id="net-empty" hidden>/.test(page) && /<div id="net-sample" [^>]*hidden>/.test(page), 'the empty state and the banner are hidden until analysis.mjs shows them');
  // What is not a sample is refused: another host, a request in clear, a missing detail.
  const broken = (f) => { const c = JSON.parse(text); f(c); try { checkSample(c); return false; } catch { return true; } };
  eq([broken((c) => { c.requests.requests[0].host = 'example.org'; }), broken((c) => { c.requests.requests[0].secure = false; }), broken((c) => { c.details.pop(); }), broken((c) => { c.requests.dns.push({ name: 'example.org' }); }), broken((c) => { c.format = 'x'; })],
    [true, true, true, true, true], 'refused');
});

test('a Worker that is starting or downloading is held: the collector cannot take it (ADR 0111)', () => {
  // A browser's Worker is alive for the page only through references: here a
  // fake one that never answers, whose collection is seen with a WeakRef.
  const code = `
    import { startSaver } from ${JSON.stringify(new URL('../../web/node/background-save.mjs', import.meta.url).href)};
    import { LazyPhone } from ${JSON.stringify(new URL('../../web/node/lazy.mjs', import.meta.url).href)};
    const settle = async () => { for (let i = 0; i < 5; i++) { await new Promise((ok) => setTimeout(ok, 5)); gc(); } };
    let ref;
    class Silent { constructor() { ref = new WeakRef(this); } postMessage() {} terminate() {} }
    const out = {};
    // The control: a Worker held only by its own handler goes.
    const control = new Promise((ok) => { const w = new Silent(); w.onmessage = () => ok(w); });
    await settle();
    out.control = ref.deref() === undefined;
    const saver = startSaver('x', { module: null, dir: 'd', onReply() {}, onFail() {}, Worker: Silent });
    await settle();
    out.saver = ref.deref() !== undefined;
    // The lazy download, its fetcher Worker silent (e.g. waiting for a room in the pool).
    const size = (16 << 20) + 4096;
    const headLen = 1 << 20;
    const side = new Uint8Array(60);
    side.set(new TextEncoder().encode('VETROLZY'));
    const dv = new DataView(side.buffer);
    dv.setUint32(8, 1, true);
    dv.setBigUint64(12, BigInt(size), true);
    dv.setBigUint64(36, BigInt(headLen), true);
    const kept = new Uint8Array(size);
    const file = { write: (v, { at }) => (kept.set(v, at), v.length), read: (v, { at }) => (v.set(kept.subarray(at, at + v.length)), v.length), flush() {}, truncate() {}, getSize: () => size, close() {} };
    const m = { snapshotRestoreLazy() {}, lazyGive: () => 1, lazyNext: () => [{ piece: 0, at: 16 << 20, len: 4096 }] };
    const range = async (url, { headers }) => { const [, a, b] = /bytes=(\\d+)-(\\d+)/.exec(headers.Range); return { status: 206, arrayBuffer: async () => new ArrayBuffer(b - a + 1) }; };
    const lp = new LazyPhone({ m, info: { size, chunks: ['s', 's'] }, url: 'x', index: side, file, fetch: range, digest: async () => 's', fetcher: () => new Silent() });
    await lp.restore();
    ref = null;
    const running = lp.run();
    await settle();
    out.lazy = !!ref && ref.deref() !== undefined;
    globalThis.keep = [control, saver, lp, running];
    console.log(JSON.stringify(out));
  `;
  const r = JSON.parse(execFileSync(process.execPath, ['--expose-gc', '--input-type=module', '-e', code], { encoding: 'utf8' }).trim().split('\n').at(-1));
  check(r.control, 'the control: an unreferenced Worker is collected');
  check(r.saver, 'the saver Worker is held while it starts');
  check(r.lazy, 'the lazy download\'s fetcher Worker is held while it runs');
});

test('a WebDriver page whose wait runs out says what it waited for and where the page is (tests/web/webdriver.mjs)', async () => {
  // Without DevTools: this path once died of "Cannot read properties of null
  // (reading 'send')" and hid what had stopped (browser-run 51129666410).
  const answers = (expr) => (expr.includes('vetroDiag') ? { worker: { saving: { step: 'stopping the cores' } } }
    : expr.includes("getElementById('status')") ? 'the status line'
      : expr.includes("getElementById('console')") ? '~ # the console tail' : null);
  const page = new WdPage(async (fn) => JSON.stringify({ v: answers(fn), u: false }), async () => {});
  page.grace = 1000;
  const e = await page.waitFor('the prompt', () => null, 50).then(() => null, (x) => x);
  check(e instanceof Fail, `a test failure, not ${e?.name}`);
  for (const part of ['the prompt: did not arrive in 0.05 s', 'the status line', 'stopping the cores', '~ # the console tail', 'not available through WebDriver']) check(e.message.includes(part), `the failure says ${part}: ${e.message}`);
});

run(async () => {
  for (const [name, f] of cases) {
    await f();
    count++;
    console.log(`ok: ${name}`);
  }
  console.log(`web unit tests: ${count} ok`);
});
