# Post-Launch Experiments & Roadmap (v0.4+)

Candidate performance, analysis, reliability, and UX work tracked after the initial public launch (AOSP 0.3 / `160cb2d` + Vetro Connect `0.1.1`).

> **Principles:**
> - **Measured, not estimated:** every optimisation item starts with a baseline measurement of the ceiling and an explicit stop/abandon criterion before writing code.
> - **No AOSP rebuild required:** none of the items below require rebuilding the AOSP 15 system image (`super.img`, `boot.img`, etc.). Everything operates in the Rust emulator, WebAssembly/JS frontend, or Vetro Connect companion.

---

## Recommended Priority Order

Status as of 2026-12-19, after the work of 2026-12-18 and 2026-12-19 (ADRs 0090 to 0099).

1. **Public-launch readiness & hardening** (#0a–#0c): `#0b` (diagnostic report) is done (ADR 0095). Open: `#0a` (APK proxy hardening check), `#0c` (dynamic cores & disk-outside-page-RAM for the 4 GiB tab limit).
2. **Cheap & measurable wins:** `#7` (Clipboard & file drop, ADR 0098) and `#8` (Snapshot export/import, ADR 0097) are done. Open: `#2` (Trace-guided lazy restore; the disk prefetch lists of ADR 0090 are a different file and did not change it).
3. **Distinctive out-of-band value:** `#5` is partly done: HTTPS in clear from outside works for TLS 1.3 (ADR 0092); the Binder access tracker and TLS 1.2 are open. `#6` (Memory Scanner & VM Pause in Vetro Connect via QMP/GDB) is open.
4. **Measure-first performance bets:** `#3` (Persistent hot-block profiles), `#1` (Superblocks & inline TLB — *only* after measuring the dispatcher/MMU ceiling), `#4` (WebGPU — *only* if profiling shows WebGL > 10–15% of frame time). Unchanged.
5. **Audience expansion:** `#9` (Firefox & Safari desktop support): open; no automated run per browser yet.

The robustness and correctness items under "Findings" below that were done on 2026-12-18 and 2026-12-19 are marked there; the findings of those two days that are still open are listed in "Open findings from 2026-12-18 and 2026-12-19".

---

## Summary Matrix

| # | Area | Item | AOSP rebuild? | Snapshot regen? | Complexity | Recommended order | Status (2026-12-19) |
|---|------|------|---------------|-----------------|------------|-------------------|---------------------|
| 0a | Security | Verify F-Droid APK Worker cannot be used as an open proxy | No | No | Low | Pre/post-launch check | Open |
| 0b | Support | Local diagnostic / bug-report export (zero telemetry) | No | No | Low | Early | Done (ADR 0095) |
| 0c | Memory / SMP | Dynamic guest cores + disk overlay outside JS/WASM RAM (4 GiB limit) | No | No | Medium–High | Already decided, pending | Open |
| 2 | Startup | Trace-guided lazy restore (real interaction order in `.lazy`) | No | `.lazy` index only (per image) | Low | 1st (high ROI) | Open (lazy restore still opt-in) |
| 7 | UX | Bidirectional host ↔ guest clipboard + generic drag-and-drop to `/sdcard/Download` | No | No | Low | 1st | Done (ADR 0098) |
| 8 | UX | Streaming user snapshot export / import (`.vetro` archive) | No | No | Low–Medium | 1st | Done (ADR 0097; the file format is `vetro-phone` v1) |
| 5 | Analysis | Out-of-band HTTPS decryption + Binder access tracker | No | No | Medium–High | 2nd (distinctive value) | Partly done: HTTPS (TLS 1.3) done (ADR 0092); TLS 1.2 and the Binder tracker open |
| 6 | Connect | Memory Scanner & VM Pause in Vetro Connect (QMP / GDB only) | No | No | Medium | 2nd | Open |
| 3 | CPU / JIT | Persistent hot-PC profiles for user-installed apps | No | No | Low–Medium | 3rd | Open |
| 1 | CPU / JIT | Superblocks / block chaining + inline TLB fast-path | No | No | High | Only after ceiling measurement | Open |
| 4 | Graphics | WebGPU backend for `virtio-gpu` | No | No | Medium–High | Last or skip (measure WebGL share first) | Open |
| 9 | Compatibility | Firefox & Safari desktop support | No | No | High | Largest remaining audience gap | Open |

---

## Detailed Notes, Baselines & Abandon Criteria

### 0a. F-Droid APK CORS Proxy Hardening
- **Goal:** Guarantee the Cloudflare Worker APK proxy (`vetro-fdroid-apk`) cannot be abused as an open proxy to arbitrary hosts or non-APK paths, enforces strict `Origin` / path allow-listing (`https://f-droid.org/repo/<safe>.apk`), and enforces size/rate limits.
- **Verification:** Automated negative tests requesting external URLs, path traversal (`..`), non-`.apk` files, and disallowed methods/origins must all return `400`/`403`.
- **Status: done in the repository on 2026-12-19, not yet deployed ([ADR 0089](../adr/0089-sound-tablet-default-and-project-domains.md), amendment of 2026-12-19).** The path check already kept every request on `f-droid.org/repo/<one segment>.apk`; the Worker now also refuses any `Origin` other than the site's or a loopback page's (403, nothing fetched), does not follow upstream redirects (502; f-droid.org answers 200 directly), refuses an upstream `Content-Length` over 2 GiB and bounds names to 200 characters. Wrong paths answer 404 and wrong methods 405 rather than the 400/403 asked above. `tests/web/fdroid-worker.mjs` (no network, run by `tools/web-test.sh`): 248 requests checked against a recording `fetch`, and 14 loosened copies of the Worker that must each fail. Found: Connect's viewer (`127.0.0.1:<port>`) was not an allowed origin, so its F-Droid installs could not work through the Worker; fixed by the same change. Left: the owner deploys it (`npx wrangler deploy` in `tools/catalog/`); a rate limit needs a Cloudflare rule or binding (owner's); a forged `Origin` still gets an APK (`docs/progress/M6.md`).

