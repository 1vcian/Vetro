#!/usr/bin/env node
// The embedded Android phone isolated by Document-Isolation-Policy (ADR 0076),
// on the build VM through its queue (tools/remote/README.md): the app served
// WITHOUT isolation headers (as GitHub Pages) on localhost, in a frame of a
// host page on 127.0.0.1 (another site) that sends none either, the phone
// read from the VM's mirror of the bucket (or the bucket with --bucket).
//
//   --check (the default): three cases, each in a fresh Chrome profile:
//     demo     `embed=1&demo=1`: the frame isolates itself after one reload,
//              the cores `auto` gives come online (4 on 8 threads), the
//              launcher in front, Flowit (on the demo phone already) opened
//              at the host's request (`vetro:open-app`), and the
//              guest's own time still moving 60 s later (/proc/uptime; the
//              install freeze of 2026-12-04 needed several cores and an
//              install and stopped it);
//     app      `embed=1&app=minesweeper`: the same with Minesweeper in front
//              and Chromium (the catalog's one app on no ready-made phone:
//              Minesweeper's phone is the demo phone, with Flowit) INSTALLED
//              and opened at the host's request;
//     dip=0    `embed=1&demo=1&dip=0`: not isolated, no reload, one core.
//   --path one|auto: tools/aosp/live-path.mjs --embed on this server (the
//     user's path; `one` is `dip=0`), --minutes 8, results in --out.
//
// In a vm-run.sh job: ports from $VETRO_RUN_PORT (the app; the host page on
// the next one), Chrome profiles in $VETRO_RUN_TMP, the mirror from
// $VETRO_MIRROR_QUERY. Needs both wasm builds.
//
//   tools/remote/vm-run.sh --weight 2 functional dip 60 -- sh -c \
//     'cargo build --release --target wasm32-unknown-unknown -p vetro-wasm && tools/wasm-threads.sh && node tests/web/android-dip-embed.mjs'

import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { availableParallelism, tmpdir } from 'node:os';
import { join } from 'node:path';
import { appMounts, serve } from '../../tools/web-serve.mjs';
import { autoCpus } from '../../web/app/launch.mjs';
import { check, Fail, run } from './lib.mjs';
import { closeChrome, findChrome, launch, openFramed, openPage, serveHost } from './chrome.mjs';

const arg = (name, def) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : def;
};
const STATS = `(() => { const s = window.vetroState?.stats ?? {}; return { guestSecs: s.guestSecs ?? 0, steps: Number(s.steps ?? 0), speed: s.speed ?? null, aheadMs: s.aheadMs ?? null, visibility: document.visibilityState }; })()`;
const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));
const OUT = arg('out', 'out/dip-embed');
mkdirSync(OUT, { recursive: true });

