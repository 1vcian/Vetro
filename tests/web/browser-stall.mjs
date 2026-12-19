#!/usr/bin/env node
// A ready-made phone's download that goes quiet (ADR 0099), in headless
// Chrome, against a local image server that stops sending: in the pages job.
//
// The image server serves a manifest, an empty disk map and, for any key
// the page asks for, an info file for a made-up phone of 2 chunks and a
// bit. The phone's bytes:
//   1. the first request gets the first 16 MiB chunk and 1 MiB more, then
//      nothing (the connection stays open);
//   2. every later request gets no answer at all.
// With `?stallms=2000` (the test knob for STALL_MS) the page must:
//   - say on the progress line that nothing arrived and it is trying again
//     (`2 of 7`), and ask again with a Range from the verified chunk;
//   - after 7 quiet attempts, stop with a plain sentence (an error line);
//   - keep the stall in the diagnostic report (`download.stalls`,
//     `download.retries`, `download.error`, the status line "Download
//     stalled");
//   - reloaded, resume with a Range from the verified chunk again.
// Without the quiet limit the page stays on "Downloading the phone" for
// ever and this test fails with the line it was left on.
//
// Needs the threads build (tools/wasm-threads.sh). Chrome: VETRO_CHROME,
// otherwise the usual paths (SKIP without it; with VETRO_REQUIRE_BROWSER=1
// an error).
//
//   node tests/web/browser-stall.mjs

import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { appMounts, serve } from '../../tools/web-serve.mjs';
import { check, Fail, root, run } from './lib.mjs';
import { closeChrome, findChrome, launch, openPage } from './chrome.mjs';
import { PREBUILT_CHUNK, PREBUILT_FORMAT } from '../../web/node/prebuilt.mjs';

const STALL = 2000;
const SIZE = 2 * PREBUILT_CHUNK + 4096;
const data = new Uint8Array(SIZE);
for (let i = 0; i < SIZE; i += 4093) data[i] = (i / 4093) & 0xff;
const chunks = [];
for (let at = 0; at < SIZE; at += PREBUILT_CHUNK) chunks.push(createHash('sha256').update(data.subarray(at, at + PREBUILT_CHUNK)).digest('hex'));
const t00 = Date.now();
const log = (s) => console.log(`[${((Date.now() - t00) / 1000).toFixed(0)} s] ${s}`);

/** The image server: `snaps` lists the phone requests' Range headers. */
async function imageServer() {
  const snaps = [];
  const sockets = new Set();
  const cors = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': '*', 'Access-Control-Expose-Headers': 'Content-Range, Content-Length, ETag', 'Cross-Origin-Resource-Policy': 'cross-origin' };
  const json = (res, v) => res.writeHead(200, { ...cors, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }).end(JSON.stringify(v));
  const srv = createServer((req, res) => {
    const path = new URL(req.url, 'http://x').pathname;
    if (req.method === 'OPTIONS') return res.writeHead(204, cors).end();
    if (path === '/img/manifest.json') {
      return json(res, { version: 'stall-test', files: ['boot.img', 'vendor_boot.img', 'init_boot.img'].map((p, i) => ({ path: p, size: 4096, sha256: String(i).repeat(64) })) });
    }
    if (path === '/img/web/disk.json') return json(res, { format: 'vetro-disk-layout', version: 1, size: 1 << 30, files: [], extents: [] });
    let m = /^\/img\/snapshots\/([0-9a-f]{32})\.json$/.exec(path);
    if (m) return json(res, { format: PREBUILT_FORMAT, version: 1, key: m[1], size: SIZE, sha256: 'stall-test', chunk: PREBUILT_CHUNK, chunks, meta: { why: 'prebuilt' }, prefetch: false });
    m = /^\/img\/snapshots\/[0-9a-f]{32}\.snap$/.exec(path);
    if (m) {
      snaps.push(req.headers.range ?? null);
      // 2. Later requests: no answer at all.
      if (snaps.length > 1) return;
      // 1. The first: a chunk and a bit, then nothing.
      res.writeHead(200, { ...cors, 'Content-Type': 'application/octet-stream', 'Content-Length': String(SIZE) });
      res.write(data.subarray(0, PREBUILT_CHUNK + (1 << 20)));
      return;
    }
    res.writeHead(404, cors).end();
  });
  srv.on('connection', (s) => sockets.add(s));
  await new Promise((ok) => srv.listen(0, '127.0.0.1', ok));
  return {
    url: `http://127.0.0.1:${srv.address().port}`,
    snaps,
    close: () => {
      for (const s of sockets) s.destroy();
      return new Promise((ok) => srv.close(ok));
    },
  };
}

