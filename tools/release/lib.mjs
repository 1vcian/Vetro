// The phone image's GitHub release (ADR 0073, docs/specs/image-release.md):
// the asset names, the release index (phones.json), SHA256SUMS, the release
// notes, the Downloads page's data, the sources archive (a plain ustar file,
// written and read here so that it is byte-identical on every host), and the
// verified, resumable download both tools use. The pure functions are tested
// by tests/web/unit.mjs.

import { createHash } from 'node:crypto';
import { closeSync, createReadStream, existsSync, fstatSync, openSync, readSync, renameSync, statSync, writeSync } from 'node:fs';

/** The repository the release lives in. */
export const REPO = '1vcian/Vetro';
/** The public R2 bucket's folder of the phone images. */
export const BUCKET_AOSP = 'https://pub-06e88fdd7f374fffb06844d60083f2ae.r2.dev/aosp';
/** The live site's app. */
export const SITE_APP = 'https://1vcian.me/Vetro/app/';
/** Format of phones.json. */
export const RELEASE_FORMAT = 'vetro-image-release';
/** GitHub's limit per release asset (2 GiB). */
export const ASSET_MAX = 2 ** 31;

/** The short name of an image version: its last part, the Vetro commit that built it (`fc198d7`). */
export function imageShort(version) {
  const m = /-([0-9a-f]{7,40})$/.exec(version);
  if (!m) throw new Error(`not an image version (…-<commit>): ${version}`);
  return m[1];
}

/** The release tag: `image-<short>`, `image-<short>-r<N>` from the second revision on. */
export function releaseTag(version, revision = 1) {
  if (!Number.isInteger(revision) || revision < 1) throw new Error(`bad revision ${revision}`);
  return `image-${imageShort(version)}${revision > 1 ? `-r${revision}` : ''}`;
}

/** The release title. */
export const releaseTitle = (version, revision = 1) =>
  `Vetro phone image ${imageShort(version)} (AOSP 15 for ARMv8.0) with ready-made phones${revision > 1 ? `, revision ${revision}` : ''}`;

/**
 * The flat asset name of an image file (a path in the image's folder on the
 * bucket), or null for the sources, which go into one archive. Files at the
 * top keep their names, except the build's own SHA256SUMS (the release has
 * one of its own); `web/x` becomes `web-x`.
 */
export function imageAssetName(path) {
  if (path.startsWith('sources/')) return null;
  if (path === 'SHA256SUMS') return 'image-SHA256SUMS';
  if (path.includes('..') || path.startsWith('/')) throw new Error(`bad path ${path}`);
  return path.replaceAll('/', '-');
}

/** The sources archive's asset name. */
export const sourcesAssetName = (version) => `gpl-sources-${imageShort(version)}.tar`;

/** Human names of the profiles that have ready-made phones (docs/user/device-profiles.md). */
export const PROFILE_NAMES = {
  light: 'Light (landscape)',
  'tablet-light': 'Light tablet (landscape)',
  default: 'Full resolution (landscape)',
  'phone-light': 'Light phone (portrait)',
};

const KEY = /^[0-9a-f]{32}$/;
const NAME_PART = /^[a-z0-9][a-z0-9-]*$/;

/**
 * The base name of a ready-made phone's assets:
 * `ready-<profile>-<N>core[-<variant>]-<key8>`. The profile is the `profile=`
 * id, N the guest cores, the variant names what is on it besides the home
 * screen (`demo`), and the key's first 8 hex digits tell the phones apart for
 * good (the plain light phone and the demo phone share a machine key; the
 * variant keeps their names apart).
 */
export function phoneBaseName({ profile, cores, variant = null, key }) {
  if (!NAME_PART.test(profile)) throw new Error(`bad profile id ${profile}`);
  if (!Number.isInteger(cores) || cores < 1) throw new Error(`bad core count ${cores}`);
  if (variant !== null && !NAME_PART.test(variant)) throw new Error(`bad variant ${variant}`);
  if (!KEY.test(key)) throw new Error(`bad key ${key}`);
  return `ready-${profile}-${cores}core${variant ? `-${variant}` : ''}-${key.slice(0, 8)}`;
}

/** What a phone is, in one sentence. */
export function phoneWhat({ profile, cores, variant, width, height, apps = [], parked = 0 }) {
  const p = PROFILE_NAMES[profile] ?? `Profile ${profile}`;
  // ADR 0074: made with cores parked, the phone for every core count.
  const c = parked ? `${cores} cores, ${parked} of them parked until the page switches on as many as it runs (every core count)`
    : cores === 1 ? '1 core' : `${cores} cores in parallel`;
  if (variant === 'demo') {
    return `${p}, ${width} x ${height}, ${c}, with ${apps.map(appName).join(' and ')} installed and running: the live demo's phone.`;
  }
  const first = cores === 1 || parked > 0;
  const role = (profile === 'tablet-light' || profile === 'light') && first ? ': the phone the site starts by default'
    : profile === 'phone-light' && first ? ': what embedded phones start from' : '';
  return `${p}, ${width} x ${height}, ${c}, at the home screen${role}.`;
}

