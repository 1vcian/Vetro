# Vetro — plan and status

Source: original plan plan.docx (2026-09-24, not versioned). This file is the working copy:
milestones are marked complete **only** when the exit command passes in CI.

## Vision in brief

Android 15 (API 35) arm64 from AOSP, with microG, emulated in the browser by our own
ARM64 CPU (interpreter + JIT to WASM), on a platform that copies QEMU's
"virt" board. Analysis (syscalls, Binder, TLS, ART) happens from the emulator,
invisible to apps. First target: Chrome/Edge desktop.

### 1.0 success criteria

The first release ([below](#first-release)) is a 0.x release and comes
before 1.0; these criteria are for 1.0 itself.

- Home screen in under 15 s from a cached snapshot, on Chrome or Edge desktop.
- Dropped APK: it installs and is usable with mouse and keyboard.
- Reference set of 30 apps (20 F-Droid, 10 well-known ones without Play Integrity):
  launch, login, navigation.
- Every network request in clear text, attributed to process and library, tied
  on the timeline to the user action.
- Every access to sensitive data recorded by decoding Binder.
- Export to HAR, pcap and JSON.

### Out of scope for 1.0

Play Store / original GMS / Play Integrity; heavy 3D games; iPhone and
mobile Safari; any mandatory cloud component.

## First release

Decided by the owner on 2026-12-05 ([ADR 0085](adr/0085-first-release-scope.md)).

**What it is.** The first release is the phone itself, running well in
three places:

1. **In the browser**: the phone runs inside a desktop Chrome or Edge tab,
   on the visitor's own computer, with nothing installed.
2. **On a Raspberry Pi**: Vetro Connect runs the same phone with QEMU and
   the Pi's hardware virtualisation (KVM); the page, in a browser on another
   computer, is its screen.
3. **On a computer, with Vetro Connect**: the same on macOS, Windows or
   Linux, with the computer's hardware virtualisation where it has one
   (Apple silicon, ARM64 Linux; Windows on ARM64 is not verified) and
   QEMU's slower software emulation otherwise (Intel and AMD computers).

**What it is not.** The analysis work (milestones M7 to M10: the network
inspector, Binder and privacy, code tracing, record and replay) is the
second step. It stays in this plan and in the product exactly as it is
today: nothing that exists is removed, no feature, panel or document. It
does not decide when the first release ships, and its milestones keep the
state shown in [Status](#status).

**Its number.** The first release is a 0.x release. Every release stays at
0.x until there are no known bugs, nothing is left to improve, and the
owner says so; only then does 1.0 come (its criteria are
[above](#10-success-criteria)). The work goes gradually: one criterion
after another, each closed by a measurement or a test.

**How to read the tables.** "Today" is the latest value written down in
the repository, with its source and date; "not measured yet" means nothing
in the repository measures it. "How" is the existing command or test, or
"to build" when there is none. **Every target is a proposal**: the owner
read them on 2026-12-05 and found the plan fine; a target can still be
adjusted once its first measurement on the reference computer exists. "Build VM" is the project's Linux build
machine (8 threads, no graphics card: Chrome draws with its software
renderer); "hosted runners" are GitHub's 4-thread Linux machines. Neither
is an ordinary desktop computer.

**The reference computer.** The browser targets are measured on the
owner's M2 Pro Mac (the owner's choice, 2026-12-05; he agreed to
measurement runs on it). Until its numbers exist, the build VM and the
hosted runners stand in for it, and their numbers say so.

### In the browser

| # | Criterion | What is measured | How | Today (source, date) | Target (proposal) |
|---|---|---|---|---|---|
| B1 | A usable phone after Start, first visit | Seconds from pressing Start to the phone on screen, and to the phone accepting commands (adb ready), with the ready-made phone downloaded | `tools/aosp/live-path.mjs --visit first` (on the build VM through `tools/remote/vm-run.sh`; on hosted runners by pushing an `android-run/<name>` branch) | Phone on screen 22-25 s after Start, download included; 4 cores running at 38 s (build VM, Chrome; docs/user/speed-and-cores.md and ADR 0074, 2026-12-03). Ready in 18.9 and 19.8 s from the VM's local copy of the files (docs/progress/M4.md, 2026-12-04). On a limited line: ready after 131 s at 50 Mbit/s and 304 s at 20 Mbit/s; 22 s and 47 s with lazy restore (now on main behind `?lazy=1`, ABI 27, `c636fa2`, ADR 0078; default decision waits for `.lazy` side files on the next image). Ordinary computer: not measured yet | On screen within 30 s at 50 Mbit/s, on the reference computer |
| B2 | A usable phone after Start, later visit | Seconds from Start to the phone on screen and to adb ready, from the phone saved in the browser | `tools/aosp/live-path.mjs --visit second` | Restore 7.1-7.3 s, adb ready 24.3-27.0 s (build VM, one core, 3 runs; ADR 0066, 2026-12-02) | On screen within 10 s, adb ready within 20 s |
| B3 | The first action right after the phone appears | Seconds from the press to Settings showing its content, the first time | `tools/aosp/live-path.mjs` (its Settings step); right after the phone shows: `tools/aosp/first-action.sh` (ADR 0084) | Right after the phone shows, build VM, 4 cores: a tap on Settings to Settings' window 60.4 s, 43.8 s with the guest cores brought online first (ADR 0084, 2026-12-05; image `c60d1ad` on main brings 4 cores online in 3.2-3.6 s via `vetro-files`). About 10 s on the live site, about 4 s on a phone already warm (the owner's observation, 2026-12-05; not written down elsewhere). Build VM: 7.8-8.5 s with 4 cores, 11.0-11.9 s with 2, 15.5-59.1 s with 1 (Chrome; ADR 0042, 2026-12-03, before the install-freeze fix of 2026-12-04). M2 Pro Mac, 1 core, an older image: 19.63 s, against 1.91 s in Android's own SDK emulator (docs/research/m4-android-host-comparison.csv, 2026-11-27) | Within 5 s on the reference computer (what a warm phone does today) |
| B4 | Install and open a catalog app | Seconds from the press in the Apps panel to the app installed, and from its icon to its first screen | `tools/aosp/live-path.mjs` (its Minesweeper step); `tests/web/browser-catalog.mjs` | Installed in 9.7-11.9 s, opened in 6.3-8.5 s (hosted runners, one core, 5 runs; ADR 0067, 2026-12-03). Installed in 28.7 and 29.8 s with two phones sharing the build VM (docs/progress/M4.md, 2026-12-04) | Installed within 15 s, opened within 5 s, on the reference computer |
| B5 | Several installs in a row with 4 cores, no stall | Every catalog app installed and opened, one after another, for several rounds; the phone's clock keeps moving and each app opens | `tools/aosp/soak-installs.mjs` (verdict unit-tested in `tests/web/unit.mjs`) | Done (2026-12-07, build VM, 4 cores, image `c60d1ad`, docs/progress/M4.md): 9 installs in a row (`minesweeper`, `flowit`, `chromium` x 3 rounds), 5 of 5 clean runs without a stall (45/45 consecutive installs; `00202`, `00210`, `00212`, `00214` all `VERDICT PASS` in 37m53s-39m05s, memory flat at 3450-3604 MiB from round 2; plus `00200` 9/9 installed and opened in 38m28s before the `guestSecs` field fix) | 9 installs in a row (3 apps, 3 rounds) with 4 cores; 5 of 5 runs without a stall |
| B6 | The user's whole path stays fast with several cores | Seconds for five actions from a ready-made phone (app drawer, Settings, Home, a catalog app opened, Home) | `tools/aosp/live-path.mjs` | 36-42 s with 4 cores, 46-49 s with 2, 76-118 s with 1 (build VM; ADR 0042, 2026-12-03). The freeze fix makes 2 cores 13 % slower: 73.2 s to 82.7 s in another set of runs (docs/progress/M4.md, 2026-12-04). Two remedies tried and rejected on 2026-12-05: a fixed slack stalled installs, a bounded one made installs about 7 % slower (ADR 0042 amendment of 2026-12-05, branch `smp/horizon-slack`) | No freeze is the requirement; the cost is published with the other numbers (X4); winning it back is not a condition of the release |
| B7 | A 30-minute session without a freeze | Every tap answered and the phone's clock moving over 30 minutes of use | `tools/aosp/soak-session.mjs` (verdict unit-tested in `tests/web/unit.mjs`) | Done (2026-12-07, build VM, image `c60d1ad`, docs/progress/M4.md): 3 of 3 `VERDICT PASS` with 1 core (`00203`, `00204`, `00206`: 56-57/57 ticks answered, memory flat at 2431 MiB) and 3 of 3 `VERDICT PASS` with 4 cores (`00205`, `00207`, `00208`: 57/57 ticks answered at ~360-580 ms, memory flat at 2498-2520 MiB) | 30 minutes, 3 of 3 runs, with 1 and with 4 cores |
| B8 | Short taps register | Share of short taps (a quick click) that the phone sees, on a slow computer | `tests/web/browser-taps.mjs` (short clicks of 50, 100 and 200 ms on Settings entries, read from `dumpsys window`); `tests/web/taps.mjs` measures the time from a press to the screen changing on a test app | Build VM, one core, 2026-12-05: 60 of 60 registered (20 at each length), 24 of 24 in the criterion's own run (docs/progress/M4.md). The failure seen earlier that day came from the target, not the tap: "Connected devices" crashes Settings on image fc198d7 | 20 of 20 short taps registered with one core on the build VM |
| B9 | Screen rotation | An app that wants landscape turns the screen, and the page follows | `tests/web/browser-rotation.mjs` (ADR 0081) | Done on main (`984dad5`, 2026-12-06): on by default with `RotationTurn`, verified on VM jobs 00184/00185 and live (`00192-livecheck-agent`). On image `c60d1ad` the landscape `light` phone draws Android's nav keys at rotation 0 and falls back to the page's keys when turned; replaced by a native true tablet + vertical phone in the next image | The rotation test green in CI on main |
| B10 | A clear message for visitors without desktop Chrome or Edge | The page says what is missing instead of failing silently | `tests/web/browser-live.mjs` | Done (2026-12-06): "This browser cannot run Vetro" or "This browser may not run Vetro well" (`docs/user/troubleshooting.md`); every row of the browser table (desktop Chrome/Edge, Firefox, Safari macOS, iPad desktop-class Safari, iPhone, Android phone, Android tablet) covered in `tests/web/unit.mjs` and `tests/web/browser-live.mjs` | Every row of the browser table in docs/user/troubleshooting.md covered by the test (Firefox and Android phones included) |
| B11 | Phones embedded on other sites | Cores that run in an embedded phone, and its speed against the ordinary page | `tests/web/android-dip-embed.mjs --compare`; the first visit's reload: `tests/web/isolation-first-visit.mjs` | Several cores where Chrome supports Document-Isolation-Policy, one core otherwise (ADR 0076, 2026-12-05; docs/user/embedding.md) | Several cores where the browser allows it, one otherwise, both checked by a test |

### On a Raspberry Pi

| # | Criterion | What is measured | How | Today (source, date) | Target (proposal) |
|---|---|---|---|---|---|
| R1 | The phone starts and is usable on a Raspberry Pi 4 | Minutes from Connect's start to the home screen; seconds to open Settings; an app installed from the catalog | `tools/aosp/connect-path.mjs --attach` (checklist in `docs/progress/M7.md`) | Works, "slow but it works" (the owner's Pi 4 with 2 GB, KVM, 2 cores, 1280 MiB for the phone, Connect 0.1.1-rc.3; docs/progress/M7.md, 2026-12-03). Timed run on rc.6: waiting for the owner's Pi run | It starts and is usable (home screen, Settings, an app installed and opened), with the measured numbers published as they are. The Pi must work; speed is not the bar (the owner, 2026-12-05) |
| R2 | An install guide a newcomer can follow | Someone who has not seen the project goes from a blank microSD card to the phone on another computer's screen, without help | A walk-through by a newcomer, written down in docs/progress | The steps exist in docs/user/internet.md ("A computer without a screen", one SSH tunnel); never followed by a newcomer | One newcomer succeeds, and the guide is fixed wherever they got stuck |
| R3 | Which Pi models are supported | The boards the release promises | A run on each board named | Pi 4 with 2 GB only (above); a Pi 5 not tried | The guide names the boards tried, with their numbers |

A public demo phone hosted on a Pi is not part of the first release.

### On a computer, with Vetro Connect

| # | Criterion | What is measured | How | Today (source, date) | Target (proposal) |
|---|---|---|---|---|---|
| C1 | Speed through Connect | Start to home, Settings, an app installed and opened; on macOS, Windows and Linux, with hardware virtualisation (Apple silicon, ARM64 Linux) and without it (Intel and AMD). Windows on ARM64: not verified (QEMU has WHPX for ARM guests only from 11.0; no run yet) | `tools/aosp/connect-path.mjs` (`tools/aosp/connect-path-vm.sh` on the build VM) | Hardware virtualisation met on M2 Pro Mac (HVF, QEMU 11.1.3, 2026-12-06; `docs/progress/M7.md`): home 44.5 s first start (34 s download) / 6.2 s later start, Settings 0.7-0.8 s, Minesweeper installed 2.3 s / opened 0.9 s. Software emulation (TCG, build VM Linux x64, QEMU 10.0.0, Connect 0.1.1-rc.6, 2026-12-07, job `00215-connect-tcg-agent`): home 554.6 s fresh / 339.9 s warm (image cached), Minesweeper installed 12.1-14.7 s / opened 7.4-7.8 s, Flowit installed 6.8-9.1 s / opened 6.5-6.6 s with rotation 3 | Every row measured and published. With hardware virtualisation: home within 60 s, Settings within 2 s (Android's own emulator did 1.91 s on the M2 Pro). Without it: measured and published, no bar |
| C2 | The packages for every platform checked | Each of the six packages (Windows, macOS, Linux; x64 and arm64) starts, and runs the phone to its home screen | `.github/workflows/connect.yml` (`phone=true` runs `tools/aosp/connect-path.mjs --home-only` on each platform's runner) | Done for `0.1.1-rc.6` (`47590154157`, 2026-12-06; `docs/progress/M7.md`): all six packages (windows-x64 326 s, windows-arm64 403 s, linux-x64 219 s, linux-arm64 345 s, macos-arm64 291 s, macos-x64 579 s) reached the home screen under TCG | All six run the phone to the home screen, recorded for the version that ships |
| C3 | A stable release, not a release candidate | The Connect version the docs and the Downloads page name | `gh release list` | 0.1.0 is the only stable release (2026-11-16) and predates running the phone locally; the latest is the prerelease 0.1.1-rc.6 (2026-12-06); Downloads and user guide updated to rc.6 | A stable 0.1.x, marked Latest, named everywhere |
| C4 | Rotation in Connect's viewer | The viewer follows the phone into landscape and back | `relay/test/connect-viewer.mjs` (rotation 3, 1 and 0 + touch mapping) | Done on main (ADR 0081 amendment): `vetro_connect/machine.py` follows display rotation over adb (`ROTATION_LOG`), `viewer/display.js` rotates the screen and maps touches through `toPhysical`, covered in `relay/test/connect-viewer.mjs` (both `/machine/` and `/machine/app/`) | The same rotation as in the browser, with a test |

### Release mechanics

| # | Criterion | How | Today (source, date) | Target (proposal) |
|---|---|---|---|---|
| X1 | 0.x version numbers | Release notes and tags | The web app has no version of its own (the Rust workspace says 0.0.0); Connect is at 0.1.x; phone images are named after their build (`image-fc198d7-r2`) | One 0.x number for the release, shown on the page and on the Downloads page: 0.2.0 unless the owner changes it (Connect is already at 0.1) |
| X2 | The Downloads page | `tests/web/pages.mjs` and the unit tests over `web/site/downloads/data.json` | Live, built from data.json: Connect 0.1.1-rc.5, image fc198d7 revision 2 with its ready-made phones and sources (ADR 0073; docs/progress/M10.md, 2026-12-04) | It names the release's stable Connect and image, with checksums |
| X3 | The image bucket behind the project's own domain | A ready-made phone downloaded through that domain on the live site | The files come from a `pub-….r2.dev` address (docs/user/faq.md). The product track below names `assets.vetro.lol` (phase B2); the site itself is at 1vcian.me | Served from a domain of the project's (which one is the owner's call), the old address kept working for a while |
| X4 | Published numbers up to date | The numbers in README "Speed and cores" and docs/user/speed-and-cores.md, each dated | Measured on 2026-12-02 and 2026-12-03, before the freeze fix (2 cores 13 % slower) and before the revision-2 phones. Every "Settings settled" number published so far ended at Settings' splash screen, not at its window (ADR 0084): to measure again | Every number measured again on the release's build, with its date |
| X5 | User docs that match the release | A read-through against the release; the unit tests that tie the guide's table of ready-made phones to the image release | The docs ask for Connect 0.1.1-rc.4 or later; the rest was brought up to date on 2026-12-04 (docs/progress/M10.md) | Every version, number and step in docs/user matches the release |

### Known open items

In the browser:

- The fix for the install freeze costs about 13 % on the 2-core user path; two remedies were tried and rejected on 2026-12-05. No freeze is the requirement; the cost is published, and winning it back is not a condition of the release (B6).
- The first action right after the phone shows: `vetro-files` CPU request is on main with image `c60d1ad` (cores 0–3 online in 3.6 s live, `00192-livecheck-agent`, 2026-12-06); small prefetch lists come with the next image's phones (B3).
- Large app saves/restores (`storage-full-stop`, `save-streamed`, `restore-pulled`, ADR 0088 steps 1b–3, ABI 25–26) and the small-hosts core rule (`auto` = 1 core below 6 host threads, ADR 0042) landed on main (`114ec58`, 2026-12-06).
- **Two native form factors for the next image (owner's decision, 2026-12-06):** replace the landscape phone (`light`) and drop `1280×800` in favour of two native devices where Android handles navigation keys in every rotation without Launcher3 patches: (1) a true tablet (`sw600dp`), **default on the main page** because it is larger and easier to read, and (2) the vertical phone (`phone-light`). Both selectable on the main page and via an iframe parameter, leaving **three** ready-made snapshots per image on the bucket (plain phone, demo phone with apps, tablet).
- Three Settings screens ("Connected devices", "Accessibility", "Safety & emergency") crash on images `fc198d7` and `c60d1ad`: fix written on branch `aosp/settings-no-bluetooth`, to be built into the next image (B8).
- The phone has no sound device and the page has no volume buttons: one item, the last on the list.
- Lazy restore (the phone starts before all of its memory has arrived) is merged with main at ABI 27 behind `?lazy=1` (branch `snapshot/lazy-restore`); side files for the final phones and default/adaptive mode still to decide (B1).
- Catalog apps shipped with their code already checked (dex metadata), for a quicker first start: proposed (ADR 0083, branch `android/compiled-apps`) (B4).

On a Raspberry Pi and on a computer with Connect:

- No measured numbers through Connect on any computer (R1, C1).
- No stable Connect release that runs the phone locally (C3).

### Not in the first release (step two)

M7 (network and timeline), M8 (Binder and privacy), M9 (code tracing and
scripting) and M10 (record and replay, and 1.0). They stay in the product
and in this plan unchanged, with their current state in
[Status](#status); their work is scheduled after the first release.

## Status

| Milestone | Status | Exit command |
|---|---|---|
| M0 Scaffolding and oracle | **completed** (CI green, 2026-09-24) | `VETRO_REQUIRE_ORACLE=1 tools/ci.sh` |
| M1 AArch64 CPU interpreter | **completed** (CI green, 2026-09-24) | per-instruction tests + 200 random programs identical to qemu-aarch64 (ADR 0006) |
| M2 Linux user syscalls | **completed** (CI green, 2026-09-25) | 355 LTP tests, BusyBox and RISU identical to the oracle in the linux job (ADR 0010) |
| M3 System mode and kernel | **completed** (CI green, 2026-09-25) | Linux 6.18 up to the shell with a log identical to QEMU; 95 kselftests with identical outcomes (ADR 0011) |
| M4 JIT to WASM | **completed** (CI green, 2026-09-26) | M1/M2 tests with the JIT, interpreter-JIT parity, boot with the JIT in V8 3.85 s ≤ native interpreter 4.36 s (ADR 0012, 0013); since then: guest cores in parallel, one Worker each (ADR 0042), sharing their JIT code (ADR 0068) and with the WebGL GPU on core 0's thread (ADR 0069): Android's cold boot in Chrome 1.5x sooner with 2 cores on 4 host threads, 2.1x with 4 on 8; one ready-made phone per profile made with 4 cores, the extra ones parked and switched on by the page (ADR 0074), `cpus=auto` the default (4 from 8 host threads, 2 from 6, else 1, rule of 2026-12-06; 1 without cross-origin isolation); the JIT hint for first visits published with the snapshots and on by default (ADR 0064) |
| M5 Android boot | **completed** (CI green, nightly runs 36394450927, 36537949359, 36685171496 on 2026-09-28/29/30: home in Chrome from the prebuilt snapshot, adb install of an APK that opens and reacts to touch; weekly cold boot in Chrome 36309967821; image 64fcd35, ADR 0022, 0028, 0031, 0032; current image fc198d7, native code for plain ARMv8.0, default since 2026-12-03, ADR 0066) | home in Chrome, adb install of an APK |
| M6 Snapshots and installation | **completed** (CI green, same nightly runs: second start under 15 s from the saved snapshot, APK installed from the page without a command line; prebuilt snapshot and app catalog, ADR 0015, 0017, 0031, 0033; since then: app installs without dex2oat, ADR 0067, and no compaction of cached apps, ADR 0070) | home < 15 s from the snapshot, a dropped APK installs |
| M7 Network and timeline | **in progress** (capture, pcapng, HTTP, decoders, HAR on the BusyBox guest, ADR 0016; network inspector and input→effects timeline in the web app on the Linux guest, ADR 0023; guest introspection from the outside, ADR 0027; TLS hooks and Binder+privacy decoder from the outside, ADR 0029; real internet through the network gateway in `relay/`, ADR 0048: the guest's HTTPS reaches real servers (Android verified on a hosted runner: the browser app on an HTTPS page, a catalog app's request), so the TLS endpoint is no longer needed for the exit; the gateway runs on the user's own computer (Vetro Connect, Python, `relay/py`, ADR 0050: the owner's choice of 2026-11-15 over Cloudflare; on a server, the Node gateway, also as a Docker container; the never-deployed Cloudflare Worker was removed on 2026-12-02, ADR 0065), the sinkhole is the mode without it; Vetro Connect 0.1.0 is released (macOS arm64 and Windows x64; Android through it verified on a hosted runner, run 43949935831); Vetro Connect 0.1.1-rc.4 (prerelease) is built for six platforms (Windows, macOS and Linux, each x64 and arm64) and also runs the same Android image on the user's computer with QEMU ("Run Android on this computer", the site as its screen, ADR 0050 amendments), confirmed by the owner on a Raspberry Pi 4 under KVM; missing: the 10-app test on Android from a snapshot, paused) | 10 apps with HTTPS in clear text and tied to the action, HAR reopenable |
| M8 Binder and privacy | **in progress** (file manager on the Linux guest: daemon over vsock, client, web panel, ADR 0020; editing SQLite rows with SQL in the guest, WAL, SharedPreferences as a table, non-UTF-8 names, ADR 0021) | test app: every access detected, decoy identifier tracked, app files visible and editable live |
| M9 Code tracing and scripting | — | method hook, dynamic dex saved, adapted Frida script |
| M10 Record & replay, 1.0 | **in progress** (core: record & replay and jump to a machine instruction, ADR 0019; in the browser: record, downloadable and reloadable log, keyframes in OPFS, identical replay, jump with registers and memory, ADR 0023; device profiles without an AOSP rebuild (screen, density, RAM, serial, SKU, time zone, device name; app and `vetro boot`), ADR 0035; user guide in `docs/user`, on the site under `docs/`; embedded phones on other sites and the live demo with one shared demo snapshot, ADR 0052; graphics diagnostics and captures, ADR 0071; texture swizzle on WebGL2, ADR 0072) | identical replay, 30 apps, 1.0 criteria |

## Milestones

### M0 — Scaffolding and oracle
- **Goal:** repository, CI and comparison with QEMU working from the start.
- **Deliverables:** repo structure, CLAUDE.md, native and WASM CI, QEMU and RISU
  callable from tests.
- **Exit:** `cargo test` green; a test that launches QEMU and reads its output
  passes in CI.

### M1 — AArch64 CPU interpreter
- **Goal:** run user ARM64 code, slow but correct.
- **Deliverables:** decoder and interpreter for integers, memory, branches, conditions;
  static ELF loader; the CLI runner executes a binary.
- **Exit:** per-instruction suite green; on at least 200 random RISU programs
  the final registers match qemu-aarch64.

### M2 — Linux user syscalls
- **Goal:** real arm64 Linux programs in user mode.
- **Deliverables:** SVC handling, basic syscalls (files, memory, threads, clock)
  mapped onto the host; first syscall tracer.
- **Exit:** user mode LTP selection green; static arm64 BusyBox runs the
  main commands; correct syscall log.

### M3 — System mode and kernel boot
- **Goal:** arm64 Linux kernel up to the shell.
- **Deliverables:** EL0/EL1, stage 1 MMU, GICv3, timer, UART, minimal virtio-blk and
  virtio-net, device tree, kernel loader.
- **Exit:** kernel with initramfs to the shell with a scripted boot; kselftest
  selection green in the guest.

### M4 — JIT to WASM
- **Goal:** workable performance.
- **Deliverables:** block translation into WASM modules, cache, invalidation on
  modified code, fallback to the interpreter in hard cases.
- **Exit:** M1 and M2 tests green with the JIT; kernel boot under the threshold set
  in M3; no interpreter-JIT difference on the differential set.

### M5 — Android boot
- **Goal:** Android home screen in the browser.
- **Deliverables:** AOSP 15 arm64 images; block disk via HTTP Range with
  OPFS cache; virtio-gpu 2D on WebGPU; virtio-input; adb over a virtio channel;
  network sinkhole.
- **Exit:** home in Chrome; adb sees the device; adb install of a simple
  APK, the app opens and reacts to touch.

### M6 — Snapshots and installation
- **Deliverables:** full save/restore; snapshot of booted Android;
  APK drag and drop; copy-on-write layer.
- **Exit:** from the second boot, home < 15 s; a dropped APK installs and
  opens without a command line.

### M7 — Network analysis and timeline
- **Deliverables:** TLS hooks on BoringSSL and Conscrypt; JSON, protobuf and
  form decoding; network inspector; input→effects timeline; HAR and pcap export.
- **Exit:** on 10 apps from the set every HTTPS call is in clear text and tied
  to the action; the HAR reopens in another tool.

### M8 — Binder and privacy
- **Deliverables:** Binder decoder with AIDL mapping; privacy inspector; decoy
  data tracked all the way to the network; file manager for the foreground app.
- **File manager:** panel next to the screen that follows the foreground
  app (detected by the Binder decoder on ActivityTaskManager) and shows
  its file tree: `/sdcard/Android/data/<package>`,
  `/sdcard/Android/media/<package>` and the private data
  `/data/data/<package>` (`/data/user/0`, `/data/user_de/0`). Live
  updates when the app creates or changes files; opening with viewers for
  text, JSON, SharedPreferences XML, SQLite (tables), images and
  hex; live editing with immediate save in the guest.
  Constraints: reads and writes go through the guest kernel (a Vetro daemon on
  virtio-vsock with the root privileges of the userdebug image, not direct
  access to the ext4/f2fs image, which with the guest running would corrupt the
  file system); the file's owner, permissions and SELinux context are
  preserved; every user edit is an input recorded at the single
  point of M10, so replay stays identical. The mechanism becomes an ADR
  before the code.
- **Exit:** on our own test app every expected access shows up; a
  decoy identifier is detected when it goes out on the network; the file manager shows the
  files the test app writes within 1 s, and an edit made from the panel
  (a value in the SharedPreferences and a row of a SQLite database) is
  read by the app after the activity restarts.

### M9 — Code tracing and scripting
- **Deliverables:** ART introspection from the emulator; native tracing with
  symbols; detection of dynamic dex/libraries; Frida-like scripting API.
- **Exit:** a script hooks a method and records the calls; a dex
  loaded at runtime is saved; an example Frida script runs with
  minimal changes.

### M10 — Record & replay and 1.0
- **Deliverables:** deterministic recording and replay; jump to an event with
  the memory and registers of that moment; device profiles; reports; user docs.
- **Exit:** identical replay with return to the exact moment of a call;
  30 apps pass the basic flows; 1.0 criteria met.

## Suggested apps (owner's list, 2026-09-27; delivered through the in-page catalog)

Apps offered to users (as APKs with pinned versions and SHA-256, like
microG), each with its licence recorded
and, where required, its source published next to the image:

| App | Source | Licence | Notes |
|---|---|---|---|
| ~~**Jenny** (local-first AI agent)~~ | https://github.com/flagdizero/jenny-android-ai-agent (release APK, v0.11.0 as of 2026-09-27) | AGPL-3.0 | **Removed from the catalog on 2026-12-03 at the owner's request** (it needs internet access and an API key or a local model to be useful; ADR 0033, amendment). Before that: redistributed unmodified with the exact source tag linked. |
| **Chromium** (latest stable) | official Chromium builds for Android arm64 (e.g. the Chromium snapshot `ChromePublic.apk`), or a trusted open build | BSD-3 plus third-party notices | Large APK and heavy at runtime (its own JIT): measure the effect on image size, snapshot size and speed. Name it Chromium, never Chrome. Keep the version current with each image release. |
| **A couple of games** | to be chosen later; prefer open-source games (F-Droid) with redistributable licences and 64-bit arm64 builds | per game | Pick light 2D games that run well with software rendering (SwiftShader) and one CPU. |

Rules: only apps whose licence allows redistribution; pinned hashes; no
Google apps or trademarks; each addition is measured (image size, snapshot
size, boot time) and gets a short note in `docs/progress/M5.md`. The list is
built into the next AOSP rebuild (the VM is started by the owner when a
batch is ready).


**Update (2026-09-27): in-page app catalog instead of preinstalling
everything.** One base snapshot for everyone (small, fast to download);
the web app shows a catalog of suggested apps with an **Install** button
that downloads the APK and installs it into the running guest through the
in-page ADB client (the same path as drag and drop), with a progress bar.
- APKs mirrored on our R2 (the origins don't send CORS headers), pinned
  versions and SHA-256, verified before install.
- Catalog = a JSON file on R2 (name, icon, description, size, licence,
  source link, minimum image version), updatable without touching the site
  or the snapshot.
- Installed apps persist in the user's disk overlay and local snapshot
  (OPFS).
- Only redistributable apps; AGPL/GPL apps show the source link in the card.
- Nothing is preinstalled beyond the system components (microG). Jenny,
  Chromium and games are all offered through the catalog ("advanced" for
  heavy ones). The table above lists the catalog's first entries (Jenny was
  removed from the catalog on 2026-12-03 at the owner's request).
- Plans: Free gets the basic catalog; Pro gets curated analysis sets.

**Done (2026-09-27, ADR 0033):** the Apps panel in the Android mode and
`tools/catalog/add.mjs` (fetch from the official origin, verify, read
package/version/icon, upload to R2, update `catalog/v1.json`). First
entries on R2: Jenny 0.11.0 (AGPL-3.0-only, unmodified release, source tag
linked; its trademark policy allows the name for unmodified builds, never
implying endorsement), Flowit 4.3 (GPL-3.0-only) and Minesweeper 1.2.3
(Privacy Friendly, GPL-3.0-or-later) from F-Droid with the exact source
tarball linked, and Chromium 155.0.8059.0 (BSD-3-Clause, snapshot 1697569
at the 155 stable branch point, 364 MiB, "advanced").

**Update (2026-12-03):** Jenny removed from the catalog at the owner's
request (it needs internet access and an API key to be useful);
`tools/catalog/remove.mjs` takes an entry out of `catalog/v1.json` (its APK
and icon stay on R2). The catalog now offers Flowit, Minesweeper and, under
"Advanced apps", Chromium (ADR 0033, amendment of 2026-12-03).

## Product track: open core, server and plans (decided 2026-09-26)

The owner's direction: this repository becomes **private** (the full
product), and a new **public open-source repository** carries the community
edition. A server provides accounts, plans and the paid features. Domain:
**vetro.lol** (the owner is buying it). Everything is in English.

### Repositories

| Repository | Visibility | Contents |
|---|---|---|
| `vetro` (this one, renamed e.g. `vetro-pro`) | private | everything: core, Pro analysis modules, server, infrastructure, AOSP build |
| `vetro` (new) | public, open source | core emulator (CPU, MMU, JIT, platform, machine, net, snapshot), community web app, Android image build scripts, docs |

- The public repository is **generated from the private one** (an export
  script with an allow-list of paths and a clean history), not maintained by
  hand, so the two never drift. Public contributions come back through the
  same script, under a CLA.
- Licence of the public repo: an OSI licence (to be decided by ADR:
  **AGPL-3.0** protects against someone hosting it as a competing service;
  Apache-2.0 maximises adoption). Pro code stays proprietary.
- GPL (kernel) and Apache (AOSP, microG) obligations apply to every edition.

### Architecture split (needs an ADR before code)

- A **plugin boundary** in the core: capture, tracing hooks and introspection
  primitives stay open; the high-level Pro analyses (TLS plaintext, Binder
  decoding and privacy inspector, ART introspection, scripting, replay
  jump-to-event UI, reports) become separate crates and a separate WebAssembly
  module.
- The Pro module is **downloaded after login**, served by the server with a
  signed, expiring licence token. The client can be cracked like any
  client-side code, so the real value sits in the service (below), and
  licence terms cover the rest.

### Server (vetro.lol)

| Host | Role |
|---|---|
| `vetro.lol` | landing page, pricing, docs |
| `app.vetro.lol` | the web app (with COOP/COEP headers, which also unlocks WASM threads/multi-core) |
| `api.vetro.lol` | accounts, auth, plans, licence tokens, sessions, team sharing, reports |
| `assets.vetro.lol` | images, prebuilt snapshots and Pro modules (Cloudflare R2 behind a custom domain) |
| (none: the user's computer) | the network gateway: the guest's real internet through Vetro Connect on `127.0.0.1` (ADR 0050). A hosted gateway for visitors without the program is the Node one (`relay/src/node.mjs`, also as the Docker container `relay/compose.yaml`) on a small server (ADR 0065: no Cloudflare Worker) |

- Suggested stack, cheap and close to what we already use: Cloudflare (DNS,
  Pages for the site and app with custom headers, Workers + D1/Durable Objects
  for the API, R2 for assets). Alternative: a small VPS for the API.
- Payments through a merchant of record (Paddle or Lemon Squeezy) so EU VAT
  is handled for us; Stripe if we prefer to handle VAT ourselves.
- Auth: email magic link plus GitHub/Google login; teams with roles.
- Privacy by design: emulation and analysis stay in the user's browser;
  the server stores only what the user explicitly saves or shares.

### Plans (starting hypothesis, to validate with pricing research)

| Plan | Price (hypothesis) | For whom | Includes |
|---|---|---|---|
| **Free** | €0 | curious users, students | Vetro in the browser with our Android image, APK drag and drop, basic network capture, file manager, local snapshots |
| **Pro** | ~€15/month (≈€150/year) | security researchers, privacy auditors, app developers | HTTPS in clear text, Binder/privacy inspector, ART and scripting, replay with jump-to-event, HAR/pcap/JSON reports, cloud-saved sessions, always-updated images and prebuilt snapshots |
| **Team** | ~€40/user/month | agencies, QA and security teams | Pro + shared sessions and reports, team workspace, device profiles, curated app sets, priority support |
| **Enterprise** | on request | companies, regulated environments | self-hosted/on-premise build, custom images and profiles, SSO, SLA, commercial licence |

Possible extras: an education discount, a free Pro trial, pay-per-report for
one-off audits.

### Phases

1. **B1 — Preparation (now, no user-visible change):** licence ADR, plugin
   boundary ADR, export script for the public repo, trademark search for
   "Vetro", acceptable use policy, CLA text.
   *Status (2026-09-27):* ADR 0034 (licence and open/closed boundary)
   **proposed, decision by the owner** (proposal: AGPL-3.0-only + CLA).
   Export script `tools/export/public.sh` with the allow-list
   `tools/export/allow.txt` done: the non-strict export builds and passes
   its tests on the build VM (except 14 busybox oracle cases that fail the
   same way in the unexported tree: the VM lacks binfmt_misc for
   qemu-aarch64, see `docs/progress/product.md`); `--strict` still fails on 17 links from public
   to private code (Pro analysis in `vetro-machine`, `vetro-wasm`,
   `vetro-cli`, the web app), to cut in B3 with the plan in ADR 0034.
   Drafts in `docs/legal/`: CLA, acceptable use policy, trademark note
   (all to be checked by a professional; the clearance search itself is
   still to do). Still open: the plugin boundary ADR.
2. **B2 — Domain and hosting:** vetro.lol on Cloudflare DNS; site and app on
   Cloudflare Pages with COOP/COEP; R2 on `assets.vetro.lol`. GitHub Pages is
   retired (it's only free for public repositories).
3. **B3 — Public repository:** first export, CI on public runners, README
   and docs for contributors.
4. **B4 — Server and plans:** API (accounts, teams, licence tokens), payment
   provider, Pro module delivery, cloud sessions.
5. **B5 — Launch:** landing page, pricing page, docs, launch after M8 (Pro
   features working on real apps).
   The first release ([First release](#first-release), ADR 0085) is a
   separate, earlier 0.x release of the emulator alone and does not wait
   for this launch.

### Before making this repository private

- **CI cost:** GitHub Actions is free and unlimited only for public
  repositories. Private repositories get a monthly minute quota, and the
  arm64 runners used by the `linux` and `boot` jobs are billed. Options: keep
  the heavy CI on the public repository (the core lives there), self-hosted
  runners (for example the build VM), or a paid plan.
- **GitHub Pages** needs a paid plan on private repositories: move the site
  to Cloudflare Pages first (phase B2).
- R2 artifacts and the build VM are unaffected.

## Agent team

| Agent | Folders | Active in |
|---|---|---|
| Architect | `docs/`, interfaces between crates | all |
| CPU | `crates/vetro-cpu`, `crates/vetro-mmu`, `tests/isa` | M1–M4 |
| JIT | `crates/vetro-jit`, `tests/diff` | M4, then maintenance |
| Platform | `crates/vetro-platform`, `guest/kernel`, `tests/boot` | M3, M5 |
| Guest | `guest/aosp`, `guest/image` | M5–M6 |
| Network | `crates/vetro-net`, `relay/` | M3, M7 |
| Analysis | `crates/vetro-analysis`, `crates/vetro-snapshot` | M2, M7–M10 |
| Web | `web/` | M5–M10 |
| Quality | `tests/`, `.github/`, `tools/` | all |

Up to M4: a single agent per session. Parallelism from M5.

## Main risks

JIT with subtle bugs (parity mandatory); AOSP boot blocked by missing
devices (BusyBox → kernel → Android); performance (JIT early, snapshots);
browser memory (memory64, configurable RAM); fragile AOSP build
(dedicated machine, versioned artifacts); emulator detection
(credible profiles, invisible introspection); proprietary TLS (search by
signatures); legal issues (AOSP + microG only, kernel sources published).
Full detail in the original plan (plan.docx, not versioned).
