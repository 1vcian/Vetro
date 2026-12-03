# ADR 0066 — The image's native code for plain ARMv8.0-A

- Status: accepted (M7, 2026-12-02; image fc198d7 published on R2 and made
  the default on 2026-12-03, replacing f08b79e, the owner's decision). Amends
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
Build fc198d7 on the build VM (8 vCPUs): 410 min, every C/C++ module and
the dexpreopt redone. Artifacts (not uploaded): `super.img` 1,542,491,212
bytes (f08b79e: 1,557,220,456), `vendor/build.prop`:
`dalvik.vm.isa.arm64.variant=generic`, `ro.bionic.cpu_variant=generic`.

A CPU without crypto, under QEMU. QEMU 10 has no switch for AES/SHA on
AArch64, but TCG decodes AES/SHA/PMULL only when ID_AA64ISAR0 says they
exist. A local QEMU build whose cortex-a53 reports ID_AA64ISAR0 = 0x00010000
(CRC32 only) is the Pi 4's instruction set: in the guest `/proc/cpuinfo`
says `fp asimd evtstrm crc32 cpuid`, and one-instruction static probes run
with adb exit with SIGILL for `aese`, `sha256h` and `pmull`, normally for
`crc32x`.
- Published image f08b79e: `InitFatalReboot: signal 4`,
  `#00 pc 00000000003ccc94 /init`, 7 s into the boot, exactly the Pi's log.
  (On the stock QEMU, under the same load, it goes past KeyMint to zygote.)
- New image: `sys.boot_completed` at 811 s, the launcher focused at
  1029 s (wall, one emulated vCPU, VM otherwise idle), no SIGILL in the
  console or logcat, no tombstone. On the stock QEMU (crypto present,
  `aes pmull sha1 sha2` in `/proc/cpuinfo`): 813 s and 1016 s.

Static scan (`tools/aosp/remote/isa-scan.py`: every AArch64 ELF in super's
partitions, APEX payloads, APK libraries and the init_boot and vendor_boot
ramdisks, 2,775 files, disassembled for ARMv8.0 + CRC32 + FP/SIMD only).
Old and new both have 831 files with instructions beyond that level:

| | f08b79e | fc198d7 |
|---|---|---|
| AES, SHA1/SHA2, PMULL 64-bit | 26,260 | 26,196 |
| LSE atomics | 5,046 | 5,046 |
| other (SHA512, SVE, dot product, i8mm, MTE, MOPS) | 26,208 | 26,132 |

The hardware routines stay in the binaries; what changed is how they are
reached. Only three files changed counts: `libtextclassifier.so` lost its
64 AES instructions (code clang emitted because `-mcpu=cortex-a53` allowed
it, so unguarded before), `libvpx.so` and `libcodec2_soft_av1enc.so` a few
dot-product/SVE words. In the new image, with the build's unstripped
symbols (703 of the 831 files), every function holding a crypto
instruction belongs to a family that checks the HWCAPs first:
- BoringSSL (`aes_hw_*`, `aes_gcm_{enc,dec}_kernel`, `gcm_*_v8`,
  `sha{1,256}_block_data_order_hw`): `CRYPTO_is_ARMv8_*_capable()` reads
  `OPENSSL_armcap_P`, set from `getauxval(AT_HWCAP)`. In the binary: the new
  first-stage `/init`'s `SHA256_Update` runs
  `CRYPTO_once(OPENSSL_cpuid_setup)`, tests bit 4 (ARMV8_SHA256) with
  `tbnz` and calls `sha256_block_data_order_nohw` otherwise; the old
  `/init` calls the `_hw` routine directly at all 4 call sites.
- zlib's PMULL CRC (`pmull_01/hi/lo`, `crc32_combine_op`,
  `armv8_crc32_pmull_little`): `arm_cpu_enable_pmull`, 0 by default on
  Linux, set from `getauxval(AT_HWCAP) & HWCAP_PMULL`.
- The LZMA SDK in `liblzma` (`AesCbc_*_HW`, `Sha256_UpdateBlocks_HW`):
  `CPU_IsSupported_*` = `getauxval(AT_HWCAP) & HWCAP_*`.
- ring in `libnetd_resolv` (`ring_core_android_platform_*`,
  `sha256_block_armv8`): its own `getauxval(AT_HWCAP)` detection (Rust,
  unchanged by the CPU variant).

Without symbols remain the prebuilt WebView and microG libraries
(Chromium/BoringSSL builds, the same bytes in both images), the prebuilt
VNDK v30–v34 APEXes (not loaded by a v35 vendor) and the vendor ramdisk's
recovery and fastbootd binaries (same sources and flags, not run in a
normal boot). LSE and the other extensions are the same counts as before
and already ran on CPUs without them (Vetro's Cortex-A53 and QEMU's
cortex-a53): outline atomics (`__aarch64_*` behind
`__aarch64_have_lse_atomics`), bionic's ifuncs, and the run-time dispatched
kernels of libvpx, libaom, dav1d and XNNPACK.

Speed in the browser: `tests/web/android-chrome.mjs` (cold boot in headless
Chrome on the build VM, the app's default light profile, a fresh profile
each, images served locally), old and new interleaved (old-new, new-old,
old-new), 3 runs each, VM otherwise idle. Wall and guest seconds; install
and open of the test APK after the second start from the OPFS snapshot.

| | f08b79e (runs) | median | fc198d7 (runs) | median |
|---|---|---|---|---|
| boot_completed, wall s | 1030 / 924 / 942 | 942 | 945 / 1018 / 947 | 947 |
| boot_completed, guest s | 313.5 / 313.3 / 314.4 | 313.5 | 311.2 / 313.3 / 312.6 | 312.6 |
| home screen, wall s | 1946 / 1717 / 1575 | 1717 | 1588 / 1695 / 1684 | 1684 |
| home screen, guest s | 499 / 497 / 461 | 497 | 458 / 474 / 479 | 474 |
| restore (second start), s | 7.4 / 7.7 / 7.6 | 7.6 | 7.1 / 7.2 / 7.3 | 7.2 |
| adb after the restore, s | 28.0 / 27.5 / 25.8 | 27.5 | 27.0 / 24.3 / 24.2 | 24.3 |
| APK install + open, s | 179 / 147 / 130 | 147 | 151 / 150 / 118 | 150 |
| guest instructions at adb ready (G) | 53.3 / 52.9 / 49.1 | 52.9 | 49.3 / 50.4 / 52.1 | 50.4 |

No difference beyond the spread: every row's ranges overlap, the medians
move by less than a run-to-run difference, in both directions. The page's
last MIPS reading (a short window, 14.9–33.0) is too noisy to compare.
Losing `-mcpu=cortex-a53`'s tuning and adding the HWCAP checks costs
nothing measurable on Vetro.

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
