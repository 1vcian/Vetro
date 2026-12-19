#!/usr/bin/env node
// End-to-end Android virtio-snd audio test (Phase 3 / ABI 28):
// boots Android in Chrome with audio enabled (`?audio=1`), verifies the guest
// kernel exposes VirtIO SoundCard on ALSA card 0 (`pcmC0D0p`), verifies the
// page's Volume and Sound controls, streams a full 0.4 s 440 Hz stereo 48 kHz
// tone through ALSA -> virtio_snd -> VirtioSnd -> WASM -> Worker -> AudioPlayer
// without XRUN/timeout, and verifies hardware Volume Up key delivery once the
// home screen is up.
//
// Heavy (a phone in Chrome): run on the build VM through its queue:
//   tools/remote/vm-run.sh --no-artifacts functional OWNER 35 -- \
//     tools/remote/with-app.sh --build --threads \
//     node tests/web/browser-audio.mjs
// The ready-made phone of VETRO_AUDIO_PROFILE by default; VETRO_AUDIO_COLD=1
// boots cold. SKIP without Chrome unless VETRO_REQUIRE_BROWSER=1.

import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { appMounts, serve } from '../../tools/web-serve.mjs';
import { check, Fail, run } from './lib.mjs';
import { closeChrome, findChrome, launch, openPage } from './chrome.mjs';

// The published image's ready-made phones have the sound device (160cb2d, ADR 0089): a visitor's
// phone, restored. VETRO_AUDIO_COLD=1: a cold boot instead (about 17 minutes on a hosted runner).
const COLD = process.env.VETRO_AUDIO_COLD === '1';
const PROFILE = process.env.VETRO_AUDIO_PROFILE ?? 'light';
const CPUS = process.env.VETRO_AUDIO_CPUS ?? '4';
const t00 = Date.now();
const log = (s) => console.log(`[${((Date.now() - t00) / 1000).toFixed(0)} s] ${s}`);
const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));

/** Builds a 48 kHz stereo 16-bit PCM WAV with a 440 Hz sine wave (`secs` long). */
function makeToneWavBase64(secs = 0.4, rate = 48000, freq = 440) {
  const frames = Math.floor(rate * secs);
  const dataBytes = frames * 4;
  const buf = Buffer.alloc(44 + dataBytes);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20); // PCM
  buf.writeUInt16LE(2, 22); // stereo
  buf.writeUInt32LE(rate, 24);
  buf.writeUInt32LE(rate * 4, 28);
  buf.writeUInt16LE(4, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(dataBytes, 40);
  for (let i = 0; i < frames; i++) {
    const s = Math.round(Math.sin((2 * Math.PI * freq * i) / rate) * 16000);
    buf.writeInt16LE(s, 44 + i * 4);
    buf.writeInt16LE(s, 44 + i * 4 + 2);
  }
  return buf.toString('base64');
}

