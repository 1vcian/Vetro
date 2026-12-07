#!/usr/bin/env node
// The prebuilt Android snapshot key of a vetro-wasm build (ADR 0031), and
// whether R2 has that snapshot: the site build's guard, so the site never
// points at a snapshot its vetro-wasm cannot restore.
//
//   node tools/aosp/prebuilt-key.mjs [--wasm=FILE] [--manifest=URL] [--profile=ID] [--gpu=webgl|swiftshader] [--write=FILE] [--require]
//
// Builds the app's Android machine for a device profile (default: the one the
// app selects, DEFAULT_PROFILE, ADR 0039; its machine and boot parameters,
// ANDROID_DISK) and a graphics path (default: the one the page uses,
// DEFAULT_GPU, ADR 0047: each path has its own snapshot, the accelerated one
// with the GPU's contents) with the given vetro-wasm, without booting it, and computes
// the key exactly as the
// Worker does (androidSnapshotKey: snapshot format, configuration hash,
// machine, image version and boot image hashes, disk map). Then looks for
// <image>/snapshots/<key>.json next to the manifest and checks it.
// --write: the hint for the app ({ manifest, key, size, sha256, url }), only
// if the snapshot is there; otherwise the file is removed. --require: exit 1
// if it is not there (without it, a warning).

import { createHash } from 'node:crypto';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEV, instantiate, Machine } from '../../web/node/vetro.mjs';
import { DiskFeeder } from '../../web/node/disk.mjs';
import { ANDROID_DISK, AUDIO_PARAMS, DEFAULT_GPU, DEFAULT_MANIFEST, GFXSTREAM_PARAMS, imageHasAudio, machineDevices } from '../../web/node/android.mjs';
import { DEFAULT_PROFILE, parseProfile, profileBootParams, profileMachine, STARTER_PROFILES } from '../../web/node/profiles.mjs';
import { androidSnapshotKey, findPrebuilt, prebuiltSnapUrl } from '../../web/node/prebuilt.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '../..');
const arg = (name, def) => {
  const a = process.argv.find((s) => s.startsWith(`--${name}=`));
  return a ? a.slice(name.length + 3) : def;
};
const wasmPath = arg('wasm', join(root, 'target/wasm32-unknown-unknown/release/vetro_wasm.wasm'));
const manifestUrl = arg('manifest', DEFAULT_MANIFEST);
const write = arg('write', null);
const require_ = process.argv.includes('--require');
const profileArg = arg('profile', DEFAULT_PROFILE);
const gpuArg = arg('gpu', null);
if (gpuArg !== null && gpuArg !== 'webgl' && gpuArg !== 'swiftshader') {
  console.error(`ERROR: --gpu=${gpuArg}: webgl or swiftshader`);
  process.exit(2);
}
/** The graphics path of the key: 'webgl' or null (SwiftShader), as in the page's config. */
const gpuMode = gpuArg === null ? DEFAULT_GPU : gpuArg === 'webgl' ? 'webgl' : null;
const profile = parseProfile(readFileSync(STARTER_PROFILES.includes(profileArg) ? join(root, 'web/app/profiles', `${profileArg}.json`) : profileArg, 'utf8'));

/**
 * The key of `wasm` for the image at `manifestUrl`, device profile `p` and
 * graphics path `gpu` ('webgl' or null), built as the Worker builds it:
 * { key, parts }.
 */
export async function prebuiltKey(wasm, manifestUrl, f = fetch, p = profile, gpu = gpuMode) {
  const snd = imageHasAudio(manifestUrl);
  const machine = { ...profileMachine(p), gpu, snd };
  const params = [profileBootParams(p), gpu === 'webgl' ? GFXSTREAM_PARAMS : '', snd ? AUDIO_PARAMS : ''].filter(Boolean).join(' ');
  const manifest = await (await f(manifestUrl)).json();
  const images = ['boot.img', 'vendor_boot.img', 'init_boot.img'].map((p) => {
    const x = manifest.files.find((y) => y.path === p);
    if (!x) throw new Error(`manifest without ${p}`);
    return x;
  });
  const mapUrl = new URL('web/disk.json', manifestUrl).href;
  const res = await f(mapUrl);
  if (!res.ok) throw new Error(`${mapUrl}: status ${res.status}`);
  const text = await res.text();
  const layout = { sha256: createHash('sha256').update(text).digest('hex'), size: JSON.parse(text).size };
  const { exports } = await instantiate(wasm);
  const devices = machineDevices(DEV, machine);
  // The 4-core machine of every Android start (ADR 0074): one key for every host.
  const m = new Machine(exports, { ramSize: BigInt(machine.ramMiB) << 20n, devices, width: machine.width, height: machine.height, cpus: machine.cpus });
  try {
    new DiskFeeder(m).add({ size: layout.size, key: '' }, ANDROID_DISK);
    return await androidSnapshotKey(m, { machine, devices, manifest, images, params, layout });
  } finally {
    m.free();
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const { key, parts } = await prebuiltKey(readFileSync(wasmPath), manifestUrl);
  console.log(`profile ${profile.id}, graphics ${gpuMode ?? 'swiftshader'}: key ${key}: format ${parts.format}, configuration ${parts.config}, image ${parts.android}`);
  const found = await findPrebuilt(manifestUrl, key);
  if (found.info) {
    const { info } = found;
    console.log(`prebuilt snapshot: ${found.url} (${(info.size / 2 ** 20).toFixed(0)} MiB, sha256 ${info.sha256})`);
    if (write) {
      writeFileSync(write, `${JSON.stringify({ manifest: manifestUrl, profile: profile.id, gpu: gpuMode ?? 'swiftshader', key, size: info.size, sha256: info.sha256, url: prebuiltSnapUrl(manifestUrl, key) }, null, 1)}\n`);
      console.log(`hint: ${write}`);
    }
  } else {
    if (write) rmSync(write, { force: true });
    const msg = `no prebuilt snapshot for this vetro-wasm (${found.missing}): the app will cold boot Android; make one with tools/aosp/prebuilt-snapshot.mjs and tools/aosp/upload-snapshot.sh`;
    if (require_) {
      console.error(`ERROR: ${msg}`);
      process.exit(1);
    }
    console.log(`${process.env.GITHUB_ACTIONS ? '::warning title=prebuilt Android snapshot::' : 'warning: '}${msg}`);
  }
}
