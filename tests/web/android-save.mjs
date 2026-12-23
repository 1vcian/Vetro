#!/usr/bin/env node
// A save in the foreground on the Android phone in Chrome (ADR 0088), on the
// build VM through its queue (tools/remote/README.md): the app served
// without isolation headers, isolated by its service worker (the phone's
// cores in parallel), the demo phone read from the VM's mirror. Two cases, each in a fresh Chrome profile:
//
//   refused  `bgsave=0&savelimit=1`: deferred saves off and at most 1 MiB of
//            heap for a save, so the save asked for right after the restore
//            is refused as one the heap cannot hold: the status line says
//            so, no snapshot is posted, and the phone goes on (an adb shell
//            answers, the machine has not stopped). Before ADR 0088 a save
//            without room trapped inside vetro-wasm with the board's lock
//            held and the phone froze for good (VM job 00120).
//   saved    `bgsave=0`: the same save goes through in the foreground (the
//            snapshot is posted, not in the background) and the phone goes
//            on afterwards.
//   storage full  `cowlimit=32`: the phone may write only 32 more disk
//            clusters; the next write stops it (ADR 0088 amendment) with the
//            words, unsaved, and a page without the limit resumes the last
//            saved phone (an adb shell answers).
//
// `--install --restore`: then, if it was saved, the page again: the saved
// phone restores with Chromium installed (ADR 0088 step 2).
// `--two --restore`: Chromium, then Minesweeper, then Chromium's APK copied
// inside the guest (a second large body of written clusters), saved with the
// Save button after a sync, the page again: both apps there and the copy
// equal to the original (md5sum of both, every restored cluster checked),
// with the written clusters and the module's memory before the save, after
// it and after the restore (ADR 0088 step 3).
// `--boot`: the first restore alone (the ready-made demo phone): its time,
// the module's memory and the written clusters after it.
// `--install`: the real case instead, alone: the demo phone with the page's
// own saves, Chromium installed from the catalog; the save it asks for ends
// saved (deferred or in the foreground) or refused, never frozen, and an adb
// shell answers afterwards. With the numbers: the heap and the disks'
// written clusters, and the refusal's reason if any.
//
// In a vm-run.sh job: the port from $VETRO_RUN_PORT, Chrome profiles in
// $VETRO_RUN_TMP, the mirror from $VETRO_MIRROR_QUERY. Needs both wasm builds.
//
//   tools/remote/vm-run.sh --weight 2 functional save 40 -- sh -c \
//     'cargo build --release --target wasm32-unknown-unknown -p vetro-wasm && tools/wasm-threads.sh && node tests/web/android-save.mjs'

import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { appMounts, serve } from '../../tools/web-serve.mjs';
import { check, Fail, run } from './lib.mjs';
import { closeChrome, findChrome, launch, Page } from './chrome.mjs';

const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));

/** `p`, or a Fail naming `what` after `ms`. */
function within(p, ms, what) {
  let t;
  const late = new Promise((_, ko) => {
    t = setTimeout(() => ko(new Fail(`${what}: no answer in ${ms / 1000} s`)), ms);
  });
  return Promise.race([p, late]).finally(() => clearTimeout(t));
}

/** Polls `pred` every second until it returns a value, at most `ms`. */
async function until(what, ms, pred) {
  const t0 = Date.now();
  for (;;) {
    const v = await pred().catch(() => null);
    if (v) return v;
    if (Date.now() - t0 > ms) throw new Fail(`${what}: not within ${ms / 1000} s`);
    await sleep(1000);
  }
}

