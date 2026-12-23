# ADR 0106 — An adb that goes silent with four guest cores: a virtio interrupt edge lost in the GIC model

- Status: accepted (M4, 2026-12-20, branch `smp/adb-four-cores`). Follows
  ADR 0099 (`window.vetroDiag`), 0098 (its amendment on a lost adb
  connection), 0042 (the cores in parallel), 0015 (snapshots) and 0103 (the
  guest speed with the cores in parallel, which this ADR clears).
  Interfaces: `docs/specs/wasm.md` gains `vetro_irq_diag` (read-only,
  optional for the page, no ABI version change). No snapshot format change.

## Context

Three sightings on the four-core phone (`&cpus=4` on 4-thread hosted
runners), none explained before this unit:

1. Phone test `audio` (tablet, 4 cores, run 50442995990, dev at abef082):
   "adb: connection closed" 518 s after "adb ready", on the first request.
2. `android-run/twocore-13`, job 155871898973 (`fix-four-a`, tree 6c8566f,
   ADR 0103 merged): after the tap on Settings `dumpsys window` answered,
   `dumpsys activity activities` never did, and nothing after it: the page
   runs its adb requests one at a time (`runAdbOp`), so every later request
   waited behind it. The guest was idle; the Home key (virtio-input) worked.
3. `android-run/dev-9-cores`, job 155939911705 (`four-auto-d`, a608f54):
   the same, starting with `uiautomator dump`.

ADR 0103 was on dev, not on main; two of the three sightings had its code,
so whether it caused them had to be answered first.

## Decision 1: a stall explains itself

`window.vetroDiag({ deep: true })` (ADR 0099's diagnostics) also collects,
only when asked (nothing runs while the phone works):

- **the page's adb client** (`AdbClient.debugState`, `web/node/adb.mjs`):
  connected or lost and why, bytes queued for the transport and not taken,
  bytes received and not yet a whole message, the last message each way and
  how long ago, every open stream (service, peer id, bytes each way, last
  message each way, waiting for an OKAY); the transport's state; the request
  in progress and its age, the queue behind it, the last adb state changes
  (`web/app/adb-diag.mjs`);
- **the machine** (`Machine::irq_diag`, export `vetro_irq_diag`), twice
  3 s apart: per core whether it is on, its IRQ line, kicks, WFI wake time,
  timer deadline, horizon wait; per core its GIC CPU interface; per virtio
  device its status, InterruptStatus, its SPI's GIC state (enabled, pending
  latch, line level, active, edge or level, target core) and each queue's
  indices as the device keeps them next to the guest's rings; the network
  stack's host connections with their TCP sequence state and retries;
- **the guest's own view** through a new adb stream outside the page's
  queue, else through the kernel console's shell (root on this userdebug
  image): /proc/interrupts twice, processes not plainly asleep, kernel
  stacks of adbd and of the request's process, binder transactions,
  system_server's blocked Java threads.

`tools/aosp/live-path.mjs` asks for them the first time an adb request gets
no answer (`<visit>-adb-diag.json`, a summary in the log);
`tests/web/browser-audio.mjs` when a request fails.

## What the diagnostics showed

