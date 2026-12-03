# ADR 0070 — No compaction of cached apps

- Status: accepted (M5, 2026-12-03), for the guest CPU it saves; the
  openings' times are unchanged within the spread. Follows ADR 0067
  (install without dex2oat) and 0062 (the adb setup's mark).

## Context
After ADR 0067 the next question on a visitor's path was the opening of a
catalog app: the first one after its install and the later ones. The
guest's own work was not split until now. `tools/aosp/live-path.mjs
--guest-phases` now reads, around each opening and right after it settles,
the whole guest's CPU by kind (`/proc/stat`, which also counts processes
that exited), the CPU per process (matched by pid: a kernel worker's name
changes with its work, and the old summary took that for new processes),
the threads of system_server, the app, SurfaceFlinger and System UI, and
the kernel's swap counters (`/proc/vmstat`); the path now also opens the
app a second time from the background (a warm start, after ~8 minutes of
the session) and a third time after `am force-stop` (a cold start).
`live-summary.mjs … guest|guestlog` prints them, in parts, as notices.

## Where the guest's time goes when an app opens
Run 47095514293 (`android-run/app-open-1`, hosted runners, Chrome with
WebGL2, first visit from the published light prebuilt, Minesweeper):

| | settled | guest CPU busy | of which |
|---|---|---|---|
| first opening (after install) | 5.8 / 7.0 s | 11.9 s in 13.1 s | the app 4.8 s (main thread 4.3: class verification without a vdex, ADR 0067, class loading, the first layout; RenderThread 0.4), adbd's children 2.8 s (`am start -W` and the measurement's own reads), system_server 1.1 s, System UI 0.7 s (the splash screen 0.4), SurfaceFlinger 0.6 s |
| the 25 s after it settles | — | 6.1 s | **system_server's CachedAppOptimizer 1.25 s**: Settings, gone to the background, compacted (`am_compact … FULL`), 2530 pages written to zram |
| the next 8 minutes (idle taps) | — | — | CachedAppOptimizer 2.0 s more: Minesweeper, then the permission controller compacted (5931 pages to zram) |
| warm start | 4.1 / 5.6 s | 5.3 s | **1201–1214 pages swapped back in from zram** (major faults), the app 0.4 s |
| cold start (after force-stop) | 4.7 / 4.8 s | 10.1–11.4 s | the app 3.9–5.1 s (main thread 3.5–4.7: verification again, no vdex), Zygote's fork ~0.3–0.5 s ("Slow operation" in the log) |

App compaction (`CachedAppOptimizer`, on by default in Android 15:
`use_compaction=true`) pushes the anonymous memory of an app that becomes
cached to zram: the emulated CPU compresses it (kernel time on
system_server's thread), and the app's next opening reads it back
(decompression on the emulated CPU, a fault per page). On a phone it saves
RAM at a small cost; here every page costs the guest's slow CPU twice. The
kernel still swaps on its own under memory pressure, and the freezer (which
stops cached apps, and costs nothing) is a separate setting.

## What was measured
Two pushes on hosted runners, first visits from the published light
prebuilt: run 47095514293 (`android-run/app-open-1`, the guest's default
against `device_config put activity_manager use_compaction false` with adb
before the path, two jobs each) and run 47100800515
(`android-run/app-open-2`, the change itself: the page's default, now
without compaction, against compaction turned back on with adb, three jobs
each). Openings from the press to the screen settled:

| | first opening | warm start | cold start | CachedAppOptimizer after the first opening | pages to zram / back at the warm start |
|---|---|---|---|---|---|
| compaction (guest default) | 7.0, 5.8, 6.0, 6.1, 8.5 s (mean 6.7) | 5.6, 4.1, 4.3, 2.7, 4.3 s (mean 4.2) | 4.8, 4.7, 4.5, 4.2, 6.4 s (mean 4.9) | 1.25, 1.09, 1.08, 0.85 s | 2530–3233 / 1201–1215 |
| no compaction | 5.7, 5.3, 6.3, 6.0, 8.9 s (mean 6.4) | 3.5, 3.6, 4.9, 5.1, 4.4 s (mean 4.3) | 5.0, 4.5, 4.9, 4.6, 6.0 s (mean 5.0) | 0.01–0.03 s | 0 / 0 |

(The 8.5 and 8.9 s are two slow runners of the second push, 46–63 MIPS in
the opening against 110–130 elsewhere.) The guest's CPU in the 25 s after
the first opening settles: 4.1–4.9 s without compaction against 4.8–6.1 s
with it; in the following 8 idle minutes compaction took another 2.0 s.

So the change saves guest CPU, ~1 s of system_server for every app that
leaves the screen and the zram traffic, but **the openings' times do not
change** beyond the runners' spread: the first push's warm starts (3.5 /
3.6 against 5.6 / 4.1 s) were not confirmed by the second (4.4–5.1 against
2.7–4.3 s). Swapping 1200 pages back in costs the warm start ~0.2 s of
guest CPU (5.0–5.3 s busy against 5.2–5.5 s), within the noise; the
compaction itself runs 10–15 s after an app leaves the screen (after the
freezer's debounce), so it competes only with what the visitor does then.

## Decision
- The page turns compaction off: `ANDROID_TUNING` and `tuningCommand()` in
  `web/node/android.mjs`, run by the Worker in the same fire-and-forget
  shell as the clock set after every adb connection. Its own property
  (`debug.vetro.tuning`, the tuning's mark, in the guest's RAM, kept by the
  snapshots) makes it a `getprop` alone once applied. It is not part of
  `adbSetupCommands`: a new setup mark would run the whole setup again
  after every prebuilt restore (~33 s, ADR 0062) until the prebuilt is made
  again. `tools/aosp/prebuilt-snapshot.mjs` applies it too, so the next
  prebuilt carries it.
- `device_config` keeps the value in the guest's /data; a cold boot reapplies
  it through the page (the property is gone).

## Consequences
- An app brought back from the background is not read back from zram; the
  guest's CPU does not compress apps that leave the screen.
- More RAM stays used by cached apps; under pressure the kernel's swap and
  lmkd act as before (they were not seen to act in these runs).
- Left for later, from the same data:
  - The app's own startup (3.5–4.9 s of guest CPU on its main thread at
    every cold start) is mostly ART verifying classes without a vdex (ADR
    0067 measured 2.3 s for the app with one); a vdex costs ~13 s of
    dex2oat at install. A runtime knob that skips verification would need
    Zygote's options (`dalvik.vm.extra-opts`), i.e. an image rebuild or a
    Zygote restart: not taken.
  - Image rebuild (Guest agent, `device.mk`): `pm.dexopt.install=skip`
    (ADR 0067) and compaction off as device defaults
    (`activity_manager/use_compaction` in the image's device config
    defaults), so installs and starts that do not go through the page
    benefit too.
  - System UI's splash screen (~0.2–0.4 s of guest CPU per cold start) and
    Zygote's fork (~0.3–0.5 s) are smaller; the USAP pool
    (`runtime_native usap_pool_enabled`) could take the fork off the
    opening's path, not measured.
  - live-path's own guest reads (`cat /proc/*/stat`, `top`, `logcat`) cost
    the guest ~2–3 s each, outside the measured actions.
