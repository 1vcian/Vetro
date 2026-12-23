# ADR 0111 — A Worker is held while it starts; what a WebDriver session does to Firefox

- Status: accepted (M10, 2026-12-22, branch `quality/firefox-two-cores`).
  Corrects ADR 0046 (the saver Worker) and ADR 0078 (the lazy download's
  fetcher Worker); adds a phase to ADR 0101's matrix.

## Context

In `browser-run.yml` the phase `smp` in Firefox (the Linux demo with two
cores) failed now and then: a prompt after 3 s, then nothing for 120 s, then
`Cannot read properties of null (reading 'send')` (run 51129666410, attempt
1, and once on 2026-12-20).

**The message was the harness's.** `Page.#where`, which describes a page
whose wait ran out, asked the DevTools connection for the browser's targets;
a WebDriver page has none. It hid what had stopped.

With that fixed, the phase was repeated on hosted runners (Firefox 161,
Chrome 158), with the machine Worker's steps traced and, at a hang, the
browser's native stacks (gdb, named with Mozilla's symbol server). Two
different faults came out.

**1. The saver Worker was collected while it started: a fault visitors could
hit.** `getSaver()` made the Worker in a local variable. Until its `ready`,
only its own handlers referred to it, which is not a reference from outside.
Firefox takes such a Worker once its event loop is idle (`WorkerPrivate::
IsEligibleForCC`; collecting the `Worker` object calls `Terminate`), and it
is idle while it waits for `WebAssembly.instantiate` or for OPFS. No `error`
event is sent. The save waited for `ready` for ever, and the machine's loop
waits for the save: the phone froze on "saving the snapshot", with the page
still "Ready". Observed, not deduced: at the hang the cores had stopped
cleanly, the step was "starting the saver", the process had one DOM Worker
thread (the machine's), and a `FinalizationRegistry` on the saver reported
it collected 0.1 s after the save began.

It has nothing to do with the second core as such: any first save starts
the saver, on Linux and on the phone. Stopping the cores just before may
make a collection likelier (not measured). The lazy download's fetcher
Worker had the same shape: a local variable, its handlers, and the function
waiting on them.

**2. Under a WebDriver session Firefox sometimes never returns from a nested
`new Worker`: visitors do not meet it.** The machine Worker's thread sat in
`Worker::Constructor` → `WorkerDebuggerManager::RegisterDebugger` →
`WaitForIsDebuggerRegistered`. By Firefox's source a parent Worker waits
there only when a debugger listener exists. Measured with a page of our own
that makes trivial Workers in a Worker, 60 fresh browsers per row, up to
1000 Workers each (run 51144972685):

| Firefox 161 started | browsers that blocked | Workers made |
| --- | --- | --- |
| plainly, as a visitor does | 0 of 60 | 60,000 |
| with a BiDi session, no event subscribed | 52 of 60 | 16,000 |
| with a BiDi session and `log.entryAdded` | 50 of 60 | 17,480 |

Not measured: a visitor with the developer tools open, which also register
a listener.

## Decisions

1. **A Worker is referred to from outside from the moment it is made.**
   `startSaver` (`web/node/background-save.mjs`) keeps the saver in a
   module-level set until it fails; `LazyPhone` keeps its fetcher in
   `fetcherWorker` while it runs. The core Workers were already held
   (`Machine.#par`), and the page's machine Worker is a module variable.
2. **Two tests.** `tests/web/unit.mjs` runs the collector on a Worker that
   never answers, with a control that is collected; it fails without either
   reference. The matrix's phase `saver` starts the real saver 30 times
   while its parent allocates.
3. **The phase `saver` runs in a Firefox without WebDriver**, its page
   reporting with a request: 30 nested Workers under BiDi would often meet
   fault 2, and a visitor's Firefox is the one that matters.
4. **Fault 2 is named, not retried.** The phases that need typing still use
   BiDi, so `linux`, `smp` and `phone` can still block there. The failure
   then says that the machine's Worker is held and points here;
   `VETRO_ON_FAIL` runs a command while the page is still open, for the
   native stacks that tell. Rejected: an automatic second attempt, which
   would hide a held Worker of our own.
5. **The diagnostics name the step.** `vetroDiag()` says which step of a
   save is in progress and for how long, and what each core Worker is doing.

## Results

Hosted runners, 2026-12-22, Firefox 161 and Chrome 158; "natural" is the
sequence `caps,sw,linux,smp` in a fresh browser each time.

| | without the reference | with it |
| --- | --- | --- |
| Firefox, natural: the saver never ready | 26 of 660 (runs 51134315637, 51140103823) | 0 of 660 (51140103823, 51147791471) |
| Firefox without WebDriver, saver under allocation: collected | 298 of 300 (51147791471) | 0 of 2100 (51147791471) |
| Chrome, saver under allocation: collected | 0 of 180 | 0 of 180 |
| Firefox, natural: blocked in `new Worker` (fault 2) | 1 of 660 | 5 of 660 |
| Chrome, natural: any failure | 0 of 150 | 0 of 30 |

Of the 26, the collection itself was traced in the 4 of run 51140103823; the
22 of run 51134315637, before that trace existed, stopped at the same step.
The rate depends on the host: one runner lost 10 savers of 30, most none.
Fault 2 is unrelated to the change (5 against 1 is within chance for a rare
event, p about 0.2); all six had the stack above. It leaves the phase `smp`
in Firefox failing about once in 200 runs.

## Consequences

- A visitor on Firefox no longer risks a phone frozen at its first save by
  this fault. Chrome never collected one (0 of 360, with and without the hold).
- A saver that is alive but never answers would still hold the machine: the
  wait has no limit. No such case was seen.
