# ADR 0091 — The page lifecycle: machine states, saves when the page is hidden, and a way back after a crash

- Status: accepted (M6, 2026-12-18, branch `web/page-lifecycle`; every
  phase proved in CI, see "What proves each phase"). Amends
  ADR 0046 (deferred saves: who may ask for one) and ADR 0088 (a refused
  save: unchanged, also for the saves added here). No change to the
  snapshot format (version 4) or to vetro-wasm. Amended on 2026-12-19:
  a page waits for the machine lock as long as it takes (below).

## Context

The page did nothing with the browser's page lifecycle
(`docs/threat-model.md`, "Known gaps"; `docs/research/post-launch-roadmap.md`,
"Robustness in the browser"). What it did, read from the code on
2026-12-18 (`dev` at 4d6d2f3) and confirmed where noted by
`tests/web/android-lifecycle.mjs` on a hosted runner (run IDs below):

| Event | What happened |
|---|---|
| `visibilitychange` (tab hidden) | Nothing. The machine's Worker kept running (dedicated Workers are not throttled like the page's timers); no save. |
| `freeze` / `resume` | Nothing. A frozen page's Workers are frozen too; on `resume` the machine went on. |
| `pagehide` (tab closed) | Nothing. The Worker dies with the page; everything since the last save is lost. The guide said "click Save state before closing". |
| a discarded tab (Chrome's Memory Saver), a crashed renderer | The next load resumed the last save without a word about what happened. |
| a core's Worker dies (ADR 0042) | `vetro.mjs` stops the machine (`#lost`): the page said "Something went wrong … Reload the page to try again." |
| the saver Worker dies (ADR 0046) | Saves fall back to the foreground (status line only). Unchanged here. |
| the machine's Worker ends without an `error` event | Nothing at all: the screen stayed on its last frame and the page said nothing, for ever. |
| the WebGL context lost (accelerated graphics) | `gl.mjs` records it as a GL error kind (`context lost`); the phone's screen stops updating. Not handled here (see "Not done"). |

Saves happened only at the home screen after a boot, after an install, at
rest when a disk changed (Linux demo), and on Save state.

**The swap of a save was not safe against a kill.** `SnapshotStore`
writes a new snapshot into `<key>.new` and then replaces the old one:
remove `<key>.json`, remove `<key>.snap`, move `<key>.new` to `<key>.snap`,
write `<key>.json`. A page killed after the first step and before the last
(milliseconds, but exactly when a hidden tab is discarded) left no valid
snapshot: the next visit started from the ready-made phone. The new unit
test (below) finds it at the 9th file operation of a foreground save.

### What a save costs (measured)

`tests/web/android-lifecycle.mjs`, `measure` phase: GitHub's hosted
`ubuntu-24.04` runner, headless Chrome without a GPU, the default image
(160cb2d) and device profile (`tablet-light`), the ready-made phone, the
test app installed and in front; nightly run 50324072289, 2026-12-18. Every
save was deferred (ADR 0046):

| Save | Written | Raw | Click to saved | Machine's thread: start + copies | Saver Worker |
|---|---|---|---|---|---|
| after the install (automatic) | 724 MiB | 2188 MiB | - | 257 + 436 ms | 8.5 s |
| Save state, five taps right after | 724 MiB | 2186 MiB | 15.3 s | 194 + 437 ms | 15.0 s |
| Save state, quiet | 724 MiB | 2186 MiB | 9.3 s | 214 + 416 ms | 9.0 s |
| Save state, quiet, again | 724 MiB | 2186 MiB | 8.5 s | 182 + 438 ms | 8.1 s |

Taps on the test app (press to the app's redraw, `measureTaps`): median
185 ms at rest, 155 ms (max 189 ms) for five taps started 0.2 s after
Save state was clicked, with the save still running after them. The phone
does not stall: the only stop is the start, about 0.2 s, once per save; the
copies are about 1 ms per slice, and the compression runs on the saver's
own core. The cost that remains is the saver's core for about 9 s and 724
MiB written to the visitor's disk each time (the phone's whole RAM, always:
the format has no incremental save).

The same run, before this change: the page minimised (`Browser.setWindowBounds`)
was `hidden` and the guest ran 62.3 s in 62 s (the Worker is not
throttled), and no save followed. `Page.setWebLifecycleState` frozen for
30 s fired `freeze` (and hid the page), but the guest's clock advanced
32.8 s over the 33.6 s: in headless Chrome that call froze the page, not
its dedicated Workers; after `active` the page stayed hidden and the phone
answered adb 3.6 s later.

## Decision

1. **Explicit machine states**, in `web/app/lifecycle.mjs` (no DOM; unit
   tested): `starting`, `running`, `hidden`, `frozen`, `silent`, `stopped`,
   with the transitions written at the top of the file. The page feeds it
   the browser's events (`visibilitychange`, `freeze`, `resume`) and the
   Worker's messages; `vetroState.lifecycle` exposes it (state, reason,
   transitions, how the previous page ended).
