#!/usr/bin/env node
// Lays out a phone image release (ADR 0073, docs/specs/image-release.md) like
// the project's bucket, so that a fork or anyone hosting Vetro's phone can
// mirror it from GitHub instead of the bucket:
//
//   node tools/release/fetch-image.mjs --tag image-fc198d7 --out mirror/
//   node tools/release/fetch-image.mjs --from DIR --out mirror/ [--link]
//
// --tag downloads the release's assets from GitHub (public URLs, no API and
// no credentials; --repo OWNER/NAME, default 1vcian/Vetro); --from takes them
// from a directory that already has them (image-release.mjs's assets/, or a
// manual download), --link hard-links them instead of copying. Every file is
// checked against the release's SHA256SUMS, and phones.json against it too;
// the sources archive is unpacked into sources/, each member checked against
// the image's manifest. Result:
//
//   mirror/aosp/<version>/manifest.json, boot.img, ..., web/disk.json,
//       snapshots/<key>.snap|.json|.jit, apps/demo/snapshots/...,
//       apps/<app>/snapshots/<key>.json, sources/...
//
// Serve mirror/ (Range requests, CORS for the page's origin) and open
// app/?manifest=<URL>/aosp/<version>/manifest.json. Reruns skip files
// already in place with the right sha256; downloads resume.

import { closeSync, copyFileSync, existsSync, linkSync, mkdirSync, openSync, readFileSync, readSync, rmSync, statSync, writeSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
import { fetchVerified, fileSha256, parseSums, RELEASE_FORMAT, releaseUrl, REPO, tarEntries } from './lib.mjs';

const args = process.argv.slice(2);
const opt = (n, d = null) => {
  const a = args.find((x) => x === `--${n}` || x.startsWith(`--${n}=`));
  if (!a) return d;
  return a.includes('=') ? a.slice(a.indexOf('=') + 1) : args[args.indexOf(a) + 1];
};
const tag = opt('tag');
const from = opt('from');
const repo = opt('repo', REPO);
const outArg = opt('out');
const link = args.includes('--link');
if (!outArg || !!tag === !!from) {
  console.error('usage: fetch-image.mjs (--tag TAG [--repo OWNER/NAME] | --from DIR [--link]) --out DIR');
  process.exit(2);
}
const out = resolve(outArg);
const log = (s) => console.log(s);
const cache = join(out, '.release');
mkdirSync(cache, { recursive: true });

/** An asset's local file: downloaded into the cache (verified), or the one in --from. */
async function asset(name, sha256 = null) {
  if (from) {
    const f = join(resolve(from), name);
    if (!existsSync(f)) throw new Error(`${f} missing`);
    if (sha256 && (await fileSha256(f)) !== sha256) throw new Error(`${f}: not the sha256 in SHA256SUMS`);
    return f;
  }
  const f = join(cache, name);
  await fetchVerified(releaseUrl(tag, name, repo), f, { sha256, log });
  return f;
}

/** Puts `src` at `dst` (hard link with --link when possible, else a copy), unless the same file is there already. */
async function place(src, dst, sha256) {
  mkdirSync(dirname(dst), { recursive: true });
  if (existsSync(dst) && (await fileSha256(dst)) === sha256) return;
  rmSync(dst, { force: true });
  if (link || !from) {
    try {
      linkSync(src, dst);
      return;
    } catch {
      // Another file system: copied.
    }
  }
  copyFileSync(src, dst);
}

const sums = parseSums(readFileSync(await asset('SHA256SUMS'), 'utf8'));
const indexFile = await asset('phones.json', sums.get('phones.json'));
const index = JSON.parse(readFileSync(indexFile, 'utf8'));
if (index.format !== RELEASE_FORMAT || index.version !== 1) throw new Error(`phones.json: not a ${RELEASE_FORMAT} version 1 index`);
const dir = join(out, 'aosp', index.image.version);
log(`${index.tag}: ${index.assets.length} files, ${index.phones.length} ready-made phones -> ${dir}`);
let manifest = null;
for (const a of index.assets) {
  const sha = sums.get(a.name);
  if (!sha || sha !== a.sha256) throw new Error(`${a.name}: SHA256SUMS and phones.json disagree`);
  const f = await asset(a.name, sha);
  if (a.size !== null && statSync(f).size !== a.size) throw new Error(`${a.name}: ${statSync(f).size} bytes, phones.json says ${a.size}`);
  if (a.extract) {
    // The sources archive: every member where the bucket has it, checked
    // against phones.json (which has them from the image's manifest).
    const members = new Map(a.members.map((m) => [m.path, m]));
    const entries = tarEntries(f);
    if (entries.length !== members.size) throw new Error(`${a.name}: ${entries.length} files, expected ${members.size}`);
    const fd = openSync(f, 'r');
    try {
      for (const e of entries) {
        const m = members.get(e.path);
        if (!m || m.size !== e.size || !e.path.startsWith(a.extract)) throw new Error(`${a.name}: unexpected member ${e.path}`);
        const dst = join(dir, e.path);
        if (existsSync(dst) && statSync(dst).size === m.size && (await fileSha256(dst)) === m.sha256) continue;
        mkdirSync(dirname(dst), { recursive: true });
        const h = createHash('sha256');
        const o = openSync(`${dst}.part`, 'w');
        const buf = Buffer.alloc(4 << 20);
        for (let done = 0; done < e.size;) {
          const n = readSync(fd, buf, 0, Math.min(buf.length, e.size - done), e.offset + done);
          writeSync(o, buf, 0, n);
          h.update(buf.subarray(0, n));
          done += n;
        }
        closeSync(o);
        if (h.digest('hex') !== m.sha256) throw new Error(`${a.name}: ${e.path} has the wrong sha256`);
        rmSync(dst, { force: true });
        linkSync(`${dst}.part`, dst);
        rmSync(`${dst}.part`);
      }
    } finally {
      closeSync(fd);
    }
    log(`  ${a.name}: ${entries.length} files in ${a.extract}`);
    continue;
  }
  for (const p of a.paths) await place(f, join(dir, p), sha);
  if (a.name === 'manifest.json') manifest = JSON.parse(readFileSync(f, 'utf8'));
  log(`  ${a.name} -> ${a.paths.join(', ')}`);
}
// The sources' members against the manifest itself, too.
if (manifest) {
  for (const a of index.assets.filter((x) => x.extract)) {
    for (const m of a.members) {
      const e = manifest.files.find((x) => x.path === m.path);
      if (!e || e.sha256 !== m.sha256 || e.size !== m.size) throw new Error(`${m.path}: not as in manifest.json`);
    }
  }
}
if (!from && !args.includes('--keep')) rmSync(cache, { recursive: true, force: true });
log(`done: ${dir}`);
log(`serve ${out} and open app/?manifest=<URL>/aosp/${index.image.version}/manifest.json`);
