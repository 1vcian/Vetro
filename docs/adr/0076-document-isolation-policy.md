# ADR 0076 — Document-Isolation-Policy: parallel cores in an embedded phone

- Status: accepted (M4, 2026-12-04). Spike on branch
  `web/document-isolation-policy` behind `?dip=1`, then the default on top
  of ADR 0074's one 4-core phone (`smp/one-phone-default`). Amends ADR 0042
  (coi-serviceworker is no longer vendored unmodified) and ADR 0052
  (embedded phones run more than one core). Measurements below and in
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

### 2. Vetro behind `?dip=1` (the spike)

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

### 3. Android, an embedded phone on the build VM (the spike, before ADR 0074)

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

### 4. The default (`tests/web/browser-dip-embed.mjs`, `tests/web/pages.mjs`)

On top of ADR 0074's default, the Linux guest embedded with no core
parameter (`auto`), Chrome 158 on the Mac (12 threads, so `auto` = 4; the
M3 kernel uses two of them, CONFIG_NR_CPUS=2), 2026-12-04:

| Page | isolated | navigation | app loaded | cores in parallel | two busy shells |
|---|---|---|---|---|---|
| embedded, default | yes | one reload | once | 4 | 6.9 s |
| embedded, `dip=0` | no | no reload | once | 1 | 2.2-2.4 s |
| standalone, COOP/COEP from the server | yes | — | — | 4 | 6.7-6.9 s |

With start.mjs not waiting for `vetroIsolation`, the same test fails: the
frame loaded the app twice (it started, fetched the profiles and started
its machine Worker before the reload). pages.mjs and browser-live.mjs (the site
served without headers, as Pages does): the live demo's phone frame is
cross-origin isolated after one reload in a page that is not, and a request
the page sends while the frame loads is kept and delivered after the one
`vetro:ready`.

### 5. Android with the default, on the build VM (`tests/web/android-dip-embed.mjs`)

The four-core phone of ADR 0074 (with the install-freeze fix, main
4d0a1a5), read from the VM's mirror of the bucket, the app served without
isolation headers on `localhost`, the host page on `127.0.0.1` with none
either; Chrome 154, 8 threads, 2026-12-05.

`--compare` (queue job 00059-dip, timing: alone on the VM), the demo phone
embedded and the ordinary page (its `demo=1` starts the plain phone: the
same machine, without the demo apps) interleaved, each case in a fresh
profile; the guest's own time (`/proc/uptime`) over 60 s at Home, then
Settings started with adb until it has the focus:

| Case | isolated | navigation | cores online | guest time over 60 s | MIPS | Settings in front after |
|---|---|---|---|---|---|---|
| embedded, 4 | yes | one reload | 0-3 | 95.6 s | 612 | 22.0 s |
| page, 4 | yes | one reload | 0-3 | 101.7 s | 650 | 25.7 s |
| embedded, 2 | yes | one reload | 0-1 | 103.3 s | 666 | 28.6 s |
| page, 2 | yes | one reload | 0-1 | 105.9 s | 678 | 33.3 s |
| embedded, 1 (`dip=0`) | no | none | 0 | 101.2 s | 165 | 32.1 s |
| page, 1 (`cpus=1`) | no | none | 0 | 101.0 s | 164 | 40.5 s |
| embedded, 4 | yes | one reload | 0-3 | 99.6 s | 642 | 20.9 s |
| page, 4 | yes | one reload | 0-3 | 102.1 s | 654 | 25.3 s |

The embedded phone runs its cores as the ordinary page does: guest time and
MIPS within 6 % of the page's at Home (the frame visible, guest speed 1),
and Settings came to the front sooner in every pair (the phones differ:
the demo phone embedded, the plain phone on the page). More than 60 s of
guest time in 60 s is by design: `aheadMs` (web/app/worker.mjs) compares
guest time with real time since `clock.t0`, so a guest that fell behind
during the start catches up while idle; it is the same on every case. The
criterion is relative to the ordinary page in the same job, not a fixed
number of guest seconds (an earlier check that read the clock after an
install, on a VM shared with other jobs, mistook a busy guest for a slow
one).

