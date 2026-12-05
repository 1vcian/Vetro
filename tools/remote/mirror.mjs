#!/usr/bin/env node
// A local, read-only mirror of the project's public bucket, for the build VM
// (tools/remote/README.md): the current phone image, every ready-made phone
// and the app catalog, laid out exactly like the bucket, so that a page served
// on ANY port can run the phone (the bucket's CORS answers only the live site
// and http://127.0.0.1:8080 / http://localhost:8080). Served by
// tools/remote/mirror-serve.mjs.
//
//   node tools/remote/mirror.mjs sync [--out DIR] [--version V] [--rate 20M]
//        [--key KEY ...] [--no-sources] [--keep] [--check] [--dry-run]
//   node tools/remote/mirror.mjs status [--out DIR]
//
// DIR defaults to $VETRO_MIRROR_DIR or ~/vetro-mirror; V to the image the app
// offers first (web/node/android.mjs). Layout (the bucket's):
//
//   aosp/<V>/manifest.json, boot.img, vendor_boot.img, init_boot.img,
//       super.img, userdata.img, build-info.txt, SHA256SUMS, sources/...
//   aosp/<V>/web/disk.json, web/disk-head.bin
//   aosp/<V>/snapshots/<key>.json|.snap|.jit|.blocks.json
//   aosp/<V>/apps/<folder>/snapshots/<key>.json (+ .snap/.jit unless the info
//       file's `base` points at a shared folder, e.g. apps/demo/)
//   catalog/v1.json, catalog/apks/..., catalog/icons/...
//   .mirror/state.json (what was verified, against what), .mirror/misses.log
//       (404s the server saw), .mirror/sync.lock
//
// The bucket has no listing, so the ready-made phones are found by key: the
// keys named by the release definitions (tools/release/image-*.json), the
// image's GitHub releases (phones.json), the live site's
// android-prebuilt.json, the snapshot info files the mirror's server was asked
// for and did not have (.mirror/misses.log), and --key; each key is looked for
// in snapshots/, apps/demo/snapshots/ and apps/<id>/snapshots/ for every
// catalog app. A key missing from all of these is not mirrored: a run that
// asks for it gets a 404 (a cold boot) and the next sync picks it up from
// misses.log.
//
// Every file is checked against the bucket's own index files: the image's
// files against manifest.json (size, sha256), disk-head.bin against
// web/disk.json, each .snap against its info file (size, sha256), each APK
// against catalog/v1.json. The bucket gives no sha256 for a few files: the
// .jit hints (their size is in the info file's measures.jitHint), the
// .blocks.json lists and the catalog's icons; those are checked against the
// size the bucket reports, and against the image's GitHub release
// (phones.json) when it lists them. Index files themselves (manifest.json,
// disk.json, the info files, the catalog) are the roots: copied as fetched.
//
// sync: fetches the index files, compares them with what the mirror has
// verified (.mirror/state.json), downloads only what changed (curl, resumable,
// --rate limits the speed; under nice/ionice), each file into a temporary
// dot-name next to its place (never served) and renamed into place only once
// verified; index files are written last (data before the files that name
// it), each atomically; files no longer on the bucket are removed (--keep
// keeps them). --check hashes every file again. --dry-run only prints the plan.

import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ANDROID_VERSIONS } from '../../web/node/android.mjs';
import { CATALOG_URL } from '../../web/node/catalog.mjs';
import { BUCKET_AOSP, fileSha256, releaseTag, releaseUrl, SITE_APP } from '../release/lib.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
export const BUCKET = BUCKET_AOSP.replace(/\/aosp$/, '');
const KEY = /^[0-9a-f]{32}$/;

const args = process.argv.slice(2);
const cmd = args[0];
const opt = (n, d = null) => {
  const a = args.find((x) => x === `--${n}` || x.startsWith(`--${n}=`));
  if (!a) return d;
  return a.includes('=') ? a.slice(a.indexOf('=') + 1) : args[args.indexOf(a) + 1];
};
const opts = (n) => args.flatMap((x, i) => (x === `--${n}` ? [args[i + 1]] : x.startsWith(`--${n}=`) ? [x.slice(n.length + 3)] : []));
const flag = (n) => args.includes(`--${n}`);
const out = resolve(opt('out', process.env.VETRO_MIRROR_DIR ?? join(homedir(), 'vetro-mirror')));
const meta = join(out, '.mirror');
const stateFile = join(meta, 'state.json');
const log = (s) => console.log(`[mirror ${new Date().toISOString().slice(11, 19)}] ${s}`);
const MiB = (n) => `${(n / 2 ** 20).toFixed(1)} MiB`;