### 0b. Opt-In Bug Report Export (Zero Telemetry)
- **Goal:** Since Vetro sends zero telemetry, give visitors a one-click **"Copy/Download diagnostic report"** button (browser version, core count, GPU mode, image version, recent console/boot phases, no guest user data) to attach to GitHub issues.
- **Verification:** Confirm no personal data or guest filesystem content is included; test report generation on both healthy and error/unsupported states.
- **Status: done on 2026-12-19 ([ADR 0095](../adr/0095-diagnostic-report.md)).** "Diagnostic report" in the app page's footer (every state) and on the progress line while it shows an error: a dialog shows the whole report as plain text, then Copy and Download; the page sends nothing. An allow-list of fields and of the page's known log lines, and a scrub of query strings, addresses, package names, guest paths and home folders (`web/app/report.mjs`). Checked by a unit test and `tests/web/browser-report.mjs` (healthy, a core Worker dead, no WebAssembly SIMD; no request while the report is made; CI run 50431298461). Left: no button in a healthy embedded phone (by decision); the privacy page does not mention the report yet (its wording waits for the owner); no issue template points at it (`docs/progress/M10.md`).

### 0c. Already-Decided Core Work: Dynamic Cores & Disk Out of Page RAM
- **Dynamic guest cores:** Park/unpark guest cores dynamically based on load instead of keeping all workers hot continuously.
- **Disk overlay outside page RAM:** Move writable disk blocks out of JS/WASM heap (streamed directly via OPFS SyncAccessHandle) so installing large apps does not hit Chrome's ~4 GiB tab memory ceiling.
- **Verification:** Install multiple large APKs (`Chromium` + games) while confirming tab memory stays flat instead of climbing toward 4 GiB.
- **Status (2026-12-19):** open; nothing of it landed in these two days.

