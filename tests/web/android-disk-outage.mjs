#!/usr/bin/env node
// What a restored phone does when the network goes away while it reads its
// disk on demand (ADR 0099, amendment "Disk reads that wait"). The image is
// read through a local proxy of the bucket that can go offline (every
// request's connection closed at once: the fetch fails at once) or quiet
// (requests accepted and never answered) for a while, during an app start
// and the read of a file the phone has not read yet. Then the network comes
// back and the test records what Android did: the kernel log's I/O, ext4,
// erofs or dm-verity lines, a read-only remount, crashes, system_server
// restarts, and whether the phone still answers and opens an app.
//
// A probe as much as a test. VETRO_OUTAGE=<offline|quiet>:<seconds> picks
// the case. VETRO_OUTAGE_EXPECT says what must hold:
//   `report` (the default): nothing; the observations are printed;
//   `waits`: no guest I/O error, the shell's read completes, the phone
//   opens an app after the network is back, and the page said it was
//   waiting for the network and then that it resumed.
//
// Heavy (a phone in Chrome): .github/workflows/phone-tests.yml
// (`outage-*`), VETRO_APP_URL and VETRO_ANDROID_MANIFEST from it.
//   VETRO_OUTAGE=offline:60 node tests/web/android-disk-outage.mjs
// SKIP without Chrome unless VETRO_REQUIRE_BROWSER=1.

import { mkdtempSync } from 'node:fs';
import { createServer } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { check, Fail, run } from './lib.mjs';
import { closeChrome, findChrome, launch, openPage } from './chrome.mjs';

const [MODE, SECS] = (process.env.VETRO_OUTAGE ?? 'offline:60').split(':');
const OUTAGE_MS = Number(SECS) * 1000;
const EXPECT = process.env.VETRO_OUTAGE_EXPECT ?? 'report';
const PROFILE = process.env.VETRO_OUTAGE_PROFILE ?? 'phone-light';
const t00 = Date.now();
const log = (s) => console.log(`[${((Date.now() - t00) / 1000).toFixed(0)} s] ${s}`);
const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));

/**
 * A proxy of `origin` (https) on 127.0.0.1 with CORS for the page. `mode`:
 * 'ok', 'offline' (the connection closed at once), 'quiet' (no answer).
 * `seen`: the requests that met an outage, { t, mode, range }.
 */
async function proxy(origin) {
  const state = { mode: 'ok', seen: [], served: 0 };
  const cors = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-expose-headers': 'Content-Range, Content-Length, ETag, Last-Modified', 'cross-origin-resource-policy': 'cross-origin' };
  const srv = createServer((req, res) => {
    if (req.method === 'OPTIONS') return res.writeHead(204, cors).end();
    if (state.mode !== 'ok') {
      state.seen.push({ t: Date.now(), mode: state.mode, range: req.headers.range ?? null, path: req.url.split('/').at(-1) });
      if (state.mode === 'offline') return req.socket.destroy();
      return; // quiet: never answered
    }
    state.served++;
    const up = httpsRequest(new URL(req.url, origin), { method: req.method, headers: req.headers.range ? { range: req.headers.range } : {} }, (r) => {
      const h = { ...cors };
      for (const k of ['content-type', 'content-length', 'content-range', 'etag', 'last-modified', 'accept-ranges']) if (r.headers[k]) h[k] = r.headers[k];
      res.writeHead(r.statusCode, h);
      r.pipe(res);
    });
    up.on('error', () => req.socket.destroy());
    up.end();
  });
  await new Promise((ok) => srv.listen(0, '127.0.0.1', ok));
  return { state, url: `http://127.0.0.1:${srv.address().port}`, close: () => srv.close() };
}