const APP_NAMES = { minesweeper: 'Minesweeper', flowit: 'Flowit' };
const appName = (id) => APP_NAMES[id] ?? id;

/** The page address that starts a phone, on `app` (the live site's by default), with `extra` parameters first. */
export function phoneUrl(phone, { app = SITE_APP, extra = {} } = {}) {
  const q = new URLSearchParams(extra);
  if (phone.variant === 'demo') q.set('demo', '1');
  if ((phone.profile !== 'tablet-light' && phone.profile !== 'light') || phone.variant === 'demo') q.set('profile', phone.profile);
  if (phone.audio && !q.has('audio')) q.set('audio', '1');
  // A phone made with cores parked (ADR 0074) is every core count's: the page's own choice.
  if (phone.cores > 1 && !phone.parked && !q.has('cpus')) q.set('cpus', String(phone.cores));
  const s = q.toString();
  return s ? `${app}?${s}` : app;
}

/**
 * The page address check-phones.mjs opens for `phone`: `run` null (as made),
 * { cpus } or { embed: true } (a phone made with cores parked, ADR 0074).
 * An embedded page without `profile=` starts the phone-light profile (ADR
 * 0052), so the embedded run always names the phone's own profile: without
 * it, the light phone's embedded run looked for the phone-light phone and
 * cold booted.
 */
export function checkUrl(phone, run, { app, manifest, catalog = null }) {
  // A catalog app of the demo phone, embedded as a site embeds it
  // (`embed=1&app=<id>`, docs/user/embedding.md): found from the app's folder.
  // `catalog`: the catalog served by the checker (the bucket's CORS answers
  // only the live site and port 8080).
  if (run?.app) return `${app}?${new URLSearchParams({ manifest, embed: '1', profile: phone.profile, app: run.app, ...(phone.audio ? { audio: '1' } : {}), ...(catalog ? { catalog } : {}) })}`;
  const extra = { manifest };
  if (run?.cpus) extra.cpus = String(run.cpus);
  if (run?.embed) Object.assign(extra, { embed: '1', profile: phone.profile });
  return phoneUrl(phone, { app, extra });
}

/**
 * The release plan from the definition (tools/release/image-<short>.json),
 * the image's manifest and the phones' info files (`infos`: key@folder → the
 * parsed info file, as on the bucket). Returns { tag, title, version, short,
 * assets, phones }: every asset with its name, size, the sha256 known
 * beforehand (null when only the download can tell: then it is computed and
 * recorded), its paths in the image's folder (several for a file published
 * twice), and where the expected sha256 comes from.
 */
