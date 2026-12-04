#!/usr/bin/env node
// TLS handshakes of the emulated phone, timed from outside (M7): where the
// seconds between the server's first flight and the client's finish go.
// ADR 0075 has the results.
//
//   node tools/aosp/tls-handshake.mjs --certs DIR [--dex FILE] [--cpus N]
//        [--query '&profile=light'] [--out DIR] [--steps 'cpuinfo;webview e13;...' | --steps @FILE]
//
// The app in headless Chrome restores the prebuilt snapshot (from R2 through
// a same-origin proxy, any port), online through a local Node gateway
// (relay/src/node.mjs). The gateway answers *.tls.1vcian.me with fixed public
// addresses and connects them to local HTTPS servers whose certificates are
// signed by Vetro's development CA (in the image's trust store, ADR 0030):
//   e13: ECDSA P-256, TLS 1.3    e12: ECDSA, TLS 1.2 at most
//   r13: RSA 2048, TLS 1.3       r12: RSA, TLS 1.2 at most
// Names (first DNS label → server; a bare label means LABEL.tls.1vcian.me):
// e13* j* w* → e13; e12* → e12; r13* → r13; r12* → r12. (A name under a real
// public suffix: Chromium refuses a reserved one like .test from a system CA,
// net_error -210, ERR_CERT_NON_UNIQUE_NAME.) Other names resolve through DNS over HTTPS and go to the real
// internet (example.com: Cloudflare, closes an unfinished handshake at 15 s).
// --certs DIR holds ec.key, ec.pem, rsa.key, rsa.pem, leaf certificates for
// *.tls.1vcian.me signed by the development CA (its key: tools/aosp/dev-ca.sh;
// at most 398 days of validity, Chromium's limit for system CAs).
//
// Every connection's timeline (ms after the gateway's connect, bytes each
// way) gives the handshake's phases: the client hello, the server's first
// flight, the client's finish (its next bytes), the request. Steps (`;`
// separated):
//   cpuinfo              the guest's CPU features and HWCAP view
//   webview NAME         the WebView shell opens https://NAME/ (the browser
//                        app's path, Chromium's BoringSSL and cert verifier)
//   java NAME[,NAME...]  the Conscrypt probe (--dex, tools/aosp/tls/TlsProbe.java)
//                        connects to each name in turn in one process
//   shell CMD            an adb shell command (printed)
//   sleep S              S seconds
//   idle S               S seconds with the connections and the guest's CPU
//                        recorded (its own background work)
//   perf S [g]           simpleperf over the whole guest for S seconds (with
//                        call graphs: g), in the background
//   perfreport [COMMS]   its report (by process and library, by symbol)
// --steps-file F: then the lines appended to F, as they come (`quit` ends).
// Around each webview/java step: the guest's CPU per thread
// (/proc/*/task/*/stat, before and after: who ran), the page's stats every
// 250 ms (guest time vs wall time, instructions, JIT counters).
// Results: OUT/tls-<tag>.json, a summary on stdout.
//
//   node tools/aosp/tls-handshake.mjs --summary FILE.json...
// prints each handshake of saved results: name, server, ms from the server's
// first flight to the client's finish, guest instructions in that window,
// whether the server saw a resumed session.

import { mkdirSync, readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer as createHttps } from 'node:https';
import { createServer, request as httpRequest } from 'node:http';
import { Readable } from 'node:stream';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { appMounts, serve } from '../web-serve.mjs';
import { DEFAULT_MANIFEST } from '../../web/node/android.mjs';
import { findChrome, launch, openPage, closeChrome } from '../../tests/web/chrome.mjs';
import { nodeSocket, startGateway } from '../../relay/src/node.mjs';
import { dohResolver, failAnswer, parseQuery } from '../../relay/src/dns.mjs';

