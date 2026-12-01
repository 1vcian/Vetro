# ADR 0058 — Oldest QEMU accepted as the oracle

- Status: accepted (M10, 2026-12-01).

## Context
The build VM (Ubuntu 22.04) has two QEMUs: the oracle built from source,
10.0 in `~/qemu/bin`, which `tools/remote/test.sh` puts first in `PATH` and in
`VETRO_QEMU_AARCH64` / `VETRO_QEMU_SYSTEM_AARCH64`, and the distribution's
6.2 in `/usr/bin`. A command started on the VM without `test.sh` (a direct
`ssh`, a detached script) picks up 6.2. That is how three tests "failed on the
VM but not in CI" on 2026-12-01 (`docs/progress/M10.md`); all three pass on
the VM with 10.0 and in CI with 8.2 (Ubuntu 24.04's `qemu-user` and
`qemu-system-arm`), and all three fail with 6.2:

- `vetro-isa-tests --test exclusive`: `ldxr_unaligned_is_sigbus` and
  `ldar_unaligned_is_sigbus`. On ARMv8.0 (ADR 0005, no FEAT_LSE2), exclusive
  and acquire/release accesses to an address not aligned to their size take
  an alignment fault whatever SCTLR_ELx.A says, and Linux delivers SIGBUS
  (BUS_ADRALN). Vetro and QEMU 8.2/10.0 with `-cpu cortex-a53` give SIGBUS;
  QEMU 6.2 user mode runs the access and the program exits normally.
- `vetro-boot-tests --test qemu`: under 6.2 the guest self-test reports
  `DRM: modo preferito 1280x800` as an error (6.2's virtio-gpu prefers
  1024x768).
- `vetro-boot-tests --test android`: 6.2's `virt` machine has PSCI 0.2
  (no SMCCC line) and 224 GICv3 SPIs, against 1.1 and 256 in 8.2/10.0 and
  in Vetro, and no `random: crng init done` line.

None is a Vetro fidelity bug. The tests' only defect was trusting whatever
QEMU they found.

Related, also not a Vetro bug: with `VETRO_QEMU_CPU=max` QEMU 10.0 implements
FEAT_LSE2, under which a misaligned LDXR inside a 16-byte quantity does not
fault, and its LDAR ignores SCTLR_ELx.nAA (a `TODO` in
`target/arm/tcg/translate-a64.c`), so both tests disagree too. That is a
different architecture from the one Vetro declares; `VETRO_QEMU_CPU` stays an
experiment knob (ADR 0005).

## Decision
- The oldest accepted oracle is **QEMU 8.2**, the release CI runs
  (`vetro_diff::qemu::MIN_VERSION`, twin `vetro_boot_tests::QEMU_MIN_VERSION`;
  the boot test crate also builds for wasm32 and can't depend on vetro-diff).
- The harnesses read `--version` of the oracle they found. An older one is
  treated like a missing one: the test is skipped with the reason, or fails
  with it when `VETRO_REQUIRE_ORACLE=1` / `VETRO_REQUIRE_SYSTEM_ORACLE=1`. It is
  never used as the reference.
- A version that can't be read is accepted, and the Docker wrappers of
  macOS aren't probed (that would start a container); their image is pinned
  (Debian trixie, QEMU 10.0).
- The expected values stay architectural: the unaligned exclusive and
  acquire tests keep demanding SIGBUS.

## Consequences
A stale or distribution QEMU can no longer produce false divergences or
false "Vetro is wrong" reports; it shows up as a skip, or a failure naming
the version, before any comparison. Raising the minimum (e.g. when CI moves
to a newer Ubuntu) is a one-constant change in two places.
