# ADR 0074 — One ready-made snapshot for every core count: the extra cores parked with CPU hotplug

- Status: accepted (M4, 2026-12-04; measured on branch `smp/one-snapshot`,
  the default since branch `smp/one-phone-default`). Amends ADR 0042 (the
  Android machine has 4 cores whatever the host; the clock in turns), 0031
  and 0052 (one ready-made phone per profile for every core count), 0064
  (the JIT hint with the cores parked and across parallel switches).
  Measurements below and in `docs/progress/M4.md`.

## Context

A ready-made phone (ADR 0031) and a visitor's saved phone (ADR 0052) are
found by the machine's snapshot key, which contains the configuration
hash, which contains the core count (`config_bytes`: `cpus` when above
one). So the `light` profile has three snapshots on R2 (1, 2 and 4 cores,
about 0.7 GB each), and a visitor's saved phone belongs to the core count
the page had that day: when the page gets another count (isolation lost
after Shift+Reload or a service-worker update, another browser state, or
the coming default `cpus=auto`), the visitor's phone is not found and
another one starts. On the build VM, from ready-made snapshots, the user's
path (five actions) takes 76–118 s with 1 core, 46–49 s with 2 and 36–42 s
with 4 in parallel, and a machine of 2 cores run in turns on one thread
(a page that is not isolated) is about half as fast as a real one-core
machine.

The idea: one snapshot per profile, of a machine configured with 4 cores in
which cores 1–3 are parked by Linux CPU hotplug (`echo 0 >
/sys/devices/system/cpu/cpuN/online`: the kernel migrates everything off the
core and calls PSCI CPU_OFF, which Vetro implements). At restore the page
brings online as many cores as the host can run in parallel and leaves the
rest parked. The key is the same for every visitor, the saved phone
survives any change of core count, the JIT hint is made with one core
running, and R2 holds one file per profile.

## What was found

### The parked cores cost guest time in turns (fixed)

In turns (ADR 0042, step 2) the counter was that of `clock / cores`, all
cores counted, while the cores that are off take no turn: with one core on
of four, the running core's instructions made a quarter of the guest time
they make on a one-core machine, so every timer, animation, timeout and
frame deadline took four times the wall time. (With the cores in parallel
the 2026-12-03 amendment of ADR 0042 already shares the clock by the cores
that run, off ones excluded.) The prototype shares guest time in turns by
the cores that are **on**: `Machine::tcores`, changed at PSCI CPU_ON and
CPU_OFF (and at `stop_parallel`, and reset to one at boot) with the bias of
ADR 0051, so the counter goes on from its value. With every core on nothing
changes; a core that is parked, or not yet started, costs nothing. The
snapshot keeps it in an optional `TCOR` section written only when some
cores are off (no format bump: every published snapshot has its cores on,
and older snapshots read as all cores, as they ran). Tests:
`smp::tests::cores_off_cost_no_guest_time` (four cores with one on count
the same guest time as one core for the same instructions; 4x less before),
`cpu_off_then_on_again`, `snapshot_with_cores_off`,
`parallel::tests::cpu_off_then_on_in_parallel`.

### Q1. CPU hotplug works under Vetro, in parallel and in turns

Measured on the build VM (8 threads, 64 GB, Chrome headless with WebGL2 on
SwiftShader), image fc198d7, the published 4-core `light` snapshot
(`562c41b8…`) restored from R2, through the page's adb
(`tools/aosp/hotplug/probe.txt`, one run in parallel and one in turns with
`?cputurns=1`):

- The page's adb shell is uid `shell`: the sysfs writes need `su 0`
  (userdebug image). `echo 0` to cpu1–3: `online` 0, `nproc` 1; the kernel
  logs `psci: CPU1 killed (polled 0 ms)` (CPU_OFF, then AFFINITY_INFO
  answering off); `echo 1`: `CPU1: Booted secondary processor
  0x0000000001`, GICv3 redistributor found again, `online` 0-3, and the
  cores run (their `/proc/stat` times grow again). The same in turns.
- `possible`/`present` stay 0-3 and `getconf _NPROCESSORS_CONF` stays 4
  (bionic reads `possible`); `_NPROCESSORS_ONLN` follows the online cores.