2. **A save when the page is hidden.** Hidden for `HIDDEN_SAVE_MS` (20 s),
   the page asks the Worker for a save `page hidden`, once per hidden
   period. This is the main protection: Chrome freezes and discards
   background tabs, not the one in front. The Worker takes it only if
   something reached the machine (an input, an adb command) after the state
   its last save or restore holds (`lifecycleSaveWanted`), only past the
   ceiling (3), and then like the other automatic saves (ADR 0039/0046:
   after SAVE_QUIET_MS without inputs and with the guest at rest, at most
   SAVE_DEFER_MAX_MS later; deferred when the saver Worker runs, in the
   foreground otherwise). A save refused for lack of room is refused as
   before (ADR 0088): the note and `vetro:save-refused`.
3. **A ceiling on what the page's own saves write.** A save is the phone's
   whole RAM, 724 MiB on the default phone (the format has no incremental
   save). A save the page asks for (hidden or periodic) is taken no sooner
   than `AUTO_SAVE_MIN_MS` (10 minutes) after the last save this page wrote,
   of any kind (`lifecycleSaveWait`; a restore is not a write). Asked for
   within it, it waits in the Worker (`autoWaiting`) and is taken as soon
   as the ceiling has passed, if something still needs saving then, hidden
   or not. So the first time the page is hidden after a change, with no
   save written in the last 10 minutes, the save follows 20 s later; and
   however often the tab is switched, the page's own saves write at most
   six a hour, about **4.3 GiB an hour** (6 × 724 MiB), and nothing while
   the visitor does nothing. Saves the visitor asks for (Save state) and
   the ones after an install are not limited, and they count as writes for
   the ceiling. `?automin=S` sets the ceiling in seconds (tests only).
   **A periodic save while the page is visible**, every `PERIOD_MS` counted
   from the last save, under the same rules, and **only as a deferred
   save**: where the saver Worker cannot run (`?bgsave=0`, no Worker) it is
   skipped, since a save in the foreground stops the phone for seconds
   while the visitor looks at it. The measured cost (above) allows it: no
   tap was slower, the machine's thread stops about 0.2 s. `PERIOD_MS` is 30
   minutes for now; the owner chooses (table below).
4. **No save at `pagehide`.** A save takes seconds of the saver Worker;
   the page and its Workers are gone within milliseconds of `pagehide`. A
   save started there would be cut short (harmlessly, thanks to 6) and
   would only cost the visitor's disk. Closing the tab still loses what came
   after the last save: the hidden save covers the visitor who leaves the
   tab in the background, not one who closes it at once.
5. **The previous page's end, said.** While the machine runs, the page
   keeps a marker in `localStorage` (`vetro-session`), removed at
   `pagehide` and when the machine stops in view. A start that finds it set
   (it holds the machine lock, so no other tab is running) knows the
   previous page ended abruptly; `document.wasDiscarded` says it was a
   discard. After the restore a note under the progress line says so and
   which save the phone resumed from ("anything done after it is lost").
