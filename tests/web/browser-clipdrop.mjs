#!/usr/bin/env node
// The clipboard both ways and any file dropped on the phone (ADR 0098), on
// the ready-made phone in Chrome (phone-light by default). In order:
//
//   probe     what the image offers for the clipboard from a shell (`cmd -l`,
//             `cmd clipboard`): printed for the ADR, not a criterion.
//   paste     the computer's clipboard (Chrome's, set with
//             navigator.clipboard.writeText) pasted with Ctrl+V on the
//             focused screen: the browser's paste event reaches the page,
//             which sets Android's clipboard and presses Ctrl+V in the guest.
//             Checked: the guest's clipboard holds exactly the text (read
//             back with the helper), and a focused text field in the guest
//             (Settings' search) shows it (uiautomator).
//   copy      text copied inside the phone (Ctrl+A, Ctrl+C in that field,
//             pressed in the guest) reaches the computer's clipboard with the
//             page's Copy button (a real CDP click: a user gesture).
//   round     a multi-line Unicode text through the Paste button into the
//             phone and back out through Copy, the same characters.
//   drops     a PNG and a text file dropped on the screen land in
//             /sdcard/Download with the same bytes (SHA-256) and are in
//             MediaStore (the image in the images collection: the gallery);
//             a hostile name (shell metacharacters, quotes, a path) lands
//             under its safe name and runs nothing; a file over the limit is
//             refused with the message and sends nothing; three .apk files
//             the parser refuses (not a ZIP, cut in half, a manifest that
//             expands past its size; ADR 0100's amendment of 2026-12-19)
//             each say why on the page and reach nothing; then a dropped APK
//             (tests/apps/tocco) is installed and opened as before.
//
// The drops are DOM drop events with real File objects (DataTransfer), the
// same handler a mouse drop runs; CDP's own drag needs files on disk and a
// drag session headless Chrome does not start.
//
// Needs the release wasm build, Chrome (VETRO_CHROME; SKIP without it unless
// VETRO_REQUIRE_BROWSER=1) and target/apps/tocco.apk (tests/apps/tocco/
// build.sh). Outside a job it serves the app itself on port 8080 with the
// published image. On demand on a hosted runner:
//   git push origin HEAD:refs/heads/phone-tests/<name>--clipdrop
// Options (environment): VETRO_CLIPDROP_PROFILE (phone-light),
// `--out DIR` for screenshots and the results' JSON.

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deflateRawSync } from 'node:zlib';
import { appMounts, serve } from '../../tools/web-serve.mjs';
import { CLIP_GET } from '../../web/node/clipboard.mjs';
import { FILE_DROP_MAX, safeFileName } from '../../web/node/file-drop.mjs';
import { check, Fail, makeZip, root, run } from './lib.mjs';
import { closeChrome, findChrome, launch, openPage } from './chrome.mjs';

const args = process.argv.slice(2);
const outDir = args.includes('--out') ? args[args.indexOf('--out') + 1] : null;
const PROFILE = process.env.VETRO_CLIPDROP_PROFILE ?? 'phone-light';
const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));
const t00 = Date.now();
const log = (s) => console.log(`[${((Date.now() - t00) / 1000).toFixed(0)} s] ${s}`);
const sha256 = (b) => createHash('sha256').update(b).digest('hex');

/** A single-line text for the field, and a multi-line one for the clipboard alone. */
const FIELD_TEXT = 'Vetro paste 42 é ü 中文';
const ROUND_TEXT = 'first line\nsecond line: é ü ß\n中文 العربية 😀\n\ttab and  two spaces\n$(not a command) `nor this` \'quotes\' "too"';
const HOSTILE = "$(touch pwned) `touch pwned2`; it's \"x\" & y | z > w.txt";

/**
 * VETRO_CLIPDROP_MAC=1 (ADR 0098, the Mac path, with navigator.platform
 * 'MacIntel'): Cmd pressed alone opens Android's app list (the control: so
 * the next check means something); Cmd+V pastes the computer's text into the
 * focused field and the app list does not open; Cmd+A, Cmd+C copy inside the
 * phone (Ctrl+A, Ctrl+C to Android); Cmd+V with the computer's clipboard
 * unchanged pastes the phone's own clipboard.
 */
