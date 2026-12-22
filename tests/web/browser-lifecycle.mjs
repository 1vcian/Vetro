#!/usr/bin/env node
// The page lifecycle in headless Chrome (ADR 0091), with the Linux demo and
// two cores (a core Worker of its own), on every CI run (tools/web-test.sh).
//
//   1. started: the machine is `running` and saves at rest ("boot finished").
//   2. hidden: a line typed, then the window minimised (the page hidden):
//      after HIDDEN_SAVE_MS the page asks for a save and the Worker takes it
//      ("page hidden"); shown again, `running`.
//   3. frozen: `Page.setWebLifecycleState` frozen, then active: the state
//      went through `frozen` and the shell answers afterwards.
//   4. crash: another line typed (after the hidden save), the renderer
//      crashed (`Page.crash`, as a discard or an out-of-memory kill ends a
//      page without `pagehide`), the page opened again: it resumes the
//      hidden save (its console has the first line, not the second) and
//      says the previous page ended without closing.
//   5. core: core 1's Worker throws: `stopped`, and the button "Resume from
//      the last save"; clicked, the page reloads and resumes that save, with
//      no "ended without closing" note (the stop was seen).
//   5b. a reload while the machine's Worker is inside a long step with the
//      saved machine's file open (ADR 0112): the browser lets the page go at
//      once and the Worker later; the new page waits for it, says so, and
//      resumes the saved machine (it used to take it for missing).
//   6. worker: the machine's Worker closes itself without an error: within
//      SILENT_MS the page is `silent` and says the phone has not answered.
//   7. one machine per site (ADR 0052; ADR 0091 amendment of 2026-12-19):
//      the tab closed and opened again at once starts; a second tab waits,
//      says so and runs no machine, then starts by itself when the first is
//      closed; an embedded phone whose lock another page holds for longer
//      than the wait says so on its note and starts when it is let go; a
//      page left for another one (kept in the back/forward cache with the
//      lock) is evicted when a new tab asks, and the new tab starts.
//
// Needs the threads build (tools/wasm-threads.sh) and target/guest-kernel.
// Chrome: VETRO_CHROME, otherwise the usual paths (SKIP without it; with
// VETRO_REQUIRE_BROWSER=1 an error).
//
//   node tests/web/browser-lifecycle.mjs

import { existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { appMounts, serve } from '../../tools/web-serve.mjs';
import { check, Fail, root, run } from './lib.mjs';
import { closeChrome, findChrome, launch, Page } from './chrome.mjs';
import { HIDDEN_SAVE_MS, SILENT_MS } from '../../web/app/lifecycle.mjs';
import { MACHINE_LOCK_WAIT_MS, MACHINE_WAIT_STATUS, MACHINE_WAIT_TEXT } from '../../web/app/launch.mjs';

const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));

/** A new tab on `url`; its Workers (nested ones too) followed: `workers` sessionId -> url. */
async function open(cdp, url) {
  const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
  const page = new Page(cdp, sessionId);
  await cdp.send('Page.enable', {}, sessionId);
  const workers = new Map();
  const sessions = new Set([sessionId]);
  cdp.events.add((method, params, session) => {
    if (method === 'Target.attachedToTarget' && sessions.has(session) && params.targetInfo.type === 'worker') {
      sessions.add(params.sessionId);
      workers.set(params.sessionId, params.targetInfo.url);
      cdp.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true }, params.sessionId).catch(() => {});
    }
    if (method === 'Target.detachedFromTarget') workers.delete(params.sessionId);
  });
  await cdp.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true }, sessionId);
  await cdp.send('Page.navigate', { url }, sessionId);
  return { page, targetId, workers };
}

const lifecycle = (page) => page.eval('window.vetroState?.lifecycle ?? null');

async function waitState(page, want, ms) {
  return page.waitFor(`lifecycle state ${want}`, async () => ((await lifecycle(page))?.state === want ? true : null), ms);
}

async function restoredOwn(page, what) {
  const boot = await page.waitFor(what, async () => (await page.state())?.boot, 120_000);
  check(boot.mode === 'snapshot', `${what}: started from ${boot.mode}, not the saved machine`);
  await waitState(page, 'running', 30_000);
  return boot;
}

