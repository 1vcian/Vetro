// The prebuilt Android snapshot (ADR 0031). Uses no Node API: it runs in the
// app's Worker (OPFS) and in Node (tests, tools).
//
// A snapshot at the home screen, made once per (image version, vetro-wasm
// snapshot format and machine configuration) by tools/aosp/prebuilt-snapshot.mjs
// and published next to the image on R2:
//
//   <image>/snapshots/<key>.json   info: key, its parts, size, sha256, the
//                                  SHA-256 of every PREBUILT_CHUNK bytes, the
//                                  metadata the app keeps with a snapshot
//   <image>/snapshots/<key>.snap   the snapshot file, as the app stores it
//   <image>/snapshots/<key>.blocks.json  optional: the disk blocks a restored
//                                  guest reads first (prefetch list); the
//                                  info file's `prefetch` says whether there
//                                  is one (`infoPrefetch`)
//   <image>/snapshots/<key>.jit    optional: the JIT's hot region starts when
//                                  the snapshot was taken (ADR 0063, 0064),
//                                  seeded at restore; not part of the key
//
// `key` is `snapshotKey(androidKeyParts(...))`, the same key as the app's own
// snapshots in OPFS: the app computes it from the vetro-wasm it runs and looks
// for exactly that file, so an incompatible prebuilt snapshot cannot even be
// found (404 = cold boot). The download goes straight into the snapshot cache
// (SnapshotStore), chunk by chunk, each chunk verified before it is written;
// an interrupted download resumes with an HTTP Range from the last verified
// chunk. The metadata file is written last: only then does the cache see the
// snapshot.

import { androidKeyParts } from './android.mjs';
import { sha256Hex, snapshotKey } from './persist.mjs';
import { STALL_MS, stallGuard, stallText } from './stall.mjs';

/** Bytes per verified chunk of a prebuilt snapshot (16 MiB). */
export const PREBUILT_CHUNK = 16 << 20;

/** Format of the info file. */
export const PREBUILT_FORMAT = 'vetro-prebuilt-snapshot';

/** URL of the info file of snapshot `key` next to the image's manifest. */
export const prebuiltInfoUrl = (manifestUrl, key) => new URL(`snapshots/${key}.json`, manifestUrl).href;
/** URL of the snapshot bytes. */
export const prebuiltSnapUrl = (manifestUrl, key) => new URL(`snapshots/${key}.snap`, manifestUrl).href;
/** URL of the snapshot's prefetch list (web/node/disk.mjs, `prefetchBlocks`). */
export const prebuiltBlocksUrl = (manifestUrl, key) => new URL(`snapshots/${key}.blocks.json`, manifestUrl).href;

/** URL of the snapshot's JIT hint (ADR 0063, 0064: `Machine.jitHot` bytes). */
export const prebuiltJitUrl = (manifestUrl, key) => new URL(`snapshots/${key}.jit`, manifestUrl).href;

/** Bytes per region start in a JIT hint (`pc` u64 LE, region parameters u8). */
export const JIT_HINT_ENTRY = 9;
/** The largest JIT hint taken (8 MiB, ~930 thousand starts; a real one is ~0.4 MiB). */
export const JIT_HINT_MAX = 8 << 20;

/**
 * The longest a download step that is not the network may take: the
 * SHA-256 of a 16 MiB piece (about 50 ms), the record of what is verified
 * (a few bytes to the browser's storage). Past it the download stops and
 * says why instead of waiting for ever (ADR 0099).
 */
export const STEP_MS = 60_000;

/** A download's trace (downloadPrebuilt's `trace`): read by the page's diagnostics. */
export const downloadTrace = () => ({ step: 'start', since: performance.now(), requests: 0, got: 0, verified: 0, digestMs: 0, maxDigestMs: 0, writeMs: 0, maxWriteMs: 0,
  // The resume records (ADR 0099, amendment "The resume record"): written
  // beside the download, never awaited by it. `record`: the one under way
  // ({ verified, step: its storage call, since }), or null; `recorded` the
  // last written; `skipped` replaced by a newer one while one was under way.
  saveResumeMs: 0, maxSaveResumeMs: 0, records: 0, recorded: 0, skipped: 0, record: null, recordSteps: {} });

/** The longest a start waits for a small file on the server (an info file, a prefetch list, the image's manifest). */
export const FETCH_TIMEOUT_MS = 20_000;
/**
 * The longest a fetch of a prebuilt snapshot's JIT hint may take: it runs
 * while the snapshot downloads, sharing the connection with it.
 */
