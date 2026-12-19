# ADR 0081 — The page follows the guest display's rotation

- Status: accepted (M10), on by default since 2026-12-05 ("The default"
  below); proposed 2026-12-04 behind `?rotate=1`. `?rotate=0` turns it off.
  Extends ADR 0035 (device profiles) and ADR 0052 (the embedded phone: the
  strip, the portrait and landscape rule). Interfaces: the page's URL and
  the embed protocol (`docs/user/embedding.md`: a `vetro:screen` message,
  sent unless `rotate=0`).

## Context
The default profile is a landscape screen (`light`, 960 x 600). A
portrait-only app (the catalog's Flowit, most phone apps) makes Android turn
its display for the app, and the page showed it sideways. The mirror case:
on the portrait profiles (`phone-light`, what `/live/` and embeds use) a
landscape-only app is drawn sideways. Users expect the phone on the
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
   unchanged. On image c60d1ad (Launcher3 patched, measured 2026-12-06,
   VM job 00177): a naturally landscape screen has the system's keys while
   it is not turned (rotation 0) and still an empty bar along its side when
   an app turns it a quarter, so the rule answers by rotation there, and
   the page trusts the image's keys only once its rotation source has
   spoken (until then, and with `rotate=0`, it keeps its own keys on such a
   screen). The visitor has exactly one set of keys in every case
   (`tests/web/browser-navkeys.mjs`).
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
| **WindowManager's text log** (`cmd window logging enable-text WM_DEBUG_ORIENTATION`, then `logcat -s WindowManager -e 'Display id=0 rotation changed to'`) | **yes** | **start: 60 jiffies to turn the log on, about 85 for the one `dumpsys` of the current rotation; logcat 0 jiffies in 120 s idle, 4.6 MB RSS** | **chosen** (`?rotate=1`): every change of three browser-test runs reported (light: Flowit 3, Home 0, forced 0, 1, 0). Its limits: a debug switch, the line's text is not an interface (a new image is checked by the same test), the group's other lines are formatted in system_server while it is on (not measured; timing job skipped) |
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

## Navigation keys (2026-12-04)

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

Built as image c60d1ad and measured (2026-12-06): light draws the three
keys along the bottom at rotation 0; turned a quarter (Settings in front,
the user rotation locked at 1) its side bar is still empty, so the patch
covers the unturned screen only. `systemNavBar` says so (`landscapeKeys`
counts at rotation 0 only), and the page shows its own keys on the turned
screen as it did before. Drawing them there too is a further Launcher3
change, for the next image.

Rejected: a different density at run time (`wm density 160` makes light a
600 dp tablet with the tablet taskbar's keys, but changes every app's
layout and the UI's size, and the ready-made phones would have to be
remade); keys drawn by the page over the empty bar (we want the
system's own keys).

## The default (2026-12-05)

The page follows the rotation by default; `?rotate=0` turns it off and the
page is then exactly as without the feature (no source, no turn, the keys'
rule of ADR 0052, no `vetro:screen`). `rotate=1` and `rotate=log` name the
default source (WindowManager's log), `rotate=watch` the watcher; any other
value is the default (`rotateSource` in rotation.mjs).

**When the source starts.** Right after a restore the phone is saturated
for tens of seconds and guest work added then costs the visitor several
times its guest CPU (ADR 0084: 2.9 s of guest CPU for the clock and zone
cost 11-20 s of the first action). So the source does not start when adb
is ready (as `rotate=1` did) but (`RotationGate`, `rotationStart`):
- at the guest's first idle after the phone is ready (adb ready and the
  home screen shown): the guest within ADR 0084's 250 ms of the real
  clock (`clockDue`, a live real-time run only) for ROTATE_IDLE_MS = 3 s
  without a break, counted only from the moment the phone is ready (a
  moment of slack right after adb, before the restored phone's burst, does
  not count);
- at ROTATE_CAP_MS = 90 s after the phone is ready at the latest (a
  visitor who keeps the phone busy);
- at once when the page itself opens or installs an app (the Apps panel's
  Open or install, a dropped APK, an embed's `vetro:open-app`: the Worker's
  `install` and `open` operations), and when adb is ready with `?app=`.
Once started it stays on for the session (a new adb connection restarts it
at once). When and why it started is in the stats (`rotationStarted`:
source, why, ms from the start, its first line).

**The visible consequence.** An app that turns the screen and is opened
by hand on the phone's own screen before the source starts stays sideways
until it starts (at most the cap); the first line of the source then turns
the page. A phone saved turned is shown turned at once from its metadata;
if the visitor goes Home before the source starts, the page stays turned
until then.

**Measured** (build VM, Chrome 154, WebGL2/SwiftShader, phones from the
mirror):
- When it starts (one core online, `browser-rotation.mjs`,
  `browser-rotation-pages.mjs`, `rotation-cost.sh`; job 00085 and 00100):
  always by the idle rule, never the cap: 66-143 s after the page's start
  (`startedMs`; this includes the download and the restore), its first
  line 10-19 s later (the log source's own start on a guest that is just
  idle); the watcher (`rotate=watch`) 35 s later.
- Running cost (`tools/aosp/rotation-cost.sh`, job 00085, light, one core,
  5 minutes with five rotations forced through `wm user-rotation`, guest
  clock ticks of 10 ms):

  | | guest s | guest busy | system_server | logcat | watcher | surfaceflinger |
  |---|---|---|---|---|---|---|
  | `rotate=0` | 367 | 3349 | 498 | 0 | 0 | 291 |
  | default (log) | 404 | 3518 | 514 | 57 | 0 | 285 |
  | `rotate=watch` | 367 | 3436 | 497 | 0 | 1 | 289 |

  The log source costs 0.57 s of guest CPU in logcat over the 5 minutes
  (five rotations: the line is formatted and filtered once per change);
  system_server's 514 against 498 is 1.27 against 1.36 ticks per guest
  second, within its noise; the whole guest's busy share is 8.7 % against
  9.1 %. The watcher costs nothing measurable after its start. The page
  turned each time (rotations 1, 0, 1, 0 read back after each step).
- The first seconds (`tools/aosp/rotation-first.sh`, timing job 00104:
  the published light phone, four cores (`cpus=4`), from the VM's mirror,
  two rounds of each variant in alternating order, a fresh Chrome profile
  per visit; seconds after the phone showed):

  | | default (log source) | `rotate=0` |
  |---|---|---|
  | Settings opened at +1 s: tap to Settings' window | 47.7 / 42.5 (45.1) | 43.7 / 44.3 (44.0) |
  | the source started during that action | no (0 of 2) | - |
  | restored phone left alone: busy until | 69.1 / 80.3 | 55.4 / 56.2 |
  | the source started (idle rule) / its first line | 57.4 / 65.6, line 66.0 / 75.7 | - |
  | adb ready | 16.5 / 19.5 | 18.0 / 17.7 |

  The first action is not slowed: the source does not run in its window
  (it ended before the guest's first idle), and the difference (1.1 s of
  medians) is within the rounds' spread. Left alone, the restored phone is
  done with its own work about 55 s after it showed; the source starts
  2-10 s after that and keeps the guest busy until its first line, 9-10 s
  later (the 1.5 s of guest CPU of its start, on a host whose code for it
  is still cold): the phone is busy 14-24 s longer. A visitor's action in
  those seconds competes with it, as with any other work after the
  restore. The cap (90 s after the phone is ready, about 107 s after it
  showed) was never reached: the idle rule came first in every run
  (00085, 00100, 00104), 40-50 s before it.

## Turning with the frame (2026-12-06)

The guest reports a rotation as soon as WindowManager changes it, before
its compositor has drawn the turned frame. Turning the page at once showed
the old frame turned, sideways, until the new one came: seen in job 00100
in a 360 x 680 embedded frame on phone-light (still the old frame 8 s
after the turn, on a guest starved after its restore) and at the first
frame of a phone saved 5 s after a turn (the saved frame was the old one,
the saved rotation the new one).

So the page turns with the frame (`TurnOnFrame` in rotation.mjs, used by
the Worker): a reported rotation waits, and is posted to the page right
before the first frame the guest presents after the report (both frame
paths: the WebGL2 executor's `frame3d` and the 2D scanout's dirty
rectangle), in the same message order, so the page turns as it draws that
frame. The scanout cannot tell the turned frame by its shape (it stays
physical: "What the guest does"), so the rule is the next frame presented.
A cap turns the page anyway after TURN_CAP_GUEST_MS = 3 s of guest time
with no frame at all (the screen off): guest time, because a starved guest
draws late in real time but not in its own, and the compositor presents
the turned frame within a few vsyncs of its own time after the change; in
real time it is well under a second once the guest is not starved. A
newer report replaces a pending one, a report of what is shown cancels it
(turned and back before a frame). The snapshot saves the rotation shown,
which matches the frame saved with it, so a phone saved mid-turn restores
upright with its upright frame, and turns with its next frame once the
source runs; the saved rotation and the saved frame cannot disagree.
Unit-tested (event before frame, frame before event, no frame until the
cap, two turns in a row, turned and back); `browser-rotation-pages.mjs`
fails if the frame from before a turn is still shown turned 500 ms after
the page turned, in an embedded frame, both ways.

**Measured: not enough** (job 00112, 2026-12-06). The page turned on the
guest's next frame, 21 guest ms after the report, and that frame was still
drawn in the old orientation: Android 15 rotates through a display
transition and its compositor presents old-orientation frames until the
transition ends; the turned frame comes seconds later. The embedded frame
showed Settings sideways at the turn and still 2 s later; a phone saved
after such a turn restored sideways and was upright only when the guest
redrew, 29.5 s after its first frame. The test's check (the frame from
before the turn still on the screen) passed because those frames are new,
only drawn the old way. Going back to upright looks right (the upright
frame is the one already shown). The candidate next rule: turn with the
first frame after the guest logs the end of the rotation's transition
(WindowManager's WM_DEBUG_WINDOW_TRANSITIONS group), to be probed on the
VM first.

**The end of the turn: the `turn` source (the default since 2026-12-06).**
Probed on the build VM (`tests/web/rotation-transition-probe.mjs`):
- Asking the guest from a fresh shell is slow on this image: every new
  process costs guest time (`dumpsys window <x>` 440 ms, `cmd window ...`
  830 ms, the WMShell transitions dump 1.1-1.4 s; job 00125), and the
  transitions log group left on costs about +14 % of system_server and
  doubles logcat while apps open and close (job 00119). Neither is used.
- SurfaceFlinger's window infos (`android.window.WindowInfosListener`,
  allowed to the shell by ACCESS_SURFACE_FLINGER) report display 0's
  transform when the composition takes the new rotation: 1.66-1.89 guest s
  after the rotation (jobs 00142, 00159, 00167: 13 turns, light and
  phone-light, both ways), and the first frame after it is upright.
- `RotationTurn` (web/node/rotation-watch/RotationTurn.java, ROTATION_TURN):
  one app_process as the first watcher, `watchRotation` for `rotation <n>`;
  the listener registered in-process only while a turn is in flight, until
  `shown <n>` or 10 s. Against an always-on listener in the same turns:
  never missed, within 15 ms, 6-9 callbacks per turn (job 00167). Running
  cost (light, 4 min idle, 4 min with Settings opened and closed 5-6
  times, clock ticks): the watcher 0 and 0; WindowManager's log source 0
  and 138 (its logcat); system_server and surfaceflinger within noise for
  all three. PSS 48.2-48.4 MB, as the first watcher. Its start costs
  3.7-3.8 s of guest CPU (the log source 1.5 s), paid once at the first
  idle ("The default").
- The rule (`TurnOnFrame` with `waitShown`): a reported rotation waits for
  `shown`, then turns with the first frame after it, or SHOWN_GRACE_GUEST_MS
  = 250 guest ms later if none comes (the turned frame may reach the page
  before the line: both travel separately, the line through adb), or at
  TURN_CAP_GUEST_MS = 6 s of guest time from the report (three times the
  measured end). `rotate=log` and `rotate=watch` keep the early turn;
  ROTATION_LOG is unchanged (Vetro Connect uses it).
- The cost of the grace: the turned frame can be on the screen in the old
  box until the page turns, at most the line's trip plus 250 guest ms.
  Seen once (job 00180, the embedded frame turning back: the picture at the
  turn upright, 0.985 against the guest's own, and the same frame for 7
  samples on both sides of the turn; its length was not logged); job 00183,
  which logs it, turned with the frame both ways (0 ms). The embedded test
  accepts at most 1000 guest ms of it (the 250 ms grace and 750 ms for the
  line's trip): under a second at the guest's real-time speed, about five
  seconds of real time on the build VM's guest, slowed to 0.2 x real time
  in these runs. An old frame shown turned still fails, by the pictures'
  scores against the guest's own screenshot (UPRIGHT_MIN 0.7: 0.98-1.0
  upright, 0.008-0.29 turned, jobs 00112 and 00180).

## Consequences
- By default (and with `?rotate=1`) a portrait app on the landscape profile is shown
  upright in a portrait box, and turns back at Home; taps land where the
  visitor sees them (`tests/web/browser-rotation.mjs`).
- Each session pays the source's start once: about 1.5 s of guest CPU for
  the log (above), 6.4 s with `rotate=watch`, when the guest is first idle
  ("The default").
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

## Amendment (2026-12-19, ADR 0098): the clipboard helper in the watcher's process

With the default source (`turn`), the watcher's command is now
`ROTATION_TURN_CLIP` (`web/node/rotation-watch.mjs`): RotationTurn's dex
(unchanged) and the clipboard helper's dex on one class path, the process
started as `VetroClip serve RotationTurn` under the same name
(`vetro-rotation`, stopped by name first as before, and a `vetro-clip` left
by a restored phone too). VetroClip runs RotationTurn's `main` on a thread
with a standard input that ends when the stream's does, so RotationTurn
behaves as before: the same lines, the same exit. The helper's own lines
start with `clip` and are taken off before the rotation parser sees them.
A clipboard action before the watcher started asks it to start now, as an
install does. The `watch` and `log` sources are unchanged. Why and the
measurements: ADR 0098's amendment.