async function saveCase(cdp, url, { label, refused, install = null, copyApk = false, bootOnly = false, full = false, resumeUrl = null }) {
  // The tab opened blank, its console and the browser's log listened to
  // before the page loads (an exception in its first second shows), then
  // the page.
  const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
  const page = new Page(cdp, sessionId);
  const logs = [];
  const onEvent = (method, params, session) => {
    if (session !== page.s) return;
    if (method === 'Runtime.consoleAPICalled') logs.push(`${params.type}: ${params.args.map((a) => a.value ?? a.description).join(' ')}`.slice(0, 300));
    if (method === 'Runtime.exceptionThrown') logs.push(`exception: ${params.exceptionDetails.exception?.description ?? params.exceptionDetails.text}`.slice(0, 300));
    if (method === 'Log.entryAdded') logs.push(`log ${params.entry.level}: ${params.entry.text} ${params.entry.url ?? ''}`.slice(0, 300));
    if (logs.length > 200) logs.splice(40, 1);
  };
  cdp.events.add(onEvent);
  await cdp.send('Page.enable', {}, page.s);
  await cdp.send('Runtime.enable', {}, page.s).catch(() => {});
  await cdp.send('Log.enable', {}, page.s).catch(() => {});
  await cdp.send('Page.navigate', { url }, page.s);
  const ev = (e) => within(page.eval(e), 30_000, e.slice(0, 60));
  const sh = async (cmd, ms = 60_000) => (await within(page.eval(`window.vetroAndroid.shell(${JSON.stringify(cmd)})`), ms, `adb shell ${cmd}`))?.stdout ?? '';
  const r = { label };
  // The module's memory and the disks' written clusters (ADR 0088).
  const heapNow = () => ev(`(() => { const t = window.vetroState.stats ?? {}; return { memory: t.memory, clusters: (t.disks ?? []).map((d) => d.dirtyClusters ?? null) }; })()`);
  const bootTimes = (boot) => ({ mode: boot.mode, ms: Math.round(boot.ms ?? 0), restoreMs: Math.round(boot.times?.restore ?? 0), readMs: Math.round(boot.times?.readSnapshot ?? 0), size: boot.size });
  try {
    const boot0 = await until('restored', 10 * 60_000, () => ev('window.vetroState?.boot ?? null'));
    // ADR 0099: the download's resume records (written, the slowest, any left pending), every case.
    r.records = await ev('window.vetroAndroid?.state().prebuilt?.records ?? null').catch((x) => x.message);
    // The first restore (the ready-made demo phone): its time.
    r.boot0 = bootTimes(boot0);
    if (full) {
      // ADR 0088 amendment: `cowlimit` lets the phone write only a few more
      // disk clusters; the next write past them stops it, unsaved, with the
      // words, and nothing is saved after; a page without the limit then
      // resumes the last saved phone and adb answers.
      r.stopped = await until('the stop', 5 * 60_000, () => ev('window.vetroState.stopped'));
      r.progress = await ev(`document.getElementById('progress-text')?.textContent ?? ''`);
      const n0 = await ev('window.vetroState.snapshots.length');
      await sleep(15_000);
      r.savedAfter = (await ev('window.vetroState.snapshots.length')) - n0;
      await cdp.send('Page.navigate', { url: resumeUrl }, page.s);
      await sleep(3000);
      await until('restored again', 10 * 60_000, () => ev('window.vetroState?.boot ?? null'));
      await until('adb again', 8 * 60_000, async () => (await ev('window.vetroAndroid.state().adb.state')) === 'ready');
      r.after = (await sh('echo ok')).trim();
      r.ok = r.stopped?.storageFull === true && /cannot hold more of the phone's storage/.test(r.progress) && r.savedAfter === 0 && r.after === 'ok';
      return r;
    }
    await until('adb', 8 * 60_000, async () => (await ev('window.vetroAndroid.state().adb.state')) === 'ready');
    r.cores = await until('cores', 5 * 60_000, () => ev('window.vetroState.stats?.coresOnline ?? null'));
    r.boot0.heap = await heapNow();
    r.parallel = await ev('window.vetroState.stats?.parallelCores ?? null');
    if (bootOnly) {
      r.coi = await ev('crossOriginIsolated');
      r.after = (await sh('echo ok')).trim();
      r.ok = r.after === 'ok';
      return r;
    }
    // What a save has to hold in the heap (ADR 0088): the module's memory and
    // the disks' written clusters (overlay), for the numbers in the report.
    r.heap = await ev(`(() => { const t = window.vetroState.stats ?? {}; return { memory: t.memory, disks: (t.disks ?? []).map((d) => d.overlay ?? null) }; })()`);
    const before = await ev('window.vetroState.snapshots.length');
    const t0 = Date.now();
    if (install) {
      // The real case: apps installed from the catalog, one after the other,
      // each asking for a save ("app installed"); each ends saved (deferred
      // or in the foreground) or refused, and the phone goes on either way.
      await until('the catalog', 3 * 60_000, async () => (await ev('window.vetroCatalog?.state().apps.length ?? 0')) > 0);
      const apps = [install].flat();
      const packages = [];
      r.installs = [];
      let n0 = before;
      for (const id of apps) {
        const t1 = Date.now();
        const pkg = (await ev('window.vetroCatalog.state().apps')).find((x) => x.id === id)?.package;
        check(pkg, `${id} is not in the catalog`);
        packages.push(pkg);
        await ev(`(window.vetroCatalog.install(${JSON.stringify(id)}), 0)`);
        const step = { id };
        step.installed = await until(`${id} installed`, 25 * 60_000, async () => {
          const a = (await ev('window.vetroCatalog.state().apps')).find((x) => x.id === id);
          if (a?.phase === 'error') throw new Fail(`install: ${a.error}`);
          return a?.phase === 'installed' ? (Date.now() - t1) / 1000 : null;
        });
        step.outcome = await until(`the save after installing ${id}`, 15 * 60_000, async () => {
          const st = await ev(`({ n: window.vetroState.snapshots.length, last: window.vetroState.snapshots.at(-1) ?? null, refused: window.vetroState.saveRefused?.reason ?? null, stopped: window.vetroState.stopped })`);
          if (st.stopped) return { stopped: st.stopped };
          if (st.refused) return { refused: st.refused };
          return st.n > n0 ? { saved: { background: !!st.last.background, saveMs: Math.round(st.last.saveMs ?? 0), size: st.last.size, why: st.last.why } } : null;
        });
        n0 = await ev('window.vetroState.snapshots.length');
        step.heapAfter = await heapNow();
        r.installs.push(step);
        if (!step.outcome.saved) break;
      }
      r.outcome = r.installs.at(-1).outcome;
      if (copyApk && r.outcome.saved) {
        // A second large body of written clusters (the catalog has one large
        // app): Chromium's APK copied inside the guest, then a save asked
        // for with the Save button, after a sync.
        const apk = (await sh(`pm path org.chromium.chrome`, 120_000)).trim().split('\n')[0].replace(/^package:/, '');
        r.copy = { from: apk };
        const t2 = Date.now();
        await sh(`cp ${apk} /data/local/tmp/copy.apk && sync && echo done`, 15 * 60_000);
        r.copy.cpS = (Date.now() - t2) / 1000;
        r.copy.size = (await sh('stat -c %s /data/local/tmp/copy.apk')).trim();
        // The same copy again and again over the same file: how often is it wrong, and with what.
        r.copies = [];
        for (let k = 0; k < 8; k++) {
          if (k) await sh(`cp ${apk} /data/local/tmp/copy.apk && sync && echo done`, 15 * 60_000);
          const sums = (await sh(`md5sum ${apk} /data/local/tmp/copy.apk`, 10 * 60_000)).trim().split('\n').map((l) => l.slice(0, 32));
          const c = { k, same: sums[0] === sums[1], sums, saves: await ev('window.vetroState.snapshots.length') };
          if (!c.same) {
            c.pages = (await sh(`cmp -l ${apk} /data/local/tmp/copy.apk | awk '{c=int(($1-1)/4096); if (c!=p) {print c; p=c}}' | head -n 40`, 10 * 60_000)).trim().split('\n').map(Number);
            c.bytes = (await sh(`dd if=/data/local/tmp/copy.apk bs=4096 skip=${c.pages[0]} count=4 2>/dev/null | base64 -w 0`, 120_000)).trim();
          }
          r.copies.push({ k, same: c.same });
          console.log(`COPY ${JSON.stringify(c)}`);
        }
        r.sums = {};
        const orig = apk;
        const look = async (when) => {
          const one = async () => (await sh(`md5sum ${orig} /data/local/tmp/copy.apk`, 10 * 60_000)).trim().split('\n').map((l) => l.split(/\s+/)[0]);
          const o = (r.sums[when] = { cached: await one() });
          o.drop = (await sh('(echo 3 > /proc/sys/vm/drop_caches || su 0 sh -c "echo 3 > /proc/sys/vm/drop_caches") 2>&1; id -u; grep -i "^cached" /proc/meminfo', 120_000)).trim();
          o.dropped = await one();
          o.sha256 = (await sh(`sha256sum ${orig} /data/local/tmp/copy.apk`, 10 * 60_000)).trim().split('\n').map((l) => l.split(/\s+/)[0]);
          if (new Set([...o.cached, ...o.dropped]).size > 1) o.diff = (await sh(`cmp -l ${orig} /data/local/tmp/copy.apk > /data/local/tmp/d; wc -l < /data/local/tmp/d; awk '{c=int(($1-1)/4096); if (c!=p) {print c, $1, $2, $3; p=c}}' /data/local/tmp/d | head -n 60`, 10 * 60_000)).trim();
          console.log(`SUMS ${when} ${JSON.stringify(o)}`);
        };
        r.catalog = await ev("JSON.stringify(window.vetroCatalog.state().apps.find((x) => x.id === 'chromium')).slice(0, 1500)");
        await look('before the save');
        r.copy.heapBeforeSave = await heapNow();
        const t3 = Date.now();
        await ev(`document.getElementById('save').click()`);
        r.outcome = await until('the save after the copy', 15 * 60_000, async () => {
          const st = await ev(`({ n: window.vetroState.snapshots.length, last: window.vetroState.snapshots.at(-1) ?? null, refused: window.vetroState.saveRefused?.reason ?? null, stopped: window.vetroState.stopped })`);
          if (st.stopped) return { stopped: st.stopped };
          if (st.refused) return { refused: st.refused };
          return st.n > n0 ? { saved: { background: !!st.last.background, saveMs: Math.round(st.last.saveMs ?? 0), size: st.last.size, why: st.last.why } } : null;
        });
        r.copy.saveS = (Date.now() - t3) / 1000;
        r.copy.heapAfterSave = await heapNow();
        // ADR 0107: sharing the disk's clusters, the save still fits in the background.
        r.copy.background = r.outcome.saved?.background ?? null;
        await look('after the save');
        r.look = look;
      }
      r.saveS = (Date.now() - t0) / 1000;
      r.after = (await sh('echo ok', 120_000)).trim();
      r.stopped = await ev('window.vetroState.stopped');
      r.heapAfter = await heapNow();
      r.ok = r.after === 'ok' && !r.stopped && !r.outcome.stopped && r.installs.length === apps.length;
      if (r.outcome.saved && process.argv.includes('--restore')) {
        // ADR 0088 steps 2 and 3: the phone saved after the installs restores,
        // with the apps (the restore's time and the module's memory measured).
        await cdp.send('Page.navigate', { url }, page.s);
        await sleep(3000);
        const boot = await until('restored after the install', 10 * 60_000, () => ev('window.vetroState?.boot ?? null'));
        await until('adb after the restore', 8 * 60_000, async () => (await ev('window.vetroAndroid.state().adb.state')) === 'ready');
        r.restore = { ...bootTimes(boot), heap: await heapNow() };
        r.restore.memory = r.restore.heap.memory;
        r.restore.apps = [];
        for (const pkg of packages) r.restore.apps.push((await sh(`pm path ${pkg}`, 120_000)).trim());
        r.restore.app = r.restore.apps[0];
        r.ok = r.ok && boot.mode === 'snapshot' && r.restore.apps.every((a) => /package:/.test(a));
        if (r.copy) {
          await r.look('after the restore');
          // Every restored cluster right: the whole copy against the original.
          const sums = (await sh(`md5sum ${r.copy.from} /data/local/tmp/copy.apk`, 10 * 60_000)).trim().split('\n').map((l) => l.split(/\s+/)[0]);
          r.restore.md5 = sums;
          r.ok = r.ok && sums.length === 2 && /^[0-9a-f]{32}$/.test(sums[0]) && sums[0] === sums[1];
        }
      }
      return r;
    }
    await ev(`document.getElementById('save').click()`);
    if (refused) {
      r.refusal = await until('the refusal', 3 * 60_000, () => ev('window.vetroState.saveRefused?.reason ?? null'));
      check(/no memory for a save/.test(r.refusal), `refused for another reason: ${r.refusal}`);
      // The visitor is told what a reload would lose (ADR 0088 amendment).
      r.note = await until('the note', 30_000, () => ev(`document.getElementById('progress-note')?.hidden === false ? document.getElementById('progress-note').textContent : null`));
      check(/could not be saved in this browser/.test(r.note), `no note for the refused save: ${r.note}`);
      // The demo phone came ready-made and was not saved in this browser:
      // what a reload loses is this visit (00165 said "since" the ready-made
      // phone's own date).
      check(/in this visit/.test(r.note), `the note's time is not this visit: ${r.note}`);
    } else {
      r.snapshot = await until('the snapshot', 10 * 60_000, async () => {
        const s = await ev('window.vetroState.snapshots');
        return s.length > before ? s.at(-1) : null;
      });
    }
    r.saveS = (Date.now() - t0) / 1000;
    r.snapshots = (await ev('window.vetroState.snapshots.length')) - before;
    // The phone goes on: a shell answers, the machine has not stopped.
    r.after = (await sh('echo ok')).trim();
    r.stopped = await ev('window.vetroState.stopped');
    r.busy = await ev(`document.getElementById('screen-busy')?.hidden === false ? document.getElementById('screen-busy').textContent : null`);
    // A save that worked shows no refusal note (ADR 0088 amendment).
    r.note = await ev(`document.getElementById('progress-note')?.hidden === false ? document.getElementById('progress-note').textContent : null`);
  } catch (e) {
    r.error = e.message.split('\n')[0];
    r.logs = logs;
    r.targets = await within(cdp.send('Target.getTargets'), 10_000, 'targets').then((t) => t.targetInfos.map((i) => `${i.type} ${i.url.slice(0, 100)}`), (x) => x.message);
    r.statusLine = await within(page.eval(`document.getElementById('status')?.textContent ?? ''`), 10_000, 'status').catch((x) => x.message);
    // ADR 0099: where the page's Worker is (its download's step and age, bytes in and verified, the storage, the locks).
    r.diag = await within(page.eval('window.vetroDiag ? window.vetroDiag({ ms: 5000 }) : null'), 15_000, 'diagnostics').catch((x) => x.message);
  } finally {
    cdp.events.delete(onEvent);
    await within(cdp.send('Target.closeTarget', { targetId }), 20_000, 'closing').catch(() => {});
  }
  if (install || bootOnly || full) {
    r.ok = !r.error && !!r.ok;
    return r;
  }
  r.ok = !r.error && r.after === 'ok' && !r.stopped && !r.busy && (refused ? r.snapshots === 0 : r.snapshots === 1 && !r.snapshot.background && !/could not be saved/.test(r.note ?? ''));
  return r;
}