- Android's cpusets (cgroup v1 `cpuset`, mounted with `noprefix`): `cpus`
  keeps 0-3 in every group, `effective_cpus` drops to 0 and comes back to
  0-3 by itself when the cores return; no group needs rewriting.
- No ANR, crash or tombstone (`am_anr`/`am_crash` events, `/data/anr`) and
  SurfaceFlinger keeps its 75 Hz vsync, over the probe (about 4 minutes)
  and over every path run below (`tools/aosp/hotplug/after.txt`).
- Vetro's paths: in turns, an off core is skipped by the round robin
  (`Smp::next_on`) and costs nothing but guest time (fixed above); in
  parallel, an off core's Worker waits on its condition variable with a 20
  ms timeout (`ParCore::run`): measured at about 0.3% of a host thread per
  parked core (thread CPU times over a path run, `top -H`), against 75–100%
  for a running one. Broadcast TLBIs and code-watch requests skip the cores
  that are off (`Cores::broadcast`), and CPU_ON flushes the TLB of the core
  it starts (`ParCore::power_on`); the off core's JIT keeps its code, which
  the per-core dirty-page list invalidates at its next run (the list grows
  while the core is off: one entry per code page written, bounded by the
  pages; worth draining for a core off for hours). CPU_OFF then CPU_ON of
  the same core: `smp::tests::cpu_off_then_on_again` and
  `parallel::tests::cpu_off_then_on_in_parallel`.
- Snapshots with cores off: the power state is in the `SMP ` section (as
  before), the time share in `TCOR`; `smp::tests::snapshot_with_cores_off`
  restores one and continues identically. In Chrome (prototype build, the
  cores in parallel): cores 1–3 parked, the user's path, the page's "app
  installed" snapshot saved; the next visit with the same profile restored
  it from OPFS with `online` 0 and the cpusets' effective set 0, brought
  1–3 online with one adb command (8.6 s on that restore) and they ran.

### Q2 and Q3. The user's path: parked cores against real machines

`tools/aosp/hotplug-path.sh VARIANT` (live-path.mjs from a fresh Chrome
profile, the snapshot downloaded from R2, Settings stopped and Home pressed
first, the cores parked or brought back by adb, 10 s, then the path: three
taps, the app drawer, Settings, Home, Minesweeper installed from the
catalog and opened, Home), the JIT hint off for every variant (only the
1-core snapshot publishes one). Two rounds, the variants interleaved, the
second round in reverse order, one Chrome at a time under
`flock ~/vm-measure.lock`; prototype build (the clock fix in). The five
actions are press to settled, in seconds; "guest/wall" is guest seconds per
wall second over the path and the install (time runs at the pace of the
running cores in both modes, so it compares across them).

| variant | five actions (sum) | Settings (`am start`) | app opened | install | guest/wall |
|---|---|---|---|---|---|
| 1 core, real (`1c`) | 113.7, 117.3 (106.7 *) | 65.6, 69.4 | 19.0, 21.4 | 25.6, 26.0 | 0.210, 0.198 |
| 4 cores in turns, 1–3 parked (`4c-turns-1on`) | **93.9, 92.5** | 43.5, 49.8 | 20.5, 21.4 | 32.9, 30.4 | 0.238, 0.202 |
| 2 cores in parallel, real (`2c`) | 71.2, 73.1 | 44.2, 44.8 | 13.6, 13.9 | 25.0, 25.6 | 0.235, 0.234 |
| 4 cores in parallel, 1–3 parked then 1 back (`4c-par-2on`) | **73.5, 67.3** | 35.2, 36.1 | 14.8, 16.2 | 24.5, 26.2 | 0.229, 0.242 |
| 4 cores in parallel, real (`4c`) | 55.7 (135.0 †) | 30.9 | 12.7 | 22.9 | 0.239 |
| 4 cores in parallel, 1–3 parked then back (`4c-par-4on`) | **54.1, 53.3** | 30.0, 30.6 | 12.6, 11.1 | 24.0, 24.1 | 0.255, 0.269 |