run(async () => {
  const chrome = findChrome();
  if (!chrome) {
    if (process.env.VETRO_REQUIRE_BROWSER === '1') throw new Fail('Chrome not found (VETRO_CHROME)');
    console.log('SKIP: Chrome not found (VETRO_CHROME)');
    return;
  }
  if (!process.env.VETRO_APP_URL || !process.env.VETRO_ANDROID_MANIFEST) throw new Fail('VETRO_APP_URL and VETRO_ANDROID_MANIFEST (phone-tests.yml) are needed');
  check(['offline', 'quiet'].includes(MODE) && OUTAGE_MS > 0, `VETRO_OUTAGE=${process.env.VETRO_OUTAGE}: <offline|quiet>:<seconds>`);
  const real = new URL(process.env.VETRO_ANDROID_MANIFEST);
  const px = await proxy(real.origin);
  const manifest = `${px.url}${real.pathname}`;
  const profile = mkdtempSync(join(tmpdir(), 'vetro-chrome-outage-'));
  const { proc, cdp } = await launch(chrome, profile, { webgl: true });
  try {
    const { page } = await openPage(cdp, `${process.env.VETRO_APP_URL}&cpus=1&profile=${PROFILE}&manifest=${encodeURIComponent(manifest)}`);
    const ev = (e, ms) => page.eval(e, ms ? { ms } : undefined);
    const sh = async (cmd, ms = 300_000) => (await ev(`window.vetroAndroid.shell(${JSON.stringify(cmd)})`, ms))?.stdout ?? '';
    const until = (what, expr, ms) => page.waitFor(what, () => ev(expr).catch(() => null), ms);
    const boot = await until('the restore', 'window.vetroState?.boot ?? null', 20 * 60_000);
    log(`restored (${boot.mode}) through the proxy (${px.state.served} requests)`);
    await until('adb', "window.vetroAndroid?.state().adb.state === 'ready'", 10 * 60_000);
    await sleep(30_000);
    // A file the phone has not read: the largest in /system/app or /product/app.
    const files = (await sh("ls -S /product/app/*/*.apk /system/app/*/*.apk /system_ext/app/*/*.apk 2>/dev/null | head -n 12")).trim().split('\n').filter(Boolean);
    // An app with a launcher activity the phone has not opened (not Settings, not the launcher).
    const apps = (await sh("cmd package query-activities --brief -a android.intent.action.MAIN -c android.intent.category.LAUNCHER 2>/dev/null | grep / | grep -vE 'settings|launcher|quickstep|Launcher' | head -n 3")).trim().split('\n').filter(Boolean);
    const file = files[1] ?? files[0];
    const app = apps.find((a) => /deskclock|calculator|calendar|contacts|gallery|camera/i.test(a)) ?? apps[0] ?? 'com.android.settings/.Settings';
    const ss0 = (await sh('pidof system_server')).trim();
    const dmesg0 = Number((await sh('dmesg | wc -l')).trim());
    const st0 = (await ev('window.vetroState?.stats?.feeder ?? null')) ?? {};
    log(`case ${MODE} for ${OUTAGE_MS / 1000} s; reading ${file} (${(await sh(`stat -c %s ${file}`)).trim()} bytes) and starting ${app}; system_server ${ss0}`);
    // The outage: the shell's work started just after it begins.
    px.state.mode = MODE;
    const t0 = Date.now();
    const notes = [];
    const watch = setInterval(async () => {
      const p = await ev("({ p: window.vetroState?.progress ?? '', n: window.vetroState?.progressNote ?? '', s: document.getElementById('status')?.textContent ?? '' })", 10_000).catch(() => null);
      if (p && !notes.some((x) => x.s === p.s && x.n === p.n)) notes.push({ t: Math.round((Date.now() - t0) / 1000), ...p });
    }, 2000);
    const work = sh(`am start -W -n ${app} 2>&1 | grep -E 'Status|Error|Exception' | head -n 2; cat ${file} > /dev/null; echo cat=$?`, 15 * 60_000)
      .then((out) => ({ out, at: Date.now() - t0 }), (e) => ({ error: String(e.message ?? e), at: Date.now() - t0 }));
    // A save asked for halfway through the outage (the page's Save button):
    // it is taken between two slices, so with a read waiting it waits too.
    const saves0 = (await ev('window.vetroState?.snapshots?.length ?? 0')) ?? 0;
    await Promise.race([sleep(OUTAGE_MS / 2), work]);
    await ev("document.getElementById('save')?.click()", 10_000).catch(() => {});
    const savesMid = async () => (await ev('window.vetroState?.snapshots?.length ?? 0', 10_000).catch(() => null)) ?? 0;
    await Promise.race([sleep(Math.max(0, OUTAGE_MS - 3000 - (Date.now() - t0))), work]);
    const savesDuring = (await savesMid()) - saves0;
    const early = await Promise.race([work, sleep(0).then(() => null)]);
    await sleep(Math.max(0, OUTAGE_MS - (Date.now() - t0)));
    px.state.mode = 'ok';
    log(`network back after ${((Date.now() - t0) / 1000).toFixed(0)} s; ${px.state.seen.length} requests met the outage` +
      (px.state.seen.length ? ` (first at +${((px.state.seen[0].t - t0) / 1000).toFixed(1)} s, last at +${((px.state.seen.at(-1).t - t0) / 1000).toFixed(1)} s)` : ''));
    log(`the shell's work ${early ? `had ended during the outage, at +${(early.at / 1000).toFixed(1)} s` : 'was still waiting when the network came back'}`);
    const done = await work;
    clearInterval(watch);
    log(`the shell's work: ${done.error ? `failed: ${done.error}` : JSON.stringify(done.out.trim())} at +${(done.at / 1000).toFixed(1)} s`);
    const st1 = (await ev('window.vetroState?.stats?.feeder ?? null')) ?? {};
    log(`feeder: failed ${st0.failed ?? 0} -> ${st1.failed ?? 0}, fromSource ${st0.fromSource ?? 0} -> ${st1.fromSource ?? 0}`);
    const kernel = (await sh(`dmesg | tail -n +${dmesg0 + 1} | grep -iE 'I/O error|EXT4-fs|erofs|verity|remount|Buffer I/O|blk_update|SQUASHFS|f2fs|panic|Oops' | head -n 40`)).trim();
    log(`kernel log after the outage:\n${kernel || '(no I/O, filesystem or panic lines)'}`);
    const mounts = (await sh("mount | grep -E ' on (/|/system|/system_ext|/product|/vendor|/data) ' | sed 's/(.*//'; mount | grep -E ' on (/|/system|/system_ext|/product|/vendor|/data) ' | grep -c '(ro'")).trim();
    log(`mounts:\n${mounts}`);
    const ss1 = (await sh('pidof system_server')).trim();
    const crash = (await sh("logcat -b crash -d | grep -E 'FATAL EXCEPTION|Process:|Exception' | head -n 12")).trim();
    log(`system_server ${ss0} -> ${ss1}${ss0 === ss1 ? ' (same process)' : ' (restarted)'}; crash buffer:\n${crash || '(empty)'}`);
    // Usable afterwards: a shell, an app opened, the focus on it.
    const saved = await page.waitFor('the save asked during the outage', async () => ((await savesMid()) > saves0 ? true : null), 300_000).then(() => true, () => false);
    log(`the save asked halfway: ${savesDuring} taken during the outage, ${saved ? 'taken' : 'not taken'} by now`);
    const after = (await sh('am start -W -n com.android.settings/.Settings 2>&1 | grep -E "Status|Error"; sleep 5; dumpsys window | grep -m1 mCurrentFocus', 300_000)).trim();
    log(`after: ${after}`);
    log(`the page during the outage:\n${notes.map((x) => `+${x.t} s: ${x.p}${x.n ? ` [${x.n}]` : ''} | status: ${x.s}`).join('\n')}`);
    console.log(`outage ${MODE} ${OUTAGE_MS / 1000} s: ${kernel ? 'kernel errors' : 'no kernel errors'}, work ${done.error ? 'failed' : 'ended'}, system_server ${ss0 === ss1 ? 'kept' : 'restarted'}, settings ${/Settings/.test(after) ? 'opens' : 'does not open'}`);
    if (EXPECT === 'waits') {
      check(!/I\/O error|EXT4-fs error|erofs.*error|Buffer I\/O/i.test(kernel), `the guest saw an I/O error:\n${kernel}`);
      check(!done.error && /cat=0/.test(done.out) && !/Error|Exception/.test(done.out), `the shell's work (an app started, a file read): ${JSON.stringify(done)}`);
      check(savesDuring === 0 && saved, `the save asked while the phone waited: ${savesDuring} during the outage, taken after it: ${saved}`);
      check(ss0 === ss1 && /Settings/.test(after), `the phone after the outage: system_server ${ss0} -> ${ss1}, ${after}`);
      check(notes.some((x) => /waiting for the network/i.test(`${x.p} ${x.n}`)), `the page never said it waited for the network:\n${JSON.stringify(notes)}`);
      // The status log (every line, not a sample) and the note under the progress line.
      const said = `${(await ev('(window.vetroState?.statusLog ?? []).join("\\n")')) ?? ''}\n${notes.map((x) => `${x.s} ${x.n}`).join('\n')}`;
      check(/the phone resumed: the network is back/.test(said) && notes.some((x) => /The network is back: the phone resumed/.test(x.n)), `the page never said the phone resumed:\n${said.slice(-3000)}`);
    }
  } finally {
    await closeChrome(proc, cdp, profile);
    px.close();
  }
});
