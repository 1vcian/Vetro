# Where the phone runs

The same phone (Vetro's AOSP 15 image with microG) can run in three places.
In each, a different computer does the work of emulating the processor.
This page says which one, what you need, how fast it is and when to pick
it.

| | In the browser tab | On your computer, with Vetro Connect | Embedded in a site |
|---|---|---|---|
| Who computes | The visitor's own processor, inside the tab: Vetro's ARM64 emulator compiled to WebAssembly, with a JIT | Your computer: QEMU, started by [Vetro Connect](internet.md#run-android-on-this-computer) | The visitor's own processor, exactly as in the tab |
| What you need | Desktop Chrome or Edge, 8 GB of memory | Vetro Connect 0.1.1, QEMU 8.1 or later, about 1.7 GB to download once | A site that adds one `<iframe>`; visitors need desktop Chrome or Edge |
| Cores | The same four-core phone for everyone: 4 run with 8 threads or more, 2 with 6 or 7, where the page is isolated; 1 otherwise ([Speed and cores](speed-and-cores.md#one-core-or-more)) | Half the computer's cores, at least 2, at most 4 | As in the tab, in Chrome or Edge 137 and later (the frame isolates itself); 1 in older browsers |
| Speed | Slower than a real phone (measured in [Speed and cores](speed-and-cores.md#measured)) | ARM64 computers run the guest's code on the processor itself (KVM on Linux, HVF on macOS; Windows on ARM64: software emulation, its WHPX not verified); x64 computers emulate it with QEMU's TCG, slower ([measured](#on-your-computer-with-vetro-connect)) | As in the tab |
| Choose it to | Try the phone or an app with nothing installed | Run the phone with the hardware virtualization of an ARM64 machine (a Mac with Apple silicon, an ARM64 Linux computer, a Raspberry Pi 4) | Show an app to the visitors of your site ([Put a live phone on your site](embedding.md)) |

## In the browser tab

This is what [1vcian.me/Vetro](https://1vcian.me/Vetro/) does by default.
The whole machine (processor, memory, disk, screen) is a program running in
your tab. Vetro's CPU emulator is written in Rust and compiled to
WebAssembly; a JIT translates the phone's hot code into WebAssembly
modules, which the browser compiles to your processor's code. The screen's
3D drawing goes to your browser's graphics card through WebGL2.

Nothing runs on a server: the site only serves files (the app, the phone
image, the ready-made phones). What the phone saves stays in your browser's
private storage ([Snapshots and saved data](snapshots-and-data.md)).

The browser is also where the analysis tools work in full: the memory
scanner and VM pause, the network inspector, the timeline, the file
manager and record and replay (record and replay with the Linux demo only,
for now: on the Android phone recording cannot start yet)
([Looking inside](README.md#looking-inside)).

## On your computer, with Vetro Connect

[Vetro Connect](internet.md) is a small program for Windows, macOS and
Linux. With **Run Android on this computer** it downloads the same phone
image (about 1.7 GB, once) and runs it in QEMU on your computer:

- On an ARM64 computer QEMU uses the computer's hardware virtualization:
  KVM on Linux (a Raspberry Pi 4 included) and HVF on macOS. The guest's
  instructions run on the processor itself instead of being emulated one
  by one. On Windows on ARM64 the phone runs under QEMU's software
  emulation (checked with MSYS2's QEMU 11.1.4); its hardware
  virtualization there (WHPX for ARM guests, from QEMU 11.0, on Windows 11
  24H2 with the April 2025 optional or May 2025 security updates and the
  Windows Hypervisor Platform feature turned on) is **not verified**.
- On an x64 computer (Intel or AMD) QEMU emulates the ARM64 processor with
  its TCG translator. It works, more slowly. The same happens on an ARM64
  computer whose accelerator QEMU cannot use; the page shows which one
  runs.
- The phone gets half the computer's cores (at least 2, at most 4) and up
  to 3 GB of memory.
- QEMU 8.1 or later is needed (the phone's multitouch screen); Connect
  says so before downloading anything if QEMU is older.

Measured through Vetro Connect
([progress log](https://github.com/1vcian/Vetro/blob/main/docs/progress/M7.md)):
on an M2 Pro Mac with HVF (QEMU 11.1.3, 2026-12-06) the home screen came
44.5 s after a first start (34 s of it the download) and 6.2 s after a later
one, Settings opened in 0.7 to 0.8 s, and Minesweeper installed in 2.3 s and
opened in 0.9 s; with TCG on the project's x64 build machine (QEMU 10.0.0,
2026-12-07, image fc198d7) the home screen took 554.6 s on a first start
and 339.9 s on a later one, and Minesweeper installed in 12.1 to 14.7 s and opened
in 7.4 to 7.8 s. Two more reference points: on a Raspberry Pi 4 (2 GB, KVM, 2 cores) the
phone works, slowly, because the Pi has no GPU Android can use and its disk
is a microSD card; and plain QEMU with TCG and one core on the project's x64
build machine took 1016 s to bring up the launcher of this image
([ADR 0066](https://github.com/1vcian/Vetro/blob/main/docs/adr/0066-image-native-code-armv8.0.md)).

The Vetro page in your browser stays the screen, the app catalog, the APK
drop box and the adb line; it drives the phone over Vetro Connect instead
of starting its own emulator. That phone has its own apps and data,
separate from the one in the browser. Some tools are browser-only and not yet available when running natively on
your computer with Vetro Connect: the **memory scanner & VM pause**, record
and replay, the Binder and TLS hooks, and the input→effects timeline need the
emulator in the tab ([details](internet.md#run-android-on-this-computer)).

A computer without a screen (a Raspberry Pi, a server with KVM) can run the
phone while you look at it from your own browser through one SSH tunnel
([A computer without a screen](internet.md#a-computer-without-a-screen)).

## Embedded in a site

One `<iframe>` with `embed=1` puts the phone on any page. It is the same
phone as in the tab: it runs on the visitor's computer, and the site that
embeds it runs nothing. An embedded phone is the same four-core phone, with
as many cores running as in the tab: its frame makes itself cross-origin
isolated (Chrome and Edge 137 and later; one core in older browsers,
[why](speed-and-cores.md#why-more-cores-need-a-reload)). See
[Put a live phone on your site](embedding.md).

## What a server gateway does, and what it does not

A page cannot open network connections by itself, so the phone in the
browser is offline until something carries its traffic. That is the
gateway: Vetro Connect on your computer, or the same gateway on a server
([A gateway on a server](internet.md#a-gateway-on-a-server)).

A gateway carries the phone's network traffic (HTTP and HTTPS, and name
lookups), and nothing else. It does not run the phone, does not draw its
screen and does not speed it up. Only Vetro Connect on your own computer can
also run the phone, as described above.
