# Research — Vetro against a kernel compiled to WebAssembly (unkernel, wasmdroid), 2026-12-18

Question from the roadmap ("Speed: the kernel", reopening
[`no-emulated-kernel.md`](no-emulated-kernel.md)): two projects take
another road to "Android in a browser tab". `unkernel`
(<https://github.com/pithings/unkernel>) compiles the Linux kernel to
WebAssembly and emulates only arm64 user code, with a JIT; `wasmdroid`
(<https://github.com/Aditya1404Sal/wasmdroid>) runs LineageOS 22.2 to 24
(Android 15 to 17) on a fork of it, with the GPU through virgl on WebGL2.
Vetro emulates the whole machine, kernel included. Would it pay to go
their way and put Vetro's analysis on top? This document gives the
measurements that could be taken, how their design works, what would
happen to each Vetro capability, and a criterion for a prototype written
before the conclusion.

The owner's position, which this study does not argue with: nothing
changes now. The study only says whether a prototype would pay, and on
which number.

Their kernel and their emulator are GPL-2.0: everything below is read
from their documentation and source as ideas; no code was copied, and
nothing was posted to their repositories. Versions read: unkernel
`580e63d` (2026-12-17), wasmdroid `2e83d86` (2026-12-13) with its unkernel
fork `wasmdroid/v3` at `865724b` (2026-12-13).

**Fact** marks what was measured here or read in their documentation or
code; **inference** marks what follows from it without having been tried.

## Summary

- **wasmdroid's public demo could not be measured.** Its page asks for a
  Cloudflare Turnstile human check before it downloads anything large; in
  a normal (headed) Chrome driven by the DevTools protocol the check never
  passed by itself, and after about two minutes the page said "The human
  check could not run". The script never answers a human check, so the
  phone was not reached (two tries, 2026-12-18). Their documented local
  run (`node local/run.mjs`, no human check) means running their code on
  the Mac; that was refused by this session's permission check, so it was
  not done either. What loads before the check: about 2 MiB, 7 MiB after
  six minutes (fact, measured).
- **Vetro was measured** with a new tool that measures any "phone in a
  tab" page from the outside, the same way for both (section 1): on the
  live site, three first and three later visits, the home screen shows
  12.1 s after the page load on a first visit (713 MiB downloaded) and
  2.6 s on a later one; the app drawer settles in 1.8 to 1.9 s; Settings
  settles 3.3 to 4.2 s after the tap that opens it; the tab takes about
  4.0 GiB (all Chrome processes) and a fifth of one core when idle.
- **Their own figures** (their documentation, a faster M5 Pro, not
  verified here): a restore touchable in 3.4 to 3.6 s, a cold boot in 53
  to 57 s against Vetro's 13 to 28 minutes on slow test machines, the app
  drawer at 54 to 57 frames per second, a tap on Firefox covered by its
  window in 0.4 to 0.7 s, and 5.9 to 6.8 GiB of Chrome memory at a
  restore. Their cold boot is the clearest difference; for the actions a
  visitor does after a restore, nothing measured on the same machine says
  yet which is faster.
- **Their design** runs the kernel as compiled wasm (no emulated EL1,
  MMU, exceptions or timer for the kernel), arm64 user code on an emulator
  with a JIT linked into the kernel, task switches through JSPI, one Web
  Worker per CPU, the host's monotonic clock as the guest's clock, and
  snapshots only after "parking" every task (section 2).
- **Vetro's analysis on that design** (section 3): memory search and
  editing, network capture and the file browser survive as they are;
  save and restore, pausing and kernel introspection survive at a cost
  (snapshots only at park points, visible to the guest as `EINTR`, and
  hooks inside GPL code); deterministic time with record and replay, the
  QEMU oracle with Vetro Connect, and the unmodified image need
  replacements.
- **Recommendation: stay as we are for now.** The criterion (section 4,
  written before this conclusion) needs wasmdroid measured on this Mac
  with the same tool, which could not be done; the capability review
  alone gives no reason to move. The smallest prototype that would test
  the riskiest assumption (deterministic replay on a JSPI kernel) is
  described, and should wait for that measurement. The measurement needs
  one person: `--wait-human` lets someone at the Mac answer the check in
  the window, and the script records when it was answered.

## 1. Measurements on this Mac

**Setup (fact).** M2 Pro Mac (12 threads, 16 GB, swap in use, other
agents' work running), 2026-12-18 between 16:40 and 17:20 CET, Google
Chrome 159.0.8154.110, a normal window of 1400 x 1000 with the Mac's GPU
(`tools/research/tab-compare.sh` around `tab-compare.mjs`), a fresh
profile per run, a first visit then a later visit on the same profile,
three runs, the Mac's own connection (no bandwidth limit), the shared
lock of the Mac's one phone held for each run, each profile deleted
afterwards. Vetro: `https://1vcian.me/Vetro/app/` as served that day,
its default profile (`tablet-light`, a 960 x 600 tablet, 4 cores; this
section said 1280 x 800 until corrected the same day). The tool reads
nothing inside the machine: the screen is the page's largest canvas,
captured every 80 to 110 ms; a change is more than 0.2% of its pixels
changing; "settled" is the last change before a quiet of 1.5 s (6 s for
Settings and an app, whose splash screen can stay seconds). Actions start
a minute after the home screen, so that what a first visit streams after
Start is not in them. Summary made by
`node tools/research/tab-compare-summary.mjs RUN_DIR...`.

| Measure | Vetro, first visit (3 runs; median) | Vetro, later visit (3 runs; median) | wasmdroid |
|---|---|---|---|
| Downloaded before the phone shows | 713 MiB (each run) | 2 MiB | blocked at the human check; 2 MiB loaded before it |
| Page load to the home screen shown, settled | 11.8, 14.0, 12.1 s; **12.1 s** | 2.1, 2.7, 2.6 s; **2.6 s** | blocked (their figure: restore touchable 3.4 to 3.6 s after Start, M5 Pro) |
| App drawer (swipe up): first change; settled | 0.17 s; 1.78, 1.84, 1.80 s, **1.80 s** | 0.18 s; 1.86, 1.84, 1.94 s, **1.86 s** | blocked (theirs: 54 to 57 frames per second in the drawer) |
| Settings, tap in the drawer: settled after the first tap (the one that opened it, see below) | 7.42, 8.87, 7.57 s; **7.57 s** | 6.38, 6.78, 5.85 s; **6.38 s** | blocked |
| One scroll in Settings: settled | 0.61, 0.75, 0.73 s | (one run missed), 0.71, 0.94 s | blocked |
| Home (the page's key): settled | 1.32, 1.60, 1.47 s | 1.43, 1.72 s (one run missed) | blocked |
| Clock, tap in the drawer | splash at 0.4 to 0.8 s after the tap, then no first frame of the app within 6 s (every run): a cold start, 8.6 to 9.9 s to its first frame (see below) | the same | blocked (theirs: Firefox's window over its icon in 0.4 to 0.7 s) |
| Memory, all Chrome processes (phys_footprint) | 4094, 3970, 3948 MiB; **3970 MiB** (renderer 3479) | 3982, 3952, 3724 MiB; **3952 MiB** | blocked (theirs: 5.9 to 6.8 GiB peak at a restore, M5 Pro) |
| CPU at idle on the home screen, 30 s | 23, 20, 23% of one core | 18, 24, 19% of one core | blocked |
| Network in the whole visit | 919 MiB | 2 to 5 MiB | 7 MiB in six minutes before giving up |
| Browser storage used | 2373 MiB | 2263 MiB | - |

**What broke, Vetro: corrected (fact).** As first written: "a tap on an
icon in the app drawer was taken as a press and opened nothing: Settings
needed two taps more in every first visit and one more in every later
visit; Clock needed one more in three of six visits". That was the tool,
not Vetro. The same day, from inside the guest
(`tools/research/drawer-taps.mjs`, docs/progress/M4.md 2026-12-18 "drawer
taps"): every tap through the page on a drawer icon reached Android at the
icon (DOWN and UP 9 to 121 ms of guest time apart for a 100 ms click) and
opened the app: 13 of 13 (7 in a headed window on the live site, Settings
and Clock; 6 in the new drawer case of `tests/web/browser-taps.mjs`); where
the guest's log was read, the launcher's `START` came 0.08 to 0.13 s of
guest time after the UP. A cold Settings or Clock then takes 4 to 10 s to show
its first frame (Clock: `Displayed` +4.5 s of guest time, the guest up to
5 s behind the real clock meanwhile), and the tool tapped again 2 s after a
tap with no large change: its retries fell on an app already opening. The
Settings rows above are therefore timed from the first tap (`settledMs`
of the runs' JSON); the earlier figures, 3.31 s and 4.17 s, were from the
last retry. Clock is slow to start, not stuck: the tool's 6 s quiet ended
the action on its splash screen, which stays 8 to 10 s. The tool now waits
15 s before tapping again and 12 s of quiet for an app.

**Against Vetro's own figures.** README "Speed and cores" (2026-12-10,
headless Chrome with SwiftShader, `live-path.mjs`) gives 15.0 and 15.4 s
to "home screen ready" on a first visit and 7.0 to 7.5 s on a later one.
The figures above are shorter because they stop when the screen shows the
home screen (the page's first frame), not when the machine reports
ready, and the GPU is the Mac's. Its drawer figures (settled 1.1 to 1.2
s) are shorter than the 1.8 s here because this tool waits for 1.5 s
without any change, and the launcher's drawer keeps changing the screen
for a while (12 to 15 changes per swipe).

**What was measured of wasmdroid (fact).** Two visits of
`https://wasmdroid.dev/?start=1` (2026-12-18, 16:15 and 17:25): the page
showed "Checking you're human…" with Cloudflare's Turnstile box, the box
never passed by itself, and at about 130 s the page said "The human
check could not run. An ad blocker or VPN may block it." The script did
not touch the box. 2 MiB were loaded by then, 7 MiB after six minutes
(the page's own files; the image and the snapshot are served only with
the cookie the check gives). Their release v0.0.1 for the local run
(2026-12-11) lists what a phone needs: the page 15 MB, the image 983 MB,
the 1080 x 4 CPUs phone 289 MB plus a 6.6 MB data disk; the live page
fetches the snapshot and the image's front (about 400 MB, their README)
before Start and the rest after.

**Not comparable even once measured.** The phones differ: Vetro's default
is a 960 x 600 landscape tablet of AOSP 15 with microG; wasmdroid's is a
1080-wide portrait phone of LineageOS 24 (Android 17), with other apps
(Clock and Settings are in both). Their cold boot is about one minute; a
cold boot of Vetro was not timed on this Mac (13 to 28 minutes on the
slow test machines of the README).

## 2. How they work (read in their documentation and source, as ideas)

All of this is **fact** as their documentation states it (unkernel's
`README.md` and `.agents/*.md`, wasmdroid's `README.md`), unless marked.

- **The kernel.** Linux 7.3 with a new architecture, `arch/wasm` (grown
  from Joel Severin's linux-wasm port), compiled by clang to one
  WebAssembly module (memory64, lowered to 32-bit memory by Binaryen for
  the page). Guest RAM is the module's linear memory, below 4 GiB; the
  kernel runs only in a direct map (virtual = physical). There are no
  modules, no kallsyms and no swap. The Android variant adds binder and
  binderfs, SELinux (permissive: init is patched never to enforce), the
  whole `bpf(2)` without an eBPF JIT, netfilter for netd, the DMA-BUF
  system heap, and memfd answering ashmem's ioctls.
- **User code and system calls.** arm64 user code runs on `kwemu`, an
  arm64 user-mode CPU written in Zig and **linked into the kernel module**:
  blocks are decoded into compact ops, and hot blocks are compiled to
  WebAssembly modules at run time (FP and AdvSIMD arithmetic still runs
  through the interpreter inside compiled code). kwemu walks the kernel's
  own user page tables (RISC-V Sv48 format whatever the guest ISA) and
  never writes a PTE. An `SVC` makes `kw_run()` return to the kernel's C
  code, which handles the call as ordinary wasm: there is no emulated
  exception entry, no emulated EL1 and no emulated MMU for the kernel.
  `copy_to_user` and friends walk the user tables in software. Their
  figures (Node, 2026-11-14, riscv64 user space then): `getppid` 172 ns
  against 1662 ns under qemu-system and 110 ns native; fork + exit + wait
  57 µs against 1178 µs under qemu-system.
- **Processes and threads.** Every kernel task has its own wasm stack, and
  `__switch_to` calls a suspending import (JSPI,
  `WebAssembly.Suspending`): the current stack parks on a promise and the
  next one resumes. The kernel is non-preemptive (`ARCH_NO_PREEMPT`);
  user code runs in slices of 200,000 instructions (each syscall or fault
  counts 1,000), and a busy guest yields to the host every 20 ms.
- **SMP.** One instance of the module per CPU, each in its own Web Worker,
  on one shared memory (wasm atomics). A task moves to another CPU only
  where its JSPI stack can be dropped (on its way back to user mode);
  device imports answer on CPU 0 only. wasmdroid offers 4 or 8 CPUs.
- **Interrupts.** No asynchronous interrupts: the host sets bits in a
  pending word in guest memory; kwemu polls it at block ends (at least
  every 64 instructions), the kernel at slice ends, in idle and every 128
  `cond_resched()` calls. A long stay inside one system call delays them.
- **Time.** The clock source, `sched_clock` and the one-shot timer read the
  host's monotonic clock through WASI `clock_time_get`; the wall clock
  comes from the host's real time at boot. `CNTVCT_EL0` counts the CPU's
  retired user instructions (1 GHz nominal), so there is no vDSO and
  `clock_gettime` is a real system call. Randomness is the host's
  `random_get`, reseeded after a restore.
- **Memory.** No balloon: pages the guest frees stay allocated in the
  host. wasmdroid's phone has 2048 MiB of guest memory; kwemu takes 9 MiB
  of it per CPU.
- **Storage.** Paravirtual block devices (`kwblk`) served by JavaScript:
  the Android root is one read-only erofs image (LineageOS 24 from a
  community QEMU `virt` build, trimmed and re-signed) read lazily with
  HTTP range requests, its front kept in OPFS; changes go to an ext4 data
  disk in IndexedDB (or OPFS), stored as a sparse file.
- **GPU.** A virtio-gpu (`kwvirtio`) whose commands go to virglrenderer
  compiled to wasm, replayed on the page's WebGL2; Android's Mesa uses its
  virgl driver, and the composer page-flips on the scanout, which the page
  draws without a read-back.
- **Network.** An Ethernet device (`kwnet`) whose frames go to a TCP/IP
  stack in JavaScript, which carries the guest's connections over Wisp
  (TCP and UDP over one WebSocket) to a relay: wasmdroid's own (behind
  the human check, TCP to web ports, 3 MB/s per visitor) or the visitor's.
- **Snapshots ("parking").** A JSPI-suspended stack cannot be saved, so a
  snapshot first **parks** every task: user tasks at the top of their way
  back to user mode (interruptible sleeps are ended with a signal-like
  flag, system calls restart, and the few that do not restart return
  `EINTR` once per cycle), then every kernel thread at a park point added
  to its loop by a kernel patch. A task that has not parked within 2 s
  ends the cycle with `EBUSY`. The snapshot is guest memory (free pages
  and clean file cache left out) plus a few host values; disks are not
  copied, and a restore needs the same kernel build (matched by its
  banner), the same disks and the same CPU count. wasmdroid's page waits
  for the screen to be still for 500 ms before it saves; a video playing
  refuses a save. Their ready-made phone for 1080 x 4 CPUs is 289 MB
  compressed plus a 6.6 MB data disk (release v0.0.1); the image is
  983 MB, of which the page fetches the front (about 400 MB with the
  snapshot, their README) before Start.
- **Their own figures** (unverified here; `.agents/web.md` and
  `.agents/gl.md` of the fork, 2026-12-04, headless Chrome 158 on an Apple
  **M5 Pro**, a newer and faster Mac than ours): a restore touchable in
  3.4 to 3.6 s on the Mac's GPU; a cold boot to the home screen in 53 to
  57 s on 4 CPUs (44 s on 8); the app drawer at 54 to 57 presents per
  second of movement; a tap on Firefox's icon covered by its window in
  0.4 to 0.7 s; Chrome's peak memory, all processes, 5.9 to 6.8 GiB at a
  restore and 8.7 to 9.0 GiB during a Save.

## 3. What would happen to each Vetro capability on that architecture

The question is Vetro's analysis on top of a kernel compiled to wasm, as
unkernel does it. The columns say what survives; F = fact (Vetro's ADRs,
their documentation), I = inference (not tried).

| Capability (Vetro today) | On their architecture | Cost or replacement |
|---|---|---|
| **Whole-machine save and restore** (ADR 0015, 0031, 0078: any moment, the whole machine, bit-exact resume) | Survives at a cost | Only at a consistent point reached by parking every task (F). The cycle can fail (`EBUSY`: a task in a D-state sleep, a kernel thread without a park point, a video playing) (F). It is **visible to the guest**: some system calls return `EINTR` once per cycle and sleeps are woken (F), which breaks "resume as if it never stopped" and Vetro's rule that the guest cannot tell it is observed (I). Every new kernel thread needs a park point patched in (F). |
| **Pausing the machine** (stop at an instruction, inspect, go on) | Survives at a cost | User code stops at a block end (kwemu polls every 64 instructions or less) (F). Kernel code cannot be stopped in the middle: its state is on engine stacks; a CPU could be held only where the kernel calls the host (slice end, idle, `cond_resched`) (I). Inspecting a CPU that is inside the kernel is not possible without parking (I). |
| **Deterministic time, record and replay** (ADR 0011, 0019: time = instructions, one input entry point; replay refused while cores run in parallel, ADR 0042) | Needs a replacement | Their time is the host's monotonic clock (F): replace `clock_time_get` with a virtual clock, record `random_get`, the pending-interrupt word's writes and every device import's results, delivered at the kernel's own poll points (I). On one CPU the kernel's wasm is deterministic given those inputs, so this is plausible (I). With CPUs in Workers on shared memory it is not deterministic, as Vetro's own parallel cores are not (F for Vetro, ADR 0042). Jumping to an instruction needs keyframes, which only parking can make, with its side effects above (I). |
| **Kernel introspection from outside** (ADR 0027: processes, files, sockets from kernel memory; syscall hooks; invisible breakpoints) | Survives at a cost | Kernel data is in the linear memory with virtual = physical (F), so walking task lists, files and sockets from outside is simpler than today (no page walk for the kernel) (I). But there is no kallsyms and no BTF (F); layouts would come from the wasm build's DWARF, a per-build table (I). Syscall and user-breakpoint hooks would live in kwemu and the kernel's entry, which are GPL-2.0 and linked into one module (F): Vetro's hooks would become changes to GPL code, or Vetro's own user emulator would replace kwemu across the module boundary, the licence question of the 2026-12-04 study (I). |
| **Searching and editing guest memory** | Survives as is | Guest RAM is a WebAssembly memory the host reads directly (F); user addresses translate through Sv48 tables of a documented format (F). Writes while CPUs run race with them, as in Vetro's parallel mode (I). Code written from outside must be flushed from kwemu's decoded and compiled caches (F: writes become visible only after a flush). |
| **Network capture** (ADR 0016: Ethernet frames at the device boundary, pcapng, HAR) | Survives as is | Frames cross from `kwnet` to a JavaScript stack (F): the same capture point exists. Timestamps would be the host's clock unless the virtual clock above is added (I). TLS keys and Binder decoding depend on introspection (row above). |
| **Browsing an app's files and databases** (ADR 0020: a daemon in the guest over virtio-vsock) | Survives as is | unkernel has AF_VSOCK to the host and an exec path into the guest (F); wasmdroid already moves files in and out through the guest's terminal server as Android's shell user (F). Vetro's daemon would be rebuilt for their kernel (I). |
| **The QEMU oracle and Vetro Connect** (one image, the same kernel under QEMU) | Needs a replacement | Their kernel is a wasm build of its own, not an arm64 kernel (F): QEMU cannot run it, and Connect would run a different kernel from the page. The arm64 user code could still be checked against `qemu-aarch64` user mode (I). |
| **The image** (AOSP + microG with an arm64 kernel and SELinux enforcing as built) | Needs a replacement | Android must boot on their kernel variant: wasmdroid patches init to stay permissive, patches netbpfload (no eBPF JIT) and three binaries, removes the module loader, and has no camera or Bluetooth service (F). An app sees a slightly different system than on a phone (I). |

## 4. Criterion (written before the conclusion)

From [`no-emulated-kernel.md`](no-emulated-kernel.md): the kernel takes
**43 to 45%** of the machine's host time in Vetro (measured, job 00048).
If the kernel cost nothing, Vetro's CPU-bound actions would at best run
1 / (1 - 0.44) = **1.8 times** as fast, a time ratio of 0.56. A kernel
compiled to wasm costs more than nothing, so removing the emulated kernel
alone should give a ratio between 0.56 and 1.

**A prototype is justified when**, on the same Mac, in the same Chrome,
with the same tool (`tools/research/tab-compare.mjs`), three runs each:

1. wasmdroid's median settled time is **at most 0.5 times Vetro's** for at
   least two of: the app drawer, Settings started from the drawer, Clock
   started from the drawer (a ratio better than what the kernel's share
   alone allows means their design gains more than removing the kernel,
   which Vetro cannot get by tuning inside its own design); **and**
2. its tab's memory (all Chrome processes) is at most 1.5 times Vetro's,
   and its idle CPU no higher (a speed-up paid with a tab that does not fit
   a 16 GB machine is not one).

A ratio between 0.5 and 0.8 points to variant 3 of the 2026-12-04 study
(paravirtualising the hottest kernel paths inside Vetro's design), which
keeps every capability above. A ratio above 0.8 means: stay as we are.

**The smallest prototype** tests the riskiest assumption, which is not
speed but the analysis: that a JSPI-switched kernel can give Vetro's
deterministic replay and invisible snapshots. One week, Node only, no
Android and no browser: unkernel's published package (its UP kernel and
Alpine), with the host imports wrapped by a recorder (`clock_time_get`
from a virtual clock, `random_get`, the pending-interrupt word, console
and disk results); a scripted workload run twice from the same snapshot
with the same recorded inputs; guest memory hashed at 20 checkpoints.
It passes when the hashes are identical, and it also counts how often a
park cycle fails or makes a system call return `EINTR` under that
workload. Running their GPL package locally for an evaluation distributes
nothing; it still needs the owner's yes (running other projects' code on
the Mac was refused in this study, below).

## 5. Conclusion

- **Against the criterion:** not decidable. The ratio it needs (wasmdroid's
  settled times over Vetro's, same Mac, same tool) could not be measured,
  because their public page stops an automated browser at its human check
  and their local run was not allowed to run here. Their own figures were
  taken on a faster Mac with another method (presents per second, the
  page's "touchable" mark), so they do not give the ratio either.
- **Recommendation: stay as we are.** Nothing measured says that the
  actions a visitor does after a restore are faster there, and section 3
  shows that the analysis (determinism, replay, invisible snapshots,
  the QEMU oracle and Vetro Connect on one image) would lose or have to
  rebuild exactly what makes Vetro different. Their one clear lead, a
  cold boot of about a minute, matters to Vetro only for developers and
  for profiles without a ready-made phone.
- **To settle it, in this order:**
  1. One person runs
     `tools/research/tab-compare.sh wasmdroid DIR --wait-human --settings FX,FY --app FX,FY`
     three times (the icons' places from a first `--explore` run), answers
     the human check in the window, and compares with the Vetro runs above
     by the criterion of section 4. Or the owner allows the documented
     local run (`node local/run.mjs`, their MIT code with a GPL kernel,
     run only on this Mac) and the same tool runs against
     `http://127.0.0.1:8497/` without a person (a local page has no human
     check; the first visit is then not over the internet).
  2. Only if the criterion is met: the one-week prototype of section 4
     (deterministic replay on their UP kernel in Node).
  3. Whatever the ratio, variant 3 of the 2026-12-04 study
     (paravirtualising the hottest kernel paths inside Vetro) stays the
     cheaper road for speed, and it keeps every capability.

## How it was measured

- `tools/research/tab-compare.mjs`: one visit, measured from outside the
  page (its header has the method). `tools/research/tab-compare.sh SITE
  DIR [options]`: a first and a later visit under the shared lock and a
  30-minute limit, the profile deleted. `tools/research/tab-compare-summary.mjs
  DIR...`: the table above. Vetro's runs:
  `tools/research/tab-compare.sh vetro DIR --settings 0.771,0.279 --app 0.225,0.279`
  (Settings and Clock in the drawer of the 960 x 600 tablet).
- The tool's first versions were wrong in three ways, found on Vetro and
  fixed before the runs above: a byte-exact screen comparison saw a
  change every 0.3 s at a still home screen (now 0.2% of the pixels); the
  idle CPU included the tool's own captures (now paused, which took the
  idle figure from 100% to about 20% of one core); and a still "the phone
  is starting" text before the page's ready mark was taken for the home
  screen (in the second first-visit run: 3.8 s reported, 14.0 s from its
  screen changes; corrected in the table, and the tool now requires the
  last change to come with the page's ready mark).
- The capture rate is about 10 per second, so a time is good to about
  0.1 s; the "first change" of an action is the screen's first answer
  (a press highlight counts).

## Sources read

- unkernel `README.md`, `.agents/kernel.md`, `.agents/kernel/parking.md`,
  `.agents/kernel/smp.md`, `.agents/kernel/config.md` (the android
  variant), `.agents/kernel/guest.md`, `guest/README.md` (the android
  image), `.agents/web.md` (the android page), `.agents/gl.md` (LineageOS
  on the android page): the fork `Aditya1404Sal/unkernel`, branch
  `wasmdroid/v3`, `865724b`; upstream `pithings/unkernel` `580e63d`.
- wasmdroid `README.md`, `worker/worker.mjs` (where the human check
  gates the files), `local/run.mjs` and `local/release.json` (read, not
  run), at `2e83d86`; the GitHub release v0.0.1's asset list.
- Vetro: [`no-emulated-kernel.md`](no-emulated-kernel.md), README "Speed
  and cores", `docs/progress/M4.md` (2026-12-10), ADR 0015, 0016, 0019,
  0020, 0027, 0042, 0074.
