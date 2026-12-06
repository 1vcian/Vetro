# ADR 0081 — The page follows the guest display's rotation

- Status: proposed (M10, 2026-12-04), behind `?rotate=1` (off by default).
  Extends ADR 0035 (device profiles) and ADR 0052 (the embedded phone: the
  strip, the portrait and landscape rule). Interfaces: the page's URL and
  the embed protocol (`docs/user/embedding.md`: a new `vetro:screen`
  message, sent only with `rotate=1`).

## Context
The default profile is a landscape screen (`light`, 960 x 600). A
portrait-only app (the catalog's Flowit, most phone apps) makes Android turn
its display for the app, and the page showed it sideways. The mirror case:
on the portrait profiles (`phone-light`, what `/live/` and embeds use) a
landscape-only app is drawn sideways. The owner expects the phone on the
page to turn, as a real phone or an emulator window does.

## What the guest does (measured)
On the build VM, headless Chrome 154 with WebGL2 (SwiftShader), the
published light phone of image fc198d7 restored on the main page
(`?profile=light`, one core online), Flowit and Minesweeper installed and
opened from the catalog panel (`tests/web/rotation-probe.mjs`,
`probe` steps kept with the run logs):

- Home: `mRotation=0`, `cur=960x600`, input viewport `orientation=0`.
- Flowit (portrait only): `mRotation=3` (ROTATION_270), `cur=600x960
  app=600x960`, config `port`, the touchscreen's viewport
  `orientation=3 logicalFrame=[0,0,600,960]`. The scanout stays 960 x 600
  (`wm size`: Physical size 960x600; the page's canvas 960 x 600): the
  system composes the turned app into the same buffer, so the frame is the
  app turned a quarter counterclockwise (its title reads bottom to top).
- Back to Home: `mRotation=0` again.
- Minesweeper: not locked to portrait; its first screen fills the
  landscape screen, `mRotation=0`.
- The graphics pipeline carries no rotation: the guest composes
  (SurfaceFlinger, the ranchu HWC on DRM); host composition
  (`rcCompose`) is not used and answers -1 (`vetro-gfxstream`, gl.rs).
- The touchscreen needs nothing: InputReader maps the physical touch into
  the turned display (`dumpsys input`: viewport orientation 3). A touch at
  the physical point where the visitor sees a button reaches that button.

## Decision

1. **The frame stays physical; the page turns the canvas.** The scanout,
   the touchscreen and the guest's input are left as they are. The page
   turns the canvas with CSS (`data-turn`, `rotate(-90deg * rotation)`:
   ROTATION_270 shows the canvas turned 90 degrees clockwise), gives the box
   the shown aspect ratio (`--screen-ratio`; the canvas sized with container
   units), and maps each pointer position on the shown screen back to the
   physical one (`web/app/rotation.mjs`, `toPhysical`) before it becomes a
   touch: taps, drags, long presses, several fingers and the wheel's drag.
   Nothing the guest sees changes when the page turns, so there is no
   layout loop: the page turns and turns back as often as the system does
   (Home turns it back). Screenshots of the canvas (`toDataURL`, the
   graphics capture) stay the physical frame; a screenshot of the page shows
   the screen upright.
2. **How the page learns the rotation: WindowManager's own log, on one
   adb stream** (`ROTATION_LOG` in `web/node/rotation-watch.mjs`, the
   source of `?rotate=1` since 2026-12-05). Once adb is ready the Worker
   runs one long-lived shell command (`AdbClient.lines`): it stops a
   logcat of this kind a restored phone left behind, turns WindowManager's
   orientation log to text (`cmd window logging enable-text
   WM_DEBUG_ORIENTATION`, a debug switch the system keeps until it
   restarts), reads the current rotation once (`dumpsys window displays`),
   then follows only the lines logged from that moment that say `Display
   id=0 rotation changed to <n>` (`logcat -T <now> -e ...`). Each change is
   posted to the page. The first design, a 2 KiB `app_process` watcher
   registered with `IWindowManager.watchRotation` (the call scrcpy uses,
   `web/node/rotation-watch/`), stays as `?rotate=watch`: it is the exact
   interface, but costs four times the start and ten times the memory
   (table below). Both passed the same browser test on light (job
   00053-rotate: Flowit 3, Home 0, forced 0 and 1, back to 0).
3. **Saved with the phone.** The rotation goes into the snapshot's
   metadata (`meta.rotation`, only when not 0, so the ready-made phones and
   every phone saved at Home are unchanged): a phone saved turned is shown
   turned as soon as it is restored, before adb.
4. **The page's keys: one rule, from what the image draws** (`systemNavBar`
   in rotation.mjs; with `?rotate=1`, or always for an image marked
   `landscapeNavKeys` in ANDROID_VERSIONS). The page shows its Back, Home
   and Recents exactly when the system shows none. On image fc198d7: a
   naturally portrait phone screen (phone-light, phone, small-phone) has the
   system's keys in every rotation; a naturally landscape one (light,
   default) never has them, turned or not (see "Navigation keys"); a tablet
   (600 dp) has the taskbar's. Without `rotate=1` the rule of ADR 0052 is
   unchanged.
