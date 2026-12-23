# Architecture decision records

An ADR records one decision that is not obvious: the context and what was
measured, the decision, and its consequences, so that it is not reopened
without new facts. CLAUDE.md asks for one before any change to an
interface in `docs/specs/`.

## Writing one

- The next free number, `NNNN-short-title.md`; the first line
  `# ADR NNNN — Title`, then a `- Status:` line, then `## Context`,
  `## Decision`, `## Consequences` (more sections when useful).
- Status, one of:
  - **accepted**: in force;
  - **superseded by NNNN** / **superseded in part by NNNN**: replaced, wholly
    or in part (the newer ADR says what it replaces, the older one says by
    what);
  - **rejected**: tried or measured, not taken;
  - **record**: a measurement or investigation kept for reference, with no
    change taken;
  - **proposed**: written, not yet decided (usually on its own branch).
- Code of an experiment that is not taken stays reachable: in main's
  history (committed, then reverted) or under a tag `archive/<name>`.
- Add the ADR to the table below.

## Index

| ADR | Title | Status | Milestone, date |
|---|---|---|---|
| [0001](0001-rust-workspace-and-layout.md) | Rust workspace and repository layout | accepted | M0, 2026-09-24 |
| [0002](0002-pinned-nightly-toolchain.md) | Pinned Rust nightly toolchain | accepted | M0, 2026-09-24 |
| [0003](0003-qemu-oracle.md) | QEMU oracle and test ELFs generated in Rust | accepted | M0, 2026-09-24 |
| [0004](0004-noncommercial-license.md) | PolyForm Noncommercial 1.0.0 license | superseded by 0055 | 2026-09-24 |
| [0005](0005-armv8.0-architecture-level.md) | Starting architecture level: ARMv8.0-A (Cortex-A53) | accepted | M1, 2026-09-24 |
| [0006](0006-random-generator-and-risu.md) | Random programs for M1 generated in Rust; RISU from M2 | accepted | M1, 2026-09-24 |
| [0007](0007-network-stack-without-smoltcp.md) | Host-side network stack written in-house; smoltcp only in tests | accepted | M3, 2026-09-24 |
| [0008](0008-guest-kernel-and-direct-boot.md) | M3 guest kernel and direct boot protocol | accepted | M3, 2026-09-24 |
| [0009](0009-cpu-system-mode.md) | CPU system mode: EL1 state in the CPU, MMU and platform behind traits | accepted | M3, 2026-09-25 |
| [0010](0010-native-oracle-and-virtual-time-for-m2.md) | M2 LTP: oracle environment, native oracle where QEMU is wrong, virtual time | accepted | M2, 2026-09-25 |
| [0011](0011-vetro-machine-crate.md) | `vetro-machine`: the complete machine in a crate of its own | accepted | M3, 2026-09-25 |
| [0012](0012-jit-to-wasm.md) | Block JIT to WebAssembly (M4) | accepted | M4, 2026-09-25 |
| [0013](0013-jit-in-system-mode.md) | JIT in system mode: blocks per physical page, chaining, software TLB | accepted | M4, 2026-09-25 |
| [0014](0014-disk-from-the-browser-and-stopped-time.md) | Disks with data from the browser: `Stop::Blocked` and stopped guest time | accepted | M5, 2026-09-25 |
| [0015](0015-snapshot.md) | Machine snapshot: format, contents, determinism | accepted | M6, 2026-09-26 |
| [0016](0016-network-analysis-pcap-har.md) | Network analysis: capture point, pcapng, HTTP and HAR | accepted | M7, 2026-09-25 |
| [0017](0017-persistent-overlay-and-snapshot-cache.md) | Persistent copy-on-write overlay and snapshot cache in the browser | accepted | M6, 2026-09-26 |
| [0018](0018-bootloader-android.md) | Vetro's Android bootloader: boot.img, vendor_boot, init_boot, bootconfig | accepted | M5, 2026-09-25 |
| [0019](0019-record-and-replay.md) | Machine record & replay: one entry point, one log, jumping to an instruction | accepted | M10, 2026-09-26 |
| [0020](0020-file-manager.md) | File manager: Vetro daemon in the guest over virtio-vsock | accepted | M8, 2026-09-26 |
| [0021](0021-sqlite-and-preferences-editing.md) | Editing SQLite databases and SharedPreferences from the file manager | accepted | M8, 2026-09-26 |
| [0022](0022-vetro-aosp-image.md) | Vetro's AOSP 15 image: vetro_arm64 device derived from Cuttlefish | accepted | M5, 2026-09-26 |
| [0023](0023-inspector-timeline-and-replay-in-the-browser.md) | Network inspector, input→effects timeline and record & replay in the browser | accepted | M7, 2026-09-26 |
| [0024](0024-region-jit-and-performance.md) | Region JIT: compact code, lazy flags, SIMD, shared runtime | accepted | M4, 2026-09-26 |
| [0025](0025-change-based-ci.md) | Selective CI based on changed files | accepted | 2026-09-26 |
| [0026](0026-jit-fp-simd-clock-and-user-mode.md) | JIT: FP/SIMD in regions, clock, chaining in user mode | accepted | M4, 2026-09-26 |
| [0027](0027-introspection-from-outside.md) | Guest introspection from outside: kernel profile, hooks in the machine | accepted | M7–M9, 2026-09-26 |
| [0028](0028-android-in-the-browser.md) | Vetro's AOSP image in the browser: memory, disk, adb, snapshots | accepted | M5, 2026-09-26 |
| [0029](0029-tls-hooks-and-binder-decoder.md) | TLS hooks (M7) and Binder decoder (M8) from outside | accepted | M7–M8, 2026-09-26 |
| [0030](0030-development-ca-trademarks-and-image-build.md) | Development CA in the trust store, trademarks and a lighter AOSP image build | accepted | M5/M7, 2026-09-26 |
| [0031](0031-prebuilt-android-snapshot.md) | Prebuilt Android snapshot, smaller snapshots, Android in nightly CI | accepted | M5/M6, 2026-09-27 |
| [0032](0032-bgra-scanout-and-first-boot.md) | BGRA scanout in the composer and a lighter first boot of the AOSP image | accepted | M5/M6, 2026-09-27 |
| [0033](0033-app-catalog.md) | App catalog: suggested apps installed from the page | accepted | M6, 2026-09-27 |
| [0034](0034-public-repository-licence-and-boundary.md) | Licence of the public repository and the open/closed boundary | superseded in part by 0055 | 2026-09-27 |
| [0035](0035-device-profiles.md) | Device profiles without an AOSP rebuild | accepted | M10, 2026-09-27 |
| [0036](0036-jit-regime-contexts-and-android-profile.md) | JIT: contexts per table base, TLBI by VA, the Android workload | accepted | M4, 2026-09-27 |
| [0037](0037-accelerated-guest-graphics.md) | Accelerated guest graphics: gfxstream GLES over virtio-gpu 3D, executed by WebGL2 | accepted | M5, 2026-09-27 |
| [0038](0038-multicore-host-and-background-jit-compilation.md) | More than one host core: the design, and JIT compilation in a Worker | superseded in part by 0042 and 0063 | M4, 2026-09-27 |
| [0039](0039-responsive-input-and-lighter-graphics.md) | Responsive input and lighter graphics for Android in the app | accepted | M5/M6, 2026-09-27 |
| [0040](0040-idle-guest.md) | An idle guest on the home screen | accepted | M5/M6, 2026-09-30 |
| [0041](0041-jit-hot-paths-for-android.md) | JIT hot paths for Android: crypto, uaccess, regime switches, eviction | accepted | M4, 2026-09-30 |
| [0042](0042-multi-core-guest.md) | Multi-core guest: deterministic cores in turns, parallel cores in Workers | accepted | M4, 2026-10-02 |
| [0043](0043-slim-image.md) | A slim image | accepted | M5/M6, 2026-10-02 |
| [0044](0044-disk-prefetch-list.md) | Disk prefetch list, parallel block fetches, a warmed prebuilt snapshot | accepted | M5/M6, 2026-10-02 |
| [0045](0045-swiftshader-fp-fast-paths.md) | SwiftShader's FP/SIMD in regions: FPCR modes, half precision, exact IXC | accepted | M4, 2026-10-02 |
| [0046](0046-deferred-snapshots.md) | Deferred snapshots: copy on the machine's thread, compress in a saver Worker | accepted | M6, 2026-10-02 |
| [0047](0047-gfxstream-default.md) | The browser's GPU draws Android's UI: gfxstream on WebGL2 by default | accepted | M5, 2026-10-02 |
| [0048](0048-network-gateway.md) | Network gateway: real internet for the guest, with safeguards | accepted; superseded in part by 0065 | M7, 2026-10-02 |
| [0049](0049-region-chaining.md) | Region chaining: tail calls between regions, the dispatcher only on a miss | accepted | M4, 2026-11-15 |
| [0050](0050-local-gateway-python.md) | The network gateway on the user's own computer, in Python | accepted | M7, 2026-11-15 |
| [0051](0051-guest-cpu-speed.md) | Guest CPU speed: more than 100 M instructions per second of guest time | accepted | M4, 2026-11-16 |
| [0052](0052-embedded-phone.md) | Embedded phones: one app's live demo on another site | accepted | M10, 2026-11-30 |
| [0053](0053-opengl-es1-emulation.md) | OpenGL ES 1 on the accelerated path | accepted | M10, 2026-11-30 |
| 0054 | An image for embedded phones | proposed, on branch `aosp/embed-image` (not on main) | M10, 2026-11-30 |
| [0055](0055-agpl-licence.md) | AGPL-3.0-only | accepted | 2026-12-01 |
| [0056](0056-jit-cold-code-lookups.md) | JIT lookups on cold code: what the misses are, a cold front | accepted | M10, 2026-12-01 |
| [0057](0057-plain-steps-on-cold-code.md) | Plain steps on cold code | accepted | M10, 2026-12-01 |
| [0058](0058-oldest-qemu-oracle.md) | Oldest QEMU accepted as the oracle | accepted | M10, 2026-12-01 |
| [0059](0059-plain-step-data-pages-not-taken.md) | Data pages and decoded words for plain steps: measured, not taken | rejected | M10, 2026-12-01 |
| [0060](0060-jit-slow-loads.md) | Why the JIT's accesses reached the host, and the fixes | accepted | M10, 2026-12-01 |
| [0061](0061-jit-dispatcher-round-trips.md) | The dispatcher's round trips: measured, changes not taken | record | M10, 2026-12-01 |
| [0062](0062-chrome-user-path-profile.md) | Where the time goes in Chrome on the user's path | record | M10, 2026-12-01 |
| [0063](0063-jit-compile-cost-on-the-user-path.md) | The JIT's compilation cost on the user's path in Chrome | accepted | M10, 2026-12-01 |
| [0064](0064-jit-hint-for-first-visits.md) | The JIT hint for first visits, published with the prebuilt snapshot | accepted, on by default since image fc198d7 | M10, 2026-12-02 |
| [0065](0065-gateway-without-cloudflare.md) | The network gateway without Cloudflare Workers | accepted | M7, 2026-12-02 |
| [0066](0066-image-native-code-armv8.0.md) | The image's native code for plain ARMv8.0-A (amends 0005 for the image) | accepted, image fc198d7 published 2026-12-03 | M7, 2026-12-02 |
| [0067](0067-install-without-dex2oat.md) | App installs without dex2oat | accepted | M5, 2026-12-03 |
| [0068](0068-jit-code-shared-by-parallel-cores.md) | JIT code shared by the cores in parallel | accepted | M4, 2026-12-03 |
| [0069](0069-webgl-gpu-with-parallel-cores.md) | The WebGL-backed GPU with the cores in parallel | accepted | M4, 2026-12-03 |
| [0070](0070-no-compaction-of-cached-apps.md) | No compaction of cached apps | accepted | M5, 2026-12-03 |
| [0071](0071-graphics-diagnostics-and-captures.md) | Graphics diagnostics: GL errors and captures for bug reports | accepted | M10, 2026-12-03 |
| [0072](0072-texture-swizzle-on-webgl2.md) | Texture swizzle on WebGL2 | accepted | M10, 2026-12-03 |
| [0073](0073-image-releases-on-github.md) | Phone image releases on GitHub, and the Downloads page | accepted | M10, 2026-12-03 |
| [0074](0074-one-snapshot-cores-parked-with-hotplug.md) | One ready-made snapshot for every core count: the extra cores parked with CPU hotplug | accepted | M4, 2026-12-04 |
| [0075](0075-tls-handshake-time-in-the-guest.md) | Where the guest's TLS handshake time goes | accepted | M7, 2026-12-04 |
| [0076](0076-document-isolation-policy.md) | Document-Isolation-Policy: parallel cores in an embedded phone | accepted | M4, 2026-12-04 |
| 0077 | Precompiled hot code: the ready-made phone's hot regions shipped already translated | proposed, on branch `jit/precompiled-hot-code` (not on main) | M4, 2026-12-04 |
| [0078](0078-lazy-snapshot-restore.md) | Lazy restore of a ready-made phone: the RAM on demand | accepted behind `?lazy=1` | M10, 2026-12-06 |
| 0079 | Early start: the app's work begun before the click | proposed, on branch `web/early-start` (not on main) | M10, 2026-12-04 |
| 0080 | Guest graphics in a Worker of its own | proposed, on branch `gpu/gl-worker` (not on main) | M4, 2026-12-04 |
| [0081](0081-screen-rotation.md) | The page follows the guest display's rotation | accepted, on by default since 2026-12-05 | M10, 2026-12-05 |
| [0082](0082-what-the-jit-runs-and-which-routines-are-hot.md) | What the JIT runs inline, and which guest routines are hot: neither is the lever | proposed | M4, 2026-12-05 |
| 0083 | Catalog apps verified once, not at every cold start | proposed, on branch `android/compiled-apps` (not on main) | M5, 2026-12-05 |
| [0084](0084-first-action-after-a-restore.md) | The visitor's first action right after the phone shows | accepted | M4, 2026-12-05 |
| [0085](0085-first-release-scope.md) | The first release: the emulator on three targets, analysis second | accepted | M4, 2026-12-05 |
| 0086 | (number not used: no ADR was written with it) | — | — |
| [0087](0087-saved-phone-keeps-its-image.md) | A saved phone keeps its image when the default image changes | accepted | M5, 2026-12-05 |
| [0088](0088-a-save-without-room-is-refused.md) | A save the heap cannot hold is refused, and a trap stops the phone visibly | accepted | M4, 2026-12-06 |
| [0089](0089-sound-tablet-default-and-project-domains.md) | Sound, the tablet as the default profile, and the project's own domains | accepted, recorded after the change; amended 2026-12-19 (the APK Worker's checks, not deployed) | M5/M10, 2026-12-08 (recorded 2026-12-10) |
| [0090](0090-first-half-minute-of-a-first-visit.md) | The first half minute of a first visit: prefetch lists shipped with the site | accepted | M10, 2026-12-18 |
| [0091](0091-page-lifecycle.md) | The page lifecycle: machine states, saves when the page is hidden, and a way back after a crash | accepted; amended 2026-12-19 (a page waits for the machine lock) | M6, 2026-12-18 |
| [0092](0092-tls-secrets-from-outside.md) | HTTPS in clear from outside: TLS secrets found in the app's memory | accepted (TLS 1.3: M3 guest; Android 160cb2d, Conscrypt and WebView) | M7, 2026-12-18 |
| [0093](0093-isb-drops-stale-code.md) | An ISB drops the code another core rewrote | accepted | M4, 2026-12-18 |
| [0094](0094-ci-checks-that-check.md) | CI checks that check: Chrome on the arm runner, tests that follow the default phone, tools that ask the guest for little | accepted | M5, 2026-12-18 |
| [0095](0095-diagnostic-report.md) | A diagnostic report the visitor shows, copies and sends himself | accepted | M10, 2026-12-19 |
| [0096](0096-gpu-snapshot-test-reads-every-batch.md) | The GPU snapshot test hands over every readback batch | accepted | M4, 2026-12-18 |
| [0097](0097-saved-phone-export-and-import.md) | A saved phone exported to a file and imported back | accepted | M6, 2026-12-19 |
| [0098](0098-clipboard-and-file-drop.md) | The clipboard both ways, and any file dropped on the phone | accepted | M5, 2026-12-19 |
| [0099](0099-downloads-that-go-quiet.md) | Downloads that go quiet are abandoned and resumed | accepted; amended twice 2026-12-19 (disk reads that wait for the network; the resume record) | M10, 2026-12-19 |
| [0100](0100-fuzzing.md) | Fuzzing the readers of bytes someone else controls | accepted; amended 2026-12-19 (the APK parser) | M10, 2026-12-19 |
| [0101](0101-firefox-and-safari-runs.md) | Firefox and Safari, driven by the standards and measured on hosted runners | accepted | M5, 2026-12-19 |
| [0102](0102-two-cores-on-small-hosts.md) | Two cores on a 4-thread host: the renderer's 8 GiB data limit, and the guest speed fixed at 1 in parallel | accepted | M4, 2026-12-19 |
| [0103](0103-guest-speed-with-the-cores-in-parallel.md) | The guest CPU speed with the cores in parallel: a brief pause of the cores, the same rule | accepted; amended 2026-12-19 (evening) | M4, 2026-12-19 |
| [0104](0104-renderer-memory-over-an-hour.md) | The renderer's memory over an hour: parked cores are posted no JIT modules | accepted | M4, 2026-12-19 |
| [0105](0105-lazy-restore-as-the-default.md) | Lazy restore as the default: the order of first use with the site, and the numbers that decide (not flipped) | accepted for the order of first use and the fetcher fix; the default not flipped | M10, 2026-12-19 |
| [0106](0106-adb-silent-with-four-cores.md) | An adb that goes silent with four guest cores: a virtio interrupt edge lost in the GIC model | accepted | M4, 2026-12-19 |
| [0107](0107-the-disks-writes-and-the-pages-memory.md) | The disk's writes and the page's memory: what they cost, where the ceiling is | accepted (parts 1 and 2); option 3 (the clusters outside the memory) open | M6, 2026-12-19 |
| [0108](0108-demo-video-on-press.md) | The demo video on the landing page: loaded from YouTube only on a press | accepted | M10, 2026-12-20 |
| [0109](0109-recording-refused-without-room-and-files-during-pause.md) | A recording whose first keyframe cannot fit is refused; the file manager's requests wait out a pause | accepted | M10, 2026-12-20 |
| [0110](0110-what-a-first-visit-is-told.md) | What a first visit is told: a sample capture made by Vetro, a question before the download on phones and tablets, the adb queue in view | accepted | M10, 2026-12-22 |
| [0111](0111-workers-held-while-they-start.md) | A Worker is held while it starts (Firefox collected the saver and the phone froze at its first save); what a WebDriver session does to Firefox | accepted | M10, 2026-12-22 |
| [0112](0112-files-held-by-the-page-before.md) | A start waits for the saved files the previous page's Workers still hold (a reload during a restore booted cold and lost the saved phone) | accepted | M10, 2026-12-22 |
| [0113](0113-disk-positions-past-4-gib-in-the-browser.md) | Disk positions past 4 GiB in the browser: cut to 32 bits, files on `/data` and the system partitions damaged; fixed, and the phones already saved read on | accepted | M6, 2026-12-23 |
