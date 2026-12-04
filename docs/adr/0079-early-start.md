# ADR 0079 — Early start: the app's work begun before the click

- Status: proposed (M10, 2026-12-04). Branch `web/early-start`, on top of
  `web/document-isolation-policy` (ADR 0074 and 0076). Measurements below
  and in `docs/progress/M10.md` (2026-12-04).

## Context

From "Launch" on the landing page to a usable phone, the browser does, in
order: the app's page, the isolation service worker and a reload (since ADR
0074 every computer with 4 threads or more asks for cores in parallel, so
every such first visit reloads once), the page's module graph (four levels
of static imports), the machine's Worker and its own module graph (three
more levels), the emulator's module (3.6 MB, 1 MB compressed), and only then
the phone's files on the bucket. Each step waits for the one before it:
with 50 ms per request the emulator's module was requested 0.69 s after
the click, the guest's first file 0.76 s after it. GitHub Pages serves
everything with `Cache-Control: max-age=600`, an ETag and 304 answers, so a
repeat visit within ten minutes reads all of that from the HTTP cache.

The emulator's module was fetched as bytes and compiled with
`WebAssembly.compile`, and in an isolated page the response came through
coi-serviceworker, which rebuilds every response to add headers. Chrome
keeps compiled WebAssembly between visits only for `compileStreaming` /
`instantiateStreaming` of a response that has a place in the HTTP cache,
over 128 kB, after TurboFan has compiled it; a 304 keeps it, a 200 with
other bytes drops it (v8.dev/blog/wasm-code-caching). Neither condition
held: the profile's `Code Cache/wasm` stayed empty.

## Decision

1. **Streaming compile** (on by default). The Worker compiles the module
   with `WebAssembly.compileStreaming(fetch(url))` (`compileWasm` in
   `web/app/launch.mjs`); a server without `application/wasm` falls back to
   the bytes. coi-serviceworker leaves same-origin `.wasm` requests to the
   browser (no `respondWith`): a same-origin fetch needs no CORP header, the
   page stays isolated, and the response is the HTTP cache's.
2. **The isolation worker registered ahead of time** (on by default).
   `web/app/early.js`, a small same-origin classic script on the landing
   page and on `/live/`, registers `app/coi-serviceworker.js` (scope `app/`,
   the same registration the app makes) when the page has loaded, with the
   app's own rule (`coi.shouldRegister` in `isolation.js`, for the address
   the page leads to; a unit test checks the two rules agree in 216 cases).
   The click's navigation is then answered by the worker: the app opens
   isolated (COOP/COEP at the top, Document-Isolation-Policy in `/live/`'s
   frame) and never reloads. Where the app would not register it (fewer
   than 4 threads, `cpus=1`, no DIP in a frame, `dip=0`) nothing changes.
