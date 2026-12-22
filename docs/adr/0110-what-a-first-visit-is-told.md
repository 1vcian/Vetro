# ADR 0110 — What a first visit is told: a sample capture, a question on phones and tablets, the adb queue in view

- Status: accepted (M10, 2026-12-22, branch `app/first-visit-feedback`).
  Builds on ADR 0048 and 0050 (the phone is offline without a gateway),
  0092 (HTTPS in clear) and 0052 (embedded phones).

## Context

A visitor who came for the analysis tools reported where the page left
them guessing:

1. The Network tab was an empty table: without Vetro Connect the phone is
   offline, and nothing in the tab said so, or showed what it would do.
2. The memory scanner answered "No matching process" for an app just
   installed: it lists running processes only and was read again only by
   hand.
3. A command typed on the adb line during an install gave no sign for about
   50 s, and its output then appeared under the next prompt. The Worker runs
   one adb request at a time (`runAdbOp`), and the page appended each answer
   to the end of the output.
4. Nothing on the landing page told Vetro Analysis and Vetro Live apart.
5. On a phone the app warned that phones are not supported, and at the same
   time started to download about 0.7 GB.

## Decisions

1. **The empty Network tab says why, and offers a sample capture.** The
   sample is not written by hand: `tests/web/android-tls.mjs`, on the
   ready-made phone in Chrome, has two test apps (Conscrypt and a WebView)
   talk TLS 1.3 to its own local server, checks the decrypted bytes against
   the server's, and then writes what the page itself shows of those
   requests (`buildSample`, `web/app/sample-traffic.mjs`) to
   `target/aosp/sample-traffic.json`, in the artifact of the nightly job
   `android-tls`. The file in the repository, `web/app/sample-traffic.json`,
   is that artifact, unedited (`commit` in it names the run's commit).
   - Only the fixture's host (`https-fixture.vetro.test`, a reserved name)
     is kept. The test's phone also reaches the real internet for the
     system's own checks: that traffic is left out by `buildSample` and
     refused by `checkSample`, which the page runs too.
   - The file is downloaded from the site on the click, not before.
   - It is shown *instead of* the phone's list, under a banner, never merged
     with it: the live capture goes on in the Worker and is counted on the
     tab. The exports, Clear and the decryption's controls act on the live
     capture, so they are off or hidden until the sample is closed.
   - The local phone's page (Vetro Connect) uses the same panel: Connect
     serves the module and the sample itself.
   - Rejected: a pcapng loaded into the machine's own inspector (it would
     share the live capture's store and exports); a demo server on the
     internet (the phone would need a way out, which is what is missing).
2. **Phones and tablets are asked before the download.** `mustConfirm`
   (`web/app/launch.mjs`) goes by the device (`probeBrowser`'s `mobile`),
   never by the window's or frame's size. Until the visitor presses the
   button no machine is created and no app index is fetched. Embedded phones
   ask inside the frame. An embedding page that has asked already passes
   `confirmed=1`; Vetro Live, which has its own warning and button, does. The
   Linux demo is small and is not held. The answer is not stored: a reload
   asks again.
3. **The adb line shows its queue.** The Worker posts `adb-started` when a
   request's turn comes; each command has its own entry
   (`web/app/adb-console.mjs`) with `queued` and what it waits for, or
   `running`, and its output goes into that entry. The requests still run
   one at a time: the queue is shown, not changed.
4. **The scanner lists installed apps that are not running**, greyed, with
   Open. After an app is opened from the page the process list is read every
   2 s until its process appears, 30 times at most, and only if the scanner
   has been used: each read stops the parallel cores for a moment.

## Consequences

- The sample must be made again if the shape of `requests_json` or
  `exchange_json` (vetro-analysis, `net/view.rs`) changes: take
  `sample-traffic.json` from an `android-run/*` push. `tests/web/unit.mjs`
  checks the committed file's contents, `tests/web/browser-first-visit.mjs`
  that the page draws it.
- `tests/web/browser-first-visit.mjs` drives the real page with a stand-in
  for the machine's Worker; the Worker's side is tested on the phone, by the
  section `visit` of `tests/web/android-analysis.mjs`.
