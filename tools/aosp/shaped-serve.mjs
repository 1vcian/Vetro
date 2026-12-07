#!/usr/bin/env node
// The app and a phone image served through one shaped line (ADR 0078's
// measurements): every response of every connection shares one token bucket
// of RATE Mbit/s, and each request waits RTT ms before its first byte, as a
// home connection does for the page, its Worker and the core Workers
// together. (Chrome's DevTools throttling is set per target: the page, the
// machine's Worker and each core Worker would each get the whole rate.)
//
//   node tools/aosp/shaped-serve.mjs --port 8080 --image DIR [--mbit RATE] [--rtt MS] [--log FILE]
//
// Mounts: /app/ and the rest of web/ (as tools/web-serve.mjs), /wasm/ (the
// release builds), /img/ -> DIR (the bucket's layout: aosp/<version>/...).
// RATE 0 (default): no shaping, no added latency. Range, HEAD and the
// COOP/COEP headers as tools/web-serve.mjs. --log: one JSON line per request
// (time, path, range, bytes, ms to the last byte). /__ctl/drop?ms=N and
// /__ctl/up cut and mend the line (a dropped connection, lazy-check.mjs).

import { createServer } from 'node:http';
import { open, stat } from 'node:fs/promises';
import { appendFileSync } from 'node:fs';
import { extname, join, normalize, resolve, sep, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ISOLATION, parseRange } from '../web-serve.mjs';

const args = process.argv.slice(2);
const opt = (n, d) => (args.includes(n) ? args[args.indexOf(n) + 1] : d);
const PORT = Number(opt('--port', '8080'));
const RATE = Number(opt('--mbit', '0')) * 1e6 / 8; // bytes per second
const RTT = Number(opt('--rtt', '0'));
const LOG = opt('--log', null);
const IMAGE = opt('--image', null);
const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const mounts = [
  ['/wasm/', join(root, 'target/wasm32-unknown-unknown/release')],
  ...(IMAGE ? [['/img/', IMAGE]] : []),
  ['/', join(root, 'web')],
];
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.wasm': 'application/wasm', '.svg': 'image/svg+xml', '.png': 'image/png' };

const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));
// The line: bytes may be sent once `free` (ms) is past; each send pushes it on.
let free = 0;
const SLICE = 16 << 10;
async function take(n) {
  if (!RATE) return;
  const now = performance.now();
  const start = Math.max(now, free);
  free = start + (n / RATE) * 1000;
  if (free - now > 1) await sleep(free - now);
}

function locate(pathname) {
  for (const [prefix, target] of mounts) {
    if (pathname.startsWith(prefix)) {
      const base = resolve(target);
      const p = normalize(join(base, decodeURIComponent(pathname.slice(prefix.length))));
      return p === base || p.startsWith(base + sep) ? p : null;
    }
  }
  return null;
}

// The line cut (tools/aosp/lazy-check.mjs): until `cutUntil` (ms, Infinity:
// for good) every open response is destroyed and every new request's socket
// too. GET /__ctl/drop?ms=N cuts it for N ms (-1: for good); /__ctl/up mends it.
let cutUntil = 0;
const open_ = new Set();
const cut = () => performance.now() < cutUntil;

createServer(async (req, res) => {
  const t0 = performance.now();
  const url = new URL(req.url, 'http://x');
  if (url.pathname.startsWith('/__ctl/')) {
    if (url.pathname === '/__ctl/drop') {
      const ms = Number(url.searchParams.get('ms') ?? '-1');
      cutUntil = ms < 0 ? Infinity : performance.now() + ms;
      for (const r of open_) r.destroy();
    } else if (url.pathname === '/__ctl/up') cutUntil = 0;
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    return res.end(`cut ${cut() ? (cutUntil === Infinity ? 'for good' : `${Math.round(cutUntil - performance.now())} ms more`) : 'no'}\n`);
  }
  if (cut()) return req.socket.destroy();
  open_.add(res);
  res.on('close', () => open_.delete(res));
  const head = { ...ISOLATION, 'Accept-Ranges': 'bytes', 'Cache-Control': 'no-cache', 'Cross-Origin-Resource-Policy': 'cross-origin' };
  if (RTT) await sleep(RTT);
  let file = locate(url.pathname);
  let st;
  try {
    st = file && (await stat(file));
    if (st?.isDirectory()) st = await stat((file = join(file, 'index.html')));
  } catch {
    st = null;
  }
  if (!st) {
    res.writeHead(404, head);
    return res.end('not found\n');
  }
  const size = st.size;
  const r = parseRange(req.headers.range ?? null, size);
  if (r === 'invalid') {
    res.writeHead(416, { ...head, 'Content-Range': `bytes */${size}` });
    return res.end();
  }
  const [status, start, end] = r ? [206, r.start, r.end] : [200, 0, size - 1];
  const length = size === 0 ? 0 : end - start + 1;
  res.writeHead(status, { ...head, 'Content-Type': TYPES[extname(file)] ?? 'application/octet-stream', 'Content-Length': String(length), ...(r ? { 'Content-Range': `bytes ${start}-${end}/${size}` } : {}) });
  if (req.method === 'HEAD' || length === 0) return res.end();
  const fh = await open(file, 'r');
  let closed = false;
  res.on('close', () => (closed = true));
  try {
    for (let at = start; at <= end && !closed; at += SLICE) {
      const n = Math.min(SLICE, end + 1 - at);
      const buf = Buffer.alloc(n);
      await fh.read(buf, 0, n, at);
      await take(n);
      if (!res.write(buf)) await new Promise((ok) => res.once('drain', ok).once('close', ok));
    }
    res.end();
  } finally {
    await fh.close();
    if (LOG) appendFileSync(LOG, `${JSON.stringify({ t: Math.round(t0), path: url.pathname, range: req.headers.range ?? null, bytes: length, ms: Math.round(performance.now() - t0), closed })}\n`);
  }
}).listen(PORT, '127.0.0.1', () => console.log(`shaped server on ${PORT}: ${RATE ? `${(RATE * 8) / 1e6} Mbit/s, ${RTT} ms` : 'unshaped'}`));
