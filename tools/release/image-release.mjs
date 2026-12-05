#!/usr/bin/env node
// The phone image's GitHub release (ADR 0073, docs/specs/image-release.md):
// downloads the image and its ready-made phones from the public bucket (no
// credentials), verifies every file, gives the assets flat names, bundles the
// GPL/LGPL sources into one archive, and writes the release's index
// (phones.json), SHA256SUMS, the release notes and the `gh release create`
// command.
//
//   node tools/release/image-release.mjs --out DIR [options]
//
//   --def FILE         the release definition (default
//                      tools/release/image-fc198d7.json): image version,
//                      revision, the phones (key, bucket folder, .jit, variant,
//                      the folders that alias it)
//   --out DIR          the staging directory: DIR/assets/ (exactly the files
//                      to upload), DIR/notes.md, DIR/gh-command.txt,
//                      DIR/sources/ (the archive's members, kept for a rerun)
//   --verification F   check-phones.mjs's results: recorded in phones.json and
//                      the notes. Without it the notes say "not verified" and
//                      the release cannot be published
//   --site-data FILE   also writes the Downloads page's image section into FILE
//   --guide FILE       also writes the table of ready-made phones in the user
//                      guide (docs/user/speed-and-cores.md, guideTable)
//                      (web/site/downloads/data.json)
//   --target REF       the commit the tag points at (default: the commit that
//                      built the image, build-info.txt's vetro_rev, if known)
//   --dry-run          everything but the publishing: prints the command
//
// Reruns are cheap: a file already in DIR/assets with the right size and
// sha256 is kept (DIR/verified.json records what was checked, by size and
// mtime), an interrupted download resumes with a Range request.

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  BUCKET_AOSP, fetchVerified, fileSha256, ghCommand, guideTable, planRelease, releaseIndex, releaseNotes, sha256sums, siteImageData, tarSize, withGuideTable, writeTar,
} from './lib.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const args = process.argv.slice(2);
const opt = (n, d = null) => {
  const a = args.find((x) => x === `--${n}` || x.startsWith(`--${n}=`));
  if (!a) return d;
  return a.includes('=') ? a.slice(a.indexOf('=') + 1) : args[args.indexOf(a) + 1];
};
const dryRun = args.includes('--dry-run');
const defPath = resolve(opt('def', join(root, 'tools/release/image-fc198d7.json')));
const outArg = opt('out');
if (!outArg) throw new Error('--out DIR: the staging directory');
const out = resolve(outArg);
const def = JSON.parse(readFileSync(defPath, 'utf8'));
const bucket = `${def.bucket ?? BUCKET_AOSP}/${def.version}/`;
const assetsDir = join(out, 'assets');
mkdirSync(assetsDir, { recursive: true });

const log = (s) => console.log(s);
const recordPath = join(out, 'verified.json');
const record = existsSync(recordPath) ? JSON.parse(readFileSync(recordPath, 'utf8')) : {};
const known = (file, st) => {
  const r = record[file];
  return r && r.size === st.size && r.mtimeMs === st.mtimeMs ? r : null;
};
const remember = (file, r) => {
  record[file] = { size: r.size, sha256: r.sha256, mtimeMs: statSync(file).mtimeMs };
  writeFileSync(recordPath, JSON.stringify(record, null, 1));
};
/** Downloads a bucket path into `file`, verified; returns { size, sha256 }. */
async function get(path, file, expect = {}) {
  const t = Date.now();
  const r = await fetchVerified(new URL(path, bucket).href, file, { ...expect, known, log });
  remember(file, r);
  if (r.fetched) log(`  ${path}: ${(r.size / 2 ** 20).toFixed(1)} MiB in ${((Date.now() - t) / 1000).toFixed(0)} s`);
  return r;
}

log(`image ${def.version}, revision ${def.revision ?? 1}: ${bucket}`);
// The roots: the manifest, the phones' info files, the disk map.
const got = new Map();
got.set('manifest.json', await get('manifest.json', join(assetsDir, 'manifest.json')));
const manifest = JSON.parse(readFileSync(join(assetsDir, 'manifest.json'), 'utf8'));
const infos = {};
const tmpInfo = join(out, 'info');
mkdirSync(tmpInfo, { recursive: true });
for (const p of def.phones) {
  const f = join(tmpInfo, `${p.folder.replaceAll('/', '_')}_${p.key}.json`);
  await get(`${p.folder}/${p.key}.json`, f);
  infos[`${p.key}@${p.folder}`] = JSON.parse(readFileSync(f, 'utf8'));
}
const diskShas = new Set(Object.values(infos).map((i) => i.parts?.disk?.sha256));
if (diskShas.size !== 1) throw new Error(`the phones name ${diskShas.size} disk maps`);
const [diskJsonSha] = diskShas;
const diskFile = join(assetsDir, 'web-disk.json');
got.set('web-disk.json', await get('web/disk.json', diskFile, { sha256: diskJsonSha }));
const disk = JSON.parse(readFileSync(diskFile, 'utf8'));
const head = disk.files.find((f) => f.path === 'disk-head.bin');