export function planRelease(def, manifest, infos, { diskJsonSha = null, diskHead = null } = {}) {
  const version = def.version;
  if (manifest.version !== version) throw new Error(`manifest is for ${manifest.version}, not ${version}`);
  const revision = def.revision ?? 1;
  const assets = [];
  const add = (a) => {
    if (assets.some((b) => b.name === a.name)) throw new Error(`two assets named ${a.name}`);
    if (a.size >= ASSET_MAX) throw new Error(`${a.name}: ${a.size} bytes, over GitHub's 2 GiB per asset`);
    assets.push(a);
  };
  add({ name: 'manifest.json', kind: 'image', paths: ['manifest.json'], size: null, sha256: null, check: 'computed (the root: names every other image file)' });
  const sources = [];
  for (const f of manifest.files) {
    const name = imageAssetName(f.path);
    if (name === null) {
      sources.push(f);
      continue;
    }
    add({ name, kind: 'image', paths: [f.path], size: f.size, sha256: f.sha256, check: 'manifest.json' });
  }
  // The disk map (web/disk.json) is not in the manifest: the ready-made
  // phones' keys name its sha256 (parts.disk), and it names disk-head.bin's.
  add({ name: imageAssetName('web/disk.json'), kind: 'image', paths: ['web/disk.json'], size: null, sha256: diskJsonSha, check: 'the phones\' key (parts.disk.sha256)' });
  if (diskHead) add({ name: imageAssetName('web/disk-head.bin'), kind: 'image', paths: ['web/disk-head.bin'], size: diskHead.size, sha256: diskHead.sha256, check: 'web/disk.json' });
  sources.sort((a, b) => (a.path < b.path ? -1 : 1));
  if (sources.length) {
    add({
      name: sourcesAssetName(version), kind: 'sources', paths: [], size: tarSize(sources), sha256: null, check: 'computed (each member from manifest.json)',
      extract: 'sources/', members: sources.map((f) => ({ path: f.path, size: f.size, sha256: f.sha256 })),
    });
  }
  const phones = [];
  for (const p of def.phones) {
    const info = infos[`${p.key}@${p.folder}`];
    if (!info) throw new Error(`no info file for ${p.key} in ${p.folder}`);
    if (info.key !== p.key) throw new Error(`${p.folder}/${p.key}.json has key ${info.key}`);
    if (info.parts?.android !== version) throw new Error(`${p.key}: made for image ${info.parts?.android}`);
    const m = info.measures ?? {};
    const profile = p.profile ?? m.profile;
    const cores = p.cores ?? m.cpus;
    if (!profile || !cores) throw new Error(`${p.key}: profile or cores unknown (measures)`);
    if (m.profile && m.profile !== profile) throw new Error(`${p.key}: profile ${profile}, the info file says ${m.profile}`);
    if (m.cpus && m.cpus !== cores) throw new Error(`${p.key}: ${cores} cores, the info file says ${m.cpus}`);
    const apps = info.meta?.apps ?? (info.meta?.app ? [info.meta.app] : []);
    if (p.variant === 'demo' && apps.length < 2) throw new Error(`${p.key}: the demo phone has no apps (meta.apps)`);
    if (diskJsonSha && info.parts?.disk?.sha256 !== diskJsonSha) throw new Error(`${p.key}: made for another disk map`);
    // ADR 0074: made with cores 1.. parked (prebuilt-chrome.mjs --park records it).
    const parked = m.park?.online === '0' ? cores - 1 : 0;
    const base = phoneBaseName({ profile, cores, variant: p.variant ?? null, key: p.key });
    const dir = `${p.folder.replace(/\/$/, '')}/`;
    const phone = {
      id: base.replace(/^ready-/, '').replace(/-[0-9a-f]{8}$/, ''), name: base, profile, profileName: PROFILE_NAMES[profile] ?? profile, cores, parked,
      ...(m.audio ? { audio: true } : {}),
      variant: p.variant ?? null, apps, front: info.meta?.front ?? info.meta?.app ?? null, key: p.key, width: info.parts.width, height: info.parts.height,
      what: p.what ?? phoneWhat({ profile, cores, variant: p.variant, width: info.parts.width, height: info.parts.height, apps, parked }),
      bucketPath: `${dir}${p.key}`, size: info.size, sha256: info.sha256, savedAt: info.meta?.savedAt ?? null,
      config: info.parts.config, snapshotFormat: info.parts.format, madeWith: info.meta?.vetro ?? null,
      assets: { snap: `${base}.snap`, info: `${base}.json`, jit: null, aliases: [] },
    };
    add({ name: `${base}.snap`, kind: 'phone', paths: [`${dir}${p.key}.snap`], size: info.size, sha256: info.sha256, check: 'the info file', chunks: info.chunks, chunk: info.chunk });
    add({ name: `${base}.json`, kind: 'phone', paths: [`${dir}${p.key}.json`], size: null, sha256: null, check: 'computed (the info file is the root of its snapshot)' });
    if (p.jit) {
      const bytes = m.jitHint?.bytes ?? null;
      add({ name: `${base}.jit`, kind: 'phone', paths: [`${dir}${p.key}.jit`], size: bytes, sha256: null, check: bytes ? 'size from the info file (measures.jitHint), sha256 computed' : 'computed' });
      phone.assets.jit = `${base}.jit`;
    }
    // A shared phone's info file is also published, with `base`, in each of
    // its apps' folders (ADR 0052): one asset per copy.
    for (const alias of p.aliases ?? []) {
      const app = /^apps\/([a-z0-9][a-z0-9-]*)\/snapshots\/?$/.exec(alias)?.[1];
      if (!app) throw new Error(`bad alias folder ${alias}`);
      const name = `${base}.${app}.json`;
      add({ name, kind: 'phone', paths: [`apps/${app}/snapshots/${p.key}.json`], size: null, sha256: null, check: 'computed (a copy of the info file with base)' });
      phone.assets.aliases.push({ app, asset: name, path: `apps/${app}/snapshots/${p.key}.json` });
    }
    phones.push(phone);
  }
  const ids = new Set(phones.map((p) => p.id));
  if (ids.size !== phones.length) throw new Error('two phones with the same profile, cores and variant');
  return { tag: releaseTag(version, revision), title: releaseTitle(version, revision), version, short: imageShort(version), revision, bucket: `${def.bucket ?? BUCKET_AOSP}/${version}/`, assets, phones, knownIssues: def.knownIssues ?? [] };
}

/** The bucket URL of an asset's first path. */
export const bucketUrl = (plan, asset) => new URL(asset.paths[0], plan.bucket).href;

/** The GitHub download URL of an asset. */
export const releaseUrl = (tag, name, repo = REPO) => `https://github.com/${repo}/releases/download/${tag}/${name}`;

