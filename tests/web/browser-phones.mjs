#!/usr/bin/env node
// The visitor's saved phones in Chrome's OPFS (web/node/prebuilt.mjs,
// findPhone; ADR 0052, amendment of 2026-12-03): the plain home-screen phone
// and the shared demo phone have the same machine key, and each is kept under
// its own storage key. A Worker of the app's origin makes the starts the app
// makes against a fake server (the plain phone next to the image, the demo one
// in apps/demo/ found from apps/flowit/ and apps/minesweeper/): home screen,
// Flowit, Minesweeper, home screen again, an app without a snapshot of its
// own. Each download is written into OPFS through SnapshotStore.downloadTarget,
// as the app writes it, and each start says which phone it resumed.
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
import { findPhone, PREBUILT_CHUNK, PREBUILT_FORMAT, sharedPrebuiltInfos } from '/node/prebuilt.mjs';
import { SnapshotStore } from '/node/persist.mjs';

const manifest = 'https://r2.example/aosp/v1/manifest.json';
const key = 'e'.repeat(32);
const app = (id) => 'https://r2.example/aosp/v1/apps/' + id + '/';
const plain = { format: PREBUILT_FORMAT, version: 1, key, size: 5, sha256: 'plain', chunk: PREBUILT_CHUNK, chunks: ['x'], meta: { why: 'prebuilt', prebuilt: true } };
const demo = { ...plain, sha256: 'demo!', meta: { why: 'prebuilt', prebuilt: true, app: 'flowit', apps: ['minesweeper', 'flowit'] } };
const files = new Map([['https://r2.example/aosp/v1/snapshots/' + key + '.json', plain], [app('demo') + 'snapshots/' + key + '.json', demo]]);
for (const c of sharedPrebuiltInfos(demo, 'demo')) files.set(app(c.app) + 'snapshots/' + key + '.json', c.info);
let requests = 0;
const fetch = async (url) => {
  requests++;
  return files.has(url) ? { ok: true, status: 200, json: async () => files.get(url) } : { ok: false, status: 404 };
};

onmessage = async () => {
  try {
    const store = await SnapshotStore.opfs();
    const starts = [];
    for (const id of [null, 'flowit', 'minesweeper', null, 'third', 'third']) {
      requests = 0;
      const phone = await findPhone({ store, key, manifestUrl: manifest, base: id ? app(id) : null, fallback: true, app: id, fetch });
      if (phone.found) {
        const t = await store.downloadTarget(phone.key);
        t.file.write(new TextEncoder().encode(phone.found.info.sha256), { at: 0 });
        await t.finish({ ...phone.found.info.meta, from: phone.found.base });
      }
      const got = await store.load(phone.key);
      starts.push({ app: id, key: phone.key, downloaded: !!phone.found, requests, phone: new TextDecoder().decode(got.bytes) });
    }
    const root = await navigator.storage.getDirectory();
    const dir = await root.getDirectoryHandle('vetro-snapshots');
    const names = [];
    for await (const n of dir.keys()) names.push(n);
    postMessage({ key, starts, names: names.sort() });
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
  const profile = mkdtempSync(join(tmpdir(), 'vetro-chrome-phones-'));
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
    for (const s of r.starts) console.log(`${s.app ?? 'home screen'}: ${s.key.slice(r.key.length) || '(machine key)'}, ${s.downloaded ? 'downloaded' : 'from OPFS'}, phone "${s.phone}", ${s.requests} requests`);
    const want = [
      [null, '', true, 'plain'],
      ['flowit', '-demo', true, 'demo!'],
      ['minesweeper', '-demo', false, 'demo!'],
      [null, '', false, 'plain'],
      ['third', '-third', true, 'plain'],
      ['third', '-third', false, 'plain'],
    ];
    for (const [i, [app, suffix, downloaded, phone]] of want.entries()) {
      const s = r.starts[i];
      check(s.key === r.key + suffix && s.downloaded === downloaded && s.phone === phone,
        `start ${i + 1} (${app ?? 'home screen'}): ${JSON.stringify(s)}, expected key suffix "${suffix}", downloaded ${downloaded}, phone ${phone}`);
      if (!downloaded) check(s.requests === 0, `start ${i + 1}: resumed from OPFS without asking the server (${s.requests} requests)`);
    }
    const k = r.key;
    const expected = [`${k}-demo.json`, `${k}-demo.snap`, `${k}-third.json`, `${k}-third.snap`, `${k}.json`, `${k}.snap`];
    check(JSON.stringify(r.names) === JSON.stringify(expected), `OPFS files: ${r.names}`);
    console.log('the plain phone, the demo phone and a third-party app\'s phone kept apart in OPFS');
  } finally {
    await closeChrome(proc, cdp, profile);
    srv.close?.();
    rmSync(profile, { recursive: true, force: true });
  }
});