const arg = (name, def) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : def;
};
if (process.argv.includes('--summary')) {
  for (const f of process.argv.slice(process.argv.indexOf('--summary') + 1)) {
    const r = JSON.parse(readFileSync(f, 'utf8'));
    console.log(`${f}: ${r.cpus} core(s) ${r.query}`);
    for (const st of r.steps) {
      for (const c of st.conns ?? []) {
        if (c.phases?.clientMs == null) continue;
        const req = (st.requests ?? []).find((q) => Math.abs(q.at - (c.at + c.phases.finish)) < 3000 && q.host === c.name);
        console.log(`  ${st.step.padEnd(28)} ${String(c.name).padEnd(34)} +${String(Math.round(c.at / 1000)).padStart(4)} s  client ${String(c.phases.clientMs).padStart(6)} ms  ${String(c.client?.minstr ?? '-').padStart(4)} M instr  hello ${c.phases.helloBytes} B${req ? `  ${req.protocol}${req.resumed ? ' resumed' : ''}` : ''}`);
      }
    }
  }
  process.exit(0);
}
const CERTS = arg('certs');
if (!CERTS) throw new Error('--certs DIR (ec.key, ec.pem, rsa.key, rsa.pem)');
const DEX = arg('dex', null);
const CPUS = Number(arg('cpus', 1));
const QUERY = arg('query', '&profile=light');
const OUT = arg('out', 'target/aosp/tls');
const TAG = arg('tag', `${CPUS}c-${Date.now()}`);
const SETTLE = Number(arg('settle', 60));
// --steps @FILE: the steps from FILE, one per line.
const STEPS_ARG = arg('steps', null);
const STEPS = (STEPS_ARG?.startsWith('@') ? readFileSync(STEPS_ARG.slice(1), 'utf8').split('\n') : (STEPS_ARG ?? 'cpuinfo;webview e13;sleep 20;webview w1;sleep 20;webview example.com;sleep 20;java j1,j1,j2,e12,r13,r12').split(';'))
  .map((s) => s.trim()).filter(Boolean);
mkdirSync(OUT, { recursive: true });

const t0 = Date.now();
const log = (s) => console.log(`[${((Date.now() - t0) / 1000).toFixed(1)} s] ${s}`);
const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));
const result = { tag: TAG, cpus: CPUS, query: QUERY, start: new Date().toISOString(), steps: [] };
const save = () => writeFileSync(join(OUT, `tls-${TAG}.json`), JSON.stringify(result, null, 2));

// ---- Local HTTPS servers ------------------------------------------------------
const SERVERS = {
  e13: { ip: '93.184.215.21', key: 'ec', max: 'TLSv1.3' },
  e12: { ip: '93.184.215.22', key: 'ec', max: 'TLSv1.2' },
  r13: { ip: '93.184.215.23', key: 'rsa', max: 'TLSv1.3' },
  r12: { ip: '93.184.215.24', key: 'rsa', max: 'TLSv1.2' },
};
const serverOf = (name) => {
  const l = name.split('.')[0];
  if (!name.endsWith('.tls.1vcian.me')) return null;
  if (/^(e13|j|w)/.test(l)) return 'e13';
  for (const k of ['e12', 'r13', 'r12']) if (l.startsWith(k)) return k;
  return null;
};
const requests = [];
const PAGE = '<!doctype html><title>Vetro TLS</title><body><h1>Vetro TLS ok</h1></body>';
for (const [id, s] of Object.entries(SERVERS)) {
  const srv = createHttps({
    key: readFileSync(join(CERTS, `${s.key}.key`)),
    cert: readFileSync(join(CERTS, `${s.key}.pem`)),
    maxVersion: s.max,
  }, (req, res) => {
    requests.push({ server: id, host: req.headers.host, path: req.url, at: Date.now(), resumed: req.socket.isSessionReused(), protocol: req.socket.getProtocol(), cipher: req.socket.getCipher()?.name, ua: req.headers['user-agent'] });
    res.writeHead(200, { 'content-type': 'text/html', 'content-length': PAGE.length, connection: 'close' }).end(PAGE);
  });
  await new Promise((ok) => srv.listen(0, '127.0.0.1', ok));
  s.port = srv.address().port;
  s.srv = srv;
}

