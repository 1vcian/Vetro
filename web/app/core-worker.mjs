// A guest core's Worker for the app (ADR 0042): `web/node/core-worker.mjs`,
// started from here so that its script is inside the app's scope. Where the
// host sends no COOP/COEP headers (GitHub Pages) the page is isolated by the
// app's coi-serviceworker, whose scope is app/: a Worker script outside it
// (node/core-worker.mjs) is fetched without the service worker, arrives with
// no Cross-Origin-Embedder-Policy and Chrome refuses it
// (ERR_BLOCKED_BY_RESPONSE, coep-frame-resource-needs-coep-header). This
// script is fetched through the service worker, which adds the headers; its
// imports are then requests of a controlled client.

import '../node/core-worker.mjs';
