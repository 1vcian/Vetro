// HTTPS in clear from outside on Android (ADR 0092), in headless Chrome
// from the prebuilt snapshot: the Network panel's "Decrypt HTTPS" on, two
// apps talk TLS 1.3 to a local server with known bodies, and the page gives
// back their plaintext byte for byte, with nothing installed in the guest
// but the apps themselves.
//
// - Conscrypt (the platform's TLS): tests/apps/vetro-probe's HttpsFixture
//   POSTs JSON with HttpsURLConnection and reads the whole response.
// - WebView (Chromium's own BoringSSL inside the WebView APK):
//   tests/apps/webpage loads https://https-fixture.vetro.test/page.
// Both trust the fixture's certificate themselves (the probe bundles it, the
// WebView app accepts it for that host only): nothing is added to the
// system's trust store, and the decryption does not depend on it.
//
// The server (node:tls, raw) records the bytes it receives and sends; the
// page's decrypted streams (`tls-streams`) must equal them exactly. Each app
// either passes, or the test prints the connection's status line and fails.
// The key log and the pcapng with the key log are exported through the
// panel's buttons. Measured: the search (MiB, candidates, ms in the Worker)
// and what the socket tap costs (a syscall-heavy shell loop with the tap
// never on, on, and off again).
//
//   VETRO_ANDROID=1 node tests/web/android-tls.mjs
// Needs: tests/apps/vetro-probe/vetro-probe.apk (its build.sh) and
// target/apps/webpage.apk (tests/apps/webpage/build.sh).

import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, writeFileSync, mkdirSync } from 'node:fs';
import { createServer } from 'node:tls';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_DOH, dohResolver, parseQuery, failAnswer } from '../../relay/src/dns.mjs';
import { nodeSocket, startGateway } from '../../relay/src/node.mjs';
import { appMounts, serve } from '../../tools/web-serve.mjs';
import { DEFAULT_MANIFEST } from '../../web/node/android.mjs';
import { closeChrome, findChrome, launch, openPage } from './chrome.mjs';
import { Fail, root, run } from './lib.mjs';
import { buildSample } from '../../web/app/sample-traffic.mjs';

if (process.env.VETRO_ANDROID !== '1') {
  console.log('SKIP: Android TLS from outside (VETRO_ANDROID=1)');
  process.exit(0);
}

const host = 'https-fixture.vetro.test';
const ip = [93, 184, 215, 14];
const probeDir = join(root, 'tests/apps/vetro-probe');
const webpageApk = join(root, 'target/apps/webpage.apk');

/** Known bodies, larger than one TLS record. */
const jsonBody = Buffer.from(JSON.stringify({ ok: true, items: Array.from({ length: 600 }, (_, i) => `vetro-item-${i}`) }));
const pageBody = Buffer.from(`<!doctype html><html><head><meta name=viewport content='width=device-width'><title>Vetro TLS</title></head><body>${
  Array.from({ length: 700 }, (_, i) => `<p>vetro out-of-band TLS, line ${i}</p>`).join('')}</body></html>`);

// The fixture's name gets its address; every other name goes to the real
// DNS and the real internet (as with Vetro Connect), so Android validates the
// network: Chromium (the WebView) does not load pages on a network Android
// has not validated.
const realDns = dohResolver(DEFAULT_DOH);
function resolveFixture(q) {
  const question = parseQuery(q);
  if (question?.name !== host) return realDns(q);
  const header = failAnswer(q, 0);
  if (question.qtype !== 1) return header;
  header[7] = 1;
  return Uint8Array.from([...header, 0xc0, 12, 0, 1, 0, 1, 0, 0, 0, 60, 0, 4, ...ip]);
}

function response(status, type, body, connection) {
  return Buffer.concat([Buffer.from(`HTTP/1.1 ${status}\r\nContent-Type: ${type}\r\nContent-Length: ${body.length}\r\nConnection: ${connection}\r\n\r\n`), body]);
}

