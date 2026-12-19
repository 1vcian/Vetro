#!/usr/bin/env node
// The phone exported to a file and imported back (ADR 0097), in headless
// Chrome on a hosted runner (.github/workflows/phone-tests.yml, test
// `android-snapfile`), with the default phone read from the bucket:
//
//   1. the ready-made phone restored, a marker file written in /data with
//      adb, Save state;
//   2. export through the save picker (an OPFS file stands in for the
//      dialog) and through the download; the downloaded file's every piece
//      checked against its header; Chrome's memory (RSS of all its
//      processes) sampled during both;
//   3. the origin's storage wiped (Storage.clearDataForOrigin): the next
//      page downloads the ready-made phone again, without the marker;
//   4. the file imported (memory sampled): the page reloads, resumes the
//      exported phone from this browser's storage, and adb reads the marker.
//
// The app served without isolation headers (its service worker isolates
// it, as on GitHub Pages), port $VETRO_RUN_PORT, the image from
// $VETRO_MIRROR_QUERY.
//
//   VETRO_RUN_PORT=8080 VETRO_MIRROR_QUERY=manifest=...&catalog=... node tests/web/android-snapfile.mjs

import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { appMounts, serve } from '../../tools/web-serve.mjs';
import { check, Fail, run } from './lib.mjs';
import { closeChrome, findChrome, launch, Page } from './chrome.mjs';
import { answerImport, checkFile, chooseFile, MiB, openTab, sampler, savedPhoneHashes, wipeOrigin } from './snapfile-lib.mjs';

const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));

const open = openTab;

/** `expr`'s value once truthy, polled every second; evaluation errors (a reload) count as not yet. */
async function poll(page, what, expr, ms) {
  const t0 = Date.now();
  for (;;) {
    const v = await page.eval(expr).catch(() => null);
    if (v) return v;
    if (Date.now() - t0 > ms) {
      const status = await page.eval("document.getElementById('status')?.textContent ?? ''").catch((e) => e.message);
      throw new Fail(`${what}: not within ${ms / 1000} s (status: ${status})`);
    }
    await sleep(1000);
  }
}

/** The id of the first download that ended (`done`: guid -> state), once it completed. */
async function downloadEnd(done, ms) {
  for (const t = Date.now(); Date.now() - t < ms; await sleep(500)) {
    const g = [...done].find(([k]) => !k.startsWith('name:'));
    if (g) {
      if (g[1] !== 'completed') throw new Fail(`the download: ${g[1]}`);
      return g[0];
    }
  }
  throw new Fail(`the download did not end in ${ms / 60_000} minutes`);
}

const shell = async (page, cmd) => (await page.eval(`window.vetroAndroid.shell(${JSON.stringify(cmd)})`))?.stdout ?? '';

/** The phone restored and adb ready: vetroState.boot. */
async function phoneUp(page, what) {
  const boot = await poll(page, `${what}: restored`, 'window.vetroState?.boot ?? null', 15 * 60_000);
  await poll(page, `${what}: adb`, "window.vetroAndroid?.state().adb.state === 'ready'", 8 * 60_000);
  return boot;
}

