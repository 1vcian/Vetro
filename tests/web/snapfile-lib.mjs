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
 * Wipes `origin`'s storage (WIPE); if Chrome refuses the list, type by
 * type: only the private files (OPFS, where the saved phone is) must go.
 * Returns the types Chrome refused.
 */
export async function wipeOrigin(cdp, origin) {
  try {
    await cdp.send('Storage.clearDataForOrigin', { origin, storageTypes: WIPE });
    return [];
  } catch {}
  const refused = [];
  for (const type of WIPE.split(',')) {
    try {
      await cdp.send('Storage.clearDataForOrigin', { origin, storageTypes: type });
    } catch (e) {
      refused.push(`${type}: ${e.message}`);
    }
  }
  check(!refused.some((r) => r.startsWith('file_systems')), `the origin's private files not wiped: ${refused.join('; ')}`);
  return refused;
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

