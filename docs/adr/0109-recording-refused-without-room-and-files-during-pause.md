# ADR 0109 — A recording whose first keyframe cannot fit is refused; the file manager's requests wait out a pause

- Status: accepted (M10, 2026-12-20, branch `quality/analysis-on-android`).
  Applies ADR 0088 (a save the heap cannot hold is refused, a trap stops the
  phone visibly) to recording. vetro-wasm ABI 30.

## Context

Before a public post about the analysis tools, they were tried on the
Android phone in Chrome on the Mac (live site, main at a608f54, the default
tablet profile restored from the ready-made phone, 4 cores in parallel;
2026-12-20, runs at 01:18 and 01:33):

- **Record froze the phone.** One click on Record in the Recording panel
  and vetro-wasm trapped (`record-start: unreachable` in the panel and the
  status line). From then on the instruction count stopped, adb did not
  answer, `vetroDiag` said "the Worker's event loop is held", and the page
  still said "Ready". The same in both runs. The module was at 2393 MiB of
  its 4 GiB when Record was pressed, and the Worker's console had no panic
  message: an allocation failure (Rust's out-of-memory abort is an
  `unreachable` trap and does not go through the panic hook), not a panic.
- The cause: `Machine::start_recording` takes the first keyframe at once,
  and a keyframe is a whole snapshot built in one buffer in the module's
  heap (`Machine::save`: the RAM compressed at the fast level, the disks'
  written clusters, the devices). The phone has 2 GiB of RAM; with the
  module already at 2.4 GiB that buffer and its growth do not fit in
  wasm32's 4 GiB. The trap happens under the board's lock (ADR 0088's
  `BoardCell`), so the machine Worker waits for it for good. `rr()` in the
  Worker caught the trap like any error, said "record-start: unreachable"
  and went on running a machine that could not run.
- Even if the first keyframe fitted, the default interval (a keyframe every
  200 M instructions) is half a second of the phone at the ~400 MIPS it ran
  at: hundreds of MB every half second. Recording on the phone needs
  keyframes built outside the module's memory (streamed, like the deferred
  save of ADR 0046, or the recording started from the phone's own save) and
  an interval that suits a phone. That is a unit of its own, not this one.
- **A file opened while the phone was paused was never opened.** While the
  visitor's Pause holds the machine, the Worker dropped every message of
  the page's inbox (so taps and keys made during the pause do not reach the
  phone later). The file manager's requests travel in the same inbox: they
  were dropped too, and their promises were never settled. After Play the
  click did nothing; clicking again worked. adb requests travel apart and
  were simply answered after Play.

The file manager itself (SQLite rows inserted and edited from the panel,
read by the guest's `sqlite3` and shown by Settings' personal dictionary;
SharedPreferences edited, kept by the launcher when it rewrote the file;
the live watch within 0.1-1.2 s) worked on the phone as the guide says.

## Decision

1. **vetro-wasm refuses a recording whose first keyframe it cannot hold,
   before it takes anything.** `vetro_record_start` now returns a code: 0
   started, 1 refused with the reason in the message ("no memory for the
   recording's first keyframe (up to N MiB: …; heap M MiB)"). The bound is
   the keyframe's worst case: the RAM as it is (pages that do not
   compress), the disks' written clusters at 4 KiB each, and what a
   streamed save needs besides (ADR 0088: the GPU's contents and 32 MiB of
   scratch). It is asked for fallibly and given back at once, as the save's
   probe; `vetro_snapshot_save_limit` caps it for tests. On the phone the
   bound (about 2.2 GiB) is more than one wasm32 allocation can be, so it
   is refused without growing the memory; on the Linux demo (1 GiB of RAM)
   it fits and recording is unchanged. A bound and not a guarantee: the
   later keyframes of a recording are not probed (2 covers them).
2. **The page says it in words, and the phone runs on.** `recordStart`
   throws an error with code `Memory`; the Worker posts it as a refusal and
   resumes the cores; the Recording panel and the status line say:
   "Recording is not available on this phone yet: its first keyframe does
   not fit in the page's memory. The phone goes on as before. Recording
   works with the Linux demo (?os=linux)." (the module's reason on hover in
   the panel, after it in the status line).
