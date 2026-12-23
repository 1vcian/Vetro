#!/usr/bin/env node
// What a first visitor meets on the app page (ADR 0110), in headless Chrome:
//   1. mobile: on a phone or tablet nothing is started or downloaded until
//      the visitor says so (page and embedded phone); `confirmed=1` and a
//      desktop, also in a narrow frame, start at once;
//   2. network: an empty Network tab says why, the sample capture shows
//      decrypted requests apart from the phone's own (never in its list or
//      its exports), and closes;
//   3. memory: an installed app that is not running is in the scanner's list,
//      opens from it and is selected once its process appears, the list read
//      again by itself, a bounded number of times;
//   4. adb: commands typed while an install runs say what they wait for, and
//      each output is under its own command;
//   5. files: at phone width no row of the file browser leaves the panel;
//   6. landing: the two buttons say what they open, and the page says what
//      the phone's internet needs.
//
// The page is the real one; the machine's Worker is a stand-in that records
// what the page sends and answers what each case needs, so no phone, wasm or
// kernel is involved. The Worker's own side is on the phone, in
// tests/web/android-analysis.mjs (`visit`).
//
// Chrome: VETRO_CHROME, otherwise the usual paths (SKIP without it; with
// VETRO_REQUIRE_BROWSER=1 an error).

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { serve } from '../../tools/web-serve.mjs';
import { closeChrome, findChrome, launch, openPage } from './chrome.mjs';
import { check, Fail, root, run } from './lib.mjs';

const shotDir = process.argv.includes('--shots') ? process.argv[process.argv.indexOf('--shots') + 1] : null;

/** Stands in for the machine's Worker: `fake.posts`, `fake.emit(msg)`, `fake.on(msg)`. */
const FAKE_WORKER = `(() => {
  const fake = (window.fake = { posts: [], started: 0, on: null, emit: () => {} });
  window.Worker = class {
    constructor(url) {
      if (!String(url).includes('worker.mjs')) return;
      fake.started++;
      fake.emit = (data) => this.onmessage?.({ data });
    }
    postMessage(msg) { fake.posts.push(msg); fake.on?.(msg); }
    addEventListener() {}
    terminate() {}
  };
})();`;

