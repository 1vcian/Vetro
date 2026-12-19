# Post-Launch Experiments & Roadmap (v0.4+)

Candidate performance, analysis, reliability, and UX work tracked after the initial public launch (AOSP 0.3 / `160cb2d` + Vetro Connect `0.1.1`).

> **Principles:**
> - **Measured, not estimated:** every optimisation item starts with a baseline measurement of the ceiling and an explicit stop/abandon criterion before writing code.
> - **No AOSP rebuild required:** none of the items below require rebuilding the AOSP 15 system image (`super.img`, `boot.img`, etc.). Everything operates in the Rust emulator, WebAssembly/JS frontend, or Vetro Connect companion.

---

## Recommended Priority Order

1. **Public-launch readiness & hardening** (#0a–#0c: APK proxy hardening check, privacy-preserving bug report helper, dynamic cores & disk-outside-page-RAM for the 4 GiB tab limit).
2. **Cheap & measurable wins:** `#2` (Trace-guided lazy restore), `#7` (Clipboard & file drop), `#8` (Snapshot export/import).
3. **Distinctive out-of-band value:** `#5` (Out-of-band HTTPS decryption + Binder), `#6` (Memory Scanner & VM Pause in Vetro Connect via QMP/GDB).
4. **Measure-first performance bets:** `#3` (Persistent hot-block profiles), `#1` (Superblocks & inline TLB — *only* after measuring the dispatcher/MMU ceiling), `#4` (WebGPU — *only* if profiling shows WebGL > 10–15% of frame time).
5. **Audience expansion:** `#9` (Firefox & Safari desktop support).

---

## Summary Matrix

| # | Area | Item | AOSP rebuild? | Snapshot regen? | Complexity | Recommended order |
|---|------|------|---------------|-----------------|------------|-------------------|
| 0a | Security | Verify F-Droid APK Worker cannot be used as an open proxy | No | No | Low | Pre/post-launch check |
| 0b | Support | Local diagnostic / bug-report export (zero telemetry) | No | No | Low | Early |
| 0c | Memory / SMP | Dynamic guest cores + disk overlay outside JS/WASM RAM (4 GiB limit) | No | No | Medium–High | Already decided, pending |
| 2 | Startup | Trace-guided lazy restore (real interaction order in `.lazy`) | No | `.lazy` index only (per image) | Low | 1st (high ROI) |
| 7 | UX | Bidirectional host ↔ guest clipboard + generic drag-and-drop to `/sdcard/Download` | No | No | Low | 1st |
| 8 | UX | Streaming user snapshot export / import (`.vetro` archive) | No | No | Low–Medium | 1st |
| 5 | Analysis | Out-of-band HTTPS decryption + Binder access tracker | No | No | Medium–High | 2nd (distinctive value) |
| 6 | Connect | Memory Scanner & VM Pause in Vetro Connect (QMP / GDB only) | No | No | Medium | 2nd |
| 3 | CPU / JIT | Persistent hot-PC profiles for user-installed apps | No | No | Low–Medium | 3rd |
| 1 | CPU / JIT | Superblocks / block chaining + inline TLB fast-path | No | No | High | Only after ceiling measurement |
| 4 | Graphics | WebGPU backend for `virtio-gpu` | No | No | Medium–High | Last or skip (measure WebGL share first) |
| 9 | Compatibility | Firefox & Safari desktop support | No | No | High | Largest remaining audience gap |

---

## Detailed Notes, Baselines & Abandon Criteria

### 0a. F-Droid APK CORS Proxy Hardening
- **Goal:** Guarantee the Cloudflare Worker APK proxy (`vetro-fdroid-apk`) cannot be abused as an open proxy to arbitrary hosts or non-APK paths, enforces strict `Origin` / path allow-listing (`https://f-droid.org/repo/<safe>.apk`), and enforces size/rate limits.
- **Verification:** Automated negative tests requesting external URLs, path traversal (`..`), non-`.apk` files, and disallowed methods/origins must all return `400`/`403`.

### 0b. Opt-In Bug Report Export (Zero Telemetry)
- **Goal:** Since Vetro sends zero telemetry, give visitors a one-click **"Copy/Download diagnostic report"** button (browser version, core count, GPU mode, image version, recent console/boot phases, no guest user data) to attach to GitHub issues.
- **Verification:** Confirm no personal data or guest filesystem content is included; test report generation on both healthy and error/unsupported states.

### 0c. Already-Decided Core Work: Dynamic Cores & Disk Out of Page RAM
- **Dynamic guest cores:** Park/unpark guest cores dynamically based on load instead of keeping all workers hot continuously.
- **Disk overlay outside page RAM:** Move writable disk blocks out of JS/WASM heap (streamed directly via OPFS SyncAccessHandle) so installing large apps does not hit Chrome's ~4 GiB tab memory ceiling.
- **Verification:** Install multiple large APKs (`Chromium` + games) while confirming tab memory stays flat instead of climbing toward 4 GiB.

### 2. Trace-Guided Lazy Restore (`.lazy` Prefetch Order)
- **Scope:** `crates/vetro-snapshot/examples/lazy-index.rs` (run by `tools/aosp/lazy-img.sh`), `web/app/lazy-fetcher.mjs`, `web/app/worker.mjs`.
- **Background:** Eager download became default because `lazy-index` had `order = 0 pieces` (no real interaction trace), causing blocking RAM page faults on early taps. Note that `.lazy` is tied to each specific snapshot and must be regenerated whenever an image/snapshot changes.
- **Baseline & Abandon Criterion:** Measure time-to-interactive **and first action immediately after the phone appears** (worst case: tapping Settings / app drawer right after restore) at 20 Mbps and 50 Mbps. Abandon switching back to default-on if first-action latency still stalls > 500 ms compared to eager restore.

### 7. Bidirectional Clipboard & Generic File Drop
- **Scope:** `web/app/main.mjs`, `relay/py/vetro_connect/viewer/workspace.js`.
- **First check:** Verify whether the `160cb2d` image includes a shell command to set Android's clipboard (`cmd clipboard`); if missing, use a tiny guest helper launched like the rotation watcher (no AOSP rebuild needed).
- **Generic file drop:** Route non-`.apk` files dropped on the screen to `/sdcard/Download` + MediaStore scan broadcast.
- **Verification:** Round-trip clipboard copy/paste both directions + drop image/text file and confirm visibility in Gallery / Files.

### 8. Streaming User Snapshot Export / Import
- **Scope:** `web/app/worker.mjs`, `web/app/main.mjs`, `web/node/persist.mjs` (`SnapshotStore`).
- **Constraints:** Snapshots + disk deltas reach 1–2 GB, so export/import must stream (never buffer whole archive in RAM). Imported files are **untrusted input**: validate format/version/image-ID upfront, reject mismatched images clearly, and fuzz/test against corrupted or malicious archives.
- **Verification:** Round-trip export → wipe OPFS → import → restore; plus negative tests with truncated, malformed, and wrong-image archives.

### 5. Out-of-Band HTTPS Decryption & Binder Access Tracker
- **Scope:** `crates/vetro-analysis`, `crates/vetro-net`, `web/app/analysis.mjs`.
- **Caveats to document:** Fixed BoringSSL struct offsets are fragile and only cover the system BoringSSL library — WebView/Chromium and Flutter bundle their own BoringSSL copies. Evaluate setting a breakpoint on the key-logging function (`SSL_CTX_set_keylog_callback` / key-derivation symbol) instead of relying purely on fixed offsets, and explicitly document which TLS stacks are covered.
- **Verification:** Test against a local test HTTPS server with **known response payloads** to verify decrypted plaintext matches byte-for-byte (not merely "some text appears"), with zero guest CA certificates or Frida injection.

### 6. Memory Scanner & VM Pause in Vetro Connect (Out-of-Band)
- **Scope:** `relay/py/vetro_connect/machine.py`, `relay/py/vetro_connect/viewer/workspace.js`.
- **Constraint:** Prefer the external QEMU path (**QMP `stop`/`cont` + QMP/GDB memory read/write**) rather than `/proc/<pid>/mem` over ADB, because reading `/proc/<pid>/mem` runs inside the guest and contradicts Vetro's invisible-from-the-outside principle.
- **Verification:** Measure full-RAM scan latency under KVM (Raspberry Pi 4) and HVF (Apple Silicon); add unit tests in `relay/py/tests/test_machine.py`.

### 3. Persistent Hot-PC Profiles for User Apps
- **Scope:** `crates/vetro-wasm`, `web/app/worker.mjs`, OPFS cache.
- **Verification:** Ensure pre-compilation does **not** regress first-action latency right after restore, and verify that updating an app (stale profile PCs) fails safely with zero crashes or slowdowns.

### 1. WASM JIT Superblocks, Block Chaining & Inline TLB Fast-Path
- **Scope:** `crates/vetro-jit`, `crates/vetro-wasm`, `crates/vetro-mmu`.
- **Baseline & Abandon Criterion (per ADR 0082):** ADR 0082 previously found that inline JIT work was not the dominant bottleneck. **Before writing any code**, profile and measure the exact share of wall time currently spent in dispatcher returns and slow-path MMU lookups — that percentage is the hard upper bound on possible gain. Abandon if the measured ceiling is under ~15–20%.
- **Required Tests (if pursued):** Beyond QEMU oracle and LTP: interrupt delivery latency inside superblocks, self-modifying code invalidation, 4-core soak stability, and identical retired-instruction counts between interpreter and JIT.

### 4. WebGPU Backend for `virtio-gpu`
- **Scope:** `web/app/display.mjs`, `web/app/gl.mjs`, `crates/vetro-gfxstream`.
- **Baseline & Abandon Criterion:** Prior measurements show frame time is dominated by the emulated CPU, not WebGL2 drawing. Profile WebGL's actual percentage of total frame time first — **skip/abandon if WebGL accounts for < 10–15%**, to avoid maintaining two graphics backends for negligible gain.

### 9. Firefox & Safari Desktop Support
- **Note, 2026-12-10:** in a brief manual try the phone started and ran in Firefox 162 and Safari 26.5 on a Mac, about as in Chrome. What is missing is testing, not a known blocker: start with an automated run per browser.
- **Goal:** Close the largest remaining audience gap (currently desktop Chrome/Edge only due to WASM tail calls / SharedArrayBuffer / OPFS / Document-Isolation-Policy differences).
- **First step:** Maintain a per-browser capability matrix tested automatically and track which exact missing platform primitives block each browser.

---

## Findings from the pre-launch review (2026-12-10)

Things found while auditing the documentation, measuring on an M2 Pro Mac and answering an outside architectural review, just before the first public launch. They are candidates, not commitments; the same rule applies (measure first, write down when to stop). The gaps themselves are stated for readers in [`docs/threat-model.md`](../threat-model.md) ("Known gaps") and [`docs/fidelity.md`](../fidelity.md).

### Correctness and verification
- **Self-modifying code across cores:** done on 2026-12-18: the test (`crates/vetro-machine/tests/cross_core_code.rs`, `tests/web/cross-core.mjs`) found the JIT running stale code after the required sequence and an `ISB`; ADR 0093 makes a translated `ISB` drop it.
- **More litmus shapes:** done natively on 2026-12-18 (`crates/vetro-machine/tests/litmus.rs`: load buffering, coherence, 2+2W, S, R, IRIW, WRC, Peterson's lock, with skewed schedules and mixed engines). In V8 too (`tests/web/cross-core.mjs`).
- **Exclusives:** `STXR` is a compare-and-exchange on the loaded value, so ABA is accepted (now pinned down by a cross-core test in `litmus.rs`). Evaluate a stricter scheme and its cost.
- **Real hardware:** a comparison with a hypervisor (KVM or HVF) or a board, beyond the 21 LTP tests run natively.
- **Interrupts, timers, devices:** targeted tests against an oracle (today unit tests and boot logs).
- **Snapshots:** synthesised fixtures of older format versions, truncated and damaged files are refused cleanly (`crates/vetro-machine/tests/snapshot_versions.rs`, 2026-12-18). Still open: migration of older versions. Fuzzed since 2026-12-19 (ADR 0100, target `snapshot`).
- **Introspection:** turn the silent fallbacks (the length of `comm`, the maple-tree type values, unreadable memory read as an empty list) into an explicit "kernel layout not supported" error, with plausibility checks.
- **Record and replay:** disk data coming from the browser and GPU read-backs are not in the log; replay with cores in parallel needs a design.
- **Apps:** a reference app suite compared with an oracle (today the checks are functional only).

### Speed: the kernel
- **Reopen the "no emulated kernel" study** ([`no-emulated-kernel.md`](no-emulated-kernel.md), 2026-12-04): its no-go on a kernel compiled to WebAssembly rested partly on immature prior art, and `unkernel` and `wasmdroid` now show that road working for a recent Android in a tab. Measure first: what the same actions cost there against here, and what of the analysis (whole-machine snapshots, deterministic time, record and replay, introspection) would survive. Ideas only; their kernel is GPL-2.0.

### Robustness in the browser
- **Page lifecycle:** handle the tab going to the background, the page being frozen or discarded, and a Worker dying, with an explicit set of machine states; save periodically or when the page is hidden, so a crash does not lose the session since the last manual save.
- **The first half minute of a first visit:** an app opened right after the phone appears took 16-22 s while the rest of the disk was still downloading, against 2-6 s half a minute later (seen on 2026-12-09 while recording the demo); the volume panel took 7-9 s in the same window. Measured on 2026-12-18 (ADR 0090): not a background download (there is none) but the first app's disk reads, one request at a time over the network (9.4 s of a 20.8 s Minesweeper at +3 s); prefetch lists shipped with the site for the demo, tablet and phone take them out (Minesweeper 10.0-13.4 s; 3.8 s at +30 s), at the cost of 157-242 MiB more in the background on a first visit. The remaining 10 s are adb and the slow restored guest, as on later visits.
- **Settings from the app drawer:** in four runs of `tools/aosp/live-path.mjs` on the tablet profile the tap on Settings' icon did not open it and the tool fell back to an intent. Find out whether it is the tool's coordinates or the launcher.
- **Measurement tool:** `live-path.mjs` cannot time a cold boot (it gives up 120 s after Start), and the first visit has not been measured at 50 Mbit/s (PLAN B1).

### Security
- **Fuzzing:** in place since 2026-12-19 (ADR 0100): libFuzzer targets for the snapshot restore, the network stack, the virtio devices and the network inspector (`crates/vetro-fuzz`, `fuzz/`), a mutator loop for the `vetro-phone` header, the adb client and the gateway's lane (`tests/web/fuzz.mjs`); on demand by pushing `fuzz-run/<name>`, the saved findings replayed on every push. Findings (2026-12-19, eight, all fixed with tests): the adb client threw out of `pump()` on a long AUTH token or on bytes that are not adb (the phone stopped); a restored core in user mode; a restored queue error leaked; virtio-gpu and gfxstream resource sizes overflowed; virtio-gpu commands and virtio-snd queries allocated what the guest stated. A 45-minute run of every target then found nothing (run 50472029340). Still open: a nightly schedule (the owner's call, cost in the ADR), the APK parser, the instruction decoder under a coverage-guided fuzzer.
- **Downloads:** the disk pieces read on demand are not hash-checked one by one, and the page's hash lists are neither signed nor pinned (Vetro Connect pins its own).
- **Embedding:** no `frame-ancestors` policy; the `/machine/*` routes of Vetro Connect rely on their own Host check rather than the gateway's shared one.
- **Next image:** without the two development-CA patches (the key was deleted on 2026-12-10); the TLS sinkhole of ADR 0029 needs a new decision.
- **Next Vetro Connect release:** drop the old `workers.dev` origin from the viewer's content security policy.

### Documentation and housekeeping
- Follow `docs/user/build-your-own-image.md` end to end on a fresh machine (it is an outline today).
- One version-numbering scheme: commit messages say "AOSP 0.3", tags say `image-160cb2d`, PLAN X1 says 0.2.0.
- Profile names shown in the menu ("Tablet (960 x 600)" against "Light tablet" in the docs) and the stale description of `light`.
- The cold-boot progress texts in `web/app/main.mjs` give minutes without naming the machine they were measured on.
- Italian leftovers in file and test names, and in `.claude/`.
- Screenshots in `docs/assets` that predate the current page header.
- The plan's agent-team table against the agent definitions that actually exist.