/** SHA256SUMS of the assets (sha256sum's format, sorted by name). */
export function sha256sums(assets) {
  return [...assets].sort((a, b) => (a.name < b.name ? -1 : 1)).map((a) => {
    if (!/^[0-9a-f]{64}$/.test(a.sha256 ?? '')) throw new Error(`${a.name}: no sha256`);
    return `${a.sha256}  ${a.name}\n`;
  }).join('');
}

/** Parses SHA256SUMS: Map name → sha256. */
export function parseSums(text) {
  const out = new Map();
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    const m = /^([0-9a-f]{64}) [ *](.+)$/.exec(line);
    if (!m) throw new Error(`SHA256SUMS: bad line ${JSON.stringify(line)}`);
    out.set(m[2], m[1]);
  }
  return out;
}

/** The release index (phones.json). `verification` is check-phones.mjs's result, or null. */
export function releaseIndex(plan, { verification = null, buildInfo = {} } = {}) {
  // A parked phone (ADR 0074) is checked once per core count and embedded:
  // it passes when every run passes; the runs are kept.
  const byKey = new Map();
  for (const r of verification?.phones ?? []) {
    const prev = byKey.get(r.name);
    if (!prev) byKey.set(r.name, r.run ? { ...r, runs: [r] } : r);
    else byKey.set(r.name, { ...prev, pass: prev.pass && r.pass, why: prev.why ?? r.why, runs: [...(prev.runs ?? [prev]), r] });
  }
  return {
    format: RELEASE_FORMAT, version: 1, tag: plan.tag, revision: plan.revision, title: plan.title,
    image: { version: plan.version, short: plan.short, builtBy: buildInfo.vetro_rev ?? plan.short, buildId: buildInfo.build_id ?? null, manifestTag: buildInfo.manifest_tag ?? null, bucket: plan.bucket },
    assets: plan.assets.map(({ name, kind, paths, size, sha256, extract, members }) => ({ name, kind, paths, size, sha256, ...(extract ? { extract, members } : {}) })),
    phones: plan.phones.map((p) => ({ ...p, url: phoneUrl(p), verified: byKey.get(p.name) ?? null })),
    // Plain words for a visitor (the release definition's `knownIssues`).
    ...(plan.knownIssues?.length ? { knownIssues: plan.knownIssues } : {}),
    verification: verification ? { date: verification.date, vetroCommit: verification.vetroCommit, chrome: verification.chrome, host: verification.host, source: verification.source, ...(verification.note ? { note: verification.note } : {}), passed: verification.phones.every((r) => r.pass) } : null,
  };
}

const MiB = (n) => `${(n / 2 ** 20).toFixed(n < 10 * 2 ** 20 ? 1 : 0)} MiB`;
export const sizeText = (n) => (n >= 2 ** 30 ? `${(n / 2 ** 30).toFixed(2)} GiB` : n >= 2 ** 20 ? MiB(n) : n >= 1024 ? `${(n / 1024).toFixed(1)} KiB` : `${n} B`);

