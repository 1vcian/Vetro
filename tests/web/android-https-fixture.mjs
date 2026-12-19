// M7 acceptance test. Build tests/apps/vetro-probe first. See its README.
// The POST is read in clear with "Decrypt HTTPS" on (ADR 0092): nothing
// in the guest but the app.
import assert from 'node:assert/strict';
import { createServer } from 'node:https';
import { mkdtempSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseQuery, failAnswer } from '../../relay/src/dns.mjs';
import { nodeSocket, startGateway } from '../../relay/src/node.mjs';
import { appMounts, serve } from '../../tools/web-serve.mjs';
import { DEFAULT_MANIFEST } from '../../web/node/android.mjs';
import { closeChrome, findChrome, launch, openPage } from './chrome.mjs';
import { Fail, root, run } from './lib.mjs';

const host = 'https-fixture.vetro.test';
const path = '/v1/eventi';
const body = { event: 'tap', fixture: 1 };
const dir = join(root, 'tests/apps/vetro-probe');
const ip = [93, 184, 215, 14];

// Only the fixture name gets an address. The gateway maps it to loopback.
function resolveFixture(q) {
  const question = parseQuery(q);
  if (question?.name !== host) return failAnswer(q, 3);
  const header = failAnswer(q, 0);
  if (question.qtype !== 1) return header;
  header[7] = 1;
  return Uint8Array.from([...header, 0xc0, 12, 0, 1, 0, 1, 0, 0, 0, 60, 0, 4, ...ip]);
}

run(async () => {
  const chrome = findChrome();
  if (!chrome) throw new Fail('Chrome missing (VETRO_CHROME)');
  const apk = readFileSync(join(dir, 'vetro-probe.apk')).toString('base64');
  const received = [];
  const server = createServer({
    key: readFileSync(join(dir, 'out/server.key')),
    cert: readFileSync(join(dir, 'out/res/raw/fixture.pem')),
  }, async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    received.push({ method: req.method, path: req.url, body: Buffer.concat(chunks).toString() });
    res.writeHead(200, { 'Content-Length': 0 }).end();
  });

  const cleanup = [];
  try {
    await new Promise((ok, no) => server.once('error', no).listen(0, '127.0.0.1', ok));
    cleanup.push(() => new Promise(ok => { server.close(ok); server.closeAllConnections(); }));
    const srv = await serve({ mounts: appMounts(), port: Number(process.env.VETRO_WEB_PORT ?? 8080) });
    cleanup.push(() => srv.close());
    const gw = await startGateway({
      port: 0, vars: { TOKEN_SECRET: 'b'.repeat(48), ALLOWED_ORIGINS: srv.url },
      resolver: resolveFixture,
      connect: ({ hostname, port }) => {
        if (hostname !== ip.join('.') || port !== 443) throw new Error('outside the HTTPS fixture');
        return nodeSocket({ hostname: '127.0.0.1', port: server.address().port });
      },
    });
    cleanup.push(() => gw.close());
    const profile = mkdtempSync(join(tmpdir(), 'vetro-https-'));
    const { proc, cdp } = await launch(chrome, profile);
    cleanup.push(() => closeChrome(proc, cdp, profile));
    const downloads = mkdtempSync(join(profile, 'har-'));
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
    // HTTPS in clear from outside (ADR 0092): the Network panel's own
    // checkbox, before the app opens its connection.
    await page.eval("document.getElementById('tools').open = true");
    await page.eval("document.querySelector('#tabs [data-tab=net]').click()");
    await page.eval("document.getElementById('net-tls').click()");
    await page.waitFor('Decrypt HTTPS on', async () => {
      const info = await page.eval("document.getElementById('net-tls-info').textContent");
      if (/not available/.test(info)) throw new Fail(info);
      return (await page.eval('window.vetroAnalysis.state().tls'))?.on;
    }, 3 * 60_000);
    const evaluate = async (label, expression) => {
      let timer;
      try {
        return await Promise.race([page.eval(expression), new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Fail(`${label} timed out`)), 3 * 60_000);
        })]);
      } finally {
        clearTimeout(timer);
      }
    };
    const inst = await evaluate('APK install', `window.vetroAndroid.install(Uint8Array.from(atob('${apk}'), c => c.charCodeAt(0)).buffer, 'vetro-probe.apk')`);
    assert.equal(inst.info.package, 'com.vetro.probe');
    const shell = cmd => evaluate(cmd, `window.vetroAndroid.shell(${JSON.stringify(cmd)})`).then(r => r.stdout);
    const started = await shell('am start -W -n com.vetro.probe/.HttpsFixture');
    assert.match(started, /Status: ok/i, started);
    console.log('HTTPS fixture activity opened');
    // The button fills the activity. Tap it through the page's own input path.
    const point = await page.eval(`(() => {
      const screen = document.getElementById('screen');
      screen.scrollIntoView({ block: 'center' });
      const r = screen.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    })()`);
    await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', ...point, button: 'left', clickCount: 1 }, page.s);
    await new Promise(ok => setTimeout(ok, 300));
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...point, button: 'left', clickCount: 1 }, page.s);
    const sent = await page.waitFor('fixture server received the POST', () => received[0]).catch(async e => {
      const ui = await shell('uiautomator dump /data/local/tmp/https-ui.xml >/dev/null && cat /data/local/tmp/https-ui.xml');
      throw new Fail(e.message + '\nFixture screen: ' + (ui.match(/text="[^"]+"/g) ?? []).join(' '));
    });
    assert.equal(sent.method, 'POST');
    assert.equal(sent.path, path);
    assert.deepEqual(JSON.parse(sent.body), body);
    console.log('Fixture server received the expected HTTPS POST');

    await page.eval("document.getElementById('tools').open = true");
    await page.eval("document.querySelector('#tabs [data-tab=net]').click()");
    const row = await page.waitFor('HTTPS POST in the Network inspector', async () =>
      (await page.eval('window.vetroAnalysis.state().requests'))?.requests.find(r =>
        r.url === `https://${host}${path}` && r.method === 'POST' && r.status === 200));
    await page.eval(`document.querySelector('#net-table tr[data-i="${row.i}"]').click()`);
    const detail = await page.waitFor('decoded request body', () => page.eval('window.vetroAnalysis.detail()?.request.body.json'));
    assert.deepEqual(detail, body);
    const rendered = await page.eval("document.querySelector('#net-detail .body-view').textContent");
    assert.deepEqual(JSON.parse(rendered), body);
    await page.eval("document.getElementById('net-har').click()");
    const file = await page.waitFor('HAR download', () => readdirSync(downloads).find(f => f.endsWith('.har')));
    const har = JSON.parse(readFileSync(join(downloads, file), 'utf8'));
    const entry = har.log.entries.find(e => e.request.url === `https://${host}${path}` && e.request.method === 'POST');
    assert.ok(entry, 'HTTPS POST missing from the downloaded HAR');
    assert.deepEqual(JSON.parse(entry.request.postData.text), body);
    console.log('Inspector and downloaded HAR contain the expected HTTPS POST');
  } finally {
    for (const close of cleanup.reverse()) await close();
  }
});
