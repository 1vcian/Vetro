# What is verified, and what is not

The project's rule is "fidelity before speed". This page lists what each
layer is checked against today, and where nothing checks it yet.

The counts are those the repository records. Each `#[test]` function may
cover many instructions or cases. The main oracle is QEMU: 8.2 at the oldest,
which is what CI runs ([ADR 0058](adr/0058-oldest-qemu-oracle.md)).

| Layer | What checks it | Against what | Status |
|---|---|---|---|
| CPU instructions | `tests/isa/tests/*.rs` (124 test functions); 250 random programs per run by default (`tests/diff/tests/random.rs` line 8; 200 was the M1 exit); RISU traces (`tests/linux/tests/risu.rs`); interpreter-to-JIT parity: 400 random system-mode cases (`crates/vetro-jit-native/tests/sys_parity.rs` line 665), random user and SIMD programs (`parity.rs`), FP special values (`fp_limits.rs`) | QEMU user mode (`-cpu cortex-a53`); the interpreter for the JIT | Covered for ARMv8.0-A; CONSTRAINED UNPREDICTABLE cases are excluded from the random programs (`tests/diff/src/random.rs` line 12) |
| MMU and TLB | `crates/vetro-mmu/src/tests.rs` (40 tests, TLBI by VA and ASID); TLBI and context switches in `sys_parity.rs` (lines 1050, 1248, 1400, 1780); bare-metal probe (`tests/isa/tests/system_probe.rs`, 608 output lines) | QEMU system mode 10.0.13 for the probe; the interpreter for the JIT | Covered |
| Exceptions | `tests/isa/tests/system.rs` (13 tests: SIGILL, SIGTRAP, SIGBUS cases); exception syndromes at EL1 and from EL0 in the probe | QEMU user and system mode | Covered for the cases listed |
| Exclusives and atomics | `tests/isa/tests/exclusive.rs` (10 tests); LSE is undefined, as on ARMv8.0 (`system.rs` line 149) | QEMU user mode | Partial: store-exclusive is a compare-and-exchange against the loaded value, so ABA is accepted (as in QEMU) |
| Memory ordering across cores | `crates/vetro-machine/tests/litmus.rs` (SB+dmbs, MP+dmbs, MP+rel+acq, an exclusive counter) with the interpreter and the JIT; the same in V8 (`tests/web/litmus.mjs`) | The forbidden outcomes of the Arm memory model | Partial: four litmus shapes only; no cross-core self-modifying-code test |
| Interrupts and timers | Unit tests (`crates/vetro-platform/src/gic.rs` 17, `timer.rs` 6); kernel boot and kselftests below | QEMU system mode, through the guest's logs | Partial: no targeted interrupt or timer tests against an oracle |
| Devices | `tests/boot/tests/devices.rs` (virtio-gpu pixels, input, vsock with the host on the other side); kernel boot with the virtio devices (`tests/boot/tests/qemu.rs`) | Host-side expected values; QEMU system mode for the boot log | Partial; no fuzzing |
| Linux | 355 LTP tests (`tests/linux/tests/ltp.rs`, `docs/PLAN.md` line 156); 95 kselftests (`tests/boot/tests/kselftest.rs`, PLAN line 157), also with the JIT, byte-identical log | QEMU user mode for LTP; QEMU system mode for kselftests | Covered for the selection |
| Apps | Android runs in Chrome (`tests/web/android*.mjs`, nightly): home screen, adb install, an app that opens and reacts to touch | Nothing: functional checks | Not covered by an oracle |
| Graphics | `node tests/web/gl.mjs`: synthetic GLES and GLES1 scenes, and a scene across a snapshot; `cargo test -p vetro-gfxstream` | Exact expected images on Chrome's SwiftShader WebGL2 | Partial: synthetic scenes only |
| Record and replay | `crates/vetro-machine/src/machine/record.rs` tests; `record_and_replay_two_cores` (`machine/smp.rs` line 331); `tests/boot/tests/replay.rs`; `tests/web/replay.mjs` | The recording's own fingerprints (instructions, CPU, MMU, devices, RAM, console) | Partial: single core or cores in turns only; GPU readbacks are not recorded |
| Snapshots | `crates/vetro-snapshot` tests; an old-file fixture (`crates/vetro-machine/tests/restore_old_file.rs`); `tests/web/snapshot.mjs` | Byte-identical re-save | Partial: the fixture is of the current format; other formats are rejected, not migrated |
| Real hardware | 21 LTP tests where QEMU departs from Linux (`tools/ltp/qemu-divergent.txt`) run natively on CI's arm64 runners ([ADR 0010](adr/0010-native-oracle-and-virtual-time-for-m2.md)) | A real aarch64 Linux host | Not covered beyond those 21 tests; no comparison with KVM or HVF |
