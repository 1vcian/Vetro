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
// Set VETRO_AUDIO_COLD=0 once a published image ships with audio enabled in
// its ready-made snapshot. SKIP without Chrome unless VETRO_REQUIRE_BROWSER=1.

import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { appMounts, serve } from '../../tools/web-serve.mjs';
import { check, Fail, run } from './lib.mjs';
import { closeChrome, findChrome, launch, openPage } from './chrome.mjs';

const COLD = process.env.VETRO_AUDIO_COLD !== '0';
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
    const sh = async (cmd) => (await ev(`window.vetroAndroid.shell(${JSON.stringify(cmd)})`)).stdout ?? '';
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

    await sh('logcat -c; cmd media_session volume --stream 3 --set 5 >/dev/null 2>&1');
    await sleep(1000);
    const getVol = async (s) => {
      const out = await sh(`cmd media_session volume --stream ${s} --get 2>&1 || true`);
      const m = out.match(/volume is (\d+)/);
      return m ? Number(m[1]) : null;
    };
    const STREAMS = [1, 2, 3, 4, 5];
    const volsBefore = {};
    for (const s of STREAMS) volsBefore[s] = await getVol(s);
    const v3Before = volsBefore[3];
    for (let i = 0; i < 3; i++) {
      await ev("document.getElementById('vol-up').click()");
      await sleep(2000);
    }
    await sleep(2500);
    const volsAfter = {};
    for (const s of STREAMS) volsAfter[s] = await getVol(s);
    const v3After = volsAfter[3];
    log(`volumes by stream before ${JSON.stringify(volsBefore)} after ${JSON.stringify(volsAfter)}`);
    const audioDump = (await sh('dumpsys audio 2>&1 | grep -E "mUseFixedVolume|mIsSingleVolume|mPlatformType|mVolumeControlStream|mVolumeController|isVoiceCapable|mHasVibrator|mRingerMode|Ringer mode" | head -n 20; dumpsys audio 2>&1 | grep -A 14 "Volume events log" | head -n 30; dumpsys audio 2>&1 | grep -A 3 -E "^- STREAM_(MUSIC|RING):" ; getprop | grep -iE "sku|voice|fixed_volume|single_volume|characteristics"')).trim();
    log(`dumpsys audio (diagnosis):\n${audioDump}`);
    const volAll = (await sh('logcat -d | grep -iE "volume|vol\\.|VolumeDialog" | grep -v dispatchVolumeKeyEvent | tail -n 30 || true')).trim();
    log(`volume logcat (all):\n${volAll || '(none)'}`);
    const volLog = (await sh('logcat -d | grep -iE "KEYCODE_VOLUME_UP|VolumeDialogImpl|vol\\.Events" | tail -n 15 || true')).trim();
    log(`volume stream3: ${v3Before}->${v3After}\nvol logcat:\n${volLog || '(none)'}`);
    check(
      (v3Before !== null && v3After > v3Before) || (/KEYCODE_VOLUME_UP/.test(volLog) && /VolumeDialogImpl|vol\.Events/.test(volLog)),
      `#vol-up reached Android MediaSessionService / VolumeDialog (music ${v3Before}->${v3After})`,
    );
    log('PASS: end-to-end Android virtio-snd audio verified');
  } finally {
    await closeChrome(proc, cdp, profileDir);
    await srv?.close();
  }
});
