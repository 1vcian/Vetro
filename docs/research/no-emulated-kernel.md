# Research — Android without an emulated kernel? (2026-12-04)

> **Update, 2026-12-18.** The comparison with `unkernel` and `wasmdroid`
> that the update below asks for is in
> [`wasm-kernel-compare.md`](wasm-kernel-compare.md): how they work, what
> would happen to each Vetro capability on their architecture, Vetro
> measured with a tool that measures any such page from the outside, and a
> criterion for a prototype. wasmdroid's public demo could not be measured
> automatically (its human check stops an automated browser).

> **Update, 2026-12-10.** The prior art read for variant 2 below (two early
> ports, both without a working MMU) was incomplete. `unkernel`
> (<https://github.com/pithings/unkernel>, public since 2026-11-12) is the
> Linux kernel compiled to WebAssembly with a real MMU and an arm64
> user-code emulator with a JIT, and `wasmdroid`
> (<https://github.com/Aditya1404Sal/wasmdroid>, 2026-12-06) runs
> LineageOS 24 on it in a browser tab. So "immature prior art" no longer
> holds as a reason for the no-go on variant 2. The other reasons given
> below still stand (the snapshot and replay model, the oracle and Vetro
> Connect running a different kernel, the licence boundary), and the
> measured ceiling is unchanged (the kernel takes 43-45% of the machine's
> host time). The verdict should be reopened with these two projects as
> evidence; nothing has been measured against them yet.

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

## Summary

**Measured.** The guest kernel (EL1) runs **38% of the instructions
executed** over an 11-minute session in Chrome. The session covers the
restore, taps, the app drawer, Settings and four scrolls, Home, a catalog
app installed and opened, idle, and a warm and a cold start. The first
minute after the restore is 48% EL1, single actions are 30–65%, and a cold
boot to the home screen is 42% (1 core) and 43% (4 cores). In wall time,
code inside the JIT's kernel regions takes **25–30% of the machine
Worker's busy time**, against 7–25% for user regions. The other **50–67%**
is spent outside regions (dispatcher and lazy compilation, the JIT's
lookups, the interpreter, exception entry, MMU walks), and a CPU profile
cannot split that part by EL. **Measured directly** (job 00048: the host clock read at every point
where the EL may change, so the time includes dispatch, lookups, the
interpreter, exception entry and ERET), the kernel takes **43% of the
machine's host time with one core online and 45% with four**. That is 57
ns per kernel instruction against 45 ns per user instruction, so a kernel
instruction costs about 1.3 times a user one. Across actions the share is
34–53%; the install is the highest. (A fit over 5 s windows had suggested
85%; the direct measurement shows it was confounded with code warm-up.)

**What the kernel spends its time on** is flat. No kernel function takes
more than about 2% of kernel time. By subsystem: scheduler and PSI 25%,
memory management (faults, page allocation, slab, VMA tree) 20%, file
systems, VFS and inline crypto 10%, system call entry and exit 8%, locks
and RCU 7%, binder 5%, IRQs and timers 4%. Page zeroing and copying
(`clear_page`, `copy_page`, `copy_{to,from}_user`, `memset`) is only 2.6%
of kernel time, about 0.7% of the Worker's time. By cause, the kernel's
round trips from user mode are binder `ioctl` 19%, `futex` 11%, IRQs 11%,
user page faults 11%, `mmap`/`munmap`/`mprotect` 9%, `openat` 4% and
`epoll_pwait` 4%. A round trip costs 8,000 guest instructions on average
(it includes the scheduling and other tasks' kernel work before the
return to user mode). A page fault costs 3,900.

**What it means.**
- **Variants 1 and 2** (no emulated kernel at all) could remove at most
  that share. An infinitely fast kernel with a free boundary would make
  the machine **at most ×1.8 faster** (×2.1 for the install). A real one
  less: its services and the user/kernel boundary still cost host time.
  In exchange they cost years of work, the snapshots, the oracle, Vetro
  Connect's identical image, and the property the project is built on:
  apps cannot tell.
- **Variant 3**, as replacing hot kernel functions with host code, finds
  no hot spots: the best candidates together are under 1% of the Worker's
  time.
- **What remains is the cost of crossing the boundary**, not the
  kernel's own code: a bounded gain within the 43–45%. Every system call, fault and interrupt leaves the
  JIT's regions: the SVC, the exception entry and the ERET go through the
  interpreter, and each side restarts a JIT run with a lookup. There is
  one kernel entry every 19,000 instructions (about 580 per second of
  wall time in this session).

**Recommendation: no-go for variants 1 and 2; "variant 3" only as
boundary-cost work inside today's design.** The first experiment (one
week) measures how much of the time outside regions belongs to kernel
entry and exit and removes the cheapest part: SVC and ERET compiled
inside regions. See "First experiment".

## How it was measured

- **Counters** (branch `research/no-emulated-kernel`; off unless
  `?kstats=1`; no effect on execution; not machine state):
  `crates/vetro-machine/src/machine/kstats.rs`, read by
  `vetro_kstats`, shown by the page in `stats.kstats`.
  - Executed instructions by EL. Interpreter steps and plain steps are
    counted one by one. JIT runs are counted whole: a JIT run has one EL,
    because exceptions and ERET end it.
  - Synchronous exceptions by the EL they came from and by ESR.EC; IRQs by
    the EL they came from; returns to EL0.
  - Entries from EL0 by cause (the system call number in x8, otherwise
    the EC, or IRQ). For each cause, the EL1 instructions on the same core
    from the entry to the next return to EL0 (the "round trip").
  - MMU table walks by privilege (`Mmu::walks`).
  - Since job 00048, host time by EL: a `vetro_host.now_ms` import read at
    every point where the EL may change (a JIT run's end, an interpreter
    step that changes the EL, the start of a core's turn). It is used only
    when the counters are on. The time between the machine's quanta is not
    counted.
- **Runs** (build VM through `tools/remote/vm-run.sh`, functional jobs,
  headless Chrome with WebGL2 on SwiftShader, image
  `android-15.0.0_r36-BP1A.250505.005.D1-fc198d7`, ready-made phone and
  catalog from the VM's mirror, `light` profile, 2026-12-05):
  - job 00039: `tools/research/nokernel-all.sh`, which runs
    `tools/aosp/live-path.mjs` (new `--scroll 4`) twice side by side and
    then two cold boots (`tools/aosp/kstats-cold.mjs`). The two path runs
    were `cpus=1` and `cpus=4&cputurns=1`; the latter also had one core
    online, because `cputurns` brings only one online. So the 4-core path
    is job 00048's.
  - job 00048: `tools/research/nokernel-time.sh`, two 8-minute paths side
    by side, both with host time by EL and no CPU profiles: `cpus=1`, and
    `cpus=4&cputurns=1` with cores 1–3 brought online by adb (`online`
    read back as `0-3`). The cold boots were `cpus=1` and `cpus=4&cputurns=1`
    (all four cores up during boot).
  - Worker CPU profiles (`--cpu-profile-actions 20`, `?jitcount=1` names
    regions `r<el>_<pc>`) of the drawer, Settings, the four scrolls, the
    install and the opening, plus 30 s after the restore.
  - Kernel symbols from the image's own `boot.img` (`nokaslr`;
    `crates/vetro-analysis/examples/kallsyms_dump.rs`). The guest's
    `/proc/kallsyms` reads zero addresses (kptr_restrict).
  - Digest: `tools/research/nokernel-report.mjs`.
- **Throughput** in these runs was 12–22 MIPS during busy actions: two
  phones side by side on a shared VM, with `?jitcount=1`. The shares are
  what matters here, not the absolute speed.

## 1. The upper bound

### Kernel share of executed instructions

| Scenario | Instructions | EL1 share | Syscalls | User page faults | IRQs (from EL0 / EL1) |
|---|---|---|---|---|---|
| Restore to the first stats sample (1 core) | 22 M | 65% | | | |
| First 60 s after the restore (1 core / 4-core machine, 1 online) | 865 M / 849 M | 47.5% / 48.5% | | | |
| Home-screen taps and idle taps | 262 M | 47% | 10,253 | 1,082 | 425 / 2,162 |
| App drawer | 84 M | 59% | 4,175 | 464 | 123 / 529 |
| Open Settings | 388 M | 46% | 15,131 | 1,530 | 785 / 1,507 |
| Scroll Settings (4 swipes) | 467 M | 37% | 16,046 | 1,923 | 962 / 2,359 |
| Home (key, 4 times) | 644 M | 33% | 25,011 | 2,924 | 1,355 / 1,373 |
| Catalog app installed | 759 M | 41% | 24,130 | 10,507 | 1,343 / 1,380 |
| App opened (first, warm, cold) | 848 M | 39% | 33,767 | 14,396 | 1,637 / 1,543 |
| Whole session, 696 s (1 core) | 7,641 M | 38.2% | 273,581 | 94,592 | 14,071 / 20,314 |
| Whole session, 661 s (4-core machine, 1 online) | 7,672 M | 38.4% | 270,801 | 98,169 | 14,027 / 19,666 |
| Cold boot to home, 1 core (1,766 s wall, 189 guest s) | 41,589 M | 41.7% | 1,129,875 | 479,782 | 79,459 / 108,169 |
| Cold boot to home, 4 cores in turns (1,856 s, 198 guest s) | 42,695 M | 43.1% | 1,198,512 | 497,873 | 78,713 / 114,796 |
| Job 00048, whole session, 1 core (551 s) | 7,351 M | 37.3% (**43.1% of host time**) | 259,648 | 92,375 | |
| Job 00048, whole session, **4 cores online** in turns (561 s) | 7,458 M | 38.6% (**44.7% of host time**) | 249,029 | 94,301 | |

Host time by EL per action, job 00048 (1 core / 4 cores online): taps
50% / 51%, app drawer 37% / 41%, open Settings 41% / 34%, scroll
Settings 47% / 43%, Home 37% / 38%, app opened 44% / 41%, install
51% / 53%. The machine's host time was 361 s / 375 s of the 551 s / 561 s
sessions; the rest is the guest idle (WFI skips) and the page's own work
outside the machine's quanta.

The interpreter runs 6% of user instructions (cold user code: 23% in the
app drawer) and only 1% of kernel instructions. The ready-made phone's JIT
hint already makes the kernel's code hot.

### Where the wall time goes

Worker CPU profiles (busy time, idle excluded). "Kernel regions" and
"user regions" include the host calls made from them (slow loads and
stores, SIMD helpers):

| Profile (20 s each; 30 s after ready) | Kernel regions | User regions | Outside regions |
|---|---|---|---|
| 30 s after the restore | 26.4% | 6.8% | 66.9% |
| App drawer | 29.3% | 10.6% | 60.1% |
| Open Settings | 28.0% | 17.4% | 54.6% |
| Scroll Settings 1 / 2 / 3 / 4 | 25.0 / 19.8 / 20.9 / 25.3% | 25.2 / 21.2 / 12.7 / 20.5% | 49.8 / 58.9 / 66.5 / 54.2% |
| Install | 29.6% | 13.6% | 56.8% |
| Open the app | 24.8% | 24.5% | 50.7% |

Outside regions, the largest items are:
- the dispatcher (`wasm-function[1]`, mostly V8's lazy compilation of
  regions on their first call, ADR 0062): 5–20%;
- `Machine::run_cpu`: 4–7%;
- the JIT's `Cache` lookups: 3–6%;
- `SysJit::run`: 2–5%;
- `WebAssembly.Module`: up to 4%;
- the interpreter's `exec` and `decode`: 2–5%.

Per instruction inside regions, a kernel instruction costs about twice a
user one: kernel code has short regions, more exits and more slow memory
accesses.

Busy 5 s windows (no WFI skips, no disk wait) of the whole session, by
their EL1 share:

| EL1 share of the window | Windows (1 core) | MIPS | ns per instruction |
|---|---|---|---|
| 0–20% | 6 | 40.9 | 24 |
| 20–40% | 21 | 20.3 | 49 |
| 40–60% | 31 | 15.3 | 66 |
| 60–80% | 2 | 13.2 | 76 |

The 4-core machine with one online gives the same picture: 41, 19, 16, 12
MIPS. Kernel-heavy stretches are three times slower per instruction. Part
of that is the kernel's own cost (exits, slow accesses, short regions) and
part is coincidence: the same windows start new processes and run new code
(lazy compilation, interpreter). A least-squares fit without intercept
(wall = a × user + b × kernel instructions) gives a ≈ 5–6 ns, b ≈ 123 ns,
and 83–86% of wall time on the kernel's side. The confounding makes that
an upper estimate.

**The bound, measured directly** (job 00048). Host time inside the
machine:

| | 1 core | 4 cores online (turns) |
|---|---|---|
| User (EL0) | 205.3 s, 44.6 ns per instruction | 207.3 s, 45.2 ns |
| Kernel (EL1) | 155.5 s, 56.7 ns per instruction | 167.3 s, 58.2 ns |
| Kernel share of host time | **43.1%** | **44.7%** |

The kernel's time includes all its boundary costs: the SVC and exception
entry in the interpreter, the ERET, the lookups and JIT run starts at EL1,
and its slow memory accesses and table walks. An ideal kernel (zero
cost, free boundary) would make the machine at most **×1.76 to ×1.81**
faster. By action the bound ranges from ×1.5 (open Settings with 4 cores,
34%) to ×2.1 (the install, 53%). The fit over windows (×6) was
confounded; the profiles' region split (25–30% under kernel regions) was
the floor, since kernel-side dispatch and interpretation sit outside
regions.

### What the kernel does

Kernel region time by subsystem, from the start symbol of each region (all
action profiles, 1 core: 102.6 s busy, 26.2% under kernel regions):

| Subsystem | Share of kernel region time | Share of busy time |
|---|---|---|
| Scheduler, wake-ups, PSI accounting | 25.1% | 6.6% |
| Memory: faults, page allocation, slab, maple tree, rmap, LRU | 20.4% | 5.3% |
| Other (unclassified symbols) | 15.4% | 4.0% |
| File systems, VFS, block, inline encryption (`aes_*`), SELinux | 10.1% | 2.6% |
| System call entry/exit, exceptions, signals, audit, seccomp | 7.8% | 2.0% |
| Locks, RCU, futex | 7.0% | 1.8% |
| Binder | 5.1% | 1.3% |
| IRQs, timers, softirq, virtio | 4.6% | 1.2% |
| Page zeroing and copying (`clear_page`, `copy_page`, `copy_{to,from}_user`, `memset`) | 2.6% | 0.7% |
| Network (netfilter, sockets) | 1.7% | 0.5% |

The same with 4 cores in turns (1 online): within 1 point. In the 30 s
after the restore, memory management is 41% (the restored processes fault
their pages back in). The single largest functions are `futex_wake` (5.9%
of kernel time during the install), `__schedule` (1.3–1.9%),
`aes_decrypt_block4x` (1.7% in Settings: file-based encryption in
software), `handle_mm_fault` (0.9–1.6%), `binder_thread_read` and
`binder_ioctl_write_read` (1.1% each) and `clear_page` (0.6–1.0%).

Round trips by cause, whole session, 1 core (EL1 instructions from an
entry from EL0 to the next return to EL0):

| Cause | Entries | EL1 instructions | Share of EL1 | Per entry |
|---|---|---|---|---|
| `ioctl` (binder) | 43,063 | 560 M | 19.2% | 12,995 |
| `futex` | 22,987 | 333 M | 11.4% | 14,500 |
| IRQ | 14,071 | 319 M | 10.9% | 22,670 |
| Data abort from EL0 (page faults) | 89,723 | 318 M | 10.9% | 3,546 |
| `mmap` | 14,361 | 141 M | 4.8% | 9,780 |
| `openat` | 12,468 | 117 M | 4.0% | 9,408 |
| `epoll_pwait` | 14,828 | 109 M | 3.7% | 7,375 |
| `read` | 23,815 | 92 M | 3.1% | 3,862 |
| `nanosleep` | 2,880 | 79 M | 2.7% | 27,242 |
| `munmap` | 6,950 | 77 M | 2.6% | 11,052 |
| `write` | 7,135 | 74 M | 2.5% | 10,310 |
| `mprotect` | 10,277 | 57 M | 1.9% | 5,514 |
| Instruction abort from EL0 | 4,869 | 52 M | 1.8% | 10,738 |

A blocking call's round trip includes whatever ran before the return to
user mode (the scheduler, other tasks' kernel work, kernel threads), so
binder and futex carry the scheduling. In a cold boot the order changes:
page faults 16%, IRQs 10%, `read` 7%, `ioctl` 6%, `bpf` 5.5% (2,107 calls
of 452,000 instructions each: `bpfloader` and `netd` loading and
verifying eBPF programs), `mmap` 5%.

MMU costs paid for all code: 13.3 M table walks for user accesses and
3.9 M for kernel accesses over the session (about 25,000 per second of
wall time, about 2 per 1,000 instructions). The JIT's software-TLB
counters (fills, flushes, base switches) are in each action's `jit`
object in the measurements.

### Not measured

- With the cores in parallel Workers (the default with isolation), only
  core 0's machine has counters: the 4-core figures are in turns on one
  thread, where kernel spin-waits do not burn host time. In parallel they
  do.
- The split of the kernel's host time between its own code and its
  boundary (entry, ERET, run starts): the first experiment.
- Wall time outside the machine's quanta (page glue, GPU executor) by
  cause.
- The kernel time of loadable modules (virtio, ...): their code is outside
  the image's symbols, so it shows as "other" or "[kernel ?]".
- Firefox, and Chrome on another host.

## 2. The variants

### What Android needs from a kernel (any variant 1 or 2 must provide it)

- **Binder and binderfs**: three devices (`binder`, `hwbinder`,
  `vndbinder`), transactions with object translation (handles,
  file descriptors, buffers mapped into the receiver), death
  notifications, priority inheritance (on Android 15 hosts, `servicemanager`
  and every system service). Our session: 43,000 binder `ioctl`s, the
  largest single cause of kernel work.
- **Shared memory**: `memfd` (ashmem is gone from apps' view but some
  vendors and old libraries still open `/dev/ashmem`), `mmap` of the same
  pages into several processes with `MAP_SHARED`, copy-on-write after
  `fork` (zygote forks every app), `mprotect`, `mremap`, `madvise`
  (ART uses `MADV_DONTNEED` and `MREMAP_DONTUNMAP`), userfaultfd (used by
  ART's concurrent compacting collector).
- **Wait and event primitives**: `epoll`, `eventfd`, `timerfd`,
  `signalfd`, `pidfd`, `futex` including `FUTEX_LOCK_PI` and the robust
  lists, `io_uring`.
- **Processes**: `clone`/`clone3` with namespaces flags, `execve`, signals
  with real-time queues and `sigaltstack`, `ptrace` (`crash_dump`,
  `debuggerd`: every native crash, and the analysis tools' own needs),
  `seccomp` BPF filters (zygote installs one in every app), `prctl`, capabilities.
- **Control and policy**: cgroups v1 and v2 (`task_profiles`, freezer for
  cached apps, cpusets, `memcg` for `lmkd`, PSI for `lmkd`), SELinux with a
  loaded policy (`selinuxfs`, xattrs on every file, `/proc/self/attr`),
  `inotify`, `fanotify`, netlink (route, uevents for `ueventd`/`vold`,
  `NETLINK_KOBJECT_UEVENT`), eBPF (the `bpf` system call with Android's
  programs: traffic accounting, `netd`'s firewall, `time_in_state`; the
  cold boot spent 5.5% of its kernel instructions in 2,107 `bpf` calls).
- **File systems**: erofs and ext4 in `super.img` (dm-linear over the
  partition table), f2fs or ext4 for `/data` with file-based encryption
  (fscrypt: the `aes_*` symbols in Settings' profile), FUSE (`/sdcard`
  through `MediaProvider`), overlayfs, tmpfs, `/proc` and `/sys` with the
  content Android reads (hundreds of files: `/proc/<pid>/stat`, `maps`,
  `smaps_rollup`, `/sys/fs/cgroup`, `/sys/class/power_supply`, ...),
  device nodes (`/dev/kmsg`, `/dev/uinput`, `/dev/tun`, `/dev/fuse`,
  `/dev/dri`...).
- **Devices**: input (evdev from virtio-input), graphics (DRM/KMS for the
  composer, or gralloc over the virtio-gpu that gfxstream uses today),
  audio, the network interface and its sockets.

### Variant 1: our own Linux at the system-call level

**What exists.** M2's user-mode Linux (`crates/vetro-cli/src/linux/`,
about 5,900 lines, native only: its file system calls go to the host's
`libc`): about 240 system call arms, processes and threads in turns,
signals, futex, `/proc` for what LTP reads, virtual time. 355 LTP tests
match `qemu-aarch64`. It has no binder, no shared mappings between
processes beyond threads, no cgroups, SELinux, netlink, eBPF, FUSE,
erofs/ext4 readers, devices or graphics.

**Prior art, read 2026-12-04/05.**
- **Starnix** (Fuchsia), the closest case: Linux's interface written in
  Rust to run Android userspace. Its RFC-0082 (2021) chose this over a
  VM because a VM "makes it difficult to integrate the guest programs
  with the rest of the Fuchsia system". RFC-0082 warns, citing WSL1, that
  performance follows the services underneath. RFC-0261 (accepted 2024)
  had to add a new kernel execution mode ("restricted mode") so that
  system calls and faults reach Starnix fast enough.
- The tree `src/starnix/modules` today has 49 module directories:
  `binderfs`, `ashmem`, `cgroupfs`, `selinuxfs`, `erofs`, `ext4`,
  `fuse`, `overlayfs`, `procfs`, `gpu`, `magma`, `input`, `zram`,
  `userfaultfd`, `iouring`, `device_mapper`, `tun`, `pstore`, `tracefs`
  and more. That is years of a Google team, on a kernel (Zircon) that
  provides address spaces, page faults and threads natively.
- **gVisor** (intro architecture guide): the Sentry reimplements system
  calls, memory management, file systems, network stack, signals and
  namespaces in Go, never passing a system call through to the host;
  platforms are `systrap` (seccomp) and KVM.
- **WSL1** was replaced by a real kernel in WSL2 (Microsoft's
  announcement, 2019-05-06), for "full system call compatibility" and
  file-system speed (up to 20x on tar).
- **WineDroid**, below, goes one level further and replaces the
  framework too.

**How Vetro would provide it.** One WebAssembly memory holds the guest's
physical RAM today. A process model in Rust would keep that memory and
the JIT's software MMU (one page table per process, our own format or
arm64's, built by our Rust kernel), so user code runs as now. Every
service above would be Rust:
- binder as a Rust IPC broker (Starnix's `binderfs` is the model);
- the file systems as readers of `super.img` (erofs, ext4) plus our own
  writable store for `/data`;
- cgroups and SELinux as enforced or faked policy;
- eBPF as an interpreter or faked maps;
- `/proc` and `/sys` synthesized.

**Gain.** At most the kernel's share (43–45% of the machine's host
time), minus what the Rust services cost. An ideal implementation gives
at most ×1.8; a real one less. Starnix
needed a new kernel mode to make the boundary cheap, and the boundary is
the part Vetro would still pay in full: every system call still leaves
the JIT.

**Effort.** Years, for a team. Starnix is the measure and has a native
kernel beneath it. For this project, with one owner and agents: not
within any planning horizon. A first slice that boots `init`,
`servicemanager` and `surfaceflinger` would itself be months.

**What happens to what the project relies on.**
- **Snapshots**: every kernel object would need its own serialization;
  today it is RAM plus device state.
- **Determinism and replay**: possible (single thread, virtual time) but
  everything has to be built for it.
- **Analysis hooks**: easier to observe but no longer the real system.
- **The oracle**: QEMU stops being the oracle for anything above the
  instruction set; the only oracle would be Android on a real kernel,
  and differences are found app by app.
- **Vetro Connect** runs the real kernel under QEMU/KVM, so the two
  products would diverge.
- **Parallel cores**: a Rust kernel shared by Workers needs its own
  locking.
- **"Cannot tell"**: an app can tell. `/proc` and `/sys` contents,
  `uname`, timing, error codes of unimplemented calls, SELinux contexts,
  `ptrace` and seccomp behaviour, binder's answers, missing `bpf` maps.

**Verdict: no-go.**

### Variant 2: the real Linux kernel compiled to WebAssembly

**Prior art, read 2026-12-05.**
- Joel Severin's port, announced on LKML on 2025-11-01 ("Port of Linux to
  WebAssembly"): "the kernel boots and I can run basic programs from a
  shell", "not very stable and will crash sooner or later", "a
  technology demo". The repository `joelseverin/linux-wasm` README: the
  kernel is built **NOMMU** ("MVP Wasm lacks an MMU"); programs must be
  Wasm built `-fPIC/-shared`; no ELF support; no virtio or device tree
  drivers; suspending execution inside the kernel is not implemented;
  MMU support is "an early proposal"; base version 7.0 (originally
  6.4.16).
- tombl's `linux` `wasm` branch: kernel threads mapped to Web Workers;
  "jumping into userspace" and `binfmt_wasm` are still on its list; MMU
  support is a question mark ("hopefully WebAssembly/memory-control is
  enough").
- The Linux Kernel Library (`lkl/linux`, `arch/lkl`): a library with "no
  user/kernel separation", linked into one application, no user
  processes.
- User-Mode Linux's process model gained seccomp-based stubs in place of
  ptrace in 2025 (Benjamin Berg's series on `linux-um`, merged mid-2025): UML runs each address space as a host process, which a
  browser does not have.
- None of these runs ARM64 user code, separate address spaces, `fork`
  or Android.

**How it would fit Vetro.** A new architecture port with an MMU:
- The kernel's C compiled to wasm.
- Guest RAM in a WebAssembly memory as today.
- User processes as arm64 page tables walked by the JIT's software MMU.
- `copy_to_user` through those tables.
- The SVC handler as a call from the JIT into the kernel's entry point.

The hard parts:
- Context switches: the kernel's `schedule()` switches stacks, and
  WebAssembly has no stack switching in Chrome today except JSPI, which
  suspends only across JS promises. The alternatives are Asyncify (a large
  code and speed cost), one Worker per kernel thread (Android runs about
  1,150 threads: the session's `top` showed 1,150 in the load line), or
  rewriting the scheduler's context switch around an explicit state
  machine.
- Interrupts and preemption: no signals in wasm, so only cooperative
  checks.
- SMP: kernel atomics over shared memory between Workers; the port's
  author asks for help on exactly "atomics and locking".
- Every driver Vetro has would need a wasm-side equivalent.
- The GKI kernel and its modules (arm64 objects) cannot be loaded. A
  separate kernel build per product, no longer the image's.

**Gain.** As for variant 1, the kernel's share minus what compiled C costs
in wasm (an estimate, not measured here: slower than native, far faster
than emulation). The boundary still goes through the JIT, as in variant 1.

**Effort.** A kernel architecture port with MMU and SMP that nobody has
finished for the simpler wasm-userland case, plus integration. Person-years,
by kernel developers.

**What happens to what the project relies on.**
- **Snapshots**: wasm cannot capture its own call stacks (suspended
  kernel threads) without Asyncify or JSPI, so a ready-made phone is not
  possible without redesign.
- **Determinism**: lost with Workers per thread.
- **Analysis hooks**: kernel data still has BTF layouts, so introspection
  survives in principle.
- **The oracle**: QEMU runs a different kernel build.
- **Vetro Connect**: same divergence.
- **Licensing**: the kernel compiled into the page is GPL-2.0 and is
  distributed as part of the page's wasm. Its sources must be published
  (as today for the image) and the boundary between the GPL kernel and
  Vetro's AGPL code with commercial licences becomes a legal question,
  since they would be linked into one module or call each other
  directly. Today the kernel is data the emulator runs.

**Verdict: no-go** (immature prior art, the snapshot model breaks, and the
gain is the same as variant 1's).

### Variant 3: paravirtualization inside today's design

**As replacements of hot kernel functions: little to gain.** The page
zeroing and copying routines, the obvious candidates, are 2.6% of kernel
region time and 0.7% of the Worker's time. The idle loop already skips
time (ADR 0040): WFI-skipped instructions are 70–99% of guest time in
idle stretches and cost nothing. Block and network I/O are small (file
systems and virtio together under 4% of busy time). The kernel's time is
spread over scheduling, memory management and accounting code, none of
it above 2%.

**As boundary work: the promising part.** The counters show one kernel
entry every 19,000 instructions (402,000 entries in 7,641 M) and four JIT
run boundaries per round trip:
1. the region exits at the SVC or fault;
2. the interpreter takes the exception;
3. a JIT run at EL1 starts with a lookup, ... and exits before the ERET;
4. the interpreter runs the ERET and a JIT run at EL0 starts.

Each kernel instruction costs about twice a user one inside regions, and
kernel-heavy windows are three times slower per instruction overall.
Candidates, in order of the evidence:
- **SVC, ERET and exception entry inside regions**: compile them, so
  that a system call goes from the user region to the kernel's vector
  region without leaving WebAssembly.
- **Kernel regions chained across the vectors** (`el0t_64_sync` →
  `el0_svc` → `invoke_syscall`): more instructions per region call.
- **Fewer exits for kernel memory accesses**: kernel regions make more
  slow accesses (`hostLd` per instruction).
- **Host versions of the few self-contained routines** only if the
  host-time split shows them: `clear_page`/`copy_page` (pure),
  `copy_{to,from}_user` (must honour faults), the AES of fscrypt (1.7%
  of kernel time in Settings, plausible as a host-side helper keyed by
  symbol), `futex_wake` (5.9% of kernel time during an install: likely
  spinning). All of these keep the image unchanged (functions
  recognised by address, not a modified kernel), so Connect and QEMU run
  the same phone. They change the instruction count, so determinism
  holds only if the interpreter and the JIT both take them.

**Effort.** Weeks for the first item (the JIT's exception model, with
`sys_parity` tests against the interpreter and the random generator).

## Risks

- **The boundary share is unknown.** If most of the kernel's 43–45% is
  its own code (scheduler, memory management, as the profiles suggest:
  25–30% of busy time under kernel regions), boundary work recovers
  little, perhaps ×1.1–1.2.
- **Spin and scheduling with parallel cores.** With cores in parallel
  Workers, kernel spin-waits (`futex_wake`, `_raw_spin_lock`) cost real
  host time, which counting in turns does not see.
- **Measurement noise.** Two phones on a shared VM at 12–22 MIPS; shares
  are stable between the two runs (38.2% and 38.4%), absolute times are
  not.

## First experiment (one week)

**Goal.** Decide how much of the time outside regions belongs to the
kernel boundary, and remove its cheapest part.
1. Days 1–2: split the kernel's measured host time further (the same
   clock: time in exception entry and ERET in the interpreter, JIT run
   starts and lookups at EL1, region time at EL1), and produce the table
   "time per kernel round trip" for the path.
2. Days 3–5: compile SVC (and only SVC) from EL0 inside regions, taking
   the exception as the interpreter does (ESR, ELR, SPSR, the vector), and
   ERET back to EL0 likewise. Tests:
   - `sys_parity` interpreter/JIT on a system call loop;
   - the kernel boot's exact instruction count and log unchanged
     (determinism);
   - the M4 boot test under QEMU.
3. Measure the path again with `?kstats=1`: kernel entries per JIT run,
   and wall time per action.

**Risk it retires.** Whether the kernel's cost is its code (then nothing
short of a rewrite helps, and that is no-go) or its boundary (then the
JIT can recover it, keeping the real kernel).

**Decision (2026-12-05): not scheduled.** The numbers already bound it.
The guest enters the kernel once every 19,000 instructions; at about
20 ns per instruction inside a region that is about 380 µs between
entries, and one crossing costs about two round trips out of translated
code (2.2 µs each) plus a few interpreted instructions, about 5–6 µs. So
the boundary is at most about 1.5% of the time, and the separate profile
of the busy Worker measured exception entry and ERET together below 1%
(ADR 0082, on branch `jit/where-time-goes` until it is merged). The
kernel's cost is its own code. Variants 1 and 2 stay no-go and variant 3
is closed with them; the counters (`?kstats=1`) stay for later
measurements.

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
apps worth analysing. It confirms the conclusion above for variant 1: a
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

## Sources read

- Fuchsia: [Starnix overview](https://fuchsia.dev/fuchsia-src/concepts/starnix),
  [RFC-0082](https://fuchsia.dev/fuchsia-src/contribute/governance/rfcs/0082_starnix),
  [RFC-0261](https://fuchsia.dev/docs/contribute/governance/rfcs/0261_fast_and_efficient_user_space_kernel_emulation),
  the tree [`src/starnix/modules`](https://fuchsia.googlesource.com/fuchsia/+/HEAD/src/starnix/modules) (2026-12-04).
- [gVisor architecture introduction](https://gvisor.dev/docs/architecture_guide/intro/).
- [Announcing WSL 2](https://devblogs.microsoft.com/commandline/announcing-wsl-2/) (2019-05-06).
- [Port of Linux to WebAssembly](https://lkml.iu.edu/2511.0/00248.html) (LKML, 2025-11-01),
  [`joelseverin/linux-wasm`](https://github.com/joelseverin/linux-wasm) README,
  [`tombl/linux`](https://github.com/tombl/linux) README, [`lkl/linux`](https://github.com/lkl/linux) README,
  the `linux-um` seccomp series ([RFC v2, 2024-10](https://lists.infradead.org/pipermail/linux-um/2024-October/008229.html)).
- [`sohzm/winedroid`](https://github.com/sohzm/winedroid) through the GitHub API, and its
  [demo page](https://winedroid.soham.sh/demo/) text (2026-12-05).