const DESKTOP = { ua: 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36', touch: 0, uad: { brands: [{ brand: 'Google Chrome' }], mobile: false } };
const PHONE = { ua: 'Mozilla/5.0 (Linux; Android 15; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Mobile Safari/537.36', touch: 5, uad: { brands: [{ brand: 'Google Chrome' }], mobile: true } };
const IPAD = { ua: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15', touch: 5 };
const as = ({ ua, touch, uad }) => `(() => { const n = Navigator.prototype;
  Object.defineProperty(n, 'userAgent', { get: () => ${JSON.stringify(ua)} });
  Object.defineProperty(n, 'maxTouchPoints', { get: () => ${touch} });
  Object.defineProperty(n, 'userAgentData', { get: () => (${uad ? JSON.stringify(uad) : 'undefined'}) });
  Object.defineProperty(n, 'deviceMemory', { get: () => 8 }); })();`;

// One core: no isolation reload. Local, missing image and catalog: nothing from the bucket.
const LOCAL = 'cpus=1&manifest=/aosp-missing/manifest.json&catalog=/catalog-missing.json';

run(async () => {
  const chrome = findChrome();
  if (!chrome) {
    if (process.env.VETRO_REQUIRE_BROWSER === '1') throw new Fail('Chrome not found (VETRO_CHROME)');
    console.log('SKIP: Chrome not found (VETRO_CHROME)');
    return;
  }
  const profile = mkdtempSync(join(tmpdir(), 'vetro-chrome-visit-'));
  const host = mkdtempSync(join(tmpdir(), 'vetro-visit-host-'));
  writeFileSync(join(host, 'index.html'), `<!doctype html><title>A site</title><iframe id="f" src="/app/?embed=1&${LOCAL}" style="width:260px;height:480px;border:0"></iframe>`);
  const requests = [];
  const srv = await serve({
    mounts: [['/host/', host], ['/site/', join(root, 'web/site')], ['/app/', join(root, 'web/app')], ['/node/', join(root, 'web/node')]],
    onRequest: (r) => requests.push(r.path),
  });
  const { proc, cdp } = await launch(chrome, profile);
  const wait = (ms) => new Promise((ok) => setTimeout(ok, ms));
  const open = async (path, { device = DESKTOP, width = 1400, height = 1000 } = {}) => {
    requests.length = 0;
    const { page, targetId } = await openPage(cdp, 'about:blank', { before: as(device) + FAKE_WORKER });
    await cdp.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false }, page.s);
    await cdp.send('Page.navigate', { url: `${srv.url}${path}` }, page.s);
    page.close = () => cdp.send('Target.closeTarget', { targetId });
    page.shot = async (name) => {
      if (!shotDir) return;
      const r = await cdp.send('Page.captureScreenshot', { format: 'png' }, page.s);
      writeFileSync(join(shotDir, `${name}.png`), Buffer.from(r.data, 'base64'));
    };
    return page;
  };
  const started = (page, what) => page.waitFor(`${what}: the machine starts`, () => page.eval('window.fake?.started === 1 && window.fake.posts.length > 0'), 30_000);
  /** A real click on `sel`. */
  const click = async (page, sel) => {
    const p = await page.eval(`(() => { const e = document.querySelector(${JSON.stringify(sel)}); if (!e) return null;
      e.scrollIntoView({ block: 'center' }); const r = e.getBoundingClientRect(); const x = r.left + r.width / 2, y = r.top + r.height / 2;
      const h = document.elementFromPoint(x, y); return { x, y, hit: h === e || e.contains(h) }; })()`);
    check(p?.hit, `${sel} is shown and under the click: ${JSON.stringify(p)}`);
    for (const type of ['mousePressed', 'mouseReleased']) await cdp.send('Input.dispatchMouseEvent', { type, x: p.x, y: p.y, button: 'left', clickCount: 1 }, page.s);
  };
  try {
    // 1. A phone or tablet is asked before anything starts.
    const CONFIRM = `(() => { const c = document.getElementById('confirm'); if (!c || document.readyState !== 'complete' || !window.vetroState?.support) return null;
      const r = c.getBoundingClientRect();
      return { shown: c.checkVisibility(), text: c.textContent.replace(/\\s+/g, ' ').trim(), video: document.getElementById('confirm-video').href,
        inside: r.left >= 0 && r.right <= innerWidth && r.top >= 0 && r.bottom <= innerHeight, wide: document.documentElement.scrollWidth > innerWidth,
        started: window.fake.started, notice: document.getElementById('unsupported').checkVisibility() }; })()`;
    for (const [what, path, device, size] of [
      ['a phone', `/app/?${LOCAL}`, PHONE, { width: 390, height: 780 }],
      ['an iPad', `/app/?${LOCAL}`, IPAD, { width: 820, height: 1100 }],
      ['a phone, embedded', `/app/?embed=1&${LOCAL}`, PHONE, { width: 300, height: 600 }],
    ]) {
      const page = await open(path, { device, ...size });
      const c = await page.waitFor(`${what}: the question`, () => page.eval(CONFIRM), 30_000);
      check(c.shown && c.inside && !c.wide && /needs desktop Chrome or Edge/.test(c.text) && /0\.7 GB/.test(c.text) && c.video.startsWith('https://www.youtube.com/'), `${what}: ${JSON.stringify(c)}`);
      await wait(4000); // longer than an embedded note stays by itself
      const later = await page.eval(CONFIRM);
      check(later.shown && later.started === 0, `${what}: still asking, nothing started: ${JSON.stringify(later)}`);
      const big = requests.filter((r) => /\.wasm$|\/aosp-missing\/|\/fdroid\//.test(r) && !r.endsWith('manifest.json'));
      check(big.length === 0, `${what}: downloads before the answer: ${big}`);
      await page.shot(`confirm-${what.replace(/\W+/g, '-')}`);
      await click(page, '#confirm-go');
      await started(page, what);
      check(!(await page.eval(CONFIRM)).shown, `${what}: the question goes once answered`);
      console.log(`mobile: ${what}: asked first, nothing started or downloaded; starts on "Download and continue"`);
      await page.close();
    }
    for (const [what, path, device] of [
      ['a desktop', `/app/?${LOCAL}`, DESKTOP],
      ['a desktop window as narrow as a phone', `/app/?${LOCAL}`, DESKTOP],
      ['a phone whose embedding page asked (confirmed=1)', `/app/?embed=1&confirmed=1&${LOCAL}`, PHONE],
    ]) {
      const page = await open(path, { device, ...(what.includes('narrow') ? { width: 360, height: 700 } : {}) });
      await started(page, what);
      check(!(await page.eval(CONFIRM)).shown, `${what}: no question`);
      console.log(`mobile: ${what}: starts at once`);
      await page.close();
    }
    {
      const page = await open('/host/');
      const f = await page.waitFor('a narrow frame on a desktop page', () => page.eval(`(() => { const w = document.getElementById('f')?.contentWindow;
        return w?.fake?.started ? { started: w.fake.started, asked: w.document.getElementById('confirm').checkVisibility(), width: w.innerWidth } : null; })()`), 30_000);
      check(f.started === 1 && !f.asked && f.width === 260, `the narrow frame: ${JSON.stringify(f)}`);
      console.log('mobile: a 260-pixel frame on a desktop page: starts at once');
      await page.close();
    }

    // The rest on one desktop page with a phone that is "ready".
    const page = await open(`/app/?net=offline&${LOCAL}`);
    await started(page, 'the desktop page');
    await page.eval(`(() => {
      window.installed = ['com.bytehamster.flowitgame'];
      window.running = [{ pid: 300, uid: 1000, comm: 'system_server', name: 'system_server' }, { pid: 410, uid: 10050, comm: 'ndroid.systemui', name: 'com.android.systemui' }];
      window.hold = [];
      window.fake.on = (msg) => {
        const later = (f, ms = 20) => setTimeout(f, ms);
        if (msg.type === 'inspect' && msg.op === 'mem-processes') later(() => fake.emit({ type: 'inspect-reply', id: msg.id, ok: true, result: { ok: true, processes: window.running.map((p) => ({ ...p })) } }));
        if (msg.type !== 'adb') return;
        if (window.manual) return window.hold.push(msg);
        const reply = (result) => later(() => { fake.emit({ type: 'adb-started', id: msg.id }); fake.emit({ type: 'adb-reply', id: msg.id, ok: true, ms: 1, result }); });
        if (msg.op === 'open') {
          window.opened = msg.package;
          // The process appears some time after "am start" has answered.
          later(() => window.running.push({ pid: 777, uid: 10077, comm: 'ster.flowitgame', name: msg.package }), 3000);
          return reply({ component: msg.package + '/.Main', start: '' });
        }
        if (/^pm list packages|^cmd package list/.test(msg.cmd)) return reply({ stdout: window.installed.map((p) => 'package:' + p + ' versionCode:1\\n').join(''), stderr: '', exitCode: 0 });
        reply({ stdout: '', stderr: '', exitCode: 0 });
      };
      fake.emit({ type: 'adb-status', state: 'ready', devices: [{ serial: 'fake', model: 'fake' }] });
      document.getElementById('tools').open = true;
      return true;
    })()`);

    // 2. The empty Network tab, and the sample.
    const NET = `(() => { const $ = (id) => document.getElementById(id); const v = (id) => $(id).checkVisibility();
      return { empty: v('net-empty'), offline: v('net-empty-offline'), text: $('net-empty').innerText.replace(/\\s+/g, ' '), link: $('net-empty-offline').querySelector('a').getAttribute('href'),
        sample: v('net-sample'), banner: $('net-sample').innerText.replace(/\\s+/g, ' '), hosts: [...document.querySelectorAll('#net-table tbody tr')].map((r) => r.children[3].textContent),
        tls: document.querySelectorAll('#net-table tbody .tls-mark').length, tab: $('tab-count-net').textContent, info: $('net-info').textContent, tlsBar: v('net-tls-bar'),
        exports: ['net-har', 'net-pcap', 'net-clear', 'net-keys', 'net-pcap-keys'].map((id) => !$(id).disabled), detail: $('net-detail').innerText }; })()`;
    let n = await page.eval(NET);
    check(n.empty && n.offline && /no internet/.test(n.text) && /Vetro Connect/.test(n.text) && n.link === '../docs/internet.html' && !n.sample, `the empty tab: ${JSON.stringify(n)}`);
    check(!requests.some((r) => r.includes('sample-traffic.json')), 'the sample is not downloaded before the click');
    await page.eval("document.getElementById('analysis-box').scrollIntoView()");
    await page.shot('net-empty');
    await click(page, '#net-sample-load');
    n = await page.waitFor('the sample', async () => { const x = await page.eval(NET); return x.sample && x.detail ? x : null; }, 15_000)
      .catch(async (e) => { throw new Fail(`${e.message}: ${JSON.stringify(await page.eval(NET))}`); });
    await page.eval("document.getElementById('analysis-box').scrollIntoView()");
    await page.shot('net-sample');
    check(!n.empty && n.hosts.length > 0 && n.hosts.every((h) => h === 'https-fixture.vetro.test') && n.tls === n.hosts.length, `the sample's requests, all decrypted: ${JSON.stringify(n.hosts)}`);
    check(/Sample capture, not this phone's traffic/.test(n.banner) && /^sample: /.test(n.info) && n.tab === '' && !n.tlsBar, `the sample is labelled, and not counted as the phone's: ${JSON.stringify(n)}`);
    check(n.exports.every((on) => !on), `exports and Clear are off while the sample is shown: ${n.exports}`);
    check(/HTTPS decrypted from outside/.test(n.detail) && /Response/.test(n.detail), `the first request's detail: ${n.detail.slice(0, 300)}`);
    // The phone's own traffic arrives meanwhile: counted on the tab, not shown among the sample's.
    await page.eval(`(() => { const row = { i: 0, method: 'GET', url: 'http://live.example/x', host: 'live.example', path: '/x', status: 200, reason: 'OK', secure: false, mime: 'text/plain',
        reqBytes: 0, reqKind: 'empty', respBytes: 3, respKind: 'text', client: '10.0.2.15:1', server: '198.18.0.1:80', resolvedName: null, flow: 1, timings: { startedUs: 1000, totalUs: 10, blockedUs: null, dnsUs: null, connectUs: 1, sendUs: 1, waitUs: 1, receiveUs: 1 } };
      window.liveList = { frames: 1, requests: [row], dns: [], tls: [] };
      fake.emit({ type: 'analysis', requests: window.liveList, timeline: { inputs: [], effects: [], windowUs: 3e6 }, capture: { on: true, frames: 9, bytes: 100, dropped: 0 } }); return true; })()`);
    n = await page.eval(NET);
    check(n.sample && !n.hosts.includes('live.example') && n.tab === '(1)' && n.exports.every((on) => !on), `live traffic is not mixed into the sample: ${JSON.stringify(n)}`);
    await click(page, '#net-sample-close');
    n = await page.eval(NET);
    check(!n.sample && !n.empty && n.hosts.join() === 'live.example' && n.exports.slice(0, 3).every(Boolean) && n.tlsBar && n.detail.trim() === '', `the sample closed: ${JSON.stringify(n)}`);
    check((await page.eval("fake.posts.filter((m) => m.type === 'inspect' && m.op === 'request').length")) === 0, 'the sample asks the Worker nothing');
    // Cleared: the empty state is back, and now for a phone that is online.
    await page.eval("fake.emit({ type: 'analysis', requests: { frames: 0, requests: [], dns: [], tls: [] }, timeline: { inputs: [], effects: [], windowUs: 3e6 }, capture: { on: true, frames: 0, bytes: 0, dropped: 0 } })");
    check((await page.eval(NET)).empty, 'cleared: the empty state again');
    await page.eval('window.vetroAnalysis.mem().app.net.setOnline(true)');
    n = await page.eval(NET);
    check(n.empty && !n.offline && /No requests yet/.test(n.text) && /Decrypt HTTPS/.test(n.text), `the empty tab online: ${n.text}`);
    console.log('network: the empty tab says why; the sample is labelled, apart from the live list and its exports, and closes');

    // 3. The memory scanner's list.
    await click(page, '#tabs [data-tab="mem"]');
    await page.waitFor('the process list and the installed apps', () => page.eval("window.vetroAnalysis.mem().processes.length === 2 && window.vetroAnalysis.mem().installedApps.has('com.bytehamster.flowitgame')"), 15_000);
    await click(page, '#mem-proc-input');
    await page.eval("(() => { const i = document.getElementById('mem-proc-input'); i.value = 'flowit'; i.dispatchEvent(new Event('input')); })()");
    const LIST = "[...document.querySelectorAll('#mem-proc-list li')].map((l) => ({ cls: l.className, text: l.innerText.replace(/\\s+/g, ' ').trim(), open: !!l.querySelector('button') }))";
    const list = await page.eval(LIST);
    check(list.length === 1 && /stopped/.test(list[0].cls) && /not running/i.test(list[0].text) && /flowitgame/.test(list[0].text) && list[0].open, `the stopped app in the list: ${JSON.stringify(list)}`);
    await page.shot('mem-stopped');
    const loads = () => page.eval("fake.posts.filter((m) => m.op === 'mem-processes').length");
    const before = await loads();
    await click(page, '.mem-combo-item.stopped button');
    const picked = await page.waitFor('the app selected once it runs', () => page.eval(`(() => { const m = window.vetroAnalysis.mem(); return m.selectedProc?.pid === 777 && !m.comboOpen
      ? { opened: window.opened, box: document.getElementById('mem-proc-input').value, status: document.getElementById('mem-status').textContent } : null; })()`), 20_000);
    check(picked.opened === 'com.bytehamster.flowitgame' && picked.box.includes('777') && /is running \(PID 777\)/.test(picked.status), `opened and selected: ${JSON.stringify(picked)}`);
    const after = await loads();
    check(after - before >= 2 && after - before <= 6, `the list read again until the process appeared (${after - before} times)`);
    await wait(5000);
    check((await loads()) === after, 'and not after it');
    console.log(`memory: the stopped app is listed, opens, and is selected once it runs (${after - before} reads, none after)`);

    // 4. The adb line during an install.
    await page.eval("(() => { window.manual = true; window.vetroAndroid.install(new Uint8Array([1, 2, 3]).buffer, 'app.apk').catch(() => {}); return true; })()");
    const type = (cmd) => page.eval(`(() => { document.getElementById('adb-cmd').value = ${JSON.stringify(cmd)}; document.getElementById('adb-shell').requestSubmit(); })()`);
    const out = () => page.eval("document.getElementById('adb-out').textContent");
    await page.waitFor('the install at the Worker', () => page.eval("hold.some((m) => m.op === 'install')"), 5000);
    await page.eval("fake.emit({ type: 'adb-started', id: hold.find((m) => m.op === 'install').id })");
    await type('echo one');
    await type('echo two');
    const queued = await out();
    check(queued.split('\n').slice(0, 2).every((l) => /\[queued.*waiting for an app install\]/.test(l)), `both commands say what they wait for: ${JSON.stringify(queued)}`);
    await page.eval("document.getElementById('android-dev').scrollIntoView()");
    await page.shot('adb-queued');
    await page.eval("(() => { const id = (c) => hold.find((m) => m.cmd === c || m.op === c).id; fake.emit({ type: 'adb-reply', id: id('install'), ok: false, error: 'not an APK' }); fake.emit({ type: 'adb-started', id: id('echo one') }); })()");
    // The seconds come with the page's own timer.
    await page.waitFor('one runs, one waits', async () => {
      const mid = (await out()).split('\n');
      return /^\$ echo one {2}\[running, \d+ s\]$/.test(mid[0]) && /^\$ echo two {2}\[queued.*waiting for another command\]$/.test(mid[1]);
    }, 10_000).catch(async (e) => { throw new Fail(`${e.message}: ${JSON.stringify(await out())}`); });
    await page.eval("(() => { const id = (c) => hold.find((m) => m.cmd === c).id; fake.emit({ type: 'adb-reply', id: id('echo one'), ok: true, ms: 1, result: { stdout: 'one\\n', stderr: '', exitCode: 0 } }); fake.emit({ type: 'adb-started', id: id('echo two') }); fake.emit({ type: 'adb-reply', id: id('echo two'), ok: true, ms: 1, result: { stdout: 'two', stderr: '', exitCode: 3 } }); })()");
    await page.waitFor('each output under its own command', async () => (await out()) === '$ echo one\none\n$ echo two\ntwo[exit code 3]\n', 5000)
      .catch(async (e) => { throw new Fail(`${e.message}: ${JSON.stringify(await out())}`); });
    console.log('adb: queued and running are said, each output is under its own command');

    // 5. The file browser at phone width.
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 375, height: 800, deviceScaleFactor: 1, mobile: false }, page.s);
    const f = await page.eval(`(async () => {
      document.getElementById('files-box').hidden = false;
      const panel = window.vetroFiles.panel;
      const stat = (kind, size) => ({ kind, mode: kind === 'dir' ? 0o771 : 0o660, uid: 10123, gid: 10123, size, mtime: 1766000000, link: null, selinux: null });
      const dirs = { '/data/data': [{ name: 'com.bytehamster.flowitgame', stat: stat('dir', 0) }, { name: 'com.android.providers.userdictionary.with.a.long.name', stat: stat('dir', 0) }],
        '/data/data/com.android.providers.userdictionary.with.a.long.name': [{ name: 'a-database-with-a-rather-long-name.db-journal', stat: stat('file', 123456789) }] };
      panel.rpc = async (op, a) => (op === 'list' ? dirs[a.path] ?? [] : null);
      await panel.setRoots(['/data/data']);
      for (const d of Object.keys(dirs)) await panel.expand(d);
      const tree = document.getElementById('files-tree');
      const edge = tree.getBoundingClientRect().left + tree.clientLeft + tree.clientWidth;
      return { rows: [...tree.querySelectorAll('.fnode')].map((r) => ({ path: r.dataset.path, over: Math.max(...[...r.children].map((c) => c.getBoundingClientRect().right)) - edge,
          name: r.querySelector('.fname').getBoundingClientRect().width, meta: r.querySelector('.fmeta')?.checkVisibility() ?? null })),
        scroll: tree.scrollWidth - tree.clientWidth, treeOver: tree.getBoundingClientRect().right - innerWidth };
    })()`);
    await page.eval("document.getElementById('files-tree').scrollIntoView({ block: 'center' })");
    await page.shot('files-narrow');
    check(f.rows.length === 4 && f.rows.every((r) => r.over <= 0.5 && r.name >= 100 && r.meta !== false) && f.scroll <= 0 && f.treeOver <= 0, `the rows inside the panel at 375 pixels: ${JSON.stringify(f)}`);
    console.log('files: at 375 pixels every row fits the panel, names and details shown');
    await page.close();

    // 6. The landing page.
    for (const [width, height] of [[1400, 1000], [375, 800]]) {
      const l = await open('/site/', { width, height });
      const got = await l.waitFor('the landing page', () => l.eval(`(() => { if (document.readyState !== 'complete') return null;
        const under = (href) => { const a = document.querySelector('.hero .cta a[href="' + href + '"]'); const d = document.getElementById(a.getAttribute('aria-describedby'));
          return { text: d.textContent, shown: d.checkVisibility(), below: d.getBoundingClientRect().top >= a.getBoundingClientRect().bottom }; };
        const note = document.getElementById('offline-note');
        return { analysis: under('app/'), live: under('live/'), note: note.textContent, noteShown: note.checkVisibility(), link: note.querySelector('a').getAttribute('href'), wide: document.documentElement.scrollWidth > innerWidth }; })()`), 15_000);
      await l.shot(`landing-${width}`);
      check([got.analysis, got.live].every((x) => x.shown && x.below) && /memory scanner, network and file/.test(got.analysis.text) && /Just the phone.*embed/.test(got.live.text), `the buttons explained: ${JSON.stringify(got)}`);
      check(got.noteShown && /starts offline/.test(got.note) && /Vetro Connect/.test(got.note) && got.link === '#internet' && !got.wide, `the note on the phone's internet: ${JSON.stringify(got)}`);
      await l.close();
    }
    console.log('landing: a line under each button, and what the phone\'s internet needs');
    console.log('first visit: ok');
  } finally {
    await closeChrome(proc, cdp, profile);
    srv.close?.();
    rmSync(host, { recursive: true, force: true });
  }
});
