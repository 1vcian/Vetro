#!/usr/bin/env node
// Static, read-only server for the build VM's mirror of the bucket
// (tools/remote/mirror.mjs, tools/remote/README.md): any page, on any port or
// origin, can read the phone's image, its ready-made phones and the app
// catalog from it, as it would from the bucket.
//
//   node tools/remote/mirror-serve.mjs [--root ~/vetro-mirror] [--port 18080] [--host 127.0.0.1]
//
// - GET and HEAD with Range (one range: 206, 416, suffixes), ETag, streamed
//   from the file (a 700 MB snapshot is never held in memory);
// - CORS open to any origin (`Access-Control-Allow-Origin: *`, preflights
//   answered, Content-Range/Length, ETag and Accept-Ranges exposed) and
//   `Cross-Origin-Resource-Policy: cross-origin`, so a cross-origin isolated
//   page (COEP require-corp) can read it;
// - never serves a path with a segment starting with '.' (the mirror's own
//   state in .mirror/, and the temporary names sync downloads into), so a
//   half-written file is never served;
// - a 404 is appended to <root>/.mirror/misses.log (what a page looked for
//   that the mirror lacks: `mirror.mjs sync` probes those snapshot keys too);
// - GET /__mirror/status: { root, version, syncedAt, pid, since }.
//
// No dependencies besides Node; installed as a copy in ~/vm-run/bin by
// tools/remote/vm-run.sh and started on demand by vm-queue.py (`mirror-start`),
// so it does not depend on any worktree.

import { createReadStream } from 'node:fs';
import { appendFile, readFile, stat } from 'node:fs/promises';
import { createServer } from 'node:http';
import { homedir } from 'node:os';
import { extname, join, normalize, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

export const MIRROR_PORT = 18080;

const TYPES = {
  '.json': 'application/json',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.txt': 'text/plain; charset=utf-8',
  '.apk': 'application/vnd.android.package-archive',
};

/** { start, end } (inclusive) of a Range header on `size` bytes, null if absent, 'invalid' if not satisfiable. */
export function parseRange(header, size) {
  if (!header) return null;
  const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!m || (m[1] === '' && m[2] === '')) return 'invalid';
  let start;
  let end;
  if (m[1] === '') {
    const n = Number(m[2]);
    if (n === 0) return 'invalid';
    start = Math.max(0, size - n);
    end = size - 1;
  } else {
    start = Number(m[1]);
    end = m[2] === '' ? size - 1 : Math.min(Number(m[2]), size - 1);
  }
  if (start >= size || start > end) return 'invalid';
  return { start, end };
}

/** The file under `root` for a URL path, or null (outside the root, or a dot segment). */
export function locate(root, pathname) {
  let rest;
  try {
    rest = decodeURIComponent(pathname);
  } catch {
    return null;
  }
  if (rest.includes('\0') || rest.split('/').some((s) => s.startsWith('.'))) return null;
  const base = resolve(root);
  const p = normalize(join(base, rest));
  if (p !== base && !p.startsWith(base + sep)) return null;
  return p;
}

export const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Expose-Headers': 'Content-Range, Content-Length, ETag, Accept-Ranges, Last-Modified',
  'Cross-Origin-Resource-Policy': 'cross-origin',
  'Timing-Allow-Origin': '*',
};

export function serveMirror({ root, port = MIRROR_PORT, host = '127.0.0.1', log = () => {} }) {
  const since = new Date().toISOString();
  const misses = join(root, '.mirror', 'misses.log');
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    const head = { ...CORS, 'Accept-Ranges': 'bytes', 'Cache-Control': 'no-cache' };
    const done = (status, extra = {}, body = '') => {
      res.writeHead(status, { ...head, ...extra });
      res.end(body);
    };
    if (req.method === 'OPTIONS') {
      return done(204, {
        'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
        'Access-Control-Allow-Headers': req.headers['access-control-request-headers'] ?? 'range',
        'Access-Control-Max-Age': '86400',
      });
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') return done(405);
    if (url.pathname === '/__mirror/status') {
      let state = {};
      try {
        state = JSON.parse(await readFile(join(root, '.mirror', 'state.json'), 'utf8'));
      } catch {
        // not synced yet
      }
      return done(200, { 'Content-Type': 'application/json' },
        JSON.stringify({ root, version: state.version ?? null, syncedAt: state.syncedAt ?? null, files: state.files ? Object.keys(state.files).length : 0, pid: process.pid, since }));
    }
    const file = locate(root, url.pathname);
    let st = null;
    try {
      if (file) st = await stat(file);
    } catch {
      st = null;
    }
    if (!st || !st.isFile()) {
      log(`404 ${url.pathname}`);
      appendFile(misses, `${new Date().toISOString()} ${url.pathname}\n`).catch(() => {});
      return done(404, { 'Content-Type': 'text/plain' }, 'not in the mirror\n');
    }
    const size = st.size;
    const etag = `"${size.toString(16)}-${Math.floor(st.mtimeMs).toString(16)}"`;
    const common = { 'Content-Type': TYPES[extname(file)] ?? 'application/octet-stream', ETag: etag, 'Last-Modified': st.mtime.toUTCString() };
    const r = parseRange(req.headers.range, size);
    if (r === 'invalid') return done(416, { 'Content-Range': `bytes */${size}` });
    const [status, start, end] = r ? [206, r.start, r.end] : [200, 0, size - 1];
    const length = size === 0 ? 0 : end - start + 1;
    const extra = { ...common, 'Content-Length': String(length) };
    if (r) extra['Content-Range'] = `bytes ${start}-${end}/${size}`;
    res.writeHead(status, { ...head, ...extra });
    if (req.method === 'HEAD' || length === 0) return res.end();
    const s = createReadStream(file, { start, end, highWaterMark: 1 << 20 });
    s.on('error', () => res.destroy());
    res.on('close', () => s.destroy());
    s.pipe(res);
  });
  server.keepAliveTimeout = 120_000;
  return new Promise((ok, ko) => {
    server.once('error', ko);
    server.listen(port, host, () => {
      const a = server.address();
      ok({ server, url: `http://${host}:${a.port}`, close: () => new Promise((c) => server.close(c)) });
    });
  });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const opt = (n, d) => (args.includes(n) ? args[args.indexOf(n) + 1] : d);
  const root = resolve(opt('--root', process.env.VETRO_MIRROR_DIR ?? join(homedir(), 'vetro-mirror')));
  const { url } = await serveMirror({ root, port: Number(opt('--port', String(MIRROR_PORT))), host: opt('--host', '127.0.0.1'), log: (s) => console.log(`${new Date().toISOString()} ${s}`) });
  console.log(`${new Date().toISOString()} mirror of ${root} at ${url}/ (pid ${process.pid})`);
}