3. **A trap on the recording path stops the phone visibly.** `rr()` no
   longer swallows a `WebAssembly.RuntimeError`: it does not resume the
   cores (their lock may be held) and rethrows, so the run loop ends and
   the page shows "Vetro stopped (the machine failed (…); reload the page
   to resume from the last saved phone)", as for a trap anywhere else in
   the loop (ADR 0088, 3).
4. **The file manager's requests wait out a pause.** While paused by the
   visitor the Worker still drops taps, keys and other inputs, but keeps
   the file manager's requests, in order, and runs them after Play. They
   are answered by the guest's own service (`vetro-files`, ADR 0020), which
   is frozen while paused, so they cannot be answered earlier; refusing
   them at once would turn an ordinary click during a pause into an error,
   while adb requests already wait the same way.

5. **The memory scanner's freezer reads core 0 where it is.** Found while
   writing the phone test (2026-12-20, live site): a frozen value was never
   written with the cores in parallel; the freeze was dropped within half a
   second (the freeze count went 1, 0), while with `?cputurns=1` the same
   freeze held (the process wrote 5555 out). With the cores in parallel
   core 0's state moves into `Machine::par` and `Machine::cpu` is left
   empty (ADR 0042); the freezer runs between two slices without pausing
   the cores (the scans, reads and writes pause them, so they worked), its
   kernel walk read zero registers, found no process, and the entry was
   dropped as if the process had exited. `Machine::with_guest` and
   `with_guest_unlocked` now read core 0 from `par` while in parallel. The
   same view serves the TLS search of ADR 0092, which runs between slices
   with the cores in parallel too.

6. **HTTPS in clear with the cores in parallel.** Measured on the Mac
   (2026-12-20, `tests/web/android-tls.mjs` against CI builds, 4 cores in
   parallel as the page chooses them there): on main a608f54 nothing was
   decrypted, no TLS connection was even seen (0 searches, no connections:
   the socket tap's events are tied to processes through the same empty
   registers as 5). With 5 alone one run decrypted both apps byte for byte
   and the next did not ("secrets not found: 61 MiB of memory searched in 3
   searches; 4/11 records decrypted"): ADR 0092's search relies on the
   guest standing still between two slices while it looks for a
   connection's secrets, which the library zeroes when it is done with
   them, and cores 1..n kept running through it. While a search goes on the
   Worker now holds the cores in turns (as on a single-core host) and puts
   them back in parallel when it ends; the TLS state says how many times
   (`coreHolds`). The phone runs on one core for the length of a search
   (under half a second for the apps measured, up to about 10 s for a
   search that ends in "secrets not found"), only while "Decrypt HTTPS" is
   on.

## Tests

- `cargo test -p vetro-wasm recording_without_room`: a limit one byte
  under the keyframe's bound: refused with the reason, nothing recorded,
  the board's lock free, the machine runs; without the limit the same
  machine records with its keyframes.
- `tests/web/replay.mjs` (section 10 of `tools/web-test.sh`, the CI job
  that runs it): the M3 guest refuses a recording under a 1 MiB limit
  (code `Memory`, state idle, no log), then records and replays exactly as
  before.
- `tests/web/browser-analysis.mjs` (section 12), step 8: Pause, a file
  opened in the file manager meanwhile, Play: the file opens with its text.
  It fails without 4 (the request is never answered).
- `cargo test -p vetro-machine the_guest_view_reads_core_0`: in parallel
  the guest view has core 0's registers (red before: zero).
- `tests/web/android-analysis.mjs` (`phone-tests` entry `analysis`), the
  phone in Chrome through the page's controls: Record pressed: the sentence
  in the panel and the status line, the button still says Record, nothing
  is recording, the instruction count moves and an adb shell answers,
  before and after; Pause: the count stands, an adb request and a file
  request made meanwhile are answered after Play; the file manager: a
  SQLite row inserted and a cell edited, a preference saved, read back by
  the guest, a new file in the tree; the memory scanner on a shell process
  holding a known Int32: New scan, Exact refine, Set (the process writes
  the new value out), Freeze (it holds against the process's increment),
  Hex.
