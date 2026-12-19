# ADR 0095 — A diagnostic report the visitor shows, copies and sends himself

- Status: accepted (M10, 2026-12-19, branch `web/diagnostic-report`).
  Roadmap item 0b (`docs/research/post-launch-roadmap.md`). No change to
  vetro-wasm, to the Worker protocol or to any interface in `docs/specs/`.

## Context

Vetro sends no telemetry: the page reports nothing to anyone. When a visitor
hits a problem, the owner gets "it doesn't work" and nothing to go on. The
facts that would explain most reports are already in the page
(`window.vetroState`, ADR 0091's lifecycle, the Worker's stats with the JIT
counters, the status line's last lines), but a visitor cannot get at them
without the developer tools. The guide asked for the browser, the memory,
the profile and "the last lines of the console": the serial console of the
phone is guest output, which should not leave the visitor's machine by
default.

## Decision

1. **A control on every state of the page.** "Diagnostic report", a button
   in the page's footer, which every state of the app page shows (healthy,
   unsupported browser, download failed, Worker died, phone stopped, restore
   refused), and a second one on the progress line whenever that line is an
   error. Embedded phones (`?embed=1`, ADR 0052, Vetro Live) have no footer:
   there the error line's button is the way in (see the amendment below).
2. **Shown first, then copied.** The button opens a dialog (`<dialog>`) that
   shows the whole report as plain text, then offers **Copy** and
   **Download** (`vetro-report-<time>.txt`). The visitor reads exactly what he
   would send; nothing is hidden behind a button, and he can remove a line
   before pasting it. The page never sends it: there is no upload, no
   prefilled issue link carrying the report, no request of any kind while it
   is built, copied or downloaded. Zero telemetry stays true, and a Chrome
   test checks that no request leaves the page while the report is made.
3. **An explicit allow-list, in one place.** `web/app/report.mjs` holds
   `REPORT_FIELDS`, the list of every field path the report may have (arrays
   as `[]`, numeric maps as `*`). The builder gathers the fields, then keeps
   only the listed paths; a unit test walks what the builder gathered (before
   that filter) and fails on any path outside the list, so a new field has to
   be added to the list, where it is reviewed.

   **In it:** the report's format and creation time (UTC); the page's build
   (the commit `tools/pages/build.sh` stamps into `app/index.html`, or
   `dev`), origin and path (no query string, no fragment; an IP address as a
   host is replaced, loopback kept), the page mode (simple, advanced);
   the image version (the published folder name, or `custom`), whether an
   older image's phone was resumed (ADR 0087); the run's choices (system,
   device profile, cores chosen, the machine's cores, cores online, threads
   build, JIT, graphics asked, lazy restore, ready-made phone or cold boot,
   online or offline); the browser (user agent, brands, platform, mobile)
   and the hardware facts that matter (`hardwareConcurrency`,
   `deviceMemory`, the WebGL renderer string); the features
   (`crossOriginIsolated`, `SharedArrayBuffer`, OPFS, WebGL2, WebGPU, service
   worker control); the browser problems the page found (ADR 0042's
   notice: ids only); the graphics mode in use and why, and the number of GL
   error kinds; the lifecycle state, its reason and transitions, and how the
   previous page ended (ADR 0091); the storage estimate (usage, quota,
   persisted), and whether a save was refused or the storage warning shown
   (ADR 0088); the boot (mode, time, snapshot size, the restore's phase
   times), the download of the ready-made phone (state, size, time, retries,
   error), the time to the first frame, the saves (reason, size, times);
   the machine's counters (guest seconds, MIPS, heap, cores in parallel,
   the lazy restore's counters) and the JIT counters (`vetro_jit_stats`,
   numbers only); the progress line, its kind and notes; the last errors;
   the page's last log lines.
   
   **Never in it:** anything from inside the guest: the screen, the serial
   console, adb output, the installed apps' names (the catalog app the
   address asks for included), typed text, the clipboard, files, the phone's
   network traffic or the hosts it reached (the gateway's counters are left
   out whole); the address's query string and fragment; IP addresses.
4. **Free text is reduced twice.** The page's log lines (the status line's
   last 100) and the progress lines are free text, written by code all over
   the page and the Worker, and some carry the visitor's data (a dropped
   APK's or profile file's name, the app being installed, a disk's URL). So
   a line enters the report only if it matches one of the known templates of
   the page's own lines (`LOG_LINES` in `report.mjs`); the others are
   counted as withheld. Every free-text string (log, progress, errors,
   reasons) then goes through `scrub`: URLs lose their query and fragment,
   IPv4 and IPv6 addresses become `[ip]`, Android package names become
   `[package]`, guest paths (`/data/`, `/sdcard/`, `/storage/`) become
   `[guest path]`, home folders become `[home]`, and each string is cut at
   300 characters. Error texts (an uncaught exception, the Worker's error,
   the reason the machine stopped) are not templated: they are scrubbed and
   shown, and the visitor sees them before sending.
