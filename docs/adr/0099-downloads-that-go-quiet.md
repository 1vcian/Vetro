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

## Amendment (2026-12-19): disk reads that wait for the network

### Observed

A guest disk read on demand that failed its source's three attempts was an
I/O error for the guest (`diskFail`), before and after the decision above.
The probe `tests/web/android-disk-outage.mjs` (phone-tests run 50464743552,
on fe441e3, the phone-light phone restored through a local proxy of the
bucket) cut the image's network for 10 s, 60 s and 5 minutes while the
phone started an app and read an APK it had not read (`LatinIME.apk`,
19 MB):

| Case | Requests that met the outage | Guest read | Kernel log | After |
|---|---|---|---|---|
| offline 10 s | 6, within 0.9 s | failed 1.2 s in (`cat` status 1) | 3 × `I/O error, dev vda, sector 163696… op READ` | system_server kept, mounts unchanged, Settings opens |
| offline 60 s | 6, within 0.9 s | failed 1.3 s in | the same 3 lines | the same |
| offline 300 s | 6, within 0.7 s | failed 0.7 s in | the same 3 lines | the same |
| quiet 10 s | 1 | waited, done 38.9 s after the start (`cat` status 0) | none | the same |
| quiet 60 s | 2 | waited, done 66.5 s after the start | none | the same |
| quiet 300 s | 6, over 150 s | failed at 187 s | the same 3 lines | the same |

How fast the three attempts go: offline (the connection closed at once),
in well under a second (100 + 200 ms of pause; 310 ms in the unit test);
quiet, 3 × 30 s. So a ten-second drop of the Wi-Fi already gave the guest
read errors, and any quiet outage longer than about 90 s did too. Android
took them quietly this time (erofs on dm-verity, read-only already: no
remount, no panic, system_server kept; the process that read got EIO), but
a read error on a page of a running app's code or of `/data` (f2fs) is a
crash or worse, and a real phone's flash does not fail when its Wi-Fi
drops. (The probe's app start ended in an exception in every case,
including the ones without errors: it named a package with no launcher
activity; corrected afterwards.)

### Decision

6. **A guest read waits for the network.** `DiskFeeder` (`waitForNetwork`,
   on by default) asks a read whose fetch failed on the network (the
   source's attempts used up by errors, quiet connections or 5xx; marked
   `network` by `RangeSource`) again, with a pause growing from 1 s to 30 s,
   for as long as the page is open. The guest's time is stopped while it
   waits (ADR 0014), so the guest sees neither an error nor the delay: the
   most faithful of the two, and deterministic. An answer of the server
   itself (a 404, a wrong `Content-Range`) is still an I/O error: waiting
   would not change it.