async function phoneCase(cdp, hostUrl, frameUrl, { label, front, install, isolatedExpected, top = false, viaAdb = false, settings = false }) {
  const t0 = Date.now();
  const secs = () => ((Date.now() - t0) / 1000).toFixed(1);
  // `top`: the same page at the top level (the standalone page, isolated by
  // the worker's COOP/COEP), for comparison.
  const { host, frame, targetId, done } = top
    ? await openPage(cdp, frameUrl).then(({ page, targetId: t }) => ({ host: null, frame: page, targetId: t, done: () => {} }))
    : await openFramed(cdp, hostUrl, frameUrl);
  const ev = (e) => frame.eval(e);
  const sh = async (cmd) => (await ev(`window.vetroAndroid.shell(${JSON.stringify(cmd)})`))?.stdout ?? '';
  const r = { label, url: frameUrl };
  try {
    const boot = await frame.waitFor('restored', async () => {
      const st = await ev('window.vetroState ?? null').catch(() => null);
      if (st?.stopped) throw new Fail(`machine stopped: ${JSON.stringify(st.stopped)}`);
      return st?.boot ?? null;
    }, 15 * 60_000);
    r.readyS = Number(secs());
    r.boot = { mode: boot.mode, prebuilt: boot.prebuilt };
    Object.assign(r, await ev(`({ coi: crossOriginIsolated, nav: performance.getEntriesByType('navigation')[0]?.type, threads: navigator.hardwareConcurrency })`));
    await frame.waitFor('adb', async () => (await ev('window.vetroAndroid.state().adb.state').catch(() => null)) === 'ready', 15 * 60_000);
    r.adbS = Number(secs());
    const co = await frame.waitFor('cores brought online or kept parked', async () => (await ev('window.vetroState.stats?.coresOnline ?? null').catch(() => null)), 5 * 60_000);
    r.coresOnline = co;
    r.guestOnline = (await sh('cat /sys/devices/system/cpu/online')).trim();
    r.parallelCores = await ev('window.vetroState.stats?.parallelCores ?? null');
    r.readyMessages = host ? await host.eval('window.vetroReady') : null;
    const focus = async () => (await sh('dumpsys window | grep mCurrentFocus')).trim();
    if (front) {
      r.front = await frame.waitFor(`${front} in front`, async () => { const f = await focus(); return f.includes(front) ? f : null; }, 4 * 60_000)
        .catch(async (e) => `not in front: ${await focus()} (${e.message.split('\n')[0]})`);
    }
    // The guest's own time 60 s later (uptime: not moved by the page's
    // clock setting, which `date` is), the machine still answering adb, and
    // the host's load (the queue runs up to three jobs side by side: a
    // loaded VM slows guest time, a frozen phone stops it).
    const up = async () => Number((await sh('cat /proc/uptime')).trim().split(/\s+/)[0]);
    const s0 = await ev(STATS);
    const c0 = await up();
    const w0 = Date.now();
    await sleep(60_000);
    const c1 = await up();
    const { loadavg } = await import('node:os');
    const s1 = await ev(STATS);
    r.clock = { guestS: Math.round((c1 - c0) * 10) / 10, wallS: (Date.now() - w0) / 1000, hostLoad: loadavg()[0].toFixed(1),
      // The page's own view of the same 60 s: guest seconds it ran, its
      // instructions per second, the guest CPU speed (ADR 0051), the
      // frame's visibility (a hidden or throttled frame would show here).
      pageGuestS: Math.round((s1.guestSecs - s0.guestSecs) * 10) / 10, mips: Math.round((s1.steps - s0.steps) / 1e6 / ((Date.now() - w0) / 1000)),
      speed: s1.speed, aheadMs: s1.aheadMs, visibility: s1.visibility };
    if (settings) {
      // --compare: one action both phones have (the ordinary page's
      // demo=1 is not the demo phone: it has no Flowit): Settings, started
      // with adb, until it has the focus.
      const ti = Date.now();
      await sh('am start -a android.settings.SETTINGS >/dev/null 2>&1');
      r.settings = { front: await frame.waitFor('Settings in front', async () => { const f = await focus(); return f.includes('com.android.settings') ? f : null; }, 3 * 60_000)
        .catch(async () => `not in front: ${await focus()}`) };
      r.settings.s = (Date.now() - ti) / 1000;
    }
    if (install) {
      const apps = await frame.waitFor('the catalog', async () => (await ev('window.vetroCatalog?.state().apps ?? null').catch(() => null))?.length ? await ev('window.vetroCatalog.state().apps') : null, 120_000);
      const want = apps.find((a) => a.id === install);
      check(want, `catalog: no app ${install}`);
      const had = (await sh(`pm path ${want.package}`)).includes('package:');
      const ti = Date.now();
      // viaAdb (--compare): the same action on both pages, started with adb
      // (the ordinary page has no embed API).
      if (viaAdb) await sh(`monkey -p ${want.package} -c android.intent.category.LAUNCHER 1`);
      else if (host) await host.eval(`document.getElementById('f').contentWindow.postMessage({ type: 'vetro:open-app', app: ${JSON.stringify(install)} }, '*')`);
      else await frame.eval(`window.postMessage({ type: 'vetro:open-app', app: ${JSON.stringify(install)} }, '*')`);
      r.install = { app: install, package: want.package, hadIt: had };
      r.install.front = await frame.waitFor(`${install} opened at the host's request`, async () => { const f = await focus(); return f.includes(want.package) ? f : null; }, (viaAdb ? 3 : 10) * 60_000)
        .catch(async (e) => `not in front: ${await focus()} (${e.message.split('\n')[0]})`);
      r.install.s = (Date.now() - ti) / 1000;
      r.install.installed = (await sh(`pm path ${want.package}`)).includes('package:');
    }
    r.ok = true;
  } catch (e) {
    r.error = e.message.split('\n').slice(0, 3).join(' | ');
  } finally {
    await cdp.send('Target.closeTarget', { targetId }).catch(() => {});
    done();
  }
  const wantOnline = isolatedExpected ? r.coresOnline?.wanted : 1;
  r.verdict = r.error ? 'FAIL' : [
    r.coi === isolatedExpected,
    r.nav === (isolatedExpected ? 'reload' : 'navigate'),
    top || r.readyMessages === 1,
    isolatedExpected ? wantOnline > 1 && r.guestOnline === `0-${wantOnline - 1}` : r.guestOnline === '0',
    !front || !String(r.front).startsWith('not'),
    !settings || !String(r.settings.front).startsWith('not'),
    !install || (r.install.installed && !String(r.install.front).startsWith('not')),
    r.clock.guestS >= 5,
  ].every(Boolean) ? 'ok' : 'FAIL';
  return r;
}

