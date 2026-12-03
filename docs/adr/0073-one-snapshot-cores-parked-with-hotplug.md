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

FINAL

## Consequences

CONSEQUENCES
