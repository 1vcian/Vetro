#!/usr/bin/env node
// Large files on the phone's /data, and its system partitions, in headless
// Chrome on a hosted runner (.github/workflows/phone-tests.yml, test
// `disk-files`), with the ready-made phone read from the bucket. ADR 0113:
// /data begins about 1 GiB below the disk's 8 GiB, and in the browser a
// position on the disk started again from 0 every 4 GiB.
//
//   1. pieces of the disk's system partitions, read by the guest past its
//      cache, against the published image's own bytes (every 64 MiB, and all
//      of what the ready-made phone's own writes had covered);
//   2. a file of random bytes copied again and again, each copy read back
//      from the disk (the guest's cache dropped): its MD5 is the source's;
//   3. the system partitions again;
//   4. the phone saved, the page opened again: the last copy, its source and
//      the system partitions once more.
//
// With --old DIR (test `disk-files-old`; DIR is a checkout of a version before
// ADR 0113, built) steps 1 and 2 and the save are done by that version's page,
// and this one's opens the phone it saved, at the same address:
//
//   a. the source is right, the last copy as that page read it or right, the
//      system partitions the image's; what the kernel's log and fsck.f2fs say
//      of /data, beside what they said in the old page; every app in the
//      launcher opens without a crash;
//   b. steps 2 to 4 in this page;
//   c. that version's page again: it does not find this page's phone and
//      starts another; then this page's: the visitor's phone, still there.
//
//   VETRO_RUN_PORT=8080 VETRO_MIRROR_QUERY=manifest=...&catalog=... node tests/web/android-disk-files.mjs [--rounds N] [--mib N] [--report] [--old DIR]
//
// --report counts what is wrong without failing (the measurements of before).

import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { appMounts, serve } from '../../tools/web-serve.mjs';
import { LayoutSource } from '../../web/node/disk.mjs';
import { check, Fail, run } from './lib.mjs';
import { closeChrome, findChrome, launch } from './chrome.mjs';
import { openTab } from './snapfile-lib.mjs';

const arg = (name, d) => (process.argv.includes(name) ? Number(process.argv[process.argv.indexOf(name) + 1]) : d);
const ROUNDS = arg('--rounds', 8);
const FILE_MIB = arg('--mib', 364);
const report = process.argv.includes('--report');
const hybrid = process.argv.includes('--blood-save');
const old = process.argv.includes('--old') ? resolve(process.argv[process.argv.indexOf('--old') + 1]) : null;
const MIB = 1 << 20;
const DIR = '/data/local/tmp/disk-files';
const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));
/** The MD5 of nothing: a command that printed nothing. */
const EMPTY = 'd41d8cd98f00b204e9800998ecf8427e';
const md5 = (b) => createHash('md5').update(b).digest('hex');

async function poll(page, what, expr, ms) {
  for (const t0 = Date.now(); Date.now() - t0 < ms; await sleep(1000)) {
    const v = await page.eval(expr).catch(() => null);
    if (v) return v;
  }
  const status = await page.eval("document.getElementById('status')?.textContent ?? ''").catch((e) => e.message);
  throw new Fail(`${what}: not within ${ms / 1000} s (status: ${status})`);
}

async function phoneUp(page, what) {
  const boot = await poll(page, `${what}: restored`, 'window.vetroState?.boot ?? null', 15 * 60_000);
  await poll(page, `${what}: adb`, "window.vetroAndroid?.state().adb.state === 'ready'", 8 * 60_000);
  return boot;
}

const shell = async (page, cmd) => {
  const r = await page.eval(`window.vetroAndroid.shell(${JSON.stringify(cmd)})`);
  return `${r?.stdout ?? ''}${r?.stderr ?? ''}`.trim();
};

