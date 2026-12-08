# Post-Launch Experiments & Roadmap (v0.4+)

Candidate performance, analysis, and UX improvements tracked after the initial public launch (AOSP 0.3 / `160cb2d` + Vetro Connect `0.1.1`).

> **Key property:** None of the items below require rebuilding the AOSP 15 system image (`super.img`, `boot.img`, etc.). Everything operates in the Rust emulator, WebAssembly/JS frontend, or Vetro Connect companion.

---

## Summary Matrix

| # | Area | Item | AOSP rebuild? | Snapshot regen? | Complexity | Expected impact |
|---|------|------|---------------|-----------------|------------|-----------------|
| 1 | CPU / JIT | Superblock / block chaining + inline software TLB fast-path | No | No | High | 2×–4× faster guest CPU in WASM |
| 2 | Startup | Trace-guided lazy restore (real interaction order in `.lazy`) | No | `.lazy` index only | Low | ~6 s interactive start without post-boot stalls |
| 3 | CPU / JIT | Richer JIT hints & persistent compiled-block / hot-PC cache | No | No | Low–Medium | Faster cold app launches on repeat visits |
| 4 | Graphics | Complete WebGPU backend for `virtio-gpu` | No | No | Medium–High | Lower draw-call and frame-copy overhead vs WebGL2 |
| 5 | Analysis | Out-of-band HTTPS decryption (BoringSSL key extraction) + Binder tracker | No | No | Medium–High | Cleartext HTTPS inspection without CA certs or Frida |
| 6 | Connect | Memory Scanner & VM Pause in Vetro Connect (QMP / GDB stub) | No | No | Medium | Native ARM64 KVM speed combined with live RAM scanning |
| 7 | UX | Bidirectional host ↔ guest clipboard + generic drag-and-drop to `/sdcard/Download` | No | No | Low | Smoother daily testing & dev ergonomics |
| 8 | UX | User snapshot export / import (`.vetro` session file) | No | No | Low | Shareable pre-configured phones with installed apps |

---

## Detailed Notes & Evaluation Criteria

### 1. WASM JIT Superblocks, Block Chaining & Inline TLB Fast-Path
- **Scope:** `crates/vetro-jit`, `crates/vetro-wasm`, `crates/vetro-mmu`.
- **Idea:** Compile hot sequences of basic blocks into larger WASM superblocks to avoid returning to the Rust dispatcher on every branch, and emit an inline software TLB lookup for common guest loads/stores before falling back to `vetro-mmu`.
- **Tests / Verification:**
  - Full ISA & differential parity against QEMU (`tests/isa`, `tests/diff`, RISU, Linux LTP).
  - Benchmark wall-clock delta on the 5-action path (`tools/aosp/live-path.mjs`) across 1, 2, and 4 cores (`tablet-light` and `phone-light`).
  - Verify memory overhead of larger WASM modules stays within Chrome's tab budget.

### 2. Trace-Guided Lazy Restore (`.lazy` Prefetch Order)
- **Scope:** `tools/aosp/lazy-index.mjs`, `web/app/lazy-fetcher.mjs`, `web/app/worker.mjs`.
- **Background:** Eager download became the default because `lazy-index` was generated with `order = 0 pieces` (no real interaction trace), causing blocking RAM page faults on early taps while showing *"The phone is still arriving"*.
- **Idea:** Record an actual page-access trace across restore + first 30 s of interactions (home screen, app drawer, Settings, opening an app), bake that prefetch order (~40–60 MB) into `.lazy`, and stream those pages immediately after restore before random background fill.
- **Tests / Verification:**
  - Time-to-interactive and tap latency check in `tools/aosp/live-path.mjs` under simulated 20 Mbps / 50 Mbps throttling (0 blocking tap stalls > 500 ms).
  - Only flip `?lazy=1` back to default if tap responsiveness matches eager restore.

### 3. Richer JIT Hints & Persistent Hot-Block Metadata
- **Scope:** `crates/vetro-wasm`, `web/app/worker.mjs`, OPFS cache.
- **Idea:** Persist hot-PC profiles discovered during user sessions (including user-installed apps) alongside OPFS storage so repeat visits pre-warm user apps as well as system UI.
- **Tests / Verification:**
  - Measure second-visit launch time of `Flowit`, `Minesweeper`, and `2048 Open Fun Game` before/after.

### 4. Complete WebGPU Backend for `virtio-gpu`
- **Scope:** `web/app/display.mjs`, `web/app/gl.mjs`, `crates/vetro-gfxstream`.
- **Idea:** Finish and benchmark the WebGPU rendering path (already wired as an opt-in checkbox in `#setup`) to reduce WebGL2 overhead and GPU→canvas transfer latency on modern Chrome/Edge.
- **Tests / Verification:**
  - Visual parity + 0 GPU errors across `tools/release/check-phones.mjs` (14/14 checks) and 30-minute soak test.
  - Frame-time comparison vs WebGL2 on macOS, Windows, and Linux desktop Chrome.

### 5. Out-of-Band HTTPS Decryption (BoringSSL) & Binder Access Tracker
- **Scope:** `crates/vetro-analysis`, `crates/vetro-net`, `web/app/analysis.mjs`.
- **Idea:** Extract TLS session keys directly from guest BoringSSL memory (fixed offsets for Vetro's AOSP 15 `160cb2d` build) to decrypt app HTTPS traffic in the Network Inspector without installing a CA certificate or injecting Frida; pair with Binder transaction decoding to flag sensitive API accesses.
- **Tests / Verification:**
  - End-to-end test over `Vetro Connect` (external internet on) verifying cleartext HTTP/2 / HTTP/1.1 request/response capture from WebView and F-Droid apps with zero guest modifications.

### 6. Memory Scanner & VM Pause in Vetro Connect
- **Scope:** `relay/py/vetro_connect/machine.py`, `relay/py/vetro_connect/viewer/workspace.js`.
- **Idea:** Expose QEMU `stop`/`cont` (QMP) and guest process memory read/write (via QEMU QMP/GDB stub or root ADB `/proc/<pid>/mem`) to reuse the existing `MemPanel` UI (`Any (Auto)`, Refine, Edit, Freeze, Hex dump) when running natively under KVM/HVF.
- **Tests / Verification:**
  - Unit tests in `relay/py/tests/test_machine.py` + live scan/patch verification on Raspberry Pi 4 KVM and Apple Silicon HVF.

### 7. Bidirectional Clipboard & Generic File Drop
- **Scope:** `web/app/main.mjs`, `relay/py/vetro_connect/viewer/workspace.js`.
- **Idea:** Sync host clipboard ↔ Android clipboard (via ADB / `cmd clipboard`) and route non-`.apk` files dropped onto the screen directly into `/sdcard/Download` (with MediaStore scan broadcast so Gallery/apps see them immediately).
- **Tests / Verification:**
  - Unit tests for file-type routing + E2E test dropping an image/text file and verifying it appears in `/sdcard/Download`.

### 8. User Snapshot Export / Import
- **Scope:** `web/app/worker.mjs`, `web/app/main.mjs`, `web/node/snapshot.mjs`.
- **Idea:** Allow exporting the current OPFS saved phone (snapshot + disk delta) to a portable local archive and importing it in another browser profile or machine.
- **Tests / Verification:**
  - Round-trip export → wipe OPFS → import → restore test verifying installed apps and saved game state survive intact.
