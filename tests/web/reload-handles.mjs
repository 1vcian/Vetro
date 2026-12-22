#!/usr/bin/env node
// A page with a phone reloaded at awkward moments (ADR 0112): how long the
// saved data's OPFS files stay held by the old page's Workers, and whether the
// page after it resumes the visitor's phone. Chrome, the demo phone from the
// bucket (VETRO_MIRROR_QUERY), page isolated by its service worker.
//
// Two kinds of round for each moment:
//   probe  a probe tab queues for the machine lock before the reload; once it
//          has the lock, a Worker of its own tries every file under the
//          origin's OPFS each 20 ms: which were still held, and until when;
//   app    the reloaded page itself: did it resume this visitor's phone? When
//          not, one more visit: is that phone still there at all? These are
//          checked: every one must resume (VETRO_RELOAD_EXPECT=report: only told).
//
// VETRO_RELOAD_WHEN: moments (comma-separated, all by default);
// VETRO_RELOAD_N: rounds of each kind (default 5); VETRO_RELOAD_KINDS
// (probe,app). `oldWorkers` in a row is empty unless the app's Workers tell
// what they do on the channel `vetro-trace` (ADR 0112's measurement did).
//
//   node tests/web/reload-handles.mjs

import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { appMounts, serve } from '../../tools/web-serve.mjs';
import { check, Fail, run } from './lib.mjs';
import { closeChrome, findChrome, launch, Page } from './chrome.mjs';

const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));

const said = (re) => `(window.vetroState?.statusLog ?? []).some((l) => ${re}.test(l))`;

/**
 * The moments of the reload: `when`, evaluated in the page every 4 ms, then
 * `after` ms; `saved`: the visitor's own saved phone is there before;
 * `click`: Save state is clicked once `click` holds; `query`.
 */
const MOMENTS = {
  start: { saved: true, when: said('/Android image:/') },
  restoring: { saved: true, when: said('/restoring the snapshot/') },
  restoring300: { saved: true, when: said('/restoring the snapshot/'), after: 300 },
  shown: { saved: true, when: '!!window.vetroState?.boot' },
  running: { saved: true, when: '!!window.vetroState?.boot', after: 8000 },
  saving: { saved: true, click: '!!window.vetroState?.boot', when: said('/saving the snapshot in the background/'), after: 1500 },
  'saving-front': { saved: true, query: '&bgsave=0', click: '!!window.vetroState?.boot', when: "!document.getElementById('screen-busy').hidden", after: 1000 },
  downloading: { saved: false, when: '(window.vetroAndroid?.state().prebuilt?.loaded ?? 0) > 150e6' },
  arriving: { saved: false, query: '&lazy=1', when: '(window.vetroState?.stats?.lazy?.background ?? 0) > 200' },
};

const arm = (m) => `(() => {
  if (localStorage.getItem('reload-arm') !== '1') return;
  let clicked = false;
  const t = setInterval(() => {
    try {
      ${m.click ? `if (!clicked) { if (${m.click}) { clicked = true; document.getElementById('save').click(); } return; }` : ''}
      if (!(${m.when})) return;
    } catch { return; }
    clearInterval(t);
    setTimeout(() => {
      localStorage.setItem('reload-arm', '0');
      localStorage.setItem('reload-at', String(Date.now()));
      location.reload();
    }, ${m.after ?? 0});
  }, 4);
})()`;

const TRACE = `(() => {
  window.__trace = [];
  window.__tc = new BroadcastChannel('vetro-trace');
  window.__tc.onmessage = (e) => { window.__trace.push(e.data); if (window.__trace.length > 60000) window.__trace.splice(0, 30000); };
  return 1;
})()`;

const PROBE = `(() => {
  const worker = () => {
    onmessage = async () => {
      const t0 = Date.now();
      const held = {};
      let quiet = 0;
      while (quiet < 5 && Date.now() - t0 < 60000) {
        let busy = 0;
        const walk = async (d, p) => {
          for await (const [n, h] of d.entries()) {
            if (h.kind === 'directory') await walk(h, p + n + '/');
            else {
              try { (await h.createSyncAccessHandle()).close(); } catch (e) { if (e.name === 'NoModificationAllowedError') { busy++; held[p + n] = Date.now(); } }
            }
          }
        };
        await walk(await navigator.storage.getDirectory(), '').catch(() => {});
        quiet = busy ? 0 : quiet + 1;
        await new Promise((ok) => setTimeout(ok, 20));
      }
      postMessage(held);
    };
  };
  window.__probe = null;
  navigator.locks.request('vetro-machine', async () => {
    const got = Date.now();
    const w = new Worker(URL.createObjectURL(new Blob(['(' + worker + ')()'], { type: 'text/javascript' })));
    const held = await new Promise((ok) => { w.onmessage = (e) => ok(e.data); w.postMessage(0); });
    w.terminate();
    window.__probe = { got, held };
    await new Promise((ok) => { window.__letGo = ok; });
  });
  return 1;
})()`;