\* an extra first run before the schedule (an older build of the page's
speed rule, same core count). † the first `4c` run was slow in every step
(guest/wall 0.094, install 60 s) for no reason found in the run itself
(another agent's measurements alternated with these under the lock); the
second matches `4c-par-4on`.

- **Q2: a 4-core machine with cores 1–3 parked, in turns on one thread, is
  as fast as the real one-core machine** (here a little faster: 92–94 s
  against 107–117 s for the five actions, the same app opening, an install
  4–7 s slower; busy MIPS 44.2/38.8 against 41.0/40.1/34.6), and its guest
  time runs at the same pace (0.20–0.24 guest seconds per wall second
  against 0.20–0.21).
- **Without the clock fix** (main's engine with only the `cputurns` knob,
  one run, `base-4c-turns-1on`): guest time ran at 0.089 guest seconds per
  wall second, a quarter of the one-core pace, as the unit test predicts;
  the guest's clock, timeouts, vsync (75 Hz of guest time, about 19 Hz of
  wall time) and every animation were four times slower. The path was in
  fact shorter (75.9 s; install 25.4 s): with a guest clock four times
  slower the guest draws and wakes four times less often for the same
  work, the effect of a guest CPU speed of 4 (ADR 0051). That is a
  question for the automatic speed (whether a slower guest clock is worth
  it on slow hosts, for every core count), not a reason to keep a clock
  that depends on how many cores are parked: with the fix the parked
  machine behaves as the one-core machine, which is the contract here.
- **Q3: with 2 or 4 cores online in parallel and the rest parked, the
  machine is as fast as the real 2- and 4-core ones** (67–74 s against
  71–73 s; 53–54 s against 56 s), and a parked core's Worker costs about
  0.3% of a host thread.
- **The page's own step** (then behind `?hotplug=1`, prototype build, one run each,
  from the same published 4-core snapshot, the page setting the cores
  after adb by itself): `cpus=4` online 0-3 38 s after Start, five actions
  52.8 s (install 23.6 s); `cpus=2` online 0-1, 69.6 s (25.2 s); `cpus=1`
  (in turns, the snapshot's cores 1–3 parked by the page, 51 s after
  Start: the command ran in turns with 4 cores on) 94.0 s (31.8 s). The
  same as the real machines and the hand-parked variants above; a hint
  was saved in all three (135–412 KB).
- The Settings icon tap misses in every run (the drawer's layout on this
  snapshot), so Settings is the intent fallback in all variants; the
  comparisons are like for like.

### Q4. Bringing the cores online after a restore

From the published snapshot on R2 (fresh Chrome profile): the phone is on
the screen 22–25 s after Start (download 14–16 s of it), adb is ready
32–36 s after Start (6–8 s after the phone shows; 11 runs), and one adb
command `su 0 sh -c 'for c in 1 2 3; do echo 1 > …/cpu$c/online; done'`
takes 4.4–5.4 s (the page's adb costs 2.3–3.7 s even for `cat`; the
kernel brings a core up in about 40 ms). So the cores can be online about
37–41 s after Start, 15 s after the visitor first sees the phone. Meanwhile
the visitor has a one-core phone at the speed of a real one-core machine
(Q2), not a slower one. Faster paths, none without a new image: Vetro
cannot do it itself (the guest has to hotplug: a CPU_ON nobody asked for
would start a core Linux does not know about); `vetro-files` (vsock, root,
ADR 0020) has no write that suits sysfs (it writes through a temporary
file and a rename) and would need a new operation; an init trigger on a
property still needs adb to set the property. The cheap step is to fold
the command into the adb setup the page already runs after connecting
(saves one round trip, 2–3 s).

### Q5. The JIT hint

