<div align="center">

<img src="docs/assets/banner.svg" alt="Vetro: a complete arm64 phone system in a browser tab" width="820">

### Real apps in a browser tab, watched from the outside, where they can't tell.

[![Try it in your browser](https://img.shields.io/badge/Try_it-in_your_browser-2f9e8f?style=for-the-badge&logo=googlechrome&logoColor=white)](https://1vcian.me/Vetro/)
[![Sponsor on GitHub](https://img.shields.io/badge/Sponsor-GitHub-db61a2?style=for-the-badge&logo=githubsponsors&logoColor=white)](https://github.com/sponsors/1vcian)
[![Buy me a coffee](https://img.shields.io/badge/Buy_me_a-coffee-ffdd00?style=for-the-badge&logo=buymeacoffee&logoColor=black)](https://buymeacoffee.com/1vcian)

[![CI](https://github.com/1vcian/Vetro/actions/workflows/ci.yml/badge.svg)](https://github.com/1vcian/Vetro/actions/workflows/ci.yml)
[![License: AGPL-3.0](https://img.shields.io/badge/License-AGPL--3.0-blue.svg)](LICENSE)
[![Rust](https://img.shields.io/badge/Rust-nightly-orange.svg?logo=rust)](rust-toolchain.toml)
[![WebAssembly](https://img.shields.io/badge/WebAssembly-threads_%2B_SIMD-654ff0.svg?logo=webassembly&logoColor=white)](docs/specs/wasm.md)
[![Guest](https://img.shields.io/badge/Guest-AOSP_15_%2B_microG-3ddc84.svg)](docs/specs/guest-image.md)
[![Browser](https://img.shields.io/badge/Browser-Chrome_%7C_Edge_desktop-4285f4.svg)](docs/user/getting-started.md)
[![Privacy](https://img.shields.io/badge/Telemetry-none-brightgreen.svg)](docs/user/privacy.md)

**[Try it](https://1vcian.me/Vetro/)** · [Downloads](https://1vcian.me/Vetro/downloads/) · [User guide](docs/user/README.md) · [Embed a phone](docs/user/embedding.md) · [Vetro Connect](docs/user/internet.md) · [How it works](#how-it-works) · [Roadmap](#roadmap-and-status) · [Support](#support)

</div>

<!-- Screenshots of the live site (1vcian.me/Vetro, 2026-12-02): the phone page with Tools open, and the live embed demo. -->
<p align="center">
  <img src="docs/assets/readme-app.jpg" alt="The Vetro page: the phone's home screen, the app catalog, and the timeline of an app install with the files, DNS, HTTP and TLS it caused" width="820">
</p>

---

No installation, no root, no server. Vetro runs an unmodified Android Open
Source Project build (with microG instead of Google services) on an ARM64 CPU
emulator written in Rust and compiled to WebAssembly. Because all
observation happens in the emulator, apps have nothing injected into them to
detect.

<img src="docs/assets/icons/rocket.svg" width="20" height="20" alt="">&nbsp;**Try it:** [1vcian.me/Vetro](https://1vcian.me/Vetro/) starts the phone in
your browser (Chrome or Edge on a desktop): the project's own AOSP 15 image
with microG, from a prebuilt snapshot. A small Linux guest with a BusyBox
shell is there too, as a [quick demo](https://1vcian.me/Vetro/app/?os=linux).

<img src="docs/assets/icons/scan-search.svg" width="20" height="20" alt="">&nbsp;**See what apps do:** a network inspector (HTTP, DNS, TLS), a timeline
that ties every touch to the files, connections and log lines it caused, a
file manager that edits the guest's files live, and record and replay down
to a single instruction. → [Network and timeline](docs/user/network-and-timeline.md)

<img src="docs/assets/icons/app-window.svg" width="20" height="20" alt="">&nbsp;**Put a live phone on your site:** one `<iframe>` shows an Android app in a
real phone that runs in your visitors' browsers, at the screen's own
proportions, with nothing running on your server. See the
[live demo](https://1vcian.me/Vetro/live/), which also writes the snippet,
and the [embedding guide](docs/user/embedding.md) (catalog apps by id, or
your own app on your own site).

<p align="center">
  <img src="docs/assets/readme-live.jpg" alt="The live embed demo: Minesweeper running in a phone inside the page, with the iframe snippet to copy" width="680">
</p>

<img src="docs/assets/icons/zap.svg" width="20" height="20" alt="">&nbsp;**Faster, with Vetro Connect:** a small optional program for your own
computer (Windows, macOS, Linux; or `python3 relay/py/connect.py`). It gives
the phone in the browser real internet, and it can also run the same
Android image on your computer itself, with its hardware accelerator
(QEMU with HVF or KVM on ARM64 machines, a Raspberry Pi 4 included; on x64
computers QEMU emulates the processor with TCG, slower), while the Vetro page
stays the screen, the app catalog and the tools: on ARM64 much faster than
the in-browser emulator. Nothing of ours sits in between. See
[Internet for the phone](docs/user/internet.md).

<img src="docs/assets/icons/book-open.svg" width="20" height="20" alt="">&nbsp;**User guide:** [docs/user](docs/user/README.md) (also on the site, under
[docs/](https://1vcian.me/Vetro/docs/)): getting started, using the phone,
internet with Vetro Connect, the network inspector and timeline, the file
manager, record and replay, snapshots, device profiles, every
[address option](docs/user/url-parameters.md), troubleshooting, privacy and
FAQ.

> Vetro is an independent project. It is not affiliated with or endorsed by
> Google. Android is a trademark of Google LLC.

## Guiding principle

**Fidelity before speed.** An app must execute exactly its own code, even at
10 fps. Optimisation only comes after behaviour is correct and verified
against a reference (QEMU).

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
  the guest as the fallback, virtio-input from pointer events, virtio-blk over HTTP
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
  virtualization on ARM64: HVF, KVM or WHPX; TCG emulation on x64) while the
  page stays the screen, the app
  catalog and the tools; or the same gateway protocol on a server
  (`relay/src`: Node, also as a Docker container with `relay/compose.yaml`),
  chosen with `?gateway=URL`.
  Without either, everything still works, offline.

First target browsers are desktop Chrome and Edge (SharedArrayBuffer with
COOP/COEP, WebGPU), then Firefox.

## Roadmap and status

Each milestone has an exit criterion checked by a command; a milestone is
done only when that command passes in CI.

| | Milestone | Exit criterion | Status |
|---|---|---|---|
| M0 | Scaffolding and oracle | `cargo test` green; a test runs QEMU and reads its output in CI | <img src="docs/assets/icons/circle-check.svg" width="16" height="16" alt=""> done |
| M1 | AArch64 CPU interpreter | per-instruction suite; ≥200 random programs match `qemu-aarch64` | <img src="docs/assets/icons/circle-check.svg" width="16" height="16" alt=""> done |
| M2 | Linux user-mode syscalls | LTP subset, static BusyBox runs | <img src="docs/assets/icons/circle-check.svg" width="16" height="16" alt=""> done |
| M3 | System mode, kernel boot | kernel + initramfs reaches a shell; kselftest subset | <img src="docs/assets/icons/circle-check.svg" width="16" height="16" alt=""> done |
| M4 | JIT to WebAssembly | M1/M2 tests pass with JIT; interpreter/JIT parity | <img src="docs/assets/icons/circle-check.svg" width="16" height="16" alt=""> done |
| M5 | Android boots | home screen in Chrome; `adb install` of an APK works | <img src="docs/assets/icons/circle-check.svg" width="16" height="16" alt=""> done |
| M6 | Snapshots and install | home in < 15 s from snapshot; drag-and-drop APK | <img src="docs/assets/icons/circle-check.svg" width="16" height="16" alt=""> done |
| M7 | Network analysis and timeline | HTTPS in clear text, linked to user actions; HAR export | <img src="docs/assets/icons/construction.svg" width="16" height="16" alt=""> in progress |
| M8 | Binder and privacy | every sensitive access reported; decoy data tracked to the network | <img src="docs/assets/icons/construction.svg" width="16" height="16" alt=""> in progress |
| M9 | Code tracing and scripting | ART method hooks, dynamic dex capture, Frida-like API | — |
| M10 | Record & replay, 1.0 | deterministic replay; all 30 reference apps; 1.0 goals met | <img src="docs/assets/icons/construction.svg" width="16" height="16" alt=""> in progress |

**Where we are.** Vetro runs unmodified Linux arm64 programs in user mode.
It has the complete ARMv8.0 integer, SIMD/FP and crypto instruction set of a
Cortex-A53, and an emulated Linux kernel with processes, threads, signals,
virtual time and `/proc`. These all match `qemu-aarch64` in CI:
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

Android runs in the browser (M5, M6). The project's AOSP 15 image reaches
the home screen in Chrome from a prebuilt snapshot; an APK dropped on the
page installs and opens; a second start from the snapshot saved in the
browser takes under 15 seconds. The phone is online when Vetro Connect runs
on the same computer, and Vetro Connect can also run the phone natively
with the computer's hardware accelerator (ADR 0050). Any site can embed a phone with one app already open
(ADR 0052).

In progress: network analysis on Android (M7), Binder and privacy (M8),
record and replay with the 30 reference apps (M10). It is usable and slow:
an app takes several seconds to open.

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
to report bugs and send pull requests, and the contributor licence agreement
they are accepted under.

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
licence. For a closed commercial product, ask for a commercial licence. See
[`NOTICE`](NOTICE).

Third-party components keep their own licenses — notably the Linux kernel
(GPL-2.0), whose exact sources are published with every distributed guest
image: for the current Android image, fc198d7, see its
[sources README](https://pub-06e88fdd7f374fffb06844d60083f2ae.r2.dev/aosp/android-15.0.0_r36-BP1A.250505.005.D1-fc198d7/sources/README).

---

<div align="center">

*Vetro: glass, in Italian. You see through it; the app on the other side doesn't see you.*

**[Try it](https://1vcian.me/Vetro/)** · [User guide](docs/user/README.md) · [Sponsor](https://github.com/sponsors/1vcian) · [Buy me a coffee](https://buymeacoffee.com/1vcian)

</div>
