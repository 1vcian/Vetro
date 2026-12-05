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
