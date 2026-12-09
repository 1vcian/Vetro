# ADR 0084 — The visitor's first action right after the phone shows

- Status: accepted (M4, 2026-12-05). The guest cores come online first, in
  an adb shell of their own: taken, the default. The guest clock deferred
  until the restored guest is idle: measured, not taken (`?clockwhen=idle`).
  The time zone set only when it differs: taken. The cores through
  vetro-files' new CPU request, adb as the fallback: taken (needs the next
  image). The input hold: measured, dropped. A prefetch list for the
  published phone: measured, the small one recommended (a bucket upload).
  A fuller JIT hint: measured, no gain in this window.

## Context
On an M2 Pro Mac on the live site (4-core light phone): opening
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
   a home broadband connection.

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

## Results, part 2 (timing job 00083 on top of the cores first; functional 00091)

| Settings as the first action | cores first | + input held 3 s | + held 12 s | + prefetch list, 116 MiB | + fuller JIT hint |
|---|---|---|---|---|---|
| tap to Settings' window | 43.3 s (41.5 / 45.1) | lost 2/2 | lost 2/2 | 39.2 s (45.2 / 33.2) | 47.3 s (44.4 / 50.2) |
| cores 1-3 online after showing | 29.9 s | 22.5 s | 10.6 s | 33.7 s | 31.5 s |
| disk wait / fetched in it | 0.72 s / 38 MiB | 0.75 / 36 | 0.70 / 36 | 0.06 s / 91 MiB | 0.75 / 38 |
| MiB fetched in the first minute | 42.8 | 29.8 | 28.8 | 115 | 41.8 |

- **Input hold** (`?holdinput=S`, kept as a measurement option): the held
  swipe reaches the guest in one instant when released and Launcher does
  not take it as a swipe; the drawer never opens. It shows the cores would
  be online ~10 s after showing if nothing competed with adb, which is
  what the vetro-files request gives without holding anything.
- **Prefetch list**: no guest wait behind it. The small list (41 blocks:
  the restore's own reads, the drawer, Settings; from the traces of these
  jobs cut where Settings' window showed) took Settings' disk wait from
  0.93 s to 0.06 s with the same 42.8 MiB fetched in the first minute; on
  an M2 Pro Mac the Settings step waited 2.8 s for the disk. Its upload
  and the info file's `prefetch: true` are a bucket change: not done for
  the fc198d7 phone (a published info file would differ from its release
  and the phone is about to be replaced); the lists go out with the next
  image's phones, each made from that phone's own traces
  (`trace-action.json` of `first-action.sh` visits, `prefetch-list.mjs`,
  `check-prefetch.mjs`) and its info file stamped before packaging.
- **A fuller JIT hint** (saved after a session through the drawer,
  Settings and an install): no gain in this window (the idle phone busy
  until 48.8 s against 50.8 s, one run).
- **Where the window's host time goes** (40 s after showing, no input, CPU
  profile of every Worker, shares of busy time; core 0 / cores 1-3): waits
  32% / 60% of all time; decode 3.5 / 5.4%, execute 5.2 / 7.9%, step
  bookkeeping 6.2 / 8.8%, MMU and memory 12 / 18%, compilation 5.8 / 5.0%,
  JIT dispatch and lookup 13.6 / 14.0%, translated code 20 / 14%,
  `ParCore::run` itself 9.8 / 14.7%. The interpreter proper is 15-22% of
  it, not most of it, so a decoded-instruction cache for the interpreter
  (bounded at about 45% of the interpreter's time) would win about 5-10%
  of this window: not scheduled (2026-12-05). Cores 1-3 were offline for
  the first ~10 s of it (today's image, cores through adb); the study of
  their waits waits for the next image's numbers. The two profiles (every
  Worker, the 400 functions with the most self time each) are in the
  visits' `measurements-first.json`, `first.profile`, on the build VM in
  `~/first-out/f5/window-1/` and `window-2/` (not a job folder: not
  cleaned).

| 40 s after showing, untouched; share of busy time | core 0 | cores 1-3 |
|---|---|---|
| waiting (share of all time) | 32% | 60% |
| decode | 3.5% | 5.4% |
| execute | 5.2% | 7.9% |
| step bookkeeping (step_system, irq_line, GIC) | 6.2% | 8.8% |
| MMU and memory (translate, Ram read, SysMem access, walk) | 12.0% | 18.1% |
| compilation (translate, discover, install, Module, Instance) | 5.8% | 5.0% |
| JIT dispatch and lookup | 13.6% | 14.0% |
| translated code | 20.4% | 14.3% |
| `ParCore::run` self time | 9.8% | 14.7% |
| other, and beyond the 400 functions | 23.5% | 11.7% |
- **The fallback with today's image**: its daemon answers the CPU request
  with ENOSYS within about a second of the phone showing, and adb brings
  the cores online as before.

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
  JIT and SMP sides: cores 1-3 waiting 60% of the window while the guest is
  37 s behind) and, until the next image, the cores waiting for adb when
  the visitor taps at once.
- Measurement knobs: `?coresfirst=0`, `?coresvia=adb`, `?clockwhen=idle`,
  `?restoreclock=0`, `?holdinput=S`, `?prefetchlist=URL`.
