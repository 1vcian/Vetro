# ADR 0066 — The image's native code for plain ARMv8.0-A

- Status: proposed (M7, 2026-12-02), on branch `aosp/armv8-generic`; the
  image is built and measured, not uploaded (the owner decides). Amends
  ADR 0005 for the AOSP image's compile target only: Vetro's emulated CPU
  and the QEMU oracle stay a Cortex-A53 with crypto. Details:
  `docs/specs/guest-image.md`, "Checked invariants".

## Context
ADR 0005 made Vetro's CPU a Cortex-A53: ARMv8.0 + CRC32 + AdvSIMD/FP +
AES/SHA1/SHA2/PMULL. The AOSP image (ADR 0022) inherits Cuttlefish's
`vsoc_arm64_only` board: `TARGET_ARCH_VARIANT := armv8-a`,
`TARGET_CPU_VARIANT := cortex-a53`. Soong turns the CPU variant into clang's
`-mcpu=cortex-a53` (`build/soong/cc/config/arm64_device.go`), and for clang
that CPU has the crypto extension: `__ARM_FEATURE_AES`, `__ARM_FEATURE_SHA2`,
`__ARM_FEATURE_CRYPTO` and `__ARM_FEATURE_CRC32` are defined. Code that
dispatches on those macros then uses the instructions without asking the
CPU. BoringSSL is the main case: `CRYPTO_is_ARMv8_AES_capable()` and
`CRYPTO_is_ARMv8_SHA256_capable()` return a constant 1, so its
`*_hw` routines are called unconditionally. Zlib's PMULL CRC does the same.

On 2026-12-02 Vetro Connect 0.1.1-rc.1 started the image under QEMU + KVM
on the owner's Raspberry Pi 4 (Cortex-A72; `/proc/cpuinfo`: `fp asimd
evtstrm crc32 cpuid`, no `aes pmull sha1 sha2`): Android rebooted in a loop,
`init: InitFatalReboot: signal 4` (SIGILL). Under KVM the guest runs on the
host's real CPU, so there is no way around it in Connect: the image must not
need what the host lacks. The first frame of that backtrace (`pc
0x3ccc94 /init`) is libunwindstack's own register capture in
`InitFatalReboot`, not the faulting instruction; the published image's
first-stage `/init` (statically linked) holds BoringSSL's
`sha256_block_data_order_hw` and zlib's `armv8_crc32_pmull_little`.

One image serves everyone (the browser, Connect on every host): no second
image variant.

## Decision
`guest/aosp/device/vetro/vetro_arm64/BoardConfig.mk` sets
`TARGET_CPU_VARIANT := generic` after Cuttlefish's board. With the
inherited `TARGET_ARCH_VARIANT := armv8-a` this is AOSP's own GSI target
(`build/make/target/board/generic_arm64`): Soong maps "generic" to no CPU
flag (`build/soong/android/arch.go`), so clang gets only `-march=armv8-a`
and none of the feature macros above (checked with the tree's clang
r536225). BoringSSL, zlib and the rest then read the HWCAPs
(`getauxval(AT_HWCAP)`) at run time and use AES/SHA/PMULL/CRC32 only where
the CPU has them: on Vetro and on hosts with crypto they still do.

The other consequences of "generic", checked in the tree:
- **ART.** `dalvik.vm.isa.arm64.variant` becomes `generic` (from
  `TARGET_CPU_VARIANT_RUNTIME`, which defaults to the CPU variant), and the
  build's dex2oat uses it too. For ART "generic" is exactly the cortex-a53
  feature set (`art/runtime/arch/arm64/instruction_set_features_arm64.cc`):
  CRC32 and the A53 erratum workarounds, no LSE, FP16, dot product or SVE.
  So ART's JIT and AOT code are unchanged; they never emitted AES/SHA.
  `ro.bionic.cpu_variant` becomes `generic` too (bionic on arm64 picks its
  string routines with ifuncs on the HWCAPs, not with this property).
  `tools/aosp/fetch.sh` now checks both properties are `generic`.
- **Rust** gets no CPU flag from Soong on arm64 in either case
  (`build/soong/rust/config/arm64_device.go`): unchanged.
- **Linker.** `-Wl,--fix-cortex-a53-843419` is added by Soong only for
  named CPU variants, so it goes away. The erratum is in early Cortex-A53
  silicon; Vetro's CPU and QEMU do not model errata, and a Cortex-A72 (the
  Pi 4) does not have it.
- **Tuning.** Without `-mcpu` clang schedules for a generic core instead of
  the in-order A53. The browser measurements below say what that costs on
  Vetro.

Not changed: Vetro's emulated CPU, its ID registers and the oracle's
`-cpu cortex-a53` (ADR 0005); the prebuilt GKI kernel (it uses its own
run-time feature detection; crypto modules refuse to load without the
feature); the 64-bit-only ABI.

## Verification
So far (2026-12-02, build fc198d7 still running on the VM):
- A QEMU 10 build whose cortex-a53 reports ID_AA64ISAR0 = 0x00010000 (CRC32
  only; TCG then treats AES/SHA/PMULL as UNDEFINED) reproduces the Pi:
  the published image f08b79e stops in first-stage init with
  `InitFatalReboot: signal 4`, `#00 pc 00000000003ccc94 /init`, 7 s into
  the boot. The same image on the stock QEMU, under the same load, goes past
  KeyMint and starts zygote.
- `tools/aosp/remote/isa-scan.py` on f08b79e: 831 native files with
  instructions beyond ARMv8.0 + CRC32 (26,260 crypto, 5,046 LSE, 26,208
  other: SVE, dot product, i8mm, MTE, MOPS kernels).
Missing: the new image's scan, its boots (stock and no-crypto QEMU, Vetro in
Chrome) and the browser speed comparison.

## Consequences
- The image boots on ARMv8.0 hosts without the crypto extension (Raspberry
  Pi 4 under KVM, through Vetro Connect).
- On Vetro and on hosts with crypto the run-time checks select the same
  hardware routines as before; the cost is one load and branch per call
  (BoringSSL's `OPENSSL_armcap_P`).
- A later change to the board's CPU variant must keep the variant free of
  crypto (or of anything a supported host lacks); `fetch.sh` fails on any
  ART or bionic variant other than `generic`, and
  `tools/aosp/remote/isa-scan.py` lists what remains.
- The embedded-phone image (ADR 0054, branch `aosp/embed-image`) shares the
  board and gets the change when it is rebased on this.
