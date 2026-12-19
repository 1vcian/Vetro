#!/usr/bin/env node
// A saved machine exported to a file and imported back (ADR 0097), in
// headless Chrome with the Linux demo (one core, `persist=0`: the snapshot
// alone is the machine), in CI's pages job:
//
//   1. the guest writes 96 MB of random bytes into its RAM (/tmp is a
//      tmpfs) and a line on its console; Save state;
//   2. export through the save picker (stood in for by an OPFS file: the
//      real dialog cannot be driven headless) and through the download (the
//      path Firefox and Safari get): both files the same size, every piece
//      matching the header's SHA-256; Chrome's memory (the RSS of all its
//      processes) sampled during both;
//   3. the origin's storage wiped (Storage.clearDataForOrigin): the next
//      page cold boots;
//   4. a truncated copy is refused with the words, and the phone saved at
//      the cold boot stays;
//   5. an import cut midway (the renderer crashed during it): the next page
//      resumes the phone saved at the cold boot, not the file's;
//   6. the file imported: the page reloads and resumes the exported machine
//      (its console line, the same MD5 of the 96 MB in its RAM, a shell
//      that answers); memory sampled during the import.
//
// Needs the threads build (tools/wasm-threads.sh) and target/guest-kernel.
// Chrome: VETRO_CHROME, otherwise the usual paths (SKIP without it; with
// VETRO_REQUIRE_BROWSER=1 an error).
//
//   node tests/web/browser-snapfile.mjs

import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync, statSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { appMounts, serve } from '../../tools/web-serve.mjs';
import { check, Fail, root, run } from './lib.mjs';
import { closeChrome, findChrome, launch, Page } from './chrome.mjs';
import { PHONE_CHUNK } from '../../web/node/phonefile.mjs';
import { MACHINE_LOCK_WAIT_MS } from '../../web/app/launch.mjs';
import { answerImport, checkFile, chooseFile, MiB, openTab, sampler, savedPhoneHashes, wipeOrigin } from './snapfile-lib.mjs';

const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));

/**
 * A new tab on `url`, once its page holds the machine lock. Each step closes
 * the tab before and opens the next at once: the closed page may hold the
 * lock for a while (more than the page's first wait, MACHINE_LOCK_WAIT_MS, in
 * CI run 50504342709, which made the page give up for good before ADR 0091's
 * amendment of 2026-12-19). The page now waits as long as it takes; this
 * gives that wait its own budget, apart from the boot's, and says how long
 * it was.
 */
async function open(cdp, url) {
  const t = await openTab(cdp, url);
  const lock = await t.page.waitFor('the machine lock', async () => {
    const l = await t.page.eval('window.vetroState?.machineLock ?? null').catch(() => null);
    return l && !l.waiting && l.waitedMs !== null ? l : null;
  }, 300_000);
  if (lock.waitedMs > MACHINE_LOCK_WAIT_MS) console.log(`(the page waited ${lock.waitedMs} ms for the machine lock: the closed tab before it let go late)`);
  return t;
}

/** The value of `expr` in the page once truthy; evaluation errors (a reload) count as not yet. */
async function poll(page, what, expr, ms) {
  return page.waitFor(what, async () => page.eval(expr).catch(() => null), ms);
}

