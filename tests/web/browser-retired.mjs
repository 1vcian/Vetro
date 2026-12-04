#!/usr/bin/env node
// The saved data of retired Android images is deleted, in Chrome's OPFS
// (web/node/android.mjs, forgetRetired): a Worker of the app's origin fills
// OPFS as an older version of the page left it (a saved snapshot of the
// retired image, a ready-made one partly downloaded, its boot image, its
// disk's block cache) next to data that must stay (the running image's
// snapshot and boot image, the boot image of an image the cleanup does not
// know, e.g. another published version's, a Linux snapshot, another disk's
// cache), runs the cleanup the app runs after starting and lists what is left.
//
// Chrome: VETRO_CHROME, otherwise the usual paths (SKIP without it; with
// VETRO_REQUIRE_BROWSER=1 an error).

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { appMounts, serve } from '../../tools/web-serve.mjs';
import { check, Fail, run } from './lib.mjs';
import { closeChrome, findChrome, launch, openPage } from './chrome.mjs';

// Runs in a module Worker (sync access handles exist only there).
const WORKER = `
import { ANDROID_DISK, forgetRetired, RETIRED_ANDROID, retiredDiskKeys } from '/node/android.mjs';
import { hashName } from '/node/disk.mjs';
import { SnapshotStore } from '/node/persist.mjs';

const enc = (o) => new TextEncoder().encode(typeof o === 'string' ? o : JSON.stringify(o));
async function put(dir, name, bytes) {
  const h = await (await dir.getFileHandle(name, { create: true })).createSyncAccessHandle();
  h.truncate(0);
  h.write(bytes, { at: 0 });
  h.flush();
  h.close();
}
async function names(root, folder) {
  const dir = await root.getDirectoryHandle(folder, { create: true });
  const out = [];
  for await (const n of dir.keys()) out.push(n);
  return out.sort();
}

onmessage = async () => {
  try {
    const root = await navigator.storage.getDirectory();
    const snaps = await root.getDirectoryHandle('vetro-snapshots', { create: true });
    const images = await root.getDirectoryHandle('vetro-images', { create: true });
    const disks = await root.getDirectoryHandle('vetro-disks', { create: true });
    const bytes = new Uint8Array(1000);
    // As the page before 2026-12-03 saved them: no image tag.
    for (const [key, meta] of [['old', { progress: [], why: 'home' }], ['now', { progress: [], image: 'current' }], ['linux', { why: 'prompt' }]]) {
      await put(snaps, key + '.snap', bytes);
      await put(snaps, key + '.json', enc({ ...meta, size: bytes.length }));
    }
    await put(snaps, 'old.jit', new Uint8Array(9));
    await put(snaps, 'oldpart.snap', bytes);
    await put(snaps, 'oldpart.part.json', enc({ sha256: 'x', verified: 0 }));
    const own = 'a'.repeat(64);
    await put(images, own + '.img', bytes);
    await put(images, 'b'.repeat(64) + '.img', bytes);
    const gone = RETIRED_ANDROID[0].images[0];
    await put(images, gone + '.img', bytes);
    const retired = await hashName(retiredDiskKeys()[0] + '|' + ANDROID_DISK.blockSize);
    await put(disks, retired + '.img', bytes);
    await put(disks, retired + '.map', bytes);
    await put(disks, 'f'.repeat(32) + '.img', bytes);
    const store = await SnapshotStore.opfs();
    const n = await forgetRetired({ store, keep: 'now', images: [{ sha256: own }], blockSize: ANDROID_DISK.blockSize });
    postMessage({ n, retired, left: { snaps: await names(root, 'vetro-snapshots'), images: await names(root, 'vetro-images'), disks: await names(root, 'vetro-disks') }, version: RETIRED_ANDROID[0].version, gone });
  } catch (e) {
    postMessage({ error: String(e.stack ?? e) });
  }
};
`;

run(async () => {
  const chrome = findChrome();
  if (!chrome) {
    if (process.env.VETRO_REQUIRE_BROWSER === '1') throw new Fail('Chrome not found (VETRO_CHROME)');
    console.log('SKIP: Chrome not found (VETRO_CHROME)');
    return;
  }
  const srv = await serve({ mounts: appMounts() });
  const profile = mkdtempSync(join(tmpdir(), 'vetro-chrome-retired-'));
  const { proc, cdp } = await launch(chrome, profile);
  try {
    const { page } = await openPage(cdp, `${srv.url}/app/?autostart=0`);
    const r = await page.eval(`new Promise((ok) => {
      const url = URL.createObjectURL(new Blob([${JSON.stringify(WORKER)}.replaceAll("'/node/", "'" + location.origin + '/node/')], { type: 'text/javascript' }));
      const w = new Worker(url, { type: 'module' });
      w.onmessage = (e) => ok(e.data);
      w.onerror = (e) => ok({ error: e.message });
      w.postMessage(0);
    })`);
    if (r.error) throw new Fail(r.error);
    console.log(`deleted: ${JSON.stringify(r.n)}; left: ${JSON.stringify(r.left)}`);
    check(JSON.stringify(r.left.snaps) === JSON.stringify(['linux.json', 'linux.snap', 'now.json', 'now.snap']), `snapshots left: ${r.left.snaps}`);
    check(JSON.stringify(r.left.images) === JSON.stringify([`${'a'.repeat(64)}.img`, `${'b'.repeat(64)}.img`]), `boot images left: ${r.left.images}`);
    check(!r.left.images.includes(`${r.gone}.img`), 'the retired image\'s boot image deleted');
    check(JSON.stringify(r.left.disks) === JSON.stringify([`${'f'.repeat(32)}.img`]), `disk caches left: ${r.left.disks}`);
    check(r.n.snapshots === 2 && r.n.files === 3, `counts ${JSON.stringify(r.n)}`);
    console.log(`retired image ${r.version}: its snapshots, boot image and block cache deleted, the rest kept (another image's boot image too)`);
  } finally {
    await closeChrome(proc, cdp, profile);
    srv.close?.();
    rmSync(profile, { recursive: true, force: true });
  }
});
