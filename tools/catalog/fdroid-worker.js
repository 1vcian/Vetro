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
//
// Not an open proxy (ADR 0089, amendment of 2026-12-19; tested without the
// network by tests/web/fdroid-worker.mjs):
// - the only upstream is https://f-droid.org/repo/<name>.apk, <name> a single
//   path segment of [A-Za-z0-9._-] that starts with a letter or digit (at
//   most 200 characters before .apk; every name in the index fits);
// - GET and HEAD only (OPTIONS answered here); nothing of the request is
//   forwarded but its method: no query, no Range, no header;
// - a request whose Origin is neither the site's nor a loopback page's (the
//   dev server, Vetro Connect's viewer on 127.0.0.1:<port>) is refused with
//   403 before anything is fetched; browsers always send Origin on the
//   page's cross-origin fetch, so this only turns away other sites' pages and
//   clients that do not say where they come from;
// - an upstream redirect is not followed (f-droid.org answers 200 directly);
// - an upstream Content-Length over MAX_APK_BYTES is refused (the largest
//   APK in the index of 2026-12-08 is 1.48 GB).

const ALLOWED_ORIGINS = new Set([
  'https://1vcian.me',
]);
// Loopback pages on any port: the dev servers on 8080, Vetro Connect's
// viewer on 127.0.0.1:8787 or whichever port it found free.
const LOOPBACK_ORIGIN_RE = /^http:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):[0-9]{1,5}$/;

const APK_RE = /^\/apk\/([A-Za-z0-9][A-Za-z0-9._-]{0,199}\.apk)$/;

const MAX_APK_BYTES = 2 * 1024 * 1024 * 1024;

export default {
  async fetch(request) {
    const origin = request.headers.get('Origin') || '';
    const base = {
      'Cross-Origin-Resource-Policy': 'cross-origin',
      'Vary': 'Origin',
    };
    if (!ALLOWED_ORIGINS.has(origin) && !LOOPBACK_ORIGIN_RE.test(origin)) {
      return new Response('Origin not allowed', { status: 403, headers: base });
    }
    const cors = {
      ...base,
      'Access-Control-Allow-Origin': origin,
      'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
    };

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: cors });
    }
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      return new Response('Method not allowed', { status: 405, headers: { ...cors, 'Allow': 'GET, HEAD, OPTIONS' } });
    }

    const url = new URL(request.url);
    const m = APK_RE.exec(url.pathname);
    if (!m) {
      return new Response('Not found', { status: 404, headers: cors });
    }

    let upstream;
    try {
      upstream = await fetch(`https://f-droid.org/repo/${m[1]}`, {
        method: request.method,
        headers: { 'User-Agent': 'Vetro-FDroid-Proxy/0.3' },
        redirect: 'manual',
        cf: { cacheEverything: true, cacheTtl: 86400 },
      });
    } catch {
      return new Response('Upstream unreachable', { status: 502, headers: cors });
    }
    const len = upstream.headers.get('Content-Length');
    let refused = null;
    // A redirect (3xx, or status 0 for an opaque one) was not followed and
    // is answered 502, like any other answer that is neither 2xx nor an error.
    if (!upstream.ok) refused = [`Upstream ${upstream.status}`, upstream.status >= 400 && upstream.status <= 599 ? upstream.status : 502];
    else if (len && !(Number(len) <= MAX_APK_BYTES)) refused = ['Upstream too large', 502];
    if (refused) {
      await upstream.body?.cancel();
      return new Response(refused[0], { status: refused[1], headers: cors });
    }

    const headers = new Headers(cors);
    if (len) headers.set('Content-Length', len);
    headers.set('Content-Type', 'application/vnd.android.package-archive');
    headers.set('Cache-Control', 'public, max-age=86400, immutable');
    return new Response(upstream.body, { status: upstream.status, headers });
  },
};