6. **A save never damages the last good save, even when killed.** The
   swap writes the new metadata to `<key>.next` first, then removes the old
   pair, moves the new file and writes `<key>.json`, and removes `.next`
   last. A load (`loadMeta`, `load`, `entries`) that finds `.next` finishes
   the swap if the new file is whole, or keeps the previous snapshot. File
   names only: the snapshot's bytes and its metadata are unchanged.
   **Order against a power loss.** On both paths the new file is flushed
   before `.next` is written: the foreground save (`saveStream`) calls the
   handle's `flush()` after the last chunk and closes it before `#swap`;
   the deferred save's `finish` (`saveTarget`, called in the saver Worker
   once every piece is written) truncates the file to its size, calls
   `flush()` and closes it before `#swap`. The size check therefore sees a
   file whose bytes were all written and flushed by the browser. `flush()`
   is what OPFS offers (Chrome persists the file's changes to disk); the
   directory operations (remove, move) have no flush of their own, so after
   a power loss the order of those steps on disk is the platform's. If a
   restore then finds the visitor's snapshot damaged, its checksum fails
   (`Corrupt`, `vetro-snapshot`): the status line says "snapshot not used",
   the machine is built again and, with the previous snapshot already
   gone, the phone **boots from scratch** (Android: the boot images, about
   15 minutes with one core on a hosted runner); it does not fall back to
   the ready-made phone. That case is listed under "Not done".
7. **A silent Worker is noticed.** While the page is visible it pings the
   Worker every `PING_MS` (5 s; the Worker answers `pong` from its event
   loop, between two slices). No message for `SILENT_MS` (45 s) while it
   runs and is not saving in the foreground: state `silent`, and a note
   says the phone has not answered and that a reload resumes its last save.
   The next message clears it.
8. **A stopped phone has a way back.** Any stop (an error, a lost core,
   the Worker's `error` event, storage full) shows a button next to the
   progress line, "Resume from the last save (time)" ("Start again" when
   the visitor has no save), which reloads the page.

### Defaults, and why

| Setting | Value | Why |
|---|---|---|
| `HIDDEN_SAVE_MS` | 20 s | A switch to another tab for a moment costs nothing; Chrome freezes a hidden tab after minutes (5 in Energy Saver) and discards it later still. |
| `AUTO_SAVE_MIN_MS` | 10 min | The ceiling: at most about 4.3 GiB an hour of the page's own saves (6 × 724 MiB), whatever the visitor does. |
| `PERIOD_MS` | 30 min (owner's choice: 10, 30 or off) | See below. |
| `HIDDEN_SAVE_MS` (repeated) | 20 s | Prompt: the first hidden period after a change is saved at once unless a save was written in the last 10 minutes. |

The periodic save only matters while the page stays in front: a tab put in
the background is covered by the hidden save. What each choice costs (disk
written by periodic saves, for a visitor who keeps using the phone in
front) and protects against (what a crash of the tab, of the browser or of
the computer, or a close of the tab, loses at most):

| `PERIOD_MS` | Periodic writes while used in front | Lost at most by a crash or a close while in front |
|---|---|---|
| 10 min | 6 × 724 MiB ≈ 4.3 GiB an hour (the ceiling) | 10 minutes |
| 30 min | 2 × 724 MiB ≈ 1.4 GiB an hour | 30 minutes |
| off (`Infinity`) | none | everything since the last save (install, Save state, or a hidden save) |

With any choice the page's own saves together stay under the ceiling of
about 4.3 GiB an hour.
| `PING_MS`, `SILENT_MS` | 5 s, 45 s | The longest step that holds the Worker without saying so is a restore (seconds) or a foreground save (which says `busy`). |

## Where it runs

- **The app page** (`/app/`): everything above.
- **Embedded phones** (`?embed=1`, `docs/user/embedding.md`): the same
  code. The frame is hidden when its tab is, so the hidden save works the
  same; the notes and the resume button appear on the frame's pill. The
  marker is in the frame's own storage (partitioned by the embedding
  site in Chrome), so it speaks of that site's previous visit. No new
  message to the embedding page.
- **Vetro Live** (`/live/`): an embedded phone, as above.
- **The Linux demo** (`?os=linux`): the same, except that its disk changes
  are saved apart from the snapshot (ADR 0017).

## Tests

- `tests/web/unit.mjs`: the state machine (every transition, one hidden
  save per hidden period, the silent Worker and its grace periods, the
  periodic save when enabled); how the previous page ended and what the
  visitor is told; `lifecycleSaveWanted`; the ceiling (`lifecycleSaveWait`,
  and the 4.3 GiB an hour bound); a save killed at every file
  operation, foreground and deferred, leaves the old snapshot or the new
  one with its own bytes, never neither (fails without 6 at the 9th
  operation).
- `tests/web/browser-lifecycle.mjs` (ci.yml's `pages` job, the one with
  Chrome; the Linux demo with two cores): a line typed and the window
  minimised give a `page hidden` save; frozen and resumed (and shown again),
  the shell answers; a line typed and the renderer crashed, the new page
  resumes the hidden save (the first line in its console, not the later
  one) and says the last visit ended without closing; a core's Worker
  throws: `stopped` and the resume button, which brings the save back
  with no "ended" note; the machine's Worker closed: `silent` and its
  note. (The `boot` job's arm runner has no Chrome: every browser test of
  `tools/web-test.sh` SKIPs there, this one included.)
- `tests/web/android-lifecycle.mjs` (`nightly.yml`, `android-lifecycle`: by
  hand, or on a push of `android-run/lifecycle-*` only): the measurements above and the same path on
  the default phone (a tap before hiding, then the hidden save; the freeze;
  the crash with the visitor's save resumed and the note; the dead core
  with the resume button; the closed Worker).

The browser tests run with `?automin=5`: they check that the hidden save
happens, not the ten-minute wait, which the unit test covers.

## What proves each phase

Linux: the Linux demo with two cores in headless Chrome,
`tests/web/browser-lifecycle.mjs`, ci run 50343405605 (74181ef), `pages`
job, step "Page lifecycle in the browser". Android: the default tablet
phone with `&cpus=2` in headless Chrome, `tests/web/android-lifecycle.mjs`,
nightly run 50343669561 (`android-run/lifecycle-4`, b83bc2e). Both with
`?automin=5`.

| Phase | Linux (run 50343405605) | Android (run 50343669561) |
|---|---|---|
| Started: `running`, saved | yes | yes (the ready-made phone, the install's save) |
| Hidden: `page hidden` save after a change | yes, 11,963,376 bytes | yes, 723 MiB |
| Frozen, resumed, shown again: the machine answers | yes, the shell | yes, adb "alive" 4.4 s after the resume |
| Renderer crashed, page opened again: the visitor's save resumed, "ended without closing" note | yes (the hidden save, the later line absent) | yes, with the save's time |
| A core Worker dies: `stopped`, the resume button, the save back | yes | yes (noticed after 0.2 s) |
| After Resume, no "ended" note | yes | not asserted |
| The machine Worker closes silently: `silent` and its note | yes | yes, after 75 s |
| Save costs (the measurements above) | - | run 50324072289 (one core online) |

Not proved by a browser run: the ten-minute ceiling's wait (only the unit
test: the browser runs use `?automin=5`), the periodic save (unit test
only: 30 minutes is longer than the runs), a real browser freeze of the
Workers (CDP's freeze did not freeze them), a real discard
(`document.wasDiscarded`: unit-tested text only; the crash stands in for
it), and the kill-safe swap in a real OPFS (unit test with a fake OPFS
killed at every operation).

## Not done here

Owner's calls, later:

- No `beforeunload` prompt for unsaved changes when the tab is closed
  (Chrome's generic dialog, also in a frame on someone else's site).
- No message to an embedding page about the machine's state
  (`vetro:state`); embedding pages see `vetro:save-refused` as before.

Left for later:

- A lost WebGL context is not restored (the phone would need its GPU
  contents again: a restore of the last save is the way back today).
- A visitor's snapshot that fails its checksum (above) boots from scratch
  instead of falling back to the ready-made phone.
- The freeze of the machine's Worker: CDP's freeze in headless Chrome did
  not freeze it (above), so the browser test checks the page's states and
  that the phone answers afterwards, not what a real frozen Worker does to
  the guest's clock.


## Amendment of 2026-12-19: a page waits for the machine lock as long as it takes

**What was seen.** Main's CI run 50504342709 (`bc21c89`, `pages` job,
first attempt, job 155857277799) failed in `tests/web/browser-snapfile.mjs`
right after step 4b: the test closed the tab (`Target.closeTarget`) and
opened a new one on the same page at once (step 5). The new page did not
get the machine lock (`vetro-machine`, ADR 0052) within the 4 s it waited
(`MACHINE_LOCK_WAIT_MS`), said "Vetro is already running in another tab or
window of this site. Close it, then reload this page." and stopped for
good. There was no other tab: 120 s later the page's diagnostics showed no
lock held and none pending, and the page still said so. The same commit
passed the job on `dev` (run 50496200546), and the test had passed some
tens of times before. What held the lock past 4 s is the closed tab while
Chrome tore it down; why it took that long there (a busy browser after a
103 MiB export, 2.7 GiB of RSS) was not observed: in the measurements below
a closed tab let go within 0.22 s every time.

**Measured** (hosted runners, `tests/web/lock-release.mjs`: a probe tab of
the same origin queues for the lock before the page is left, then opens
every OPFS file of the origin with an exclusive sync access handle; times
from the moment the page was left; phone-tests runs 50515595842, the Linux
demo with one core, 10 rounds of each, and the `phone-light` phone restored
from its ready-made snapshot, 4 rounds of each):

| Way of leaving | Linux demo: lock free after | Phone: lock free after |
|---|---|---|
| reload (`Page.reload`) | 8 to 11 ms (median 10) | 11 to 23 ms (median 20) |
| tab closed (`Target.closeTarget`) | 94 to 102 ms (median 98) | 212 to 219 ms (median 217) |
| navigation to another site (about:blank) | never by itself: more than 20 s in 10/10, more than 300 s in run 50513616869 | the same, 4/4 |
| navigation to another page of the site | never by itself, 10/10 | the same, 4/4 |

In both navigations the page was kept in Chrome's back/forward cache
(`pagehide` with `persisted: true`, 28/28) and kept the lock there. A
message on a BroadcastChannel the cached page listens on evicted it: the
lock came free 3 to 220 ms after the message, in all 28 rounds. The files:
in none of the 56 rounds was any OPFS file still open elsewhere when the
lock came (the old page's Workers had closed their access handles by then);
the last check found every file free 10 to 70 ms after the lock, the time
of the walk itself.

So a visitor who left the page for another one (a link, the address bar)
and opened Vetro again in a new tab was told to close a tab that does not
exist, for as long as Chrome kept the old page cached (minutes), and a
visitor who reloaded had a 4 s margin that a busy browser can exceed.

**Decision.**

1. **The page waits for the lock without a limit** (`holdMachineLock`,
   `web/app/launch.mjs`). After `MACHINE_LOCK_WAIT_MS` (4 s, unchanged)
   without it, the page says so, with a moving bar and no error:
   "Vetro is open in another tab or window of this site, or still closing
   there. This page starts by itself once that one is closed." (status line:
   "waiting for another tab of this site to let go of Vetro"; both on
   `web/app/report.mjs`'s list of known lines). When the lock comes, the
   page starts as usual and the next progress line replaces the words.
   Nothing opens the saved files before the lock is the page's own: the
   machine's Worker is created after it, as before.
2. **The waiting page asks the holder to go.** While it waits it posts on a
   BroadcastChannel named like the lock, at once and every
   `MACHINE_NUDGE_MS` (2 s); the page that holds the lock listens on it and
   does nothing with the message. A page in the back/forward cache that
   receives a message is evicted by Chrome (measured above), which releases
   its lock; an open tab is unaffected.
3. **A second real tab** still does not start a machine next to the first:
   it waits with the words above, and starts by itself when the first is
   closed. That is safe for the saved data: the lock is released when the
   first page has been torn down, and its Workers' access handles were
   already closed then in every measured round (56/56); the second page's
   Worker is created only after the lock is its own. **Corrected by ADR
   0112:** those rounds all left a phone between two slices; a Worker inside
   a long step (a restore) keeps its files for up to 2 s after the lock.
4. **Embedded phones** (ADR 0052) run the same code: the words go to the
   frame's note (the bar keeps the note up), and the frame starts when the
   lock comes free. A frame on another site has its locks and channels
   partitioned by that site, as before.

**Measured with the decision** (phone-tests run 50517412917,
`VETRO_LOCK_MODE=app`: the next page is the app itself, the same tab
reloaded or a new tab opened right after the page was left; how long it
waited for the lock, `vetroState.machineLock.waitedMs`; every round
started, none showed the words):

| Way of leaving | Linux demo (10 rounds) | Phone (4 rounds) |
|---|---|---|
| reload | 2 to 8 ms (median 4) | 1 to 4 ms (median 1) |
| tab closed | 2 to 31 ms (median 16) | 1 ms |
| navigation to another site (back/forward cache, 10/10 and 4/4) | 25 to 162 ms (median 154) | 4 to 120 ms (median 110) |
| navigation to another page of the site (back/forward cache) | 13 to 33 ms (median 27) | 1 to 15 ms (median 4) |

The same run passed the phone tests that load the page more than once:
`rotation-pages`, `android-save`, `android-snapfile`, `android-dip-embed`.

**Tests.** `tests/web/unit.mjs`: a fake lock manager whose holder lets go
after the first wait (the page says it waits once, keeps asking, starts by
itself; fails with the old `holdMachineLock`, which returned false after
the wait); a holder that stays (told, not started; started once closed); a
holder that is evicted when its channel gets a message (started within
the wait, nothing said; fails without the channel). `tests/web/browser-
lifecycle.mjs` step 7: a tab closed and opened again at once starts; a
second tab waits with the words and no machine Worker, then starts by
itself when the first is closed; a page left for another page of the site
(checked to be in the back/forward cache) is evicted when a new tab asks,
and the new tab starts within the first wait; an embedded phone whose lock
a second page holds for more than the wait shows the words on its note and
starts when the lock is let go. `tests/web/browser-snapfile.mjs` no longer
depends on how fast a closed tab lets go: each new tab now waits for the
lock as long as it takes (the page no longer gives up), with a budget of
its own (300 s) apart from the boot's, and the log says when a wait was
longer than 4 s.

Proved in CI: run 50517370657 (`e05b98b`), `pages` job: the unit test,
`browser-lifecycle.mjs` step 7 (reopened tab started after 11 ms; second
tab waited with the words and started by itself 7.0 s later, once the
first was closed; the page in the back/forward cache evicted, the new tab
started after 11 ms; the embedded phone showed the words on its note and
started 0.6 s after the holder let go) and `browser-snapfile.mjs`.
