# Research — Android without an emulated kernel? (2026-12-04)

Question from the owner: today every instruction of the guest's Linux kernel
(scheduler, page faults, binder, file systems, memory management, interrupt
handling) is emulated like an app's, and the emulator also pays for the
guest MMU (table walks, TLB misses and flushes) and the timers. Could
Android's userspace run without an emulated kernel, so that kernel work runs
at host (WebAssembly) speed? Three variants:

1. **Our own Linux at the system-call level** (grow the M2 user-mode
   emulation until Android's userspace runs on it; prior art Starnix,
   gVisor, WSL1).
2. **The real Linux kernel compiled to WebAssembly** as the kernel, with
   Vetro's JIT executing only the ARM64 user code.
3. **Paravirtualization inside today's design**: keep the emulated kernel
   and replace its hottest paths with host work.

This is a study: counters to measure, no product change. Branch
`research/no-emulated-kernel`.

RESULTS_PLACEHOLDER

## Prior art at the far end of the road: WineDroid (read 2026-12-05)

`sohzm/winedroid` (GitHub, created 2026-11-20, GPL-3.0-only, about 420 Rust
files / 10.9 MB of source two weeks after creation, "very early
development", contributions paused for a refactor). Read through the GitHub
API only (README, `docs/architecture.md`, `AGENTS.md`, `Cargo.toml`,
`src/native_runtime.rs`, the tree listing, `benchmarks/baseline.json`) and
the demo page's text; nothing cloned or run. Ideas only: no code from it may
enter Vetro (licence).

**What it is.** Not a kernel layer: it removes the whole OS. It parses the
APK, executes DEX with its own interpreter (a Cranelift JIT on desktop; the
interpreter only in the browser, Emscripten build), and reimplements the
Android and Java framework classes an app reaches as Rust "builtins" (Activity
lifecycle, View/ViewGroup/TextView, resources and binary XML, SQLite through
`rusqlite`, `java.net` sockets and `HttpURLConnection` on host TCP, Compose as
ordinary bytecode over those primitives), drawn with Skia. Framework APIs are
added only when one of its benchmark apps reaches them.

**What it does not do.** Native libraries: every branch except "no native
code" is `UnsupportedUntilNativeCode` (Linux, macOS, CPU translation and the
browser all report the missing ELF/Bionic loader), so any APK whose code path
reaches a `.so` fails. No binder, no `system_server`, no other processes:
system services are in-process Rust models. No WebView (no file names it). No
Google services. The browser build has no JIT and keeps no app data across
reloads. Apps it claims (AppDB): six small F-Droid apps (Weather Overview
"Gold", Candle "Silver", Open Notes, Currency, OpenCalc, Meditation Timer
"Bronze"); the demo also lists Files, Flappy Bird and Dr. Driving. Chosen as
regression benchmarks, i.e. the framework grew to fit them.

**Numbers it states.** Browser runtime "12MB right now" (demo FAQ). Desktop
launch of Weather Overview: median 825 ms, whole run 1.37 s
(`benchmarks/baseline.json`, 5 runs, native build). No browser start-up time
is stated.

**What it says about the no-kernel road for Vetro.** It shows how far the
road goes when it is driven to the end: a small download and sub-second
starts for simple apps, at the price of reimplementing Android one API at a
time, each app a new compatibility project. For Vetro's goal (real apps,
watched from the outside where they cannot tell) it is the opposite trade:
an app can tell a reimplemented framework concretely by
- loading its own native code (`System.loadLibrary`; most popular apps,
  every app with an anti-tamper or analytics SDK, every game engine): fails;
- reading `/proc/self/maps` (no `libart.so`, `boot.oat`, `linker64`, zygote
  layout), `/proc/self/status`, `/proc/cpuinfo`;
- reflection into framework internals (`ActivityThread`, `mH`, hidden fields,
  `VMRuntime`), stack traces whose frames do not match AOSP's, missing hidden
  APIs and `Class.forName` of platform classes it never implemented;
- `getSystemService` returning null or partial objects, `PackageManager`
  answers that no real device gives, no binder (`Binder.getCallingUid`,
  service calls to other processes);
- system properties and `Build` fields, `java.vm.*` properties, timing (an
  interpreted DEX in the browser), the absence of WebView, GMS/microG and
  Play Integrity.
None of these is subtle, and each fails silently or loudly in exactly the
apps worth analysing. It confirms the conclusion below for variant 1: a
reimplemented OS loses the "cannot tell" property, and the deeper the
reimplementation (framework, not only the kernel) the more it loses.

**Ideas worth taking inside a real-system emulator** (ideas, not code):
host-speed replacements of hot routines whose semantics are fixed by AOSP
sources (its "builtins" are exactly that, for the whole framework; for Vetro
only the pure ones are safe: `memcpy`/`memset`/string routines in
bionic and libcore intrinsics, page zeroing and copying in the kernel), each
checked against the real routine; trace-driven work lists (implement what a
benchmark app reaches, measured); and size discipline (12 MB because nothing
of the OS is shipped: for Vetro the analogue is fetching the snapshot's RAM
lazily rather than shrinking the system). The ranking by measured saving is
in the variant 3 section.
