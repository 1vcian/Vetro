# ADR 0081 — The page follows the guest display's rotation

- Status: proposed (M10, 2026-12-04), behind `?rotate=1`. Extends ADR 0035
  (device profiles) and ADR 0052 (the embedded phone: the strip, the
  portrait and landscape rule). Interfaces: the page's URL and the embed
  protocol (`docs/user/embedding.md`, a new `vetro:screen` message).

## Context
The default profile is a landscape screen (`light`, 960 x 600). A
portrait-only app (the catalog's Flowit, most phone apps) makes Android turn
its display for the app. The scanout keeps its physical size: the system
composes the turned content into the same 960 x 600 buffer, and the page
showed it sideways. The mirror case: on the portrait profiles
(`phone-light`, what `/live/` and embeds use) a landscape-only app is drawn
sideways. The owner expects the phone on the page to turn, as a real phone
or an emulator window does.

What the guest does, measured on the build VM (FACTS below): ...

## Decision

1. **The frame stays physical; the page turns the canvas.** The scanout,
   the touchscreen's calibration and the guest's input stack are left as
   they are: the guest turns touches itself (InputReader's viewport
   orientation), as on a phone turned in the hand. The page turns the
   canvas with CSS (`data-turn`, `rotate(-90deg * rotation)`), gives the box
   the shown aspect ratio (`--screen-ratio`), and maps each pointer
   position on the shown screen back to the physical one
   (`web/app/rotation.mjs`, `toPhysical`) before it becomes a touch: taps,
   drags, long presses, several fingers and the wheel's drag. Nothing the
   guest sees changes when the page turns, so there is no loop: the page
   can turn and turn back as often as the system does.
2. **How the page learns the rotation: a watcher in the guest, called back
   by WindowManager.** A 2 KiB dex (`web/node/rotation-watch/`) run with
   `app_process` on one long-lived adb stream registers with
   `IWindowManager.watchRotation` and prints `rotation <n>` at start and on
   every change. Between changes nothing runs. The Worker pushes the dex and
   starts it once adb is ready (`watchRotation` in `worker.mjs`), stops a
   watcher a restored phone left behind (by process name), and posts each
   change to the page. Costs and the other candidates are below.
3. **Saved with the phone.** The rotation is kept in the snapshot's
   metadata (`meta.rotation`, only when not 0): a phone saved turned shows
   turned as soon as it is restored, before adb.
4. **The page's keys.** The rule stays the one of ADR 0052, applied to the
   screen as shown: the strip's Back, Home and Recents when the shown
   screen is landscape. (See "Navigation bar" for the system's own keys.)
5. **Embedded frames.** The frame's box is fixed by the host page. The
   phone keeps the turned screen whole inside it (smaller, with black
   margins, never cropped), and posts `{ type: 'vetro:screen', width,
   height, rotation }` to the host page when the shown size changes, so a
   host can turn its frame too.

## Candidates for learning the rotation (measured)

| Source | Event-driven | Guest CPU | Notes |
|---|---|---|---|

## Alternative: do not rotate (`wm set-ignore-orientation-request true`)

## Consequences

## Not done yet
