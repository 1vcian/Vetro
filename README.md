<div align="center">

<img src="docs/assets/banner.jpeg" alt="Vetro: a complete arm64 phone system in a browser tab, with analysis that sees everything apps do from the outside." width="860">

### Real apps in a browser tab, watched from the outside, where they can't tell.

[![Vetro Analysis](https://img.shields.io/badge/Vetro_Analysis-open_in_browser-2f82ff?style=for-the-badge&logo=googlechrome&logoColor=white)](https://1vcian.me/Vetro/app/)
[![Vetro Live](https://img.shields.io/badge/Vetro_Live-try_%26_embed-38f6ef?style=for-the-badge&logoColor=061433)](https://1vcian.me/Vetro/live/)
[![Sponsor on GitHub](https://img.shields.io/badge/Sponsor-GitHub-f262eb?style=for-the-badge&logo=githubsponsors&logoColor=white)](https://github.com/sponsors/1vcian)
[![Buy me a coffee](https://img.shields.io/badge/Buy_me_a-coffee-6cf4a8?style=for-the-badge&logo=buymeacoffee&logoColor=061433)](https://buymeacoffee.com/1vcian)

[![CI](https://github.com/1vcian/Vetro/actions/workflows/ci.yml/badge.svg)](https://github.com/1vcian/Vetro/actions/workflows/ci.yml)
[![License: AGPL-3.0](https://img.shields.io/badge/License-AGPL--3.0-2f82ff.svg)](LICENSE)
[![Rust](https://img.shields.io/badge/Rust-nightly-a86bff.svg?logo=rust&logoColor=white)](rust-toolchain.toml)
[![WebAssembly](https://img.shields.io/badge/WebAssembly-threads_%2B_SIMD-654ff0.svg?logo=webassembly&logoColor=white)](docs/specs/wasm.md)
[![Guest](https://img.shields.io/badge/Guest-AOSP_15_%2B_microG-38d9a9.svg)](docs/specs/guest-image.md)
[![Browser](https://img.shields.io/badge/Browser-Chrome_%7C_Edge_desktop-38f6ef.svg)](docs/user/getting-started.md)
[![Privacy](https://img.shields.io/badge/Telemetry-none-6cf4a8.svg)](docs/user/privacy.md)

**[Vetro Analysis](https://1vcian.me/Vetro/app/)** · **[Vetro Live](https://1vcian.me/Vetro/live/)** · [Demo video](https://www.youtube.com/watch?v=N92bBW48z6g) · [User guide](docs/user/README.md) · [Ask DeepWiki](https://deepwiki.com/1vcian/Vetro) · [Where it runs](#where-the-phone-runs) · [Speed and cores](#speed-and-cores) · [Downloads](https://1vcian.me/Vetro/downloads/) · [Roadmap](#roadmap-and-status) · [Support](#support)

</div>

<p align="center">
  <a href="https://www.youtube.com/watch?v=N92bBW48z6g"><img src="docs/assets/demo-poster.jpg" alt="Demo video on YouTube: Vetro in one take, in real time (2.5 minutes)" width="640"></a><br>
  <a href="https://www.youtube.com/watch?v=N92bBW48z6g"><b>Watch the demo</b></a>: one take, in real time, 2.5 minutes (YouTube).
</p>

---

Vetro is a complete ARM64 phone system that runs in a browser tab. It
boots its own build of the Android Open Source Project (AOSP 15, with microG
instead of Google services and a few patches of its own) on an ARM64 CPU emulator written in Rust and
compiled to WebAssembly, and real apps run on it, their own code,
instruction by instruction. In the browser nothing is installed and
nothing runs on a server: the visitor's own computer does all the work. It is slower than a
real phone, and the numbers below say by how much.

The second part of the project is analysis: watching what apps do from
outside the phone, in the emulator, where nothing is injected into them.
Working in the browser today: an **out-of-band process memory scanner and
live RAM patcher** with full VM **Pause / Play** (GameGuardian / Cheat Engine
style, invisible to apps), a **network inspector** (HTTP/DNS/TLS, HAR and
pcapng export), **HTTPS in clear** read from outside with nothing installed
in the phone (TLS 1.3), an **input → effects timeline**, a live **guest file manager**
(`/data/data`, SQLite and SharedPreferences editing), and **record and
replay** down to a single instruction. TLS 1.2 and reporting every access to
sensitive data are in progress. The current
priority is the phone itself: speed, stability and the apps it runs.

<img src="docs/assets/icons/rocket.svg" width="22" height="22" alt="" align="absmiddle">&nbsp;**Try it:** [1vcian.me/Vetro](https://1vcian.me/Vetro/), then **Vetro Analysis**, starts the phone in
your browser (Chrome or Edge on a desktop) from a ready-made snapshot. A
small Linux guest with a BusyBox shell is there too, as a
[quick demo](https://1vcian.me/Vetro/app/?os=linux).

> Vetro is an independent project. It is not affiliated with or endorsed by
> Google. Android is a trademark of Google LLC. The Android robot is
> reproduced or modified from work created and shared by Google and used
> according to terms described in the Creative Commons 3.0 Attribution
> License.

## Where the phone runs

The same phone image runs in three places. What changes is which computer
does the emulation.

| | In the browser tab | On your computer, with Vetro Connect | Embedded in any site |
|---|---|---|---|
| Who computes | The visitor's processor, in WebAssembly with a JIT | Your computer, in QEMU | The visitor's processor, as in the tab |
| What you need | Desktop Chrome or Edge, 8 GB of memory | [Vetro Connect](docs/user/internet.md) 0.1.1 and QEMU 8.1 or later | One `<iframe>` on your page |
| Cores | The same four-core phone for everyone; 4 run with 8 threads or more, 2 with 6 or 7, 1 with fewer or where the page is not isolated | Half the computer's cores, 2 to 4 | As in the tab in Chrome and Edge 137+ (the frame isolates itself); 1 in older browsers |
| Speed | Slower than a real phone ([measured](#speed-and-cores)) | ARM64 hosts run the guest on the processor itself (KVM on Linux, a Raspberry Pi 4 included; HVF on Apple silicon; Windows on ARM: software emulation, its WHPX not verified); x64 hosts emulate it with QEMU's TCG, slower | As in the tab |
| Choose it to | Try the phone or an app, nothing installed | Run the phone with an ARM64 machine's hardware virtualization | Show an app to your site's visitors |

With Vetro Connect the Vetro page stays the screen, the app catalog, the
APK drop box, the file manager and the network inspector; the **memory
scanner & VM pause, record and replay, and the analysis hooks** need the
emulator in the tab (not yet available when running natively on your computer
via Vetro Connect). A **gateway** (Vetro Connect, or the same gateway
on a server with `?gateway=URL`) only carries the phone's network traffic,
since a web page cannot open connections by itself: it does not run the
phone and does not make it faster. Details:
[Where the phone runs](docs/user/where-it-runs.md).

## Speed and cores

Visitors never boot the phone from nothing: the first visit downloads a
**ready-made phone**, a snapshot of the whole machine taken at the home
screen (708 MiB, once, every piece checked with SHA-256), and restores it.
Later visits resume the phone saved in the browser. (A cold boot, only for
developers and for profiles without a ready-made phone, took 13 to 28
minutes on the slow test machines below; it has not been timed on a
desktop Mac.)

**What a visitor gets, measured on an M2 Pro Mac** (12 threads, 16 GB),
the live site, image 160cb2d, the default tablet profile, four cores
running, headless Chrome 158 with WebGL2, `tools/aosp/live-path.mjs`, two
runs of each visit, 2026-12-10. The download took 8.0 and 8.2 s (about
700 Mbit/s); a slower connection or a slower computer gives longer times.

| Step | First visit | Later visit |
|---|---|---|
| Start to the home screen ready | 15.0, 15.4 s (the download 8.0, 8.2 s of it) | 7.5, 7.0 s |
| Start to the phone's adb connection (needed to install apps) | 19.5, 20.1 s | 10.6, 10.1 s |
| App drawer opened: first change, settled | 0.77, 0.63 s; 1.12, 1.18 s | 0.48, 0.51 s; 1.11, 1.16 s |
| Settings started by intent (`am start`): first change, settled | 3.1, 3.2 s; 5.3, 5.7 s | 2.4, 2.6 s; 4.4, 4.7 s |
| Minesweeper installed from the catalog | 8.1, 9.3 s | (already installed) |
| Minesweeper opened: settled | 3.5, 5.9 s (just after the install) | 2.2, 2.4 s |
| Minesweeper opened again after `am force-stop`: settled | 2.24, 2.00 s | 2.24, 1.95 s |

In these runs the tool's tap on Settings' icon in the app drawer missed:
it tapped where an older profile's drawer had the icon, beside the tablet's
drawer (found on 2026-12-18, [progress log](docs/progress/M4.md)). So the
tool started Settings by intent; the Settings row is that intent, not a tap. An earlier run of the
same tool on the same Mac (2026-12-09, one first and one later visit) gave
consistent figures: ready in 16.3 s (download 8.7 s) and 7.5 s, Settings
settled in 5.3 and 4.9 s, the install 8.3 s.

Two more first visits with the same tool on the same Mac, after the site's
deploys of 2026-12-19, with the tool fixed: home screen ready 15.8 and
16.2 s after Start (download 8.5 and 9.3 s), adb 19.9 and 21.5 s, app drawer
settled 1.10 and 1.06 s; **Settings from a tap on its drawer icon** settled
in 8.8 and 7.5 s (first change 5.6 and 4.3 s); Minesweeper installed in 6.7
and 7.1 s, opened in 3.5 and 3.3 s, later in 2.18 to 2.35 s
([progress log](docs/progress/M10.md)).

The steps above come a minute or more after the phone appears. On a first
visit the first actions also wait for the parts of the disk they read; the
page fetches those in the background right after the phone appears, on a
line of 40 Mbit/s or more (about 160 to 240 MiB more on a first visit). With it, on the live demo page,
Minesweeper opened 3 s after the phone appeared in 10.0 and 13.4 s, against
16.8 and 20.8 s without it (the same Mac, 2026-12-18, the lists served
through a local proxy;
[ADR 0090](docs/adr/0090-first-half-minute-of-a-first-visit.md)). On the
live site after the deploy (2026-12-19), the demo phone showed 12.2 and
12.9 s after the page opened, and Minesweeper opened 3 s later in 12.0 and
10.6 s, of which 0.4 and 0.5 s waiting for the disk (7.4 to 9.4 s before);
the rest is adb and the restored phone warming up
([progress log](docs/progress/M10.md)).

For scale, on the same Mac model on 2026-11-27, the Android SDK emulator
(hardware virtualization with HVF, a separate install) showed Minesweeper's
first screen after a force-stop in 1.58 s (median of 5,
[progress log](docs/progress/M4.md)); Vetro's matching figure above is 1.95
to 2.24 s. The criteria differ (a thumbnail match there, the screen settled
here), so the comparison is approximate.

Everyone gets the same phone, with **four cores**: the page runs as many
as the computer can in parallel (`auto`, the default: 4 with 8 threads or
more, 2 with 6 or 7, otherwise 1; `?cpus=1|2|4` chooses), each in its own
Web Worker, sharing the code the JIT compiles, and leaves the others
parked inside the phone's system. The ready-made phones are made with
three cores parked; the page switches the extra ones on a few seconds
after the phone appears. Cores in parallel share memory between threads,
which browsers allow only on a cross-origin isolated page: the page
installs a small service worker that makes it so and reloads once; an
embedded phone's frame isolates itself the same way (Chrome and Edge 137
and later; one core in older browsers). The same saved phone comes
back whatever the number of cores. The JIT translates the phone's hot code
into WebAssembly modules, and a small hint file published with each
ready-made phone tells it what to compile first.

<details>
<summary>Slow test machines: the project's build VM and GitHub's runners, without a GPU</summary>

Visitors never cold-boot (they restore a ready-made phone); the cold boot
has not been timed on a desktop Mac, only here. These were measured on
machines much slower than a desktop computer: the
project's build VM (8 threads, no GPU, Chrome draws WebGL2 in software)
and GitHub Actions' hosted runners (4 threads, no GPU). Wall time; method
and runs in the linked records.

| What | 1 core | 2 cores | 4 cores | Where |
|---|---|---|---|---|
| Cold boot to the home screen | 907, 937 s | 615, 584 s | — | GitHub hosted runners (4 threads), headless Chrome, 2026-12-03 ([ADR 0069](docs/adr/0069-webgl-gpu-with-parallel-cores.md)) |
| Cold boot to the home screen | 1709, 1679 s | 1097, 1003, 993 s | 800, 816 s | Build VM (8 threads, no GPU), Chrome 154, 2026-12-03 ([ADR 0042](docs/adr/0042-multi-core-guest.md)) |
| Five actions from a ready-made phone (app drawer, Settings, Home, an app opened, Home) | 76-118 s | 46-49 s | 36-42 s | Build VM, Chrome 154, 2026-12-03 ([ADR 0042](docs/adr/0042-multi-core-guest.md)) |
| The same path, the four-core phone with the other cores parked (another run set: Settings opened by intent) | 93.9, 92.5 s | 73.5, 67.3 s | 54.1, 53.3 s | Build VM, Chrome 154, 2026-12-03 ([ADR 0074](docs/adr/0074-one-snapshot-cores-parked-with-hotplug.md)) |
| Restore of the phone saved in the browser | 7.1-7.3 s | | | Build VM, Chrome, 2026-12-02 ([ADR 0066](docs/adr/0066-image-native-code-armv8.0.md)) |
| A catalog app installed, then opened | 9.7-11.9 s, then 6.3-8.5 s | | | Hosted runners, Chrome, 2026-12-03 ([ADR 0067](docs/adr/0067-install-without-dex2oat.md)) |

The same five actions on the M2 Pro above (2026-12-10, four cores, Settings
by intent) took 12.7 and 15.8 s on first visits and 11.2 and 11.2 s on
later ones, against 36-42 s on the build VM. On an M2 Pro Mac with one core
and an older image (2026-11-27), Settings showed its content in 19.63 s
([progress log](docs/progress/M4.md)).

</details>

Everything about cores, ready-made phones and the JIT:
[Speed and cores](docs/user/speed-and-cores.md).

## What you can do with it

<p align="center">
  <img src="docs/assets/readme-devices.png" alt="Vetro tablet (960x600) and portrait phone profiles with the Vetro wallpapers" width="800">
</p>

<img src="docs/assets/icons/app-window.svg" width="22" height="22" alt="" align="absmiddle">&nbsp;**Vetro Live: embed a real Android app on your site.** One `<iframe>` with `?embed=1`
shows an app in a real phone that runs in your visitors' browsers, at the
screen's own proportions, with built-in volume/power hardware edge buttons
and nothing running on your server. Choose
between phone and tablet form factors (`?form=phone|tablet`), with
automatic rotation on by default. [Vetro Live](https://1vcian.me/Vetro/live/)
uses the demo phone (`demo=1`): the home screen in front, with Minesweeper
and Flowit already open behind it, so its buttons switch between running
apps instead of installing them; it also writes the snippet. Your page can
switch apps in the frame with `postMessage`. See the
[embedding guide](docs/user/embedding.md) (catalog apps by id, or your own
app on your own site).

<p align="center">
  <img src="docs/assets/readme-live.jpg" alt="The live embed demo: Flowit running in a phone inside the page, with the iframe snippet to copy" width="680">
</p>

<img src="docs/assets/icons/package.svg" width="22" height="22" alt="" align="absmiddle">&nbsp;**Browse 4,100+ F-Droid apps or drop any APK.** The built-in Apps panel
ships a searchable **F-Droid catalog** (4,100+ hardware-compatible open-source
apps refreshed every 12 hours, with categories, screenshot previews, and
one-click SHA-256 verified installs), an **Installed** tab with package IDs
and one-click **Open / Uninstall**, and **Featured** apps — or drop any arm64
`.apk` directly onto the phone. Apps that need Google Play Services or Play
Integrity do not work (there are none), and the phone is 64-bit only. → [Using the phone](docs/user/using-the-phone.md)

**Copy, paste, files, and your phone in a file.** Paste text from your
computer into the phone (Ctrl+V, Cmd+V on a Mac, or the Paste button) and
copy text out of it (Copy); drop any other file on the phone and it lands
in its Download folder (up to 256 MiB). The phone saved in your browser can
be exported to one file and imported in another browser or on another
computer; an import is checked before anything is written and asks before
it replaces your phone. The page also saves the phone when it has been
hidden for 20 s and every 30 minutes while you use it (after a change, at
most once in 10 minutes), offers to resume from the last save after a
crash, and resumes a download that went quiet. When something goes wrong, a
**diagnostic report** shows you what the page knows about the problem
before you copy it into a bug report; it sends nothing.
→ [Copy, paste and files](docs/user/clipboard-and-files.md),
[Keep your phone in a file](docs/user/export-and-import.md),
[Snapshots and saved data](docs/user/snapshots-and-data.md),
[Diagnostic report](docs/user/diagnostic-report.md)

<img src="docs/assets/icons/zap.svg" width="22" height="22" alt="" align="absmiddle">&nbsp;**Run the phone natively on an ARM64 computer.** Vetro Connect
(Windows, macOS, Linux; or `python3 relay/py/connect.py`) runs the same
image in QEMU with the computer's hardware virtualization, a Raspberry Pi 4
included, and also gives the phone in the browser real internet. Nothing
of ours sits in between. → [Internet for the phone](docs/user/internet.md),
[Downloads](https://1vcian.me/Vetro/downloads/)

<img src="docs/assets/icons/scan-search.svg" width="22" height="22" alt="" align="absmiddle">&nbsp;**Look inside — and patch live RAM invisibly.** Working on the phone in the
browser today:
- **Out-of-band Memory Scanner & VM Pause/Play** (GameGuardian / Cheat Engine
  style): freeze all cores at any instruction, pick any running process from a
  searchable combobox (user-installed apps pinned and highlighted in green),
  walk Linux 6.6 `maple_tree` VMAs and ARM64 page tables via kernel
  `kallsyms` + `BTF`, scan and refine (`Exact`, `Changed`, `Unchanged`,
  `Increased`, `Decreased`) across `u8`/`i16`/`i32`/`i64`/`f32`/`f64`/`utf8`/`hex`,
  modify or freeze values live in guest RAM, and inspect live hex dumps — all
  invisible to the app. → [Memory scanner](docs/user/memory-scanner.md)
- **Network inspector & timeline**: HTTP, DNS, TLS connections with HAR and
  pcapng export, tied to every touch, file write, and log line. → [Network and timeline](docs/user/network-and-timeline.md)
- **HTTPS in clear**: tick Decrypt HTTPS and the apps' TLS 1.3 traffic is
  decrypted from outside, with no certificate authority or agent in the
  phone: the session secrets are found in the app's memory and kept only if
  they open a real record. Checked byte for byte for Conscrypt and the
  WebView on the current image; exports a key log and a pcapng that
  Wireshark decrypts. → [HTTPS in clear](docs/user/https.md)
- **Live Guest File Manager**: browse and edit `/data/data` (with installed
  apps pinned and highlighted), SQLite databases, and SharedPreferences live.
  → [File manager](docs/user/file-manager.md)
- **Record and replay**: deterministic replay down to a single instruction.
  → [Record and replay](docs/user/record-and-replay.md)

In progress: TLS 1.2 and other TLS libraries (Cronet, Flutter: untested),
Binder decoding of every access to sensitive data; later, ART method hooks
(M9).

<img src="docs/assets/icons/book-open.svg" width="22" height="22" alt="" align="absmiddle">&nbsp;**User guide:** [docs/user](docs/user/README.md) (also on the site, under
[docs/](https://1vcian.me/Vetro/docs/)): getting started, where the phone
runs, speed and cores, using the phone, internet with Vetro Connect,
embedding, the memory scanner, the network inspector and timeline, the file
manager, HTTPS in clear, record and replay, snapshots, copy and paste and
files, exporting the phone, device profiles, every
[address option](docs/user/url-parameters.md), [building your own image & self-hosting](docs/user/build-your-own-image.md), troubleshooting, the
diagnostic report, privacy and FAQ.

**Security:** how to report a vulnerability, in [`SECURITY.md`](SECURITY.md),
and what Vetro protects and what it does not, in the
[threat model](docs/threat-model.md). **Fidelity:** what is verified, against
what, and what is not yet, in [`docs/fidelity.md`](docs/fidelity.md).

## Guiding principle

**Fidelity before speed.** An app must execute exactly its own code, even at
10 fps. Optimisation only comes after behaviour is correct and verified
against a reference (QEMU).

## How it works

```mermaid
flowchart TD
  G["Guest<br/>Linux kernel + AOSP 15 + microG"]
  C["ARM64 CPU<br/>interpreter + JIT → WASM"]
  D["Virtual devices<br/>GICv3, timer, virtio"]
  H["Host services<br/>screen, input, disk, network"]
  A["Analysis engine<br/>hooks, decoders, traces"]
  U["UI<br/>timeline and inspectors"]
  V["Gateway (optional)<br/>Vetro Connect (Python) on your computer,<br/>or Node / Docker on a server:<br/>real internet; native QEMU run (Connect)"]
  G --> C --> D --> H --> U
  C --> A
  D --> A
  A --> U
  H -.->|"network, over a WebSocket"| V
  V -.->|"native run: screen, input, adb"| U
```

Everything above runs in the browser tab. The dashed part is optional: on the
user's own computer, or on a server they choose.

- **CPU:** AArch64 only (EL0/EL1), a reference interpreter plus a block JIT
  that emits WebAssembly modules; one Web Worker per virtual core.
- **Platform:** a replica of QEMU's `virt` board (GICv3, generic timer,
  PL011, PL031, virtio-mmio) with a generated device tree.
- **Guest:** GKI kernel and AOSP 15 (API 35) arm64, built from source as
  `userdebug` with full symbols.
- **Host:** virtio-gpu to a canvas, with the guest's OpenGL ES 2.0/3.0
  drawn by the browser's GPU (gfxstream to WebGL, ADR 0047) and OpenGL ES
  1.x emulated on top of it with generated shaders (ADR 0053); SwiftShader in
  the guest as the fallback, virtio-snd to Web Audio, virtio-input from pointer events, virtio-blk over HTTP
  Range with an OPFS cache, virtio-net into a WASM TCP/IP stack (a sinkhole,
  or real internet through Vetro Connect, a small gateway on your own
  computer, ADR 0050), adb over a virtio channel.
- **Analysis:** guest-address hooks inserted by the JIT (invisible to apps);
  decoders for syscalls, Binder, TLS (BoringSSL/Conscrypt) and ART.
- **Gateway (optional):** real internet for the phone in place of the
  sinkhole, over one WebSocket. Either **Vetro Connect**, a small Python
  program on your computer (`relay/py`, standard library only; packaged for
  Windows, macOS and Linux) that the page finds on `localhost` and that can
  also run the same Android image natively (QEMU with the computer's hardware
  virtualization on ARM64: HVF or KVM; TCG emulation on x64 and on Windows
  on ARM, whose WHPX is not verified) while the
  page stays the screen, the app
  catalog and the tools; or the same gateway protocol on a server
  (`relay/src`: Node, also as a Docker container with `relay/compose.yaml`),
  chosen with `?gateway=URL`.
  Without either, everything still works, offline.

The browsers every release is tested on are desktop Chrome and Edge
(SharedArrayBuffer with COOP/COEP, WebGL2). In a brief manual try on
2026-12-10 the phone also started and ran in current desktop Firefox and
Safari; they are not tested regularly yet.

## Goals for 1.0

- Open a URL in desktop Chrome or Edge and reach the Android home screen in
  under 15 seconds, starting from a cached snapshot.
- Drag an APK onto the page: it installs and is usable with mouse and
  keyboard (simulated touch).
- A reference set of 30 apps (20 from F-Droid, 10 popular apps that do not
  require Play Integrity) completes the basic flows: launch, login,
  navigation.
- Every network request is visible in clear text, attributed to process and
  library, and linked on a timeline to the user action that caused it.
- Every access to sensitive data (location, contacts, clipboard,
  identifiers, accounts) is recorded by decoding Binder transactions.
- Sessions export to HAR, pcap and JSON.

**Out of scope for 1.0:** Play Store, original Google Play Services and Play
Integrity; heavy 3D games at playable frame rates; iPhone and mobile Safari;
any mandatory cloud component. The only optional piece outside the browser is
the network gateway: Vetro Connect, a small Python program on the user's own
computer (which can also run the same image natively with the computer's
hardware virtualization), or the same gateway on a server.

## Roadmap and status

Each milestone has an exit criterion checked by a command; a milestone is
done only when that command passes in CI.

| | Milestone | Exit criterion | Status |
|---|---|---|---|
| M0 | Scaffolding and oracle | `cargo test` green; a test runs QEMU and reads its output in CI | <img src="docs/assets/icons/circle-check.svg" width="18" height="18" alt="" align="absmiddle"> done |
| M1 | AArch64 CPU interpreter | per-instruction suite; ≥200 random programs match `qemu-aarch64` | <img src="docs/assets/icons/circle-check.svg" width="18" height="18" alt="" align="absmiddle"> done |
| M2 | Linux user-mode syscalls | LTP subset, static BusyBox runs | <img src="docs/assets/icons/circle-check.svg" width="18" height="18" alt="" align="absmiddle"> done |
| M3 | System mode, kernel boot | kernel + initramfs reaches a shell; kselftest subset | <img src="docs/assets/icons/circle-check.svg" width="18" height="18" alt="" align="absmiddle"> done |
| M4 | JIT to WebAssembly | M1/M2 tests pass with JIT; interpreter/JIT parity | <img src="docs/assets/icons/circle-check.svg" width="18" height="18" alt="" align="absmiddle"> done |
| M5 | Android boots | home screen in Chrome; `adb install` of an APK works | <img src="docs/assets/icons/circle-check.svg" width="18" height="18" alt="" align="absmiddle"> done |
| M6 | Snapshots, F-Droid & install | home in < 15 s from snapshot; 4,100+ F-Droid catalog + Installed management; drag-and-drop APK | <img src="docs/assets/icons/circle-check.svg" width="18" height="18" alt="" align="absmiddle"> done |
| M6.5 | Out-of-band Memory Scanner & VM Pause | pause/resume VM at any instruction; kernel `kallsyms`/`BTF` + `maple_tree` process scan, refine, live RAM edit, value freeze & hex viewer; `/data/data` live file manager | <img src="docs/assets/icons/circle-check.svg" width="18" height="18" alt="" align="absmiddle"> done |
| M7 | Network analysis and timeline | HTTPS in clear text, linked to user actions; HAR export | <img src="docs/assets/icons/construction.svg" width="18" height="18" alt="" align="absmiddle"> in progress |
| M8 | Binder and privacy | every sensitive access reported; decoy data tracked to the network | <img src="docs/assets/icons/construction.svg" width="18" height="18" alt="" align="absmiddle"> in progress |
| M9 | Code tracing and scripting | ART method hooks, dynamic dex capture, Frida-like API | — |
| M10 | Record & replay, 1.0 | deterministic replay; all 30 reference apps; 1.0 goals met | <img src="docs/assets/icons/construction.svg" width="18" height="18" alt="" align="absmiddle"> in progress |

**Where we are.** Android runs in the browser (M5, M6). The project's AOSP
15 image reaches the home screen in Chrome from a ready-made snapshot; an
APK dropped on the page installs and opens; a second start from the
snapshot saved in the browser was ready in 7.0 to 7.5 seconds on an M2 Pro
Mac (2026-12-10; 30.1 s on the build VM without a GPU, 2026-12-09). The guest's cores can
run in parallel, one Web Worker each, sharing their JIT code (ADR 0042,
0068, 0069). The phone is online when Vetro Connect runs on the same
computer, and Vetro Connect can also run the phone natively with the
computer's hardware accelerator (ADR 0050). Any site can embed a phone
with one app already open (ADR 0052). It is usable and slower than a phone: an
app took 2.2 to 5.9 s to open on an M2 Pro Mac (2026-12-10).

In progress: network analysis on Android (M7: HTTPS in clear works for
TLS 1.3, ADR 0092; the 10-app exit is not run), Binder and privacy (M8),
record and replay with the 30 reference apps (M10).

Underneath, the foundations are checked against QEMU. Vetro runs
unmodified Linux arm64 programs in user mode, with the complete ARMv8.0
integer, SIMD/FP and crypto instruction set of a Cortex-A53, and an
emulated Linux kernel with processes, threads, signals, virtual time and
`/proc`. These all match `qemu-aarch64` in CI:
- 355 LTP syscall tests;
- the main BusyBox applets;
- the RISU instruction tests.

Tests where QEMU itself deviates from Linux are checked against the real
kernel on an arm64 host (ADR 0010).

It also runs as a complete machine (`vetro-machine`): a CPU at EL0/EL1,
stage-1 MMU, GICv3, generic timer, PL011, PL031 and virtio-mmio. It boots
Linux 6.18 to an interactive shell, with a boot log identical to
`qemu-system-aarch64`. Its 95 in-guest kernel selftests have the same
outcomes as under QEMU. Everything is deterministic: guest time is the
instruction count, so a boot is exactly 98,439,742 instructions, about 2 s on
an M2.

A block JIT translates guest code to WebAssembly. In V8 it boots the
kernel faster than the native interpreter (3.9 s against 4.4 s on the CI
runner), with an identical log and instruction count. Every test runs with
both the interpreter and the JIT, and the two must agree (ADR 0012, 0013).

Detailed plan and progress log: [`docs/PLAN.md`](docs/PLAN.md),
[`docs/progress/`](docs/progress/), architecture decisions in
[`docs/adr/`](docs/adr/).

## Building and testing

Requires `rustup` (the pinned nightly toolchain is installed automatically
from `rust-toolchain.toml`).

```sh
tools/ci.sh    # fmt, clippy, native tests, wasm32 build — same as CI
```

The differential tests compare Vetro against `qemu-aarch64` (QEMU user mode,
Linux only):

- **Linux:** `sudo apt-get install qemu-user`
- **macOS:** start Docker, then
  `export VETRO_QEMU_AARCH64="$PWD/tools/oracle/qemu-aarch64-docker.sh"`

Without an oracle those tests print `SKIP`; set `VETRO_REQUIRE_ORACLE=1` to
make a missing oracle a failure (always on in CI).

The GitHub Pages site is built by `tools/pages/build.sh` (web app, WebAssembly
machine, guest kernel and the exact GPL sources of the kernel and BusyBox)
and checked in Chrome with `node tests/web/pages.mjs`; CI publishes it from
`main` when every other job is green.

## Repository layout

```
crates/   vetro-cpu, vetro-mmu, vetro-jit, vetro-platform, vetro-machine,
          vetro-net, vetro-gfxstream, vetro-analysis, vetro-snapshot,
          vetro-wasm (the browser engine); vetro-cli and vetro-jit-native
          (native runner for tests and CI only); vetro-connect-host
          (Vetro Connect's helper for its native QEMU run: boot
          image and network)
web/      browser app (workers, host services, UI); web/node runs the same
          engine in Node for tests and headless analysis
guest/    kernel config, AOSP device target, image packaging
relay/    network gateway: py/ is Vetro Connect (Python, on your computer),
          src/ the same protocol for a server (Node, also in Docker)
tests/    per-instruction, differential (vs QEMU), boot, apps, e2e
tools/    CI script, QEMU oracle wrapper, benchmarks
docs/     plan, ADRs, component specs, progress log
```

## Contributing

Bug reports, test results and pull requests are welcome. A pull request
should come with the test that proves it (a bug fix with a test that fails
without the fix), keep the existing tests green, and be written in English.
The rules every change follows are in [`CLAUDE.md`](CLAUDE.md) (principles,
commands, boundaries); larger decisions are recorded as ADRs in
[`docs/adr/`](docs/adr/). See [`CONTRIBUTING.md`](CONTRIBUTING.md) for how
to report bugs and send pull requests; contributions are accepted under the
same AGPL-3.0-only licence, with no CLA.

## Support

Vetro is free and open source, with no ads and no telemetry. Bug
reports and test results help. If you want to support its development, you
can do it through [GitHub Sponsors](https://github.com/sponsors/1vcian) or
[buy me a coffee](https://buymeacoffee.com/1vcian). It is entirely optional.

<details>
<summary>Support with Bitcoin or Monero</summary>

| | Address |
|---|---|
| <img src="web/site/img/btc-qr.png" alt="Bitcoin QR" width="110"> | **Bitcoin**<br>`bc1qee8a06x886ng8ce6qy84l6u6x54jnjsesgqym7` |
| <img src="web/site/img/xmr-qr.png" alt="Monero QR" width="110"> | **Monero**<br>`46qDyafRkn1at3E2GMwuESBeqzpt74xE8S2kjPe35EUyKiS57Ho7cLB1vD2zH4hPmjYcYzWWxSSLZAYB5Hp1yDFrKnPWkR7` |

</details>

## License

Vetro is **open source** under the [GNU Affero General Public License
v3.0](LICENSE) (AGPL-3.0-only): you may use, modify and share it for any
purpose, commercial ones included; if you distribute it, or let people use a
modified version over a network, you offer them its source under the same
licence. For a closed commercial product the owner can offer other licence
terms for the code he holds the copyright in; contributions from others stay
under AGPL-3.0-only unless their authors agree otherwise. See
[`NOTICE`](NOTICE).

Third-party components keep their own licenses — notably the Linux kernel
(GPL-2.0), whose exact sources are published with every distributed guest
image: for the current Android image, 160cb2d, see its
[sources README](https://cdn.1vcian.me/aosp/android-15.0.0_r36-BP1A.250505.005.D1-160cb2d/sources/README).

---

<div align="center">

*Vetro: glass, in Italian. You see through it; the app on the other side doesn't see you.*

**[Try it](https://1vcian.me/Vetro/)** · [User guide](docs/user/README.md) · [Sponsor](https://github.com/sponsors/1vcian) · [Buy me a coffee](https://buymeacoffee.com/1vcian)

</div>
