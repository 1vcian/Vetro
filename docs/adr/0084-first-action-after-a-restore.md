# ADR 0084 — The visitor's first action right after the phone shows

- Status: accepted (M4, 2026-12-05). The guest cores come online first, in
  an adb shell of their own: taken, the default. The guest clock deferred
  until the restored guest is idle: measured, not taken (`?clockwhen=idle`).
  The time zone set only when it differs: taken. The input hold, the
  prefetch list and a fuller JIT hint: see "Results, part 2".

## Context
The owner, on his Mac, on the live site (4-core light phone): opening
Settings as the first action took about 10 s, while the published
live-path numbers (Settings 0.9 s to the first frame, 4.3 s settled) were
taken a minute after the phone was ready, after three warm-up taps. The
question: what the first action costs right after the phone shows, against
the same action later, and why.

## How it was measured
`tools/aosp/live-path.mjs --first-action drawer|settings|app|none
[--first-at S|cores] [--first-profile S]` (new): one visit, a fresh Chrome
profile (the ready-made phone downloaded and restored), ONE action S seconds
after the phone first shows with no tap before it, and for its window: every
step's first frame and end, the disk wait and MiB fetched, core 0's JIT
compile time and modules, guest time ahead of the real clock (sampled every
250 ms), when adb became ready, when the page reported the cores online and
when the kernel booted them (its own log lines, guest seconds placed on the
timeline), the clock shell's per-command guest seconds, the host's load, a
CPU profile of every Worker (the machine's and each core's), the guest's
process starts and load afterwards. `none` leaves the restored phone alone
and reads the guest's CPU per process at adb-ready and 70 s later.
`tools/aosp/first-action.sh` runs rounds of visits (+0 s and +60 s, or a
job's variants), `tools/aosp/first-action-summary.mjs` compares them. Build
VM (8 vCPUs), headless Chrome with WebGL2 (SwiftShader), the page from the
branch, the phone from the VM's mirror of the bucket (`562c41b8…`, image
fc198d7), `&profile=light&cpus=4`; timing jobs alone on the VM.

The Settings step ends when its window replaces the splash screen (the teal
icon on a light screen), and the drawer when its icons are opaque. The
path's older "settled" times stopped at the splash and at a drawer still
fading in: they understated both.

## Findings
1. **A restored phone is saturated for ~40-50 s after it shows, with no
   input at all.** Guest time advances 3-4 s in the first 38 s (40-60
   MIPS), falls up to 31-38 s behind the real clock, then rests. Over that
   minute the guest itself is 96% idle (≤ 6 CPU-s of work in 67 guest-s on
   4 cores): the window is long because the host runs freshly restored guest
   code at about a tenth of its later speed (every Worker's profile:
   interpreter, MMU translation, decode, JIT compilation). The JIT side is
   the JIT agent's work (cold-code round trips: about 2.7 M for the first
   Settings, about 6 s).
2. **The visitor's first action lands in that window and runs on one
   core.** The published phone has cores 1-3 parked (ADR 0074); the page
   brought them online from the same adb shell that then set the clock,
   the time zone and the tuning, after the setup check. With an immediate
   tap the tap's work ran ahead of adbd on the single core: cores online
   ~62 s after showing (idle restore: ~30 s), adb ready at 31 s.
3. **The guest clock and time zone** cost broadcast receivers in
   system_server, Settings, PermissionController, GMS, RKPD and System UI:
   about 2.9 guest CPU-s, 11-20 s of the saturated window on the VM (Chrome
   in UTC); per command (Chrome in Europe/Rome): clock 0.2-0.5 guest s,
   zone 0.5-0.9, tuning 0.15-0.2.
4. **Disk**: the published phone has no prefetch list (its info file says
   `prefetch: false`); the first Settings reads 30-40 MiB (19 MiB a minute
   later), 0.6-0.9 s of disk wait from the mirror, about 1 s per 19 MiB on
   the owner's line.

## Decision
1. **Cores first** (`afterRestoreShells`, web/node/android.mjs): after adb
   connects, the cores command alone, awaited, before the setup check; the
   clock, time zone and tuning in a second shell after it, each followed by
   a mark of the guest's uptime (`restoreMarks`: guest seconds per command,
   `stats.restoreShell`). `?coresfirst=0` keeps the old order for
   measurements.
2. **The time zone only when it differs** (`timeZoneCommand`: a getprop
   first): no TIMEZONE_CHANGED for a visitor in the snapshot's zone.
3. **The clock is set at once, as before.** Deferring it until the guest
   has caught up with the real clock (`clockDue`: at once with a network
   path, else when guest time is within 0.25 s of the clock, else at
   CLOCK_DEFER_MS = 45 s after the restore) is kept as `?clockwhen=idle`:
   the guest does not catch up within the cap while it is restoring, so the
   clock's work only moves later; the status bar would show the saved
   phone's time for ~53 s.

## Results (timing job 00077, Chrome TZ=Europe/Rome, 2 rounds each)

| Settings as the first action (tap 1.5 s after showing) | before | cores first | + clock deferred |
|---|---|---|---|
| tap to Settings' window | 60.4 s (59.2 / 61.6) | 43.8 s (45.0 / 42.6) | 41.3 s (43.3 / 39.3) |
| cores 1-3 online after showing | 61.7 s | 30.3 s | 29.4 s |
| adb ready after showing | 30.9 s | 42.9 s | 41.8 s |
| guest behind the clock, worst | 55.9 s | 41.3 s | 39.1 s |
| disk wait / fetched in it | 0.89 s / 41 MiB | 0.68 s / 34 MiB | 0.57 s / 29 MiB |

| the phone left alone after the restore | before | cores first + clock deferred |
|---|---|---|
| busy until (after showing) | 50.7 s (53.6 / 47.8) | 67.5 s (69.5 / 65.5) |
| cores 1-3 online | 29.5 s | 9.8 s |
| guest clock right | 29.5 s | 53.1 s |

4. **The cores through vetro-files, not adb** (decided 2026-12-05 for the
   next image): a new request of the file manager's daemon, CPU (type 15,
   `docs/specs/files.md`): core 1–3, online or parked, written in place on
   the sysfs file whose path the daemon builds itself, the online mask in
   the reply; nothing else can be written that way. The daemon (root,
   userdebug images only) already runs idle in the restored guest and the
   page opens its vsock channel at the restore, before the first frame: no
   adb handshake and no `su`/`sh` process starts on the single busy core.
   Why adb was not enough: with the cores-first shell the cores come up
   9.8 s after the phone shows when nobody touches it, but 29-30 s when the
   visitor taps at once (adbd competes with the tap on one core). No
   protocol version bump (version-2 clients refuse a higher greeting); an
   older daemon answers `ENOSYS` and the page falls back to the adb shell.

## Rejected
- **Never setting the clock after a restore**: TLS needs the date with a
  network path (the gateway, Vetro Connect) and the status bar shows it.
- **Bringing the cores online without adb**: the guest has to hotplug them
  itself (ADR 0074, Q4).

## Consequences
- The first-action measurement is repeatable: `tools/aosp/first-action.sh`
  in a timing job of the VM (`tools/remote/README.md`); it is the check for
  the first release's criterion B3 (Settings within 5 s as the first
  action on the reference computer; on the VM the bar comes from these
  numbers).
- What is left of the first action is the cold host after a restore (the
  JIT agent's work) and the cores waiting for adb when the visitor taps at
  once.