Measured: every path run in turns or with one core saved a hint with the
"app installed" snapshot (409–426 KB), every run with the cores in
parallel saved **none** (0 bytes), parked cores or not. Cause: the page
reads the hint after `stop_parallel`, which switches core 0's JIT back to
turns (`set_parallel(false)`, `set_yields(true)`), and a mode change
forgets every block, the list of compiled regions included; for the same
reason a hint seeded at the restore was wiped as soon as the cores went
parallel. Found on the way: core 0's JIT kept the abort flag that
`request_stop` raises, so after the first parallel stretch the machine's
JIT never ran again in turns (only the interpreter: a recording, a replay
or `cputurns` after parallel). Fixed in the prototype
(`Machine::keep_hot`/`reseed_hot`: the starts compiled before a switch are
kept for the hint and seeded again after it, with the ones seeded at the
restore; a fresh abort flag in turns), tested by
`tests/hot_hint.rs` (both fail without the fix). So the snapshot maker can
save a hint with the cores parked (in turns, or after a parallel stretch),
and the hint seeded at the restore is still there when the cores go
parallel; only core 0 seeds it (the other cores adopt its modules, ADR
0068). In Chrome with the fix: the page saved a 144 KB hint (16,049
starts) with the cores in parallel and 1–3 parked, and the next restore
seeded all of it (`jitHint.from: local`). Whether the hint shortens the
path once the cores are online was not measured here; ADR 0064 measured
it with one core on this VM (Settings −3.4 s, busy MIPS +10%).

### Q6. Android-side risks

- **CPU counts seen by apps.** `possible` is 0-3 whatever is online, so
  `_SC_NPROCESSORS_CONF` is 4 for everyone; Java's
  `Runtime.availableProcessors()` (libcore: `sysconf(_SC_NPROCESSORS_CONF)`
  on Android), ART's parallel GC threads and most native pools that use
  the configured count size for 4 even on a one-core page. That is what
  the published 4-core snapshot already does; on one online core the extra
  threads time-share it. Pools sized from `_SC_NPROCESSORS_ONLN`
  (`std::thread::hardware_concurrency` in libc++, `nproc`) take the value
  at their creation.
- **When to park.** Booting with cores 1–3 parked from the start
  (`maxcpus=1`, also a new boot parameter in the key) makes the snapshot as
  slow to produce as a one-core boot (1709/1679 s to the home screen on
  the VM against 800/816 s with 4) and sizes every pool created from the
  online count for one core, which then stays undersized when the page
  brings 4 online. Parking **just before the save** (after the boot,
  settle, warm-up and app installs with 4 cores online) keeps the pools
  sized for 4, costs nothing at boot and was what Q1–Q3 measured.
  Recommended.
- **Running apps in the demo snapshot** (Minesweeper, Flowit, launcher,
  system UI) were started with 4 online: their thread counts are those of
  a 4-core phone, as on the current 4-core snapshot.