run(async () => {
  const chrome = findChrome();
  if (!chrome) {
    if (process.env.VETRO_REQUIRE_BROWSER === '1') throw new Fail('Chrome not found (VETRO_CHROME)');
    console.log('SKIP: Chrome not found (VETRO_CHROME)');
    return;
  }
  const srv = process.env.VETRO_APP_URL ? null : await serve({ mounts: appMounts(), port: 8080 });
  const base = srv ? `${srv.url}/app/?os=android` : process.env.VETRO_APP_URL;
  const url = `${base}&profile=${PROFILE}&cpus=${CPUS}&audio=1${COLD ? '&cold=1' : ''}`;
  const profileDir = mkdtempSync(join(tmpdir(), 'vetro-chrome-audio-'));
  const { proc, cdp } = await launch(chrome, profileDir, { webgl: true });
  try {
    log(`opening ${url}`);
    const { page } = await openPage(cdp, url);
    const ev = (e) => page.eval(e);
    // A failed adb request says why: the page's adb state (the Worker's
    // reason for a lost connection) and its last status lines.
    const sh = async (cmd) => {
      try {
        return (await ev(`window.vetroAndroid.shell(${JSON.stringify(cmd)})`)).stdout ?? '';
      } catch (e) {
        const why = await ev('JSON.stringify({ adb: window.vetroAndroid.state().adb, status: (window.vetroState.statusLog ?? []).slice(-25) })').catch((x) => `(no page state: ${x.message})`);
        log(`adb request failed: ${cmd}\n  ${e.message}\n  page: ${why}`);
        // ADR 0106: the machine's interrupts and virtio queues, the page's
        // adb client, and the guest's view without the lost connection.
        const deep = await page.eval('window.vetroDiag ? window.vetroDiag({ deep: true, probeMs: 30000 }) : null', { ms: 150_000 }).catch((x) => `(no answer: ${x.message})`);
        log(`deep diagnostics: ${JSON.stringify(deep?.worker ?? deep, null, 1)}`);
        // The guest's side, once the page has connected again (it does by itself).
        try {
          await page.waitFor('adb again', () => ev("window.vetroAndroid.state().adb.state === 'ready'").catch(() => false), 180_000);
          const r = await ev(`window.vetroAndroid.shell(${JSON.stringify('logcat -d -b all -v uptime | grep -iE "adbd|transport|vetro" | tail -n 60; ps -A -o PID,PPID,S,NAME | grep -E "vetro|adbd"; cat /proc/uptime')})`);
          log(`after reconnecting, the guest:\n${r.stdout}${r.stderr}`);
        } catch (x) {
          log(`no second look at the guest: ${x.message}`);
        }
        throw e;
      }
    };
    const until = (what, expr, ms) => page.waitFor(what, () => ev(expr).catch(() => null), ms);

    await until('adb', "window.vetroAndroid?.state().adb.state === 'ready'", 25 * 60_000);
    log('adb ready');

    // Verify bootconfig + ALSA card 0 is VirtIO SoundCard.
    const ignoreOut = (await sh('getprop ro.boot.audio.tinyalsa.ignore_output')).trim();
    log(`ro.boot.audio.tinyalsa.ignore_output = ${JSON.stringify(ignoreOut)}`);
    const cards = (await sh('cat /proc/asound/cards 2>/dev/null || true')).trim();
    log(`/proc/asound/cards:\n${cards || '(empty)'}`);
    const card0Line = cards.split('\n')[0] ?? '';
    check(/^\s*0\b.*virtio/i.test(card0Line), `ALSA card 0 is virtio-snd (${card0Line.trim()})`);

    // Verify Sound / Mute button and Volume buttons in the page UI.
    const uiBefore = await ev(`(() => ({
      volHidden: document.getElementById('vol')?.hidden ?? true,
      muteHidden: document.getElementById('mute')?.hidden ?? true,
      mutePressed: document.getElementById('mute')?.getAttribute('aria-pressed'),
      audio: window.vetroState?.audio ?? null,
    }))()`);
    log(`UI before: ${JSON.stringify(uiBefore)}`);
    check(!uiBefore.volHidden, 'volume controls visible');
    check(!uiBefore.muteHidden, 'sound/mute toggle visible');
    check(uiBefore.audio?.enabled === true, 'vetroState.audio.enabled === true');

    // Toggle Mute on and back off.
    await ev("document.getElementById('mute').click()");
    const mutedOn = await ev("({ pressed: document.getElementById('mute').getAttribute('aria-pressed'), muted: window.vetroState?.audio?.muted })");
    check(mutedOn.pressed === 'true' && mutedOn.muted === true, `mute toggles on (${JSON.stringify(mutedOn)})`);
    await ev("document.getElementById('mute').click()");
    const mutedOff = await ev("({ pressed: document.getElementById('mute').getAttribute('aria-pressed'), muted: window.vetroState?.audio?.muted })");
    check(mutedOff.pressed === 'false' && mutedOff.muted === false, `mute toggles off (${JSON.stringify(mutedOff)})`);

    // 1. Stream a full 0.4 s (19,200 frames) 440 Hz stereo 48 kHz WAV through ALSA card 0 device 0.
    const tinyplay = (await sh('which tinyplay || ls /vendor/bin/tinyplay /system/bin/tinyplay 2>/dev/null | head -n 1 || true')).trim();
    log(`tinyplay: ${tinyplay || '(not present)'}`);
    check(!!tinyplay, 'tinyplay available on guest');
    const wavB64 = makeToneWavBase64(0.4, 48000, 440);
    await sh('rm -f /data/local/tmp/tone.b64 /data/local/tmp/tone.wav');
    for (let i = 0; i < wavB64.length; i += 16000) {
      await sh(`printf '%s' '${wavB64.slice(i, i + 16000)}' >> /data/local/tmp/tone.b64`);
    }
    const playOut = (await sh(`base64 -d /data/local/tmp/tone.b64 > /data/local/tmp/tone.wav && su 0 ${tinyplay} /data/local/tmp/tone.wav -D 0 -d 0 2>&1`)).trim();
    log(`tinyplay output:\n${playOut || '(ok)'}`);
    await sleep(1500);
    const afterDirect = await ev('window.vetroState?.audio ?? null');
    log(`audio state after direct ALSA tinyplay: ${JSON.stringify(afterDirect)}`);
    if (/Error playing sample/i.test(playOut)) {
      log(`dmesg snd:\n${(await sh('dmesg | grep -iE "snd|alsa|virtio" | tail -n 25 || true')).trim()}`);
    }
    check(!/Error playing sample/i.test(playOut), `tinyplay streamed without error (${playOut.split('\n')[0]})`);
    check((afterDirect?.receivedFrames ?? 0) >= 16000, `streamed full multi-period WAV (${afterDirect?.receivedFrames ?? 0} >= 16000 frames)`);
    check((afterDirect?.nonZeroFrames ?? 0) >= 15000, `non-silent PCM frames (${afterDirect?.nonZeroFrames ?? 0}, peak=${afterDirect?.peakSample ?? 0})`);
    check((afterDirect?.peakSample ?? 0) > 0.4, `accurate peak amplitude (${afterDirect?.peakSample ?? 0})`);
    check((afterDirect?.sampleRate ?? 0) === 48000, `48000 Hz sample rate (${afterDirect?.sampleRate ?? 0})`);

    // 2. Wait for Launcher3 / home screen so InputDispatcher & AudioService are active, then test #vol-up.
    let focus = '';
    for (let i = 0; i < 60; i++) {
      const bc = (await sh('getprop sys.boot_completed')).trim();
      focus = (await sh('dumpsys window displays | grep -m1 mCurrentFocus || true')).trim();
      if (bc === '1' && /Launcher|Home|Activity/i.test(focus)) break;
      await sleep(5000);
    }
    log(`ready for volume test: focus=${focus || '(none)'}`);

    // What a visitor sees: the music volume goes up. With nothing playing, Android's AudioService
    // takes the first press only to show its volume panel (VolumeController.suppressAdjustment:
    // the default stream, the panel not yet visible); the presses after it raise the volume. A
    // guest that is behind the real clock (a cold boot still busy) handles the presses seconds
    // late: on a hosted runner the first press reached SystemUI 10 s after the click (phone-tests
    // run 50423421678, cold). So: press, then wait for the volume, up to PRESSES times. (`cmd
    // media_session volume --set` is refused to the shell, uid 2000: SecurityException
    // AUDIO_MEDIA_VOLUME; the volume is read, not set.)
    // After a cold boot the guest stays busy (on a hosted runner about a sixth of real time for
    // minutes): SystemUI then showed the panel 16 s of guest time after the press, every press
    // arrived with the panel hidden and AudioService swallowed all four (run 50428748534:
    // four ADJUST_RAISE with FLAG_SHOW_UI in its volume log, music 5 -> 5). A person pressing then
    // sees the same until the phone settles; the test waits for the guest to keep up with the
    // real clock first (at least 0.8 of it over 10 s, at most 15 minutes).
    if (COLD) {
      const guestSecs = () => ev('window.vetroState?.stats?.guestSecs ?? null');
      const t = Date.now();
      let ratio = 0;
      while (Date.now() - t < 15 * 60_000) {
        const g0 = await guestSecs();
        const r0 = Date.now();
        await sleep(10_000);
        const g1 = await guestSecs();
        ratio = g0 !== null && g1 !== null ? (g1 - g0) / ((Date.now() - r0) / 1000) : 0;
        if (ratio >= 0.8) break;
      }
      log(`the guest keeps up with the real clock (${ratio.toFixed(2)}) after ${((Date.now() - t) / 1000).toFixed(0)} s`);
    }
    await sh('logcat -c');
    const getVol = async (s) => {
      const out = await sh(`cmd media_session volume --stream ${s} --get 2>&1 || true`);
      const m = out.match(/volume is (\d+)/);
      return m ? Number(m[1]) : null;
    };
    const max = Number((await sh('cmd media_session volume --stream 3 --get 2>&1 | grep -o "range \\[[0-9]*\\.\\.[0-9]*\\]" || true')).match(/\.\.(\d+)/)?.[1] ?? 0) || null;
    const v3Before = await getVol(3);
    check(v3Before !== null, `music volume read (${v3Before}, range up to ${max})`);
    check(max === null || v3Before < max, `music volume below its maximum before the test (${v3Before} of ${max})`);
    const PRESSES = 4;
    let v3After = v3Before;
    let presses = 0;
    const tPress = Date.now();
    // The panel stays up 3 s of guest time: the next press goes as soon as it is seen.
    const shownDialogs = async () => Number((await sh('logcat -d | grep -c "vol.Events: writeEvent show_dialog" || true')).trim()) || 0;
    while (presses < PRESSES && v3After <= v3Before) {
      const dialogs = await shownDialogs();
      await ev("document.getElementById('vol-up').click()");
      presses++;
      const t = Date.now();
      while (Date.now() - t < 30_000) {
        await sleep(500);
        v3After = (await getVol(3)) ?? v3After;
        if (v3After > v3Before || (await shownDialogs()) > dialogs) break;
      }
    }
    // A last press may still be on its way: the volume read once more after a moment.
    if (!(v3After > v3Before)) {
      await sleep(5000);
      v3After = (await getVol(3)) ?? v3After;
    }
    const volLog = (await sh('logcat -d | grep -iE "KEYCODE_VOLUME_UP|VolumeDialogImpl|vol\\.Events" | tail -n 20 || true')).trim();
    log(`volume stream3: ${v3Before}->${v3After} after ${presses} press(es), ${((Date.now() - tPress) / 1000).toFixed(0)} s\nvol logcat:\n${volLog || '(none)'}`);
    if (!(v3After > v3Before)) {
      const audioDump = (await sh('getprop ro.boot.hardware.sku; dumpsys audio 2>&1 | grep -iE "adjust|suppress|visible|VolumeController|FixedVolume|SingleVolume|STREAM_MUSIC|streamVolume|Current:|volume" | head -n 120')).trim();
      log(`dumpsys audio (diagnosis):\n${audioDump}`);
    }
    check(v3After > v3Before, `#vol-up raised the music volume (${v3Before}->${v3After} in ${presses} press(es))`);
    log('PASS: end-to-end Android virtio-snd audio verified');
  } finally {
    await closeChrome(proc, cdp, profileDir);
    await srv?.close();
  }
});