5. **Embedded frames.** The frame's box is fixed by the host page. The
   phone keeps the turned screen whole inside it (smaller, centred, black
   margins, never cropped) and posts `{ type: 'vetro:screen', width,
   height, rotation }` to the host page whenever the shown size changes, so
   a host can give its frame the turned proportions. The live page does
   (`web/site/live/`: the screen's long side 640 pixels plus the strip,
   `tests/web/browser-live.mjs`), and passes its own `?rotate=1` to the
   phone.

## Candidates for learning the rotation

Guest CPU in jiffies (10 ms of guest time), light phone, one core online;
idle baseline: 98 jiffies in 30 s of guest time (3 %).

| Source | Event-driven | Cost | Verdict |
|---|---|---|---|
| virtio-gpu / gfxstream (what the composer tells the host) | — | — | nothing to read: the guest composes, the frame is always physical |
| Polling `dumpsys window displays` | no | 84–86 jiffies (0.85 s) per call, 460 ms of guest time | every second = most of a core: refused |
| Polling `dumpsys input` / `dumpsys display` / `wm size` / `settings get` | no | 86 / 91 / 103 / 103 jiffies per call | same |
| Event log (`logcat -b events`) | partly | — | no tag for the display's rotation; `wm_set_requested_orientation` only for `setRequestedOrientation`, not for an activity's manifest orientation (Flowit) |
| **WindowManager's text log** (`cmd window logging enable-text WM_DEBUG_ORIENTATION`, then `logcat -s WindowManager -e 'Display id=0 rotation changed to'`) | **yes** | **start: 60 jiffies to turn the log on, about 85 for the one `dumpsys` of the current rotation; logcat 0 jiffies in 120 s idle, 4.6 MB RSS** | **chosen** (`?rotate=1`): every change of three browser-test runs reported (light: Flowit 3, Home 0, forced 0, 1, 0). Its limits: a debug switch, the line's text is not an interface (a new image is checked by the same test), the group's other lines are formatted in system_server while it is on (not measured; the owner chose not to run the timing job) |
| Watcher (`watchRotation`, app_process; `?rotate=watch`) | yes | start: 643 jiffies in the watcher (6.4 s; 12.7 s of the whole guest in the window), then 0 over 10 minutes and two rotations; RSS 128 MB, PSS 49 MB (40 MB anonymous) | kept as the alternative: the exact interface, but a JVM outside the zygote |

