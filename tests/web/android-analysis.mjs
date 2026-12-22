#!/usr/bin/env node
// The analysis tools on the Android phone in Chrome (ADR 0109), on the
// ready-made phone of the default profile, driven through the page's own
// controls (real clicks). Sections, in order (VETRO_ANALYSIS: a
// comma-separated list; default all):
//
//   record    Record pressed in the Recording panel: the phone's first
//             keyframe does not fit in the page's memory, so the recording is
//             refused with the sentence in the panel and the status line, the
//             button still says Record, the instruction count keeps moving
//             and an adb shell answers (before ADR 0109 the module trapped
//             inside the keyframe and the phone froze while the page said
//             "Ready").
//   pause     Pause (the button under the screen): the instruction count
//             stops, an adb request waits, a file opened in the file manager
//             meanwhile waits; Play: both are answered and the phone runs.
//   files     the file manager on an app's private folder: a row inserted
//             and a cell edited in the user dictionary's SQLite database from
//             the panel, read back by the guest's sqlite3; a launcher
//             preference changed and saved from the table, read back by the
//             guest; a file the guest creates shows in the tree (the watch).
//   memory    the memory scanner on a shell process holding a known Int32 (a
//             mksh integer variable it writes to a file every second): New
//             scan finds it, Exact refines after the value changes, Set
//             writes a value the process then writes out, Freeze holds a
//             value against the process's own change, Hex shows its bytes.
//   visit     what a first visitor tries (ADR 0110): a catalog app installed
//             while two commands are typed on the adb line (both say they
//             wait for the install, then which runs, each output under its
//             own command); then the app, installed but not running, found in
//             the memory scanner's list, opened from there and selected once
//             its process appears.
//
// Needs the release wasm builds and Chrome (VETRO_CHROME; SKIP without it
// unless VETRO_REQUIRE_BROWSER=1). Outside a job it serves the app itself on
// port 8080 with the published image. On demand on a hosted runner:
//   git push origin HEAD:refs/heads/phone-tests/<name>--analysis
// Options (environment): VETRO_ANALYSIS_PROFILE (tablet-light, the page's
// default), `--out DIR` for screenshots.

import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { appMounts, serve } from '../../tools/web-serve.mjs';
import { recordRefusedText } from '../../web/node/recording.mjs';
import { check, Fail, run } from './lib.mjs';
import { closeChrome, findChrome, launch, openPage } from './chrome.mjs';

const args = process.argv.slice(2);
const outDir = args.includes('--out') ? args[args.indexOf('--out') + 1] : null;
const PROFILE = process.env.VETRO_ANALYSIS_PROFILE ?? 'tablet-light';
const SECTIONS = (process.env.VETRO_ANALYSIS ?? 'record,pause,files,memory,visit').split(',').map((s) => s.trim()).filter(Boolean);
const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));
const t00 = Date.now();
const log = (s) => console.log(`[${((Date.now() - t00) / 1000).toFixed(0)} s] ${s}`);

