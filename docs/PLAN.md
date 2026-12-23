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

Decided on 2026-12-05 ([ADR 0085](adr/0085-first-release-scope.md)).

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
0.x until there are no known bugs, nothing is left to improve; only then does 1.0 come (its criteria are
[above](#10-success-criteria)). The work goes gradually: one criterion
after another, each closed by a measurement or a test.

**How to read the tables.** "Today" is the latest value written down in
the repository, with its source and date; "not measured yet" means nothing
in the repository measures it. "How" is the existing command or test, or
"to build" when there is none. **Every target is a proposal** (reviewed 2026-12-05); a target can still be
adjusted once its first measurement on the reference computer exists. "Build VM" is the project's Linux build
machine (8 threads, no graphics card: Chrome draws with its software
renderer); "hosted runners" are GitHub's 4-thread Linux machines. Neither
is an ordinary desktop computer.

**The reference computer.** The browser targets are measured on an M2 Pro Mac. Until its numbers exist, the build VM and the
hosted runners stand in for it, and their numbers say so.

### In the browser

| # | Criterion | What is measured | How | Today (source, date) | Target (proposal) |
|---|---|---|---|---|---|
| B1 | A usable phone after Start, first visit | Seconds from pressing Start to the phone on screen, and to the phone accepting commands (adb ready), with the ready-made phone downloaded | `tools/aosp/live-path.mjs --visit first` (on the build VM through `tools/remote/vm-run.sh`; on hosted runners by pushing an `android-run/<name>` branch) | M2 Pro Mac, live site (`160cb2d`, `tablet-light`, 4 cores, the Mac's own connection, not limited to 50 Mbit/s; the 742 MB phone downloaded in about 8 s): on screen 15.0 and 15.4 s, adb ready 19.5 and 20.1 s (2026-12-10, two runs, docs/progress/M4.md); 16.3 s on screen in one run on 2026-12-09. Again after the deploys of 2026-12-19 (same Mac and tool, two first visits): on screen 15.8 and 16.2 s (download 8.5 and 9.3 s), adb ready 19.9 and 21.5 s (docs/progress/M10.md). At 50 Mbit/s (DevTools throttling, the demo phone, ADR 0090, 2026-12-18) the download alone took 122-125 s. Through one shaped line on hosted runners (ADR 0105, 2026-12-19, run 50531158510, medians of 3, seconds from the page opening, which starts the phone by itself): at 50 Mbit/s on screen 126.8 s (demo) and 131.5 s (tablet), adb ready 134.7 and 150.9 s; at 20 Mbit/s (demo) 312.4 and 319.7 s. Lazy restore (`?lazy=1`, ADR 0078) put the phone on screen at 22 s (50 Mbit/s) and 52 s (20 Mbit/s), but the first action came no sooner (run 50537472643: the demo's first app 170 s against 169 s eager at 50 Mbit/s, 374 against 386 s at 20) and had no outcome within 60-90 s when asked right after the phone showed; measured and **not made the default** (ADR 0105). Not met with either; a start held for the first-use set would still miss it by 60-70 s at 50 Mbit/s (computed, ADR 0105). Earlier build VM Chrome numbers: 22-25 s (2026-12-03), 18.9-19.8 s from local mirror (2026-12-04) | On screen within 30 s at 50 Mbit/s, on the reference computer |
| B2 | A usable phone after Start, later visit | Seconds from Start to the phone on screen and to adb ready, from the phone saved in the browser | `tools/aosp/live-path.mjs --visit second` | M2 Pro Mac, live site (`160cb2d`, `tablet-light`, 4 cores): on screen 7.5 and 7.0 s, adb ready 10.6 and 10.1 s (2026-12-10, two runs, docs/progress/M4.md); 7.5 s in one run on 2026-12-09. Within both targets on the reference computer. Build VM 1-core reference: restore 7.1-7.3 s, adb ready 24.3-27.0 s (ADR 0066, 2026-12-02) | On screen within 10 s, adb ready within 20 s |
| B3 | The first action right after the phone appears | Seconds from the press to Settings showing its content, the first time | `tools/aosp/live-path.mjs` (its Settings step); right after the phone shows: `tools/aosp/first-action.sh` (ADR 0084) | M2 Pro Mac, live site (`160cb2d`, 4 cores, 2026-12-10, two runs per visit, docs/progress/M4.md), about a minute after the phone shows: Settings started by intent, first change 2.4-3.2 s, settled 4.4-5.7 s (the tap on its drawer icon did not open Settings in these runs, so the tap itself is not measured; on 2026-12-18 the cause was found in the tool, which tapped beside the tablet's drawer: the taps open the app, docs/progress/M4.md); app drawer settled 1.11-1.18 s. The tap itself, 2026-12-19, live site, first visits, about a minute after the phone shows: Settings from its drawer icon, first change 5.6 and 4.3 s, settled 8.8 and 7.5 s; app drawer settled 1.10 and 1.06 s (docs/progress/M10.md). 3 s after the demo phone shows, with the prefetch lists of ADR 0090 on the live site: Minesweeper 12.0 and 10.6 s, 0.4 and 0.5 s of it waiting for the disk (16.8-20.8 s before the lists; docs/progress/M10.md). Right after the phone shows, build VM, 4 cores: a tap on Settings to Settings' window 60.4 s, 43.8 s with the guest cores brought online first (ADR 0084, 2026-12-05; image `c60d1ad` on main brings 4 cores online in 3.2-3.6 s via `vetro-files`). About 10 s on the live site, about 4 s on a phone already warm (an observation on the live site, not a measurement, 2026-12-05). Build VM: 7.8-8.5 s with 4 cores, 11.0-11.9 s with 2, 15.5-59.1 s with 1 (Chrome; ADR 0042, 2026-12-03, before the install-freeze fix of 2026-12-04). M2 Pro Mac, 1 core, an older image: 19.63 s, against 1.91 s in Android's own SDK emulator (docs/research/m4-android-host-comparison.csv, 2026-11-27) | Within 5 s on the reference computer (what a warm phone does today) |
| B4 | Install and open a catalog app | Seconds from the press in the Apps panel to the app installed, and from its icon to its first screen | `tools/aosp/live-path.mjs` (its Minesweeper step); `tests/web/browser-catalog.mjs` | M2 Pro Mac, live site (`160cb2d`, 4 cores): Minesweeper installed in 8.1 and 9.3 s, opened 3.4 and 5.5 s after the install (first change), 2.0 s on second visits (2026-12-10, two runs, docs/progress/M4.md); installed in 8.3 s in one run on 2026-12-09. Again on 2026-12-19 (two first visits, docs/progress/M10.md): installed in 6.7 and 7.1 s, opened (settled) 3.5 and 3.3 s after the install, later starts 2.18-2.35 s. Installs within the target; opening within 5 s in three of the four runs (5.5 s once). Hosted runners 1-core reference: installed in 9.7-11.9 s, opened in 6.3-8.5 s (ADR 0067, 2026-12-03) | Installed within 15 s, opened within 5 s, on the reference computer |
| B5 | Several installs in a row with 4 cores, no stall | Every catalog app installed and opened, one after another, for several rounds; the phone's clock keeps moving and each app opens | `tools/aosp/soak-installs.mjs` (verdict unit-tested in `tests/web/unit.mjs`) | Done (2026-12-07, build VM, 4 cores, image `c60d1ad`, docs/progress/M4.md): 9 installs in a row (`minesweeper`, `flowit`, `chromium` x 3 rounds), 5 of 5 clean runs without a stall (45/45 consecutive installs; `00202`, `00210`, `00212`, `00214` all `VERDICT PASS` in 37m53s-39m05s, memory flat at 3450-3604 MiB from round 2; plus `00200` 9/9 installed and opened in 38m28s before the `guestSecs` field fix) | 9 installs in a row (3 apps, 3 rounds) with 4 cores; 5 of 5 runs without a stall |
| B6 | The user's whole path stays fast with several cores | Seconds for five actions from a ready-made phone (app drawer, Settings, Home, a catalog app opened, Home) | `tools/aosp/live-path.mjs` | 36-42 s with 4 cores, 46-49 s with 2, 76-118 s with 1 (build VM; ADR 0042, 2026-12-03). The freeze fix makes 2 cores 13 % slower: 73.2 s to 82.7 s in another set of runs (docs/progress/M4.md, 2026-12-04). Two remedies tried and rejected on 2026-12-05: a fixed slack stalled installs, a bounded one made installs about 7 % slower (ADR 0042 amendment of 2026-12-05, branch `smp/horizon-slack`). Hosted runners (4 threads), 2026-12-19, with the guest speed adjusted in parallel (ADR 0103): the five actions summed 27.5-31.6 s with two cores at the automatic speed against 35.6-39.9 s with one core in the same pushes (runs 50502999856, 50505579760); four cores 25.7-31.1 s automatic against 29.8-44.3 s at speed 1 (run 50519945129); a guest CPU bench on two cores ran one thread in 34 and 42.5 s (medians) against 61 and 51.5 s on one core. M2 Pro Mac, four cores online: one guest thread 29.8 and 30.0 s against 92.0 and 91.4 s at speed 1 (ADR 0103 amendment, 2026-12-19) | No freeze is the requirement; the cost is published with the other numbers (X4); winning it back is not a condition of the release |
| B7 | A 30-minute session without a freeze | Every tap answered and the phone's clock moving over 30 minutes of use | `tools/aosp/soak-session.mjs` (verdict unit-tested in `tests/web/unit.mjs`) | `160cb2d` live site (`https://1vcian.me/Vetro/app/`, `tablet-light`, 4 cores, WebGL, build VM, 2026-12-09): `VERDICT PASS`, one run reported by the owner's session, no job id (docs/progress/M4.md) (restore 30.1 s, 56/56 ticks answered at ~600–750 ms, `adb=true`, guest clock +1803 s in 1792 s wall time, memory completely flat at 2492 MiB from tick 24 to 56). Earlier `c60d1ad` runs (2026-12-07): 3/3 PASS with 1 core and 3/3 PASS with 4 cores. Longer sessions (80 minutes of ordinary use, `live-path.mjs --loop`, hosted runners, 2026-12-19, ADR 0104): with two of four cores online the renderer crashed at Chrome's 8 GiB data limit on Linux after 20-41 min in 5 of 6 runs; fixed (parked cores are posted no JIT modules): 0 crashes in 10 runs, `VmData` flat over the last 30 min, at most 5948-6504 MiB; one core and four cores online at most 5670 and 6269 MiB (runs 50501857791, 50506807021, 50515743995, 50525249021) | 30 minutes, 3 of 3 runs, with 1 and with 4 cores |
| B8 | Short taps register | Share of short taps (a quick click) that the phone sees, on a slow computer | `tests/web/browser-taps.mjs` (short clicks of 50, 100 and 200 ms on Settings entries, read from `dumpsys window`); `tests/web/taps.mjs` measures the time from a press to the screen changing on a test app | Build VM, one core, 2026-12-05: 60 of 60 registered (20 at each length), 24 of 24 in the criterion's own run (docs/progress/M4.md). The failure seen earlier that day came from the target, not the tap: "Connected devices" crashes Settings on image fc198d7. GitHub's hosted runners (`phone-tests.yml`, ADR 0094, 2026-12-18): 20 of 20; the drawer case, 6 of 6 taps opened the app (docs/progress/M4.md and M5.md) | 20 of 20 short taps registered with one core on the build VM |
| B9 | Screen rotation | An app that wants landscape turns the screen, and the page follows | `tests/web/browser-rotation.mjs` (ADR 0081) | Done on main (`984dad5`, 2026-12-06): on by default with `RotationTurn`, verified on VM jobs 00184/00185 and live (`00192-livecheck-agent`). On image `c60d1ad` the landscape `light` phone draws Android's nav keys at rotation 0 and falls back to the page's keys when turned; replaced by a native true tablet (`tablet-light`) and a vertical phone (`phone-light`) in image `160cb2d`, the default since 2026-12-08 | The rotation test green in CI on main |
| B10 | A clear message for visitors without desktop Chrome or Edge | The page says what is missing instead of failing silently | `tests/web/browser-live.mjs` | Done (2026-12-06): "This browser cannot run Vetro" or "This browser may not run Vetro well" (`docs/user/troubleshooting.md`); every row of the browser table (desktop Chrome/Edge, Firefox, Safari macOS, iPad desktop-class Safari, iPhone, Android phone, Android tablet) covered in `tests/web/unit.mjs` and `tests/web/browser-live.mjs`. Firefox 161 and Safari 27.2 measured on hosted runners on demand (`browser-run.yml`, ADR 0101, 2026-12-19): Firefox passed every phase at Chrome's speed; Safari restored the phone but drew nothing on the runners' virtual Macs (F2) and runs one core on the site (F1). Since 2026-12-20 desktop Firefox gets no notice, and other non-Chromium desktop browsers the warning "Vetro is made for desktop Chrome and Edge, and also runs in Firefox. If it does not start or is very slow in this browser, you can try Vetro Connect on your computer." (ADR 0101 amendment; `browser-matrix.mjs` checks it) | Every row of the browser table in docs/user/troubleshooting.md covered by the test (Firefox and Android phones included) |
| B11 | Phones embedded on other sites | Cores that run in an embedded phone, and its speed against the ordinary page | `tests/web/android-dip-embed.mjs --compare`; the first visit's reload: `tests/web/isolation-first-visit.mjs` | Several cores where Chrome supports Document-Isolation-Policy, one core otherwise (ADR 0076, 2026-12-05; docs/user/embedding.md) | Several cores where the browser allows it, one otherwise, both checked by a test |

### On a Raspberry Pi

| # | Criterion | What is measured | How | Today (source, date) | Target (proposal) |
|---|---|---|---|---|---|
| R1 | The phone starts and is usable on a Raspberry Pi 4 | Minutes from Connect's start to the home screen; seconds to open Settings; an app installed from the catalog | `tools/aosp/connect-path.mjs --attach` (checklist in `docs/progress/M7.md`) | Works, "slow but it works" (Raspberry Pi 4 with 2 GB RAM, KVM, 2 cores, 1280 MiB for the phone; reported working by the owner on Connect 0.1.1 + `160cb2d`, 2026-12-08, no job id (docs/progress/M7.md); experimental — timed run pending) | It starts and is usable (home screen, Settings, an app installed and opened), with the measured numbers published as they are. The Pi must work; speed is not the bar |
| R2 | An install guide a newcomer can follow | Someone who has not seen the project goes from a blank microSD card to the phone on another computer's screen, without help | A walk-through by a newcomer, written down in docs/progress | The steps exist in docs/user/internet.md ("A computer without a screen", one SSH tunnel); never followed by a newcomer | One newcomer succeeds, and the guide is fixed wherever they got stuck |
| R3 | Which Pi models are supported | The boards the release promises | A run on each board named | Pi 4 with 2 GB only (above); a Pi 5 not tried | The guide names the boards tried, with their numbers |

A public demo phone hosted on a Pi is not part of the first release.

### On a computer, with Vetro Connect

| # | Criterion | What is measured | How | Today (source, date) | Target (proposal) |
|---|---|---|---|---|---|
| C1 | Speed through Connect | Start to home, Settings, an app installed and opened; on macOS, Windows and Linux, with hardware virtualisation (Apple silicon, ARM64 Linux) and without it (Intel and AMD). Windows on ARM64: not verified (QEMU has WHPX for ARM guests only from 11.0; no run yet) | `tools/aosp/connect-path.mjs` (`tools/aosp/connect-path-vm.sh` on the build VM) | Hardware virtualisation met on M2 Pro Mac (HVF, QEMU 11.1.3, 2026-12-06; `docs/progress/M7.md`): home 44.5 s first start (34 s download) / 6.2 s later start, Settings 0.7-0.8 s, Minesweeper installed 2.3 s / opened 0.9 s. Software emulation (TCG, build VM Linux x64, QEMU 10.0.0, Connect 0.1.1-rc.6, 2026-12-07, job `00215-connect-tcg-agent`): home 554.6 s fresh / 339.9 s warm (image cached), Minesweeper installed 12.1-14.7 s / opened 7.4-7.8 s, Flowit installed 6.8-9.1 s / opened 6.5-6.6 s with rotation 3 | Every row measured and published. With hardware virtualisation: home within 60 s, Settings within 2 s (Android's own emulator did 1.91 s on the M2 Pro). Without it: measured and published, no bar |
| C2 | The packages for every platform checked | Each of the six packages (Windows, macOS, Linux; x64 and arm64) starts, and runs the phone to its home screen | `.github/workflows/connect.yml` (`phone=true` runs `tools/aosp/connect-path.mjs --home-only` on each platform's runner) | **Done for `0.1.1` + `160cb2d` / `cdn.1vcian.me` (run `48196250158`, 2026-12-09, docs/progress/M7.md):** all 6 packages (windows-x64, windows-arm64, linux-x64, linux-arm64, macos-arm64, macos-x64) booted Android to the home screen cleanly (`release=skipped`, checksums unchanged) | All six run the phone to the home screen, recorded for the version that ships |
| C3 | A stable release, not a release candidate | The Connect version the docs and the Downloads page name | `gh release list` | Done (2026-12-08): **Vetro Connect 0.1.1** published as stable (`connect-v0.1.1`, all 6 OS/arch packages + SHA-256) with `160cb2d`, F-Droid catalog, glass controls, and `160 dpi` tablet mode; Downloads and user guide updated to 0.1.1 | A stable 0.1.x, marked Latest, named everywhere |
| C4 | Rotation in Connect's viewer | The viewer follows the phone into landscape and back | `relay/test/connect-viewer.mjs` (rotation 3, 1 and 0 + touch mapping) | Done on main (ADR 0081 amendment): `vetro_connect/machine.py` follows display rotation over adb (`ROTATION_LOG`), `viewer/display.js` rotates the screen and maps touches through `toPhysical`, covered in `relay/test/connect-viewer.mjs` (both `/machine/` and `/machine/app/`) | The same rotation as in the browser, with a test |

### Release mechanics

| # | Criterion | How | Today (source, date) | Target (proposal) |
|---|---|---|---|---|
| X1 | 0.x version numbers | Release notes and tags | The web app has no version of its own (the Rust workspace says 0.0.0); Connect is at 0.1.x; phone images are named after their build (`image-160cb2d`) | One 0.x number for the release, shown on the page and on the Downloads page: 0.2.0 (Connect is already at 0.1) |
| X2 | The Downloads page | `tests/web/pages.mjs` and the unit tests over `web/site/downloads/data.json` | Done (2026-12-08): live, built from `data.json`: **Vetro Connect 0.1.1** (stable) and **image `160cb2d`** with all 3 verified snapshots (`tablet-light`, `phone-light`, `demo` — `check-phones.mjs` 14/14 PASS, reported by the owner's session; the per-phone table is in the `image-160cb2d` release notes) and GPL sources | It names the release's stable Connect and image, with checksums |
| X3 | The image bucket behind the project's own domain | A ready-made phone downloaded through that domain on the live site | Done (2026-12-08): served from **`https://cdn.1vcian.me`** (Cloudflare R2 custom domain, CORS + Cache Rule verified with `HTTP/2 206` Range GET on `.snap`/`super.img` and `HIT` on manifest/small files) | Served from a domain of the project's |
| X4 | Published numbers up to date | The numbers in README "Speed and cores" and docs/user/speed-and-cores.md, each dated | 2026-12-10: README "Speed and cores", docs/user/speed-and-cores.md and the landing page lead with the figures measured on an M2 Pro Mac on the live site with image `160cb2d` (two runs per visit, docs/progress/M4.md); the build VM's and hosted runners' tables (cold boot, five actions, 2026-12-02/03) are kept below them, labelled as slow test machines without a GPU. 2026-12-19: README checked against the records; the live-site first visit measured again on the M2 Pro after the deploys (docs/progress/M10.md), and the Settings row now a tap. 2026-12-20: README, docs/user/speed-and-cores.md and this table gained the measurements of 2026-12-19 (the guest CPU bench with the cores in parallel, ADR 0103; 80-minute sessions, ADR 0104; first visits at 20 and 50 Mbit/s and lazy restore, ADR 0105), each with its source. Not measured: a cold boot on a desktop computer; a first visit at 50 Mbit/s on the reference computer (measured on hosted runners only, B1) | Every number measured again on the release's build, with its date |
| X5 | User docs that match the release | A read-through against the release; the unit tests that tie the guide's table of ready-made phones to the image release | Done (2026-12-08): `README.md`, `docs/user/*`, and `/downloads/` aligned to `image-160cb2d`, `cdn.1vcian.me`, `Vetro Connect 0.1.1`, F-Droid catalog, and `Any (Auto)` memory scanner. Audited again against the code on 2026-12-10 (tablet default, sound and volume keys, rotation source, the cores rule, URL parameters, which downloads are hash-checked); the development CA in the image is disclosed in docs/user/privacy.md; added `SECURITY.md`, `docs/threat-model.md` and `docs/fidelity.md` | Every version, number and step in docs/user matches the release |

### Known open items

The gaps found by the pre-launch review of 2026-12-10 (verification, the browser's page lifecycle, the first half minute of a first visit, security) are listed in [`docs/research/post-launch-roadmap.md`](research/post-launch-roadmap.md) ("Findings from the pre-launch review"), and for readers in [`docs/threat-model.md`](threat-model.md) and [`docs/fidelity.md`](fidelity.md).

In the browser:

- The fix for the install freeze costs about 13 % on the 2-core user path; two remedies were tried and rejected on 2026-12-05. No freeze is the requirement; the cost is published, and winning it back is not a condition of the release (B6).
- The first action right after the phone shows: `vetro-files` CPU request is on main with image `c60d1ad` (cores 0–3 online in 3.6 s live, `00192-livecheck-agent`, 2026-12-06); small prefetch lists come with the next image's phones (B3). **Update 2026-12-18/19:** the prefetch lists ship with the site instead, no new image needed ([ADR 0090](adr/0090-first-half-minute-of-a-first-visit.md)); on the live site the first app's disk wait went from 7-9 s to under 0.5 s, and the 10-12 s left are adb and the slow restored guest (ADR 0084). Lists for the app phones (`apps/<id>/`) are missing.
- Large app saves/restores (`storage-full-stop`, `save-streamed`, `restore-pulled`, ADR 0088 steps 1b–3, ABI 25–26) and the small-hosts core rule (`auto` = 1 core below 6 host threads, ADR 0042) landed on main (`114ec58`, 2026-12-06).
- **Two native form factors for the next image (decided 2026-12-06, shipped in `160cb2d`):** replace the landscape phone (`light`) and drop `1280×800` in favour of two native devices where Android handles navigation keys in every rotation without Launcher3 patches: (1) a true tablet (`sw600dp`), **default on the main page** because it is larger and easier to read, and (2) the vertical phone (`phone-light`). Both selectable on the main page and via an iframe parameter, leaving **three** ready-made snapshots per image on the bucket (plain phone, demo phone with apps, tablet).
- Three Settings screens ("Connected devices", "Accessibility", "Safety & emergency") that crashed on `fc198d7` and `c60d1ad` are **fixed in `160cb2d`** (checked on the live site `1vcian.me/Vetro/` from the M2 Pro Mac, log kept outside the repository, docs/progress/M5.md: 17/17 top-level Settings entries open with zero crashes, 2026-12-09).
- Audio (`virtio-snd`) and volume controls are shipped in `160cb2d`.
- **Next image:** without the two development-CA patches (`external/conscrypt`, `system/ca-certificates`): the CA's private key was deleted on 2026-12-10 (ADR 0030 status update); images up to `160cb2d` still trust the certificate (disclosed in docs/user/privacy.md). The TLS sinkhole of ADR 0029 needs a new decision.
- Lazy restore stays opt-in (`?lazy=1`, ABI 27). **Measured on 2026-12-19 and not made the default** ([ADR 0105](adr/0105-lazy-restore-as-the-default.md)): an order of first use now ships with the site, and the fetcher no longer makes a fault wait 3 s, but the restored phone touches 55-65 % of its stored RAM within 2-5 guest seconds, so at 50 Mbit/s the phone shows at 22 s and its first action still waits for most of the download. Reopened only by faults served before the background download, ready-made phones with less RAM to bring, or a rule for where lazy pays.
- Catalog apps shipped with their code already checked (dex metadata), for a quicker first start: proposed (ADR 0083, on branch `android/compiled-apps`, not on main) (B4).
- Landed on 2026-12-18 and 2026-12-19: the page lifecycle, with saves when the page is hidden and a way back after a crash ([ADR 0091](adr/0091-page-lifecycle.md)); HTTPS in clear from outside for TLS 1.3, Conscrypt and WebView on `160cb2d` ([ADR 0092](adr/0092-tls-secrets-from-outside.md)); an `ISB` drops code another core rewrote ([ADR 0093](adr/0093-isb-drops-stale-code.md)); Chrome tests that run in CI, and the build VM's phone tests on hosted runners ([ADR 0094](adr/0094-ci-checks-that-check.md), [0096](adr/0096-gpu-snapshot-test-reads-every-batch.md)); a diagnostic report the visitor shows and sends himself ([ADR 0095](adr/0095-diagnostic-report.md)); a saved phone exported to a file and imported back ([ADR 0097](adr/0097-saved-phone-export-and-import.md)); the clipboard both ways and any file dropped on the phone ([ADR 0098](adr/0098-clipboard-and-file-drop.md)); downloads that go quiet abandoned and resumed ([ADR 0099](adr/0099-downloads-that-go-quiet.md)).
- Landed on 2026-12-19 and 2026-12-20: fuzzing of the readers of untrusted bytes, eight findings fixed, and the APK parser bounded ([ADR 0100](adr/0100-fuzzing.md)); Firefox and Safari measured on demand ([ADR 0101](adr/0101-firefox-and-safari-runs.md)), and since 2026-12-20 no notice for desktop Firefox (its amendment); the renderer crash with two cores on a 4-thread host, the JIT budget split by the cores that run ([ADR 0102](adr/0102-two-cores-on-small-hosts.md)); the guest speed adjusted with the cores in parallel ([ADR 0103](adr/0103-guest-speed-with-the-cores-in-parallel.md)); parked cores posted no JIT modules, 80-minute sessions without a crash ([ADR 0104](adr/0104-renderer-memory-over-an-hour.md)); lazy restore measured, not made the default ([ADR 0105](adr/0105-lazy-restore-as-the-default.md)); a virtio interrupt edge lost with four cores, which left adb dead in 4 of 60 four-core runs, fixed: 0 in 60 after ([ADR 0106](adr/0106-adb-silent-with-four-cores.md)); HTTPS in clear and the scanner's Freeze with the cores in parallel (both saw no process before; the cores now run in turns during a TLS search), Record refused on the phone with a sentence instead of a trap, file requests answered after a pause, and the phone test `analysis` ([ADR 0109](adr/0109-recording-refused-without-room-and-files-during-pause.md)); a second tab waits for the first ([ADR 0091](adr/0091-page-lifecycle.md) amendment); disk reads wait for the network instead of failing ([ADR 0099](adr/0099-downloads-that-go-quiet.md) amendments); the F-Droid APK Worker's checks, in the repository and not deployed ([ADR 0089](adr/0089-sound-tablet-default-and-project-domains.md) amendment).
- Open (details in [`docs/research/post-launch-roadmap.md`](research/post-launch-roadmap.md), "Open findings"): Launcher3's taskbar tip covers the first app on every visit to the tablet until its ready-made phone is saved again (a cold boot, not a new image); the tablet in portrait draws its keys over the app (next image); the guest's TLS handshake to a real site exceeds 15 s in about a third of hosted-runner runs (ADR 0075, 0106); B1 at 50 Mbit/s is not met (126.8-131.5 s on hosted runners, ADR 0105); **record and replay cannot start on the Android phone** (its first keyframe does not fit in the module's memory; found 2026-12-20; the page refuses it with a sentence, ADR 0109; works with the Linux demo); HTTPS in clear with the cores in parallel measured on an M2 Pro Mac only (CI's runners run one core); with `?lazy=1` a reload during the restore can boot cold (OPFS handle still open); any app in the phone can reach `vetro-files` (threat model; next image); the renderer's margin under Chrome's 8 GiB is 2 GiB in 7 of 10 long two-core runs (dead JIT code waiting for core 0's collector, ADR 0104); a parked core's Worker never returns to its event loop (ADR 0104); Chrome on Windows and macOS and hosts with 6-7 threads not measured for memory (ADR 0102, 0104); Safari runs one core on the site and drew nothing on the runners' virtual Macs (ADR 0101 F1, F2); the disk's written clusters and the page's 4 GiB: measured, nothing built (ADR 0107, in progress); the F-Droid Worker's deployment and a rate limit (owner).

On a Raspberry Pi and on a computer with Connect:

- R1: the Pi 4 works ("slow but it works") but has no timed run yet; R2 (a newcomer following the guide) and R3 (a Pi 5) are not done.
- C1: Windows on ARM64 is not verified; the other rows are measured (above).

### Not in the first release (step two)

M7 (network and timeline), M8 (Binder and privacy), M9 (code tracing and
scripting) and M10 (record and replay, and 1.0). They stay in the product
and in this plan unchanged, with their current state in
[Status](#status); their work is scheduled after the first release.

### Dropped

Owner decisions, not to be reopened without new facts:

- A native host running the same `.wasm` under wasmtime, and an ARM-to-ARM native JIT: cancelled by the owner on 2026-12-01 (they would only match the browser's speed; headless runs go through Node).
- A public, queued demo phone hosted on a Raspberry Pi: dropped by the owner on 2026-12-05. Raspberry Pi support stays, with the bar "it works" and no speed target (R1-R3).

## Status

| Milestone | Status | Exit command |
|---|---|---|
| M0 Scaffolding and oracle | **completed** (CI green, 2026-09-24) | `VETRO_REQUIRE_ORACLE=1 tools/ci.sh` |
| M1 AArch64 CPU interpreter | **completed** (CI green, 2026-09-24) | per-instruction tests + 200 random programs identical to qemu-aarch64 (ADR 0006) |
| M2 Linux user syscalls | **completed** (CI green, 2026-09-25) | 355 LTP tests, BusyBox and RISU identical to the oracle in the linux job (ADR 0010) |
| M3 System mode and kernel | **completed** (CI green, 2026-09-25) | Linux 6.18 up to the shell with a log identical to QEMU; 95 kselftests with identical outcomes (ADR 0011) |
| M4 JIT to WASM | **completed** (CI green, 2026-09-26) | M1/M2 tests with the JIT, interpreter-JIT parity, boot with the JIT in V8 3.85 s ≤ native interpreter 4.36 s (ADR 0012, 0013); since then: guest cores in parallel, one Worker each (ADR 0042), sharing their JIT code (ADR 0068) and with the WebGL GPU on core 0's thread (ADR 0069): Android's cold boot in Chrome 1.5x sooner with 2 cores on 4 host threads, 2.1x with 4 on 8; one ready-made phone per profile made with 4 cores, the extra ones parked and switched on by the page (ADR 0074), `cpus=auto` the default (4 from 8 host threads, 2 from 6, else 1, rule of 2026-12-06; 1 without cross-origin isolation); the JIT hint for first visits published with the snapshots and on by default (ADR 0064); a translated `ISB` drops the code another core rewrote, found by the cross-core tests of 2026-12-18 (ADR 0093); two cores on a 4-thread host: the renderer's 8 GiB limit, the JIT budget split by the running cores (ADR 0102); the guest speed adjusted with the cores in parallel (ADR 0103); parked cores posted no JIT modules (ADR 0104); a lost virtio interrupt edge with four cores (ADR 0106) |
| M5 Android boot | **completed** (CI green, nightly runs 36394450927, 36537949359, 36685171496 on 2026-09-28/29/30: home in Chrome from the prebuilt snapshot, adb install of an APK that opens and reacts to touch; weekly cold boot in Chrome 36309967821; image 64fcd35, ADR 0022, 0028, 0031, 0032; then image fc198d7, native code for plain ARMv8.0, default from 2026-12-03, ADR 0066; the current default is image 160cb2d, since 2026-12-08; since then: the Chrome tests run in CI and the build VM's phone tests on hosted runners, ADR 0094; the clipboard both ways and any file dropped on the phone, ADR 0098; Firefox and Safari measured on demand on hosted runners, ADR 0101) | home in Chrome, adb install of an APK |
| M6 Snapshots and installation | **completed** (CI green, same nightly runs: second start under 15 s from the saved snapshot, APK installed from the page without a command line; prebuilt snapshot and app catalog, ADR 0015, 0017, 0031, 0033; since then: app installs without dex2oat, ADR 0067, and no compaction of cached apps, ADR 0070; the page lifecycle with saves when the page is hidden, ADR 0091; a saved phone exported to a file and imported back, ADR 0097) | home < 15 s from the snapshot, a dropped APK installs |
| M7 Network and timeline | **in progress** (capture, pcapng, HTTP, decoders, HAR on the BusyBox guest, ADR 0016; network inspector and input→effects timeline in the web app on the Linux guest, ADR 0023; guest introspection from the outside, ADR 0027; TLS hooks and Binder+privacy decoder from the outside, ADR 0029; real internet through the network gateway in `relay/`, ADR 0048: the guest's HTTPS reaches real servers (Android verified on a hosted runner: the browser app on an HTTPS page, a catalog app's request), so the TLS endpoint is no longer needed for the exit; the gateway runs on the user's own computer (Vetro Connect, Python, `relay/py`, ADR 0050, 2026-11-15; on a server, the Node gateway, also as a Docker container; the never-deployed Cloudflare Worker was removed on 2026-12-02, ADR 0065), the sinkhole is the mode without it; Vetro Connect 0.1.0 is released (macOS arm64 and Windows x64; Android through it verified on a hosted runner, run 43949935831); Vetro Connect 0.1.1 (stable, 2026-12-08; C2, C3 above) is built for six platforms (Windows, macOS and Linux, each x64 and arm64) and also runs the same Android image on the user's computer with QEMU ("Run Android on this computer", the site as its screen, ADR 0050 amendments), verified on a Raspberry Pi 4 under KVM; HTTPS in clear from outside, with no CA in the guest: TLS 1.3 secrets found in the app's memory, on the M3 guest and on Android 160cb2d in the browser (Conscrypt, WebView), the Network panel's Decrypt HTTPS, ADR 0092, 2026-12-18; missing: the 10-app test on Android from a snapshot, paused; TLS 1.2) | 10 apps with HTTPS in clear text and tied to the action, HAR reopenable |
| M8 Binder and privacy | **in progress** (file manager on the Linux guest: daemon over vsock, client, web panel, ADR 0020; editing SQLite rows with SQL in the guest, WAL, SharedPreferences as a table, non-UTF-8 names, ADR 0021; Binder decoder with AIDL mapping and privacy inspector from the outside, ADR 0029, docs/progress/M8.md; the file manager on the Android phone, through `vetro-files` in the image, checked by hand on 2026-12-20: a SQLite row and a SharedPreferences file edited and read back by the apps, and by the phone test `analysis`, `tests/web/android-analysis.mjs`, ADR 0109) | test app: every access detected, decoy identifier tracked, app files visible and editable live |
| M9 Code tracing and scripting | — | method hook, dynamic dex saved, adapted Frida script |
| M10 Record & replay, 1.0 | **in progress** (core: record & replay and jump to a machine instruction, ADR 0019; in the browser: record, downloadable and reloadable log, keyframes in OPFS, identical replay, jump with registers and memory, ADR 0023; device profiles without an AOSP rebuild (screen, density, RAM, serial, SKU, time zone, device name; app and `vetro boot`), ADR 0035; user guide in `docs/user`, on the site under `docs/`; embedded phones on other sites and the live demo with one shared demo snapshot, ADR 0052; graphics diagnostics and captures, ADR 0071; texture swizzle on WebGL2, ADR 0072; prefetch lists for the first half minute of a first visit, ADR 0090; a diagnostic report the visitor shows and sends himself, ADR 0095; downloads that go quiet abandoned and resumed, and disk reads that wait for the network, ADR 0099; fuzzing, ADR 0100; lazy restore measured and not made the default, ADR 0105; record and replay works on the Linux guest, and on the Android phone recording cannot start yet, its first keyframe not fitting in the module's memory, found 2026-12-20, and the page refuses it with a sentence, ADR 0109) | identical replay, 30 apps, 1.0 criteria |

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

## Suggested apps (2026-09-27; delivered through the in-page catalog)

Apps offered to users (as APKs with pinned versions and SHA-256, like
microG), each with its licence recorded
and, where required, its source published next to the image:

| App | Source | Licence | Notes |
|---|---|---|---|
| ~~**Jenny** (local-first AI agent)~~ | https://github.com/flagdizero/jenny-android-ai-agent (release APK, v0.11.0 as of 2026-09-27) | AGPL-3.0 | **Removed from the catalog on 2026-12-03** (it needs internet access and an API key or a local model to be useful; ADR 0033, amendment). Before that: redistributed unmodified with the exact source tag linked. |
| **Chromium** (latest stable) | official Chromium builds for Android arm64 (e.g. the Chromium snapshot `ChromePublic.apk`), or a trusted open build | BSD-3 plus third-party notices | Large APK and heavy at runtime (its own JIT): measure the effect on image size, snapshot size and speed. Name it Chromium, never Chrome. Keep the version current with each image release. |
| **A couple of games** | chosen on 2026-09-27: Flowit and Minesweeper (Privacy Friendly), from F-Droid (below); prefer open-source games with redistributable licences and 64-bit arm64 builds | per game | Pick light 2D games that run well with software rendering (SwiftShader) and one CPU. |

Rules: only apps whose licence allows redistribution; pinned hashes; no
Google apps or trademarks; each addition is measured (image size, snapshot
size, boot time) and gets a short note in `docs/progress/M5.md`. The list is
built into the next AOSP rebuild (the build VM is started when a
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
- Nothing is preinstalled beyond the system components (microG). The Apps panel ships the searchable F-Droid catalog (4,100+ compatible open-source apps), an Installed tab, and Featured apps (Flowit, Minesweeper, and Chromium under "Advanced apps").

**Done (2026-09-27, ADR 0033):** the Apps panel in the Android mode and
`tools/catalog/add.mjs` (fetch from the official origin, verify, read
package/version/icon, upload to R2, update `catalog/v1.json`). First
entries on R2: Jenny 0.11.0 (AGPL-3.0-only, unmodified release, source tag
linked; its trademark policy allows the name for unmodified builds, never
implying endorsement), Flowit 4.3 (GPL-3.0-only) and Minesweeper 1.2.3
(Privacy Friendly, GPL-3.0-or-later) from F-Droid with the exact source
tarball linked, and Chromium 155.0.8059.0 (BSD-3-Clause, snapshot 1697569
at the 155 stable branch point, 364 MiB, "advanced").

**Update (2026-12-03):** Jenny removed from the catalog (it needs internet access and an API key to be useful);
`tools/catalog/remove.mjs` takes an entry out of `catalog/v1.json` (its APK
and icon stay on R2). The catalog now offers Flowit, Minesweeper and, under
"Advanced apps", Chromium (ADR 0033, amendment of 2026-12-03).

## Open-source distribution

Vetro is fully open source under **AGPL-3.0-only** (with GPL kernel/BusyBox and Apache-2.0 AOSP/microG obligations met alongside every release). There is no private edition, paid tier, or mandatory cloud backend:

- **Repository:** public on GitHub (`1vcian/Vetro`)
- **Web app & site:** GitHub Pages (`https://1vcian.me/Vetro/`)
- **Images & snapshots:** Cloudflare R2 behind `https://cdn.1vcian.me`
- **Local companion (`Vetro Connect`):** open-source release binaries on GitHub Releases

Post-launch research and optimisation ideas (v0.4+) are tracked in [`docs/research/post-launch-roadmap.md`](research/post-launch-roadmap.md).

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