Two stalls on the **base tree without ADR 0103** (e9684c8 with the
diagnostics, run 50543252391, jobs `base-c` 155955638385 and `base-f`
155955638545), at about 790 s of the path, identical in both and unchanged
over 3 s (base-c's lines):

```
virtio slot 28 (net): status=0xf interrupt_status=0x1 error=None; intid 76: enabled=1 pending=0 level=1 active=0 group1=1 edge=1 prio=0xa0 to=0
  queue 0: size=256 event_idx=1 dev[last_avail=7969 used_idx=7969 signalled_used=7969] avail[flags=0 idx=8159 used_event=7931] used[flags=0 idx=7969 avail_event=7969]
host conn 53: Established snd_una+6269422 snd_nxt+6269446 snd_max+6269446 ... rto=60000000us retries=10 ...
gic core 0..3: grp1=1 igrpen1=1 pmr=0xf0 active=[] sleep=0 hppi=None line=0
(guest, through the console)   19:  2413  0  0  0  GICv3  76 Edge  virtio3   (the same 2 s later)
```

The network device has raised its interrupt (InterruptStatus 1, line high)
and its SPI is edge-triggered, as the device tree declares (QEMU virt does
the same); the GIC holds no pending interrupt and no core has one to take.
The guest's count for that line does not move; its receive ring has 190
buffers the device could fill, and the driver waits for an interrupt
(`used_event` already passed). adbd is alive (epoll and futex waits), load
0.02 with four cores online. The host's TCP connection to adbd retransmits
into silence (`retries=10`, RTO 60 s): vetro-net gives up after 15
(`MAX_RETRIES`, about ten minutes of guest time) and the page then sees
**"adb: connection closed": sighting 1**, the same failure later in its
course. Sightings 2 and 3 are the same failure earlier: the request in
flight and the queue behind it never answered.

## The cause

The GIC model sees a virtio line only when `update_irqs` samples it; an
edge-triggered SPI latches pending on a rising edge between two samples. The
guest's handler acknowledges with a store to INTERRUPT_ACK (the line falls);
the machine then services the devices (cores in parallel: at once in
`Board::settle`; in turns: in `Machine::run`, before `update_irqs`), and a
device with more done raises the line again. The GIC saw high, then high:
no edge; the interrupt already taken by the IAR is never pending again, and
the line stays high for ever because the driver acknowledges only after an
interrupt. QEMU calls `qemu_set_irq` on every change of the line, so the
same acknowledgement followed by a raise is a fall and a rise there.

The loss does not need parallel cores: `virtio_interrupt_raised_right_
after_the_guests_ack_is_not_lost` (vetro-machine) stages it with one core in
turns and fails without the fix. Four cores on a busy network make the
window frequent (a service right after every acknowledgement, on another
core's thread); with one core the device's work arrives mostly at quantum
boundaries, which is why only the four-core phones were seen to stall.

## Decision 2: the fall reaches the GIC at the guest's access

`Board::mmio_touched`: on every guest access to a virtio slot, if the
device's line is now low (an acknowledgement, a reset), the SPI's level is
set low in the GIC at once (`Virt::virtio_accessed`). Rises are still
brought by `update_irqs` at the same points as before. Falls come only from
guest accesses (INTERRUPT_ACK, a STATUS reset), so every 1→0→1 of a virtio
line is now seen as a fall and a rise, as in QEMU: for an edge-triggered
SPI the rise latches pending exactly as `qemu_set_irq(1)` does. One
difference remains, harmless: a raise followed by the guest's
acknowledgement of those same bits before any `update_irqs` is a pulse in
QEMU (a spurious interrupt whose handler finds nothing) and nothing here
(the driver read the bits it acknowledges, so no work is waiting).

Level-triggered lines are untouched: the UART, the RTC, the GPIO and the
timers' PPIs are declared level-high in the device tree and still follow
`update_irqs` only; the virtio SPIs are the only edge-triggered sources the
device tree declares. SGIs are edge-triggered by architecture but set
pending directly (`send_sgi_to`), with no sampled line.

**No new state.** The earlier fall is in the GIC's own line level, already
saved in snapshots; nothing transient is added, so a machine saved at any
point (the page's saves, deferred saves, exports, the Node tools) holds a
complete state. `virtio_raise_saved_before_the_lines_update_is_taken_after_
restore` (vetro-machine) saves right after a raise not yet in the GIC and
restores into a machine that takes the interrupt.

**A phone saved stuck by older code** (line high, InterruptStatus set, SPI
neither pending nor active, the driver waiting) would stay stuck after the
fix, since nothing would make an edge again. At every restore
(`Virt::restore`, `Virt::restore_pulled`) such a slot is latched pending
once (`Virt::relatch_lost_virtio_edges`). With the fix the state cannot
arise otherwise (a raise while the interrupt is active latches pending; a
raise after the acknowledgement is an edge), and a spurious virtio
interrupt is harmless to the driver (it reads InterruptStatus and
acknowledges what it finds). A snapshot in any other state restores to the
same bytes (`a_lost_virtio_edge_is_latched_once_at_restore`,
vetro-platform); published phones and visitors' saved phones restore as
before unless they were saved stuck, and then they recover.

**Replay.** Recordings replay with the cores in turns; the fix changes the
GIC only where an edge used to be lost (a recording that contains a loss
now takes the interrupt it missed and diverges from that point). CI's
replay tests are the check.

## Measurements

The path of `fix-four-a`: nightly.yml's `live-path` job, `&cpus=4`,
`--host-threads --cpu-bench 300000 --minutes 12`, on 4-thread hosted
runners, on temporary `android-run/adbstall-<n>` branches; a stall is a job
that fails with an adb request unanswered.

| Tree | Arm | Stalls / runs | Runs |
|---|---|---|---|
| e9684c8 (no ADR 0103) | default | 0 / 3 | 50498056615, 50498234763, 50500935090 |
| e9684c8 + diagnostics | default | 2 / 17 | 50541019090 (0/10), 50543252391 (2/7) |
| a608f54 / 6c8566f (ADR 0103) | automatic speed | 2 / 9 | 50516434978, 50519945129, 50538239266 |
| a608f54 + diagnostics | automatic speed | 0 / 17 | 50541021522 (0/10), 50543232871 (0/7) |
| a608f54 + diagnostics | `&speed=1` | 0 / 6 | 50543232871 |
| a608f54 | `&speed=1` | 0 / 8 | 50519945129, 50538239266 |

Before the fix: 4 stalls in 60 four-core runs over both trees; 2 / 20
without ADR 0103's code, 2 / 40 with it. On a608f54 `&speed=1` and the
automatic rule run the same machine path when the rule changes nothing
(`cfg.speed` only adds a `setSpeed` when the machine's speed differs and
turns the rule off; in `four-auto-d` the speed stayed 1 with no change made
from 23 s to the end). ADR 0103 is not the cause.

With the fix (the same path, both trees, 2026-12-19 and 2026-12-20): **0
stalls in 60 four-core runs** (runs 50545984786 and 50545987259, 0/20;
50556984360, 50556988765, 50556991288, 50556993159, 0/40), against 4 in 60
before it. If the rate before (1 in 15) were unchanged, 60 clean runs would
happen by chance with probability 0.933^60, about 1.6%.

The multi-core phone tests with the fix (`audio`, `audio-phone`, `taps`,
`android-responsiveness`, `android-save`, `navkeys-tablet`, and the disk
outage tests `outage-offline-60`, `outage-quiet-60`): green, run
50556996064. The branch's whole CI (`[ci full]`, run 50557015965 on
dae6dc0e) and the machine's tests: see the progress log.

## Not verified, and open

- **A separate finding, not the lost edge: `android-online (python)`
  failed in 2 of 4 nightly runs with the fix** (`android-run/adbstall-11`
  job 155998550066, `android-run/dev-11b` job 156014210232; passed in
  `dev-11` and `dev-11c`) and in 0 of 2 without it (`nofix-1`, `nofix-2`,
  2026-12-20); `android-online (node)` and `android-tls` passed in the six
  runs after `adbstall-11`. In both failures adb (the same virtio-net
  device and SPI) went on answering, so the receive path was not stalled.
  The relay's totals in both show the server's first flight (3208 bytes to
  the guest), then exactly 64 more bytes from the guest 15.8 s and 16.3 s
  later, then the connection closed, the browser showing
  `net::ERR_SOCKET_NOT_CONNECTED` and trying again minutes later; the two
  failures were also the slowest of the fourteen runs to reach the first
  exchange (102.7 and 105.2 s after the intent, against 63.6 to 95.3 s),
  and in the passing runs the same step took 8.4 to 16.6 s (16.6 s in
  `nofix-2`, without the fix). The reading is the guest's TLS handshake
  finishing about 16 s after the server's flight (64 bytes is the size of
  a TLS 1.3 client's ChangeCipherSpec and Finished) after the far end gave
  up, the open item of the guest's slow handshake on hosted runners. Not
  verified: the jobs keep no capture, so neither the content of the 64
  bytes nor who closed the connection (the server, the relay) and when is
  known. What would settle it: the guest's time in the handshake on a
  runner (certificate verification at about 400 MIPS, interpreter and JIT),
  a capture of the connection (the inspector's pcapng) kept by the job, and
  whether the test should accept the browser's retry.
- `android-https-fixture` in `android-tls` failed once with the fix
  (job 155998550110): the POST was not sent in 120 s while the page was
  compressing a 2186 MiB background save after the app's install; the
  gateway saw one DNS question and no connection, and adb answered after
  the failure. How long the save held the guest is not in the job's output;
  it passed in the other five runs.
- The failed waits of the Android Chrome tests now print the deep
  diagnostics (`tests/web/chrome.mjs`, at most 60 s more on a failure,
  nothing on a pass), so the next such failure carries the device's and
  vetro-net's state.
- A phone saved stuck by older code recovering at restore is shown by a
  test, not by a saved phone from the field.
- Replay of recordings made before the fix: covered by CI's replay tests
  only (no recording known to contain a lost edge).