/** GET with retries: { status, body (Buffer), etag } (status 404/403 returned, not thrown). */
async function get(url, { method = 'GET', tries = 4 } = {}) {
  for (let i = 1; ; i++) {
    try {
      const res = await fetch(url, { method, cache: 'no-store', signal: AbortSignal.timeout(60_000) });
      const body = method === 'HEAD' ? Buffer.alloc(0) : Buffer.from(await res.arrayBuffer());
      if (res.status >= 500) throw new Error(`HTTP ${res.status}`);
      return { status: res.status, body, etag: res.headers.get('etag'), size: Number(res.headers.get('content-length') ?? -1) };
    } catch (e) {
      if (i >= tries) throw new Error(`${url}: ${e.message}`);
      await new Promise((ok) => setTimeout(ok, 2000 * i));
    }
  }
}
const getJson = async (url) => {
  const r = await get(url);
  if (r.status !== 200) return { status: r.status, json: null, body: null };
  return { status: 200, json: JSON.parse(r.body.toString('utf8')), body: r.body };
};

/** The mirror's path of a bucket URL, or null if it is not on the bucket. */
const bucketPath = (url) => (url.startsWith(`${BUCKET}/`) ? decodeURIComponent(url.slice(BUCKET.length + 1)) : null);

function loadState() {
  try {
    return JSON.parse(readFileSync(stateFile, 'utf8'));
  } catch {
    return { files: {} };
  }
}

function writeAtomic(path, data) {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = join(dirname(path), `.${path.split('/').pop()}.tmp-${process.pid}`);
  writeFileSync(tmp, data);
  renameSync(tmp, path);
}