run(async () => {
  const chrome = findChrome();
  if (!chrome) throw new Fail('Chrome not found (VETRO_CHROME)');
  check(process.env.VETRO_MIRROR_QUERY, 'no VETRO_MIRROR_QUERY (not in a vm-run.sh job?)');
  const port = Number((process.env.VETRO_RUN_PORTS ?? process.env.VETRO_RUN_PORT ?? '0').split('-')[0]);
  // Without isolation headers, as GitHub Pages: the app's service worker
  // isolates the page (ADR 0042), the setup the live site has.
  const app = await serve({ mounts: appMounts(), port, isolation: false });
  const coop = await serve({ mounts: appMounts(), port: port ? port + 1 : 0 });
  const base = `${app.url.replace('127.0.0.1', 'localhost')}/app/?${process.env.VETRO_MIRROR_QUERY}&demo=1&bgsave=0`;
  const tmp = process.env.VETRO_RUN_TMP ?? mkdtempSync(join(tmpdir(), 'android-save-'));
  const results = [];
  try {
    // --install: the real case alone, the demo phone with the page's own
    // saves (deferred first) and Chromium installed from the catalog.
    // --two: Chromium and Minesweeper, then a copy of Chromium's APK inside
    // the guest (the catalog has one large app), saved, restored, compared.
    // --boot: only the first restore (the ready-made demo phone) and an adb
    // shell, in the install cases' setup: its time and the module's memory.
    const cases = process.argv.includes('--boot')
      ? [{ label: 'boot', url: base.replace('&bgsave=0', ''), bootOnly: true }]
      : process.argv.includes('--two')
      ? [{ label: 'install two', url: base.replace('&bgsave=0', '') + (process.env.VETRO_SAVE_QUERY ?? ''), install: ['chromium', 'minesweeper'], copyApk: true }]
      : process.argv.includes('--install')
      ? [{ label: 'install chromium', url: base.replace('&bgsave=0', ''), install: 'chromium' }]
      : [{ label: 'refused', extra: '&savelimit=1', refused: true }, { label: 'saved', extra: '', refused: false },
        // The setup of VM job 00133's failed run, to say what it was: COOP/COEP
        // from this server (as tools/web-serve.mjs and with-app.sh send them),
        // the page on localhost; only the restore and an adb shell.
        { label: 'server COOP/COEP', url: `${coop.url.replace('127.0.0.1', 'localhost')}/app/?${process.env.VETRO_MIRROR_QUERY}&demo=1`, bootOnly: true, optional: true },
        // ADR 0088 amendment: a write the overlay cannot hold stops the phone.
        { label: 'storage full', url: `${base.replace('&bgsave=0', '')}&cowlimit=32`, resumeUrl: base.replace('&bgsave=0', ''), full: true }];
    const only = process.argv.includes('--only') ? process.argv[process.argv.indexOf('--only') + 1] : null;
    for (const c of cases.filter((x) => !only || x.label === only)) {
      const profile = join(tmp, `chrome-save-${c.label.replace(/\W/g, '')}`);
      const { proc, cdp } = await launch(chrome, profile, { webgl: true });
      try {
        const r = { ...(await saveCase(cdp, c.url ?? `${base}${c.extra}`, c)), optional: !!c.optional };
        results.push(r);
        console.log(JSON.stringify(r));
      } finally {
        await closeChrome(proc, cdp, profile);
      }
    }
  } finally {
    await app.close();
    await coop.close();
  }
  check(results.every((r) => r.ok || r.optional), `a case failed:\n${results.filter((r) => !r.ok).map((r) => JSON.stringify(r)).join('\n')}`);
  console.log('a save in the foreground: refused without room and the phone goes on, saved with room (ADR 0088)');
});
