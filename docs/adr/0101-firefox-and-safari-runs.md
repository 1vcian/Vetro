# ADR 0101 — Firefox and Safari, driven by the standards and measured on hosted runners

- Status: accepted (M5, 2026-12-19, branch `ci/firefox-safari`). Tests and
  CI only: no change to the page, to vetro-wasm or to any interface in
  `docs/specs/`. Roadmap item 9 (`docs/research/post-launch-roadmap.md`),
  first step. Amended 2026-12-20 (branch `site/hero-demo-video`): the
  page's `browser` notice, by the owner's decision (see the end).

## Context

Every browser test of Vetro speaks Chrome's DevTools protocol
(`tests/web/chrome.mjs`). On 2026-12-10 the owner tried the phone by hand in
Firefox 162 and Safari 26.5 on a Mac and it started and ran about as in
Chrome; the page still shows Firefox and Safari visitors a notice ("Vetro in
the browser is made for desktop Chrome or Edge: in this browser it may not
start or may be very slow"). What was missing was testing: an automated run
per browser, and a table of what each browser gives the app, measured rather
than read from documentation.

## Decision

### How the browsers are driven

`tests/web/webdriver.mjs`, no npm dependency and no driver binary to
install, gives the same `Page` as `chrome.mjs` (its `waitFor`, `until`,
`type`, `consoleText` and `state` are Chrome's own; only `eval` and key
presses go through the standard):

- **Firefox: WebDriver BiDi**, the WebSocket Firefox opens itself with
  `--remote-debugging-port=0` (it prints `WebDriver BiDi listening on
  ws://…`). `session.new`, `browsingContext.create/navigate`,
  `script.evaluate` (awaitPromise), `input.performActions` for keys,
  `browsingContext.captureScreenshot`, and `log.entryAdded` for the page's
  console errors. No geckodriver.
- **Safari: classic WebDriver over HTTP** with `/usr/bin/safaridriver`,
  which ships with macOS (`sudo safaridriver --enable` once per machine, a
  step of the workflow). `execute/async`, `actions`, `screenshot`. Safari's
  driver has no BiDi and no console access.
- **Chrome** runs the same script through `chrome.mjs`, as the baseline on
  the same runner type as Firefox.

A value crosses as JSON in all three (the evaluation returns
`JSON.stringify` of its result), so every test expression that works with
Chrome's `returnByValue` works unchanged. Protocol errors while a document
is being replaced (the isolation service worker's reload) are retried for
up to 30 s; an exception in the page is not.

Firefox runs **in a window under Xvfb** (Mesa's llvmpipe): headless Firefox
161 has no WebGL2 at all (`pageWebgl2: false`, `workerWebgl2: false`, run
50465095737), so the page fell back to software graphics and found no
ready-made phone. A visitor's Firefox has a GPU; Xvfb is the closest a
runner gets.

### The run

`tests/web/browser-matrix.mjs --browser firefox|safari|chrome` writes one
row of the table (`<browser>.json`, screenshots, the page's own diagnostic
report per phase, ADR 0095) in five phases:

1. **caps** — the page served with COOP/COEP: its support check
   (`vetroState.support` and the notice's text) and a probe of what the app
   uses, in the page and in a Worker: cross-origin isolation,
   SharedArrayBuffer, a shared 4 GiB wasm memory, the page's own SIMD and
   tail-call probes, **both real vetro-wasm builds compiled by the
   engine** (whatever features the Rust build and its flags emit), Atomics
   in a Worker, OPFS with a sync access handle written and read back, a
   Blob of a header and an OPFS file (ADR 0097's export without a picker),
   WebGL2 on an OffscreenCanvas in a Worker and the frame hand-over to the
   page (ADR 0047), the clipboard and file APIs of ADR 0097 and 0098, and
   the rest listed in the script;
2. **sw** — the page served without headers, as GitHub Pages serves it:
   does coi-serviceworker make it cross-origin isolated when two cores are
   asked for (ADR 0042)?
3. **linux** — the Linux demo from scratch, one core: the prompt, `echo
   VETRO-$((6*7))` answered, a timed busy loop in the guest shell;
4. **smp** — the same with two cores in the isolated page (the threads
   build, a core in a Worker of its own): both online and in parallel,
   `nproc` says 2;
5. **phone** — the ready-made Android phone of the default profile from the
   bucket (app on 127.0.0.1:8080, which the bucket's CORS allows): restored
   from the snapshot, adb answers, the launcher is the focused window, and
   **the home screen is drawn on the page's canvas** (frames counted by the
   page, the canvas read back in the page and not one flat colour).

A phase that fails is a result, written with its reason. The run exits 1 if
a phase failed, except a failure listed in `EXPECTED_FAILURES` (a finding
below); a listed failure that starts passing also exits 1, so the table is
kept true.

### Where it runs

`.github/workflows/browser-run.yml`, on demand only: push
`browser-run/<name>` (every browser) or `browser-run/<name>--a,b` (only
those), or dispatch it by hand with browsers and phases. ci.yml ignores
those branches. A `build` job on ubuntu-24.04 makes both wasm builds,
restores the guest kernel from ci.yml's cache, checks that the default
profile has a ready-made phone for this vetro-wasm (`prebuilt-key.mjs
--require`) and hands them to the browser jobs as an artifact, so the macOS
job builds nothing. Then `firefox` and `chrome` on ubuntu-24.04 and one
`safari` job on macos-15 (`safari26`, macos-26, only when named: one Safari
job per push).

## The table (measured 2026-12-19)

Runners: `firefox` and `chrome` on ubuntu-24.04 (x64, 4 threads, 16 GB);
`safari` on macos-15 (macOS 15.8.3) and `safari26` on macos-26 (macOS
26.7.3), both "Apple M1 (Virtual)", 3 CPUs, 7 GiB. Browsers as the runners
gave them: **Firefox 161.0**, **Chrome 158.0.8127.88** (headless,
SwiftShader WebGL2), **Safari 27.2** on both macOS images. Runs 50465095737
(1), 50465622238 (2), 50466158461 (3), 50466821402 (4), 50467431380 (5),
50467433693 (6), 50468052609 (7), 50468719041 (8), and 50469419822 (9, the branch's final commit: all three jobs green, Safari's `sw` and `phone` failing as expected).

| What | Chrome 158 | Firefox 161 | Safari 27.2 |
|---|---|---|---|
| The page's support check | no issue, no notice | no issue, no notice (since the amendment of 2026-12-20; before it, the `browser` warning) | `browser` (warning): the notice "may not run Vetro well", with the sentence of the amendment |
| Cross-origin isolated with server COOP/COEP | yes | yes | yes |
| Isolated through coi-serviceworker, no headers (GitHub Pages) | yes, ~0.5 s | yes, ~0.6 s | **no**: controlled, COEP `credentialless` not honoured (runs 1-7) |
| Isolation in a frame (Document-Isolation-Policy, ADR 0076) | yes (137+) | not attempted by the page: one core (not measured here) | same as Firefox |
| SharedArrayBuffer, shared 4 GiB wasm memory | yes | yes | yes |
| Wasm SIMD and tail-call probes | yes | yes | yes |
| Both vetro-wasm builds compiled by the engine | yes | yes | yes |
| Atomics.wait in a Worker, Atomics.waitAsync | yes, yes | yes, yes | yes, yes |
| OPFS, sync access handle written and read back in a Worker | yes | yes | yes |
| Storage quota reported | 10 GiB | 10 GiB | 76.75 GiB |
| WebGL2 on an OffscreenCanvas in a Worker | yes (SwiftShader) | yes (llvmpipe, in a window under Xvfb; **none headless**) | yes ("Apple GPU") |
| That frame (ImageBitmap) drawn on the page's 2D canvas | yes | yes | **no** on the runners: `TypeError` (see F2) |
| 2D canvas read back (getImageData, toBlob) | yes | yes | **no** when GPU-backed (`InvalidStateError`, toBlob null); yes with `willReadFrequently` |
| Web Locks, BroadcastChannel, Compression streams, AudioWorklet | yes | yes | yes |
| WebGPU | yes | no | no |
| Clipboard: readText, writeText, write, ClipboardItem (with a Promise) | yes | yes | yes |
| showSaveFilePicker (ADR 0097's picker export) | yes | no: the `<a download>` path | no: the `<a download>` path |
| A Blob of a header and an OPFS file (that path) | yes | yes | yes |
| DataTransfer, File.stream, pointer capture, fullscreen, `<dialog>` | yes | yes | yes |
| navigator.deviceMemory / userAgentData | yes / yes | no / no | no / no |
| Linux demo, one core: prompt; busy loop (runs 2-4) | 2.4-4.2 s; 2.2-3.5 s | 2.6-3.9 s; 2.3-4.1 s | 5.6-7.2 s; 3.0-3.4 s (runs 2-6) |
| Linux demo, two cores in parallel, `nproc` 2: prompt | 3.4-4.8 s | 2.9-4.4 s | 4.6-6.1 s |
| Ready-made phone restored (snapshot, WebGL2) / adb / launcher in front | 9-15 / 14-21 / 26-40 s | 11-12 / 15-18 / 30-38 s | 15-19 / 22-29 / 40-51 s |
| The home screen drawn on the page's canvas | yes | yes | **no** on the runners: black (F2) |
| Console errors or warnings from the page (BiDi only) | — | none, in every phase | — |

Each browser job takes 1-2 minutes (Chrome, Firefox) and about 4 minutes
(Safari) after a 1.5-minute build job; a push gives all three rows in about
6 minutes of wall time. Timings are from one runner each, and runners differ
by up to 1.5x (ADR 0094): Firefox and Chrome on the same runner type are
within that spread of each other; Safari runs on different hardware and is
not comparable to them.

## Findings

- **F1, Safari, degraded: no cores on the site.** coi-serviceworker answers
  with `Cross-Origin-Embedder-Policy: credentialless`, which Safari 27.2 does
  not honour: the page is controlled but never cross-origin isolated (runs
  1-7, the `sw` phase, header read back in the page). On GitHub Pages a
  Safari visitor therefore gets one core and the single-thread build, after
  one useless reload (`vetroReloadOnce`). With real COOP/COEP headers Safari
  runs two cores in parallel (`smp`, every run). Not fixed in the page: the
  fix is either `require-corp` for Safari in the service worker (cross-origin
  `<img>` without CORP then fail: F-Droid's icons fall back to their
  monogram, and the catalog's icons on the CDN would need `crossorigin`; the
  CDN answers with `Access-Control-Allow-Origin` for the site, f-droid.org
  with neither header, checked with curl on 2026-12-19) or headers from the
  host. Both are a decision for the owner (next work).
- **F2, Safari on the runners, blocker there: nothing is drawn.** A 2D canvas
  backed by the GPU has no backing store: `toBlob` gives null,
  `getImageData` throws `InvalidStateError`, `drawImage(ImageBitmap)` throws
  `TypeError`; the same canvas with `willReadFrequently: true` (CPU-backed)
  works (run 7, `canvas2d*Steps`). The phone restores, adb answers and the
  launcher is in front, but the page's screen stays black: the Worker
  presented 5 frames (`executor.frames`), the page counted 0 because
  `Canvas2DRenderer.drawBitmap` throws (runs 3-6). The same on macOS 15 and
  26. The WebGL frame cannot be drawn on a CPU-backed canvas either (`TypeError`, run 8): the ImageBitmap itself is unusable, so a CPU canvas alone would not fix it; the Worker would have to read its pixels back (`readPixels`) and send bytes. The runners are virtual Macs; the owner saw the phone drawn in
  Safari 26.5 on a real Mac on 2026-12-10, so this is most likely the VM's
  GPU, but it cannot be told from here whether Safari 27 on real hardware
  has it too. Not fixed in the page (it would change the display path for a
  failure seen only in a VM); recorded as an expected failure of the run.
- **F3, Firefox headless, harness only.** Headless Firefox 161 on Linux has
  no WebGL2 (run 1): the page falls back to software graphics, which have no
  ready-made phone, and would cold boot. The run uses a window under Xvfb.
  A visitor is not affected.
- **F4, Firefox and Safari, degraded by design: the embedded phone runs one
  core.** `isolation.js` registers the service worker in a frame only where
  Document-Isolation-Policy ships (Chromium 137+, ADR 0076). Not measured
  here (no frame phase).
- **F5, Firefox and Safari: no memory warning.** Neither has
  `navigator.deviceMemory`, so the page's 8 GB check never fires there (the
  `memory` issue). Nothing to fix: there is no other source.
- **F6, Firefox and Safari: the export takes the download path** (no
  `showSaveFilePicker`), as ADR 0097 planned; the Blob of an OPFS file it
  relies on works in both. The download itself is not exercised.
- **F7, the notice.** When these runs were made both browsers got the
  `browser` warning ("may not start or may be very slow"). For Firefox 161
  the runs contradict it: every phase passed, at Chrome's speed on the same
  runner type. For Safari the phone was not seen drawn (F2). Since the
  amendment of 2026-12-20 desktop Firefox gets no notice and Safari a new
  sentence (below).
- **Nothing else differs.** Every wasm feature the builds and the JIT use,
  SharedArrayBuffer, OPFS sync handles, WebGL2 in a Worker, the clipboard
  and file APIs are present in both; Firefox's console showed no error or
  warning from the page in any phase.

## Consequences

- The page's sentence about browsers stays as it is; the notice changed
  with the amendment of 2026-12-20 (below).
- Firefox and Safari are tested on demand, not on every push: ci.yml's jobs
  are unchanged, and so is every Chrome test (`chrome.mjs` gained nothing
  but a caller).
- The run needs a published ready-made phone for the vetro-wasm it builds
  (like phone-tests.yml); a branch that changes the snapshot key fails at
  the build job, saying so.

## Next work

1. F2 on a real Mac with Safari 27 (the owner's): the phone drawn or
   black. If black there too, a fallback for Safari when a frame cannot be
   drawn: the Worker reads the frame back (`readPixels`) and the page draws
   bytes on a CPU-backed canvas (run 8 shows a CPU canvas alone is not
   enough), with this run as its test.
2. F1: Safari's cores on the site (`require-corp` for Safari in the service
   worker, with CORS images, or host headers), the owner's call.
3. A frame phase (an embedded phone on another origin) to measure F4 rather
   than state it; the export's download in Firefox and Safari.
4. Edge on a Windows runner, and Firefox on macOS, with the same script.
5. Once the rows are stable over a few pushes: the Firefox job in ci.yml
   (2 minutes on a Linux runner), Safari kept on demand.

## Amendment, 2026-12-20: the notice

By the owner's decision ("fine, but do not force it: write that if it does
not work they can try Vetro Connect"), after F7:

- **Desktop Firefox gets no `browser` notice.** `probeBrowser` reports
  `firefox` (a Gecko UA: `Gecko/<n> Firefox/<n>`; Firefox on iOS is WebKit,
  "FxiOS", and is mobile anyway); `browserIssues` leaves it out of the
  `browser` warning. Its other warnings are unchanged: no OPFS, memory, and
  `mobile` for Firefox on a phone or tablet (its UA says Android, or the
  touch rule for iPads).
- **Every other non-Chromium desktop browser** (Safari among them) keeps the
  warning, which still stops nothing, with this sentence (the wording of
  2026-12-20: CI's browser tests run in Chrome, Firefox in these on-demand
  runs, Edge in neither): "Vetro is made for desktop Chrome and Edge, and also runs in Firefox. If it does not start or is very slow in this browser, you can try Vetro Connect on your computer."
- Tests: `tests/web/unit.mjs` (Firefox desktop on Linux and Mac: no issue;
  Safari: the warning with the sentence, not fatal; Firefox on an Android
  phone and tablet and on an iPhone: `mobile`), `tests/web/browser-live.mjs`
  (the browser table: Firefox desktop no notice, Mac Safari the sentence, a
  Firefox Android row), and the `caps` phase of `browser-matrix.mjs` now
  fails if Chrome or Firefox get the `browser` notice or Safari does not.
- Not changed: the statements of which browsers Vetro is made for (the
  landing page's "Desktop Chrome or Edge, 8 GB of memory", the README and
  `docs/user/`); that is the owner's wording.