export const JIT_HINT_TIMEOUT_MS = 60_000;
/** The longest a restore waits for a JIT hint still on its way: the phone starts without one. */
export const JIT_HINT_WAIT_MS = 5_000;

/**
 * `run(signal)` given at most `ms` milliseconds: then `signal` is aborted
 * and the returned promise rejects with an error saying that `what` did not
 * answer (`timeout: true`), even if `run` ignores the signal (a fetch that
 * never settles). Plain web APIs: the app's Worker and Node.
 */
export async function withTimeout(ms, what, run) {
  const ctl = new AbortController();
  let timer;
  const expired = new Promise((_, fail) => {
    timer = setTimeout(() => {
      const e = Object.assign(new Error(`${what}: no answer in ${ms < 1000 ? `${ms} ms` : `${Math.round(ms / 1000)} s`}`), { timeout: true });
      ctl.abort(e);
      fail(e);
    }, ms);
  });
  try {
    return await Promise.race([run(ctl.signal), expired]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The JIT hint published next to a prebuilt snapshot (ADR 0064): its bytes,
 * or null when there is none or it is unusable (any HTTP error, a network
 * error, no answer within `timeout` ms, empty, larger than JIT_HINT_MAX, not
 * a whole number of entries). Never throws: a hint only changes when code is
 * compiled.
 */
export async function fetchJitHint(url, { fetch: f = (...a) => globalThis.fetch(...a), max = JIT_HINT_MAX, timeout = JIT_HINT_TIMEOUT_MS } = {}) {
  try {
    return await withTimeout(timeout, url, async (signal) => {
      const res = await f(url, { cache: 'no-cache', signal });
      if (!res.ok) return null;
      const declared = Number(res.headers?.get?.('content-length') ?? NaN);
      if (declared > max) {
        await res.body?.cancel?.().catch(() => {});
        return null;
      }
      const bytes = new Uint8Array(await res.arrayBuffer());
      if (!bytes.length || bytes.length > max || bytes.length % JIT_HINT_ENTRY) return null;
      return bytes;
    });
  } catch {
    return null;
  }
}

/**
 * The hint to seed after restoring snapshot `key` (ADR 0063, 0064): the one
 * kept next to it in `store` (SnapshotStore; an empty file counts as none),
 * else, for a prebuilt snapshot (`prebuilt`), the one published next to it
 * (`pending`, a fetchJitHint already under way, or fetched from `url`), then
 * kept in `store` for the next restores. A published hint not there within
 * `wait` ms is not waited for: the phone starts without one. Returns
 * { hot: bytes or null, from: 'local', 'prebuilt' or null }.
 */
export async function jitHintForRestore({ store, key, prebuilt, url, pending = null, fetch: f, wait = JIT_HINT_WAIT_MS }) {
  const local = await store.loadJitHot(key).catch(() => null);
  if (local?.length) return { hot: local, from: 'local' };
  if (!prebuilt) return { hot: null, from: null };
  const hot = await withTimeout(wait, 'the JIT hint', () => pending ?? fetchJitHint(url, f ? { fetch: f } : {})).catch(() => null);
  if (!hot) return { hot: null, from: null };
  await saveJitHint(store, key, hot).catch(() => {});
  return { hot, from: 'prebuilt' };
}

/**
 * Keeps JIT hint `hot` next to snapshot `key` (ADR 0063): an empty one (no
 * region starts known, e.g. read while the cores run in their own Workers)
 * is not written, so the previous hint stays. Returns whether it was written.
 */
export async function saveJitHint(store, key, hot) {
  if (!hot?.length) return false;
  await store.saveJitHot(key, hot);
  return true;
}

/**
 * Key of the Android snapshots of machine `m` (built, disks added): see
 * `androidKeyParts`. `layout` is the opened LayoutSource of the disk map.
 * Returns { key, parts }.
 */
export async function androidSnapshotKey(m, { machine, devices, manifest, images, params, layout, cpus = null }) {
  // `cpus`: the key of the same machine with another core count (ADR 0074).
  const configHash = cpus === null ? m.snapshotConfigHash : m.snapshotConfigHashFor(cpus);
  if (configHash === null) return null;
  const parts = androidKeyParts({
    format: m.snapshotVersion,
    configHash,
    ramMiB: machine.ramMiB,
    width: machine.width,
    height: machine.height,
    devices,
    version: manifest.version,
    images: images.map((f) => f.sha256),
    params,
    disk: { sha256: layout.sha256, size: Math.floor(layout.size / 512) * 512 },
  });
  return { key: await snapshotKey(parts), parts };
}

/** Checks an info file against the key it was looked up with; returns the reason it is unusable, or null. */
export function prebuiltProblem(info, key) {
  if (!info || info.format !== PREBUILT_FORMAT || info.version !== 1) return 'not a prebuilt snapshot info file';
  if (info.key !== key) return `key ${info.key}, wanted ${key}`;
  if (!Number.isSafeInteger(info.size) || info.size <= 0) return 'bad size';
  if (info.chunk !== PREBUILT_CHUNK || !Array.isArray(info.chunks) || info.chunks.length !== Math.ceil(info.size / PREBUILT_CHUNK)) return 'bad chunk list';
  if (!info.meta || typeof info.meta !== 'object') return 'no metadata';
  if (info.base !== undefined && (typeof info.base !== 'string' || !info.base.endsWith('/'))) return 'bad base';
  return null;
}

/**
 * Where an app's own prebuilt snapshots live (ADR 0052): the image's
 * snapshots with that catalog app installed and open, under
 * `apps/<id>/snapshots/` next to the manifest.
 */
export const prebuiltAppBase = (manifestUrl, app) => new URL(`apps/${app}/`, manifestUrl).href;

/**
 * The folder of the shared demo phone (ADR 0052, both amendments
 * of 2026-12-03): the catalog's demo apps installed and running, under
 * `apps/demo/` next to the manifest; `?demo=1` asks for it.
 */
export const DEMO_PHONE = 'demo';

/** A catalog app id (the catalog's own rule). */
const APP_ID = /^[a-z0-9][a-z0-9-]{0,39}$/;

/**
 * The apps of a snapshot with apps (ADR 0052, amendment of 2026-12-03):
 * `list` is the generator's `--app=a,b,…`, in the order they are opened; the
 * last one stays in front, the others are in Recents. Returns
 * { apps, front }; throws on an id that is not a catalog id or a repeat.
 */
export function snapshotApps(list) {
  const apps = String(list).split(',');
  for (const a of apps) if (!APP_ID.test(a)) throw new Error(`not a catalog id: ${a}`);
  if (new Set(apps).size !== apps.length) throw new Error(`an app named twice: ${list}`);
  return { apps, front: apps.at(-1) };
}

/**
 * A shared snapshot (ADR 0052, amendment of 2026-12-03): one snapshot with
 * several catalog apps installed and open (`meta.apps`; in front `meta.app`,
 * or the launcher with `meta.front` 'launcher' and no `meta.app`)
 * published once under `apps/<folder>/`, and found from each of its apps'
 * own folders (`apps/<id>/snapshots/<key>.json`, the lookup the page already
 * makes for `?app=<id>`) through a copy of its info file whose `base` points
 * at the shared folder: no request more than for a per-app snapshot. Returns
 * [{ app, info }] for each app, the info files to publish next to the shared
 * one. `base` is relative to the info file's URL.
 */
export function sharedPrebuiltInfos(info, folder) {
  if (!APP_ID.test(folder)) throw new Error(`not a folder name: ${folder}`);
  const apps = info?.meta?.apps;
  if (!Array.isArray(apps) || apps.length < 2) throw new Error('not a snapshot with several apps (meta.apps)');
  if (apps.includes(folder)) throw new Error(`the shared folder ${folder} is one of its apps`);
  // In front: one of its apps (`meta.app`), or the launcher (`meta.front`,
  // the demo phone since 2026-12-04: nothing changes on screen at a restore).
  if (info.meta.front !== 'launcher' && !apps.includes(info.meta.app)) throw new Error(`the app in front (${info.meta.app}) is not one of meta.apps`);
  return apps.map((app) => ({ app, info: { ...info, base: `../../${folder}/` } }));
}

/**
 * The first of `bases` (each a manifest-like URL, see `findPrebuilt`) with a
 * usable snapshot for `key`: { info, url, base }, or { missing } with every
 * base's reason.
 */
export async function findPrebuiltIn(bases, key, opts = {}) {
  const reasons = [];
  for (const base of bases) {
    const found = await findPrebuilt(base, key, opts);
    if (found.info) return { base, ...found };
    reasons.push(found.missing);
  }
  // The same reason from several folders is said once.
  return { missing: [...new Set(reasons)].join('; ') };
}

/**
 * The info file for `key` next to the manifest: { info } if there is a usable
 * one, { missing: reason } otherwise (404 included: no prebuilt snapshot for
 * this vetro-wasm and image; no answer within `timeout` ms too). An info file with `base` (a shared snapshot,
 * `sharedPrebuiltInfos`) says the snapshot's files are in that folder,
 * relative to the info file and on its origin: { info, url, base }.
 */
export async function findPrebuilt(manifestUrl, key, { fetch: f = (...a) => globalThis.fetch(...a), timeout = FETCH_TIMEOUT_MS } = {}) {
  const url = prebuiltInfoUrl(manifestUrl, key);
  // Within `timeout` ms, the body too: a server that does not answer is a
  // missing snapshot (cold boot), never a start that waits forever.
  let got;
  try {
    got = await withTimeout(timeout, url, async (signal) => {
      const res = await f(url, { cache: 'no-cache', signal });
      if (!res.ok) return { status: res.status };
      try {
        return { info: await res.json() };
      } catch (e) {
        if (e?.timeout || signal.aborted) throw e;
        return { notJson: true };
      }
    });
  } catch (e) {
    return { missing: e?.timeout ? e.message : `${url}: ${e.message ?? e}` };
  }
  if (got.status) return { missing: got.status === 404 || got.status === 403 ? 'no prebuilt snapshot for this vetro-wasm and image' : `${url}: status ${got.status}` };
  if (got.notJson) return { missing: `${url}: not JSON` };
  const { info } = got;
  const problem = prebuiltProblem(info, key);
  if (problem) return { missing: `${url}: ${problem}` };
  if (info.base === undefined) return { info, url };
  const base = new URL(info.base, url);
  if (base.origin !== new URL(url).origin) return { missing: `${url}: base on another origin` };
  return { info, url, base: base.href };
}

/**
 * The visitor's saved phones (ADR 0052, amendment of 2026-12-03). Two
 * ready-made phones have the same machine key (the plain home screen next to
 * the image, the demo one with catalog apps under `apps/<folder>/`), so the
 * phone kept in this browser is stored under the machine key plus where it
 * started from: `key` for the plain phone, `key-<source>` for the others.
 * Lookups and downloads on the server keep the machine key.
 */
export const savedPhoneKey = (key, source) => (source ? `${key}-${source}` : key);

/**
 * The source part of a saved phone's storage key for a prebuilt folder
 * `base` (a manifest-like URL, see `findPrebuilt`): null for the image's own
 * folder (the plain phone, or no `base`), the folder name for
 * `apps/<folder>/` next to the manifest, `p` and 12 hex digits of the URL's
 * SHA-256 for any other folder (`?prebuilt=URL`).
 */
export async function prebuiltSource(manifestUrl, base) {
  if (!base) return null;
  const at = (u) => new URL('snapshots/', u).href;
  if (at(base) === at(manifestUrl)) return null;
  const apps = new URL('apps/', manifestUrl).href;
  const dir = new URL('..', at(base)).href;
  if (dir.startsWith(apps)) {
    const id = dir.slice(apps.length, -1);
    if (APP_ID.test(id)) return id;
  }
  return `p${(await sha256Hex(new TextEncoder().encode(dir))).slice(0, 12)}`;
}

/**
 * The phone a start resumes, from this browser only (no network): the one
 * saved under `savedPhoneKey(key, source)`, else, for a start that asks for
 * catalog app `app`, a phone of another source whose metadata lists that app
 * (`meta.apps`, a shared demo snapshot: the one downloaded for Flowit serves
 * Minesweeper too). Returns { key, source, meta } of a complete snapshot, or
 * null. The plain phone (`source` null) is never taken for an app, nor an
 * app's phone for a plain start.
 */
export async function findSavedPhone(store, key, { source = null, app = null } = {}) {
  const own = savedPhoneKey(key, source);
  const meta = await store.loadMeta(own);
  if (meta) return { key: own, source, meta };
  if (!source || !app) return null;
  const prefix = `${key}-`;
  const others = (await store.entries()).filter((e) => e.key.startsWith(prefix) && Array.isArray(e.meta?.apps) && e.meta.apps.includes(app));
  for (const e of others.sort((a, b) => (a.key < b.key ? -1 : 1))) {
    const m = await store.loadMeta(e.key);
    if (m) return { key: e.key, source: e.key.slice(prefix.length), meta: m };
  }
  return null;
}

/**
 * Which phone a start runs and where it is kept (ADR 0052, amendment of
 * 2026-12-03). `key` is the machine key; `base` the requested prebuilt folder
 * (`?prebuilt=` or the URL's app, null for the plain phone), `fallback` the
 * image's own snapshot after it, `app` the catalog app asked for, `download`
 * false for a cold boot. First a phone saved in `store` (`findSavedPhone`);
 * otherwise the server's snapshot (`findPrebuiltIn`, with the machine key),
 * saved under the source of the folder that served it, or, when that is the
 * image's own (an app without a snapshot of its own: the plain phone, then
 * the app installed), under the requested one: the next start with that app
 * resumes the phone that has it, and the plain phone stays clean. Returns
 * { key, source } plus `meta` (saved here: restore it), `found` (findPrebuiltIn's
 * { info, base }: download it into `key`) or `missing` (the reason).
 */
export async function findPhone({ store, key, manifestUrl, base = null, fallback = false, app = null, download = true, fetch: f }) {
  const wanted = await prebuiltSource(manifestUrl, base);
  const saved = await findSavedPhone(store, key, { source: wanted, app });
  if (saved) return saved;
  const own = savedPhoneKey(key, wanted);
  if (!download) return { key: own, source: wanted };
  const bases = base ? [base, ...(fallback ? [manifestUrl] : [])] : [manifestUrl];
  const found = await findPrebuiltIn(bases, key, f ? { fetch: f } : {});
  if (!found.info) return { key: own, source: wanted, missing: found.missing };
  const source = (await prebuiltSource(manifestUrl, found.base)) ?? wanted;
  const k = savedPhoneKey(key, source);
  // A phone already kept for that folder (its metadata without the app):
  // resumed, never overwritten by a new download.
  const meta = k === own ? null : await store.loadMeta(k);
  if (meta) return { key: k, source, meta };
  return { key: k, source, found };
}

/**
 * Which saved phone a snapshot's metadata `meta` is (ADR 0052, amendment of
 * 2026-12-03): { apps } of its prebuilt snapshot (`meta.apps`, an app start
 * finds the phone by them) and { from } the folder that served it (its
 * prefetch list and JIT hint are there), both kept in the phone's later
 * saves; nulls without metadata (a phone that was not restored and cold
 * boots carries neither).
 */
export function phoneOrigin(meta) {
  return { apps: Array.isArray(meta?.apps) ? meta.apps : null, from: typeof meta?.from === 'string' ? meta.from : null };
}

/** How long a saved phone whose prefetch list was not there (404) does not ask for it again. */
export const PREFETCH_RECHECK_MS = 7 * 24 * 3600_000;

/**
 * Whether a restore asks for the prebuilt snapshot's prefetch list (published
 * for some snapshots only, after them: tools/aosp/upload-prefetch.sh): yes,
 * unless the saved phone's metadata says it was missing (`meta.noPrefetch`,
 * the ISO time of the 404) less than PREFETCH_RECHECK_MS ago. Each 404 is a
 * red line in the browser's console; a list published later is still found
 * within a week.
 */
export function prefetchDue(noPrefetch, now = Date.now()) {
  const t = typeof noPrefetch === 'string' ? Date.parse(noPrefetch) : NaN;
  return !Number.isFinite(t) || t > now || now - t >= PREFETCH_RECHECK_MS;
}

/**
 * The prefetch list shipped with the site for a phone (ADR 0090), or null:
 * `blocksUrl` is where the bucket would have it (`prebuiltBlocksUrl` of the
 * folder that served the phone: the image's own phones and an app's or the
 * demo's share a key and differ by folder), `version` the image's directory
 * name, `lists` the site's (web/app/prefetch/lists.mjs). Returns the list's
 * path from `version` on when the site has it, whatever server or mirror
 * serves the image; null otherwise (then nothing is asked from the site).
 */
export function sitePrefetchList(blocksUrl, version, lists) {
  if (typeof blocksUrl !== 'string' || typeof version !== 'string' || !version) return null;
  let path;
  try {
    path = new URL(blocksUrl).pathname;
  } catch {
    return null;
  }
  const at = path.lastIndexOf(`/${version}/`);
  if (at < 0) return null;
  const rel = path.slice(at + 1);
  return lists.includes(rel) ? rel : null;
}

/**
 * The slowest line (Mbit/s, the rate the ready-made phone itself was just
 * downloaded at) on which the site's prefetch list is fetched (ADR 0090,
 * "Slow lines").
 */
export const SITE_PREFETCH_MIN_MBPS = 40;

/**
 * Why this visit fetches no prefetch list in the background (ADR 0090), or
 * null when it may: `saveData` the browser asks to save data
 * (`navigator.connection.saveData`: no list at all); `download` `{ bytes,
 * ms }` the ready-made phone downloaded on this visit (null on a later
 * visit or a lazy restore: the site's list is for the visit that downloads
 * the phone, on a line fast enough). `site`: the question is about the
 * site's list (the rate rule applies); otherwise only Save-Data does.
 */
export function prefetchWhyNot({ saveData = false, download = null, site = false, minMbps = SITE_PREFETCH_MIN_MBPS } = {}) {
  if (saveData) return 'the browser asks to save data';
  if (!site) return null;
  if (!download || !(download.bytes > 0) || !(download.ms > 0)) return 'no phone downloaded on this visit';
  const mbps = (download.bytes * 8) / (download.ms * 1000);
  if (mbps < minMbps) return `the phone arrived at ${mbps.toFixed(0)} Mbit/s, under ${minMbps}`;
  return null;
}

/**
 * What a prebuilt snapshot's info file says about its prefetch list: its
 * `prefetch` field, written by the phone maker since 2026-12-04, true when
 * `<key>.blocks.json` is published next to the snapshot, false when it is
 * not (then the page does not ask for it, and no 404 appears in the
 * console); null when the info file does not say (made before the field, or
 * not a boolean): the page asks as before, once a week at most
 * (`prefetchDue`).
 */
export const infoPrefetch = (info) => (typeof info?.prefetch === 'boolean' ? info.prefetch : null);

/**
 * Info file `info` saying whether a prefetch list is published with its
 * snapshot (`prefetch`, read by `infoPrefetch`): every other field as it
 * was, in its order (the snapshot and its hashes are untouched). The makers
 * write `false`; tools/aosp/stamp-prefetch.mjs stamps an existing file
 * (`true` once tools/aosp/upload-prefetch.sh publishes a list). Shared
 * copies (`sharedPrebuiltInfos`) inherit it.
 */
export function withPrefetch(info, has) {
  if (typeof has !== 'boolean') throw new Error(`prefetch must be true or false, not ${has}`);
  if (!info || info.format !== PREBUILT_FORMAT || info.version !== 1) throw new Error('not a prebuilt snapshot info file');
  return { ...info, prefetch: has };
}

/**
 * The record of a missing prefetch list (`SnapshotStore.saveNoPrefetch`) to
 * keep for a phone downloaded with info file `info`, at time `now`: an ISO
 * time when the info file says there is no list (the first restore does not
 * ask; a list published later is still found within PREFETCH_RECHECK_MS),
 * null (cleared) when it says there is one, undefined (leave the record as
 * it is) when it does not say.
 */
export function noPrefetchRecord(info, now = Date.now()) {
  const p = infoPrefetch(info);
  if (p === null) return undefined;
  return p ? null : new Date(now).toISOString();
}

/**
 * A visitor's phone saved before the Android machine got a fixed core count
 * (ADR 0074): `legacy` is [{ cpus, key }] (the machine key the
 * same start had with that many cores). Only when no phone is saved under
 * the current key: an existing phone always wins over downloading the new
 * one, and is restored with the core count it was made with. Returns
 * { cpus, key, source, meta } or null; never asks the network.
 */
export async function findLegacyPhone({ store, key, legacy, manifestUrl, base = null, app = null }) {
  const wanted = await prebuiltSource(manifestUrl, base);
  if (await findSavedPhone(store, key, { source: wanted, app })) return null;
  for (const l of legacy) {
    const saved = await findSavedPhone(store, l.key, { source: wanted, app });
    if (saved) return { cpus: l.cpus, ...saved };
  }
  return null;
}

/**
 * ADR 0087: a phone this browser saved on an older published image, for a
 * start whose default image has none. `older` is olderImages(): the images
 * in order, newest first; only those with an Android snapshot kept here
 * tagged with their version (`meta.image`, saved with every phone since
 * 2026-12-03) are looked at, so a new visitor costs one OPFS listing and no
 * fetch. `keysOf(image)` opens that image (its manifest and disk map) and
 * returns { keys: [{ cpus, key }] (the machine keys, the start's core count
 * first), source (the prebuilt source of the start, prebuiltSource), ... }
 * or null if it cannot be opened. Returns { image, opened, cpus, machineKey,
 * phone } (`phone` as findSavedPhone gives it) or null.
 */
export async function findOlderPhone({ store, older, app = null, keysOf }) {
  if (!older?.length) return null;
  const tagged = new Set((await store.entries()).filter((e) => e.meta && e.meta.progress !== undefined && typeof e.meta.image === 'string').map((e) => e.meta.image));
  for (const image of older) {
    if (!tagged.has(image.version)) continue;
    const opened = await keysOf(image).catch(() => null);
    if (!opened) continue;
    for (const k of opened.keys) {
      const phone = await findSavedPhone(store, k.key, { source: opened.source, app });
      if (phone) return { image, opened, cpus: k.cpus, machineKey: k.key, phone };
    }
  }
  return null;
}

/**
 * Downloads the prebuilt snapshot described by `info` from `url` into `file`
 * (FileSystemSyncAccessHandle interface), resuming after the chunks `resume`
 * says are already verified ({ sha256, verified }, or null). Each chunk is
 * checked against its SHA-256 before it is written; after each chunk
 * `saveResume({ sha256, verified }, note)` records progress, beside the
 * download and never awaited by it (`note(step)` names each storage call it
 * makes, for the trace). Network errors, and
 * a connection that sends nothing for `stallMs` (ADR 0099: the headers or
 * the next bytes; the clock restarts with every piece that arrives), are
 * retried (with a Range from the last verified chunk) up to `retries` times
 * in a row. `onProgress({ loaded, total, verified, resumedFrom })`;
 * `onRetry({ error, stall, attempt, of, loaded, total, retries, stalls })`
 * before each pause to try again (`attempt` the next one, of `of`). An error
 * that gives up carries `retries` and `stalls`, and `stall` when the last
 * attempt was a stall. Returns { bytes, ms, resumedFrom, retries, stalls }.
 */
export async function downloadPrebuilt(info, url, file, { resume = null, saveResume = async () => {}, onProgress = () => {}, onRetry = () => {}, fetch: f = (...a) => globalThis.fetch(...a), retries = 6, digest = sha256Hex, stallMs = STALL_MS, stepMs = STEP_MS, trace = downloadTrace() } = {}) {
  // Where the download is (ADR 0099, "Where a download stops"): the step
  // it awaits and since when, for the page's diagnostics; the steps that
  // are not the network (the digest, the resume record) have a limit too.
  const mark = (step) => {
    trace.step = step;
    trace.since = performance.now();
  };
  const timed = async (step, key, p) => {
    mark(step);
    const t = performance.now();
    try {
      return await withTimeout(stepMs, step === 'digest' ? 'checking a piece of the phone' : "the browser's storage", () => p);
    } catch (e) {
      // A step that never ended: said, not retried (it is not the network).
      if (e?.timeout) e.fatal = true;
      throw e;
    } finally {
      const ms = performance.now() - t;
      trace[`${key}Ms`] += ms;
      trace[`max${key[0].toUpperCase()}${key.slice(1)}Ms`] = Math.max(trace[`max${key[0].toUpperCase()}${key.slice(1)}Ms`], ms);
    }
  };
  const t0 = performance.now();
  // The resume record: one write under way at most, the newest state kept
  // for after it; each storage call of a write timed (`note(step)`).
  let nextRecord = null;
  const record = (state) => {
    if (trace.record) {
      if (nextRecord) trace.skipped++;
      nextRecord = state;
      return;
    }
    const t = performance.now();
    trace.records++;
    trace.record = { verified: state.verified, step: 'start', since: t };
    const note = (step) => {
      const now = performance.now();
      if (trace.record) {
        const prev = trace.record.step;
        trace.recordSteps[prev] = Math.max(trace.recordSteps[prev] ?? 0, now - trace.record.since);
        trace.record.step = step;
        trace.record.since = now;
      }
    };
    Promise.resolve().then(() => saveResume(state, note)).then(() => {
      trace.recorded = state.verified;
    }, () => {}).finally(() => {
      note('done');
      const ms = performance.now() - t;
      trace.saveResumeMs += ms;
      trace.maxSaveResumeMs = Math.max(trace.maxSaveResumeMs, ms);
      trace.record = null;
      const next = nextRecord;
      nextRecord = null;
      if (next) record(next);
    });
  };
  const n = info.chunks.length;
  let verified = resume && resume.sha256 === info.sha256 ? Math.min(resume.verified | 0, n) : 0;
  if (!resume || resume.sha256 !== info.sha256) file.truncate(0);
  const resumedFrom = verified * PREBUILT_CHUNK;
  let got = 0;
  let failures = 0;
  let totalRetries = 0;
  let stalls = 0;
  let stalledRun = 0;
  const buf = new Uint8Array(PREBUILT_CHUNK);
  while (verified < n) {
    const start = verified * PREBUILT_CHUNK;
    let fill = 0;
    const guard = stallGuard(stallMs);
    try {
      mark('fetch');
      trace.requests++;
      const res = await guard.step(f(url, { headers: start ? { Range: `bytes=${start}-` } : {}, cache: 'no-store', signal: guard.signal }));
      if (start && res.status !== 206) throw Object.assign(new Error(`${url}: no Range support (status ${res.status})`), { fatal: true });
      if (!start && res.status !== 200 && res.status !== 206) throw Object.assign(new Error(`${url}: status ${res.status}`), { fatal: res.status < 500 });
      const reader = res.body.getReader();
      for (;;) {
        mark('read');
        const { done, value } = await guard.step(reader.read()).catch((e) => {
          if (e.stall) reader.cancel().catch(() => {});
          throw e;
        });
        if (done) break;
        let at = 0;
        while (at < value.length) {
          const want = Math.min(PREBUILT_CHUNK, info.size - verified * PREBUILT_CHUNK);
          const take = Math.min(want - fill, value.length - at);
          buf.set(value.subarray(at, at + take), fill);
          fill += take;
          at += take;
          got += take;
          trace.got = got;
          if (fill === want) {
            const chunk = buf.subarray(0, want);
            const sum = await timed('digest', 'digest', digest(chunk));
            if (sum !== info.chunks[verified]) {
              await reader.cancel().catch(() => {});
              throw Object.assign(new Error(`chunk ${verified}: sha256 ${sum}, expected ${info.chunks[verified]}`), { chunk: true });
            }
            mark('write');
            const tw = performance.now();
            if (file.write(chunk, { at: verified * PREBUILT_CHUNK }) !== want) throw Object.assign(new Error('short write'), { fatal: true });
            verified++;
            fill = 0;
            failures = 0;
            stalledRun = 0;
            file.flush();
            trace.writeMs += performance.now() - tw;
            trace.maxWriteMs = Math.max(trace.maxWriteMs, performance.now() - tw);
            trace.verified = verified;
            // Not awaited (ADR 0099, amendment): a record that does not
            // answer must not stop the download; the next visit then
            // resumes from an older point.
            record({ sha256: info.sha256, verified });
            if (verified === n) {
              if (at < value.length) throw Object.assign(new Error(`${url}: longer than ${info.size} bytes`), { fatal: true });
              await reader.cancel().catch(() => {});
              break;
            }
          }
          onProgress({ loaded: verified * PREBUILT_CHUNK + fill, total: info.size, verified, resumedFrom });
        }
        if (verified === n) break;
      }
      if (verified < n) throw new Error(`${url}: connection closed after ${start + got} bytes`);
    } catch (e) {
      if (e.fatal) throw Object.assign(e, { retries: totalRetries, stalls });
      failures++;
      if (e.stall) {
        stalls++;
        stalledRun++;
      } else stalledRun = 0;
      // A damaged chunk twice in a row is not the network.
      if (failures > retries || (e.chunk && failures > 1)) {
        // Said plainly when every attempt in a row went quiet (ADR 0099).
        if (e.stall && stalledRun === failures) e.message = `${stallText(stallMs)}, ${failures} times in a row`;
        throw Object.assign(e, { retries: totalRetries, stalls });
      }
      totalRetries++;
      onRetry({ error: String(e.message ?? e), stall: !!e.stall, attempt: failures + 1, of: retries + 1, loaded: verified * PREBUILT_CHUNK, total: info.size, retries: totalRetries, stalls });
      mark('pause');
      await new Promise((ok) => setTimeout(ok, Math.min(8000, 250 << failures)));
    } finally {
      guard.done();
    }
  }
  if (file.getSize() !== info.size) file.truncate(info.size);
  mark('done');
  return { bytes: got, ms: performance.now() - t0, resumedFrom, retries: totalRetries, stalls, records: { written: trace.records, recorded: trace.recorded, skipped: trace.skipped, pending: trace.record ? { ...trace.record, ageMs: Math.round(performance.now() - trace.record.since) } : null, maxMs: Math.round(trace.maxSaveResumeMs), steps: { ...trace.recordSteps } } };
}