run(async () => {
  const chrome = findChrome();
  if (!chrome) {
    if (process.env.VETRO_REQUIRE_BROWSER === '1') throw new Fail('Chrome not found (VETRO_CHROME)');
    console.log('SKIP: Chrome not found (VETRO_CHROME)');
    return;
  }
  if (outDir) mkdirSync(outDir, { recursive: true });
  const srv = process.env.VETRO_APP_URL ? null : await serve({ mounts: appMounts(), port: 8080 });
  const base = srv ? `${srv.url}/app/?os=android&` : `${process.env.VETRO_APP_URL}&`;
  const url = `${base}profile=${PROFILE}`;
  const profile = mkdtempSync(join(tmpdir(), 'vetro-chrome-analysis-'));
  const { proc, cdp } = await launch(chrome, profile, { webgl: true });
  try {
    const { page } = await openPage(cdp, url);
    const ev = (e) => page.eval(e);
    const shell = (cmd) => ev(`window.vetroAndroid.shell(${JSON.stringify(cmd)})`);
    const until = (what, expr, ms) => page.waitFor(what, () => ev(expr).catch(() => null), ms);
    const shot = async (name) => {
      if (!outDir) return;
      const r = await cdp.send('Page.captureScreenshot', { format: 'png' }, page.s);
      writeFileSync(join(outDir, `${name}.png`), Buffer.from(r.data, 'base64'));
    };
    /** A real mouse click in the middle of the element `sel` (scrolled into view). */
    const click = async (sel) => {
      const p = await ev(`(() => {
        const b = document.querySelector(${JSON.stringify(sel)});
        if (!b) return null;
        b.scrollIntoView({ block: 'center' });
        const r = b.getBoundingClientRect();
        const x = r.left + r.width / 2;
        const y = r.top + r.height / 2;
        const h = document.elementFromPoint(x, y);
        return { x, y, shown: r.width > 0, hit: h === b || b.contains(h) };
      })()`);
      check(p?.shown && p.hit, `${sel} is shown and under the click (${JSON.stringify(p)})`);
      for (const type of ['mousePressed', 'mouseReleased']) await cdp.send('Input.dispatchMouseEvent', { type, x: p.x, y: p.y, button: 'left', buttons: type === 'mousePressed' ? 1 : 0, clickCount: 1 }, page.s);
    };
    const steps = () => ev('window.vetroState.stats?.steps ?? 0');
    /** The phone runs: the instruction count moves and an adb shell answers. */
    const alive = async (what) => {
      const s0 = await steps();
      await sleep(4000);
      const s1 = await steps();
      check(s1 > s0, `${what}: the instruction count moves (${s0} → ${s1})`);
      const t = Date.now();
      const r = await Promise.race([shell('echo alive-$((6*7))'), sleep(60_000).then(() => null)]);
      check(r?.stdout === 'alive-42\n', `${what}: an adb shell answers (${JSON.stringify(r)})`);
      log(`${what}: running (${((s1 - s0) / 4e9).toFixed(2)} G instructions in 4 s), adb answered in ${Date.now() - t} ms`);
    };

    const boot = await until('the restore', 'window.vetroState?.boot ?? null', 20 * 60_000);
    check(boot.mode === 'snapshot', `restored (${boot.mode})`);
    await until('adb', "window.vetroAndroid?.state().adb.state === 'ready'", 10 * 60_000);
    log(`restored and adb ready; ${(await ev('window.vetroState.statusLog.slice(-3).join(" | ")'))}`);
    await ev("document.getElementById('tools').open = true");

    if (SECTIONS.includes('record')) {
      await click('#tabs [data-tab="replay"]');
      await alive('before Record');
      await click('#rr-record');
      const refused = await until('the refusal of the recording', 'window.vetroAnalysis.state().recordRefused ?? null', 120_000);
      log(`refused: ${refused.message} (${refused.detail})`);
      await shot('record-refused');
      const sentence = recordRefusedText(true);
      check(refused.message === sentence, `the refusal's sentence (${refused.message})`);
      check(/no memory for the recording's first keyframe/.test(refused.detail), `the module's reason (${refused.detail})`);
      const panel = await until('the sentence in the panel', `document.getElementById('rr-status').textContent.includes(${JSON.stringify(sentence)}) ? document.getElementById('rr-status').textContent : null`, 30_000);
      check(!/unreachable/.test(panel), `the panel (${panel})`);
      // The status line said it, after the cores' own line when they run in
      // parallel (a later event, such as the prefetch's end, may replace it;
      // the panel keeps it).
      const said = await until('the sentence in the status line', `(() => { const l = window.vetroState.statusLog ?? []; const i = l.findLastIndex((x) => x.includes(${JSON.stringify(sentence)})); return i >= 0 && !l.slice(i + 1).some((x) => /cores online/.test(x)) ? l.slice(i) : null; })()`, 30_000);
      log(`status lines from the refusal on: ${said.join(' | ').slice(0, 400)}`);
      check((await ev("document.getElementById('rr-record').textContent")) === 'Record', 'the button still says Record');
      check((await ev('window.vetroAnalysis.state().rr.status.state')) === 'Idle', 'nothing is recording');
      check((await ev('window.vetroState.stopped')) === null, 'the phone did not stop');
      await alive('after Record');
      log('PASS: record refused on the phone, the phone runs on');
    }

    const filesReady = () => until('the file manager connected', "window.vetroFiles.state().state === 'Ready'", 120_000);
    const sh = async (cmd) => (await shell(cmd)).stdout ?? '';

    if (SECTIONS.includes('pause')) {
      await filesReady();
      await alive('before Pause');
      check(!(await ev("document.getElementById('vm-pause').hidden")), 'the Pause button is shown');
      await click('#vm-pause');
      const paused = await until('paused', 'window.vetroAnalysis.state().vmPaused === true', 30_000);
      check(paused, 'the phone is paused');
      check((await ev("document.getElementById('vm-pause').textContent")).includes('Play'), 'the button says Play');
      await sleep(1000);
      const s0 = await steps();
      await ev(`window.vetroTestShell = window.vetroAndroid.shell('echo after-pause').then((r) => r.stdout);
        window.vetroTestOpen = window.vetroFiles.panel.openFile('/data/local/tmp').then(() => 'opened', (e) => 'answered: ' + e.message);
        0`);
      await sleep(5000);
      const s1 = await steps();
      check(s1 === s0, `the instruction count stands while paused (${s0} → ${s1})`);
      const early = await ev('Promise.race([window.vetroTestShell, new Promise((ok) => setTimeout(() => ok(null), 100))])');
      check(early === null, `no adb answer while paused (${JSON.stringify(early)})`);
      await shot('paused');
      await click('#vm-pause');
      await until('resumed', 'window.vetroAnalysis.state().vmPaused === false', 30_000);
      const shellAfter = await page.waitFor('the adb answer after Play', () => ev('Promise.race([window.vetroTestShell, new Promise((ok) => setTimeout(() => ok(null), 1000))])'), 60_000);
      check(shellAfter === 'after-pause\n', `the adb request made during the pause (${JSON.stringify(shellAfter)})`);
      const fileAfter = await page.waitFor('the file request after Play', () => ev('Promise.race([window.vetroTestOpen, new Promise((ok) => setTimeout(() => ok(null), 1000))])'), 60_000);
      // A folder opened as a file: the guest's answer (an error) is the point, not silence.
      check(fileAfter !== null, `the file request made during the pause was answered (${fileAfter})`);
      await alive('after Play');
      log('PASS: Pause and Play');
    }

    if (SECTIONS.includes('files')) {
      await filesReady();
      await until('/data/data in the tree', "window.vetroFiles.state().shown.includes('/data/data/com.android.providers.userdictionary')", 120_000);
      const open = async (path) => {
        await click(`[data-path="${path}"]`);
        return path;
      };
      const shown = (path) => until(`${path} in the tree`, `window.vetroFiles.state().shown.includes(${JSON.stringify(path)})`, 60_000);
      const D = '/data/data/com.android.providers.userdictionary';
      const DB = `${D}/databases/user_dict.db`;
      await open(D);
      await shown(`${D}/databases`);
      await open(`${D}/databases`);
      await shown(DB);
      await open(DB);
      await until('the database in the viewer', `window.vetroFiles.state().current?.path === ${JSON.stringify(DB)} && !!document.querySelector('.fsql-table')`, 60_000);
      await ev("(() => { const s = document.querySelector('.fsql-table'); s.value = 'words'; s.dispatchEvent(new Event('change')); })()");
      const WORD = `vetro${Date.now() % 100000}`;
      await click('.fsql-insert');
      await ev(`(() => {
        const set = (col, type, v) => {
          const c = [...document.querySelectorAll('.fsql-col')].find((x) => x.textContent.startsWith(col + ':'));
          const s = c.querySelector('select');
          s.value = type;
          s.dispatchEvent(new Event('change'));
          const i = c.querySelector('input');
          i.value = v;
          i.dispatchEvent(new Event('input'));
        };
        set('word', 'text', ${JSON.stringify(WORD)});
        set('frequency', 'integer', '250');
        set('locale', 'text', 'en_US');
        set('appid', 'integer', '0');
      })()`);
      await click('.fsql-preview');
      await click('.fsql-run');
      await until('the row inserted in the guest', "/run in the guest: 1 rows changed/.test(document.getElementById('files-message').textContent)", 60_000);
      const q = `su 0 sqlite3 ${DB} "select word, frequency from words where word = '${WORD}'"`;
      check((await sh(q)).trim() === `${WORD}|250`, `the guest reads the inserted row (${(await sh(q)).trim()})`);
      // A cell edited: the row's frequency.
      const row = await until('the row in the table', `(() => { const td = [...document.querySelectorAll('.fsql td')].find((t) => t.textContent === ${JSON.stringify(WORD)}); return td ? td.dataset.r : null; })()`, 30_000);
      const cols = await ev("[...document.querySelectorAll('.fsql th')].map((t) => t.textContent)");
      await click(`.fsql td[data-r="${row}"][data-c="${cols.indexOf('frequency')}"]`);
      await until('the cell editor', "!!document.querySelector('.fsql-edit .fsql-value')", 10_000);
      await ev("(() => { const i = document.querySelector('.fsql-edit .fsql-value'); i.value = '99'; i.dispatchEvent(new Event('input')); })()");
      await click('.fsql-preview');
      await click('.fsql-run');
      await page.waitFor('the cell changed in the guest', async () => (await sh(q)).trim() === `${WORD}|99`, 60_000);
      log(`SQLite: row ${WORD} inserted and its frequency changed to 99 from the panel, read by the guest's sqlite3`);
      await shot('files-sqlite');
      await sh(`su 0 sqlite3 ${DB} "delete from words where word = '${WORD}'"`);

      // A SharedPreferences file: an int changed in the table and saved.
      const L = '/data/data/com.android.launcher3';
      const PREFS = `${L}/shared_prefs/com.android.launcher3.prefs.xml`;
      await open(L);
      await shown(`${L}/shared_prefs`);
      await open(`${L}/shared_prefs`);
      await shown(PREFS);
      await open(PREFS);
      await until('the preferences table', `window.vetroFiles.state().current?.path === ${JSON.stringify(PREFS)} && !!document.querySelector('.fprefs .fpref-name')`, 60_000);
      const VALUE = String(100 + (Date.now() % 800));
      const changed = await ev(`(() => {
        const tr = [...document.querySelectorAll('.fprefs tr')].find((t) => t.querySelector('.fpref-name')?.value === 'launcher.home_bounce_count');
        if (!tr) return false;
        const v = tr.querySelector('.fpref-value');
        v.value = ${JSON.stringify(VALUE)};
        v.dispatchEvent(new Event('change'));
        return true;
      })()`);
      check(changed, 'launcher.home_bounce_count in the table');
      await click('#files-save');
      await until('saved in the guest', "/saved in the guest/.test(document.getElementById('files-message').textContent)", 60_000);
      const xml = await sh(`su 0 cat ${PREFS}`);
      check(xml.includes(`<int name="launcher.home_bounce_count" value="${VALUE}" />`), `the guest reads the preference (${xml.slice(0, 300)})`);
      const owner = (await sh(`su 0 stat -c '%U %a' ${PREFS}`)).trim();
      check(/^u0_a\d+ 660$/.test(owner), `owner and mode kept (${owner})`);
      log(`SharedPreferences: launcher.home_bounce_count = ${VALUE} saved from the table, read by the guest (${owner})`);

      // The watch: a file the guest creates in an open folder shows in the tree.
      const W = `/data/local/tmp/vetro-watch-${Date.now() % 100000}.txt`;
      await shown('/data/local/tmp');
      const t0 = Date.now();
      await sh(`echo watched > ${W}`);
      await page.waitFor('the new file in the tree', () => ev(`window.vetroFiles.state().shown.includes(${JSON.stringify(W)})`), 20_000);
      log(`watch: ${W} in the tree ${Date.now() - t0} ms after the shell command was sent`);
      await sh(`rm ${W}`);
      await page.waitFor('the file gone from the tree', async () => !(await ev(`window.vetroFiles.state().shown.includes(${JSON.stringify(W)})`)), 20_000);
      log('PASS: the file manager on the phone');
    }

    if (SECTIONS.includes('memory')) {
      // A process holding a known Int32: mksh's integer variable, written to a file every second.
      const BASE = 7_300_000 + (Date.now() % 90_000);
      const OUT = '/data/local/tmp/vetro-counter';
      const BUMP = '/data/local/tmp/vetro-bump';
      await sh(`rm -f ${OUT} ${BUMP}; nohup sh -c 'typeset -i n=${BASE}; while :; do if [ -e ${BUMP} ]; then rm -f ${BUMP}; n=n+1; fi; echo $n > ${OUT}; sleep 1; done' >/dev/null 2>&1 &`);
      const counter = async () => Number((await sh(`cat ${OUT} 2>/dev/null`)).trim());
      await page.waitFor('the counter process', async () => (await counter()) === BASE, 60_000);
      const pid = Number((await sh(`pgrep -f 'typeset -i n=${BASE}'`)).trim().split('\n')[0]);
      check(pid > 0, `the counter's pid (${pid})`);
      const cores = await ev("(window.vetroState.statusLog ?? []).filter((l) => /cores online/.test(l)).at(-1) ?? '(no cores line)'");
      log(`counter process ${pid} holds ${BASE}; cores: ${cores}`);
      await click('#tabs [data-tab="mem"]');
      await until('the process list', "window.vetroAnalysis.mem().processes.length > 0", 300_000);
      await click('#mem-proc-refresh');
      await until('the counter in the process list', `window.vetroAnalysis.mem().processes.some((p) => p.pid === ${pid})`, 120_000);
      await click('#mem-proc-input');
      await ev(`(() => { const i = document.getElementById('mem-proc-input'); i.value = '${pid}'; i.dispatchEvent(new Event('input')); })()`);
      const li = await ev(`[...document.querySelectorAll('#mem-proc-list .mem-combo-item')].findIndex((l) => l.querySelector('.mem-combo-pid')?.textContent === '#${pid}')`);
      check(li >= 0, 'the counter in the open process list');
      await click(`#mem-proc-list .mem-combo-item:nth-child(${li + 1})`);
      check((await ev('window.vetroAnalysis.mem().selectedProc?.pid')) === pid, 'the counter selected');
      await ev("(() => { const t = document.getElementById('mem-type'); t.value = 'i32'; t.dispatchEvent(new Event('change')); })()");
      const status = () => ev("document.getElementById('mem-status').textContent");
      const scan = async (button, value, what) => {
        if (value !== null) await ev(`document.getElementById('mem-val').value = ${JSON.stringify(String(value))}`);
        const before = await status();
        const t0 = Date.now();
        await click(button);
        const st = await page.waitFor(what, async () => {
          const s1 = await status();
          return s1 !== before && /match|failed|error|Invalid/i.test(s1) ? s1 : null;
        }, 300_000);
        check(/match/.test(st), `${what}: ${st}`);
        const hits = await ev('window.vetroAnalysis.mem().hits.map((h) => h.va)');
        log(`${what}: ${st} (${Date.now() - t0} ms on the page's clock), ${hits.length} shown`);
        return hits;
      };
      const all = await scan('#mem-new', BASE, 'New scan');
      check(all.length >= 1, 'the value found');
      await sh(`touch ${BUMP}`);
      await page.waitFor('the counter changed', async () => (await counter()) === BASE + 1, 30_000);
      const hits = await scan('#mem-exact', BASE + 1, 'Exact refine');
      check(hits.length >= 1 && hits.length <= all.length, `refined to ${hits.length} of ${all.length}`);
      // Set: the process writes out the value set in its memory.
      const SET = 4242;
      const n = hits.length;
      for (let k = 0; k < n; k++) {
        await ev(`(() => { const i = document.querySelectorAll('#mem-tbody .mem-edit-input')[${k}]; i.value = '${SET}'; })()`);
        await click(`#mem-tbody tr:nth-child(${k + 1}) .mem-edit-cell button`);
        await until(`Set ${k + 1} of ${n}`, "/^Wrote /.test(document.getElementById('mem-status').textContent) || /failed/.test(document.getElementById('mem-status').textContent)", 60_000);
      }
      await page.waitFor('the process uses the value set', async () => (await counter()) === SET, 30_000);
      log(`Set: ${n} address(es) written, the process now writes ${SET}`);
      // Freeze: the process's own increment is undone.
      const FROZEN = 5555;
      for (let k = 0; k < n; k++) {
        await ev(`(() => { const i = document.querySelectorAll('#mem-tbody .mem-edit-input')[${k}]; i.value = '${FROZEN}'; })()`);
        await click(`#mem-tbody tr:nth-child(${k + 1}) input[name="mem-freeze"]`);
      }
      await until('frozen', "/^Frozen /.test(document.getElementById('mem-status').textContent)", 30_000);
      await page.waitFor('the frozen value written out', async () => (await counter()) === FROZEN, 30_000);
      await sh(`touch ${BUMP}`);
      await page.waitFor('the bump taken', async () => (await sh(`ls ${BUMP} 2>/dev/null`)).trim() === '', 30_000);
      await sleep(3000);
      check((await counter()) === FROZEN, `the frozen value holds against the increment (${await counter()})`);
      // Hex: the 128 bytes around the first address hold the frozen value's bytes.
      await click('#mem-tbody tr:nth-child(1) td:last-child button');
      const hex = await until('the hex viewer', "!document.getElementById('mem-hex-box').hidden ? document.getElementById('mem-hex').textContent : null", 30_000);
      // Only the byte columns of each line (between the address and the ASCII part).
      const bytesShown = hex.split('\n').map((l) => l.slice(l.indexOf('  ') + 2, l.lastIndexOf('|', l.length - 2)).trim()).join(' ').replace(/\s+/g, ' ');
      check(bytesShown.includes('b3 15 00 00'), `the hex viewer shows 5555 (b3 15 00 00): ${hex.split('\n').slice(0, 3).join(' | ')}`);
      await shot('memory');
      await click('#mem-clear');
      await sh(`kill ${pid}; rm -f ${OUT} ${BUMP}`);
      log('PASS: the memory scanner on the phone');
    }

    if (SECTIONS.includes('visit')) {
      // An app from the catalog, as a visitor installs it, and the adb line used meanwhile.
      const APP = 'minesweeper';
      await until('the catalog', `window.vetroCatalog.state().apps.some((a) => a.id === '${APP}')`, 120_000);
      const pkg = await ev(`window.vetroCatalog.state().apps.find((a) => a.id === '${APP}').package`);
      check((await sh(`pm list packages ${pkg}`)).trim() === '', `${pkg} is not installed yet`);
      // Sampled in the page: when the card says "installing" (the page has asked
      // the Worker) and when the adb line names the install for both commands (the
      // Worker has said it started it, at its next turn: not in the same instant).
      await ev(`(() => {
        const seen = window.vetroTestQueue = { asked: null, named: null, text: null };
        const timer = setInterval(() => {
          if (seen.asked === null && window.vetroCatalog.state().apps.find((a) => a.id === '${APP}').phase === 'installing') seen.asked = performance.now();
          const text = document.getElementById('adb-out').textContent;
          if ((text.match(/\\[queued[^\\]]*: waiting for an app install\\]/g) ?? []).length === 2) {
            seen.named = performance.now();
            seen.text = text;
          }
          if (seen.named !== null) clearInterval(timer);
        }, 10);
        window.vetroTestInstall = window.vetroCatalog.install('${APP}');
      })()`);
      await until('the install at the phone', `window.vetroCatalog.state().apps.find((a) => a.id === '${APP}').phase === 'installing'`, 5 * 60_000);
      const type = (cmd) => ev(`(() => { document.getElementById('adb-cmd').value = ${JSON.stringify(cmd)}; document.getElementById('adb-shell').requestSubmit(); })()`);
      const out = () => ev("document.getElementById('adb-out').textContent");
      const t0 = Date.now();
      await type('sleep 4; echo first-$((40+2))');
      await type('echo second-$((40+3))');
      const typed = await ev('performance.now()');
      const atOnce = await out();
      check((atOnce.match(/\[queued/g) ?? []).length === 2, `both commands queued as soon as typed: ${JSON.stringify(atOnce)}`);
      const queue = await until('both commands say they wait for the install', 'window.vetroTestQueue.named !== null ? window.vetroTestQueue : null', 10_000)
        .catch(async (e) => { throw new Fail(`${e.message}\nadb line: ${JSON.stringify(await out())}`); });
      log(`adb line during the install: ${JSON.stringify(queue.text)}`);
      log(`the install named ${Math.round(queue.named - queue.asked)} ms after the page asked for it, ${Math.max(0, Math.round(queue.named - typed))} ms after the second command was typed (at once: ${JSON.stringify(atOnce)})`);
      const running = await page.waitFor('the first command running, the second waiting for it', async () => {
        const o = await out();
        return /first.*\[running/.test(o) && /second.*\[queued.*waiting for another command/.test(o) ? o : null;
      }, 5 * 60_000);
      log(`after ${Date.now() - t0} ms: ${JSON.stringify(running)}`);
      const done = await page.waitFor('both outputs', async () => {
        const o = await out();
        return /second-43/.test(o) ? o : null;
      }, 120_000);
      check(done.endsWith('$ sleep 4; echo first-$((40+2))\nfirst-42\n$ echo second-$((40+3))\nsecond-43\n'), `each output under its own command: ${JSON.stringify(done)}`);
      const state = await ev('window.vetroTestInstall');
      check(state.phase === 'installed', `the install: ${JSON.stringify(state)}`);
      log('PASS: the adb line during an install');

      // Installed, not running: in the scanner's list, opened from it, selected once it runs.
      await click('#tabs [data-tab="mem"]');
      await until('the process list', 'window.vetroAnalysis.mem().processes.length > 0', 300_000);
      await until('the app known as installed', `window.vetroAnalysis.mem().installedApps.has('${pkg}')`, 120_000);
      check(!(await ev(`window.vetroAnalysis.mem().processes.some((p) => p.name === '${pkg}')`)), `${pkg} is not running`);
      await click('#mem-proc-input');
      await ev(`(() => { const i = document.getElementById('mem-proc-input'); i.value = '${APP}'; i.dispatchEvent(new Event('input')); })()`);
      const row = await ev("[...document.querySelectorAll('#mem-proc-list li')].map((l) => l.innerText.replace(/\\s+/g, ' '))");
      check(row.length === 1 && /not running/i.test(row[0]) && /Open/.test(row[0]), `the stopped app in the list: ${JSON.stringify(row)}`);
      await shot('visit-stopped');
      const t1 = Date.now();
      await click('.mem-combo-item.stopped button');
      const picked = await until('the app selected once it runs', `(() => { const p = window.vetroAnalysis.mem().selectedProc; return p?.name === '${pkg}' ? p : null; })()`, 3 * 60_000);
      const pidof = (await sh(`pidof ${pkg}`)).trim();
      check(pidof.split(' ').includes(String(picked.pid)), `the selected process is the app's (${picked.pid}, pidof ${pidof})`);
      log(`opened from the list and selected in ${Date.now() - t1} ms: ${await ev("document.getElementById('mem-status').textContent")}`);
      await shot('visit-selected');
      log('PASS: a stopped app opened from the memory scanner');
    }
  } finally {
    await srv?.close();
    await closeChrome(proc, cdp, profile);
  }
});