Two runs gave the same start: 1267 and 1275 jiffies of the whole guest
from launch to the first line, 643 and 644 in the watcher itself. The
first line reached the page 61 s (wall) after adb was ready in the browser
test (the page's own setup and tuning run at the same time).
The watcher's start is the price: a JVM started outside the zygote on the
emulated CPU. It is paid once per page session, right after adb is ready
(in parallel with the page's own setup, which it competes with).
Possible later savings, not done: start it a little later (when the phone
is idle after the restore), or keep it running in the saved phone so a
restore only reconnects (its adb stream does not survive a restore today).

## Alternative: do not rotate (`wm set-ignore-orientation-request true`)

Measured on light with Flowit (`wm set-ignore-orientation-request true`,
then Flowit opened): the display stays at rotation 0 and the app is
letterboxed upright in the middle, `mBounds=Rect(293, 0 - 668, 600)`: 375 x
546 visible pixels (the bottom 54 are the empty bar), 39 % of the screen's
width, with black bands left and right; the app sees `sw333dp`, a smaller
"normal" layout instead of 533 dp. Turned instead, the app gets 600 x 906
(the bar takes a 54-pixel column): 2.6 times the area. It needs nothing
from the page (no watcher, no turn) and is a single setting per phone (kept
in the guest), so it is the right **fallback** when the rotation cannot be
read (a replay, a guest whose watcher fails), not the behaviour: the app is
small and the visitor's window is wide. It would also be the cheap way for
the embedded phone if a host cannot resize its frame; not done.

## Navigation keys (the owner's question of 2026-12-04)

On light (and default: both 533 dp wide, naturally landscape) the system is
in three-button mode (`navigation_mode=0`) and its navigation bar is
Launcher3's taskbar window (the taskbar/navbar unification,
`com.android.wm.shell.enable_taskbar_navbar_unification`, ENABLED and
READ_ONLY in `build/release/aconfig/bp1a`, so not changeable at run time).
The bar is there, 54 pixels (48 dp) at the bottom (`InsetsSource
navigationBars frame=[0,546][960,600]`), and empty: Launcher3 chooses the
buttons' layout by `DeviceProfile.isLandscape` (landscape: a vertical bar
along the side) and the bar's window by the display's rotation (0: along the
bottom). On a phone whose natural orientation is portrait the two agree; on
a naturally landscape one they never do: turned for Flowit the bar is a
54-pixel column on the left (`frame=[0,0][54,960] sideHint=LEFT`), empty
again (the horizontal layout in a vertical window). phone-light draws its
three keys at the bottom. Re-enabling the three-button overlay explicitly
changes nothing (and costs 1049 jiffies); gesture mode draws a handle but
no keys.

**The image change** (`docs/adr/0081-launcher3-landscape-keys.patch`, not
applied; to ship it, put it under
`guest/aosp/patches/packages/apps/Launcher3/` for `tools/aosp/sync.sh`):
two conditions in Launcher3 (`packages/apps/Launcher3`, project at
5a7ed4b5), choosing by the rotation, as the window already does:
- `quickstep/src/com/android/launcher3/taskbar/navbutton/NavButtonLayoutFactory.kt`:
  the horizontal (portrait) layout in rotations 0 and 180, the side
  layouts in 90 (landscape) and 270 (seascape), instead of
  `!deviceProfile.isLandscape`;
- `quickstep/src/com/android/launcher3/taskbar/TaskbarActivityContext.java`,
  `setTaskbarWindowSize`: the bar's size is its width only in rotations 90
  and 270.
What it affects: only phone-mode three-button navigation (sw < 600 dp) on a
screen whose natural orientation is landscape (light, default). For a
naturally portrait screen (phone-light, phone, small-phone, the embedded
phone) `isLandscape` is true exactly in rotations 90 and 270, so every
branch is the same as today; tablets (sw >= 600) and gesture mode do not
use these branches. On light the keys appear in the existing 54-pixel bar
(no app loses space: the inset is already there), in a 54-pixel column when
turned. The taskbar's other parts, gestures and insets are unchanged.
Build: the `Launcher3QuickStep` module (system_ext priv-app, with its
dexpreopt) and so `system_ext.img`, `super.img` and the published disk:
an incremental `m` with the tree's `out/` kept, but a new image version, so
every ready-made phone (light, default, phone-light, the demo phone) is
remade for it, as for any image. Not built or tested: an untested patch.
The page is ready for it: the image's entry in ANDROID_VERSIONS gets
`landscapeNavKeys: true`, and the page hides its keys on every profile
(`systemNavBar`), tested in `tests/web/unit.mjs`.