run(async () => {
  const chrome = findChrome();
  if (!chrome) {
    if (process.env.VETRO_REQUIRE_BROWSER === '1') throw new Fail('Chrome not found (VETRO_CHROME)');
    console.log('SKIP: Chrome not found (VETRO_CHROME)');
    return;
  }
  check(existsSync(join(root, 'target/wasm32-unknown-unknown/release/vetro_wasm_threads.wasm')), 'the threads build is missing: tools/wasm-threads.sh');
  check(existsSync(join(root, 'target/guest-kernel/Image')), 'the guest kernel is missing: target/guest-kernel');
  const srv = await serve({ mounts: appMounts() });
  const tmp = mkdtempSync(join(tmpdir(), 'vetro-snapfile-'));
  const profile = join(tmp, 'chrome');
  const downloads = join(tmp, 'downloads');
  const { proc, cdp } = await launch(chrome, profile);
  const q = new URLSearchParams({ os: 'linux', cpus: '1', persist: '0', cmdline: 'console=ttyAMA0 vetro.noautotest', autostart: '1' });
  const url = `${srv.url}/app/?${q}`;
  const origin = new URL(srv.url).origin;
  const report = {};
  // Downloads into `downloads`, named by their id; their end seen in events.
  const done = new Map();
  cdp.events.add((method, params) => {
    if (method === 'Browser.downloadProgress' && params.state !== 'inProgress') done.set(params.guid, params.state);
    if (method === 'Browser.downloadWillBegin') done.set(`name:${params.guid}`, params.suggestedFilename);
  });
  await cdp.send('Browser.setDownloadBehavior', { behavior: 'allowAndName', downloadPath: downloads, eventsEnabled: true });
  try {
    // 1. The machine with something in its RAM, saved.
    let s = await open(cdp, url);
    let at = await s.page.until('# ');
    await s.page.waitFor('the save at rest', async () => (await s.page.state()).snapshots.length > 0 || null, 120_000);
    await s.page.type('head -c 96000000 /dev/urandom > /tmp/big; md5sum /tmp/big; echo SNAP-ONE-$((6*7))');
    // Random bytes come slowly from an emulated kernel (more than 120 s for
    // 250 MB on the arm runner): up to 10 minutes.
    at = await s.page.waitFor('the random bytes written', async () => {
      const i = (await s.page.consoleText()).indexOf('SNAP-ONE-42', at);
      return i >= 0 ? i + 11 : 0;
    }, 600_000);
    const md5 = /([0-9a-f]{32}) {2}\/tmp\/big/.exec(await s.page.consoleText())?.[1];
    check(md5, 'no md5sum of /tmp/big on the console');
    const n = (await s.page.state()).snapshots.length;
    await s.page.eval("document.getElementById('save').click()");
    const saved = await s.page.waitFor('the save', async () => (await s.page.state()).snapshots[n] ?? null, 180_000);
    report.saved = { size: saved.size, why: saved.why };
    console.log(`saved: ${MiB(saved.size)} MiB ("${saved.why}"), /tmp/big md5 ${md5}`);

    // 2a. Export through the save picker (an OPFS file stands in for the dialog).
    await s.page.eval(`window.showSaveFilePicker = async () => (await navigator.storage.getDirectory()).getFileHandle('picked.vetrophone', { create: true }); 1`);
    let mem = sampler(proc.pid, s);
    let t0 = Date.now();
    await s.page.eval("document.getElementById('phone-export').click()");
    const prepared = await poll(s.page, 'the export prepared', 'window.vetroState.phoneFile?.prepared ?? window.vetroState.phoneFile?.refused ?? null', 120_000);
    check(prepared.size, `export refused: ${JSON.stringify(prepared)}`);
    const label = await s.page.eval("document.getElementById('phone-export').textContent");
    check(label === `Download (${MiB(prepared.size)} MiB)`, `the size before the download: ${JSON.stringify(label)}`);
    const prepareMs = Date.now() - t0;
    t0 = Date.now();
    await s.page.eval("document.getElementById('phone-export').click()");
    const exported = await poll(s.page, 'the export written', 'window.vetroState.phoneFile?.exported ?? window.vetroState.phoneFile?.refused ?? null', 180_000);
    check(exported.size === prepared.size, `picker export: ${JSON.stringify(exported)}`);
    let m = await mem.stop();
    report.picker = { size: exported.size, prepareMs, writeMs: Date.now() - t0, rssBaseMiB: MiB(m.base), rssPeakAboveMiB: MiB(m.peak - m.base), top: m.top, js: m.js };
    const picked = await s.page.eval(`(async () => {
      const f = await (await (await navigator.storage.getDirectory()).getFileHandle('picked.vetrophone')).getFile();
      // The snapshot's first piece, after the header (the headers differ: each export has its own time).
      const at = 16 + new DataView(await f.slice(12, 16).arrayBuffer()).getUint32(0, true);
      const head = new Uint8Array(await f.slice(at, at + ${PHONE_CHUNK}).arrayBuffer());
      const d = await crypto.subtle.digest('SHA-256', head);
      return { size: f.size, first: [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, '0')).join('') };
    })()`);
    check(picked.size === prepared.size, `the picked file: ${picked.size} bytes, announced ${prepared.size}`);
    console.log(`export (picker): ${MiB(exported.size)} MiB, prepared in ${prepareMs} ms, written in ${report.picker.writeMs} ms; Chrome's RSS ${report.picker.rssBaseMiB} MiB, at most ${report.picker.rssPeakAboveMiB} MiB above during it`);

    // 2b. Export through the download (what Firefox and Safari get).
    await s.page.eval('window.showSaveFilePicker = undefined; 1');
    await s.page.eval("window.vetroState.phoneFile = {}; document.getElementById('phone-export').click()");
    await poll(s.page, 'the export prepared again', 'window.vetroState.phoneFile?.prepared ?? null', 120_000);
    mem = sampler(proc.pid, s);
    t0 = Date.now();
    await s.page.eval("document.getElementById('phone-export').click()");
    await poll(s.page, 'the download handed over', 'window.vetroState.phoneFile?.blob ?? window.vetroState.phoneFile?.refused ?? null', 120_000);
    const guid = await s.page.waitFor('the download', async () => [...done].find(([k, v]) => !k.startsWith('name:') && v === 'completed')?.[0] ?? ([...done].find(([k, v]) => !k.startsWith('name:') && v === 'canceled') ? 'canceled' : null), 180_000);
    check(guid !== 'canceled', 'the download was canceled');
    m = await mem.stop();
    const file = join(downloads, guid);
    const fileName = done.get(`name:${guid}`);
    report.download = { name: fileName, size: statSync(file).size, ms: Date.now() - t0, rssBaseMiB: MiB(m.base), rssPeakAboveMiB: MiB(m.peak - m.base), top: m.top, js: m.js };
    check(report.download.size === prepared.size, `the downloaded file: ${report.download.size} bytes, announced ${prepared.size}`);
    check(/^vetro-phone-linux-\d{4}-\d{2}-\d{2}-\d{4}\.vetrophone$/.test(fileName), `the file name: ${fileName}`);
    const header = await checkFile(file);
    check(header.os === 'linux' && header.parts[0].size === saved.size, `the header: ${JSON.stringify({ os: header.os, size: header.parts[0].size })}`);
    const bytes = readFileSync(file);
    const dataAt = 16 + bytes.readUInt32LE(12);
    const first = createHash('sha256').update(bytes.subarray(dataAt, dataAt + PHONE_CHUNK)).digest('hex');
    check(first === picked.first && first === header.parts[0].sha256[0], "the picked file's snapshot and the download's differ");
    console.log(`export (download): ${fileName}, ${MiB(report.download.size)} MiB in ${report.download.ms} ms, every piece matches its header; Chrome's RSS at most ${report.download.rssPeakAboveMiB} MiB above during it`);

    // 3. The origin's storage wiped: a new visitor.
    await cdp.send('Target.closeTarget', { targetId: s.targetId });
    console.log(`wipe: ${await wipeOrigin(cdp, origin, `${srv.url}/app/blank-for-wipe`)}`);
    s = await open(cdp, url);
    at = await s.page.until('# ');
    const cold = await s.page.waitFor('the start after the wipe', async () => (await s.page.state())?.boot, 60_000);
    check(cold.mode === 'cold', `after the wipe the page started from ${cold.mode}`);
    const rest = await s.page.waitFor('the save at rest after the wipe', async () => (await s.page.state()).snapshots[0] ?? null, 120_000);
    console.log(`wiped: the page cold booted and saved at rest (${rest.savedAt})`);

    // 4. A truncated copy: refused, said, nothing changed.
    const cut = join(tmp, 'cut.vetrophone');
    writeFileSync(cut, readFileSync(file).subarray(0, Math.floor(report.download.size / 2)));
    await chooseFile(s.page, cut);
    const refused = await poll(s.page, 'the refusal', 'window.vetroState.phoneFile?.refused ?? null', 60_000);
    const info = await s.page.eval("document.getElementById('phone-file-info').textContent");
    check(refused.code === 'incomplete' && /This file is incomplete/.test(info) && /Your saved phone was not changed\./.test(info), `the truncated file: ${JSON.stringify(refused)} / ${info}`);
    console.log(`truncated copy refused: ${info}`);

    // 4b. The question before an import, answered Cancel: the saved phone
    // byte for byte as it was, the session still running.
    const before = await savedPhoneHashes(s.page);
    check(Object.keys(before).some((n) => n.endsWith('.snap')), `no saved phone before the cancelled import: ${JSON.stringify(before)}`);
    await s.page.eval('window.vetroState.phoneFile = {}; 1');
    await chooseFile(s.page, file);
    const asked = await answerImport(s.page, false);
    await poll(s.page, 'the import cancelled', 'window.vetroState.phoneFile?.cancelled ?? null', 30_000);
    const afterCancel = await savedPhoneHashes(s.page);
    check(JSON.stringify(afterCancel) === JSON.stringify(before), `the saved phone changed after Cancel: ${JSON.stringify({ before, afterCancel })}`);
    check(!(await s.page.eval('window.vetroState.phoneFile?.progress ?? null')), 'something was imported after Cancel');
    at = (await s.page.consoleText()).length;
    await s.page.type('echo CANCEL-$((6*7))');
    await s.page.until('CANCEL-42', at);
    console.log(`asked before the import ("${asked.text}"); Cancel: the saved phone byte for byte as before (${Object.keys(before).length} files), the shell answers`);

    // 5. An import cut midway: the renderer crashes after two pieces.
    await cdp.send('Target.closeTarget', { targetId: s.targetId });
    s = await open(cdp, `${url}&phonefilepause=1500`);
    await s.page.until('# ');
    await s.page.waitFor('restored before the cut import', async () => (await s.page.state())?.boot, 60_000);
    await chooseFile(s.page, file);
    await answerImport(s.page, true);
    const midway = await poll(s.page, 'the import under way', `(() => { const p = window.vetroState.phoneFile?.progress; return p?.what === 'import' && p.done >= 2 * ${PHONE_CHUNK} ? p : null; })()`, 60_000);
    cdp.send('Page.crash', {}, s.page.s).catch(() => {});
    await sleep(2000);
    await cdp.send('Target.closeTarget', { targetId: s.targetId }).catch(() => {});
    s = await open(cdp, url);
    await s.page.until('# ');
    const afterCut = await s.page.waitFor('the start after the cut import', async () => (await s.page.state())?.boot, 60_000);
    check(afterCut.mode === 'snapshot' && afterCut.savedAt === rest.savedAt, `after the cut import: ${JSON.stringify({ mode: afterCut.mode, savedAt: afterCut.savedAt })}, wanted the save of ${rest.savedAt}`);
    check(!(await s.page.consoleText()).includes('SNAP-ONE-42'), "after the cut import the file's machine is there");
    console.log(`import cut after ${MiB(midway.done)} of ${MiB(midway.total)} MiB: the next page resumed the save of ${afterCut.savedAt}, as before`);

    // 6. The file imported: the page reloads into the exported machine.
    // The control: Chrome's memory over 10 s with the phone running and nothing asked of it.
    {
      const idle = sampler(proc.pid, s);
      await sleep(10_000);
      const x = await idle.stop();
      report.idle = { rssBaseMiB: MiB(x.base), rssPeakAboveMiB: MiB(x.peak - x.base), top: x.top, js: x.js };
      console.log(`idle for 10 s: Chrome's RSS at most ${report.idle.rssPeakAboveMiB} MiB above its start`);
    }
    await s.page.eval('window.__beforeImport = 1');
    mem = sampler(proc.pid, s);
    t0 = Date.now();
    await chooseFile(s.page, file);
    await answerImport(s.page, true);
    const imported = await poll(s.page, 'the import', 'window.vetroState?.phoneFile?.imported ?? window.vetroState?.phoneFile?.refused ?? null', 180_000);
    check(imported.size === saved.size, `import: ${JSON.stringify(imported)}`);
    m = await mem.stop();
    report.import = { reader: imported.reader, ms: imported.ms, rssBaseMiB: MiB(m.base), rssPeakAboveMiB: MiB(m.peak - m.base), top: m.top, js: m.js };
    const back = await poll(s.page, 'the page reloaded and restored', '!window.__beforeImport && window.vetroState?.boot ? window.vetroState.boot : null', 120_000);
    check(back.mode === 'snapshot', `after the import the page started from ${back.mode}`);
    at = await s.page.until('SNAP-ONE-42');
    await sleep(1000);
    await s.page.type('md5sum /tmp/big; echo AFTER-$((6*7))');
    await s.page.waitFor('the md5sum after the import', async () => ((await s.page.consoleText()).indexOf('AFTER-42', at) >= 0) || null, 600_000);
    const md5After = [...(await s.page.consoleText()).matchAll(/([0-9a-f]{32}) {2}\/tmp\/big/g)].at(-1)?.[1];
    check(md5After === md5, `the 96 MB in the guest's RAM after the import: ${md5After}, before ${md5}`);
    console.log(`imported in ${Math.round(imported.ms)} ms (Chrome's RSS at most ${report.import.rssPeakAboveMiB} MiB above during it); reloaded and restored: the console line and the same MD5 of /tmp/big (${md5After}), the shell answers`);
    // Streaming, not the file in memory: the peaks stay well under its size.
    const fileMiB = MiB(report.download.size);
    for (const [what, r] of [['picker export', report.picker], ['download', report.download], ['import', report.import]]) {
      // What the page itself holds (its JS heaps and ArrayBuffers, page and
      // Workers): the whole file there would be at least its size. Chrome's
      // RSS is reported, not checked: it moves by over 100 MiB in 10 s with
      // the phone alone (the idle control).
      check(r.js && r.js.buffersAboveMiB !== null, `${what}: no ArrayBuffer measure from Runtime.getHeapUsage (${JSON.stringify(r.js)})`);
      check(r.js.buffersAboveMiB + r.js.heapAboveMiB < fileMiB / 2, `${what}: the page held ${r.js.buffersAboveMiB} MiB of ArrayBuffers and ${r.js.heapAboveMiB} MiB of JS heap more for a ${fileMiB} MiB file`);
    }
    console.log(`MEMORY ${JSON.stringify({ fileMiB, picker: report.picker, download: report.download, import: report.import, idle: report.idle })}`);
  } finally {
    await closeChrome(proc, cdp, profile);
    await srv.close();
    rmSync(tmp, { recursive: true, force: true });
  }
});
