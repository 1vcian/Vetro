# ADR 0099 — Downloads that go quiet are abandoned and resumed

- Status: accepted (M10, 2026-12-19, branch `web/download-stall`). No change
  to vetro-wasm, to the Worker protocol's existing messages or to any
  interface in `docs/specs/`: the `prebuilt` message gains optional fields.

## Context

On 2026-12-19, twice in a few hours on GitHub's hosted runners, a visit never
got its phone and said nothing:

1. phone-tests run 50442995990, job `rotation` (155643462851): `the restore:
   did not arrive in 1200 s (state: downloading the home-screen snapshot
   (709 MiB))`. The same test on the same commit passed on a rerun; the
   run's other jobs downloaded the same file from the same CDN at the same
   time. The state quoted is the status line, which the download's progress
   does not update, so the log cannot tell a download that stopped from one
   that crawled (709 MiB in 20 minutes is 0.6 MB/s, against 50-80 MB/s
   measured from the Mac that morning).
2. ci run 50445697127 (attempt 1), job `pages` (155671949609), step "Site in
   the browser": after `Launch Vetro: the phone starts by itself
   ("Downloading the phone: 0 MiB of 708 MiB …")` at 06:03:18Z nothing was
   printed until the step's 20-minute limit. That line is printed once the
   download has started; the test does not wait for the download after it.
   It navigates to `/live/`, starts the embedded phone and polls the phone's
   frame through its own DevTools target (`followFrame`). It is not a
   download at all (see "The tests' own hang").

### What hangs (observed, 2026-12-19)

A local server that sends the headers and 4 KiB and then nothing ("silent
mid-stream"), and one that accepts the connection and never answers ("never
answers"), against each download the page depends on
(`node observe.mjs` in the agent's scratchpad, Node 22.20, horizon 75 s):

| Download | Silent mid-stream | Never answers |
|---|---|---|
| ready-made phone, `downloadPrebuilt` | hangs | hangs |
| disk blocks on demand and the prefetch lists' blocks, `RangeSource.read` | hangs | hangs |
| image files' size probe, `RangeSource.open` | hangs | hangs |
| disk map, `LayoutSource.open` (outside `prepareAndroid`'s limit) | hangs | hangs |
| boot images, kernel and initramfs (`fetch` + `arrayBuffer` in the Worker) | hangs | hangs |
| lazy restore's background pieces (`fetchPieces`, `?lazy=1`) | hangs | hangs |
| info file, `findPrebuilt` | gives up at 20 s (cold boot) | 20 s |
| image manifest and disk map in `prepareAndroid`, prefetch list, lazy side file | bounded by `withTimeout` (20 s) | 20 s |
| JIT hint, `fetchJitHint` | bounded (60 s) | 60 s |

Node's own fetch (undici) would give up after 300 s; Chrome has no such
limit on a response body, so in the page "hangs" means for ever: a TCP
connection whose peer went away without a FIN or RST stays open until the
tab closes. A disk read that hangs is worse than a download that hangs: the
guest's time is stopped while it waits (ADR 0014), so the phone freezes with
no message; a prefetch read that hangs also holds every guest read of the
same blocks (`inflight`).

### The slowest legitimate gap (measured, 2026-12-19, the Mac)

`node gaps.mjs <url> <MiB> [Mbit/s] [offset MiB]` (scratchpad), the
tablet-light phone of image 160cb2d from `cdn.1vcian.me`, gaps between
consecutive `reader.read()` results:

| Line | Bytes | Rate | First byte | Gap p99 | Longest gap |
|---|---|---|---|---|---|
| Mac, full speed | 200 MiB from 0 | 71 MB/s | 125 ms | 1.5 ms | 79 ms |
| Mac, full speed | 64 MiB from 600 MiB | 78 MB/s | 110 ms | 1.3 ms | 29 ms |
| 20 Mbit/s (local proxy, token bucket) | 100 MiB from 300 MiB | 2.5 MB/s | 122 ms | 12.8 ms | 16 ms |

Ten 1 MiB ranges at offsets across both phones, `curl -r`: first byte in 78
to 157 ms, every one `cf-cache-status: DYNAMIC` (Cloudflare does not cache
the snapshots: every request goes to R2, so there is no cold-cache case
slower than these).

## Decision

1. **A quiet limit, not a time limit.** `STALL_MS` = 30 s
   (`web/node/stall.mjs`): a request that receives nothing (no headers, or
   no bytes of its body) for 30 s is abandoned (its fetch aborted). The
   clock restarts with every piece of the body that arrives, and it does
   not run while the page itself is busy (hashing or writing a chunk), so a
   slow download that keeps moving never trips it, at any speed. 30 s is
   about 400 times the longest gap measured above, and longer than TCP
   takes to come back after a 10-15 s drop of the line (its retransmissions
   at 1, 2, 4, 8 and 16 s). What a trip costs is small: the ready-made
   phone resumes from its last verified 16 MiB chunk.
2. **A stall is an error like the others.** Every download that retried
   network errors retries a stall the same way and as many times:
   `downloadPrebuilt` resumes with a Range from the last verified chunk (up
   to 6 times in a row; a verified chunk resets the count), `RangeSource`
   asks again (3 attempts), the lazy pieces 8. The boot images, kernel and
   initramfs, which retried nothing, are asked 3 times. When the retries
   run out the error stops the start as before, with the reason.
3. **The visitor is told.** While the ready-made phone's download waits to
   try again, the progress line says so: `Downloading the phone: 112 MiB of
   708 MiB. Nothing arrived for 30 s: trying again (2 of 7)…` (or `The
   connection broke: trying again …` for an error). When it gives up:
   `The download stopped (nothing arrived for 30 s, 7 times in a row).
   Reload the page to resume it.` A disk read that is asked again writes a
   status line (`disk read asked again: nothing arrived for 30 s (2 of
   3)`). These lines carry nothing of the visitor's (sizes and counts), so
   the diagnostic report keeps them (`LOG_LINES`), and it gains
   `download.stalls` next to `download.retries` and `download.error`,
   which the `downloading` and `failed` messages now carry too (they were
   only on `done`).
4. **A test knob.** `?stallms=N` (at least 100) sets the ready-made phone's
   quiet limit, so the Chrome test (`tests/web/browser-stall.mjs`, pages
   job) sees the give-up in seconds instead of four minutes.
5. **What is already bounded stays as it is.** The small files under
   `withTimeout` (ADR 0090, 20 s for the whole answer) and the JIT hint
   (60 s) keep their limits.

### The tests' own hang

Measured with headless Chrome 159 on the Mac (`detach-probe.mjs`,
scratchpad): a `Runtime.evaluate` pending in an out-of-process frame's
session gets **no answer at all** when that frame's target goes away
(removed, or reloaded into another process, which the phone's frame does
when the isolation service worker reloads it, ADR 0076): Chrome sends
`Target.detachedFromTarget` and drops the command. A pending evaluation in a
page that navigates to another process is answered with an error ("Inspected
target navigated or closed"). `tests/web/chrome.mjs` waited for every answer
for ever, and `waitFor` only checked its time between two answers, so one
lost answer held the test until the job's limit. This is the likely cause of
incident 2: between the line printed and the next one the test polls the
phone's frame every 200 ms while the frame starts and isolates itself. It is
a likely cause, not an observed one: that run left no log beyond the line.

- A detached session's pending commands are rejected at once (`DevTools
  <method>: the target detached`), which `FramePage` already retries on its
  frame's next target, as puppeteer does.
- `waitFor` does not wait for a predicate longer than its own limit plus
  30 s, and its failure reads the state with a limit of its own: it fails
  with its sentence, now also quoting the progress line.
- `Page.eval` has a limit (10 minutes by default, `eval(expr, { ms })`):
  longer than any evaluation a passing test makes (installs and adb shell
  commands included), shorter than a job.

## Consequences

- A connection that goes quiet costs at most 30 s per attempt, and a
  visitor whose line died sees why, then a plain sentence once the retries
  are spent (about 4 minutes for the ready-made phone: 7 × 30 s plus the
  pauses).
- A disk read on a dead line now ends, after 3 × 30 s, in the guest's I/O
  error (as a network error did), instead of a frozen phone.
- Not covered: the site's own files (the module, the app's scripts) and the
  wasm, served by the site, not by the image's CDN.

## Verification

See `docs/progress/M10.md` (2026-12-19, ADR 0099).