// ---- Gateway with timelines ---------------------------------------------------
const conns = [];
const names = new Map();
const doh = dohResolver();
async function resolver(q) {
  const qq = parseQuery(q);
  const id = qq && serverOf(qq.name);
  if (id) {
    const header = failAnswer(q, 0);
    if (qq.qtype !== 1) return header;
    header[7] = 1;
    names.set(SERVERS[id].ip, qq.name);
    return Uint8Array.from([...header, 0xc0, 12, 0, 1, 0, 1, 0, 0, 0, 60, 0, 4, ...SERVERS[id].ip.split('.').map(Number)]);
  }
  const a = await doh(q);
  if (qq?.name) for (const ip of (await import('../../relay/src/dns.mjs')).answerAddrs(a)) names.set(ip, qq.name);
  return a;
}
function counted({ hostname, port }) {
  const local = Object.entries(SERVERS).find(([, s]) => s.ip === hostname);
  const s = local ? nodeSocket({ hostname: '127.0.0.1', port: local[1].port }) : nodeSocket({ hostname, port });
  const rec = { ip: hostname, port, server: local?.[0] ?? null, name: names.get(hostname) ?? null, at: Date.now(), ev: [] };
  conns.push(rec);
  const ev = (dir, n) => rec.ev.length < 200 && rec.ev.push([Date.now() - rec.at, dir, n]);
  const up = new TransformStream({ transform(c, ctl) { ev('>', c.length); ctl.enqueue(c); }, flush() { ev('>end', 0); } });
  up.readable.pipeTo(s.writable).catch(() => ev('>err', 0));
  const readable = s.readable.pipeThrough(new TransformStream({ transform(c, ctl) { ev('<', c.length); ctl.enqueue(c); }, flush() { ev('<end', 0); } }));
  return { ...s, readable, writable: up.writable };
}

/**
 * Phases of one connection from its timeline: hello (first bytes out),
 * flight (the server's first flight complete: its last bytes before the
 * client's next), finish (the client's next bytes: its handshake finish, or
 * with TLS 1.2 its key exchange), then the next server bytes and the client's
 * request. ms after the connect.
 */
function phases(rec) {
  const e = rec.ev.filter(([, d]) => d === '>' || d === '<');
  const hello = e.findIndex(([, d]) => d === '>');
  if (hello < 0) return null;
  const firstIn = e.findIndex(([, d], i) => i > hello && d === '<');
  if (firstIn < 0) return { hello: e[hello][0] };
  let j = firstIn;
  while (j + 1 < e.length && e[j + 1][1] === '<') j++;
  const flightBytes = e.slice(firstIn, j + 1).reduce((a, x) => a + x[2], 0);
  const finish = e[j + 1];
  const out = { hello: e[hello][0], helloBytes: e[hello][2], flightStart: e[firstIn][0], flightEnd: e[j][0], flightBytes, finish: finish?.[0] ?? null, finishBytes: finish?.[2] ?? null };
  if (finish) out.clientMs = finish[0] - e[j][0];
  out.bytesOut = e.filter(([, d]) => d === '>').reduce((a, x) => a + x[2], 0);
  out.bytesIn = e.filter(([, d]) => d === '<').reduce((a, x) => a + x[2], 0);
  out.end = rec.ev.at(-1)?.[0];
  return out;
}