### 2. Trace-Guided Lazy Restore (`.lazy` Prefetch Order)
- **Scope:** `crates/vetro-snapshot/examples/lazy-index.rs` (run by `tools/aosp/lazy-img.sh`), `web/app/lazy-fetcher.mjs`, `web/app/worker.mjs`.
- **Background:** Eager download became default because `lazy-index` had `order = 0 pieces` (no real interaction trace), causing blocking RAM page faults on early taps. Note that `.lazy` is tied to each specific snapshot and must be regenerated whenever an image/snapshot changes.
- **Baseline & Abandon Criterion:** Measure time-to-interactive **and first action immediately after the phone appears** (worst case: tapping Settings / app drawer right after restore) at 20 Mbps and 50 Mbps. Abandon switching back to default-on if first-action latency still stalls > 500 ms compared to eager restore.
- **Status (2026-12-19):** open; lazy restore stays opt-in (`?lazy=1`). A related but separate change landed: [ADR 0090](../adr/0090-first-half-minute-of-a-first-visit.md) ships prefetch lists of the *disk* blocks the first actions read (not the RAM order of `.lazy`) with the site, for the demo, tablet and phone. On the live site on 2026-12-19 the first app opened 3 s after the demo phone showed waited 0.4 and 0.5 s for the disk, against 7.4-9.4 s before the lists (`docs/progress/M10.md`). Lists for the app phones (`apps/<id>/`) are missing.

### 7. Bidirectional Clipboard & Generic File Drop
- **Scope:** `web/app/main.mjs`, `relay/py/vetro_connect/viewer/workspace.js`.
- **First check:** Verify whether the `160cb2d` image includes a shell command to set Android's clipboard (`cmd clipboard`); if missing, use a tiny guest helper launched like the rotation watcher (no AOSP rebuild needed).
- **Generic file drop:** Route non-`.apk` files dropped on the screen to `/sdcard/Download` + MediaStore scan broadcast.
- **Verification:** Round-trip clipboard copy/paste both directions + drop image/text file and confirm visibility in Gallery / Files.
- **Status: done on 2026-12-19 ([ADR 0098](../adr/0098-clipboard-and-file-drop.md) and its amendments).** The first check answered no: the image's `cmd clipboard` has no shell implementation, so a 4 KiB helper dex runs with `app_process`, kept on one adb stream inside the rotation watcher's process. Paste with Ctrl+V (Cmd+V on a Mac) on the focused screen or a Paste button, Copy with a button; any non-APK file dropped goes to `/sdcard/Download` under a safe name (at most 256 MiB), then the media scanner. `tests/web/browser-clipdrop.mjs` green on hosted runners (phone-tests runs 50432730780, 50434277274; the Mac keys in run 50439755022); a second paste 183 ms and Copy 361 ms once the helper runs (run 50438387460). Left: a paste before the watcher has started waits for it (9-24 s on a runner); the first file into Download takes about 7 s; no keyboard shortcut for Copy; plain text only; Vetro Connect's viewer keeps its APK-only drop; not run on a real Mac (`docs/progress/M5.md`).