Rejected: a different density at run time (`wm density 160` makes light a
600 dp tablet with the tablet taskbar's keys, but changes every app's
layout and the UI's size, and the ready-made phones would have to be
remade); keys drawn by the page over the empty bar (the owner wants the
system's own keys).

## Consequences
- With `?rotate=1` a portrait app on the landscape profile is shown
  upright in a portrait box, and turns back at Home; taps land where the
  visitor sees them (`tests/web/browser-rotation.mjs`).
- Each session pays the source's start once: about 1.5 s of guest CPU for
  the log (above), 6.4 s with `rotate=watch`.
- A visitor sees the phone turn with the app; on the light profile the
  turned screen keeps an empty 54-pixel column on its left (the system's
  bar, empty on this image: "Navigation keys"), and the page keeps its own
  keys. An embedding site's frame gets `vetro:screen` and can follow it;
  one that does not shows the turned screen whole, smaller, with margins.
- Record and replay: the rotation is read from the guest through adb,
  which does not run during a replay; a replay keeps the rotation the page
  had when it started. The recording does not carry it yet.

## Not done yet
- A quick tap (100-200 ms) that reached Android's dispatcher at the right
  point did not open a Settings entry, in rotation 0 too: not a rotation
  matter, recorded as its own bug (docs/progress/M10.md, 2026-12-05).
- Vetro Connect's local phone viewer (`relay/py/vetro_connect/viewer`,
  noVNC) has its own layout code; it would need the same turn and mapping
  (it can reuse rotation.mjs and the watcher through its adb).

## Amendment (2026-12-05): Vetro Connect's viewer follows the rotation

Context. Connect's phone has the same physical screen as `light` (QEMU's
`virtio-gpu-device`, 960 x 600, density 180) and the same image, so a
portrait-only app turns the display and the VNC picture arrives sideways,
exactly as described above. The viewer (Connect's own page `/machine/` and
the workspace `/machine/app/`) must turn it the same way (docs/PLAN.md,
First release, C4). The browser's source of the rotation, one long-lived
adb stream, does not fit Connect as it is: the network helper
(`vetro-connect-host network`) has exactly one adb connection to the guest,
and Connect lends it to one page operation at a time (`/machine/adb/*`, a
lease). A stream that never ends would hold it, and the Apps panel, Recents
and APK installs would be refused.

Decision.

1. **A second adb connection, for Connect only.** The helper's pipe gains
   three input kinds, 9, 10 and 11 (open, poll and close of that
   connection, the same bodies as 4, 5 and 6), and one output kind, 9, the
   answer (the same layout as 4). They are documented with the other kinds
   at the top of `crates/vetro-connect-host/src/main.rs`. The page's
   connection (4 to 6) is unchanged; the page never reaches the second one.
2. **Connect itself follows the rotation**, not the page: once Android has
   booted (`sys.boot_completed`), Connect runs the same command as the
   page, `ROTATION_LOG` (web/node/rotation-watch.mjs), on the second
   connection, reads the same lines (`rotation <n>`, and WindowManager's
   `Display id=0 rotation changed to <n> from <m>`), and starts it again if
   it ends (adbd restarted). Python keeps its own copy of the command; a
   unit test (`relay/py/tests/test_machine.py`) reads rotation-watch.mjs
   and fails when the two differ. Doing it in Connect keeps one stream per
   phone whatever the number of pages, survives a page reload, and costs
   the page nothing (no long poll over HTTP).
3. **`/machine/status` gains `rotation`** (0 to 3, Surface.ROTATION_*; 0
   until known), the interface change of this amendment
   (docs/specs/relay.md). The viewer already reads the status every second,
   so the page follows a change within about a second.
4. **The viewer turns the picture as the page does** (decision 1 above):
   the frame stays physical, the viewer turns the box that holds noVNC's
   canvas with CSS and maps each pointer position on the turned screen back
   to the physical one before it becomes a touch (`toPhysical`). It imports
   `web/app/rotation.mjs` (served by Connect as `/machine/app/rotation.mjs`
   and bundled in the packages with the rest of web/app), and its keys
   follow `systemNavBar` with the physical screen's size and density 180:
   on 960 x 600 the page's Back, Home and Recents are shown in every
   rotation, as on `light`.

Consequences. A Connect older than this amendment never sends `rotation`;
the viewer then behaves as before (rotation 0). The command's start costs
the guest what the table above says, once per boot. The first boot on a
slow computer (QEMU's TCG) waits for `sys.boot_completed` before the
command runs, so the rotation is followed from the home screen on.
