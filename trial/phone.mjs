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
  // Prediction (wasm32: disk positions modulo 4 GiB): what /data writes past 8 GiB of the disk lands on
  // the partition table, metadata and super; raw reads past the page cache (O_DIRECT).
  const start = Number(await sh('cat /sys/class/block/vda5/start'));
  console.log('ZONE userdata starts at sector', start, 'so 8 GiB is at /data offset', 2 ** 33 - start * 512);
  // ./t raw DEV OFFSET_MIB: 1 MiB read O_DIRECT, its hash and first bytes.
  const points = [[0, 'gpt'], [3, 'metadata+0'], [30, 'metadata+27'], [67, 'super+0'], [100, 'super+33'], [200, 'super+133'], [400, 'super+333'], [8192, '8GiB+0'], [8192 + 100, '8GiB+100'], [8192 + 200, '8GiB+200'], [8192 + 400, '8GiB+400'], [4096 + 100, '4GiB+100 (super)']];
  const look = async (when) => {
    for (const [mib, name] of points) console.log('TRACE', when, name.padEnd(18), (await sh(`su 0 /data/local/tmp/t/t raw /dev/block/vda ${mib}`)).trim());
    const parts = await sh('for i in 0 1 2 3 4 5; do echo -n "dm-$i "; su 0 dd if=/dev/block/dm-$i iflag=direct bs=1048576 2>/dev/null | md5sum | cut -c1-32; done');
    console.log(parts.trim().split('\n').map((l) => `TRACE ${when} ${l}`).join('\n'));
  };
  await look('before');
  const n = Number(process.env.VETRO_TRIAL_ROUNDS ?? 6);
  for (let k = 0; k < n; k++) {
    const out = await sh(`cd /data/local/tmp/t; ./t ${process.env.VETRO_TRIAL_MIB ?? 364} 1 ${process.env.VETRO_TRIAL_MODE ?? 0}`);
    console.log(out.replaceAll('ROUND 0', `ROUND ${k}`).trim());
    if (k === 1 || k === n - 1) await look(`round${k}`);
  }
  console.log('RESULT done');
  code = 0;
} catch (e) { console.log('FAIL', e.stack ?? e); }
await Promise.race([closeChrome(proc, cdp, profile), new Promise((ok) => setTimeout(ok, 10000))]);
process.exit(code);