run(async () => {
  const chrome = findChrome();
  if (!chrome) throw new Fail('Chrome not found (VETRO_CHROME)');
  // The job's own ports (tools/remote/README.md): the app on the first, the
  // host page on the next, live-path's host page on the one after.
  const port = Number((process.env.VETRO_RUN_PORTS ?? process.env.VETRO_RUN_PORT ?? '0').split('-')[0]);
  const bucket = process.argv.includes('--bucket');
  const query = bucket ? '' : `&${process.env.VETRO_MIRROR_QUERY ?? ''}`;
  check(bucket || process.env.VETRO_MIRROR_QUERY, 'no VETRO_MIRROR_QUERY (not in a vm-run.sh job?): --bucket for the bucket');
  check(!bucket || port === 8080, '--bucket needs port 8080 (the bucket\'s CORS)');
  const app = await serve({ mounts: appMounts(), isolation: false, port });
  const appPort = new URL(app.url).port;
  const host = await serveHost({ port: port ? port + 1 : 0 });
  const base = `http://localhost:${appPort}/app/?embed=1${query}`;
  console.log(`app (no isolation headers): ${base}; host page: ${host.url}; phone from ${bucket ? 'the bucket' : 'the mirror'}`);
  const tmp = process.env.VETRO_RUN_TMP ?? mkdtempSync(join(tmpdir(), 'dip-embed-'));
  try {
    const path = arg('path', null);
    if (path) {
      const url = path === 'one' ? `${base}&dip=0` : base;
      const r = spawnSync('node', ['tools/aosp/live-path.mjs', '--embed', '--webgl', '--url', url, '--host-port', String(port ? port + 2 : 0),
        '--profile', join(tmp, `chrome-${path}-${Date.now()}`), '--out', OUT, '--minutes', arg('minutes', '8')], { stdio: 'inherit' });
      if (r.status !== 0) throw new Fail(`live-path exited ${r.status}`);
      return;
    }
    // --compare: the same four-core demo phone embedded (isolated by DIP)
    // and on the ordinary page (isolated by COOP/COEP from the worker),
    // interleaved, with 4, 2 and 1 cores online, then 4 again: the guest's
    // time over 60 s at Home and one identical action (Flowit in front).
    const topBase = `http://localhost:${appPort}/app/?${query.slice(1)}`;
    const pair = (n) => [
      { label: `embedded, ${n}`, url: `${base}&demo=1${n === 1 ? '&dip=0' : `&cpus=${n}`}`, front: 'launcher', install: null, settings: true, isolatedExpected: n > 1 },
      { label: `page, ${n}`, url: `${topBase}&demo=1&cpus=${n}`, front: 'launcher', install: null, settings: true, isolatedExpected: n > 1, top: true },
    ];
    // `auto` isolates only where it picks more than one core (launch.mjs
    // autoCpus: from 6 host threads; the build VM had 8). Below that, as
    // tests/web/browser-dip-embed.mjs does, the isolated cases ask for two
    // cores (a hosted runner has 4 threads, ADR 0094).
    const ask = autoCpus(availableParallelism()) > 1 ? '' : '&cpus=2';
    if (ask) console.log(`${availableParallelism()} host threads: auto runs one core here, the isolated cases ask for two`);
    const cases = process.argv.includes('--compare') ? [...pair(4), ...pair(2), ...pair(1), ...pair(4)] : [
      { label: 'demo', extra: `&demo=1${ask}`, front: 'launcher', install: 'flowit', isolatedExpected: true },
      { label: 'app', extra: `&app=minesweeper${ask}`, front: 'minesweeper', install: 'chromium', isolatedExpected: true },
      { label: 'dip=0', extra: '&demo=1&dip=0', front: 'launcher', install: null, isolatedExpected: false },
      // For comparison (--only top): the standalone page with the demo phone.
      ...(arg('only', null) === 'top' ? [{ label: 'top', extra: `&demo=1${ask}`, front: 'launcher', install: 'flowit', isolatedExpected: true, top: true }] : []),
    ].filter((c) => !arg('only', null) || arg('only') === c.label);
    check(cases.length, `no case ${arg('only', '')}`);
    const results = [];
    for (const c of cases) {
      const profile = join(tmp, `chrome-${results.length}-${c.label.replace(/\W/g, '')}`);
      const { proc, cdp } = await launch(chrome, profile, { webgl: true });
      try {
        const { product } = await cdp.send('Browser.getVersion');
        const r = await phoneCase(cdp, host.url, c.url ?? `${base}${c.extra}`, c);
        r.chrome = product;
        results.push(r);
        console.log(JSON.stringify(r));
      } finally {
        await closeChrome(proc, cdp, profile);
      }
      writeFileSync(join(OUT, 'check.json'), JSON.stringify(results, null, 1));
    }
    const short = (f) => /u0 ([\w.]+)\//.exec(String(f ?? ''))?.[1] ?? String(f ?? '').slice(0, 40);
    console.log('\n| case | isolated | navigation | vetro:ready | cores online (guest) | in front | guest uptime over 60 s at Home | page: guest s, MIPS, speed, visibility | Flowit (or the app asked for) in front after | host load | verdict |');
    console.log('|---|---|---|---|---|---|---|---|---|---|---|');
    for (const r of results) {
      const c = r.clock;
      console.log(`| ${r.label} | ${r.coi} | ${r.nav} | ${r.readyMessages ?? '—'} | ${r.guestOnline ?? '?'} (wanted ${r.coresOnline?.wanted ?? '?'}) | ${short(r.front)} | ${c ? `${c.guestS} s` : '?'} | ${c ? `${c.pageGuestS} s, ${c.mips}, ${c.speed}, ${c.visibility}` : '?'} | ${r.settings ? `Settings ${String(r.settings.front).startsWith('not') ? 'not in front' : `${r.settings.s.toFixed(1)} s`}` : r.install ? `${r.install.installed ? `${r.install.hadIt ? '' : 'installed, '}${r.install.s.toFixed(1)} s` : 'not installed'}${String(r.install.front).startsWith('not') ? ' (not in front)' : ''}` : '—'} | ${c?.hostLoad ?? '?'} | ${r.verdict}${r.error ? ` (${r.error})` : ''} |`);
    }
    check(results.every((r) => r.verdict === 'ok'), 'a case failed (table above)');
  } finally {
    await app.close();
    await host.close();
  }
});