5. **It works when the app does not, and never stops it.** `report.mjs` has
   no import. `start.mjs` loads it with a dynamic `import()` whose failure is
   caught and which is not awaited, before `main.mjs`: if the app's module
   fails to load or throws, the report still opens, records the error
   (`error` and `unhandledrejection` of the page), and says the app state is
   missing; if `report.mjs` itself cannot load (a failed request, a syntax
   the browser lacks), the app and the unsupported-browser notice start as
   before and the report's buttons stay hidden (the footer's is `hidden`
   until the module has loaded; the error line's is shown only by it). The
   module uses no regex lookbehind (Safari before 16.4 cannot parse it; a
   unit test checks).

## Amendment (2026-12-19): the report in an embedded phone

Most visitors meet Vetro at Vetro Live (`/live/`), where the phone is an
embedded frame: without a report there, the place where problems are most
likely had none. Chosen: the smallest change that keeps the report inside
the frame. The error line's button ("Diagnostic report", shown only while the
line is an error) is shown embedded too, on the frame's note, and opens the
same dialog inside the frame (the embed rules that hide everything but the
phone leave `#report` alone). The dialog takes the frame, 8 pixels from
each edge: at Vetro Live's size, 360 x 680, it is 344 x 664, the text wraps
(no sideways scrolling) in the space left by the explanation and the buttons
under it. (A first version left the browser's own dialog limits in place:
326 x 358 with a text box of 304 x 168, CI run 50433793067.) A healthy embedded phone shows no button (its
frame has no footer, and a button on the screen would be in the way); the
failure states are where it is needed.

The embedding page gets nothing: the report is made, shown, copied and
downloaded inside the frame, and the embed API (`vetro:*` messages) carries
no part of it. Vetro Live is same-origin with the frame, so Copy uses the
clipboard there; on another site the clipboard needs that site's
`allow="clipboard-write"`, otherwise Copy selects the text for the visitor's
own copy (or the browser's copy command, where it allows it), and Download
still works unless the site sandboxes the frame without downloads.

Not chosen: the Live page asking its frame for the report. The frame is
same-origin, so it could read `window.vetroReport`, but that is a second
path to keep private, and it does not help any other site.

## Why shown before copied

A one-click "copy report" would ask the visitor to trust a list he cannot
see. Shown first, the report is its own explanation: what is in it, in plain
text, with nothing hidden; the visitor decides, line by line if he wants. It
also makes the page's promise checkable by anyone: the report is the whole
of what the page could tell about a session, and it carries nothing from
inside the phone.

## Tests

- `tests/web/unit.mjs`, "diagnostic report": the builder on a state filled
  with guest data (adb output, app names, typed text, clipboard, files,
  network hosts, a query string, IP addresses): none of it in the text; every
  gathered path in `REPORT_FIELDS` (fails on a new field outside the list);
  the log lines outside the templates withheld; `scrub` on URLs, IPs,
  packages, paths; the empty state (the app never loaded) still a report.
- `tests/web/browser-report.mjs`, in the pages job (Chrome, the Linux demo
  served by `tools/web-serve.mjs`): healthy (the shell answers; a typed
  guest line and the query string are not in the report; the JIT counters
  and the lifecycle are; Copy puts the shown text on the clipboard;
  Download saves the same text; no request leaves the page while the report
  is made, copied and downloaded), stopped (a core Worker dies: the report
  says `stopped` and the error, from the progress line's button), and
  unsupported (WebAssembly SIMD taken away: the notice, the report reachable,
  the problem's id in it, no machine), unloadable (report.mjs answered with
  text that does not parse: the Linux demo still starts and answers, the
  unsupported notice still shows, the report's buttons stay hidden), and
  embedded (a cross-site frame of 360 x 680 on a host page, a missing image:
  the error line's button opens the dialog inside the frame and within it,
  the text wraps, the host page receives no message with the report).
- `tests/web/pages.mjs`: the built site's `app/index.html` carries the
  commit it was built from.

## Not done here

- A healthy embedded phone shows no report button (the amendment).
- The report is not attached to an issue automatically, and there is no
  issue template (`.github/` has none; creating one is the owner's call).
- The privacy page (`docs/user/privacy.md`) does not mention the report:
  its wording is the owner's.