async function tab(cdp, url, script = null) {
  const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
  const page = new Page(cdp, sessionId);
  await cdp.send('Page.enable', {}, sessionId);
  if (script) await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: script }, sessionId);
  await cdp.send('Page.navigate', { url }, sessionId);
  return { page, targetId };
}

run(async () => {
  const chrome = findChrome();
  if (!chrome) throw new Fail('Chrome not found (VETRO_CHROME)');
  check(process.env.VETRO_MIRROR_QUERY, 'no VETRO_MIRROR_QUERY');
  const n = Number(process.env.VETRO_RELOAD_N ?? 5);
  const moments = (process.env.VETRO_RELOAD_WHEN ?? Object.keys(MOMENTS).join(',')).split(',');
  const kinds = (process.env.VETRO_RELOAD_KINDS ?? 'probe,app').split(',');
  const app = await serve({ mounts: appMounts(), port: Number(process.env.VETRO_RUN_PORT ?? 0), isolation: false });
  const origin = app.url.replace('127.0.0.1', 'localhost');
  const base = `${origin}/app/?os=android&${process.env.VETRO_MIRROR_QUERY}&embed=1&demo=1&threads=1`;
  const profile = mkdtempSync(join(process.env.VETRO_RUN_TMP ?? tmpdir(), 'reload-handles-'));
  const { proc, cdp } = await launch(chrome, profile, { webgl: true });
  const rows = [];
  try {
    const probe = await tab(cdp, `${origin}/reload-probe`);
    await sleep(1000);
    const pe = (e) => probe.page.eval(e);
    await pe(TRACE);
    const lockFree = () => probe.page.waitFor('the lock free', () => pe('navigator.locks.query().then((q) => q.held.length === 0 && q.pending.length === 0)'), 120_000);
    const close = async (t) => {
      await cdp.send('Target.closeTarget', { targetId: t.targetId }).catch(() => {});
      await lockFree();
      await sleep(3000);
    };
    const wipe = () => pe("(async () => { const r = await navigator.storage.getDirectory(); for (let k = 0; ; k++) { try { await r.removeEntry('vetro-snapshots', { recursive: true }); return 1; } catch (e) { if (e.name === 'NotFoundError') return 0; if (k > 50) throw e; await new Promise((ok) => setTimeout(ok, 100)); } } })()");
    const booted = (t, what) => t.page.waitFor(what, () => t.page.eval('window.vetroState?.boot ?? null').catch(() => null), 10 * 60_000);
    const statusLog = (t) => t.page.eval('window.vetroState.statusLog').catch(() => []);
    // The visitor's own saved phone: { savedAt }, made when missing.
    let own = null;
    const ensureOwn = async () => {
      if (own) return;
      const t = await tab(cdp, `${base}&lazy=0`);
      await booted(t, 'the phone to save');
      await sleep(10_000);
      await t.page.eval("document.getElementById('save').click()");
      own = await t.page.waitFor('the save', () => t.page.eval("window.vetroState.snapshots.at(-1)?.savedAt ?? null"), 5 * 60_000);
      await close(t);
      console.log(`the visitor's phone saved: ${own}`);
    };
    for (const name of moments) {
      const m = MOMENTS[name];
      for (const kind of kinds) {
        for (let i = 0; i < n; i++) {
          if (m.saved) await ensureOwn();
          else {
            await wipe();
            own = null;
          }
          await pe("localStorage.setItem('reload-arm', '1'); localStorage.removeItem('reload-at'); window.__trace.length = 0; 1");
          let t = await tab(cdp, `${base}${m.query ?? '&lazy=0'}`, arm(m));
          // (the probe queues once the app holds the lock)
          await probe.page.waitFor('the app holds the lock', () => pe("navigator.locks.query().then((q) => q.held.some((l) => l.name === 'vetro-machine'))"), 60_000);
          if (kind === 'probe') await pe(PROBE);
          const at = Number(await probe.page.waitFor('the reload', () => pe("localStorage.getItem('reload-at')"), 10 * 60_000));
          const row = { when: name, kind, round: i };
          if (kind === 'probe') {
            const r = await probe.page.waitFor('the probe', () => pe('window.__probe'), 120_000);
            row.lockMs = r.got - at;
            row.held = Object.fromEntries(Object.entries(r.held).map(([f, x]) => [f.replace(/[0-9a-f]{26,}/g, (h) => `${h.slice(0, 6)}~`), x - at]));
          } else {
            const b = await booted(t, 'the page after the reload');
            row.boot = { mode: b.mode, prebuilt: b.prebuilt, ms: Math.round(b.ms), savedAt: b.savedAt };
            row.filesWaitedMs = await t.page.waitFor('the wait told', () => t.page.eval('window.vetroState.filesWaitedMs === undefined ? null : [window.vetroState.filesWaitedMs]'), 15_000).then((x) => x[0], () => null);
            row.resumedMine = m.saved ? b.savedAt === own || (name.startsWith('saving') && !b.prebuilt && b.mode === 'snapshot') : null;
            const log = await statusLog(t);
            row.said = log.filter((l) => /not available|resuming at|not used|waiting for/.test(l)).map((l) => l.slice(0, 160));
          }
          // The old page's Workers after the reload: what each still did.
          const tr = await pe(`(() => {
            const at = ${at};
            const out = {};
            for (const x of window.__trace) {
              const w = (out[x.who] ??= { first: x.t - at, open: [] });
              if (w.first > 0) continue;
              if (x.ev === 'open') w.open.push(x.file);
              if (x.ev === 'close') w.open = w.open.filter((f) => f !== x.file);
              if (x.ev === 'status') w.status = [x.t - at, x.text];
              if (x.ev === 'beat') w.beat = x.t - at;
              if (x.ev === 'xhr<') { w.xhrN = (w.xhrN ?? 0) + (x.t > at ? 1 : 0); w.xhrMs = Math.max(w.xhrMs ?? 0, x.ms); }
              w.last = [x.t - at, x.ev];
            }
            return Object.fromEntries(Object.entries(out).filter(([, w]) => w.first <= 0));
          })()`);
          row.oldWorkers = tr;
          rows.push(row);
          console.log(`ROW ${JSON.stringify(row)}`);
          if (kind === 'app' && row.resumedMine === false) {
            // The visit after: the saved phone back, or gone for good?
            await close(t);
            t = await tab(cdp, `${base}&lazy=0`);
            const b = await booted(t, 'the visit after');
            row.later = { mode: b.mode, prebuilt: b.prebuilt, savedAt: b.savedAt, mine: b.savedAt === own };
            console.log(`LATER ${JSON.stringify(row.later)}`);
          }
          if (kind === 'app' && m.saved) {
            const b = row.boot;
            // Saved again (another time), or gone: made again before the next round.
            if (b.mode === 'snapshot' && !b.prebuilt) own = b.savedAt;
            else own = null;
          }
          if (kind === 'probe') {
            await cdp.send('Target.closeTarget', { targetId: t.targetId }).catch(() => {});
            await sleep(500);
            await pe('window.__letGo(); 1');
            await lockFree();
            await sleep(1000);
            if (name.startsWith('saving')) own = null;
          } else await close(t);
        }
      }
    }
  } finally {
    await closeChrome(proc, cdp, profile);
    await app.close();
  }
  for (const name of moments) {
    const p = rows.filter((r) => r.when === name && r.kind === 'probe').map((r) => Math.max(0, ...Object.values(r.held)));
    const a = rows.filter((r) => r.when === name && r.kind === 'app');
    console.log(`SUMMARY ${name}: files held after the reload in ${p.filter((x) => x > 0).length}/${p.length} (last freed, ms: ${p.join(' ')}); next page: ${a.map((r) => `${r.boot.mode}${r.boot.prebuilt ? ' ready-made' : ''}${r.resumedMine === false ? ` NOT MINE (the visit after: ${r.later.mine ? 'mine' : 'lost'})` : ''}`).join(', ')}`);
  }
  const bad = rows.filter((r) => r.kind === 'app' && (r.boot.mode !== 'snapshot' || r.resumedMine === false));
  check(process.env.VETRO_RELOAD_EXPECT === 'report' || !bad.length, `${bad.length} reloads did not resume the phone:\n${bad.map((r) => JSON.stringify(r)).join('\n')}`);
});