run(async () => {
  const chrome = findChrome();
  if (!chrome) throw new Fail('Chrome not found (VETRO_CHROME)');
  check(process.env.VETRO_MIRROR_QUERY, 'no VETRO_MIRROR_QUERY');
  const port = Number((process.env.VETRO_RUN_PORT ?? '0').split('-')[0]);
  const app = await serve({ mounts: appMounts(), port, isolation: false });
  const appUrl = app.url.replace('127.0.0.1', 'localhost');
  const url = `${appUrl}/app/?${process.env.VETRO_MIRROR_QUERY}`;
  const tmp = mkdtempSync(join(process.env.VETRO_RUN_TMP ?? tmpdir(), 'android-snapfile-'));
  const profile = join(tmp, 'chrome');
  const downloads = join(tmp, 'downloads');
  const { proc, cdp } = await launch(chrome, profile, { webgl: true });
  const done = new Map();
  cdp.events.add((method, params) => {
    if (method === 'Browser.downloadProgress' && params.state !== 'inProgress') done.set(params.guid, params.state);
    if (method === 'Browser.downloadWillBegin') done.set(`name:${params.guid}`, params.suggestedFilename);
  });
  await cdp.send('Browser.setDownloadBehavior', { behavior: 'allowAndName', downloadPath: downloads, eventsEnabled: true });
  const r = {};
  try {
    // 1. The phone, a marker in /data, saved.
    let s = await open(cdp, url);
    const boot0 = await phoneUp(s.page, 'first start');
    r.first = { mode: boot0.mode, prebuilt: boot0.prebuilt, ms: Math.round(boot0.ms) };
    const marker = `SNAPFILE-${Date.now()}`;
    const wrote = (await shell(s.page, `echo ${marker} > /data/local/tmp/snapfile-marker && sync && cat /data/local/tmp/snapfile-marker`)).trim();
    check(wrote === marker, `the marker: ${wrote}`);
    const n = await s.page.eval('window.vetroState.snapshots.length');
    await s.page.eval("document.getElementById('save').click()");
    const saved = await poll(s.page, 'the save', `window.vetroState.snapshots[${n}] ?? window.vetroState.saveRefused ?? null`, 10 * 60_000);
    check(saved.size, `the save: ${JSON.stringify(saved)}`);
    r.saved = { size: saved.size, background: !!saved.background };
    console.log(`first start: ${boot0.mode}${boot0.prebuilt ? ' (ready-made)' : ''}; marker ${marker} written; saved ${MiB(saved.size)} MiB${saved.background ? ' in the background' : ''}`);

    // 2a. Export through the picker (an OPFS file stands in for the dialog).
    await s.page.eval(`window.showSaveFilePicker = async () => (await navigator.storage.getDirectory()).getFileHandle('picked.vetrophone', { create: true }); 1`);
    let mem = sampler(proc.pid, s);
    let t0 = Date.now();
    await s.page.eval("document.getElementById('phone-export').click()");
    const prepared = await poll(s.page, 'the export prepared', 'window.vetroState.phoneFile?.prepared ?? window.vetroState.phoneFile?.refused ?? null', 5 * 60_000);
    check(prepared.size, `export refused: ${JSON.stringify(prepared)}`);
    const label = await s.page.eval("document.getElementById('phone-export').textContent");
    check(label === `Download (${MiB(prepared.size)} MiB)`, `the size before the download: ${label}`);
    const prepareMs = Date.now() - t0;
    t0 = Date.now();
    await s.page.eval("document.getElementById('phone-export').click()");
    const exported = await poll(s.page, 'the export written', 'window.vetroState.phoneFile?.exported ?? window.vetroState.phoneFile?.refused ?? null', 10 * 60_000);
    check(exported.size === prepared.size, `picker export: ${JSON.stringify(exported)}`);
    let m = await mem.stop();
    r.picker = { size: exported.size, prepareMs, writeMs: Date.now() - t0, rssBaseMiB: MiB(m.base), rssPeakAboveMiB: MiB(m.peak - m.base), top: m.top, js: m.js };
    // The stand-in file goes: it would count as this origin's storage.
    await s.page.eval(`(async () => { await (await navigator.storage.getDirectory()).removeEntry('picked.vetrophone'); return 1; })()`);
    console.log(`export (picker): ${MiB(exported.size)} MiB, prepared in ${prepareMs} ms, written in ${r.picker.writeMs} ms; Chrome's RSS ${r.picker.rssBaseMiB} MiB, at most ${r.picker.rssPeakAboveMiB} MiB above during it`);

    // 2b. Export through the download.
    await s.page.eval("window.showSaveFilePicker = undefined; window.vetroState.phoneFile = {}; document.getElementById('phone-export').click()");
    await poll(s.page, 'the export prepared again', 'window.vetroState.phoneFile?.prepared ?? null', 5 * 60_000);
    mem = sampler(proc.pid, s);
    t0 = Date.now();
    await s.page.eval("document.getElementById('phone-export').click()");
    const guid = await downloadEnd(done, 10 * 60_000);
    m = await mem.stop();
    const file = join(downloads, guid);
    r.download = { name: done.get(`name:${guid}`), size: statSync(file).size, ms: Date.now() - t0, rssBaseMiB: MiB(m.base), rssPeakAboveMiB: MiB(m.peak - m.base), top: m.top, js: m.js };
    check(r.download.size === prepared.size, `the downloaded file: ${r.download.size} bytes, announced ${prepared.size}`);
    const header = await checkFile(file);
    check(header.os === 'android' && typeof header.image === 'string', `the header: ${header.os} ${header.image}`);
    console.log(`export (download): ${r.download.name}, ${MiB(r.download.size)} MiB in ${r.download.ms} ms, every piece matches its header (image ${header.image}); Chrome's RSS at most ${r.download.rssPeakAboveMiB} MiB above during it`);

    // 3. The origin's storage wiped: the ready-made phone again, no marker.
    await cdp.send('Target.closeTarget', { targetId: s.targetId });
    console.log(`wipe: ${await wipeOrigin(cdp, new URL(appUrl).origin, `${appUrl}/app/blank-for-wipe`)}`);
    s = await open(cdp, url);
    const boot1 = await phoneUp(s.page, 'after the wipe');
    check(boot1.prebuilt, `after the wipe the phone is not the ready-made one: ${JSON.stringify(boot1)}`);
    const none = (await shell(s.page, 'cat /data/local/tmp/snapfile-marker 2>/dev/null || echo none')).trim();
    check(none === 'none', `after the wipe the marker is there: ${none}`);
    console.log('wiped: the page downloaded the ready-made phone again, no marker');

    // 3b. The question before the import, answered Cancel: nothing changes.
    const before = await savedPhoneHashes(s.page);
    await chooseFile(s.page, file);
    const asked = await answerImport(s.page, false);
    await poll(s.page, 'the import cancelled', 'window.vetroState.phoneFile?.cancelled ?? null', 60_000);
    check(JSON.stringify(await savedPhoneHashes(s.page)) === JSON.stringify(before), 'the saved phone changed after Cancel');
    const still = (await shell(s.page, 'cat /data/local/tmp/snapfile-marker 2>/dev/null || echo none')).trim();
    check(still === 'none', `after Cancel: ${still}`);
    console.log(`asked before the import ("${asked.text}"); Cancel: the saved phone byte for byte as before, adb answers`);
    await s.page.eval('window.vetroState.phoneFile = {}; 1');

    // 4. The file imported: the page reloads into the exported phone.
    // The control: Chrome's memory over 10 s with the phone running and nothing asked of it.
    {
      const idle = sampler(proc.pid, s);
      await sleep(10_000);
      const x = await idle.stop();
      r.idle = { rssBaseMiB: MiB(x.base), rssPeakAboveMiB: MiB(x.peak - x.base), top: x.top, js: x.js };
      console.log(`idle for 10 s: Chrome's RSS at most ${r.idle.rssPeakAboveMiB} MiB above its start`);
    }
    await s.page.eval('window.__beforeImport = 1');
    mem = sampler(proc.pid, s);
    await chooseFile(s.page, file);
    await answerImport(s.page, true);
    const imported = await poll(s.page, 'the import', 'window.vetroState?.phoneFile?.imported ?? window.vetroState?.phoneFile?.refused ?? null', 10 * 60_000);
    check(imported.size === saved.size, `import: ${JSON.stringify(imported)}`);
    m = await mem.stop();
    r.import = { reader: imported.reader, ms: Math.round(imported.ms), rssBaseMiB: MiB(m.base), rssPeakAboveMiB: MiB(m.peak - m.base), top: m.top, js: m.js };
    await poll(s.page, 'the page reloaded', '!window.__beforeImport && !!window.vetroState', 60_000);
    const boot2 = await phoneUp(s.page, 'after the import');
    check(boot2.mode === 'snapshot' && !boot2.prebuilt, `after the import: ${JSON.stringify({ mode: boot2.mode, prebuilt: boot2.prebuilt })}`);
    const back = (await shell(s.page, 'cat /data/local/tmp/snapfile-marker 2>/dev/null || echo none')).trim();
    check(back === marker, `after the import the marker is ${back}, wanted ${marker}`);
    console.log(`imported ${MiB(imported.size)} MiB in ${r.import.ms} ms (Chrome's RSS at most ${r.import.rssPeakAboveMiB} MiB above during it); reloaded, restored from this browser, adb reads ${back}`);
    const fileMiB = MiB(r.download.size);
    for (const [what, x] of [['picker export', r.picker], ['download', r.download], ['import', r.import]]) {
      // What the page itself holds (its JS heaps and ArrayBuffers, page and
      // Workers): the whole file there would be at least its size. Chrome's
      // RSS is reported, not checked: it moves by over 100 MiB in 10 s with
      // the phone alone (the idle control).
      check(x.js && x.js.buffersAboveMiB !== null, `${what}: no ArrayBuffer measure from Runtime.getHeapUsage (${JSON.stringify(x.js)})`);
      check(x.js.buffersAboveMiB + x.js.heapAboveMiB < fileMiB / 2, `${what}: the page held ${x.js.buffersAboveMiB} MiB of ArrayBuffers and ${x.js.heapAboveMiB} MiB of JS heap more for a ${fileMiB} MiB file`);
    }
    console.log(`MEMORY ${JSON.stringify({ fileMiB, ...r })}`);
  } finally {
    await closeChrome(proc, cdp, profile);
    await app.close();
    rmSync(tmp, { recursive: true, force: true });
  }
});