run(async () => {
  const chrome = findChrome();
  if (!chrome) {
    if (process.env.VETRO_REQUIRE_BROWSER === '1') throw new Fail('Chrome not found (VETRO_CHROME)');
    console.log('SKIP: Chrome not found (VETRO_CHROME)');
    return;
  }
  check(existsSync(join(root, 'target/wasm32-unknown-unknown/release/vetro_wasm_threads.wasm')), 'the threads build is missing: tools/wasm-threads.sh');
  const site = await serve({ mounts: appMounts() });
  const img = await imageServer();
  const profile = mkdtempSync(join(tmpdir(), 'vetro-chrome-stall-'));
  // WebGL2 (SwiftShader): a ready-made phone is looked for only with it.
  const { proc, cdp } = await launch(chrome, profile, { webgl: true });
  const q = new URLSearchParams({ os: 'android', cpus: '1', manifest: `${img.url}/img/manifest.json`, stallms: String(STALL), autostart: '1' });
  const url = `${site.url}/app/?${q}`;
  try {
    const { page } = await openPage(cdp, url);
    const line = () => page.eval("({ text: document.getElementById('progress-text')?.textContent ?? '', kind: document.getElementById('progress-line')?.dataset.kind ?? '' })");
    // 1. Quiet after the first chunk: said, and asked again from it.
    const retry = await page.waitFor('the line saying the download is tried again', async () => {
      const l = await line();
      return /Nothing arrived for/.test(l.text) ? l : null;
    }, 180_000);
    const want = /^Downloading the phone: 16 MiB of 32 MiB\. Nothing arrived for 2 s: trying again \(2 of 7\)…$/;
    check(want.test(retry.text), `the retry line: "${retry.text}"`);
    log(`after the first chunk and 1 MiB, then nothing: "${retry.text}"`);
    await page.waitFor('the second request', async () => (img.snaps.length >= 2 ? true : null), 30_000);
    check(img.snaps[0] === null && img.snaps[1] === `bytes=${PREBUILT_CHUNK}-`, `the requests' ranges: ${JSON.stringify(img.snaps)}`);
    // 2. Every later attempt quiet: the page gives up and says so plainly.
    const end = await page.waitFor('the download given up', async () => {
      const l = await line();
      return l.kind === 'error' ? l : null;
    }, 120_000);
    check(end.text === 'The download stopped (nothing arrived for 2 s, 7 times in a row). Reload the page to resume it.', `the line at the end: "${end.text}"`);
    check(img.snaps.length === 7, `7 requests for the phone, not ${img.snaps.length}: ${JSON.stringify(img.snaps)}`);
    log(`given up after ${img.snaps.length} requests: "${end.text}"`);
    // 3. The diagnostic report keeps the stall.
    const rep = await page.eval('window.vetroReport.build().then((r) => ({ download: r.fields.download, lines: r.fields.log.lines }))');
    check(rep.download?.stalls === 7 && rep.download.retries === 6 && rep.download.state === 'failed' && rep.download.error === 'nothing arrived for 2 s, 7 times in a row',
      `the report's download: ${JSON.stringify(rep.download)}`);
    check(rep.lines.some((l) => /Download stalled: nothing arrived for 2 s; resuming at 16 MiB \(try 2 of 7\)$/.test(l)), `the report's lines:\n${rep.lines.join('\n')}`);
    log(`the report: ${JSON.stringify(rep.download)}`);
    // 4. Reloaded: resumed from the verified chunk.
    const before = img.snaps.length;
    await page.eval('location.reload()');
    await page.waitFor('the request after the reload', async () => (img.snaps.length > before ? true : null), 120_000);
    check(img.snaps[before] === `bytes=${PREBUILT_CHUNK}-`, `after the reload: ${img.snaps[before]}`);
    log(`reloaded: the download resumes at ${img.snaps[before]}`);
    console.log('downloads that go quiet: said, asked again from the verified chunk, given up plainly, in the report, resumed after a reload');
  } finally {
    await closeChrome(proc, cdp, profile);
    await img.close();
    await site.close();
  }
});