// ---- The app ------------------------------------------------------------------
const R2 = new URL(DEFAULT_MANIFEST).origin;
const inner = await serve({ mounts: appMounts(), port: 0 });
const front = createServer(async (req, res) => {
  try {
    if (req.url.startsWith('/r2/')) {
      const up = await fetch(`${R2}${req.url.slice(3)}`, { headers: req.headers.range ? { range: req.headers.range } : {} });
      const headers = { 'Cache-Control': 'no-cache', 'Cross-Origin-Resource-Policy': 'same-origin' };
      for (const k of ['content-type', 'content-range', 'accept-ranges', 'etag', 'last-modified']) if (up.headers.get(k)) headers[k] = up.headers.get(k);
      if (req.url.endsWith('/manifest.json') && up.ok) {
        const j = await up.json();
        j.base_url = j.base_url.replace(R2, `${frontUrl}/r2`);
        const body = Buffer.from(JSON.stringify(j));
        res.writeHead(200, { ...headers, 'content-length': body.length });
        return res.end(body);
      }
      if (up.headers.get('content-length')) headers['content-length'] = up.headers.get('content-length');
      res.writeHead(up.status, headers);
      if (!up.body || req.method === 'HEAD') return res.end();
      return Readable.fromWeb(up.body).pipe(res);
    }
    const p = httpRequest({ host: '127.0.0.1', port: new URL(inner.url).port, path: req.url, method: req.method, headers: req.headers }, (r) => {
      res.writeHead(r.statusCode, r.headers);
      r.pipe(res);
    });
    p.on('error', () => res.destroy());
    req.pipe(p);
  } catch (e) {
    res.writeHead(502).end(String(e));
  }
});
await new Promise((ok) => front.listen(Number(process.env.VETRO_WEB_PORT ?? 0), '127.0.0.1', ok));
const frontUrl = `http://127.0.0.1:${front.address().port}`;
const gw = await startGateway({ port: 0, vars: { TOKEN_SECRET: 'c'.repeat(48), ALLOWED_ORIGINS: frontUrl }, connect: counted, resolver });
const manifest = (process.env.VETRO_ANDROID_MANIFEST ?? DEFAULT_MANIFEST).replace(R2, `${frontUrl}/r2`);
const url = `${frontUrl}/app/?os=android&autostart=1&cpus=${CPUS}&manifest=${encodeURIComponent(manifest)}&gateway=${encodeURIComponent(gw.url)}${QUERY}`;
result.url = url;