3. **The app's code prefetched on intent** (on by default). When the
   pointer enters a link to `app/` (or `/live/`'s Start button), on keyboard
   focus or on a press, early.js adds `<link rel=prefetch>` for the link's
   page, the files of `app/early-files.json` (written by
   `tools/pages/build.sh` from the static import graph of the page and its
   Workers, plus its style, classic scripts and default profiles: 38
   files, 0.66 MB, 0.22 MB gzipped) and the build of the emulator's module
   the app will load (1 MB compressed), plus a `preconnect` to the phone's bucket. Never the phone (0.7 GB) or a guest
   kernel; nothing with Data Saver on (`navigator.connection.saveData`).
   The app page itself also preconnects to the bucket.
4. **Prerender behind a flag** (`?early=prerender` on the landing page).
   Speculation Rules prerender the link on intent. The app waits for the
   activation (`shown()` in `launch.mjs`, `document.prerendering` and
   `prerenderingchange`) before it takes the machine lock, starts the
   Worker or touches saved data. Measured, it adds 0.1 s over the prefetch;
   a prerendered app the visitor never opens still parses the page's code
   and fetches its profile and catalog, so it stays off.
5. **No Background Fetch.** See below.

## What Chrome does (run, not recalled; Chrome 158, macOS, headless)

- Speculation Rules prefetch of `app/` is `PrefetchSuccessfulButNotUsed`
  once the isolation worker controls `app/`: the navigation goes through
  the worker. A document-only prefetch would also save just one request.
- Prerender of the isolated app works: the prerendered page is controlled,
  `crossOriginIsolated` is true, and it is activated by the click
  (`activationStart` about 300 ms). In the prerendered page the module graph
  loads and main.mjs runs, and `new Worker()` does not throw; Web Locks are
  deferred by Chrome, which already held the machine start back before
  `shown()` made it explicit. On a first visit where the worker was not yet
  active, the prerendered page reloaded itself inside the prerender and was
  still activated isolated.
- With DevTools attached Chrome refuses to prerender
  (`PrerenderingDisabledByDevTools`): prerender is measured with a page
  that clicks by itself and reports by request
  (`tests/web/early-start.mjs` measures everything else over DevTools).
- The wasm code cache: empty before this change in the isolated page, 0.9
  to 2.7 MiB after it, written some seconds after the start (a visit closed
  within 2 s leaves none). It did not change the time to the Linux demo's
  shell on a cold boot (1.77 s median either way, 3 + 3 runs): the module's
  own compile is lazy (10-20 ms) and that boot is the guest's time, not
  the host code's tier-up. It is kept because it costs nothing and lets
  Chrome skip recompiling the hot host code.

## Measured

Apple M2 Pro (12 threads), macOS, Chrome 158.0.8127.108 headless, the site
as built by `tools/pages/build.sh` served by `tools/web-serve.mjs` under
`/Vetro/` without COOP/COEP, with GitHub Pages' caching (`max-age=600`, 304)
and 50 ms added to every answer (`--latency 50`; GitHub Pages measured
from the same machine: 16 ms RTT, 150-180 ms first byte on a cache miss).
Click on the landing page's Linux demo link to the shell's prompt, a fresh
profile each run, the visitor's pointer on the link 300 ms before the
press (`node tests/web/early-start.mjs --latency 50 --hover 300`):

| | first visit, median (min-max), n=5 | repeat visit |
|---|---|---|
| before (`web/document-isolation-policy`) | 2.65 s (2.58-2.94), 2 loads of the app | 1.68 s |
| after | 1.87 s (1.82-1.98), 1 load | 1.66 s |
| after, `?early=0` (n=3) | 2.64 s | 1.68 s |
| after, no hover (press at once, n=3) | 2.28 s | 1.67 s |
| after, `?early=prerender` (no DevTools, n=5) | 1.82 s (1.76-1.99) | |
| same harness, default / `?early=0` (n=5) | 1.92 s / 2.56 s | |

Without added latency the reload cost 40-50 ms and the gain is that much.

The phone, same machine and settings, `--port 8080` (the bucket's CORS),
click on "Launch Vetro" to the start of the phone's download (`--os android
--until download`: the phone is not run on the Mac), n=3:

| | first visit, median (min-max) | request of the phone's first piece |
|---|---|---|
| before | 1.61 s (1.57-1.69), 2-3 loads of the app | 1.53-1.65 s after the click |
| after | 1.05 s (0.99-2.07), 1 load | 0.94-2.05 s |

Everything after the download's start (0.7 GB, then the restore) is
unchanged by this ADR, so on a first visit the phone is usable about 0.55 s
sooner than before, whatever the download takes. On a repeat visit the
phone is restored from OPFS and there was no reload to remove: click to
Ready on the phone is still to be measured on the build VM.

## Background Fetch

Chrome 74+ downloads a background fetch with the tab closed and shows it in
its own download UI (developer.chrome.com/blog/background-fetch). For the
phone it adds little and costs much:

- the responses are available only when the whole fetch succeeds, fails
  or is aborted (`backgroundfetchsuccess` and the others): the page cannot
  verify, write or restore piece by piece while it downloads, which the
  page does now (SHA-256 of each piece before it is written, resume from the
  last good piece);
- they must then be copied out of the browser's store (the phone twice on
  disk for a while, 1.4 GB, against the quota);
- it needs a service worker for every visitor, one-core visitors included,
  merged into coi-serviceworker (one worker per scope), and the user may
  have turned automatic downloads off (the promise rejects).

The only gain is for a visitor who closes the tab during the first
download; a reload already resumes where it stopped. Not prototyped.

## Consequences

- One reload less on every first visit with 4+ threads that comes through
  the landing page or `/live/`; a direct link to `app/` still reloads once
  (isolation.js unchanged). Embeds on other sites are unaffected: their
  frame has the embedding site's storage partition, where the landing page
  never registered anything.
- coi-serviceworker changes, so returning visitors' controlled pages see
  `updatefound` once after the deploy and reload once (coi-serviceworker's
  own behaviour on any update).
- The worker no longer answers requests to `127.0.0.1`/`localhost` or the
  navigation of Vetro Connect's local phone (`?gateway=http://127.0.0.1:…`):
  with the worker registered ahead of time it may be there when Connect
  opens its page, and such a page must not be isolated and must reach
  Connect from the page (Local Network Access prompt). Before this change a
  visitor who had once started the app with cores was already in that case.
- `app/early-files.json` follows the code: it is generated at build time
  from the import graph, and a file missing from it is only a request that
  is not prefetched.
- Composes with ADR 0076 (DIP): the worker's DIP branch is untouched, and
  `/live/` pre-registers with the frame rule. With ADR 0074 (`auto` default)
  the pre-registration covers almost every desktop visitor.