/** The release notes (Markdown) from the release index. */
export function releaseNotes(index, { repo = REPO } = {}) {
  const { image, phones, assets, verification } = index;
  const L = [];
  L.push(`The phone image the live site runs (https://1vcian.me/Vetro/), with its ready-made phones: snapshots of the running system at the home screen, which the page restores in seconds instead of a 15-minute cold boot.`);
  L.push('');
  L.push('## The phone image');
  L.push('');
  L.push(`\`${image.version}\`: AOSP 15 (${image.manifestTag ?? 'android-15.0.0_r36'}, build ${image.buildId ?? 'BP1A.250505.005.D1'}) with microG, built by Vetro commit ${image.builtBy}, with native code for plain ARMv8.0 (ADR 0066). The same files are on the project's bucket, beside its manifest: ${new URL('manifest.json', image.bucket).href}`);
  L.push('');
  L.push('| File | Size | What it is |');
  L.push('|---|---|---|');
  const imageWhat = {
    'manifest.json': 'the image\'s index: every file with its size and sha256 (what `?manifest=` points at)',
    'boot.img': 'kernel (AOSP GKI 6.6, unmodified)', 'vendor_boot.img': 'vendor ramdisk and kernel modules', 'init_boot.img': 'first-stage init ramdisk',
    'super.img': 'the system, vendor and product partitions (sparse)', 'userdata.img': 'the empty data partition', 'build-info.txt': 'what was built, from which revisions',
    'image-SHA256SUMS': 'the build\'s own checksums (the bucket\'s `SHA256SUMS`)', 'web-disk.json': 'the disk map the web app reads (the bucket\'s `web/disk.json`)',
    'web-disk-head.bin': 'the disk\'s partition table (the bucket\'s `web/disk-head.bin`)',
  };
  for (const x of assets.filter((x) => x.kind === 'image')) L.push(`| \`${x.name}\` | ${sizeText(x.size)} | ${imageWhat[x.name] ?? ''} |`);
  L.push('');
  if (index.knownIssues?.length) {
    L.push('## Known issues');
    L.push('');
    for (const k of index.knownIssues) L.push(`- ${k}`);
    L.push('');
  }
  L.push('## Ready-made phones');
  L.push('');
  L.push('Each phone is three files: `.snap` (the snapshot), `.json` (its info file: key, size, sha256, the sha256 of every 16 MiB piece) and, when the phone has one, `.jit` (where the JIT starts, so the first minutes are faster). The page finds a phone by its key, which it computes from the machine it is about to start (profile, cores, memory, devices), its snapshot format and the image: a phone restores on every Vetro build that keeps those the same, otherwise the page cold boots.' + (phones.some((p) => p.parked) ? ' The phones made with cores parked are every core count\'s: the page starts the four-core machine everywhere and switches on as many cores as it runs (ADR 0074).' : ''));
  L.push('');
  L.push('| Phone | Size | What it is | Start it on the live site |');
  L.push('|---|---|---|---|');
  for (const p of phones) L.push(`| \`${p.name}\` | ${sizeText(p.size)} | ${p.what} | ${p.url} |`);
  L.push('');
  if (verification) {
    L.push('### Verified');
    L.push('');
    L.push(`Every phone was restored from these exact files before the release, ${verification.date.slice(0, 10)}, with Vetro ${verification.vetroCommit} (${verification.source}), in headless Chrome ${(verification.chrome ?? '').replace(/^[^0-9]*/, '')} with WebGL2, the profile and core count matching: adb answered, Settings opened, frames drawn, no GL error other than the one known open item (one unnamed \`INVALID_OPERATION\` batch per session, ADR 0072), recorded below${phones.some((p) => p.variant === 'demo') ? '; on the demo phone both apps are installed and running' : ''}.`);
    L.push('');
    if (verification.note) {
      L.push(verification.note);
      L.push('');
    }
    L.push('| Phone | Result | Restored | adb ready | Settings opened | Frames (15 s) | GL errors | Known GL item |');
    L.push('|---|---|---|---|---|---|---|---|');
    for (const p of phones) {
      const r = p.verified;
      if (!r) L.push(`| \`${p.name}\` | not checked | | | | | | |`);
      for (const x of r ? (r.runs ?? [r]) : []) {
        L.push(`| \`${p.name}\`${x.run ? ` (${x.run})` : ''} | ${x.pass ? 'pass' : `FAIL: ${x.why}`} | ${x.restoreSecs?.toFixed(0) ?? '?'} s | ${x.readySecs?.toFixed(0) ?? '?'} s | ${x.settingsSecs?.toFixed(1) ?? '?'} s | ${x.frames ?? '?'} | ${x.glErrors ?? '?'} | ${x.glKnown?.length ? x.glKnown.join(', ') : 'none'} |`);
      }
    }
    L.push('');
  } else {
    L.push('**Not verified yet** (tools/release/check-phones.mjs).');
    L.push('');
  }
  L.push('## How to use them');
  L.push('');
  L.push('- **On the live site**: nothing to download, the page fetches the phone it needs. The links above start each one (`profile=`, `cpus=`, `demo=1`).');
  L.push(`- **Host the phone yourself**: \`node tools/release/fetch-image.mjs --tag ${index.tag} --out mirror/\` (from the source) downloads every file of this release, checks it against \`SHA256SUMS\` and lays it out like the bucket: \`mirror/aosp/${image.version}/\` with \`manifest.json\`, the images, \`web/\`, \`snapshots/\`, \`apps/\` and \`sources/\`. Serve that folder over HTTPS (with CORS for the page's origin and Range requests) and open \`app/?manifest=<your URL>/aosp/${image.version}/manifest.json\`: the page then takes the image and its ready-made phones from your server. \`prebuilt=<folder>\` takes only the phones from another folder.`);
  L.push('- **Check a download**: `sha256sum -c SHA256SUMS --ignore-missing` (macOS: `shasum -a 256 -c SHA256SUMS --ignore-missing`) in the folder with the files. `phones.json` lists every asset with its size, sha256 and its path on the bucket.');
  L.push('');
  L.push('## Licence and sources');
  L.push('');
  const src = assets.find((x) => x.kind === 'sources');
  L.push(`The image contains free software under many licences; the Linux kernel is GPL-2.0 and other parts are GPL or LGPL. Their complete corresponding sources are in this release: \`${src?.name ?? 'the sources archive'}\` (${src ? sizeText(src.size) : ''}, a tar file: the kernel tree at the exact commit, the virtual-device modules, the kernel build manifest, every GPL/LGPL project of the AOSP tree as built, the pinned repo manifest and Vetro's patches to AOSP; its \`sources/README\` explains each part). They are also on the bucket under \`sources/\`. Everything else in AOSP is on https://android.googlesource.com at the revisions in the manifest. Vetro's own code is AGPL-3.0-only: https://github.com/${repo}`);
  L.push('');
  L.push('Vetro is an independent project, not affiliated with or endorsed by Google. Android is a trademark of Google LLC.');
  L.push('');
  L.push('Checksums of every file: `SHA256SUMS`. The release\'s index, with every file\'s size, sha256 and path on the bucket, the phones and their verification: `phones.json`.');
  return `${L.join('\n')}\n`;
}

