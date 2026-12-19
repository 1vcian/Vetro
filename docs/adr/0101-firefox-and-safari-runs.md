# ADR 0101 — Firefox and Safari, driven by the standards and measured on hosted runners

- Status: accepted (M5, 2026-12-19, branch `ci/firefox-safari`). Tests and
  CI only: no change to the page, to vetro-wasm or to any interface in
  `docs/specs/`. Roadmap item 9 (`docs/research/post-launch-roadmap.md`),
  first step.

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

RESULTS

## Findings

FINDINGS

## Consequences

- The page's sentence about browsers and the notice stay as they are (the
  orchestrator takes the proposed wording to the owner).
- Firefox and Safari are tested on demand, not on every push: ci.yml's jobs
  are unchanged, and so is every Chrome test (`chrome.mjs` gained nothing
  but a caller).
- The run needs a published ready-made phone for the vetro-wasm it builds
  (like phone-tests.yml); a branch that changes the snapshot key fails at
  the build job, saying so.

## Next work

NEXT
