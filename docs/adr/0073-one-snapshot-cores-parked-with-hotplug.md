# ADR 0073 — One ready-made snapshot for every core count: the extra cores parked with CPU hotplug

- Status: proposed (M4, 2026-12-03; branch `smp/one-snapshot`). Would amend
  ADR 0042 (the core count no longer in the Android machine's key), 0031 and
  0052 (one ready-made snapshot per profile), 0064 (the JIT hint made with
  the cores parked). Measurements below and in `docs/progress/M4.md`.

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

### The parked cores cost guest time in turns (fixed in the prototype)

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
  restores one and continues identically. In Chrome: SAVE-RESTORE

MEASUREMENTS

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
0068). HINT-MEASURE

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

## Decision (proposed)

MEASUREMENTS-DECISION

## The final change, if adopted

Nothing of this is on main; the prototype (this branch) only adds the
clock fix, the knobs and the tools. Adopting it would change:

1. **The Android machine always has 4 cores** (`ANDROID_MACHINE.cpus = 4`,
   `web/node/android.mjs`), whatever the host: the key (`androidKeyParts`,
   the configuration hash with `cpus 4`) is the same for every visitor and
   every isolation state. `PREBUILT_CORES` (branch `web/auto-cores-main`)
   is not needed: `light`, `default`, `phone-light` and the demo phone get
   one snapshot each; the 1- and 2-core ones on R2 can go when no page
   asks for them (after the change below for existing visitors).
   `tools/aosp/prebuilt-key.mjs`, `tests/web/pages.mjs` and the site's
   `android-prebuilt.json` follow the constant.
2. **The snapshot maker** (`prebuilt-chrome.mjs`, the `android-snapshot`
   job): boots with 4 cores in parallel (2.1x faster than one to the home
   screen on 8 threads, ADR 0042's amendment), settles, warms up and
   installs the demo apps with 4 cores; then **parks cores 1–3** (`su 0`
   and the sysfs writes, the cpuset check below), lets the guest settle
   for a minute on one core, compacts and saves. The save stops the
   parallel cores (it always did), so the snapshot is taken in turns with
   one core on and carries `TCOR` = 1; the JIT hint is the one core's.
3. **The page at start-up**: the machine is created with 4 cores, restored
   from the one snapshot, and runs
   - not isolated (or `cputurns=1`): in turns, cores 1–3 stay parked: the
     guest is a one-core phone (Q2);
   - isolated: the core Workers start as today (parked ones sleep on their
     condition variable, Q1), and once adb is connected the page brings
     `autoCpus() - 1` cores online with one adb command (`su 0 sh -c 'echo
     1 > …/cpuN/online'`), folded into the adb setup it already runs
     (`adbSetupCommands`), not as an extra round trip. The visitor uses the
     phone on one core until then (Q4).
   The automatic speed divides by the cores that share guest time
   (`vetro_time_cores`, ABI 23 then).
4. **Before a save the page does not need to park anything.** A visitor's
   saved phone keeps the cores that were online; at the next start the
   page brings the online set to what this host can run: more cores
   online with the same adb command, fewer with the same command writing
   0. A page that is not isolated restoring a phone saved with 4 online
   runs it in turns until adb parks cores 1–3 (seconds: about half the
   one-core speed meanwhile, ADR 0042's amendment on cores in turns).
5. **Existing visitors' phones** (saved under the 1- or 2-core key): the
   Worker computes the legacy key (the same parts with the configuration
   hash of a machine of the old core count; vetro-wasm needs an export for
   the hash of a given core count, or a throwaway machine) and, if a phone
   is saved under it, restores it with that core count, as today: their
   phone is never lost. A one-core phone cannot become a four-core one (the
   device tree is fixed at boot), so it stays a one-core phone until the
   visitor resets it; new phones are four-core. The page can say so in the
   phone menu ("this phone was made with 1 core").
6. **Specs and ADRs**: `docs/specs/snapshot.md` (`TCOR`, done here),
   `platform.md` (the timer), `wasm.md` (`vetro_time_cores`), ADR 0042 and
   0031/0052 amended, `docs/user/` (cores are brought online after start).

## Consequences

CONSEQUENCES
