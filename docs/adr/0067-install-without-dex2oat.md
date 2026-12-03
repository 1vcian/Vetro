# ADR 0067 — App installs without dex2oat

- Status: accepted (M5, 2026-12-03). Follows ADR 0032 (first-boot dexopt
  skipped), 0062 and 0063 (where the time goes on the user's path).

## Context
Installing a catalog app was the slowest step of a visitor's first minutes
on the live site: on GitHub's hosted runners (Chrome, WebGL2 on SwiftShader,
the published light prebuilt) Minesweeper took 30–41 s to install from the
Apps panel; on the build VM 78–87 s. The install was not split until now:
`tools/aosp/live-path.mjs` now measures it like an action (guest time, MIPS,
JIT counters, the host's JIT compile time, a Worker profile), and with
`--guest-phases` reads the guest's CPU time per process (own and waited-for
children) and per system_server thread before and after the install and
the opening, with the guest's log of both (`live-summary.mjs … guest`).

## Where the install's time went
Run 47018598869 (`android-run/first-minutes`), default path: of the
install's 19.5 s of guest CPU, 12.9 s were the children of the
`pm install` process's binder thread, i.e. ART's install-time dexopt
(dex2oat, `pm.dexopt.install`: `speed-profile`, without a profile
`verify`); system_server 2.0 s (PackageManager 0.45 s), adbd 2.2 s (the
push). dex2oat is a large native program that the visitor's session has
never run: after a restore the JIT has none of it, so it is interpreted
256 times per block, then translated (host JIT compile 1.0–1.6 s of the
install), at the guest's ~30–40 busy MIPS.

## What was measured
Same push, hosted runners, first visits from the published light prebuilt,
the whole live path; the filter set with adb before the path
(`setprop pm.dexopt.install <f>`, and `install-fast`), two jobs each:

| | install | open (press to settled) | guest CPU in the install |
|---|---|---|---|
| guest default (`verify`) | 30.0 / 36.8 s | 7.9 / 11.8 s | 19.5 s, 12.9 s of it dex2oat |
| `skip` | **10.7 / 11.9 s** | 6.9 / 8.5 s | 11.6 s, no dex2oat |
| `speed` | 219.3 / 241.5 s | 14.8 / 13.9 s | — |

With `skip` the app's own process takes more CPU while it opens (5.0 s
against 2.3 s: ART verifies the classes it loads, in the app), but
system_server takes less, and the opening is not slower. `speed` (AOT code
for the app) costs minutes of dex2oat for no faster opening.

The change itself, run 47021036902 (same kind of push, three jobs each):
the page's default (`skip`) against `?installdexopt=guest`:

| | install | open (press to settled) |
|---|---|---|
| `?installdexopt=guest` | 28.6 / 26.4 / (cut from the notice; dex2oat 13.0 s of guest CPU as in the others) | 7.1 / 6.5 / 6.5 s |
| default, `skip` | **9.9 / 9.7 / 11.3 s** | 6.3 / 7.0 / 7.3 s |

Over both pushes the install goes from 26.4–36.8 s (mean 30.5, 4 jobs) to
9.7–11.9 s (mean 10.7, 5 jobs), −65%, every `skip` job below every other;
the opening is 6.3–8.5 s (mean 7.3) against 6.5–11.8 s (mean 7.9), within
the spread. The guest's CPU in the install: 14–16 s without dex2oat against
20–26 s with it.

## Decision
- The page's adb installs set `pm.dexopt.install` and
  `pm.dexopt.install-fast` to `skip` right before `pm install`
  (`installCommand` in `web/node/adb.mjs`, `INSTALL_DEXOPT`): no dex2oat at
  install. The properties live in the guest's RAM (a snapshot keeps them);
  the image is permissive, so adb's shell may set them; where it may not,
  the install goes on with the guest's default.
- Not in the page's adb setup (`adbSetupCommands`): a changed setup changes
  its mark and runs again after every prebuilt restore (ADR 0062, ~33 s).
- `?installdexopt=guest` keeps the guest's filter, `?installdexopt=<filter>`
  sets another (lower-case letters and hyphens only: it goes into a shell
  command), for measurements.

## Consequences
- Installed apps run from their APK with no vdex: ART verifies each class
  at its first use, in the app's process, every time the app starts
  (measured: the first opening is not slower). ART's background dexopt job
  may still compile them later, when the guest is idle.
- Install-time dexopt is a guest policy; the image could carry
  `pm.dexopt.install=skip` itself in its next build (Guest agent,
  `device/vetro/vetro_arm64/device.mk`), which would also cover installs
  that do not go through the page (Play-style installers inside the guest).
- `tools/aosp/live-path.mjs --guest-phases` and the live-path matrix's
  `args` stay for the next measurements.