/** The `gh release create` command (not latest, not a prerelease). */
export function ghCommand(index, dir, { repo = REPO, target = null } = {}) {
  const q = (s) => `'${String(s).replaceAll("'", "'\\''")}'`;
  return [
    'gh release create', q(index.tag), '--repo', q(repo), ...(target ? ['--target', q(target)] : []),
    '--title', q(index.title), '--notes-file', q(`${dir}/notes.md`), '--latest=false',
    `${q(`${dir}/assets`)}/*`,
  ].join(' ');
}

/** The guide's row labels (docs/user/speed-and-cores.md, "Which ready-made phones exist"). */
const GUIDE_ROWS = [
  ['tablet-light', null, '`tablet-light` (the default, 960 x 600, 160 dpi native tablet)'],
  ['light', null, '`light` (the default, 960 x 600)'],
  ['phone-light', null, '`phone-light` (540 x 960, embedded phones)'],
  ['default', null, '`default` (1280 x 800)'],
  ['phone-light', 'demo', 'The demo phone (`phone-light` with Minesweeper and Flowit running, `demo=1`)'],
];

/**
 * The guide's table of ready-made phones from a release index (its phones):
 * one row per profile and the demo phone, one column per core count, "yes"
 * or "no" (tests/web/unit.mjs ties it to data.json). Phones made with cores
 * parked (ADR 0074) say so in the column's title.
 */
export function guideTable(index) {
  const phones = index.phones;
  const cores = [...new Set(phones.map((p) => p.cores))].sort((a, b) => a - b);
  const title = (c) => {
    const parked = [...new Set(phones.filter((p) => p.cores === c).map((p) => p.parked ?? 0))];
    return `${c} core${c > 1 ? 's' : ''}${parked.length === 1 && parked[0] ? ` (${parked[0]} parked)` : ''}`;
  };
  const lines = [`| Profile | ${cores.map(title).join(' | ')} |`, `|---|${cores.map(() => '---|').join('')}`];
  for (const [profile, variant, label] of GUIDE_ROWS) {
    const has = (c) => phones.some((p) => p.profile === profile && (p.variant ?? null) === variant && p.cores === c);
    if (cores.some(has)) lines.push(`| ${label} | ${cores.map((c) => (has(c) ? 'yes' : 'no')).join(' | ')} |`);
  }
  const unknown = phones.filter((p) => !GUIDE_ROWS.some(([pr, v]) => pr === p.profile && v === (p.variant ?? null)));
  if (unknown.length) throw new Error(`no guide row for ${unknown.map((p) => p.name).join(', ')}`);
  return lines.join('\n');
}

/** `md` (docs/user/speed-and-cores.md) with its table of ready-made phones replaced by `table`. */
export function withGuideTable(md, table) {
  const start = md.indexOf('## Which ready-made phones exist');
  if (start < 0) throw new Error('no "Which ready-made phones exist" section');
  const end = md.indexOf('\n## ', start + 3);
  const section = md.slice(start, end < 0 ? md.length : end);
  const lines = section.split('\n');
  const first = lines.findIndex((l) => l.startsWith('|'));
  if (first < 0) throw new Error('no table in the section');
  let last = first;
  while (last + 1 < lines.length && lines[last + 1].startsWith('|')) last++;
  lines.splice(first, last - first + 1, ...table.split('\n'));
  return md.slice(0, start) + lines.join('\n') + (end < 0 ? '' : md.slice(end));
}

