// Helpers of the saved phone file tests (ADR 0097): tests/web/browser-snapfile.mjs
// (the Linux demo) and tests/web/android-snapfile.mjs (the phone).

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { openAsBlob } from 'node:fs';
import { check } from './lib.mjs';
import { PHONE_CHUNK, readPhoneHeader } from '../../web/node/phonefile.mjs';

export const MiB = (n) => Math.round(n / 2 ** 20);

/**
 * What Storage.clearDataForOrigin wipes: the origin's private files (OPFS),
 * its databases, local storage, caches and service workers ('all' answered
 * "Internal error" on a hosted runner, run 50424951520).
 */
export const WIPE = 'cookies,file_systems,indexeddb,local_storage,cache_storage,service_workers';

/**
 * Wipes `origin`'s storage as clearing the site's data does: first
 * Storage.clearDataForOrigin (WIPE); Chrome on the hosted runners answered
 * "Internal error" to it, for every type (run 50425497832), so then from a
 * blank page of the origin (`blankUrl`, a tab of its own, the phone's tab
 * closed first): every OPFS entry removed, the service workers
 * unregistered, the caches, IndexedDB databases and local storage
 * cleared. Either way the origin's private files must be empty after it.
 * Returns how it was done.
 */
export async function wipeOrigin(cdp, origin, blankUrl) {
  let how = 'Storage.clearDataForOrigin';
  try {
    await cdp.send('Storage.clearDataForOrigin', { origin, storageTypes: WIPE });
  } catch (e) {
    how = `from the page (Storage.clearDataForOrigin: ${e.message})`;
  }
  const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
  await cdp.send('Page.enable', {}, sessionId);
  await cdp.send('Page.navigate', { url: blankUrl }, sessionId);
  await new Promise((ok) => setTimeout(ok, 1500));
  const r = await cdp.send('Runtime.evaluate', {
    awaitPromise: true, returnByValue: true, expression: `(async () => {
      const root = await navigator.storage.getDirectory();
      const names = [];
      for await (const n of root.keys()) names.push(n);
      // A file the closed tab's Worker still held is tried again.
      for (const n of names) {
        for (let i = 0; ; i++) {
          try { await root.removeEntry(n, { recursive: true }); break; } catch (e) { if (i >= 50) throw e; await new Promise((ok) => setTimeout(ok, 200)); }
        }
      }
      for (const r of await navigator.serviceWorker?.getRegistrations?.() ?? []) await r.unregister();
      for (const k of await caches.keys()) await caches.delete(k);
      for (const d of await indexedDB.databases?.() ?? []) indexedDB.deleteDatabase(d.name);
      localStorage.clear();
      const left = [];
      for await (const n of root.keys()) left.push(n);
      return { removed: names, left };
    })()`,
  }, sessionId);
  await cdp.send('Target.closeTarget', { targetId }).catch(() => {});
  const v = r.result?.value;
  check(v && v.left.length === 0, `the origin's private files not wiped: ${JSON.stringify(r.exceptionDetails ?? v)}`);
  return `${how}; OPFS entries removed: ${v.removed.join(', ') || 'none'}`;
}

/** The resident memory of every process of Chrome's group, in bytes (ps). */
export function chromeRss(pgid) {
  const out = execFileSync('ps', ['-A', '-o', 'pgid=,rss='], { encoding: 'utf8' });
  let kb = 0;
  for (const line of out.split('\n')) {
    const [g, rss] = line.trim().split(/\s+/).map(Number);
    if (g === pgid) kb += rss;
  }
  return kb * 1024;
}

/** Samples Chrome's memory every 200 ms until `stop()`: { base, peak } in bytes. */
export function sampler(pgid) {
  const base = chromeRss(pgid);
  let peak = base;
  const t = setInterval(() => {
    try {
      peak = Math.max(peak, chromeRss(pgid));
    } catch {}
  }, 200);
  return { stop: () => (clearInterval(t), { base, peak: Math.max(peak, chromeRss(pgid)) }) };
}

/** Sets the import input's file (as a visitor choosing it): fires its change event. */
export async function chooseFile(page, path) {
  const { root: doc } = await page.cdp.send('DOM.getDocument', {}, page.s);
  const { nodeId } = await page.cdp.send('DOM.querySelector', { nodeId: doc.nodeId, selector: '#phone-import-file' }, page.s);
  await page.cdp.send('DOM.setFileInputFiles', { nodeId, files: [path] }, page.s);
}

/** Every piece of an exported file against its header (the importer's own reader). */
export async function checkFile(path) {
  const blob = await openAsBlob(path);
  const { header, dataAt } = await readPhoneHeader(blob);
  const p = header.parts[0];
  for (let i = 0, at = 0; at < p.size; i++, at += PHONE_CHUNK) {
    const bytes = Buffer.from(await blob.slice(dataAt + at, dataAt + Math.min(p.size, at + PHONE_CHUNK)).arrayBuffer());
    check(createHash('sha256').update(bytes).digest('hex') === p.sha256[i], `${path}: piece ${i} does not match the header`);
  }
  return header;
}

