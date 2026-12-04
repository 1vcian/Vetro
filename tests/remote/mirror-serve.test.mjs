#!/usr/bin/env node
// Tests of the mirror's server (tools/remote/mirror-serve.mjs): Range
// requests (206, suffix, 416), HEAD, CORS for any origin with preflights,
// Cross-Origin-Resource-Policy for isolated pages, dot paths (the mirror's
// state and partial downloads) never served, 404s recorded in misses.log,
// and the status endpoint. No dependencies; runs anywhere (light).
//
//   node tests/remote/mirror-serve.test.mjs

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { serveMirror } from '../../tools/remote/mirror-serve.mjs';

const root = mkdtempSync(join(tmpdir(), 'mirror-test-'));
const img = join(root, 'aosp/v1');
mkdirSync(join(img, 'snapshots'), { recursive: true });
mkdirSync(join(root, '.mirror'), { recursive: true });
const data = Buffer.from(Array.from({ length: 1000 }, (_, i) => i % 251));
writeFileSync(join(img, 'boot.img'), data);
writeFileSync(join(img, 'manifest.json'), '{"version":"v1","files":[]}');
writeFileSync(join(img, 'snapshots/.k.snap.part'), 'half');
writeFileSync(join(root, '.mirror/state.json'), JSON.stringify({ version: 'v1', syncedAt: 'now', files: { a: {} } }));

const { url, close } = await serveMirror({ root, port: 0 });
const origin = 'http://127.0.0.1:20123';
let failed = 0;
async function test(name, fn) {
  try {
    await fn();
    console.log(`ok   ${name}`);
  } catch (e) {
    failed++;
    console.log(`FAIL ${name}: ${e.message}`);
  }
}

await test('a whole file, CORS for any origin, CORP cross-origin', async () => {
  const r = await fetch(`${url}/aosp/v1/boot.img`, { headers: { Origin: origin } });
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('access-control-allow-origin'), '*');
  assert.equal(r.headers.get('cross-origin-resource-policy'), 'cross-origin');
  assert.match(r.headers.get('access-control-expose-headers'), /Content-Range/);
  assert.deepEqual(Buffer.from(await r.arrayBuffer()), data);
});

await test('a range, a suffix, an unsatisfiable range', async () => {
  let r = await fetch(`${url}/aosp/v1/boot.img`, { headers: { Range: 'bytes=10-19' } });
  assert.equal(r.status, 206);
  assert.equal(r.headers.get('content-range'), 'bytes 10-19/1000');
  assert.deepEqual(Buffer.from(await r.arrayBuffer()), data.subarray(10, 20));
  r = await fetch(`${url}/aosp/v1/boot.img`, { headers: { Range: 'bytes=-5' } });
  assert.equal(r.status, 206);
  assert.deepEqual(Buffer.from(await r.arrayBuffer()), data.subarray(995));
  r = await fetch(`${url}/aosp/v1/boot.img`, { headers: { Range: 'bytes=990-' } });
  assert.deepEqual(Buffer.from(await r.arrayBuffer()), data.subarray(990));
  r = await fetch(`${url}/aosp/v1/boot.img`, { headers: { Range: 'bytes=1000-' } });
  assert.equal(r.status, 416);
  assert.equal(r.headers.get('content-range'), 'bytes */1000');
});

await test('HEAD', async () => {
  const r = await fetch(`${url}/aosp/v1/boot.img`, { method: 'HEAD' });
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('content-length'), '1000');
  assert.ok(r.headers.get('etag'));
});

await test('a preflight for Range from another origin', async () => {
  const r = await fetch(`${url}/aosp/v1/boot.img`, {
    method: 'OPTIONS', headers: { Origin: origin, 'Access-Control-Request-Method': 'GET', 'Access-Control-Request-Headers': 'range' },
  });
  assert.equal(r.status, 204);
  assert.equal(r.headers.get('access-control-allow-origin'), '*');
  assert.match(r.headers.get('access-control-allow-headers'), /range/);
  assert.match(r.headers.get('access-control-allow-methods'), /GET/);
});

await test('dot paths are never served (state, partial downloads, traversal)', async () => {
  for (const p of ['/.mirror/state.json', '/aosp/v1/snapshots/.k.snap.part', '/aosp/v1/../../etc/passwd', '/aosp/%2e%2e/%2e%2e/x']) {
    const r = await fetch(`${url}${p}`);
    assert.equal(r.status, 404, p);
  }
});

await test('a 404 is recorded in misses.log', async () => {
  const r = await fetch(`${url}/aosp/v1/snapshots/0123456789abcdef0123456789abcdef.json`);
  assert.equal(r.status, 404);
  await new Promise((ok) => setTimeout(ok, 100));
  assert.match(readFileSync(join(root, '.mirror/misses.log'), 'utf8'), /snapshots\/0123456789abcdef0123456789abcdef\.json/);
});

await test('status', async () => {
  const s = await (await fetch(`${url}/__mirror/status`)).json();
  assert.equal(s.version, 'v1');
  assert.equal(s.files, 1);
  assert.equal(s.pid, process.pid);
});

await test('only GET, HEAD and OPTIONS', async () => {
  assert.equal((await fetch(`${url}/aosp/v1/boot.img`, { method: 'POST', body: 'x' })).status, 405);
});

await close();
rmSync(root, { recursive: true, force: true });
if (failed) {
  console.log(`${failed} failed`);
  process.exit(1);
}
console.log('all passed');