run(async () => {
  const chrome = findChrome();
  if (!chrome) {
    if (process.env.VETRO_REQUIRE_BROWSER === '1') throw new Fail('Chrome not found (VETRO_CHROME)');
    console.log('SKIP: Chrome not found (VETRO_CHROME)');
    return;
  }
  check(existsSync(join(root, 'target/wasm32-unknown-unknown/release/vetro_wasm_threads.wasm')), 'the threads build is missing: tools/wasm-threads.sh');
  check(existsSync(join(root, 'target/guest-kernel/Image')), 'the guest kernel is missing: target/guest-kernel');
  const srv = await serve({ mounts: appMounts() });
  const profile = mkdtempSync(join(tmpdir(), 'vetro-chrome-lifecycle-'));
  const { proc, cdp } = await launch(chrome, profile);
  // Non-persistent disks: the Linux demo's disk overlay is saved apart from
  // the snapshot (ADR 0017); without it the snapshot alone is the machine.
  const q = new URLSearchParams({ os: 'linux', cpus: '2', persist: '0', automin: '5', cmdline: 'console=ttyAMA0 vetro.noautotest', autostart: '1' });
  const url = `${srv.url}/app/?${q}`;
  try {
    // 1. Started, saved at rest.
    let s = await open(cdp, url);
    let at = await s.page.until('# ');
    await waitState(s.page, 'running', 30_000);
    await s.page.waitFor('the save at rest', async () => (await s.page.state()).snapshots.length > 0 || null, 120_000);
    check((await lifecycle(s.page)).previous === null, 'a first visit: no previous page');
    console.log('started: running, saved at rest');

    // 2. Hidden: a save after HIDDEN_SAVE_MS, since something was typed.
    await s.page.type('echo LC-ONE-$((6*7))');
    at = await s.page.until('LC-ONE-42', at);
    const n = (await s.page.state()).snapshots.length;
    const { windowId } = await cdp.send('Browser.getWindowForTarget', { targetId: s.targetId });
    await cdp.send('Browser.setWindowBounds', { windowId, bounds: { windowState: 'minimized' } });
    await s.page.waitFor('the page hidden', async () => ((await s.page.eval('document.visibilityState')) === 'hidden') || null, 10_000);
    await waitState(s.page, 'hidden', 10_000);
    const hiddenSave = await s.page.waitFor('the hidden save', async () => (await s.page.state()).snapshots.slice(n).find((x) => x.why === 'page hidden'), HIDDEN_SAVE_MS + 90_000);
    await cdp.send('Browser.setWindowBounds', { windowId, bounds: { windowState: 'normal' } });
    await waitState(s.page, 'running', 10_000);
    console.log(`hidden: saved after ${HIDDEN_SAVE_MS / 1000} s hidden ("${hiddenSave.why}", ${hiddenSave.size} bytes); shown again: running`);

    // 3. Frozen and resumed.
    await cdp.send('Page.setWebLifecycleState', { state: 'frozen' }, s.page.s);
    await sleep(5000);
    await cdp.send('Page.setWebLifecycleState', { state: 'active' }, s.page.s);
    // Chrome hides a page it freezes and does not show it again when it
    // becomes active: the window shown again, as a visitor coming back does
    // (the console is drawn in animation frames, which a hidden page has none of).
    const visAfterFreeze = await s.page.eval('document.visibilityState');
    if (visAfterFreeze === 'hidden') {
      await cdp.send('Browser.setWindowBounds', { windowId, bounds: { windowState: 'minimized' } });
      await sleep(500);
      await cdp.send('Browser.setWindowBounds', { windowId, bounds: { windowState: 'normal' } });
      await s.page.waitFor('the page shown after the freeze', async () => ((await s.page.eval('document.visibilityState')) === 'visible') || null, 10_000);
    }
    await s.page.waitFor('resumed', async () => ((await lifecycle(s.page))?.log.some((x) => x.to === 'frozen') && ['running', 'hidden'].includes((await lifecycle(s.page)).state)) || null, 30_000);
    await s.page.type('echo LC-FROZEN-$((6*7))');
    at = await s.page.until('LC-FROZEN-42', at);
    console.log(`frozen, then resumed (visibility right after: ${visAfterFreeze}): ${JSON.stringify((await lifecycle(s.page)).log.slice(-2).map((x) => `${x.from}->${x.to}`))}, the shell answers`);

    // 4. A crash after one more line: the hidden save comes back, and the page says so.
    await s.page.type('echo LC-LATE-$((6*7))');
    at = await s.page.until('LC-LATE-42', at);
    const savedAt = (await s.page.state()).snapshots.at(-1).savedAt;
    // The renderer dies: no answer comes.
    cdp.send('Page.crash', {}, s.page.s).catch(() => {});
    await sleep(2000);
    await cdp.send('Target.closeTarget', { targetId: s.targetId }).catch(() => {});
    s = await open(cdp, url);
    const boot = await restoredOwn(s.page, 'the start after the crash');
    const after = await lifecycle(s.page);
    const note = await s.page.eval("document.getElementById('progress-note').textContent");
    check(after.previous === 'ended', `the previous page's end: ${after.previous}`);
    check(/ended without closing/.test(note) && /resumed from its last save/.test(note), `the note after the crash: ${JSON.stringify(note)}`);
    const tail = await s.page.consoleText();
    check(tail.includes('LC-ONE-42') && !tail.includes('LC-LATE-42'), 'the machine resumed is the hidden save (the first line there, the late one not)');
    console.log(`crashed and opened again: resumed the save of ${savedAt} (${boot.size} bytes); the page says: ${note}`);

    // 5. Core 1's Worker dies: stopped, and the way back.
    await s.page.waitFor('cores in parallel', async () => (await s.page.state())?.stats?.parallelCores === 2 || null, 60_000);
    const core = await s.page.waitFor('the core Worker attached', async () => [...s.workers].find(([, u]) => u.includes('core-worker'))?.[0] ?? null, 30_000);
    await cdp.send('Runtime.evaluate', { expression: "setTimeout(() => { throw new Error('test: the core Worker dies'); }, 0); 1" }, core);
    await waitState(s.page, 'stopped', 60_000);
    const resume = await s.page.eval("(() => { const b = document.getElementById('resume'); return { shown: !b.hidden, text: b.textContent }; })()");
    check(resume.shown && /^Resume from the last save/.test(resume.text), `the resume button: ${JSON.stringify(resume)}`);
    console.log(`a core Worker died: stopped (${(await lifecycle(s.page)).reason}); button "${resume.text}"`);
    await s.page.eval("document.getElementById('resume').click()");
    await sleep(2000);
    await restoredOwn(s.page, 'the start after Resume');
    check((await lifecycle(s.page)).previous === null, 'after a stop seen by the visitor the next start says nothing about the previous page');
    console.log('Resume: the saved machine is back, with no "ended" note');

    // 5b. The page reloaded while its machine's Worker is inside a long step
    // (as a restore, or a slice that waits for memory still arriving) and has
    // the saved machine's file open: the page's lock comes free at once, the
    // file only when the browser stops the Worker.
    await s.page.until('# ');
    const mine = await s.page.eval('window.vetroState.snapshots.at(-1)?.savedAt ?? window.vetroState.boot.savedAt');
    const busyWorker = await s.page.waitFor('the machine Worker attached', async () => [...s.workers].find(([, u]) => /\/app\/worker\.mjs/.test(u))?.[0] ?? null, 30_000);
    const holding = await cdp.send('Runtime.evaluate', {
      awaitPromise: true, returnByValue: true,
      expression: `(async () => {
        const d = await (await navigator.storage.getDirectory()).getDirectoryHandle('vetro-snapshots');
        const names = [];
        globalThis.heldInTest = [];
        for await (const [n, f] of d.entries()) if (n.endsWith('.snap')) { heldInTest.push(await f.createSyncAccessHandle()); names.push(n); }
        setTimeout(() => { const t = Date.now(); while (Date.now() - t < 60000); }, 50);
        return names;
      })()`,
    }, busyWorker);
    check(holding.result?.value?.length === 1, `the saved machine's file open in the old Worker: ${JSON.stringify(holding)}`);
    await sleep(500);
    await cdp.send('Page.reload', {}, s.page.s);
    await sleep(1000);
    const bootHeld = await restoredOwn(s.page, 'the start after a reload with the old Worker still busy');
    const waited = await s.page.waitFor('the wait counted', () => s.page.eval('window.vetroState.filesWaitedMs === undefined ? null : { ms: window.vetroState.filesWaitedMs, lock: window.vetroState.machineLock.waitedMs, said: window.vetroState.statusLog.filter((l) => l.includes("previous page to let go")).length }'), 30_000);
    check(bootHeld.savedAt === mine, `the machine resumed is not the one saved (${bootHeld.savedAt}, not ${mine})`);
    check(waited.ms > 300 && waited.said === 1, `the old Worker held nothing (this step no longer tests what it should), or the page did not say it waited: ${JSON.stringify(waited)}`);
    console.log(`reloaded while the old machine Worker was in a long step with the saved machine open: waited ${waited.ms} ms for it (${waited.lock} ms for the page's lock), said so, and resumed the save of ${bootHeld.savedAt}`);

    // 6. The machine's Worker gone without a word.
    at = await s.page.until('# ');
    const machine = await s.page.waitFor('the machine Worker attached', async () => [...s.workers].find(([, u]) => /\/app\/worker\.mjs/.test(u))?.[0] ?? null, 30_000);
    await cdp.send('Runtime.evaluate', { expression: 'setTimeout(() => close(), 0); 1' }, machine);
    await waitState(s.page, 'silent', SILENT_MS + 30_000);
    const silentNote = await s.page.eval("document.getElementById('progress-note').textContent");
    check(/has not answered/.test(silentNote), `the silent note: ${JSON.stringify(silentNote)}`);
    console.log(`the machine Worker closed: silent, the page says: ${silentNote}`);

    // 7. One machine per site (ADR 0052), and a page whose predecessor is
    // slow to let go (ADR 0091, amendment of 2026-12-19).
    // 7a. The tab closed and a new one opened at once (what step 5 of
    // browser-snapfile.mjs does): it starts, however long the old page took.
    await cdp.send('Target.closeTarget', { targetId: s.targetId });
    s = await open(cdp, url);
    await s.page.until('# ');
    await restoredOwn(s.page, 'the start right after the tab was closed');
    const reopened = await s.page.eval('window.vetroState.machineLock');
    console.log(`the tab closed and opened again at once: started after ${reopened.waitedMs} ms for the machine lock${reopened.waitedMs > MACHINE_LOCK_WAIT_MS ? ' (longer than the first wait: it would have been refused before the amendment)' : ''}`);
    // 7b. A second tab next to it: it waits and says so, with no machine of
    // its own (its Worker would open the same files); when the first tab is
    // closed, it starts by itself and the words go.
    const second = await open(cdp, url);
    await sleep(MACHINE_LOCK_WAIT_MS + 3000);
    const waiting = await second.page.eval("({ lock: window.vetroState.machineLock, boot: window.vetroState.boot, progress: document.getElementById('progress-text').textContent, status: document.getElementById('status')?.textContent })");
    check(waiting.lock?.waiting === true && waiting.progress === MACHINE_WAIT_TEXT && waiting.status === MACHINE_WAIT_STATUS, `the second tab: ${JSON.stringify(waiting)}`);
    check(!waiting.boot && ![...second.workers.values()].some((u) => /\/app\/worker\.mjs/.test(u)), 'the second tab started a machine next to the first');
    await cdp.send('Target.closeTarget', { targetId: s.targetId });
    s = second;
    await s.page.until('# ');
    await restoredOwn(s.page, 'the second tab once the first was closed');
    const after2 = await s.page.eval("({ lock: window.vetroState.machineLock, progress: document.getElementById('progress-text').textContent })");
    check(after2.lock.waiting === false && after2.lock.waitedMs > MACHINE_LOCK_WAIT_MS && after2.progress !== MACHINE_WAIT_TEXT, `the second tab after the first closed: ${JSON.stringify(after2)}`);
    console.log(`a second tab: waited (${JSON.stringify(waiting.progress)}), no machine; the first closed: started by itself after ${after2.lock.waitedMs} ms, the words gone`);
    // 7c. The visitor leaves the page for another one of the site, in the
    // same tab, then opens Vetro in a new tab: Chrome keeps the page left in
    // its back/forward cache with the lock held (more than 300 s measured,
    // phone-tests runs 50513616869 and 50515595842); the new page asks on
    // the machine channel, the cached page is evicted, and it starts.
    await s.page.eval("localStorage.removeItem('test-pagehide'); addEventListener('pagehide', (e) => localStorage.setItem('test-pagehide', String(e.persisted))); 1");
    await cdp.send('Page.navigate', { url: `${srv.url}/lock-elsewhere` }, s.page.s);
    await sleep(1000);
    const left = s;
    s = await open(cdp, url);
    await s.page.until('# ');
    await restoredOwn(s.page, 'the new tab after the page was left for another one');
    const afterLeft = await s.page.eval("({ lock: window.vetroState.machineLock, cached: localStorage.getItem('test-pagehide') })");
    check(afterLeft.cached === 'true', `the page left was not kept in the back/forward cache (pagehide persisted: ${afterLeft.cached}): this step no longer tests what it should`);
    check(afterLeft.lock.waitedMs < MACHINE_LOCK_WAIT_MS, `the new tab waited ${afterLeft.lock.waitedMs} ms for a page in the back/forward cache`);
    console.log(`the page left for another one (kept in the back/forward cache: ${afterLeft.cached}): a new tab started after ${afterLeft.lock.waitedMs} ms for the lock`);
    await cdp.send('Target.closeTarget', { targetId: left.targetId });
    // 7d. A holder that lets go well after the wait (a page going away
    // slowly), with an embedded phone: the frame says so on its note and
    // starts by itself when the lock comes free.
    await cdp.send('Target.closeTarget', { targetId: s.targetId });
    const holder = await open(cdp, `${srv.url}/lock-holder`);
    await holder.page.waitFor('the holder page', async () => (await holder.page.eval("document.readyState === 'complete'").catch(() => false)) || null, 30_000);
    await holder.page.eval("new Promise((ok) => navigator.locks.request('vetro-machine', () => { ok(1); return new Promise((r) => { window.letGo = r; }); }))");
    const host = await open(cdp, `${srv.url}/lock-host`);
    await host.page.waitFor('the host page', async () => (await host.page.eval("document.readyState === 'complete'").catch(() => false)) || null, 30_000);
    const frameUrl = `${srv.url}/app/?${new URLSearchParams({ os: 'linux', cpus: '1', persist: '0', cmdline: 'console=ttyAMA0 vetro.noautotest', autostart: '1', embed: '1' })}`;
    await host.page.eval(`(() => { const f = document.createElement('iframe'); f.id = 'f'; f.style.cssText = 'width:400px;height:700px'; f.src = ${JSON.stringify(frameUrl)}; document.body.append(f); return 1; })()`);
    const fw = (e) => host.page.eval(`document.getElementById('f').contentWindow.eval(${JSON.stringify(e)})`);
    const frameWait = await host.page.waitFor('the frame waiting', async () => fw("window.vetroState?.machineLock?.waiting ? { progress: document.getElementById('progress-text').textContent, note: !document.getElementById('embed-note').hidden, embed: document.documentElement.classList.contains('embed') } : null").catch(() => null), MACHINE_LOCK_WAIT_MS + 30_000);
    check(frameWait.progress === MACHINE_WAIT_TEXT && frameWait.note && frameWait.embed, `the embedded phone waiting: ${JSON.stringify(frameWait)}`);
    await sleep(5000);
    check(!(await fw('window.vetroState.boot')), 'the embedded phone started while the lock was held');
    const letGoAt = Date.now();
    await holder.page.eval('window.letGo(); 1');
    const frameBoot = await host.page.waitFor('the embedded phone started', async () => fw('window.vetroState.boot').catch(() => null), 120_000);
    const frameAfter = await fw("({ lock: window.vetroState.machineLock, progress: document.getElementById('progress-text').textContent })");
    check(frameAfter.lock.waiting === false && frameAfter.progress !== MACHINE_WAIT_TEXT, `the embedded phone after the holder let go: ${JSON.stringify(frameAfter)}`);
    console.log(`an embedded phone whose lock was held ${Math.round(frameAfter.lock.waitedMs / 1000)} s: its note said so, it started by itself (${frameBoot.mode}) ${Date.now() - letGoAt} ms after the holder let go`);
  } finally {
    await closeChrome(proc, cdp, profile);
    await srv.close();
  }
});