/** One sync at a time: a pid file, taken over if its process is gone. */
function lock() {
  mkdirSync(meta, { recursive: true });
  const f = join(meta, 'sync.lock');
  if (existsSync(f)) {
    const pid = Number(readFileSync(f, 'utf8'));
    let alive = false;
    try {
      process.kill(pid, 0);
      alive = true;
    } catch {
      alive = false;
    }
    if (alive && pid !== process.pid) throw new Error(`another sync is running (pid ${pid}, ${f})`);
  }
  writeFileSync(f, String(process.pid));
  process.on('exit', () => rmSync(f, { force: true }));
  for (const s of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(s, () => process.exit(130));
}

/** The keys of ready-made phones worth looking for, with where each came from. */
async function candidateKeys(version) {
  const keys = new Map();
  const add = (k, why) => {
    if (!KEY.test(k ?? '')) return;
    if (!keys.has(k)) keys.set(k, new Set());
    keys.get(k).add(why);
  };
  const releaseSha = new Map(); // bucket path in the image folder -> sha256 (the GitHub release's phones.json)
  const folders = new Set();
  for (const f of readdirSync(join(root, 'tools/release')).filter((x) => /^image-.*\.json$/.test(x))) {
    const def = JSON.parse(readFileSync(join(root, 'tools/release', f), 'utf8'));
    if (def.version !== version) continue;
    for (const p of def.phones ?? []) {
      add(p.key, f);
      if (p.folder) folders.add(`${p.folder.replace(/\/$/, '')}/`);
      for (const a of p.aliases ?? []) folders.add(`${a.replace(/\/$/, '')}/`);
    }
  }
  for (let r = 1; r <= 9; r++) {
    const tag = releaseTag(version, r);
    let got;
    try {
      got = await getJson(releaseUrl(tag, 'phones.json'));
    } catch (e) {
      log(`release ${tag}: ${e.message}`);
      break;
    }
    if (got.status !== 200) break;
    for (const p of got.json.phones ?? []) add(p.key, `release ${tag}`);
    for (const a of got.json.assets ?? []) for (const p of a.paths ?? []) if (a.sha256) releaseSha.set(p, a.sha256);
  }
  try {
    const hint = await getJson(new URL('android-prebuilt.json', SITE_APP).href);
    if (hint.json && new URL(hint.json.manifest).pathname.includes(`/${version}/`)) add(hint.json.key, 'live site');
  } catch (e) {
    log(`live site hint: ${e.message}`);
  }
  try {
    for (const line of readFileSync(join(meta, 'misses.log'), 'utf8').split('\n')) {
      const m = /\/aosp\/([^/]+)\/(.*\/)?snapshots\/([0-9a-f]{32})\.json$/.exec(line.trim());
      if (m && m[1] === version) {
        add(m[3], 'asked for (misses.log)');
        if (m[2]) folders.add(m[2]);
      }
    }
  } catch {
    // no misses yet
  }
  for (const k of opts('key')) add(k, '--key');
  return { keys, releaseSha, folders };
}

async function sync() {
  lock();
  const version = opt('version', ANDROID_VERSIONS[0].version);
  const rate = opt('rate');
  const image = `aosp/${version}`;
  const state = loadState();
  const files = new Map(); // mirror path -> { size, sha256, by, url }
  const roots = new Map(); // mirror path -> Buffer (index files, written last)
  const want = (path, f) => {
    const old = files.get(path);
    if (old && ((old.sha256 && f.sha256 && old.sha256 !== f.sha256) || (old.size !== null && f.size !== null && old.size !== f.size))) {
      throw new Error(`${path}: ${old.by} and ${f.by} disagree`);
    }
    files.set(path, { ...old, ...f, sha256: f.sha256 ?? old?.sha256 ?? null, size: f.size ?? old?.size ?? null, by: old ? `${old.by}, ${f.by}` : f.by });
  };

  // The image: its manifest and disk map.
  const man = await getJson(`${BUCKET}/${image}/manifest.json`);
  if (man.status !== 200) throw new Error(`${image}/manifest.json: HTTP ${man.status}`);
  if (man.json.version !== version) throw new Error(`manifest.json is for ${man.json.version}`);
  roots.set(`${image}/manifest.json`, man.body);
  for (const f of man.json.files) {
    if (f.path.includes('..') || f.path.startsWith('/')) throw new Error(`manifest: bad path ${f.path}`);
    if (flag('no-sources') && f.path.startsWith('sources/')) continue;
    want(`${image}/${f.path}`, { size: f.size, sha256: f.sha256, by: 'manifest.json' });
  }
  const disk = await getJson(`${BUCKET}/${image}/web/disk.json`);
  if (disk.status !== 200) throw new Error(`${image}/web/disk.json: HTTP ${disk.status}`);
  roots.set(`${image}/web/disk.json`, disk.body);
  const diskSha = (await import('node:crypto')).createHash('sha256').update(disk.body).digest('hex');
  for (const f of disk.json.files) {
    const p = bucketPath(new URL(f.path, `${BUCKET}/${image}/web/disk.json`).href);
    if (!p) throw new Error(`disk.json: ${f.path} is not on the bucket`);
    want(p, { size: f.size, sha256: f.sha256, by: 'web/disk.json' });
  }

  // The app catalog.
  const cat = await getJson(CATALOG_URL);
  if (cat.status !== 200) throw new Error(`${CATALOG_URL}: HTTP ${cat.status}`);
  const catPath = bucketPath(CATALOG_URL);
  roots.set(catPath, cat.body);
  const appIds = [];
  for (const a of cat.json.apps ?? []) {
    appIds.push(a.id);
    const apk = bucketPath(new URL(a.apk, CATALOG_URL).href);
    if (apk) want(apk, { size: a.size, sha256: a.sha256, by: 'catalog/v1.json' });
    else log(`catalog: ${a.id}'s APK is not on the bucket, not mirrored`);
    if (a.icon) {
      const icon = bucketPath(new URL(a.icon, CATALOG_URL).href);
      if (icon) want(icon, { size: null, sha256: null, by: 'catalog/v1.json (icon)', probe: true });
    }
  }

  // The ready-made phones.
  const { keys, releaseSha, folders } = await candidateKeys(version);
  for (const f of ['snapshots/', 'apps/demo/snapshots/', ...appIds.map((id) => `apps/${id}/snapshots/`)]) folders.add(f);
  const phones = [];
  const pending = [...folders].map((f) => f);
  const seen = new Set();
  while (pending.length) {
    const folder = pending.shift();
    if (seen.has(folder)) continue;
    seen.add(folder);
    for (const [key] of keys) {
      const infoPath = `${image}/${folder}${key}.json`;
      const got = await getJson(`${BUCKET}/${infoPath}`);
      if (got.status !== 200) continue;
      const info = got.json;
      if (info.key !== key || info.parts?.android !== version) {
        log(`${infoPath}: for key ${info.key}, image ${info.parts?.android}: skipped`);
        continue;
      }
      roots.set(infoPath, got.body);
      if (info.parts?.disk?.sha256 && info.parts.disk.sha256 !== diskSha) log(`warning: ${infoPath} was made for another web/disk.json`);
      if (info.base !== undefined) {
        // A shared phone (ADR 0052): its files are in the base folder.
        const base = bucketPath(new URL(info.base, `${BUCKET}/${infoPath}`).href);
        if (!base?.startsWith(`${image}/`)) throw new Error(`${infoPath}: base ${info.base} outside the image`);
        const f = `${base.slice(image.length + 1)}snapshots/`;
        if (!seen.has(f)) pending.push(f);
        phones.push({ info: infoPath, base: f, key, why: [...keys.get(key)] });
        continue;
      }
      const dir = `${image}/${folder}`;
      want(`${dir}${key}.snap`, { size: info.size, sha256: info.sha256, by: 'info file' });
      const jitBytes = info.measures?.jitHint?.bytes ?? null;
      want(`${dir}${key}.jit`, { size: jitBytes, sha256: null, by: jitBytes ? 'info file (size)' : 'bucket (size)', probe: true, optional: true });
      want(`${dir}${key}.blocks.json`, { size: null, sha256: null, by: 'bucket (size)', probe: true, optional: true });
      phones.push({ info: infoPath, key, profile: info.measures?.profile ?? null, cpus: info.measures?.cpus ?? null, app: info.meta?.app ?? null, size: info.size, why: [...keys.get(key)] });
    }
  }
  for (const [p, f] of files) if (!f.sha256 && releaseSha.has(p.slice(image.length + 1))) f.release = releaseSha.get(p.slice(image.length + 1));

  // Probe the files the bucket gives no sha256 for: their size and ETag.
  for (const [p, f] of [...files]) {
    if (!f.probe) continue;
    const h = await get(`${BUCKET}/${p}`, { method: 'HEAD' });
    if (h.status === 404 && f.optional) {
      files.delete(p);
      continue;
    }
    if (h.status !== 200) throw new Error(`${p}: HTTP ${h.status}`);
    if (f.size !== null && h.size !== f.size) throw new Error(`${p}: ${h.size} bytes on the bucket, ${f.by} says ${f.size}`);
    f.size = h.size;
    f.etag = h.etag;
  }

  const total = [...files.values()].reduce((n, f) => n + f.size, 0);
  log(`${version}: ${files.size} files (${MiB(total)}), ${phones.length} phone info files, ${appIds.length} catalog apps`);
  for (const ph of phones) log(`  ${ph.info}${ph.base ? ` -> ${ph.base}` : ` (${ph.profile ?? '?'}, ${ph.cpus ?? '?'} cores${ph.app ? `, ${ph.app}` : ''}, ${MiB(ph.size)})`} [${ph.why.join(', ')}]`);

  // What is already verified, what must be fetched.
  const todo = [];
  const verified = {};
  for (const [p, f] of files) {
    const local = join(out, p);
    const s = state.files?.[p];
    const st = existsSync(local) ? statSync(local) : null;
    const same = st && s && st.size === f.size && s.size === f.size && Math.floor(st.mtimeMs) === s.mtime
      && (f.sha256 ? s.sha256 === f.sha256 : s.etag === f.etag);
    if (same && !flag('check')) {
      verified[p] = s;
      continue;
    }
    if (st && st.size === f.size && f.sha256) {
      const got = await fileSha256(local);
      if (got === f.sha256) {
        verified[p] = { size: f.size, sha256: got, by: f.by, mtime: Math.floor(st.mtimeMs), etag: f.etag ?? null };
        continue;
      }
    }
    todo.push([p, f]);
  }
  const need = todo.reduce((n, [, f]) => n + f.size, 0);
  log(`to download: ${todo.length} files, ${MiB(need)}${rate ? ` at most ${rate}/s` : ''}`);
  if (flag('dry-run')) {
    for (const [p, f] of todo) log(`  ${p} (${MiB(f.size)}, ${f.by})`);
    return;
  }
  for (const [p, f] of todo) {
    const local = join(out, p);
    mkdirSync(dirname(local), { recursive: true });
    // A dot-name: mirror-serve.mjs never serves it.
    const part = join(dirname(local), `.${p.split('/').pop()}.part`);
    if (existsSync(part) && statSync(part).size > f.size) rmSync(part);
    log(`${p}: ${MiB(f.size)} from ${f.by}`);
    const curl = ['curl', '-fsS', '--retry', '8', '--retry-delay', '5', '--retry-all-errors', '-C', '-', '-o', part];
    if (rate) curl.push('--limit-rate', rate);
    curl.push(`${BUCKET}/${p.split('/').map(encodeURIComponent).join('/')}`);
    const low = commandExists('ionice') ? ['ionice', '-c', '3', 'nice', '-n', '19'] : ['nice', '-n', '19'];
    if (!(existsSync(part) && statSync(part).size === f.size)) {
      const r = spawnSync(low[0], [...low.slice(1), ...curl], { stdio: 'inherit' });
      if (r.status !== 0) throw new Error(`${p}: curl exited ${r.status}`);
    }
    const st = statSync(part);
    if (st.size !== f.size) {
      rmSync(part);
      throw new Error(`${p}: ${st.size} bytes, ${f.by} says ${f.size}`);
    }
    const got = await fileSha256(part);
    if (f.sha256 && got !== f.sha256) {
      rmSync(part);
      throw new Error(`${p}: sha256 ${got}, ${f.by} says ${f.sha256}`);
    }
    if (f.release && f.release !== got) log(`warning: ${p} differs from the GitHub release's copy (the bucket changed since the release)`);
    renameSync(part, local);
    verified[p] = { size: f.size, sha256: got, by: f.by, mtime: Math.floor(statSync(local).mtimeMs), etag: f.etag ?? null };
    // Saved after every file: an interrupted sync keeps what it verified.
    writeAtomic(stateFile, JSON.stringify({ ...state, files: { ...state.files, ...verified } }, null, 1));
  }

  // The index files last: info files, then the disk map and the manifest, then the catalog.
  const order = (p) => (p.endsWith('/manifest.json') ? 2 : p.endsWith('/web/disk.json') ? 1 : p === catPath ? 3 : 0);
  for (const [p, body] of [...roots].sort((a, b) => order(a[0]) - order(b[0]))) {
    const local = join(out, p);
    if (!existsSync(local) || !readFileSync(local).equals(body)) writeAtomic(local, body);
    const { createHash } = await import('node:crypto');
    verified[p] = { size: body.length, sha256: createHash('sha256').update(body).digest('hex'), by: 'index (as fetched)', mtime: Math.floor(statSync(local).mtimeMs) };
  }

  // Files no longer on the bucket.
  let removed = 0;
  if (!flag('keep')) {
    const walk = (d) => {
      for (const e of readdirSync(d, { withFileTypes: true })) {
        if (e.name === '.mirror') continue;
        const full = join(d, e.name);
        if (e.isDirectory()) {
          walk(full);
          if (!readdirSync(full).length) rmdirSync(full);
        } else if (!verified[relative(out, full)] && !e.name.endsWith('.part')) {
          rmSync(full);
          removed++;
          log(`removed ${relative(out, full)} (no longer on the bucket)`);
        }
      }
    };
    walk(out);
  }
  const keyList = [...keys].map(([k, why]) => ({ key: k, why: [...why] }));
  writeAtomic(stateFile, JSON.stringify({
    version, bucket: BUCKET, syncedAt: new Date().toISOString(), manifest: `${image}/manifest.json`, catalog: catPath,
    phones, keys: keyList, files: verified,
  }, null, 1));
  log(`done: ${Object.keys(verified).length} files verified, ${todo.length} downloaded, ${removed} removed; ${out}`);
}

function commandExists(c) {
  try {
    execFileSync('sh', ['-c', `command -v ${c}`], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

function status() {
  const s = loadState();
  if (!s.version) {
    console.log(`${out}: not synced yet (node tools/remote/mirror.mjs sync)`);
    process.exit(1);
  }
  const files = Object.entries(s.files);
  const bytes = files.reduce((n, [, f]) => n + f.size, 0);
  console.log(`${out}: image ${s.version}, synced ${s.syncedAt}, ${files.length} files (${MiB(bytes)})`);
  for (const ph of s.phones ?? []) console.log(`  ${ph.info}${ph.base ? ` -> ${ph.base}` : ` (${ph.profile ?? '?'}, ${ph.cpus ?? '?'} cores${ph.app ? `, ${ph.app}` : ''})`}`);
}

if (cmd === 'sync') {
  await sync().catch((e) => {
    console.error(`ERROR: ${e.message}`);
    process.exit(1);
  });
} else if (cmd === 'status') {
  status();
} else {
  console.error('usage: mirror.mjs sync [--out DIR] [--version V] [--rate 20M] [--key KEY ...] [--no-sources] [--keep] [--check] [--dry-run] | status [--out DIR]');
  process.exit(2);
}
