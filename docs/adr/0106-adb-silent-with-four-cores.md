# ADR 0106 — An adb that goes silent with four guest cores: what a stall leaves behind

- Status: proposed (M4, 2026-12-19, branch `smp/adb-four-cores`). Follows
  ADR 0099 (`window.vetroDiag`), 0098 (its amendment on a lost adb
  connection), 0042 (the cores in parallel) and 0103 (the guest speed with
  the cores in parallel). No change to any interface in `docs/specs/`: one
  new read-only export (`vetro_irq_diag`), optional for the page.

## Context

Two sightings on the four-core phone, neither explained:

1. Phone test `audio` (tablet, 4 cores, run 50442995990, dev at abef082):
   "adb: connection closed" 518 s after "adb ready", on the first request.
   The guest TCP stack's give-up time (vetro-net `MAX_RETRIES`, about ten
   minutes of guest time) fits a connection whose segments the guest
   stopped acknowledging.
2. `android-run/twocore-13`, job 155871898973 (`&cpus=4`, tree 6c8566f, ADR
   0103 merged): the tap on Settings changed the screen, `dumpsys window`
   still answered (focus on `Taskbar Overlay`), then `dumpsys activity
   activities` did not answer in 120 s, and nothing after it did, while the
   guest was idle and the Home key (virtio-input) worked. The page runs its
   adb requests one at a time (`runAdbOp`, `android.busy`): one request
   that never ends holds every later one, so "adb silent" there may be one
   guest command that hung, not the connection.

## Decision (so far): a stall explains itself

`window.vetroDiag({ deep: true })` (ADR 0099's diagnostics) now also
collects, only when asked:

- **the page's adb client** (`AdbClient.debugState`, `web/node/adb.mjs`):
  connected or lost and why, bytes queued for the transport and not taken,
  bytes received and not yet a whole message, the last message each way
  and how long ago, every open stream (service, peer id, bytes each way,
  last message each way, waiting for an OKAY, buffered); the transport's
  state; the request in progress and its age, the queue behind it, the
  last adb state changes (`web/app/adb-diag.mjs`);
- **the machine** (`Machine::irq_diag`, `vetro_irq_diag`), twice 3 s apart:
  per core whether it is on, its IRQ line, kicks, WFI wake time, timer
  deadline, horizon wait, requests; per core its GIC CPU interface (enable,
  PMR, active priorities, ProcessorSleep, highest pending, line); per
  virtio device its status, InterruptStatus, its SPI's GIC state and target
  core, and each queue's indices as the device keeps them next to the
  guest's rings (avail idx, used_event, used idx, avail_event); the network
  stack's host connections with their TCP sequence state and retries;
- **the guest's own view** through a new adb stream on the same
  connection, outside the page's queue (does adbd answer at all?), else
  through the kernel console's shell: /proc/interrupts twice, processes not
  plainly asleep, the kernel stacks of adbd and of the request's process,
  binder transactions in flight, system_server's blocked Java threads.

`tools/aosp/live-path.mjs` asks for them the first time an adb request
gets no answer (`<visit>-adb-diag.json`, a summary in the log and in the
`live-path` job's notices); `tests/web/browser-audio.mjs` when a request
fails. Nothing runs while the phone works.

## Measurements (open)

The path of `fix-four-a`: nightly.yml's `live-path` job, `&cpus=4`,
`--host-threads --cpu-bench 300000 --minutes 12`, on 4-thread hosted
runners, on temporary `android-run/adbstall-<n>` branches; a stall is a job
that fails with an adb request unanswered.

| Tree | Arm | Stalls / runs | Runs |
|---|---|---|---|
| e9684c8 (no ADR 0103) | default | 0 / 3 | 50498056615, 50498234763, 50500935090 |
| e9684c8 + diagnostics | default | 0 / 10 | 50541019090 |
| a608f54 / 6c8566f (ADR 0103) | automatic speed | 2 / 9 | 50516434978, 50519945129, 50538239266 |
| a608f54 + diagnostics | automatic speed | 0 / 10 | 50541021522 |
| a608f54 | `&speed=1` | 0 / 8 | 50519945129, 50538239266 |

With ADR 0103's code: 2 / 27; without: 0 / 13. Fisher's exact test:
two-sided p = 1.0 (`fisher.py 2 27 0 13`); nothing is decided. On a608f54 `&speed=1` and the
automatic rule run the same machine path when the rule changes nothing:
`cfg.speed` only adds a `setSpeed` when the machine's speed differs and
turns the rule off; in the stalled job `four-auto-d` the speed stayed 1
with no change made (turns or parallel) from 23 s to the end, and the
guest was idle (400 MIPS for four cores) from 63 s.

What the stalled runs show without the diagnostics: in both, a first
request (`dumpsys activity activities` in `fix-four-a`, `uiautomator
dump` in `four-auto-d`) never ended and every later request waited behind
it, while the screen, the input path and the Home key kept working.
