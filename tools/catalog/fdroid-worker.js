// Minimal Cloudflare Worker for Vetro's F-Droid APK installs.
//
// Quota design:
// - Browsing, searching, categories, and SHA-256 metadata live in a static
//   ~900 KiB gzipped fdroid-index.json on R2 (0 Worker requests).
// - Icons and screenshots load directly from f-droid.org (0 Worker requests
//   when COEP is credentialless) or via the optional /repo/ path if needed.
// - This Worker is called ONLY when a user clicks Install (1 streaming request
//   per APK install, zero memory buffering).
//
// Route:
//   GET /apk/<name>.apk  -> streams https://f-droid.org/repo/<name>.apk with
//                           CORS + Cross-Origin-Resource-Policy: cross-origin

const ALLOWED_ORIGINS = new Set([
  'https://1vcian.me',
  'http://127.0.0.1:8080',
  'http://localhost:8080',
]);

const APK_RE = /^\/apk\/([A-Za-z0-9._-]+\.apk)$/;

export default {
  async fetch(request) {
    const origin = request.headers.get('Origin') || '';
    const allowOrigin = ALLOWED_ORIGINS.has(origin) ? origin : 'https://1vcian.me';
    const cors = {
      'Access-Control-Allow-Origin': allowOrigin,
      'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
      'Cross-Origin-Resource-Policy': 'cross-origin',
      'Vary': 'Origin',
    };

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: cors });
    }
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      return new Response('Method not allowed', { status: 405, headers: cors });
    }

    const url = new URL(request.url);
    const m = APK_RE.exec(url.pathname);
    if (!m) {
      return new Response('Not found', { status: 404, headers: cors });
    }

    const upstream = await fetch(`https://f-droid.org/repo/${m[1]}`, {
      method: request.method,
      headers: { 'User-Agent': 'Vetro-FDroid-Proxy/0.2' },
      cf: { cacheEverything: true, cacheTtl: 86400 },
    });
    if (!upstream.ok) {
      return new Response(`Upstream ${upstream.status}`, { status: upstream.status, headers: cors });
    }

    const headers = new Headers(cors);
    const len = upstream.headers.get('Content-Length');
    if (len) headers.set('Content-Length', len);
    headers.set('Content-Type', 'application/vnd.android.package-archive');
    headers.set('Cache-Control', 'public, max-age=86400, immutable');
    return new Response(upstream.body, { status: upstream.status, headers });
  },
};
