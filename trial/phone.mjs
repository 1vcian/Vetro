// Trial: the copy test as a program on the phone in Chrome. VETRO_TRIAL_QUERY: more page parameters.
import { readFileSync, mkdtempSync } from 'node:fs';
import { gzipSync } from 'node:zlib';
import { join } from 'node:path';
import { appMounts, serve } from '../tools/web-serve.mjs';
import { closeChrome, findChrome, launch, openPage } from '../tests/web/chrome.mjs';
import { DEFAULT_MANIFEST } from '../web/node/android.mjs';
const srv = await serve({ mounts: appMounts(), port: 8080 });
const url = `${srv.url}/app/?os=android&demo=1&manifest=${encodeURIComponent(DEFAULT_MANIFEST)}${process.env.VETRO_TRIAL_QUERY ?? ''}`;
const profile = mkdtempSync(join(process.env.RUNNER_TEMP, 'chrome-'));
const { proc, cdp } = await launch(findChrome(), profile, { webgl: true });
let code = 1;
try {
  const { page } = await openPage(cdp, url);
  await page.waitFor('restore', async () => (await page.state())?.boot, 15 * 60_000);
  await page.waitFor('adb', async () => (await page.eval('window.vetroAndroid.state()')).adb.state === 'ready', 15 * 60_000);
  await page.waitFor('cores', async () => (await page.state()).stats?.coresOnline, 5 * 60_000);
  const sh = async (cmd) => { const r = await page.eval(`window.vetroAndroid.shell(${JSON.stringify(cmd)})`); return (r.stdout ?? '') + (r.stderr ?? ''); };
  const b64 = gzipSync(readFileSync(process.env.VETRO_TRIAL_BIN)).toString('base64');
  await sh('mkdir -p /data/local/tmp/t; rm -f /data/local/tmp/t/*');
  for (let i = 0; i < b64.length; i += 24000) await sh(`echo -n ${b64.slice(i, i + 24000)} >> /data/local/tmp/t/b`);
  console.log(await sh('cd /data/local/tmp/t; base64 -d b | gzip -d > t; chmod 755 t; ls -l; cat /proc/meminfo | head -5; mount | grep " /data "; getprop ro.build.type'));
  console.log('CORES', JSON.stringify((await page.state()).stats?.coresOnline));
  const su = async (cmd) => sh(`su 0 sh -c ${JSON.stringify(cmd).replaceAll('$', '\\$')}`);
  console.log(await sh('su 0 id; su 0 dmesg | grep -iE "f2fs|blk|vda|I/O|error|dm-" | tail -n 60; su 0 ls -l /dev/block/by-name /dev/block/mapper; ls /sys/class/block; cat /sys/class/block/vda5/start /sys/class/block/vda5/size; cat /sys/class/block/vda/size; su 0 dmctl table userdata; su 0 ls /sys/kernel/tracing/events/block /sys/kernel/tracing/events/f2fs'));
  const start = Number(await sh('cat /sys/class/block/vda5/start'));
  const lo = start + 1959944 - 512, hi = start + 1960008 + 512;
  console.log(`ZONE start ${start} lo ${lo} hi ${hi}`);
  const T = '/sys/kernel/tracing';
  console.log(await sh(`su 0 sh -c 'cd ${T}; echo 0 > tracing_on; echo > trace; echo 8192 > buffer_size_kb; for e in block_bio_queue block_rq_issue block_rq_complete block_bio_remap; do echo "sector >= ${lo} && sector <= ${hi}" > events/block/$e/filter; echo 1 > events/block/$e/enable; done; echo 1 > tracing_on; cat set_event'`));
  const raw = (w) => sh(`su 0 sh -c 'dd if=/dev/block/vda5 iflag=direct bs=4096 skip=${1003491328 / 4096 - 8} count=32 2>/dev/null > /data/local/tmp/t/raw; chmod 666 /data/local/tmp/t/raw'; cd /data/local/tmp/t; for i in $(seq 0 31); do echo -n "${w} $i "; dd if=raw bs=4096 skip=$i count=1 2>/dev/null | md5sum | cut -c1-12; done | tr '\n' ';'; echo`);
  console.log('TRACE', await raw('start'));
  const n = Number(process.env.VETRO_TRIAL_ROUNDS ?? 6);
  for (let k = 0; k < n; k++) {
    const out = await sh(`cd /data/local/tmp/t; ./t ${process.env.VETRO_TRIAL_MIB ?? 364} 1 ${process.env.VETRO_TRIAL_MODE ?? 0}`);
    console.log(out.replaceAll('ROUND 0', `ROUND ${k}`).trim());
    console.log('TRACE', await raw(`round${k}`));
    console.log((await sh(`su 0 sh -c 'cat ${T}/trace | grep -v "^#" | cut -c1-150 | tail -n 150; echo > ${T}/trace'`)).split('\n').map((l) => `TRACE ${l}`).join('\n'));
  }
  console.log(await sh('su 0 dmesg | grep -iE "f2fs|blk|vda|I/O|error" | tail -n 40'));
  console.log('RESULT done');
  code = 0;
} catch (e) { console.log('FAIL', e.stack ?? e); }
await Promise.race([closeChrome(proc, cdp, profile), new Promise((ok) => setTimeout(ok, 10000))]);
process.exit(code);