const plan = planRelease(def, manifest, infos, { diskJsonSha, diskHead: head ? { size: head.size, sha256: head.sha256 } : null });
// The info files as read above: the assets must be the same bytes.
for (const p of plan.phones) {
  const a = plan.assets.find((x) => x.name === p.assets.info);
  a.sha256 = record[join(tmpInfo, `${a.paths[0].slice(0, -p.key.length - 6).replaceAll('/', '_')}_${p.key}.json`)].sha256;
}
log(`release ${plan.tag}: ${plan.assets.length} assets, ${plan.phones.length} phones`);

// Every asset.
for (const a of plan.assets) {
  if (a.kind === 'sources') continue;
  const file = join(assetsDir, a.name);
  const r = got.get(a.name) ?? await get(a.paths[0], file, { size: a.size, sha256: a.sha256 });
  if (a.size !== null && r.size !== a.size) throw new Error(`${a.name}: ${r.size} bytes, expected ${a.size}`);
  a.size = r.size;
  a.sha256 = r.sha256;
}
// The sources: each member verified against the manifest, then one archive.
const src = plan.assets.find((a) => a.kind === 'sources');
if (src) {
  const files = [];
  for (const m of src.members) {
    const file = join(out, m.path);
    mkdirSync(dirname(file), { recursive: true });
    await get(m.path, file, { size: m.size, sha256: m.sha256 });
    files.push({ path: m.path, file });
  }
  const tar = join(assetsDir, src.name);
  const want = tarSize(src.members);
  const k = existsSync(tar) ? known(tar, statSync(tar)) : null;
  if (k && k.size === want) src.sha256 = k.sha256;
  else {
    src.sha256 = await writeTar(tar, files);
    remember(tar, { size: statSync(tar).size, sha256: src.sha256 });
  }
  if (statSync(tar).size !== want) throw new Error(`${src.name}: ${statSync(tar).size} bytes, expected ${want}`);
  log(`  ${src.name}: ${src.members.length} files, ${(want / 2 ** 20).toFixed(0)} MiB`);
}

// Nothing else in assets/: the upload is `assets/*`.
const names = new Set([...plan.assets.map((a) => a.name), 'phones.json', 'SHA256SUMS']);
for (const f of readdirSync(assetsDir)) {
  if (!names.has(f)) {
    log(`  removing ${f} from assets/ (not part of the release)`);
    rmSync(join(assetsDir, f));
  }
}

const verPath = opt('verification');
const verification = verPath ? JSON.parse(readFileSync(verPath, 'utf8')) : null;
if (verification) {
  for (const p of plan.phones) {
    const r = verification.phones.find((x) => x.name === p.name);
    if (!r) throw new Error(`${verPath}: no result for ${p.name}`);
    if (r.sha256 && r.sha256 !== p.sha256) throw new Error(`${verPath}: ${p.name} was checked with another snapshot (${r.sha256})`);
  }
}
const buildInfo = Object.fromEntries(readFileSync(join(assetsDir, 'build-info.txt'), 'utf8').split('\n').filter((l) => /^\w+=/.test(l)).map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));
const index = releaseIndex(plan, { verification, buildInfo });
writeFileSync(join(assetsDir, 'phones.json'), `${JSON.stringify(index, null, 1)}\n`);
const all = [...plan.assets, { name: 'phones.json', sha256: await fileSha256(join(assetsDir, 'phones.json')) }];
writeFileSync(join(assetsDir, 'SHA256SUMS'), sha256sums(all));
writeFileSync(join(out, 'notes.md'), releaseNotes(index));
let target = opt('target', null);
if (!target && buildInfo.vetro_rev) {
  try {
    target = execFileSync('git', ['-C', root, 'rev-parse', '--verify', `${buildInfo.vetro_rev}^{commit}`], { encoding: 'utf8' }).trim();
  } catch {
    target = null;
  }
}
const cmd = ghCommand(index, out, { target });
writeFileSync(join(out, 'gh-command.txt'), `${cmd}\n`);
const siteData = opt('site-data');
if (siteData) {
  const cur = existsSync(siteData) ? JSON.parse(readFileSync(siteData, 'utf8')) : {};
  cur.image = siteImageData(index);
  writeFileSync(siteData, `${JSON.stringify(cur, null, 1)}\n`);
  log(`${siteData}: image section written`);
}
const guide = opt('guide');
if (guide) {
  writeFileSync(guide, withGuideTable(readFileSync(guide, 'utf8'), guideTable(index)));
  log(`${guide}: table of ready-made phones written`);
}
const total = readdirSync(assetsDir).reduce((n, f) => n + statSync(join(assetsDir, f)).size, 0);
log(`staging ${out}: ${readdirSync(assetsDir).length} assets, ${(total / 2 ** 30).toFixed(2)} GiB; notes.md, gh-command.txt`);
if (!verification) log('NOT VERIFIED: run tools/release/check-phones.mjs and pass --verification');
else log(`verification ${verification.date} (${verification.vetroCommit}): ${index.verification.passed ? 'every phone passed' : 'SOME PHONES FAILED'}`);
log(`publish with:\n${cmd}`);
if (!dryRun) {
  if (!index.verification?.passed) throw new Error('not publishing: the phones are not all verified');
  execFileSync('sh', ['-c', cmd], { stdio: 'inherit' });
}
