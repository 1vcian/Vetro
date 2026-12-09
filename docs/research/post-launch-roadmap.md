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
- **Goal:** Close the largest remaining audience gap (currently desktop Chrome/Edge only due to WASM tail calls / SharedArrayBuffer / OPFS / Document-Isolation-Policy differences).
- **First step:** Maintain a per-browser capability matrix tested automatically and track which exact missing platform primitives block each browser.