### 8. Streaming User Snapshot Export / Import
- **Scope:** `web/app/worker.mjs`, `web/app/main.mjs`, `web/node/persist.mjs` (`SnapshotStore`).
- **Constraints:** Snapshots + disk deltas reach 1–2 GB, so export/import must stream (never buffer whole archive in RAM). Imported files are **untrusted input**: validate format/version/image-ID upfront, reject mismatched images clearly, and fuzz/test against corrupted or malicious archives.
- **Verification:** Round-trip export → wipe OPFS → import → restore; plus negative tests with truncated, malformed, and wrong-image archives.
- **Status: done on 2026-12-19 ([ADR 0097](../adr/0097-saved-phone-export-and-import.md)).** Tools has **Export saved phone** and **Import saved phone**; the file format is `vetro-phone` v1 (a header with the image, keys, sizes and the SHA-256 of every 16 MiB piece, then the store's own `.snap` bytes), streamed both ways; an import is checked before anything is written, asks before it replaces the visitor's phone, and goes through the save's kill-safe swap. Unit tests: 33 malformed, lying, foreign and damaged files refused with the phone untouched, an import killed at every file operation, 512 MiB streamed with at most 64 MiB of buffers. Android round trip on a hosted runner (phone-tests run 50435099585): 707 MiB exported in 3-4 s, imported in 9.5 s. Left: the Linux demo with persistent disks cannot be exported; Firefox and Safari not tested; no fuzzer of the snapshot parser behind the import (a crafted file with matching hashes reaches it) (`docs/progress/M6.md`).

### 5. Out-of-Band HTTPS Decryption & Binder Access Tracker
- **Scope:** `crates/vetro-analysis`, `crates/vetro-net`, `web/app/analysis.mjs`.
- **Caveats to document:** Fixed BoringSSL struct offsets are fragile and only cover the system BoringSSL library — WebView/Chromium and Flutter bundle their own BoringSSL copies. Evaluate setting a breakpoint on the key-logging function (`SSL_CTX_set_keylog_callback` / key-derivation symbol) instead of relying purely on fixed offsets, and explicitly document which TLS stacks are covered.
- **Verification:** Test against a local test HTTPS server with **known response payloads** to verify decrypted plaintext matches byte-for-byte (not merely "some text appears"), with zero guest CA certificates or Frida injection.
- **Status (2026-12-19): the HTTPS half is done for TLS 1.3 ([ADR 0092](../adr/0092-tls-secrets-from-outside.md)); the rest is open.** The approach is neither fixed offsets nor a breakpoint: a socket tap sees the records, the TLS secrets are searched in the app's memory, and a secret counts only if it opens a real record (its AEAD tag checks). Verified byte for byte with no CA in the guest: OpenSSL on the M3 guest, three suites, also against Wireshark's own decryption (`tests/boot/tests/tls.rs`); on Android 160cb2d in the browser, Conscrypt and the WebView's own BoringSSL against a local TLS 1.3 server (`tests/web/android-tls.mjs`, run 50360001885). The Network panel has **Decrypt HTTPS**, a key log export and a pcapng with the keys inside (`docs/user/https.md`). Open: TLS 1.2, HelloRetryRequest, KeyUpdate, QUIC; Cronet, Chromium browsers and Flutter untested; the guest's speed during a long search at the final budget not measured; the Binder access tracker not started (`docs/progress/M7.md`).

### 6. Memory Scanner & VM Pause in Vetro Connect (Out-of-Band)
- **Scope:** `relay/py/vetro_connect/machine.py`, `relay/py/vetro_connect/viewer/workspace.js`.
- **Constraint:** Prefer the external QEMU path (**QMP `stop`/`cont` + QMP/GDB memory read/write**) rather than `/proc/<pid>/mem` over ADB, because reading `/proc/<pid>/mem` runs inside the guest and contradicts Vetro's invisible-from-the-outside principle.
- **Verification:** Measure full-RAM scan latency under KVM (Raspberry Pi 4) and HVF (Apple Silicon); add unit tests in `relay/py/tests/test_machine.py`.
- **Status (2026-12-19):** open.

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
- **Status (2026-12-19):** open; no automated run per browser yet. Two units of these days kept the other browsers in mind without testing them: the diagnostic report's module avoids what Safari before 16.4 cannot parse (ADR 0095), and the export's download path and the import are written for Firefox and Safari (ADR 0097).

---

## Findings from the pre-launch review (2026-12-10)

Things found while auditing the documentation, measuring on an M2 Pro Mac and answering an outside architectural review, just before the first public launch. They are candidates, not commitments; the same rule applies (measure first, write down when to stop). The gaps themselves are stated for readers in [`docs/threat-model.md`](../threat-model.md) ("Known gaps") and [`docs/fidelity.md`](../fidelity.md).

### Correctness and verification
- **Self-modifying code across cores:** done on 2026-12-18: the test (`crates/vetro-machine/tests/cross_core_code.rs`, `tests/web/cross-core.mjs`) found the JIT running stale code after the required sequence and an `ISB`; ADR 0093 makes a translated `ISB` drop it.
- **More litmus shapes:** done natively on 2026-12-18 (`crates/vetro-machine/tests/litmus.rs`: load buffering, coherence, 2+2W, S, R, IRIW, WRC, Peterson's lock, with skewed schedules and mixed engines). In V8 too (`tests/web/cross-core.mjs`).
- **Exclusives:** `STXR` is a compare-and-exchange on the loaded value, so ABA is accepted (now pinned down by a cross-core test in `litmus.rs`). Evaluate a stricter scheme and its cost. Still open on 2026-12-19.
- **Real hardware:** a comparison with a hypervisor (KVM or HVF) or a board, beyond the 21 LTP tests run natively.
- **Interrupts, timers, devices:** targeted tests against an oracle (today unit tests and boot logs).
- **Snapshots:** synthesised fixtures of older format versions, truncated and damaged files are refused cleanly (`crates/vetro-machine/tests/snapshot_versions.rs`, 2026-12-18). Still open: migration of older versions, and fixtures saved by older code (the ones above are synthesised). Since 2026-12-19 a visitor can import a saved phone from a file (ADR 0097): the file's hashes catch a damaged copy, not a crafted one, so a crafted file reaches the parser; the parser is fuzzed since the same day (ADR 0100, target `snapshot`).
- **Introspection:** turn the silent fallbacks (the length of `comm`, the maple-tree type values, unreadable memory read as an empty list) into an explicit "kernel layout not supported" error, with plausibility checks.
- **Record and replay:** disk data coming from the browser and GPU read-backs are not in the log; replay with cores in parallel needs a design.
- **Apps:** a reference app suite compared with an oracle (today the checks are functional only).

### Speed: the kernel
- **Reopen the "no emulated kernel" study** ([`no-emulated-kernel.md`](no-emulated-kernel.md), 2026-12-04): its no-go on a kernel compiled to WebAssembly rested partly on immature prior art, and `unkernel` and `wasmdroid` now show that road working for a recent Android in a tab. Measure first: what the same actions cost there against here, and what of the analysis (whole-machine snapshots, deterministic time, record and replay, introspection) would survive. Ideas only; their kernel is GPL-2.0. **Studied on 2026-12-18** ([`wasm-kernel-compare.md`](wasm-kernel-compare.md)): how both work, what each Vetro capability would become on their design, a tool that measures any "phone in a tab" page from outside, Vetro measured with it; recommendation: stay as we are. wasmdroid was not measured with the same tool (its public page's human check stops an automated browser).

### Robustness in the browser
- **Page lifecycle:** done on 2026-12-18 ([ADR 0091](../adr/0091-page-lifecycle.md)): explicit machine states, a save when the page has been hidden 20 s and one every 30 minutes while it is used (only after a change, at least 10 minutes apart), a save swap that survives a kill, the previous page's crash or discard said after the restore, a silent Worker noticed, "Resume from the last save" on any stop. Left: the owner's choice of the period; nothing saved when a tab is closed; a lost WebGL context and a snapshot that fails its checksum after a power loss are not handled; a real Chrome freeze and discard not reproduced (`docs/progress/M6.md`). The original item: handle the tab going to the background, the page being frozen or discarded, and a Worker dying, with an explicit set of machine states; save periodically or when the page is hidden, so a crash does not lose the session since the last manual save.
- **The first half minute of a first visit:** an app opened right after the phone appears took 16-22 s while the rest of the disk was still downloading, against 2-6 s half a minute later (seen on 2026-12-09 while recording the demo); the volume panel took 7-9 s in the same window. Measured on 2026-12-18 (ADR 0090): not a background download (there is none) but the first app's disk reads, one request at a time over the network (9.4 s of a 20.8 s Minesweeper at +3 s); prefetch lists shipped with the site for the demo, tablet and phone take them out (Minesweeper 10.0-13.4 s; 3.8 s at +30 s), at the cost of 157-242 MiB more in the background on a first visit. The remaining 10 s are adb and the slow restored guest, as on later visits. On the live site after the deploy (2026-12-19, the same Mac, `first-half-minute.mjs --steps minesweeper@3`): Minesweeper 12.0 and 10.6 s, with 0.4 and 0.5 s of disk wait (`docs/progress/M10.md`). Left: lists for the app phones, lines between 20 and 50 Mbit/s, the tablet at 50 Mbit/s.
- **Settings from the app drawer:** in four runs of `tools/aosp/live-path.mjs` on the tablet profile the tap on Settings' icon did not open it and the tool fell back to an intent. Find out whether it is the tool's coordinates or the launcher. **Answered on 2026-12-18:** the taps open the app (7 of 7 in a headed window, 6 of 6 in the drawer case of `tests/web/browser-taps.mjs`); the tool tapped where the old `light` profile's drawer had Settings, which on `tablet-light` is the wallpaper beside the drawer, and then read the focus, which the taskbar tip takes. The tool now finds the icon with `uiautomator` and also checks the top resumed activity; on the live site on 2026-12-19 the tap opened Settings in both runs (`docs/progress/M4.md`, `docs/progress/M10.md`).
- **Measurement tool:** `live-path.mjs` cannot time a cold boot (it gives up 120 s after Start), and the first visit has not been measured at 50 Mbit/s (PLAN B1). Partly answered on 2026-12-18: `first-half-minute.mjs --mbps` throttles the page with DevTools, and at 50 Mbit/s the demo phone's download alone took 122-125 s (ADR 0090); `live-path.mjs`'s own Start-to-screen at that rate is not recorded, and it still cannot time a cold boot.
- **Downloads that go quiet:** done on 2026-12-19 ([ADR 0099](../adr/0099-downloads-that-go-quiet.md)): a request that receives nothing for 30 s is abandoned and retried like an error (the ready-made phone resumes from its last verified chunk, up to 7 attempts, and the progress line says so); before, the ready-made phone, the disk reads and the boot images could wait for ever. The site's own files and the wasm have no such limit.

### Security
- **Fuzzing:** in place since 2026-12-19 (ADR 0100): libFuzzer targets for the snapshot restore, the network stack, the virtio devices and the network inspector (`crates/vetro-fuzz`, `fuzz/`), a mutator loop for the `vetro-phone` header, the adb client and the gateway's lane (`tests/web/fuzz.mjs`); on demand by pushing `fuzz-run/<name>`, the saved findings replayed on every push. Findings (2026-12-19, eight, all fixed with tests): the adb client threw out of `pump()` on a long AUTH token or on bytes that are not adb (the phone stopped); a restored core in user mode; a restored queue error leaked; virtio-gpu and gfxstream resource sizes overflowed; virtio-gpu commands and virtio-snd queries allocated what the guest stated. A 45-minute run of every target then found nothing (run 50472029340). The APK parser followed on 2026-12-19 (ADR 0100's amendment): four unbounded paths confirmed and bounded (an inflate without a limit, string pools and attributes read over and over, resource references that fan out), the parser fuzzed as the `apk` target. Still open: a nightly schedule (the owner's call, cost in the ADR), the instruction decoder under a coverage-guided fuzzer.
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

## Open findings from 2026-12-18 and 2026-12-19

Found by the work of those two days and not fixed. Each is stated with what is known; none has a decision yet.

- **An adb connection lost right after a restore.** On the tablet with 4 cores, the phone test `audio` failed once with "adb: connection closed" on the first request after "adb ready" (run 50442995990, on dev at abef082): the page lost its whole adb connection, not one stream. Not reproduced: 40 more runs with diagnostics passed; the ADR's count is 1 failure in 62 runs with ADR 0098's unit, 0 in 21 without. The cause is unknown; the test now prints the page's adb state, the lost connection's reason and the guest's adbd log when it happens again ([ADR 0098](../adr/0098-clipboard-and-file-drop.md), amendment of 2026-12-19).
- **Launcher3's taskbar tip covers the first app.** On the tablet, the first app opened from the launcher in a session gets "Do more with the Taskbar" over it, on every visit: the ready-made phone was saved before the tip was ever shown. Writing the step into Launcher3's preferences after a restore needs Launcher3 restarted, which costs 33-43 s of guest time on a runner. The cheap fix is ready-made phones saved with the step already at 3; that needs new snapshots (a cold boot), not a new image (`docs/progress/M4.md` and `docs/progress/M5.md`, 2026-12-18 and 2026-12-19).
- **The tablet's keys in portrait.** Turned to portrait, the tablet draws its three navigation keys about 78 px from the edge, above its empty 56 px bar, over the app. Image-side layout; to look at with the next image (`docs/progress/M5.md`, 2026-12-19).
- **Wireshark needs a preference for some captures.** Wireshark 4.2 and 4.4 stop following some TLS streams after their first 16 KiB with default preferences, although every packet is in the file; `tcp.reassemble_out_of_order:TRUE` fixes it. The user guide says so; an upstream report with a minimal capture is not sent ([ADR 0092](../adr/0092-tls-secrets-from-outside.md)).
- **A disk read on a dead line ends in a guest I/O error.** After three attempts that receive nothing for 30 s each, a disk read on demand fails, and the guest sees an I/O error, as it already did for a network error. The phone no longer freezes; nothing in the ADR or its tests shows how Android carries on after such an error ([ADR 0099](../adr/0099-downloads-that-go-quiet.md)).
- **Two cores on a 4-thread host stop answering late in a long run.** With `&cpus=2` on GitHub's 4-thread runners the page stopped answering any DevTools evaluation until the end of the run, in both two-core jobs of run 50348108460 (from about 850 s and about 1210 s), never with one core; the same single-threaded guest command took 2.9 times as long as on one core. The cause is not known (`docs/progress/M5.md`, 2026-12-18).
- **The guest's TLS handshake to a real site can exceed 15 s.** In 3 of 8 `android-online` jobs on 2026-12-18 the handshake took 16.4-25.7 s, longer than Cloudflare's 15 s, and the site closed the connection. A visitor's first page on such a site has the same limit. ADR 0075 measured 4-9 s on a quiet guest and 22 s when a background burst lands on the handshake, and wrote down the fix for later (a snapshot made with internet) ([ADR 0094](../adr/0094-ci-checks-that-check.md), [ADR 0075](../adr/0075-tls-handshake-time-in-the-guest.md)).
- **Exclusives accept ABA.** Still open; see "Exclusives" under "Correctness and verification".
- **Fuzzing is in place since 2026-12-19 (ADR 0100).** The APK parser is bounded and fuzzed since 2026-12-19 (ADR 0100's amendment). Still open: a nightly schedule, the instruction decoder under a coverage-guided fuzzer; see "Fuzzing" under "Security".
- **The first visit at 50 Mbit/s against B1's target.** At 50 Mbit/s the ready-made phone's download alone took 122-125 s (ADR 0090, demo phone, DevTools throttling), while `docs/PLAN.md` B1's proposed target is the phone on screen within 30 s at 50 Mbit/s. With the whole snapshot downloaded first (the default), that target cannot be met at that rate; the target and lazy restore (#2) are the owner's to weigh.
- **Cold starts of system apps.** Settings and Clock take 5 to 10 s to show from a drawer tap the first time in a session (a restore starts them cold again): emulation speed, not a stuck app (`docs/progress/M4.md`, 2026-12-18).