run(async () => {
  const chrome = findChrome();
  if (!chrome) throw new Fail('Chrome missing (VETRO_CHROME)');
  const probeApk = readFileSync(join(probeDir, 'vetro-probe.apk')).toString('base64');
  const webApk = readFileSync(webpageApk).toString('base64');
  /** Every TLS connection the server took: bytes in and out, the request line. */
  const conns = [];
  const server = createServer({
    key: readFileSync(join(probeDir, 'out/server.key')),
    cert: readFileSync(join(probeDir, 'out/res/raw/fixture.pem')),
    minVersion: 'TLSv1.3',
  }, (sock) => {
    // Requests one after the other on the connection. The page is answered
    // with keep-alive: Chromium keeps the connection (and its TLS session)
    // open in its pool, as it does with real servers.
    const c = { in: [], out: [], lines: [], line: null, closed: false };
    conns.push(c);
    let buf = Buffer.alloc(0);
    sock.on('data', (d) => {
      c.in.push(d);
      buf = Buffer.concat([buf, d]);
      for (;;) {
        const end = buf.indexOf('\r\n\r\n');
        if (end < 0) return;
        const head = buf.subarray(0, end).toString('latin1');
        const len = Number(/\r\ncontent-length:\s*(\d+)/i.exec(head)?.[1] ?? 0);
        if (buf.length < end + 4 + len) return;
        buf = buf.subarray(end + 4 + len);
        const line = head.split('\r\n')[0];
        c.lines.push(line);
        c.line ??= line;
        const path = line.split(' ')[1];
        if (path === '/v1/eventi') {
          const r = response('200 OK', 'application/json', jsonBody, 'close');
          c.out.push(r);
          sock.end(r);
          return;
        }
        const r = path === '/page' ? response('200 OK', 'text/html; charset=utf-8', pageBody, 'keep-alive')
          : response('404 Not Found', 'text/plain', Buffer.from('not here\n'), 'keep-alive');
        c.out.push(r);
        sock.write(r);
      }
    });
    sock.on('error', () => {});
    sock.on('close', () => (c.closed = true));
  });

  const cleanup = [];
  try {
    await new Promise((ok, no) => server.once('error', no).listen(0, '127.0.0.1', ok));
    cleanup.push(() => new Promise((ok) => server.close(ok)));
    const srv = await serve({ mounts: appMounts(), port: Number(process.env.VETRO_WEB_PORT ?? 8080) });
    cleanup.push(() => srv.close());
    const gw = await startGateway({
      port: 0, vars: { TOKEN_SECRET: 'c'.repeat(48), ALLOWED_ORIGINS: srv.url },
      resolver: resolveFixture,
      connect: ({ hostname, port }) => {
        if (hostname !== ip.join('.')) return nodeSocket({ hostname, port });
        if (port !== 443) throw new Error('the HTTPS fixture is on 443 only');
        return nodeSocket({ hostname: '127.0.0.1', port: server.address().port });
      },
    });
    cleanup.push(() => gw.close());
    const profile = mkdtempSync(join(tmpdir(), 'vetro-tls-'));
    const { proc, cdp } = await launch(chrome, profile);
    cleanup.push(() => closeChrome(proc, cdp, profile));
    const downloads = mkdtempSync(join(profile, 'dl-'));
    await cdp.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: downloads });
    const q = new URLSearchParams({ os: 'android', autostart: '1', gateway: gw.url,
      manifest: process.env.VETRO_ANDROID_MANIFEST ?? DEFAULT_MANIFEST });
    const { page } = await openPage(cdp, `${srv.url}/app/?${q}`);
    await page.waitFor('snapshot, adb and gateway', async () => {
      const android = await page.eval('window.vetroAndroid?.state()');
      if (['missing', 'failed'].includes(android?.prebuilt?.state)) throw new Fail(JSON.stringify(android.prebuilt));
      const status = await page.eval("document.getElementById('status')?.textContent");
      if (/^error|^machine stopped/i.test(status)) throw new Fail(status);
      const st = await page.state();
      return st?.boot?.mode === 'snapshot' && android?.adb?.state === 'ready' && st?.stats?.gateway?.machine?.online;
    }, 10 * 60_000);
    console.log('Android snapshot restored, adb ready, gateway online');
    const evaluate = async (label, expression, ms = 3 * 60_000) => {
      let timer;
      try {
        return await Promise.race([page.eval(expression), new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Fail(`${label} timed out`)), ms);
        })]);
      } finally {
        clearTimeout(timer);
      }
    };
    const shell = (cmd) => evaluate(cmd, `window.vetroAndroid.shell(${JSON.stringify(cmd)})`).then((r) => r.stdout);
    const call = (op, args = {}) => evaluate(op, `window.vetroAnalysis.call(${JSON.stringify(op)}, ${JSON.stringify(args)})`);

    // The tap's cost: the same syscall-heavy loop, never on / on / off again.
    const LOOP = 'dd if=/dev/zero of=/dev/null bs=64 count=100000 2>/dev/null';
    const timeLoop = async () => {
      const t = Date.now();
      await shell(LOOP);
      return Date.now() - t;
    };
    const costs = { never: [], on: [], off: [] };
    // Warm-up (the first runs include dd's JIT compilation), then never on.
    for (let i = 0; i < 2; i++) await timeLoop();
    for (let i = 0; i < 3; i++) costs.never.push(await timeLoop());

    // "Decrypt HTTPS" through the panel's own checkbox.
    await page.eval("document.getElementById('tools').open = true");
    await page.eval("document.querySelector('#tabs [data-tab=net]').click()");
    await page.eval("document.getElementById('net-tls').click()");
    await page.waitFor('decryption on', async () => {
      const info = await page.eval("document.getElementById('net-tls-info').textContent");
      if (/not available/.test(info)) throw new Fail(info);
      return (await page.eval('window.vetroAnalysis.state().tls'))?.on;
    }, 3 * 60_000);
    console.log('Decrypt HTTPS on');
    // In parallel or in turns (ADR 0109: the search reads core 0's registers,
    // which move out of the machine while the cores run in parallel).
    const coresLine = async () => page.eval("(window.vetroState.statusLog ?? []).filter((l) => /cores online/.test(l)).at(-1) ?? '(no cores line)'");
    // What a visitor sees while searches run: the guest's speed and the
    // adb round trip, sampled every 2 s, with and without a search going on.
    const samples = [];
    let sampling = true;
    const sampler = (async () => {
      while (sampling) {
        const t = Date.now();
        try {
          const st = await page.state();
          const tl = await tlsState();
          const a0 = Date.now();
          await shell('true');
          samples.push({ t, searching: !!tl?.searching, mips: st?.stats?.mips ?? null, adbMs: Date.now() - a0 });
        } catch {}
        await new Promise((ok) => setTimeout(ok, 2000));
      }
    })();

    const results = {};
    const tlsState = () => page.eval('window.vetroAnalysis.state().tls');
    /** Waits for the app's connections to the fixture, then compares bytes. */
    const check = async (name, process_, served) => {
      // Answered: closed (the probe) or with the response sent (keep-alive).
      await page.waitFor(`${name}: the server answered`, () => served().length > 0 && served().every((c) => c.closed || c.out.length >= c.lines.length), 10 * 60_000)
        .catch(async (e) => {
          const log = await shell('logcat -d -t 2000 | grep -iE "vetro-webpage|net::|ERR_|ssl|cr_net|dns" | tail -n 40').catch(() => '');
          throw new Fail(`${e.message}\nserver connections: ${conns.map((c) => c.lines.join(' + ')).join(', ')}\nlogcat:\n${log}`);
        });
      // Done when, for every connection the server served, a decrypted
      // stream equals the bytes it received and sent (other connections of
      // the app, e.g. preconnects with no data, do not hold the verdict).
      let last = '';
      const b64 = (b) => Buffer.from(b, 'base64');
      const matches = async () => {
        const streams = (await call('tls-streams')).filter((s) => s.process.startsWith(process_));
        return served().map((c) => {
          const sent = Buffer.concat(c.in);
          return { c, sent, got: Buffer.concat(c.out), match: streams.find((s) => b64(s.toServer).equals(sent)) };
        });
      };
      const found = await page.waitFor(`${name}: decrypted`, async () => {
        const st = await tlsState();
        const mine = (st?.connections ?? []).filter((c) => c.process.startsWith(process_));
        last = JSON.stringify({ totals: st?.totals, searching: st?.searching, mine }, null, 1);
        const m = await matches();
        return m.every((x) => x.match && b64(x.match.fromServer).length >= x.got.length) ? m : null;
      }, 8 * 60_000).catch((e) => { throw new Fail(`${e.message}\n${last}`); });
      for (const { c, sent, got, match } of found) {
        assert.ok(b64(match.fromServer).equals(got), `${name}: the response decrypted differs from what the server sent (${b64(match.fromServer).length} vs ${got.length} bytes)`);
        console.log(`${name}: "${c.lines.join(' + ')}" byte for byte (${sent.length} bytes in, ${got.length} out)`);
      }
      const verdict = (await tlsState()).connections.filter((c) => c.process.startsWith(process_));
      console.log(`${name}: ${verdict.map((c) => `${c.client} -> ${c.server}: ${c.status}`).join('; ')}`);
      results[name] = verdict.map((c) => c.status);
    };

    // 1. Conscrypt.
    const inst = await evaluate('probe install', `window.vetroAndroid.install(Uint8Array.from(atob('${probeApk}'), c => c.charCodeAt(0)).buffer, 'vetro-probe.apk')`);
    assert.equal(inst.info.package, 'com.vetro.probe');
    assert.match(await shell('am start -W -n com.vetro.probe/.HttpsFixture'), /Status: ok/i);
    const point = await page.eval(`(() => {
      const screen = document.getElementById('screen');
      screen.scrollIntoView({ block: 'center' });
      const r = screen.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    })()`);
    await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', ...point, button: 'left', clickCount: 1 }, page.s);
    await new Promise((ok) => setTimeout(ok, 300));
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...point, button: 'left', clickCount: 1 }, page.s);
    await check('Conscrypt (vetro-probe)', 'com.vetro.probe', () => conns.filter((c) => c.line?.startsWith('POST /v1/eventi')));
    const probeConn = (await tlsState()).connections.find((c) => c.process.startsWith('com.vetro.probe'));
    assert.equal(probeConn.server, `${ip.join('.')}:443`, 'the socket endpoints read from the kernel (an IPv6 socket with IPv4-mapped addresses)');
    const row = await page.waitFor('decrypted POST in the Network panel', async () =>
      (await page.eval('window.vetroAnalysis.state().requests'))?.requests.find((r) =>
        r.url === `https://${host}/v1/eventi` && r.method === 'POST' && r.status === 200 && r.secure));
    console.log(`Network panel: ${row.method} ${row.url} ${row.status}, marked as decrypted`);

    // 2. WebView.
    const before = conns.length;
    const wi = await evaluate('webpage install', `window.vetroAndroid.install(Uint8Array.from(atob('${webApk}'), c => c.charCodeAt(0)).buffer, 'webpage.apk')`);
    assert.equal(wi.info.package, 'it.vetro.webpage');
    assert.match(await shell(`am start -W -a android.intent.action.VIEW -d https://${host}/page -n it.vetro.webpage/.Main`), /Status: ok/i);
    let webError = null;
    try {
      await check('WebView (Chromium BoringSSL)', 'it.vetro.webpage', () => conns.slice(before).filter((c) => c.lines.some((l) => l.startsWith('GET /page'))));
    } catch (e) {
      webError = e;
      console.log(`WebView: ${e.message}`);
    }

    // Exports through the panel's buttons.
    await page.eval("document.getElementById('net-keys').click()");
    const keys = await page.waitFor('key log download', () => readdirSync(downloads).find((f) => f.endsWith('.keys.txt')));
    const keylog = readFileSync(join(downloads, keys), 'utf8');
    assert.match(keylog, /^CLIENT_TRAFFIC_SECRET_0 [0-9a-f]{64} [0-9a-f]{64,96}$/m);
    assert.match(keylog, /^SERVER_TRAFFIC_SECRET_0 /m);
    await page.eval("document.getElementById('net-pcap-keys').click()");
    const pcapName = await page.waitFor('pcapng + keys download', () => readdirSync(downloads).find((f) => f.endsWith('.keys.pcapng')));
    const pcap = readFileSync(join(downloads, pcapName));
    assert.ok(pcap.includes(Buffer.from('KSLT')) && pcap.includes(Buffer.from(keylog)), 'the pcapng holds the key log in a Decryption Secrets Block');
    console.log(`cores: ${await coresLine()}; searches held the cores in turns ${await page.eval('window.vetroAnalysis.state().tls?.coreHolds ?? 0')} times`);
    console.log(`exports: key log ${keylog.split('\n').filter(Boolean).length} lines, pcapng ${pcap.length} bytes with the key log`);
    const out = join(root, 'target/aosp');
    mkdirSync(out, { recursive: true });
    writeFileSync(join(out, 'tls.keys.pcapng'), pcap);
    // The Network tab's sample capture (web/app/sample-traffic.mjs, ADR 0110):
    // what the page itself shows of the fixture's requests, nothing else.
    const seen = await page.eval('({ requests: window.vetroAnalysis.state().requests })');
    const details = [];
    for (const r of seen.requests.requests.filter((x) => x.host === host)) details.push(await call('request', { index: r.i }));
    const sample = buildSample({ host, list: seen.requests, details, tls: await tlsState(), recorded: new Date().toISOString(), commit: process.env.GITHUB_SHA ?? 'local' });
    writeFileSync(join(out, 'sample-traffic.json'), `${JSON.stringify(sample)}\n`);
    console.log(`sample capture: ${sample.requests.requests.length} requests, ${JSON.stringify(sample).length} bytes`);

    sampling = false;
    await sampler;
    const st = await tlsState();
    // The tap's cost: on and off in turns, same session, same loop.
    const toggle = async (on) => {
      await page.eval("document.getElementById('net-tls').click()");
      await page.waitFor(`decryption ${on ? 'on' : 'off'}`, async () => !!(await tlsState())?.on === on);
    };
    for (let i = 0; i < 4; i++) {
      await toggle(false);
      costs.off.push(await timeLoop());
      await toggle(true);
      costs.on.push(await timeLoop());
    }
    await toggle(false);
    const t = st.totals;
    const med = (v) => (v.length ? [...v].sort((a, b) => a - b)[v.length >> 1] : null);
    const during = samples.filter((x) => x.searching);
    const idle = samples.filter((x) => !x.searching);
    // The longest stretch of consecutive samples with a search going on.
    let run = 0;
    let longest = 0;
    for (let i = 0; i < samples.length; i++) {
      run = samples[i].searching ? run + (i ? samples[i].t - samples[i - 1].t : 0) : 0;
      longest = Math.max(longest, run);
    }
    const responsiveness = {
      samples: samples.length,
      searching: { n: during.length, mips: med(during.map((x) => x.mips)), adbMs: med(during.map((x) => x.adbMs)), adbMaxMs: Math.max(0, ...during.map((x) => x.adbMs)) },
      notSearching: { n: idle.length, mips: med(idle.map((x) => x.mips)), adbMs: med(idle.map((x) => x.adbMs)) },
      longestSearchingMs: longest,
    };
    console.log(`while searching: ${JSON.stringify(responsiveness)}`);
    const connLines = st.connections.map((c) => `${c.process}: ${c.status} (${c.candidates ?? 0} candidates, ${Math.round((c.searchedBytes ?? 0) / 1048576)} MiB)`);
    console.log(`connections: ${connLines.length}; ${connLines.join(' | ').slice(0, 2500)}`);
    const measurements = {
      responsiveness,
      results,
      webview: webError ? webError.message.split('\n')[0] : 'ok',
      search: { ...t, mib: +(t.bytes / 1048576).toFixed(1), candidatesPerMiB: Math.round(t.candidates / Math.max(1, t.bytes / 1048576)),
        workerMs: st.searchMs, usPerCandidate: +(1000 * st.searchMs / Math.max(1, t.candidates)).toFixed(2) },
      tapLoopMs: costs,
      dropped: st.dropped,
    };
    console.log(`search: ${JSON.stringify(measurements.search)}`);
    const median = (v) => [...v].sort((a, b) => a - b)[v.length >> 1];
    console.log(`socket tap, ${LOOP}: never on ${costs.never.join('/')} ms, off ${costs.off.join('/')} ms (median ${median(costs.off)}), on ${costs.on.join('/')} ms (median ${median(costs.on)})`);
    writeFileSync(join(out, 'tls-measurements.json'), JSON.stringify(measurements, null, 1));
    if (webError && !process.env.VETRO_TLS_WEBVIEW_OPTIONAL) throw webError;
  } finally {
    for (const close of cleanup.reverse()) await close();
  }
});
