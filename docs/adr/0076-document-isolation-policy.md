# ADR 0076 — Document-Isolation-Policy: parallel cores in an embedded phone

- Status: proposed (M4, 2026-12-04; branch `web/document-isolation-policy`,
  a feasibility spike behind `?dip=1`). Would amend ADR 0042 (isolation:
  coi-serviceworker is no longer vendored unmodified) and ADR 0052
  (embedded phones get more than one core). Measurements below and in
  `docs/progress/M4.md` (2026-12-04).

## Context

Cores in parallel need a cross-origin isolated page: a shared
`WebAssembly.Memory` posted to the core Workers, `Atomics.wait` in them (ADR
0042). The site is on GitHub Pages, which cannot send headers, so the app
registers coi-serviceworker, which adds COOP/COEP to every response and
reloads the page once. That cannot work in an embedded phone (`embed=1` in
an iframe on someone else's site, ADR 0052): COOP/COEP isolation of a frame
needs the embedding page to be isolated too, and ordinary sites are not.
Embedded phones are therefore stuck at one core.

Chrome's `Document-Isolation-Policy` (DIP) header, values
`isolate-and-require-corp` and `isolate-and-credentialless`, makes one
document cross-origin isolated by giving it a process (an agent cluster) of
its own, with no requirement on its embedder or its opener
([WICG explainer](https://github.com/WICG/document-isolation-policy)).

Shipping status, from primary sources:

- [chromestatus 5141940204208128](https://chromestatus.com/feature/5141940204208128)
  (read through its JSON API on 2026-12-04): Chrome desktop **137**,
  Android **146**, no WebView. Firefox: "positive" standards position;
  Safari: "negative".
- [Chrome blog, 2025-05-01](https://developer.chrome.com/blog/document-isolation-policy):
  "shipping in Chrome 137 for desktop only".
- [Edge 137 web platform release notes](https://learn.microsoft.com/en-us/microsoft-edge/web-platform/release-notes/137)
  (Edge 137, 2025-05-29) list "Document isolation policies".

There is no script feature test: a browser without DIP ignores the header,
and the page is simply not isolated.

## What was measured

### 1. The header in a cross-site frame (`tests/web/dip-isolation.mjs`)

A host page on `127.0.0.1` with no isolation headers; a frame on
`localhost` (another site). Six frame modes, in five browser setups. Chrome
158.0.8127.108 (headless, macOS), 2026-12-04, every case passed:

| Frame mode | `crossOriginIsolated` | shared Memory + `Atomics.wait` in a Worker | no-cors image without CORP |
|---|---|---|---|
| no header (control) | false | no (`SharedArrayBuffer is not defined`) | loaded |
| DIP `isolate-and-require-corp` from the server | **true** | **yes** | blocked |
| DIP `isolate-and-credentialless` from the server | **true** | **yes** | loaded |
| DIP `isolate-and-require-corp` added by the frame's service worker | **true** (after one reload) | **yes** | blocked |
| DIP `isolate-and-credentialless` added by the service worker | **true** (after one reload) | **yes** | loaded |
| COOP/COEP added by the service worker (today's app) | false | no | blocked |

The same results in all five setups: a fresh profile; Chrome's setting
"block third-party cookies" (`profile.cookie_controls_mode` 1; the frame's
third-party cookie was indeed withheld); an Incognito window (`--incognito`,
its own tab; the cookie withheld by Incognito's default setting, which
proves it was the Incognito profile); a DevTools off-the-record context with
third-party cookies blocked. So the first load in a third-party frame
(register the worker in partitioned storage, reload) works in all of them.
The fifth setup, Chrome with the feature switched off
(`--disable-features=DocumentIsolationPolicy`, standing in for Chrome before
137): nothing is isolated, nothing else breaks, the service-worker modes
cost one useless reload.

In every mode, isolated or not: a module Worker with an import (isolated
too: `self.crossOriginIsolated` in it), an OPFS sync access handle in a
Worker, WebGL2, a CORS fetch with `Range` to the other site (206), a
WebSocket to the other site, a `postMessage` round trip with the host page
all work. The service worker added the header only to navigations whose
`request.destination` is `'iframe'`, which is how the app could tell a frame
from a top-level page without a flag.

### 2. Vetro behind `?dip=1` (`tests/web/browser-dip-embed.mjs`)

The prototype (below) with the Linux guest, the app's server without
isolation headers (as Pages), the phone in a cross-site frame of a host page
without headers, Chrome 158 on the Mac, 2026-12-04, two busy shells timed
(median of three, after the snapshot at the prompt):

| Page | isolated | cores | two busy shells |
|---|---|---|---|
| embedded, `cpus=2` (today) | no | 1 | 1.8-2.0 s |
| embedded, `cpus=2&dip=1` | **yes** (one reload) | **2 in parallel** | 6.7-6.9 s |
| standalone, COOP/COEP from the server, `cpus=2` | yes | 2 in parallel | 6.9 s |
| standalone, COOP/COEP from the server, `cpus=1` | yes | 1 | 2.0-2.2 s |
| standalone, no server headers, `cpus=2&dip=1` | yes (one reload) | 2 in parallel | 6.3-6.9 s |

DIP's parallel cores run exactly as COOP/COEP's do. (Two busy shells are
slower on two cores than on one, on both paths: the known cost of a shell
loop with the cores in parallel, M4 log 2026-12-03, not DIP's.)

### 3. Android, an embedded phone on the build VM

`tools/aosp/live-path.mjs --embed --webgl` (new option: the app in a
cross-site frame filling a host page on 127.0.0.1 with no isolation
headers; the page's state read in the frame, the mouse through the top
page), this branch's app served without headers on `localhost:8080` (an
origin the bucket's CORS rules allow), Chrome 154.0.8037.57 on the build VM
(8 threads), fresh profiles (first visit: the ready-made `phone-light`
phone downloaded from the bucket), the user's path of live-path, one run
each, 2026-12-04:

| | `embed=1&cpus=1` | `embed=1&cpus=2&dip=1` |
|---|---|---|
| frame isolated / cores in parallel | no / 1 | **yes / 2** |
| `vetro:ready` to the host page | 1 | 1 |
| download (685 MiB from the bucket, CORS + Range) | 14.1 s | 13.9 s |
| ready (restored) / adb | 21.6 s / 30.9 s | 23.9 s / 33.6 s |
| app drawer (settled) | 3.4 s | 4.1 s |
| Settings (`am start`, settled) | 18.8 s | 13.9 s |
| Home (settled) | 25.4 s | 16.2 s |
| Minesweeper installed | 23.6 s | 24.1 s |
| Minesweeper opened (settled) | 16.1 s | 14.0 s |
| Home 2 | 7.5 s | 4.5 s |
| the five path actions, sum | **86.4 s** | **63.6 s** (1.36x) |
| warm / cold start of Minesweeper | 7.1 / 8.9 s | 7.8 / 8.7 s |

The isolated embedded phone downloads from the bucket, restores, runs
WebGL2, OPFS and adb, answers the embed API and runs its two cores in
parallel; the path is about a third faster, in line with the standalone
page's 2-core gain (ADR 0074's context: 76-118 s with 1 core, 46-49 s with
2, on the light profile). One run per case: the numbers carry the VM's
noise; the gain needs repeating before it is quoted to users.

## Decision (recommended)

1. **Embedded phones use DIP; the standalone page keeps COOP/COEP.** The
   service worker adds `Document-Isolation-Policy: isolate-and-require-corp`
   (the same subresource rule as today's COEP `require-corp`) to a
   navigation whose destination is a frame, and COOP/COEP to top-level
   pages as today. `isolation.js` registers the worker in a frame only where
   DIP is shipped: `navigator.userAgentData` with a `Chromium` brand at
   version 137 or later, not mobile. Elsewhere (Chrome before 137, other
   browsers) nothing changes: no worker in the frame, one core, no wasted
   reload. `crossOriginIsolated` after the reload stays the real answer
   (main.mjs already falls back to one core without it).
2. **Not on the standalone page.** Measured, it changes nothing there: the
   reload stays (the header still comes from the worker on Pages), the cores
   run the same, and COOP/COEP works in every browser Vetro might ever
   support while DIP is Chromium-only. The app embeds no frames, so COEP's
   one restriction DIP would lift (frames need COEP or CORP) costs nothing.
   Dropping COOP would only matter for popups, which the app does not use.
3. **Kept off by default until the Android run below is repeated on the
   hosted runners and the default rule (1) replaces the `?dip=1` flag.**

## Consequences

- The vendored coi-serviceworker gets a Vetro branch (the DIP header for
  `dip=1` navigations in the prototype; for frame navigations in the
  default). ADR 0042 said "vendored unmodified": amended.
- Each isolated embedded phone gets a renderer process of its own (DIP's
  isolation is by process); the phone already uses several hundred MB, so
  this is small beside it.
- A host page cannot reach into the frame synchronously anyway (cross-site):
  the embed API is `postMessage` and works unchanged (measured).
- Chrome's Local Network Access (Vetro Connect on 127.0.0.1 from a public
  site) is not affected by DIP but was not measured here (the test's two
  sites were both loopback).
- Safari's negative position means DIP may never be cross-browser; Vetro is
  desktop Chrome/Edge only, so this does not limit it today.

## What remains to make it the default

- Replace the flag with the frame rule (1): `request.destination ===
  'iframe'` in the worker, `vetroDipSupported()` in `isolation.js`.
- Compose with `web/auto-cores-main` (auto as default; it never registers
  the worker for `embed=1`): its `embed=1 → false` becomes `embed=1 &&
  !vetroDipSupported() → false`; its `autoChoice` then sees an isolated
  frame and picks cores, but it keeps one core for `app=` (ready-made app
  snapshots are one-core), and the demo phone has only a one-core
  ready-made snapshot: most embeds would still get one core.
- `smp/one-snapshot` (ADR 0074, one 4-core snapshot with cores parked)
  removes that limit: an embedded demo or app phone restored with its cores
  parked could unpark them when the frame is isolated. Its diff touches
  main.mjs and the worker, not isolation.js or the service worker: no
  conflict with this one.
- Docs: `docs/user/embedding.md` ("An embedded phone runs one core") and
  `docs/user/speed-and-cores.md` ("Why more cores need a reload").