The functional check (job 00065-dip, beside other jobs on the VM), each
case in a fresh profile:

| Case | isolated | navigation | `vetro:ready` | cores online | in front | the host's `vetro:open-app` | guest time over 60 s at Home |
|---|---|---|---|---|---|---|---|
| `embed=1&demo=1` | yes | one reload | 1 | 0-3 | launcher | Flowit opened, in front after 21.0 s | 105.2 s |
| `embed=1&app=minesweeper` | yes | one reload | 1 | 0-3 | Minesweeper | Chromium installed and opened, in front after 326.5 s | 114.3 s |
| `embed=1&demo=1&dip=0` | no | none | 1 | 0 | launcher | — | 107.0 s |

An install with four cores online in an isolated frame finished and the
app came to the front: the install freeze of 2026-12-04 did not come back.

## Decision

1. **Frames get DIP, top-level pages keep COOP/COEP.** The service worker
   adds `Document-Isolation-Policy: isolate-and-require-corp` (the same
   subresource rule as COEP `require-corp`) to a navigation whose
   `request.destination` is `iframe` (or `frame`), with no COOP/COEP; a
   top-level navigation gets COOP/COEP as before. `dip=0` in the frame's
   address: COOP/COEP as before (one core).
2. **Who registers the worker** (`isolation.js`): the rule of ADR 0074's
   default (`threads=1`, `cpus` above 1, `auto` on 4+ threads; never
   Connect's local phone), and in a frame only where DIP is shipped:
   `navigator.userAgentData` with a `Chromium` brand at version 137 or
   later, not mobile, and not with `dip=0`. Elsewhere (Chrome or Edge
   before 137, other browsers, `dip=0`) the frame registers nothing and
   does not reload: one core, as before. `crossOriginIsolated` after the
   reload stays the real answer: `auto` gives cores only to an isolated
   page (main.mjs), and the page brings that many of the parked cores
   online (ADR 0074), `app=` and `demo=1` included. The embed takes the
   main page's path through `phoneOnlineCores` (web/node/android.mjs):
   whatever rule holds there holds for embeds (the one-core hold for
   `auto` of 2026-12-04 applied to them too, and was lifted with the
   install-freeze fix, 4d0a1a5).
3. **Nothing starts before the reload.** `isolation.js` exposes
   `vetroIsolation`, a promise that start.mjs awaits before it loads the
   app: at once where no worker is needed or the page is isolated; never
   while coi-serviceworker's reload (or the `controllerchange` reload) is
   under way; otherwise once it is clear none comes (the worker refused:
   no service workers in that frame or window; or the page is controlled
   and still not isolated), at most 20 s. So the first visit fetches no
   phone, starts no machine and posts no `vetro:ready` before the reload;
   `vetro:ready` is posted once, by the reloaded page. A `postMessage` from
   the host before `vetro:ready` is lost, as the embedding guide already
   said (wait for `vetro:ready`). This also applies to the standalone
   page's first visit, which used to start a one-core phone and reload
   under it.
4. **Not on the standalone page.** Measured (spike, above), DIP changes
   nothing there: the reload stays, the cores run the same, and COOP/COEP
   is not tied to one engine. The app embeds no frames and opens no
   popups, so what DIP would lift costs nothing.

## Consequences

- The vendored coi-serviceworker has a Vetro branch for frame navigations;
  ADR 0042's "vendored unmodified" is amended.
- An isolated frame is its own agent cluster: the live demo page (same
  origin as the app) can no longer read the frame's `window` synchronously;
  it never did except in tests (pages.mjs now reads the frame through its
  own target). Its API is `postMessage`, which works unchanged.
- Each isolated embedded phone gets a renderer process of its own; the
  phone already uses several hundred MB.
- Not run by us: Edge (the support claim rests on Microsoft's release
  notes), and Chrome's Local Network Access from an isolated frame to Vetro
  Connect on 127.0.0.1 (the platform test's two sites were both loopback).
  The guides say so.
- Safari's negative position means DIP may never be cross-browser; Vetro is
  desktop Chrome/Edge only.