const chrome = findChrome();
if (!chrome) throw new Error('Chrome not found (VETRO_CHROME)');
const profile = mkdtempSync(join(tmpdir(), 'tls-chrome-'));
// WebGL2 on Chrome's SwiftShader, the page's default graphics path (ADR 0047):
// the published snapshots are made for it (--no-webgl: the GPU off).
const { proc, cdp } = await launch(chrome, profile, { webgl: !process.argv.includes('--no-webgl') });
for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    try { process.kill(-proc.pid, 'SIGKILL'); } catch {}
    rmSync(profile, { recursive: true, force: true });
    process.exit(130);
  });
}
let exitCode = 1;
try {
  const { page } = await openPage(cdp, url);
  const shell = async (cmd, ms = 5 * 60_000) => {
    const r = await Promise.race([page.eval(`window.vetroAndroid.shell(${JSON.stringify(cmd)})`), sleep(ms).then(() => ({ stdout: `(no answer in ${ms / 1000} s)` }))]);
    return r?.stdout ?? '';
  };
  const boot = await page.waitFor('snapshot, adb and gateway', async () => {
    const a = await page.eval('window.vetroAndroid?.state()');
    if (['missing', 'failed'].includes(a?.prebuilt?.state)) throw new Error(JSON.stringify(a.prebuilt));
    const st = await page.state();
    if (st?.stopped) throw new Error(`machine stopped: ${JSON.stringify(st.stopped)}`);
    return st?.boot?.mode === 'snapshot' && a?.adb?.state === 'ready' && st?.stats?.gateway?.machine?.online ? st.boot : null;
  }, 30 * 60_000);
  result.ready = { ms: Date.now() - t0, boot };
  log(`restored (${boot.mode}), adb ready, online; settling ${SETTLE} s`);
  await sleep(SETTLE * 1000);
  result.load = (await shell('cat /proc/loadavg; nproc; getprop ro.build.fingerprint')).trim();
  log(`guest: ${result.load.replace(/\n/g, ' | ')}`);
  if (DEX) {
    const b64 = readFileSync(DEX).toString('base64');
    await shell(`echo ${b64} | base64 -d > /data/local/tmp/tlsprobe.dex; ls -l /data/local/tmp/tlsprobe.dex`);
  }

  // Samples of the page's stats (wall, guest time, instructions, JIT).
  let sampling = null;
  const sampler = () => {
    const samples = [];
    let on = true;
    (async () => {
      while (on) {
        const st = await page.eval('(() => { const s = window.vetroState?.stats; return s ? { guestSecs: s.guestSecs, steps: s.steps, mips: s.mips, speed: s.speed, aheadMs: s.aheadMs, jit: s.jit, jitHost: s.jitHost } : null })()').catch(() => null);
        if (st) samples.push({ t: Date.now(), ...st });
        await sleep(250);
      }
    })();
    return { samples, stop: () => { on = false; } };
  };
  // CPU per thread in the guest: "tid pid comm ticks" (utime+stime, 100 Hz).
  // One grep over every thread's stat (a shell loop cost seconds of guest CPU).
  const THREADS = "grep -H '' /proc/[0-9]*/task/[0-9]*/stat 2>/dev/null; head -n1 /proc/stat";
  const threadCpu = (text) => {
    const m = new Map();
    let cpu = null;
    for (const line of text.split('\n')) {
      if (line.startsWith('cpu ')) { cpu = line.trim().split(/\s+/).slice(1).map(Number); continue; }
      const mm = /^\/proc\/(\d+)\/task\/(\d+)\/stat:\d+ \((.*)\) (\S) (.*)$/.exec(line);
      if (!mm) continue;
      const f = mm[5].split(' ');
      m.set(mm[2], { pid: mm[1], comm: mm[3], ticks: Number(f[10]) + Number(f[11]) });
    }
    return { m, cpu };
  };
  const procNames = async () => {
    const out = new Map();
    for (const l of (await shell('ps -A -o PID,NAME')).split('\n').slice(1)) {
      const [pid, name] = l.trim().split(/\s+/);
      if (pid) out.set(pid, name);
    }
    return out;
  };
  const diffCpu = (a, b, pnames) => {
    const rows = [];
    for (const [tid, x] of b.m) {
      const d = x.ticks - (a.m.get(tid)?.ticks ?? 0);
      if (d > 0) rows.push({ proc: pnames.get(x.pid) ?? x.pid, thread: x.comm, ticks: d });
    }
    rows.sort((p, q) => q.ticks - p.ticks);
    const cpu = a.cpu && b.cpu ? { user: b.cpu[0] - a.cpu[0] + b.cpu[1] - a.cpu[1], sys: b.cpu[2] - a.cpu[2], idle: b.cpu[3] - a.cpu[3], iowait: b.cpu[4] - a.cpu[4], irq: b.cpu[5] + b.cpu[6] - a.cpu[5] - a.cpu[6] } : null;
    return { cpu, top: rows.slice(0, 25) };
  };

  // --steps-file F: after --steps, the lines appended to F are run as steps
  // as they come (`quit` ends): an interactive session over ssh.
  const STEPS_FILE = arg('steps-file', null);
  async function* allSteps() {
    yield* STEPS;
    if (!STEPS_FILE) return;
    let done = 0;
    writeFileSync(STEPS_FILE, '');
    log(`waiting for steps in ${STEPS_FILE}`);
    for (;;) {
      const lines = readFileSync(STEPS_FILE, 'utf8').split('\n');
      const ready = lines.slice(0, -1);
      for (; done < ready.length; done++) {
        const l = ready[done].trim();
        if (l === 'quit') return;
        if (l) yield l;
      }
      await sleep(1000);
    }
  }
  for await (const step of allSteps()) {
    const [kind, ...rest] = step.split(' ');
    // A bare label (e13, j1) is a name under .vetro.test.
    const full = (n) => (n.includes('.') ? n : `${n}.tls.1vcian.me`);
    const argv = kind === 'webview' || kind === 'java' ? rest.join(' ').split(',').map(full).join(',') : rest.join(' ');
    const rec = { step, at: Date.now() - t0 };
    result.steps.push(rec);
    log(`step: ${step}`);
    if (kind === 'sleep') { await sleep(Number(argv) * 1000); continue; }
    if (kind === 'shell') { rec.out = await shell(argv); console.log(rec.out.trim()); continue; }
    if (kind === 'perf') {
      // simpleperf over the whole system for S seconds (cpu-clock, 250 Hz,
      // with call graphs when `perf S g`), in the background: the next step runs under it.
      const [secs, g] = argv.split(' ');
      rec.out = await shell(`rm -f /data/local/tmp/tls.perf; su 0 sh -c 'nohup simpleperf record -a -e cpu-clock -f 250 ${g === 'g' ? '--call-graph fp ' : ''}--duration ${secs} -o /data/local/tmp/tls.perf >/data/local/tmp/tls-perf.log 2>&1 &'; sleep 2; cat /data/local/tmp/tls-perf.log`);
      continue;
    }
    if (kind === 'perfreport') {
      // After the recording ended: by process and library, then by symbol.
      await page.waitFor('simpleperf done', async () => ((await shell('pidof simpleperf || echo none')).includes('none') ? true : null), 10 * 60_000);
      rec.out = await shell(`su 0 sh -c 'cd /data/local/tmp; cat tls-perf.log; simpleperf report -i tls.perf --sort comm,dso -n --percent-limit 0.5 2>&1 | head -n 60; simpleperf report -i tls.perf --sort comm,dso,symbol -n --percent-limit 0.3 2>&1 | head -n 120${argv ? `; simpleperf report -i tls.perf --sort comm,dso,symbol -n --percent-limit 0.2 --comms ${argv} 2>&1 | head -n 80` : ''}'`, 20 * 60_000);
      console.log(rec.out.trim());
      continue;
    }
    if (kind === 'cpuinfo') {
      rec.out = await shell("grep -m1 Features /proc/cpuinfo; grep -c processor /proc/cpuinfo; od -A d -t x8 /proc/self/auxv | head -n 20; getprop ro.product.cpu.abilist; getprop dalvik.vm.isa.arm64.variant; getprop dalvik.vm.isa.arm64.features");
      console.log(rec.out.trim());
      continue;
    }
    if (kind !== 'webview' && kind !== 'java' && kind !== 'idle') throw new Error(`unknown step ${step}`);
    const before = threadCpu(await shell(THREADS));
    await sleep(3000);
    sampling = sampler();
    const ts = Date.now();
    const nReq = requests.length;
    const targets = argv.split(',');
    if (kind === 'webview') {
      rec.am = (await shell(`am start -a android.intent.action.VIEW -d https://${argv}/ -n org.chromium.webview_shell/.WebViewBrowserActivity`)).trim();
      rec.amMs = Date.now() - ts;
      const local = !!serverOf(argv);
      // Done: the local server answered the page (and 8 s more for the
      // favicon's connection), or for a real site its page's bytes came in.
      const done = await page.waitFor(`https://${argv}/ loaded`, async () => {
        if (local) return requests.slice(nReq).some((r) => r.host === argv && r.path === '/') ? true : null;
        const c = conns.find((x) => x.at >= ts && x.name === argv && x.port === 443 && (phases(x)?.bytesIn ?? 0) > 4500 && (phases(x)?.bytesOut ?? 0) > 1000);
        if (conns.some((x) => x.at >= ts && x.name === argv && x.ev.some(([, d]) => d === '<end')) && Date.now() - ts > 120_000) return 'cut';
        return c ? true : null;
      }, 10 * 60_000).catch((e) => e.message);
      rec.done = done;
      if (done !== true) {
        rec.logcat = await shell('logcat -d -t 300 | grep -iE "cr_|chromium|ssl|cert|x509|conscrypt|net::" | tail -n 30');
        console.log(rec.logcat.trim());
      }
      await sleep(8000);
    } else if (kind === 'idle') {
      // Nothing asked of the guest: its own background work (connections,
      // CPU) over S seconds.
      await sleep(Number(argv) * 1000);
    } else {
      rec.out = (await shell(`cd /data/local/tmp && CLASSPATH=/data/local/tmp/tlsprobe.dex timeout 150 app_process /system/bin TlsProbe ${argv} > /data/local/tmp/tp.out 2>&1; cat /data/local/tmp/tp.out`, 10 * 60_000)).trim();
      console.log(rec.out);
    }
    rec.wallMs = Date.now() - ts;
    sampling.stop();
    const after = threadCpu(await shell(THREADS));
    rec.guestCpu = diffCpu(before, after, await procNames());
    const smp = sampling.samples;
    rec.samples = smp.map((s) => ({ t: s.t - ts, guestSecs: s.guestSecs, steps: s.steps, mips: s.mips, speed: s.speed, aheadMs: s.aheadMs, blocks: s.jit?.blocks, modules: s.jit?.modules, wasmBytes: s.jit?.wasmBytes, jitSteps: s.jit?.jitSteps, exitLimit: s.jit?.exitLimit, jitHost: s.jitHost }));
    rec.requests = requests.slice(nReq).map((r) => ({ ...r, at: r.at - ts }));
    rec.conns = conns.filter((c) => c.at >= ts && (c.port === 443 || kind === 'idle')).map((c) => ({ name: c.name, port: c.port, server: c.server, at: c.at - ts, phases: phases(c), ev: c.ev.slice(0, 30) }));
    for (const c of rec.conns) {
      const p = c.phases;
      // Guest time over the client's part (flight end to finish).
      let g = null;
      if (p?.finish != null) {
        const a = ts + c.at + p.flightEnd;
        const b = ts + c.at + p.finish;
        const sa = smp.findLast((s) => s.t <= a);
        const sb = smp.find((s) => s.t >= b);
        if (sa && sb) g = { guestMs: Math.round((sb.guestSecs - sa.guestSecs) * 1000), wallMs: sb.t - sa.t, minstr: Math.round((sb.steps - sa.steps) / 1e6), blocks: (sb.jit?.blocks ?? 0) - (sa.jit?.blocks ?? 0), wasmKiB: Math.round(((sb.jit?.wasmBytes ?? 0) - (sa.jit?.wasmBytes ?? 0)) / 1024) };
      }
      c.client = g;
      log(`  ${c.name ?? c.server} +${c.at} ms: hello ${p?.hello} (${p?.helloBytes} B), flight ${p?.flightStart}-${p?.flightEnd} (${p?.flightBytes} B), finish ${p?.finish} (${p?.finishBytes} B): client ${p?.clientMs ?? '-'} ms${g ? ` [guest ${g.guestMs} ms, ${g.minstr} M instr, ${g.blocks} blocks, ${g.wasmKiB} KiB wasm]` : ''}; out ${p?.bytesOut} in ${p?.bytesIn}`);
    }
    for (const r of rec.requests) log(`  request ${r.host}${r.path} +${r.at} ms ${r.protocol} ${r.cipher} resumed=${r.resumed}`);
    const c = rec.guestCpu;
    log(`  guest CPU over ${rec.wallMs} ms wall: ${JSON.stringify(c.cpu)} ticks; top: ${c.top.slice(0, 12).map((x) => `${x.proc}/${x.thread} ${x.ticks}`).join(', ')}`);
    save();
  }
  exitCode = 0;
} finally {
  result.end = new Date().toISOString();
  save();
  log(`results: ${join(OUT, `tls-${TAG}.json`)}`);
  await closeChrome(proc, cdp, profile).catch(() => {});
  await gw.close();
  front.close();
  front.closeAllConnections();
  await inner.close();
  for (const s of Object.values(SERVERS)) { s.srv.close(); s.srv.closeAllConnections(); }
  process.exit(exitCode);
}
