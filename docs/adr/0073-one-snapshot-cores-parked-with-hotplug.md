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

MEASUREMENTS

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