/** The Downloads page's image section (web/site/downloads/data.json, `image`). */
export function siteImageData(index, { repo = REPO } = {}) {
  const pick = (x) => ({ name: x.name, size: x.size, sha256: x.sha256, url: releaseUrl(index.tag, x.name, repo), mirror: x.paths[0] ? new URL(x.paths[0], index.image.bucket).href : null });
  const asset = (name) => index.assets.find((x) => x.name === name);
  return {
    tag: index.tag, title: index.title, release: `https://github.com/${repo}/releases/tag/${index.tag}`, version: index.image.version, short: index.image.short,
    // The bucket has no folder listing: its link is the image's manifest (every file it lists is beside it).
    sums: releaseUrl(index.tag, 'SHA256SUMS', repo), index: releaseUrl(index.tag, 'phones.json', repo), bucketManifest: new URL('manifest.json', index.image.bucket).href,
    files: index.assets.filter((x) => x.kind === 'image').map(pick),
    phones: index.phones.map((p) => ({
      name: p.name, profile: p.profile, profileName: p.profileName, cores: p.cores, ...(p.parked ? { parked: p.parked } : {}), variant: p.variant, what: p.what, url: p.url, width: p.width, height: p.height,
      snap: pick(asset(p.assets.snap)), info: pick(asset(p.assets.info)), jit: p.assets.jit ? pick(asset(p.assets.jit)) : null,
      verified: p.verified ? { pass: p.verified.pass, date: index.verification?.date ?? null, vetroCommit: index.verification?.vetroCommit ?? null } : null,
    })),
    sources: (() => { const s = index.assets.find((x) => x.kind === 'sources'); return s ? { ...pick(s), mirror: new URL('sources/README', index.image.bucket).href } : null; })(),
  };
}

/** The Downloads page's Connect section from a GitHub release (`gh release view --json tagName,name,isPrerelease,publishedAt,assets,url`). */
export function siteConnectData(rel, stable = null) {
  const files = [];
  for (const a of rel.assets) {
    const m = /^vetro-connect-(windows|macos|linux)-(x64|arm64)\.(exe|zip|tar\.gz)$/.exec(a.name);
    if (!m) continue;
    files.push({ name: a.name, os: m[1], arch: m[2], size: a.size, sha256: (a.digest ?? '').replace(/^sha256:/, '') || null, url: a.url });
  }
  const order = ['windows', 'macos', 'linux'];
  files.sort((x, y) => order.indexOf(x.os) - order.indexOf(y.os) || (x.arch < y.arch ? 1 : -1));
  const sums = rel.assets.find((a) => /^SHA256SUMS(\.txt)?$/.test(a.name));
  if (!files.length) throw new Error(`${rel.tagName}: no vetro-connect-* files`);
  return {
    tag: rel.tagName, version: rel.tagName.replace(/^connect-v/, ''), title: rel.name, prerelease: !!rel.isPrerelease, date: rel.publishedAt?.slice(0, 10) ?? null,
    release: rel.url, sums: sums ? sums.url : null, files,
    // The newest stable release, when the current one is a release candidate.
    stable: rel.isPrerelease && stable ? { version: stable.tagName.replace(/^connect-v/, ''), release: stable.url } : null,
  };
}

// ---------------------------------------------------------------- ustar

const BLOCK = 512;

/** Size of a ustar archive of `files` ({ path, size }): headers, data padded, two zero blocks. */
export function tarSize(files) {
  return files.reduce((n, f) => n + BLOCK + Math.ceil(f.size / BLOCK) * BLOCK, 0) + 2 * BLOCK;
}

/**
 * A ustar header for a regular file: fixed owner, mode and time, so the
 * archive is the same bytes wherever it is made. Long paths use the prefix
 * field (up to 155 + 100 bytes, split at a slash).
 */
export function tarHeader(path, size) {
  const h = Buffer.alloc(BLOCK);
  let name = path;
  let prefix = '';
  if (Buffer.byteLength(name) > 100) {
    let i = path.indexOf('/');
    while (i >= 0 && Buffer.byteLength(path.slice(i + 1)) > 100) i = path.indexOf('/', i + 1);
    if (i < 0 || Buffer.byteLength(path.slice(0, i)) > 155) throw new Error(`path too long for ustar: ${path}`);
    prefix = path.slice(0, i);
    name = path.slice(i + 1);
  }
  const put = (s, off, len) => h.write(s, off, len, 'utf8');
  const oct = (n, off, len) => put(`${n.toString(8).padStart(len - 1, '0')}\0`, off, len);
  put(name, 0, 100);
  oct(0o644, 100, 8);
  oct(0, 108, 8);
  oct(0, 116, 8);
  if (size >= 8 ** 11) throw new Error(`${path}: too large for ustar`);
  oct(size, 124, 12);
  oct(0, 136, 12);
  h.fill(0x20, 148, 156);
  put('0', 156, 1);
  put('ustar\0', 257, 6);
  put('00', 263, 2);
  put(prefix, 345, 155);
  let sum = 0;
  for (const b of h) sum += b;
  put(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8);
  return h;
}

/** Parses a ustar header block: { path, size } or null at the end-of-archive block. */
export function parseTarHeader(h) {
  if (h.every((b) => b === 0)) return null;
  const str = (off, len) => h.subarray(off, off + len).toString('utf8').replace(/\0.*$/s, '');
  const stored = parseInt(str(148, 8).trim(), 8);
  const c = Buffer.from(h);
  c.fill(0x20, 148, 156);
  let sum = 0;
  for (const b of c) sum += b;
  if (sum !== stored) throw new Error('tar: bad header checksum');
  const type = str(156, 1);
  if (type !== '0' && type !== '') throw new Error(`tar: entry of type ${type}`);
  const prefix = str(345, 155);
  const name = str(0, 100);
  return { path: prefix ? `${prefix}/${name}` : name, size: parseInt(str(124, 12).trim(), 8) };
}