async function macPath({ cdp, page, ev, sh, hostWrite, clipLog, waitClip, guestClip, fieldText, results, save, shot }) {
  // The focused window's name, without its token (a new window of the same activity is the same).
  const focus = async () => {
    const t = (await sh('dumpsys window | grep mCurrentFocus')).trim();
    return /Window\{\S+ \S+ (.+)\}/.exec(t)?.[1] ?? t;
  };
  const META = { key: 'Meta', code: 'MetaLeft', windowsVirtualKeyCode: 91, nativeVirtualKeyCode: 91 };
  const letter = (c) => ({ key: c.toLowerCase(), code: `Key${c}`, windowsVirtualKeyCode: c.charCodeAt(0), nativeVirtualKeyCode: c.charCodeAt(0) });
  const key = (type, k, modifiers, extra = {}) => cdp.send('Input.dispatchKeyEvent', { type, ...k, modifiers, ...extra }, page.s);
  /** Cmd + letter as a Mac sends it: no keyup for the letter while Cmd is down. */
  const cmd = async (c, extra = {}) => {
    await ev("document.getElementById('screen').focus({ preventScroll: true })");
    await key('rawKeyDown', META, 4);
    await key('rawKeyDown', letter(c), 4, extra);
    await sleep(300);
    await key('keyUp', META, 0);
  };
  check(await ev('navigator.platform') === 'MacIntel', 'the page sees a Mac');
  const settingsFocus = await focus();
  log(`focus in Settings' search: ${settingsFocus}`);
  // The control: Cmd alone.
  await ev("document.getElementById('screen').focus({ preventScroll: true })");
  await key('rawKeyDown', META, 4);
  await sleep(200);
  await key('keyUp', META, 0);
  await sleep(6000);
  const afterMeta = await focus();
  results.mac = { settingsFocus, afterMetaAlone: afterMeta };
  log(`after Cmd alone: ${afterMeta}`);
  const metaOpens = afterMeta !== settingsFocus;
  log(metaOpens ? 'control: Cmd alone left Settings (the app list)' : 'control: Cmd alone did NOT change the focus on this image: the next check cannot show the app list');
  check(metaOpens, `control: Cmd pressed alone changes the focus (${afterMeta})`);
  // Back to Settings' search with the focus there (the app list closed:
  // Back, then the search again, until the focus is the search's).
  let back = null;
  for (let i = 0; i < 4 && back !== settingsFocus; i++) {
    if (i) await sh('input keyevent KEYCODE_BACK');
    await sh('am start -W -a com.android.settings.action.SETTINGS_SEARCH >/dev/null 2>&1');
    for (let j = 0; j < 10 && (back = await focus()) !== settingsFocus; j++) await sleep(2000);
  }
  log(`back in Settings' search: ${back}`);
  check(back === settingsFocus, `the focus is Settings' search again after the control (${back})`);
  let f = null;
  for (let i = 0; i < 30 && f === null; i++) {
    await sleep(2000);
    f = await fieldText();
  }
  check(f !== null, "Settings' search field again");
  await sh('input keycombination KEYCODE_CTRL_LEFT KEYCODE_A; input keyevent KEYCODE_DEL');
  await sleep(2000);
  // Cmd+V.
  const TEXT = 'mac paste é';
  check(await hostWrite(TEXT), "the computer's clipboard written");
  const n = (await clipLog()).length;
  await cmd('V', { commands: ['paste'] });
  const p = await waitClip(n + 1, 'the Cmd+V paste');
  log(`Cmd+V: ${JSON.stringify(p)}`);
  check(p.how === 'shortcut' && p.result === 'set', `Cmd+V set the guest clipboard (${p.result})`);
  let shown = null;
  for (let i = 0; i < 20 && shown !== TEXT; i++) {
    await sleep(1500);
    shown = await fieldText();
  }
  const afterPaste = await focus();
  results.mac.afterPaste = { shown, focus: afterPaste };
  save();
  await shot('mac-pasted');
  check(shown === TEXT, `Cmd+V pasted into the field (${JSON.stringify(shown)})`);
  check(afterPaste === settingsFocus, `the app list did not open (${afterPaste})`);
  // Cmd+A, Cmd+C inside the phone: the app copies its own text.
  await sh('input keycombination KEYCODE_CTRL_LEFT KEYCODE_A; input keyevent KEYCODE_DEL; input text abc');
  await sleep(3000);
  await cmd('A');
  await sleep(1500);
  await cmd('C');
  await sleep(3000);
  const g = await guestClip();
  const afterCopy = await focus();
  results.mac.copy = { guest: g.text, focus: afterCopy };
  check(g.text === 'abc', `Cmd+A, Cmd+C copied inside the phone (${JSON.stringify(g)})`);
  check(afterCopy === settingsFocus, `Cmd+C opened nothing (${afterCopy})`);
  // Cmd+V with the computer's clipboard unchanged: the phone's own clipboard.
  await sh('input keyevent KEYCODE_MOVE_END');
  await sleep(1500);
  const n2 = (await clipLog()).length;
  await cmd('V', { commands: ['paste'] });
  const p2 = await waitClip(n2 + 1, 'the second Cmd+V');
  let shown2 = null;
  for (let i = 0; i < 20 && shown2 !== 'abcabc'; i++) {
    await sleep(1500);
    shown2 = await fieldText();
  }
  results.mac.ownPaste = { entry: p2, shown: shown2 };
  save();
  check(p2.result === 'guest clipboard' && shown2 === 'abcabc', `Cmd+V with the computer's text unchanged pasted the phone's own copy (${p2.result}; ${JSON.stringify(shown2)})`);
  check((await focus()) === settingsFocus, 'still no app list');
  log('PASS: the Mac path (Cmd+V, Cmd+A, Cmd+C, Cmd alone as the control)');
}

