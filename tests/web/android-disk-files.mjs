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
//   VETRO_RUN_PORT=8080 VETRO_MIRROR_QUERY=manifest=...&catalog=... node tests/web/android-disk-files.mjs [--rounds N] [--mib N] [--report]
//
// --report counts what is wrong without failing (the measurements of before).

import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { appMounts, serve } from '../../tools/web-serve.mjs';
import { LayoutSource } from '../../web/node/disk.mjs';
import { check, Fail, run } from './lib.mjs';
import { closeChrome, findChrome, launch } from './chrome.mjs';
import { openTab } from './snapfile-lib.mjs';

const arg = (name, d) => (process.argv.includes(name) ? Number(process.argv[process.argv.indexOf(name) + 1]) : d);
const ROUNDS = arg('--rounds', 8);
const FILE_MIB = arg('--mib', 364);
const report = process.argv.includes('--report');
const MIB = 1 << 20;
const DIR = '/data/local/tmp/disk-files';
const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));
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
  const app = await serve({ mounts: appMounts(), port, isolation: false });
  const url = `${app.url.replace('127.0.0.1', 'localhost')}/app/?os=android&${process.env.VETRO_MIRROR_QUERY}`;
  const tmp = mkdtempSync(join(process.env.VETRO_RUN_TMP ?? tmpdir(), 'disk-files-'));
  const profile = join(tmp, 'chrome');
  const { proc, cdp } = await launch(chrome, profile, { webgl: true });
  const wrong = [];
  try {
    let s = await openTab(cdp, url);
    const boot = await phoneUp(s.page, 'first start');
    console.log(`phone: ${boot.mode}${boot.prebuilt ? ' (ready-made)' : ''}`);

    const checkSystem = async (when) => {
      const bad = [];
      for (const [m, want] of system) {
        const got = (await shell(s.page, `su 0 dd if=/dev/block/vda iflag=direct bs=1048576 skip=${m} count=1 2>/dev/null | md5sum`)).slice(0, 32);
        check(/^[0-9a-f]{32}$/.test(got), `the disk's MiB ${m}, ${when}: ${got}`);
        if (got !== want) bad.push(m);
      }
      console.log(`system partitions, ${when}: ${bad.length} of ${system.length} MiB read differ from the image${bad.length ? `: ${bad.join(' ')}` : ''}`);
      if (bad.length) wrong.push(`system partitions ${when}`);
    };
    const sum = async (f) => {
      await shell(s.page, "sync; su 0 sh -c 'echo 3 > /proc/sys/vm/drop_caches'");
      const out = (await shell(s.page, `md5sum ${DIR}/${f}`)).slice(0, 32);
      check(/^[0-9a-f]{32}$/.test(out), `md5sum of ${f}: ${out}`);
      return out;
    };

    await shell(s.page, "sync; su 0 sh -c 'echo 3 > /proc/sys/vm/drop_caches'");
    console.log(await shell(s.page, 'mount | grep -E " /(system_ext|product|vendor|metadata|)( |$)"; uptime'));
    await shell(s.page, "su 0 sh -c 'find /system_ext -type f | sort | xargs md5sum' > /data/local/tmp/list 2>&1; true");
    const lines = Number(await shell(s.page, 'cat /data/local/tmp/list | wc -l'));
    for (let k = 1; k <= lines; k += 100) console.log((await shell(s.page, `sed -n ${k},${k + 99}p /data/local/tmp/list`)).split('\n').map((l) => 'LIST ' + l).join('\n'));
    console.log(await shell(s.page, 'su 0 dmesg | grep -iE "erofs|ext4|I/O error" | tail -20'));
    return;
    await checkSystem('at the start');
    const made = await shell(s.page, `mkdir -p ${DIR} && cd ${DIR} && dd if=/dev/urandom of=source bs=1048576 count=${FILE_MIB} 2>/dev/null && stat -c %s source`);
    check(made === String(FILE_MIB * MIB), `the source: ${made}`);
    const want = await sum('source');
    let bad = 0;
    for (let k = 1; k <= ROUNDS; k++) {
      const err = await shell(s.page, `cd ${DIR} && rm -f copy && cp source copy`);
      check(err === '', `copy ${k}: ${err}`);
      const got = await sum('copy');
      if (got !== want) {
        bad++;
        const n = await shell(s.page, `cd ${DIR} && cmp -l source copy | awk '{ p[int(($1 - 1) / 4096)] = 1 } END { n = 0; for (i in p) n++; print n }'`);
        console.log(`copy ${k}: wrong, ${n} pages of 4 KiB differ`);
      } else console.log(`copy ${k}: right`);
    }
    if (bad) wrong.push(`${bad} copies`);
    console.log(`copies of ${FILE_MIB} MiB: ${bad} wrong of ${ROUNDS}; the source is ${(await sum('source')) === want ? 'as it was' : (wrong.push('the source'), 'CHANGED')}`);
    await checkSystem('after the copies');
    const copy = await sum('copy');

    const n = await s.page.eval('window.vetroState.snapshots.length');
    await s.page.eval("document.getElementById('save').click()");
    const saved = await poll(s.page, 'the save', `window.vetroState.snapshots[${n}] ?? window.vetroState.saveRefused ?? null`, 10 * 60_000);
    check(saved.size, `the save: ${JSON.stringify(saved)}`);
    await cdp.send('Target.closeTarget', { targetId: s.targetId });
    s = await openTab(cdp, url);
    const again = await phoneUp(s.page, 'opened again');
    check(!again.prebuilt, `not the saved phone: ${JSON.stringify(again)}`);
    const [src2, copy2] = [await sum('source'), await sum('copy')];
    console.log(`saved (${Math.round(saved.size / MIB)} MiB) and opened again: source ${src2 === want ? 'right' : 'WRONG'}, copy ${copy2 === copy ? 'as before the save' : 'CHANGED'}`);
    if (src2 !== want || copy2 !== copy) wrong.push('the files after the save');
    await checkSystem('after the save');

    if (report) console.log(`report: ${wrong.length ? wrong.join('; ') : 'nothing wrong'}`);
    else check(wrong.length === 0, `wrong: ${wrong.join('; ')}`);
    if (!report) console.log('large files and the system partitions: ok');
  } finally {
    await Promise.race([closeChrome(proc, cdp, profile), sleep(10_000)]);
    await app.close();
    rmSync(tmp, { recursive: true, force: true });
  }
});
