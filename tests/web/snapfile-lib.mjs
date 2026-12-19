// Helpers of the saved phone file tests (ADR 0097): tests/web/browser-snapfile.mjs
// (the Linux demo) and tests/web/android-snapfile.mjs (the phone).

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { openAsBlob } from 'node:fs';
import { check } from './lib.mjs';
import { Page } from './chrome.mjs';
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

/** The resident memory of each process of Chrome's group: Map pid -> { kind, rss } (bytes, ps). */
export function chromeProcs(pgid) {
  const out = execFileSync('ps', ['-A', '-o', 'pid=,pgid=,rss=,args='], { encoding: 'utf8', maxBuffer: 16 << 20 });
  const m = new Map();
  for (const line of out.split('\n')) {
    const x = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.*)$/.exec(line);
    if (!x || Number(x[2]) !== pgid) continue;
    const kind = /--type=(\S+)/.exec(x[4])?.[1] ?? 'browser';
    const sub = /--utility-sub-type=(\S+)/.exec(x[4])?.[1];
    m.set(Number(x[1]), { kind: sub ? `${kind}:${sub.split('.').at(-2) ?? sub}` : kind, rss: Number(x[3]) * 1024 });
  }
  return m;
}

/** The resident memory of every process of Chrome's group, in bytes (ps). */
export function chromeRss(pgid) {
  let n = 0;
  for (const p of chromeProcs(pgid).values()) n += p.rss;
  return n;
}

/**
 * A new tab on `url`, with its Workers (nested ones too) followed:
 * `sessions` holds the page's session and every live Worker's.
 */
export async function openTab(cdp, url) {
  const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
  const page = new Page(cdp, sessionId);
  const sessions = new Set([sessionId]);
  cdp.events.add((method, params, session) => {
    if (method === 'Target.attachedToTarget' && sessions.has(session) && params.targetInfo.type === 'worker') {
      sessions.add(params.sessionId);
      cdp.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true }, params.sessionId).catch(() => {});
    }
    if (method === 'Target.detachedFromTarget') sessions.delete(params.sessionId);
  });
  await cdp.send('Page.enable', {}, sessionId);
  await cdp.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true }, sessionId);
  await cdp.send('Page.navigate', { url }, sessionId);
  return { page, targetId, sessions };
}

/** The JS heaps and ArrayBuffer backing stores of a tab's page and Workers (Runtime.getHeapUsage), bytes. */
async function jsMemory(cdp, sessions) {
  let used = 0;
  let backing = 0;
  let known = true;
  await Promise.all([...sessions].map(async (s) => {
    const h = await cdp.send('Runtime.getHeapUsage', {}, s).catch(() => null);
    if (!h) return;
    used += h.usedSize ?? 0;
    if (typeof h.backingStorageSize === 'number') backing += h.backingStorageSize;
    else known = false;
  }));
  return { used, backing: known ? backing : null };
}

/**
 * Samples Chrome's memory every 200 ms until `stop()` (async): { base,
 * peak } in bytes (the RSS of all its processes), `top`, the processes that
 * grew most (their own peak above their start, MiB), and with `tab`
 * (openTab) `js`: the peak above the start of the tab's JS heaps and of its
 * ArrayBuffers (the buffers an export or an import would hold), MiB. RSS
 * moves by about 150 MiB in 10 s with the phone running alone; the
 * ArrayBuffers are what the page itself holds.
 */
export function sampler(pgid, tab = null) {
  const start = chromeProcs(pgid);
  const own = new Map();
  let base = 0;
  for (const p of start.values()) base += p.rss;
  let peak = base;
  const take = () => {
    const now = chromeProcs(pgid);
    let sum = 0;
    for (const [pid, p] of now) {
      sum += p.rss;
      const up = p.rss - (start.get(pid)?.rss ?? 0);
      if (up > (own.get(pid)?.up ?? -Infinity)) own.set(pid, { kind: p.kind, up });
    }
    peak = Math.max(peak, sum);
  };
  let js0 = null;
  let jsPeak = { used: 0, backing: 0 };
  let busy = null;
  const takeJs = () => {
    if (!tab || busy) return busy;
    busy = jsMemory(tab.page.cdp, tab.sessions).then((m) => {
      js0 ??= m;
      jsPeak = { used: Math.max(jsPeak.used, m.used - js0.used), backing: m.backing === null || js0.backing === null ? null : Math.max(jsPeak.backing ?? 0, m.backing - js0.backing) };
    }).finally(() => {
      busy = null;
    });
    return busy;
  };
  takeJs();
  const t = setInterval(() => {
    try {
      take();
    } catch {}
    takeJs();
  }, 200);
  return {
    stop: async () => {
      clearInterval(t);
      take();
      await busy;
      await takeJs();
      const top = [...own.values()].sort((a, b) => b.up - a.up).slice(0, 3).map((p) => `${p.kind} +${Math.round(p.up / 2 ** 20)}`);
      const js = tab ? { heapAboveMiB: Math.round(jsPeak.used / 2 ** 20), buffersAboveMiB: jsPeak.backing === null ? null : Math.round(jsPeak.backing / 2 ** 20) } : null;
      return { base, peak, top, js };
    },
  };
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


/**
 * The question before an import (ADR 0097 amendment): waits for it (up to
 * `ms`), checks its words, then answers (`go`: Replace my phone, else
 * Cancel). Returns { text, confirm }.
 */
export async function answerImport(page, go, ms = 120_000) {
  const t0 = Date.now();
  let confirm = null;
  while (!confirm) {
    confirm = await page.eval('window.vetroState?.phoneFile?.confirm ?? window.vetroState?.phoneFile?.refused ?? null').catch(() => null);
    if (!confirm && Date.now() - t0 > ms) throw new Error(`no question before the import in ${ms / 1000} s`);
    if (!confirm) await new Promise((ok) => setTimeout(ok, 300));
  }
  check(confirm.file, `refused instead of asked: ${JSON.stringify(confirm)}`);
  const ask = await page.eval("({ text: document.getElementById('phone-file-info').textContent, shown: !document.getElementById('phone-import-ask').hidden })");
  check(ask.shown && /This file holds a phone saved on/.test(ask.text) && /cannot be brought back/.test(ask.text) && /Export saved phone/.test(ask.text), `the question: ${JSON.stringify(ask)}`);
  await page.eval(`document.getElementById(${JSON.stringify(go ? 'phone-import-go' : 'phone-import-cancel')}).click()`);
  return { text: ask.text, confirm };
}

/** SHA-256 of every file of the page's saved phones (OPFS `vetro-snapshots`): { name: hex }. */
export function savedPhoneHashes(page) {
  return page.eval(`(async () => {
    const dir = await (await navigator.storage.getDirectory()).getDirectoryHandle('vetro-snapshots');
    const out = {};
    for await (const [name, h] of dir.entries()) {
      if (!/\\.(snap|json)$/.test(name)) continue;
      // Piece by piece (a saved phone is 0.7 GiB): the SHA-256 of each 16 MiB, joined.
      const f = await h.getFile();
      const parts = [String(f.size)];
      for (let at = 0; at < f.size; at += 16 << 20) {
        const d = await crypto.subtle.digest('SHA-256', await f.slice(at, at + (16 << 20)).arrayBuffer());
        parts.push([...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, '0')).join(''));
      }
      out[name] = parts.join(':');
    }
    return out;
  })()`);
}