run(async () => {
  const chrome = findChrome();
  if (!chrome) {
    if (process.env.VETRO_REQUIRE_BROWSER === '1') throw new Fail('Chrome not found (VETRO_CHROME)');
    console.log('SKIP: Chrome not found (VETRO_CHROME)');
    return;
  }
  const apkPath = join(root, 'target/apps/tocco.apk');
  if (!existsSync(apkPath)) throw new Fail(`${apkPath} missing: run tests/apps/tocco/build.sh`);
  if (outDir) mkdirSync(outDir, { recursive: true });
  const srv = process.env.VETRO_APP_URL ? null : await serve({ mounts: appMounts(), port: 8080 });
  const base = srv ? `${srv.url}/app/?os=android&` : `${process.env.VETRO_APP_URL}&`;
  // ADR 0098's measurement knob: the kept helper in the rotation watcher (the default) or its own process.
  const VIA = process.env.VETRO_CLIPDROP_VIA === 'own' ? 'own' : 'watcher';
  const MAC = process.env.VETRO_CLIPDROP_MAC === '1';
  const url = `${base}profile=${PROFILE}${VIA === 'own' ? '&clipvia=own' : ''}`;
  const profile = mkdtempSync(join(tmpdir(), 'vetro-chrome-clipdrop-'));
  const { proc, cdp } = await launch(chrome, profile, { webgl: true });
  const results = { profile: PROFILE, via: VIA, probe: {}, paste: null, copy: null, round: null, drops: [] };
  /** The bar for an action once the helper runs (ms, from the action to the guest's answer). */
  const BAR_MS = 2000;
  const save = () => outDir && writeFileSync(join(outDir, 'clipdrop.json'), JSON.stringify(results, null, 1));
  try {
    // VETRO_CLIPDROP_MAC=1: the page believes it runs on a Mac (navigator.platform), for the Cmd path.
    const { page } = await openPage(cdp, url, MAC ? { before: "Object.defineProperty(Navigator.prototype, 'platform', { get: () => 'MacIntel' });" } : {});
    const ev = (e) => page.eval(e);
    const shell = async (cmd) => ev(`window.vetroAndroid.shell(${JSON.stringify(cmd)})`);
    const sh = async (cmd) => (await shell(cmd)).stdout ?? '';
    const shot = async (name) => {
      if (!outDir) return;
      const c = await ev("document.getElementById('screen').toDataURL('image/png')");
      writeFileSync(join(outDir, `${name}.png`), Buffer.from(c.split(',')[1], 'base64'));
    };
    const until = (what, expr, ms) => page.waitFor(what, () => ev(expr).catch(() => null), ms);
    const origin = new URL(url).origin;
    await cdp.send('Browser.grantPermissions', { origin, permissions: ['clipboardReadWrite', 'clipboardSanitizedWrite'] });
    await cdp.send('Emulation.setFocusEmulationEnabled', { enabled: true }, page.s);
    const boot = await until('the restore', 'window.vetroState?.boot ?? null', 20 * 60_000);
    check(boot.mode === 'snapshot', `restored (${boot.mode})`);
    await until('adb', "window.vetroAndroid?.state().adb.state === 'ready'", 10 * 60_000);
    log('adb ready');
    await sh('svc power stayon true; input keyevent KEYCODE_WAKEUP');

    // ---- probe: is there a shell command for the clipboard? ----
    results.probe.cmdList = (await sh('cmd -l 2>&1 | grep -i clip')).trim();
    const cc = await shell('cmd clipboard help 2>&1; echo "exit $?"');
    results.probe.cmdClipboard = `${cc.stdout}${cc.stderr}`.trim().slice(0, 600);
    log(`probe: cmd -l | grep clip: ${JSON.stringify(results.probe.cmdList)}; cmd clipboard help: ${JSON.stringify(results.probe.cmdClipboard)}`);
    save();

    /** The guest clipboard's text read with the helper (the page's dex): { exitCode, text }. */
    const guestClip = async () => {
      const r = await shell(CLIP_GET);
      return { exitCode: r.exitCode, text: r.stdout, err: r.stderr };
    };
    const clipLog = () => ev('window.vetroAndroid.state().clipboard');
    const waitClip = async (n, what) => {
      try {
        return await page.waitFor(what, async () => {
          const l = await clipLog();
          return l.length >= n && l[n - 1].result ? l[n - 1] : null;
        }, 180_000);
      } catch (e) {
        log(`${what}: the page's clipboard log ${JSON.stringify(await clipLog().catch(() => null))}; adb ${JSON.stringify(await ev('window.vetroAndroid.state().adb.state').catch(() => null))}`);
        throw e;
      }
    };
    const hostRead = () => ev('navigator.clipboard.readText()');
    const hostWrite = (t) => ev(`navigator.clipboard.writeText(${JSON.stringify(t)}).then(() => true)`);
    const clickButton = async (id) => {
      const p = await ev(`(() => {
        const b = document.getElementById(${JSON.stringify(id)});
        b.scrollIntoView({ block: 'center' });
        const r = b.getBoundingClientRect();
        const x = r.left + r.width / 2;
        const y = r.top + r.height / 2;
        return { x, y, shown: r.width > 0, hit: document.elementFromPoint(x, y)?.id ?? null };
      })()`);
      check(p.shown && p.hit === id, `the ${id} button is shown and under the click (${p.hit})`);
      for (const type of ['mousePressed', 'mouseReleased']) await cdp.send('Input.dispatchMouseEvent', { type, x: p.x, y: p.y, button: 'left', buttons: type === 'mousePressed' ? 1 : 0, clickCount: 1 }, page.s);
    };
    /** The focused text field's text (uiautomator), or null. */
    let lastDump = '';
    const FIELD = /class="android\.widget\.(EditText|AutoCompleteTextView|SearchView\$SearchAutoComplete)"/;
    const fieldText = async () => {
      const dump = (lastDump = await sh('uiautomator dump /data/local/tmp/clipdrop-ui.xml >/dev/null 2>&1; cat /data/local/tmp/clipdrop-ui.xml'));
      const nodes = [...dump.matchAll(/<node [^>]*>/g)].map((m) => m[0]);
      const f = nodes.find((n) => FIELD.test(n) && /focused="true"/.test(n)) ?? nodes.find((n) => FIELD.test(n));
      const t = f ? /\btext="([^"]*)"/.exec(f)?.[1] : null;
      return t == null ? null : t.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&#10;/g, '\n');
    };

    // ---- paste: the shortcut on the focused screen ----
    // Settings' search: a text field that takes the focus when it opens.
    const opened = await sh('am start -W -a com.android.settings.action.SETTINGS_SEARCH 2>&1');
    log(`Settings' search: ${opened.trim().split('\n').slice(0, 3).join(' | ')}`);
    let field = null;
    for (let i = 0; i < 30 && field === null; i++) {
      await sleep(3000);
      field = await fieldText();
    }
    if (field === null) {
      await shot('no-field');
      const classes = [...new Set([...lastDump.matchAll(/class="([^"]+)"/g)].map((m) => m[1]))];
      log(`no text field: focus ${(await sh('dumpsys window | grep mCurrentFocus')).trim()}; classes on screen: ${classes.join(', ')}; dump ${lastDump.length} bytes: ${lastDump.slice(0, 300)}`);
    }
    check(field !== null, "a text field is on the screen (Settings' search)");
    await shot('field-before');
    if (MAC) {
      await macPath({ cdp, page, ev, sh, hostWrite, clipLog, waitClip, guestClip, fieldText, results, save, shot });
      return;
    }
    check(await hostWrite(FIELD_TEXT), "the computer's clipboard written (Chrome's)");
    await ev("document.getElementById('screen').focus()");
    const n0 = (await clipLog()).length;
    // Ctrl down, V down with Chrome's own paste command (what the keyboard
    // shortcut runs), V up, Ctrl up.
    const ctrlV = async () => {
      const ctrl = { key: 'Control', code: 'ControlLeft', windowsVirtualKeyCode: 17, nativeVirtualKeyCode: 17, modifiers: 2 };
      const v = { key: 'v', code: 'KeyV', windowsVirtualKeyCode: 86, nativeVirtualKeyCode: 86, modifiers: 2 };
      await cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...ctrl }, page.s);
      await cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...v, commands: ['paste'] }, page.s);
      await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', ...v }, page.s);
      await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', ...ctrl, modifiers: 0 }, page.s);
    };
    results.watcherBeforePaste = (await sh('pidof vetro-rotation')).trim() || null;
    log(`before the first paste: vetro-rotation pids ${results.watcherBeforePaste ?? '(none)'} (${(await sh('ps -A -o PID,PPID,S,NAME | grep vetro')).trim().replace(/\n/g, '; ')})`);
    await ctrlV();
    const pasted = await waitClip(n0 + 1, 'the paste after Ctrl+V');
    log(`paste: ${JSON.stringify(pasted)}`);
    check(pasted.how === 'shortcut' && pasted.result === 'set', `the shortcut's paste event set the guest clipboard (${pasted.result} ${pasted.error ?? ''})`);
    // Screen focus back for the later keys (the page scrolls to the buttons).
    await ev("document.getElementById('screen').focus({ preventScroll: true })");
    const g1 = await guestClip();
    check(g1.exitCode === 0 && g1.text === FIELD_TEXT, `the guest clipboard holds the text exactly (${JSON.stringify(g1)})`);
    let shown = null;
    for (let i = 0; i < 20 && shown !== FIELD_TEXT; i++) {
      await sleep(1500);
      shown = await fieldText();
    }
    await shot('field-pasted');
    results.paste = { setMs: pasted.ms, guest: g1.text, field: shown };
    save();
    check(shown === FIELD_TEXT, `the focused field shows the pasted text (${JSON.stringify(shown)})`);
    log(`first paste (${pasted.via}): ${pasted.ms} ms from the paste to Ctrl+V in the guest; the helper's start ${pasted.startMs} ms, its answer ${pasted.shellMs} ms`);

    // ---- a second paste: the helper already runs ----
    const SECOND = 'second paste ✓';
    check(await hostWrite(SECOND), "the computer's clipboard written (second)");
    await ev("document.getElementById('screen').focus({ preventScroll: true })");
    await ctrlV();
    const pasted2 = await waitClip(n0 + 2, 'the second paste');
    results.paste2 = pasted2;
    log(`second paste (${pasted2.via}): ${pasted2.ms} ms; the helper's start ${pasted2.startMs} ms, its answer ${pasted2.shellMs} ms`);
    check(pasted2.result === 'set', `the second paste set the guest clipboard (${JSON.stringify(pasted2)})`);
    const g1b = await guestClip();
    check(g1b.text === SECOND, `the guest clipboard holds the second text (${JSON.stringify(g1b.text)})`);
    check(pasted2.ms < BAR_MS, `the second paste took ${pasted2.ms} ms, under ${BAR_MS} ms`);

    // ---- copy: text copied inside the phone, out with the Copy button ----
    // The field cleared, a word typed in the guest, selected and copied by
    // the app itself (Ctrl+A, Ctrl+C pressed in the guest).
    await sh('input keycombination KEYCODE_CTRL_LEFT KEYCODE_A; input keyevent KEYCODE_DEL; input text guestword123');
    await sleep(3000);
    await sh('input keycombination KEYCODE_CTRL_LEFT KEYCODE_A');
    await sleep(1000);
    await sh('input keycombination KEYCODE_CTRL_LEFT KEYCODE_C');
    await sleep(3000);
    const g2 = await guestClip();
    check(g2.exitCode === 0 && g2.text === 'guestword123', `the app copied its text to the guest clipboard (${JSON.stringify(g2)})`);
    check(await hostWrite('the computer had this'), "the computer's clipboard set to something else");
    const n1 = (await clipLog()).length;
    await clickButton('clip-copy');
    const copied = await waitClip(n1 + 1, 'the Copy button');
    const host1 = await hostRead();
    results.copy = { entry: copied, host: host1 };
    save();
    check(copied.result === 'copied' && host1 === 'guestword123', `Copy put the phone's text on the computer's clipboard (${JSON.stringify(copied)}; ${JSON.stringify(host1)})`);
    log(`copy (${copied.via}): ${copied.ms} ms from the click to the guest's text; the helper's start ${copied.startMs} ms, its answer ${copied.shellMs} ms`);
    check(copied.ms < BAR_MS, `Copy took ${copied.ms} ms, under ${BAR_MS} ms`);

    // ---- round: multi-line Unicode in with Paste, out with Copy ----
    check(await hostWrite(ROUND_TEXT), "the computer's clipboard written (multi-line)");
    const n2 = (await clipLog()).length;
    await clickButton('clip-paste');
    const pb = await waitClip(n2 + 1, 'the Paste button');
    check(pb.how === 'button' && pb.result === 'set', `the Paste button set the guest clipboard (${JSON.stringify(pb)})`);
    const g3 = await guestClip();
    check(g3.text === ROUND_TEXT, `the guest clipboard holds the multi-line text exactly (${JSON.stringify(g3.text)})`);
    check(await hostWrite('cleared'), "the computer's clipboard cleared");
    await clickButton('clip-copy');
    const cb = await waitClip(n2 + 2, 'the Copy button (round trip)');
    const host2 = await hostRead();
    results.round = { paste: pb, copy: cb, back: host2 };
    save();
    check(cb.result === 'copied' && host2 === ROUND_TEXT, `round trip: the same text back on the computer (${JSON.stringify(host2)})`);
    log(`round trip: OK (Paste ${pb.ms} ms, Copy ${cb.ms} ms)`);
    // The helper's processes: one, and what it holds.
    const procs = await sh('for n in vetro-rotation vetro-clip; do for p in $(pidof $n); do echo "pid $p $n"; grep -E "^(Rss|Pss):" /proc/$p/smaps_rollup; done; done');
    results.processes = procs.trim();
    log(`helper processes:\n${procs.trim()}`);
    const count = (n) => procs.split('\n').filter((l) => l.startsWith('pid ') && l.endsWith(` ${n}`)).length;
    check(VIA === 'own' ? count('vetro-clip') === 1 && count('vetro-rotation') === 1 : count('vetro-clip') === 0 && count('vetro-rotation') === 1, `one kept helper, ${VIA === 'own' ? 'its own process' : 'in the rotation watcher'} (vetro-rotation ${count('vetro-rotation')}, vetro-clip ${count('vetro-clip')})`);
    await sh('input keyevent KEYCODE_HOME');

    // ---- drops ----
    const drop = async (files) => {
      // files: [{ name, b64 } | { name, bigMiB }]
      const n = (await ev('window.vetroAndroid.state().drops.length'));
      const ni = (await ev('window.vetroAndroid.state().installs.length'));
      await ev(`(() => {
        const dt = new DataTransfer();
        for (const f of ${JSON.stringify(files)}) {
          if (f.bigMiB) {
            const mib = new Blob([new Uint8Array(1 << 20)]);
            dt.items.add(new File(Array(f.bigMiB).fill(mib), f.name));
          } else {
            const s = atob(f.b64);
            const b = new Uint8Array(s.length);
            for (let i = 0; i < s.length; i++) b[i] = s.charCodeAt(i);
            dt.items.add(new File([b], f.name, { lastModified: 1766102400000 }));
          }
        }
        const t = document.getElementById('screen-wrap');
        t.dispatchEvent(new DragEvent('dragover', { dataTransfer: dt, bubbles: true, cancelable: true }));
        t.dispatchEvent(new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true }));
        return true;
      })()`);
      return { n, ni };
    };
    const waitDrops = (n, what) => page.waitFor(what, async () => {
      const d = await ev('window.vetroAndroid.state().drops');
      return d.length >= n && d.slice(0, n).every((x) => 'ok' in x) ? d : null;
    }, 300_000);
    // A PNG drawn by Chrome, and a text file.
    const pngB64 = await ev(`(async () => {
      const c = new OffscreenCanvas(64, 48);
      const g = c.getContext('2d');
      g.fillStyle = '#1e88e5'; g.fillRect(0, 0, 64, 48); g.fillStyle = '#fdd835'; g.fillRect(8, 8, 24, 24);
      const b = new Uint8Array(await (await c.convertToBlob({ type: 'image/png' })).arrayBuffer());
      let s = ''; for (const x of b) s += String.fromCharCode(x); return btoa(s);
    })()`);
    const png = Buffer.from(pngB64, 'base64');
    const txt = Buffer.from(`Dropped on Vetro.\nLine two: é 中文 😀\n${'0123456789'.repeat(5000)}\n`, 'utf8');
    const tag = Date.now().toString(36);
    const pngName = `vetro-drop-${tag}.png`;
    const txtName = `vetro-drop-${tag}.txt`;
    const hostileName = `${tag} ${HOSTILE}`;
    const { n: d0 } = await drop([
      { name: pngName, b64: pngB64 },
      { name: txtName, b64: txt.toString('base64') },
      { name: hostileName, b64: Buffer.from('hostile name\n').toString('base64') },
    ]);
    const drops = (await waitDrops(d0 + 3, 'the three drops')).slice(d0);
    log(`drops: ${JSON.stringify(drops)}`);
    for (const d of drops) log(`drop ${d.saved}: ${d.ms} ms in all; name check ${d.planMs} ms (${d.planVia}), push ${d.pushMs} ms; the scanner broadcast after the answer`);
    results.drops.push(...drops);
    save();
    for (const [d, bytes, name] of [[drops[0], png, pngName], [drops[1], txt, txtName]]) {
      check(d.ok && d.saved === name && d.path === `/sdcard/Download/${name}`, `${name}: sent to Download under its own name (${JSON.stringify(d)})`);
      const g = (await sh(`sha256sum '/sdcard/Download/${name}'`)).trim().split(/\s+/)[0];
      check(g === sha256(bytes), `${name}: the same bytes in the guest (${g})`);
    }
    // MediaStore: the files collection (the Files app's Downloads) and, for the image, the images collection (the gallery).
    const inStore = async (coll, name) => {
      for (let i = 0; i < 30; i++) {
        const r = await sh(`content query --uri content://media/external/${coll} --projection _display_name --where "_display_name='${name}'" 2>&1`);
        if (r.includes(`_display_name=${name}`)) return true;
        await sleep(2000);
      }
      return false;
    };
    check(await inStore('images/media', pngName), `${pngName}: in MediaStore's images (the gallery)`);
    check(await inStore('downloads', txtName), `${txtName}: in MediaStore's downloads (the Files app)`);
    check(await inStore('file', txtName), `${txtName}: in MediaStore's files`);
    // For the record: the same drop with the scanner broadcast (an `am`).
    await ev('window.vetroAndroid.dropOptions({ scanWait: true })');
    const { n: ds } = await drop([{ name: `scan-${pngName}`, b64: pngB64 }]);
    const sd = (await waitDrops(ds + 1, 'the drop with the scanner broadcast'))[ds];
    await ev('window.vetroAndroid.dropOptions({})');
    results.scanDrop = sd;
    log(`drop waiting for the scanner broadcast: ${sd.ms} ms in all; name check ${sd.planMs} ms (${sd.planVia}), push ${sd.pushMs} ms, broadcast ${sd.scanMs} ms`);
    check(sd.ok, `the drop with the broadcast went through (${JSON.stringify(sd)})`);
    // The hostile name: under its safe name, nothing ran.
    const hs = safeFileName(hostileName);
    const dh = drops[2];
    check(dh.ok && dh.saved === hs, `the hostile name saved as its safe form ${JSON.stringify(hs)} (${JSON.stringify(dh)})`);
    const ls = await sh('ls -1 /sdcard/Download/');
    check(ls.split('\n').includes(hs), `the safe name is in Download (${JSON.stringify(ls.slice(0, 400))})`);
    const pw = await sh('ls /sdcard/Download/pwned /sdcard/Download/pwned2 /pwned /pwned2 /data/local/tmp/pwned 2>/dev/null; echo end');
    check(pw.trim() === 'end', `no command ran from the hostile name (${JSON.stringify(pw)})`);
    // The size limit: refused before anything is sent.
    const { n: d1 } = await drop([{ name: 'too-big.bin', bigMiB: FILE_DROP_MAX / (1 << 20) + 1 }]);
    const big = (await waitDrops(d1 + 1, 'the large drop'))[d1];
    results.drops.push(big);
    const status = await ev("document.getElementById('apk-status').textContent");
    check(!big.ok && /too large: 257 MiB; a dropped file can be at most 256 MiB/.test(big.error) && status.includes('too large'), `a file over the limit is refused with the reason (${big.error}; ${status})`);
    check(!(await sh('ls /sdcard/Download/')).includes('too-big'), 'nothing of it reached Download');
    // APKs the parser refuses: the reason on the page, nothing installed
    // or sent to Download, and the phone goes on (the good APK after them).
    const apk = readFileSync(apkPath);
    const bomb = makeZip([['AndroidManifest.xml', new Uint8Array(deflateRawSync(Buffer.alloc(64 << 20), { level: 9 })), 8, 1000]]);
    const bad = [
      ['not-an-apk.apk', Buffer.from('just text\n'), /^not an APK, or an APK cut short: there is no ZIP directory at its end$/],
      ['cut.apk', apk.subarray(0, apk.length >> 1), /^(not an APK, or an APK cut short|the APK is damaged or incomplete \()/],
      ['bomb.apk', Buffer.from(bomb), /^the APK is damaged or incomplete \(AndroidManifest\.xml expands past the 1000 bytes it states\)$/],
    ];
    for (const [name, bytes, want] of bad) {
      const { ni: bi } = await drop([{ name, b64: bytes.toString('base64') }]);
      const r = await page.waitFor(`the refusal of ${name}`, async () => {
        const l = await ev('window.vetroAndroid.state().installs');
        return l.length > bi ? l[bi] : null;
      }, 120_000);
      const shown = await ev("document.getElementById('apk-status').textContent");
      results.refused = [...(results.refused ?? []), { name, error: r.error, shown }];
      log(`${name}: ${shown}`);
      check(want.test(r.error ?? '') && shown === `${name}: ${r.error}`, `${name}: refused with a sentence on the page (${JSON.stringify(r)}; ${shown})`);
    }
    check((await ev('window.vetroAndroid.state().drops.length')) === d1 + 1, 'the refused APKs did not go to Download');
    // The APK: installed and opened, as before.
    const { ni } = await drop([{ name: 'tocco.apk', b64: apk.toString('base64') }]);
    const inst = await page.waitFor('the APK install', async () => {
      const l = await ev('window.vetroAndroid.state().installs');
      return l.length > ni ? l[ni] : null;
    }, 600_000);
    results.apk = inst;
    save();
    check(!inst.error && inst.info?.package === 'it.vetro.tocco' && /it\.vetro\.tocco\//.test(inst.component ?? ''), `the dropped APK installed and opened (${JSON.stringify(inst).slice(0, 300)})`);
    const after = await ev('window.vetroAndroid.state().drops.length');
    check(after === d1 + 1, 'the APK did not go to Download');
    await shot('after-apk');
    log('PASS: paste, copy, round trip, drops (image, text, hostile name, size limit), three refused APKs and the APK drop');
  } finally {
    save();
    await closeChrome(proc, cdp, profile);
    await srv?.close?.();
  }
});