/** Writes a ustar archive of `files` ({ path, file }) to `out`; returns its sha256. */
export async function writeTar(out, files) {
  const fd = openSync(`${out}.part`, 'w');
  const h = createHash('sha256');
  const put = (b) => { writeSync(fd, b); h.update(b); };
  try {
    for (const f of files) {
      const size = statSync(f.file).size;
      put(tarHeader(f.path, size));
      for await (const chunk of createReadStream(f.file, { highWaterMark: 1 << 20 })) put(chunk);
      if (size % BLOCK) put(Buffer.alloc(BLOCK - (size % BLOCK)));
    }
    put(Buffer.alloc(2 * BLOCK));
  } finally {
    closeSync(fd);
  }
  renameSync(`${out}.part`, out);
  return h.digest('hex');
}

/** The entries of a ustar archive file: [{ path, size, offset }] (offset of the data). */
export function tarEntries(file) {
  const fd = openSync(file, 'r');
  try {
    const total = fstatSync(fd).size;
    const out = [];
    const h = Buffer.alloc(BLOCK);
    for (let off = 0; off + BLOCK <= total;) {
      readSync(fd, h, 0, BLOCK, off);
      const e = parseTarHeader(h);
      if (!e) return out;
      if (e.path.split('/').includes('..') || e.path.startsWith('/')) throw new Error(`tar: unsafe path ${e.path}`);
      out.push({ ...e, offset: off + BLOCK });
      off += BLOCK + Math.ceil(e.size / BLOCK) * BLOCK;
    }
    throw new Error('tar: no end-of-archive block');
  } finally {
    closeSync(fd);
  }
}

// ---------------------------------------------------------------- downloads

/** sha256 of a file. */
export async function fileSha256(file) {
  const h = createHash('sha256');
  for await (const chunk of createReadStream(file, { highWaterMark: 4 << 20 })) h.update(chunk);
  return h.digest('hex');
}

/**
 * Downloads `url` to `file`, verified: the size if known, the sha256 if
 * known (otherwise computed and returned). An existing file with the right
 * size and sha256 is kept (`known(file)` may vouch for it without hashing:
 * the staging directory's record of verified files); an interrupted
 * download resumes from `file.part` with an HTTP Range. Returns
 * { size, sha256, fetched }.
 */
export async function fetchVerified(url, file, { size = null, sha256 = null, known = () => null, log = () => {}, retries = 5, fetch: f = globalThis.fetch } = {}) {
  if (existsSync(file)) {
    const st = statSync(file);
    const k = known(file, st);
    if (k && (size === null || k.size === size) && (sha256 === null || k.sha256 === sha256)) return { size: k.size, sha256: k.sha256, fetched: false };
    if (size === null || st.size === size) {
      const got = await fileSha256(file);
      if (sha256 === null || got === sha256) return { size: st.size, sha256: got, fetched: false };
    }
    log(`${file}: not the expected file, downloading it again`);
  }
  const part = `${file}.part`;
  for (let attempt = 0; ; attempt++) {
    const have = existsSync(part) ? statSync(part).size : 0;
    try {
      if (size !== null && have > size) throw new Error('partial file larger than expected');
      if (size === null || have < size) {
        const res = await f(url, { headers: have ? { Range: `bytes=${have}-` } : {} });
        if (have && res.status !== 206) throw new Error(`HTTP ${res.status} to a Range request`);
        if (!have && res.status !== 200) throw new Error(`HTTP ${res.status}`);
        const fd = openSync(part, have ? 'a' : 'w');
        try {
          for await (const chunk of res.body) writeSync(fd, chunk);
        } finally {
          closeSync(fd);
        }
      }
      const st = statSync(part);
      if (size !== null && st.size !== size) throw new Error(`size ${st.size}, expected ${size}`);
      const got = await fileSha256(part);
      if (sha256 !== null && got !== sha256) {
        closeSync(openSync(part, 'w'));
        throw new Error(`sha256 ${got}, expected ${sha256}`);
      }
      renameSync(part, file);
      return { size: st.size, sha256: got, fetched: true };
    } catch (e) {
      if (/sha256|larger/.test(e.message) && existsSync(part)) closeSync(openSync(part, 'w'));
      if (attempt >= retries) throw new Error(`${url}: ${e.message}`);
      log(`${url}: ${e.message}; again (${attempt + 1}/${retries})`);
      await new Promise((ok) => setTimeout(ok, 2000 * (attempt + 1)));
    }
  }
}