run(async () => {
  const chrome = findChrome();
  if (!chrome) throw new Fail('Chrome not found (VETRO_CHROME)');
  check(process.env.VETRO_MIRROR_QUERY, 'no VETRO_MIRROR_QUERY');
  const query = new URLSearchParams(process.env.VETRO_MIRROR_QUERY);

  // The system partitions' MiB to compare: [MiB on the disk, MD5 of the image's].
  const image = await new LayoutSource(new URL('web/disk.json', query.get('manifest')).href).open();
  const sup = (await (await fetch(image.url)).json()).partitions.find((p) => p.name === 'super');
  const last = Math.max(...image.layout.extents.filter(([at]) => at >= sup.start && at < sup.start + sup.size).map(([at, n]) => at + n));
  const places = new Set([1135, 1136]);
  for (let m = Math.ceil(sup.start / MIB); (m + 1) * MIB <= last; m += 64) places.add(m);
  const system = [];
  for (const m of [...places].sort((a, b) => a - b)) system.push([m, md5(await image.read(m * MIB, MIB))]);

  const port = Number((process.env.VETRO_RUN_PORT ?? '0').split('-')[0]);
  const mounts = { now: appMounts(), old: old ? (await import(pathToFileURL(join(old, 'tools/web-serve.mjs')).href)).appMounts() : null };
  let app = null;
  let url = null;
  /** The page's version at the test's address from now on. */
  const use = async (which) => {
    app?.server.closeAllConnections();
    await app?.close();
    app = await serve({ mounts: mounts[which], port: app ? Number(new URL(app.url).port) : port, isolation: false });
    url = `${app.url.replace('127.0.0.1', 'localhost')}/app/?os=android&${process.env.VETRO_MIRROR_QUERY}`;
  };
  await use(old ? 'old' : 'now');
  if (hybrid) url += '&bloodsave=1';
  const tmp = mkdtempSync(join(process.env.VETRO_RUN_TMP ?? tmpdir(), 'disk-files-'));
  const profile = join(tmp, 'chrome');
  const { proc, cdp } = await launch(chrome, profile, { webgl: true });
  const wrong = [];
  let s = null;
  /** What the page's module holds: a phone that stops for lack of memory says so. */
  const held = () => s.page.eval(`(() => { const v = window.vetroState; const x = v.stats ?? {};
    return { memoryMiB: Math.round((x.memory ?? 0) / 1048576), heapMiB: Math.round((x.heap?.used ?? 0) / 1048576), cowMiB: Math.round((v.disks?.[0]?.dirtyClusters ?? x.disks?.[0]?.dirtyClusters ?? 0) / 256),
      stopped: v.stopped?.reason ?? null, status: document.getElementById('status')?.textContent ?? '' }; })()`);
  const sh = async (cmd) => {
    let over = false;
    const stopped = (async () => {
      for (;;) {
        await sleep(3000);
        if (over) return null;
        const h = await held().catch(() => null);
        if (h?.stopped) throw new Fail(`the phone stopped: ${JSON.stringify(h)}`);
      }
    })();
    try {
      return await Promise.race([shell(s.page, cmd), stopped]);
    } catch (e) {
      throw new Fail(`${e.message} (the page: ${JSON.stringify(await held().catch((x) => x.message))})`);
    } finally {
      over = true;
    }
  };

  const start = async (what) => {
    if (s) await cdp.send('Target.closeTarget', { targetId: s.targetId });
    s = await openTab(cdp, url);
    const boot = await phoneUp(s.page, what);
    console.log(`${what}: ${boot.mode}${boot.prebuilt ? ' (ready-made)' : ''}, ${Math.round(boot.ms / 1000)} s`);
    return boot;
  };
  const save = async () => {
    const n = await s.page.eval('window.vetroState.snapshots.length');
    await s.page.eval("document.getElementById('save').click()");
    const r = await poll(s.page, 'the save', `window.vetroState.snapshots.slice(${n}).find((x) => x.why !== 'home') ?? window.vetroState.saveRefused ?? null`, 10 * 60_000);
    check(r.size, `the save: ${JSON.stringify(r)}`);
    if (hybrid) {
      console.log('Blood saver:', JSON.stringify(r.blood));
      check(r.background && r.blood?.compressed > 0 && !r.blood.disabled && r.blood.fallback === 0,
        'expected a verified hybrid save with no fallback');
    }
    console.log(`saved: ${Math.round(r.size / MIB)} MiB, ${r.background ? 'in the background' : 'in the foreground'}, ${Math.round(r.saveMs)} ms on the machine's thread, ${Math.round(r.assembleMs ?? 0)} ms in the saver`);
  };
  /** The guest's clean cache dropped: what is read next comes from the disk. */
  const drop = () => sh("sync; su 0 sh -c 'echo 3 > /proc/sys/vm/drop_caches'");
  const sumOf = (out, what) => {
    const h = out.slice(0, 32);
    check(/^[0-9a-f]{32}$/.test(h) && h !== EMPTY, `${what}: ${out}`);
    return h;
  };
  const sum = async (f) => {
    await drop();
    return sumOf(await sh(`md5sum ${DIR}/${f}`), `md5sum of ${f}`);
  };
  const checkSystem = async (when, { must = true } = {}) => {
    await drop();
    const bad = [];
    for (const [m, want] of system) {
      const got = sumOf(await sh(`su 0 dd if=/dev/block/vda bs=1048576 skip=${m} count=1 2>/dev/null | md5sum`), `the disk's MiB ${m}, ${when}`);
      if (got !== want) bad.push(m);
    }
    console.log(`system partitions, ${when}: ${bad.length} of ${system.length} MiB read differ from the image${bad.length ? `: ${bad.join(' ')}` : ''}`);
    if (bad.length && must) wrong.push(`system partitions ${when}`);
  };
  const copies = async (want, { must = true } = {}) => {
    let bad = 0;
    for (let k = 1; k <= ROUNDS; k++) {
      const t0 = Date.now();
      const err = await sh(`cd ${DIR} && rm -f copy && cp source copy && sync`);
      const ms = Date.now() - t0;
      check(err === '', `copy ${k}: ${err}`);
      const t1 = Date.now();
      const got = await sum('copy');
      const took = `written in ${(ms / 1000).toFixed(1)} s, read in ${((Date.now() - t1) / 1000).toFixed(1)} s`;
      if (got !== want) {
        bad++;
        const n = await sh(`cd ${DIR} && cmp -l source copy | awk '{ p[int(($1 - 1) / 4096)] = 1 } END { n = 0; for (i in p) n++; print n }'`);
        const which = await sh(`cd ${DIR} && cmp -l source copy | awk '{ p[int(($1 - 1) / 4096)] = 1 } END { for (i in p) print i }' | sort -n | tr '\\n' ' '`);
        console.log(`  pages ${which}`);
        console.log(`copy ${k}: wrong, ${n} pages of 4 KiB differ; ${took}`);
        await drop(); // cmp left the source in the guest's cache: the next copy's time would not compare
      } else console.log(`copy ${k}: right; ${took}`);
      const h = await held();
      console.log(`  module ${h.memoryMiB} MiB, heap ${h.heapMiB} MiB, written clusters ${h.cowMiB} MiB`);
    }
    const src = await sum('source');
    console.log(`copies of ${FILE_MIB} MiB: ${bad} wrong of ${ROUNDS}; the source is ${src === want ? 'as it was' : 'CHANGED'}`);
    if (must && bad) wrong.push(`${bad} copies`);
    if (must && src !== want) wrong.push('the source');
  };
  /** What the kernel and fsck.f2fs (a dry run on the mounted /data) say. */
  const health = async (when) => {
    const lines = (await sh("su 0 dmesg | grep -iE 'F2FS-fs|EXT4-fs|erofs|I/O error|device-mapper' | grep -iE 'error|inconsist|corrupt|invalid|bad|fail|mismatch|wrong'")).split('\n').filter(Boolean);
    console.log(`kernel log, ${when}: ${lines.length} complaints about the disk${lines.length ? `\n  ${lines.slice(-12).join('\n  ')}` : ''}`);
    await drop();
    const fsck = await sh('su 0 timeout 600 fsck.f2fs -f --dry-run /dev/block/mapper/userdata 2>&1 | grep -E "FSCK|ASSERT|FIX|rror|Fail|Done" | tail -n 30');
    console.log(`fsck.f2fs, ${when}:\n  ${fsck.split('\n').join('\n  ')}`);
    // Where f2fs has put things: the last 2 MiB segment in use, of its main area.
    const at = await sh("mount | grep ' /data ' | grep -oE 'alloc_mode=[a-z]+|mode=[a-z]+' | tr '\\n' ' '; for f in $(su 0 find /proc/fs/f2fs -name segment_info); do echo $f; su 0 cat $f | awk '!/^ *[0-9]/ { next } { for (i = 2; i <= NF; i++) { split($i, p, \"|\"); n++; if (p[2] > 0) { u++; last = n - 1 } } } END { print n, \"segments\", u, \"in use, the last\", last }'; done");
    console.log(`f2fs, ${when}: ${at.split('\n').join('; ')}`);
    return lines.length;
  };
  const apps = async () => {
    await sh('logcat -b crash -c');
    const list = (await sh('cmd package query-activities --brief -a android.intent.action.MAIN -c android.intent.category.LAUNCHER')).split('\n').map((l) => l.trim()).filter((l) => /^[\w.]+\/[\w.$]+$/.test(l));
    check(list.length > 3, `the launcher's apps: ${list}`);
    const failed = [];
    for (const a of list) {
      const out = await sh(`am start -W -n '${a}'`);
      await sleep(4000);
      if (!/Status: ok/.test(out)) failed.push(`${a}: ${out.replace(/\s+/g, ' ').slice(0, 160)}`);
    }
    await sh('input keyevent HOME');
    const crash = (await sh("logcat -b crash -d -v raw | grep -vE '^[[:space:]]+at (android|java|com.android.internal)[.]' | head -n 60 | cut -c1-240")).split('\n').filter((l) => l && !l.startsWith('---------'));
    console.log(`apps opened: ${list.length - failed.length} of ${list.length}; ${crash.length ? `crashes:\n  ${crash.join('\n  ')}` : 'no crash'}${failed.length ? `\n  ${failed.join('\n  ')}` : ''}`);
    return failed.length + crash.length;
  };

  try {
    const first = await start('first start');
    check(first.prebuilt, 'not the ready-made phone');
    await checkSystem('at the start', { must: !old });
    const made = await sh(`mkdir -p ${DIR} && cd ${DIR} && dd if=/dev/urandom of=source bs=1048576 count=${FILE_MIB} 2>/dev/null && stat -c %s source`);
    check(made === String(FILE_MIB * MIB), `the source: ${made}`);
    const want = await sum('source');
    // The control: what the untouched phone's apps do in the same page.
    if (process.argv.includes('--apps')) await apps();
    let copy = null;
    let was = 0;
    // The old page may leave a phone whose own commands no longer run: its
    // system partitions are written over. That phone is what a visitor has.
    try {
      await copies(want, { must: !old });
      await checkSystem('after the copies', { must: !old });
      copy = await sum('copy');
      if (old) was = await health('in the old page');
    } catch (e) {
      if (!old) throw e;
      console.log(`in the old page, from here on the phone does not answer as it should: ${e.message}; su: ${JSON.stringify((await sh('su 0 id; dd --help | head -1; md5sum --version')).slice(0, 300))}`);
    }
    if (old) {
      await save();
      await use('now');
      const boot = await start('the old page\'s phone in this page');
      check(!boot.prebuilt, `not the saved phone: ${JSON.stringify(boot)}`);
      // As a visitor finds it: with what the guest's cache held.
      if (await apps()) wrong.push('apps');
      if (await health('in this page') > was) wrong.push('new complaints in the kernel log');
      const [a, b] = [await sum('source'), await sum('copy')];
      const pages = await sh(`cd ${DIR} && cmp -l source copy | awk '{ p[int(($1 - 1) / 4096)] = 1 } END { for (i in p) print i }' | sort -n | tr '\\n' ' '`);
      console.log(`source ${a === want ? 'right' : 'WRONG'}, copy (pages that differ from the source: ${pages || 'none'}) ${b === want ? 'right' : b === copy ? 'as the old page read it' : `other than ${copy ? 'the old page read it' : 'its source'}`}`);
      if (a !== want) wrong.push('the source from the old page');
      // Of the 15 pages after 8 GiB the saved phone may hold two versions, and
      // which is newer is not known (ADR 0113): only those may differ.
      if (pages.split(' ').filter(Boolean).length > 15) wrong.push('the copy from the old page');
      await checkSystem('in the old page\'s phone');
      await copies(want);
      await checkSystem('after this page\'s copies');
      if (await apps()) wrong.push('apps, after the guest read its system again');
      copy = await sum('copy');
    }
    await save();
    if (hybrid) url = url.replace('&bloodsave=1', '');
    const again = await start('opened again');
    check(!again.prebuilt, `not the saved phone: ${JSON.stringify(again)}`);
    const files = async (when) => {
      const [a, b] = [await sum('source'), await sum('copy')];
      console.log(`${when}: source ${a === want ? 'right' : 'WRONG'}, copy ${b === copy ? 'as before' : 'CHANGED'}`);
      if (a !== want || b !== copy) wrong.push(`the files ${when}`);
    };
    await files('after the save');
    await checkSystem('after the save');
    if (old) {
      await health('after this page\'s save');
      await use('old');
      const back = await start('the old page again');
      console.log(`the old page, given this page's phone: ${back.prebuilt ? 'another ready-made phone' : 'A SAVED ONE'}; its status: ${await s.page.eval("document.getElementById('status')?.textContent ?? ''")}`);
      if (!back.prebuilt) wrong.push('the old page took this page\'s phone');
      await save();
      await use('now');
      check(!(await start('this page again')).prebuilt, 'the saved phone is gone');
      await files('after the old page saved its own');
    }

    if (report) console.log(`report: ${wrong.length ? wrong.join('; ') : 'nothing wrong'}`);
    else check(wrong.length === 0, `wrong: ${wrong.join('; ')}`);
    if (!report) console.log('large files and the system partitions: ok');
  } finally {
    await Promise.race([closeChrome(proc, cdp, profile), sleep(10_000)]);
    await app.close();
    rmSync(tmp, { recursive: true, force: true });
  }
});
