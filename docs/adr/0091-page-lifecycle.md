# ADR 0091 — The page lifecycle: machine states, saves when the page is hidden, and a way back after a crash

- Status: proposed (M6, 2026-12-18, branch `web/page-lifecycle`). Amends
  ADR 0046 (deferred saves: who may ask for one) and ADR 0088 (a refused
  save: unchanged, also for the saves added here). No change to the
  snapshot format (version 4) or to vetro-wasm.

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

MEASUREMENTS

## Decision

1. **Explicit machine states**, in `web/app/lifecycle.mjs` (no DOM; unit
   tested): `starting`, `running`, `hidden`, `frozen`, `silent`, `stopped`,
   with the transitions written at the top of the file. The page feeds it
   the browser's events (`visibilitychange`, `freeze`, `resume`) and the
   Worker's messages; `vetroState.lifecycle` exposes it (state, reason,
   transitions, how the previous page ended).
2. **A save when the page is hidden.** Hidden for `HIDDEN_SAVE_MS` (20 s),
   the page asks the Worker for a save `page hidden`, once per hidden
   period. The Worker takes it only if something reached the machine
   (an input, an adb command) after the state its last save or restore
   holds (`lifecycleSaveWanted`), and then like the other automatic saves
   (ADR 0039/0046: after SAVE_QUIET_MS without inputs and with the guest at
   rest, at most SAVE_DEFER_MAX_MS later; deferred when the saver Worker
   runs, in the foreground otherwise). A save refused for lack of room is
   refused as before (ADR 0088): the note and `vetro:save-refused`.
3. **PERIODIC DECISION**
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
| `PERIOD_MS` | PERIOD | PERIOD_WHY |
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
  visitor is told; `lifecycleSaveWanted`; a save killed at every file
  operation, foreground and deferred, leaves the old snapshot or the new
  one with its own bytes, never neither (fails without 6 at the 9th
  operation).
- `tests/web/browser-lifecycle.mjs` (every CI run, the Linux demo with two
  cores in headless Chrome): BROWSER_TEST.
- `tests/web/android-lifecycle.mjs` (`nightly.yml`, `android-lifecycle`;
  on `android-run/*` pushes): the measurements above and the same path on
  the default phone.

## Not done here

- A lost WebGL context is not restored (the phone would need its GPU
  contents again: a restore of the last save is the way back today).
- No `beforeunload` prompt for unsaved changes when the tab is closed:
  Chrome's generic dialog, and in a frame on someone else's site, is a
  product call for the owner.
- No message to an embedding page about the machine's state
  (`vetro:state`); embedding pages see `vetro:save-refused` as before.