7. **The visitor is told, and has a way out.** While a read waits, a note
   under the progress line says: "Waiting for the network: the phone needs
   a part of its disk that has not arrived, and is paused until it does.
   It goes on by itself when the connection is back; reloading the page
   resumes it from its last save." The status line says when the reads
   resumed. The phone is frozen meanwhile (its screen does not change);
   the page itself answers (the lifecycle's ping is answered from the
   Worker's event loop). The report keeps the lines and
   `machine.diskNetwork` (waits, total and longest).
8. **Saves wait with the read.** Saves are taken between two slices of
   the machine, so a save asked while a read waits (the button, an
   automatic or a hidden-page save, ADR 0091) is taken once the read is
   served. A page closed while the phone waits keeps its last save, which
   a reload resumes. Saving a machine stopped on a pending read would be
   sound (the request is repeated after a restore), but it is not needed
   for the way out and is not done.
9. `?diskwait=0` (a test knob) keeps the I/O error.
10. **Only a server that has answered is waited for.** A disk whose server
    never answered in this session (`RangeSource.answered`, or the disk
    map's own answer for a `LayoutSource`) is a configuration error (a wrong
    address, a CORS refusal): its failure is an I/O error with its message,
    as before, unless the browser reports itself offline
    (`navigator.onLine` false). Run 50465981353 (d97e82c): `android-save`'s
    "saved" case failed, but on the ready-made phone's download ("downloading
    the home-screen snapshot", 600 s), before any disk read: the hang of
    `web/download-hang`, not a wait; its "server COOP/COEP" case is the
    CORS-refused configuration this item keeps failing.
11. **The visitor is told the phone resumed** under the progress line ("The
    network is back: the phone resumed.", 15 s) as well as on the status
    line, which a save starting at the same moment takes over (run
    50465981353: `outage-offline-60` and `outage-quiet-300` held everything
    else; the status went straight to "saving the snapshot").

## Amendment (2026-12-19): where a download stops, and the resume record

### Observed

The incidents above did not end on the network: on 2606f6f, with the quiet
limit in place, `rotation-pages` (run 50464259619) stopped at 364 of 708
MiB without a single "trying again" line, and `android-save`'s "saved"
case stopped the same way (run 50465981353). To see where, the download
keeps a trace (`downloadTrace`: the step it awaits and since when, bytes
received and verified, the time spent hashing, writing and recording), the
Worker answers a `diag` message from its event loop, `window.vetroDiag()`
adds the page's lifecycle, the storage estimate and the origin's Web Locks,
and every Chrome test whose wait fails prints it (`tests/web/chrome.mjs`,
`android-save.mjs`); the digest and the resume record got a 60 s limit
(`STEP_MS`). Of 90 jobs on 452ef37 (`rotation`, `rotation-pages`,
`android-save`, `phone-tests/hang-13..42`), 3 failed, all `android-save`'s
"saved" case (runs 50470578880, 50470709332, 50470561664). Run
50470578880: "the browser's storage: no answer in 60 s"; the Worker
answered; its download at step `saveResume`, 24 chunks verified, 384 MiB
received, the 16 MiB digests 1.8 ms in all, the synchronous writes 1.7 s
in all (85 ms at most), the record 60.2 s, of which one call never
answered; one lock held (`vetro-machine`), none waited for; 384 of 10624
MiB of storage used. So the network, the hashing and the snapshot's own
writes were fine: the small asynchronous storage call that writes the
resume record (`<key>.part.json`: `getFileHandle`, then
`createSyncAccessHandle`, a write, `close`, once per verified chunk) did
not answer, after two dozen that had.

### Decision

12. **The resume record is beside the download, never in its path.** It
    only lets a later visit resume; it is not needed by this one.
    `downloadPrebuilt` starts it and goes on: one write under way at most,
    the newest state kept for after it (`skipped` counts the ones
    replaced), each storage call of a write named in the trace
    (`record.step`, `recordSteps`: the longest time in each). A write that
    never answers costs only an older resume point. The download's result
    and the `prebuilt` `done` message carry `records` (written, last
    recorded, skipped, the pending one and its call), and the status line
    says "resume record slow: …" when one took over 5 s or was still
    pending; `android-save` prints `records` for every case, so the call
    that does not answer is named when it happens again.
13. **The cache's own record still has a limit.** `finish` (the snapshot's
    metadata, without which the cache does not see it) is awaited with
    `STEP_MS`; it no longer waits for the removal of the resume record.

Which of the record's calls hangs, and why, is not known yet: the phone
tests on the commit after this one name it if it happens again (each case's
`records`). No reproducer outside the phone exists.

### The "server COOP/COEP" case of `android-save`

Its page is served from `http://localhost:8081` against the bucket. Asked
directly on 2026-12-19 with a cache-busting query (`cf-cache-status:
MISS`, the bucket's own answer), R2 sends `Access-Control-Allow-Origin` for
`http://127.0.0.1:8080`, `http://localhost:8080` and `https://1vcian.me`,
and none for `http://localhost:8081` or `http://127.0.0.1:8081`: that
origin is not in the bucket's CORS rules. Without the query, Cloudflare's
cached copies answer (`cf-cache-status: HIT`, `vary: Origin`, ages of 10
and 11 days): from the Mac the cached manifest had no
`Access-Control-Allow-Origin` even for `localhost:8080`, while the one for
`https://1vcian.me` had it. So the case passes only when the edge serving
the runner holds a copy cached with a fitting header, and fails when it
does not (3 of 30 jobs): the case is unsound against the bucket, not a
load error. The page does not retry a CORS refusal (it is a configuration
error, said as such). The case is optional in the test; using port 8080
for it, or adding the origin to the bucket's rules (the owner's), would
make it sound. Whether the edge can serve the live site a copy without its
header is not known; every copy read for `https://1vcian.me` had it.

## Verification

See `docs/progress/M10.md` (2026-12-19, ADR 0099).
