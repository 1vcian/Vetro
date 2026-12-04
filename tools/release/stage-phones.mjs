#!/usr/bin/env node
// New ready-made phones checked from their own files before they are on the
// bucket (ADR 0073, 0074): lays the phones the maker wrote
// (tools/aosp/prebuilt-chrome.mjs --out, `<key>.snap|.json|.jit`) into a
// local mirror of the image, the bucket's layout, and writes the release
// index check-phones.mjs reads (phones.json with the info files under their
// asset names), from a release definition. Nothing is uploaded.
//
//   node tools/release/stage-phones.mjs --def tools/release/image-<short>-r2.json \
//        --mirror DIR --phones DIR[,DIR...] --out DIR
//
//   --mirror DIR   the mirror's root: DIR/aosp/<version>/ must already hold
//                  the image (manifest.json, its files, web/disk.json,
//                  web/disk-head.bin); the phones are hard-linked into it
//                  (snapshots/, apps/<folder>/snapshots/, and each app's copy
//                  of a shared phone's info file with `base`)
//   --phones DIRS  the maker's output folders (every <key>.json in them)
//   --out DIR      DIR/assets/phones.json and the info files, for
//                  `check-phones.mjs --assets DIR/assets --mirror <mirror>`
//
// Then: node tools/release/check-phones.mjs --assets DIR/assets --mirror <mirror>
// --out results.json; image-release.mjs makes the release itself once the
// phones are on the bucket.

import { copyFileSync, existsSync, linkSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { sharedPrebuiltInfos } from '../../web/node/prebuilt.mjs';
import { fileSha256, planRelease, releaseIndex } from './lib.mjs';

const args = process.argv.slice(2);
const opt = (n) => {
  const a = args.find((x) => x === `--${n}` || x.startsWith(`--${n}=`));
  if (!a) throw new Error(`--${n} missing`);
  return a.includes('=') ? a.slice(a.indexOf('=') + 1) : args[args.indexOf(a) + 1];
};
const def = JSON.parse(readFileSync(resolve(opt('def')), 'utf8'));
const image = join(resolve(opt('mirror')), 'aosp', def.version);
const out = resolve(opt('out'));
const assets = join(out, 'assets');
mkdirSync(assets, { recursive: true });

// The maker's files by key (a plain phone and the demo phone may share one:
// then they are told apart by their metadata's apps).
const made = [];
for (const dir of opt('phones').split(',')) {
  for (const f of readdirSync(dir).filter((n) => /^[0-9a-f]{32}\.json$/.test(n))) {
    made.push({ dir, key: f.slice(0, 32), info: JSON.parse(readFileSync(join(dir, f), 'utf8')) });
  }
}
const place = (src, dst) => {
  mkdirSync(join(dst, '..'), { recursive: true });
  rmSync(dst, { force: true });
  try {
    linkSync(src, dst);
  } catch {
    copyFileSync(src, dst);
  }
};
const infos = {};
for (const p of def.phones) {
  const shared = (p.aliases ?? []).length > 0;
  const m = made.find((x) => x.key === p.key && !!x.info.meta?.apps === shared);
  if (!m) throw new Error(`no made phone for ${p.key} in ${p.folder}`);
  const folder = join(image, p.folder);
  for (const ext of ['snap', 'json', ...(p.jit ? ['jit'] : [])]) {
    const src = join(m.dir, `${p.key}.${ext}`);
    if (!existsSync(src)) throw new Error(`${src} missing`);
    place(src, join(folder, `${p.key}.${ext}`));
  }
  for (const alias of p.aliases ?? []) {
    const app = /^apps\/([a-z0-9-]+)\/snapshots\/?$/.exec(alias)?.[1];
    const demo = /^apps\/([a-z0-9-]+)\/snapshots\/?$/.exec(p.folder)?.[1];
    const copy = sharedPrebuiltInfos(m.info, demo).find((c) => c.app === app);
    mkdirSync(join(image, alias), { recursive: true });
    writeFileSync(join(image, alias, `${p.key}.json`), JSON.stringify(copy.info));
  }
  infos[`${p.key}@${p.folder}`] = m.info;
}
const manifest = JSON.parse(readFileSync(join(image, 'manifest.json'), 'utf8'));
const plan = planRelease(def, manifest, infos, { diskJsonSha: await fileSha256(join(image, 'web/disk.json')) });
const index = releaseIndex(plan);
for (const p of index.phones) {
  writeFileSync(join(assets, p.assets.info), readFileSync(join(image, `${p.bucketPath}.json`)));
}
writeFileSync(join(assets, 'phones.json'), `${JSON.stringify(index, null, 1)}\n`);
const lines = [];
for (const p of index.phones) {
  for (const ext of ['snap', 'json', 'jit']) {
    const f = join(image, `${p.bucketPath}.${ext}`);
    if (!existsSync(f)) continue;
    lines.push({ name: `${p.bucketPath}.${ext}`, phone: p.name, size: statSync(f).size, sha256: await fileSha256(f) });
  }
}
writeFileSync(join(out, 'phones-files.json'), `${JSON.stringify(lines, null, 1)}\n`);
console.log(index.phones.map((p) => `${p.name} (${p.cores} cores, ${p.parked} parked): ${p.bucketPath}`).join('\n'));