- **cpusets / `cpu.max` / energy model.** The cpuset groups keep `0-3` and
  follow the online mask by themselves (Q1); the image sets no `cpu.max`
  or uclamp per core; the device tree's cpu nodes (QEMU's layout: `psci`
  enable method, one cluster in `cpu-map`) have no `capacity-dmips-mhz`
  and there is no cpufreq, so there is no energy model and EAS stays off;
  the cores are identical (no big.LITTLE). The kernel log of the restored
  sessions has no energy-model or capacity line around the hotplugs (the
  boot's own lines are no longer in its ring buffer). No ANR or crash in
  any run.

## Decision

**Adopted** (the owner, 2026-12-04: one phone made with 4 cores, the extra
ones parked and woken where the host can run them, and `cpus=auto` the
default), on these conditions:

1. The turns clock shares guest time by the cores that are on (done, with
   tests): without it a parked machine in turns runs guest time at a
   quarter of the pace.
2. The cores are parked **just before the save**, after a boot, settle,
   warm-up and app installs with 4 cores online (`prebuilt-chrome.mjs
   --park`), not from the boot.
3. The page brings the cores online (or parks them) after adb connects, in
   the root shell it already opens for the clock, and never on a page that
   is not isolated, an embed, or `cputurns=1` (done; the default).
4. A phone a visitor saved with 1 or 2 cores is found and restored with
   them before anything is downloaded (done).
5. The JIT hint is saved and kept across the parallel switches (done).
6. New `light`, `default`, `phone-light` and demo snapshots made with
   `--cpus=4 --park` and published (revision r2 of the image's release) in
   the rollout order below; the 1- and 2-core snapshots are retired only
   after an explicit decision.
7. The path re-measured from an `r2` snapshot (made parked, so the page
   brings the cores online itself) on the VM and on a hosted runner.

Why: the measurements say the one snapshot loses nothing in any mode (Q2,
Q3), the visitor's phone survives any change of the core count the page
gets, R2 holds one file per profile instead of three, and the hint works
again with several cores. The price: about 15 s after the phone shows
before the extra cores run (Q4), `su` in the image (userdebug, already
needed for the clock and the compaction), and a one-time rule for phones
saved before the change.

## The change

In force (branch `smp/one-phone-default`):

1. **The clock** (`vetro-machine`): `Machine::tcores`, `set_time_cores`,
   `TCOR`; `vetro_time_cores` for the page's automatic speed (to be ABI 23
   ABI 23).
2. **The JIT across switches**: `Machine::keep_hot`/`reseed_hot`, the fresh
   abort flag in `stop_parallel`.
3. **The page** (`web/app/main.mjs`; `?hotplug=0` gives back the machine
   of the form's choice, for measurements): the Android machine has
   `ANDROID_CORES` = 4 cores (`ANDROID_MACHINE.cpus`,
   `web/node/android.mjs`); `online` is the form's choice (`cpus`, default
   `auto`: half the host threads, at most 4; 1 without cross-origin
   isolation, so embeds and Connect's local phone get 1) capped at 4, or 1
   with `cputurns=1`; the threads build only when more than one will be
   online; with one online the cores stay in turns. The Worker, once adb
   connects, runs `coresOnlineCommand(online)` first in the shell it
   already opens for the clock, the time zone and the guest tuning (no
   extra round trip) and reports `stats.coresOnline`. It runs for **every**
   phone of the 4-core machine, whatever its saved state: it brings parked
   cores online and parks the ones beyond what this page runs (today's
   all-on 4-core `light` phone included).
4. **Phones saved before** (`findLegacyPhone`, `vetro_snapshot_config_hash_cpus`):
   if no phone is saved under the 4-core key, the keys the
   same start had with 1 and 2 cores are looked up in OPFS (no network);
   a hit is restored on a machine rebuilt with that core count (and the
   rest of the start as before, `snapshotKey.legacy` says so); otherwise the
   new phone is downloaded. Checked in Chrome: a visit with `cpus=1`
   saved a one-core phone (key `273917ce…`); the next visit of the same
   profile with `cpus=4&hotplug=1` restored it from OPFS in 9.9 s
   (`snapshotKey.legacy` 1, nothing downloaded), a one-core machine
   (`_NPROCESSORS_CONF` 1). A phone saved with 4 cores under the old
   `cpus=4` page is the same key: it is resumed and its cores set by the
   page. Tests: `tests/web/unit.mjs` (ADR 0074 test),
   `smp::tests::config_hash_for_other_core_counts`.
5. **The snapshot maker**: `prebuilt-chrome.mjs --cpus=4 --park` (below).

Also: `cpus=auto` is the form's default (from `web/auto-cores-main`:
`isolation.js` registers the app's coi-serviceworker by default from 4
host threads, never with `embed=1` or for Connect's local phone, with the
one-time `controllerchange` reload); `PREBUILT_CORES` and the
`android-snapshot/<profile>+<N>c` branches are gone (the snapshot job makes
the parked 4-core phone, `--cpus=4 --park`, into a draft release, no longer
a public prerelease: the phones' public home is the image release, ADR
0073); `prebuilt-key.mjs`, `tools/pages/build.sh` and `tests/web/pages.mjs`
compute the 4-core key through `ANDROID_MACHINE`; a parked core's list of
written code pages is a set (each page once, `board::tests::a_parked_consumer_holds_each_dirty_page_once`);
the cold-boot note names the profile when the profile is the cause.

### The two rules for guest time

ADR 0042's review fixes (its second amendment) and this ADR both changed
how instructions become guest time. They hold together:

- **In parallel** (ADR 0042): the clock is divided by all the machine's
  cores (`tcores` = `ncpu` while parallel), and each running core adds its
  steps times `cores / running`, so off and waiting cores cost nothing; core
  0's quantum, the network deadline and the JIT's budget are converted
  with the same share (`core_steps`), and far deadlines saturate.
- **In turns** (this ADR): the clock is divided by the cores that are on
  (`tcores` = cores on), and every instruction adds one.
- **At a switch** the bias is set (as for a change of speed, ADR 0051) so
  that the counter neither jumps nor goes back:
  `parallel::tests::turns_and_parallel_time_rules_meet_without_a_jump`.
  Both sets of tests pass together (vetro-machine: 100 + 8).

### Rollout order

The parked phone has the **same key** as today's all-cores-on 4-core phone
of the same profile: the core count is in the machine's configuration, the
online cores are guest state. So:

1. The new page brings cores online or parks them for any 4-core phone it
   restores (above), so today's all-on `light` 4-core phone (`562c41b8…`)
   keeps working on a page that runs fewer cores (measured: `hp-1`/`hp-2`
   below restored exactly that phone and the page parked 3 or 2 cores).
2. Before the new page is deployed: upload the parked `phone-light`,
   `default` and demo phones (their 4-core keys are not used by anything
   live today).
3. Deploy the new page.
4. Only then overwrite the `light` 4-core phone (`562c41b8…`) with the
   parked one: until the new page is live, `?cpus=4` visitors on the old
   page restore that key and nothing on the old page would wake parked
   cores.
5. The 1- and 2-core phones are retired only after an explicit decision
   (visitors' own saved 1- and 2-core phones keep working from OPFS
   regardless: `findLegacyPhone`).

The new phones, made on the build VM (one at a time, under the measuring
lock; port 8080 for R2's CORS; then `upload-snapshot.sh` as usual for
revision r2 of the image's release):

```sh
M=https://pub-06e88fdd7f374fffb06844d60083f2ae.r2.dev/aosp/android-15.0.0_r36-BP1A.250505.005.D1-fc198d7/manifest.json
for p in light default phone-light; do
  node tools/aosp/prebuilt-chrome.mjs --manifest=$M --profile=$p --cpus=4 --park \
    --settle=600 --warm --port=8080 --out=target/aosp/prebuilt-r2/$p
done
node tools/aosp/prebuilt-chrome.mjs --manifest=$M --profile=phone-light --cpus=4 --park \
  --app=minesweeper,flowit --settle=600 --warm --port=8080 --out=target/aosp/prebuilt-r2/demo
```

Each writes `<key>.snap`, `.json` and `.jit` under the 4-core key (the
same key for every visitor); the run fails if a core is
still online after the park or the hint is empty.

## Consequences

- One snapshot per profile (about 0.7 GB each), one cold boot per profile
  to make it (the 4-core boot, the fastest).
- The snapshot key of Android phones no longer depends on the host: the
  same phone in every isolation state, embeds included.
- A machine in turns with parked cores carries the `TCOR` section; the
  snapshot format number does not change (old readers refuse such a file,
  as they would any snapshot of a newer machine).
- Hosts that cannot run cores in parallel get exactly a one-core phone;
  hosts that can get 2 or 4 after adb connects; a phone saved with more
  cores online than the next page runs starts in turns with them until
  adb parks them (seconds).
- Phones saved with 1 or 2 cores before the switch keep that core count
  until the visitor resets them.

## Amendment (2026-12-04): the demo phone at the launcher, and the hint

- **The live demo showed Flowit for seconds before Home.** The demo phone was
  saved with Flowit in front (as the 1-core one was) and the page pressed
  Home at the restore; on the 4-core phone the guest catches up longer after
  the restore and the press could arrive late or be lost (the live page: 4
  to 7 s on a fast Mac, never Home on the owner's computer). Now the demo
  phone is saved with the **launcher in front** and every app running
  behind it (`prebuilt-chrome.mjs` presses Home after the apps, checks the
  launcher is the top resumed activity and the apps' processes, and refuses
  otherwise; the info file has `meta.front` 'launcher', `meta.apps`, no
  `meta.app`). The page presses Home only for phones saved with an app in
  front (older demo phones, a visitor's), and once adb answers, on every
  `demo=1` start without an app, presses it again if the launcher is not
  the focus (`homeAgain`). `app=<id>` brings that app forward from Recents
  as before. `check-phones.mjs` checks the demo phone as `/live/` starts it
  (launcher at the restore with no press, at adb and 30 s later) and as
  `embed=1&app=<id>` (that app in front).
- **The published JIT hint was never fetched**: `wantsPrebuiltHint` kept
  "one core", and the single phone's machine has 4. It now asks for it for
  the 4-core machine's phone with any number of cores online;
  `check-phones.mjs` fails a run that seeds nothing for a phone with a `.jit`.
