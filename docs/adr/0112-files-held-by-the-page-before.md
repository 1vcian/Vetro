# ADR 0112 — A start waits for the saved files the previous page's Workers still hold

- Status: accepted (M10, 2026-12-22, branch `snapshot/reload-handle`).
  Amends ADR 0091 (its amendment of 2026-12-19 took the machine lock for the
  sign that the files were free) and ADR 0052 (one machine per site).

## Context

`tests/web/android-lazy.mjs`, case `reload`, booted cold in 7 of 30 hosted
runs on 2026-12-22 (3 of 15 on 322dba12, 4 of 15 on 9c89c5d7): the page
after the reload found the disk cache and the snapshot "open elsewhere"
0.2-0.5 s after it started, and went on in memory.

**Who holds them.** The old page's machine Worker. The machine lock belongs
to the page's document and comes free with it, 9-105 ms after the reload. A
Worker ends only between two tasks; one that is inside a long synchronous
step runs on, and Chrome stops it by force after 2 s. Until then its sync
access handles, which are exclusive, stay open.

Measured with `tests/web/reload-handles.mjs` and a trace in the Workers
(which files each had open, its last event-loop turn, its blocking
requests): phone-tests run 51171621375, Chrome on hosted runners, the demo
phone, a probe tab that takes the machine lock and then tries every file.

| Reloaded while | Files still held after the reload | The old Worker | The next page, before this ADR |
|---|---|---|---|
| the first file is opened | 0 of 10 | idle | resumes, 10 of 10 |
| the ready-made phone downloads | 6 of 16, 52-149 ms | writing its resume record | resumes the download, 16 of 16 |
| **the saved phone is restored** | **20 of 20, 1991-2032 ms** | inside the restore, `.snap` and the disk cache open | **cold boot, 20 of 20** |
| the phone has just shown | 10 of 10, 212-333 ms (disk cache only) | inside its first steps | resumes; the disk cache of that visit in memory |
| the phone runs | 0 of 10 | idle between slices | resumes, 10 of 10 |
| a save runs in the background | 0 of 10 | idle; the saver Worker too | resumes, 10 of 10 |
| a save runs in the foreground (`bgsave=0`) | 10 of 10, 1990-2010 ms | inside the save, `.new` and the disk cache open | resumes the save before; disk cache in memory |
| a lazy phone's memory arrives (`?lazy=1`) | 9 of 16: one 103 ms, eight 1993-2029 ms | inside a slice, in blocking requests for missing pieces | cold boot, 12 of 16 |

In the lazy case the old Worker was seen finishing blocking requests up to
about 1.6 s after its page was gone, and its nested fetcher Worker ran on
as long as it did.

ADR 0091's amendment had measured "no file open when the lock came" in 56 of
56 rounds: every one left a phone that was running, between two slices.

**An ordinary visitor could hit it, and lost the phone.** The restore runs
at every visit after the first. A reload during it was enough. And the next
page did worse than boot cold: `loadMeta` answered "no snapshot" for one
whose file was open elsewhere, the page looked for the ready-made phone, and
`downloadTarget` deleted the saved phone's metadata before it failed on the
same file. Without
the fix (run 51175327912): 16 reloads during a restore of 16 booted cold, and
on the visit after them the visitor's phone was gone every time (the
ready-made one downloaded again in 15, another cold boot in one, whose reason
was not looked into). The page said nothing about it.

## Decision

1. **A Worker holds a Web Lock on the files for as long as it lives**
   (`web/node/opfs-wait.mjs`). The machine's Worker takes `vetro-files`
   (exclusive) before it opens or reads any saved data, and first checks that
   no saver Worker of an earlier page is left (`vetro-files-saver`, which
   savers share). So a page never reads a save that another Worker is still
   putting in place. This comes after the page's machine lock, which is
   unchanged: a second open tab waits there, as before, with the same words,
   and never reaches this.
2. **A file still open elsewhere is waited for** (`openSync`, used by the
   snapshot store, the disk cache, the overlays and the boot images): a
   Worker's lock and its handles come free separately.
3. **One limit for the whole start, 15 s** (`FILES_WAIT_MS`), seven times
   what Chrome needs to stop a Worker. After 0.3 s the status line says
   "waiting for this site's previous page to let go of the saved phone".
   Outside a start nothing waits. If the lock is still held at the limit, the
   visit runs without saved data and says so: it neither reads nor writes
   there.
4. **"Open elsewhere" is never "not there".** `loadMeta` and the recovery of
   a cut swap throw instead of answering that the snapshot is missing, so no
   caller can replace a phone it could not read.

Nothing takes a file from another Worker: the browser keeps handles
exclusive, and the lock only adds an order.

**Rejected.** Closing the files at `pagehide`: the Worker that holds them is
the one that cannot run a message. `worker.terminate()` at `pagehide`: the
page's end already ends its Workers, with the same 2 s; it would also break a
page kept in the back/forward cache. Moving the machine lock itself into the
Worker: the page's waiting, words and channel (ADR 0091) would move with it
for no gain.

## Tests

- `tests/web/unit.mjs`: a snapshot held elsewhere is waited for in a start,
  refused at once outside one and at the limit, and never reported missing; a
  cut swap whose new file is held is left alone; the locks' order.
- `tests/web/browser-lifecycle.mjs` step 5b (every CI run, Linux demo): the
  machine's Worker put in a long step with the saved machine's file open, the
  page reloaded. Without the fix: a cold boot, 2 of 2 (run 51173910998); with
  it the saved machine after 1808 and 1872 ms, 2 of 2 (run 51173904746).
- `phone-tests.yml` `reload`: the phone reloaded at each moment of the table.

## Results

Hosted runners, Chrome, 2026-12-22, f89967ed and 6bd4a20e (the same app code).

| | without | with the fix |
|---|---|---|
| `android-lazy.mjs --only reload` | 7 of 30 cold (dev, two commits) | 0 of 36 (run 51175232398); 14 of them took about 1.8 s longer to start, the wait |
| reload during a restore of the saved phone | 36 of 36 cold; 16 of 16 followed up had lost the phone | 0 of 32 (runs 51175332347, 51175339818, 51191863499) |
| reload while a lazy phone's memory arrives | 12 of 16 cold | 0 of 16 |
| the other six moments | all resumed | all resumed, 10 of each or more |

The start after a reload during a restore: 5.2 s at the median, against 3.6
of the start after a phone that was running. A start with nobody to wait for:
1 or
2 ms (18 starts after a phone that was running or saving, run 51191863499); in
the same run a start after a restore or an arriving memory waited 1.77-1.85 s.

The phone tests of saves and restores (`android-save`, `android-snapfile`,
`lazy`, `analysis`, `outage-offline-60`) pass on f89967ed (run 51175237424),
`ci.yml` in full on 6bd4a20e (run 51175345018).

## Consequences

- A reload during a restore takes up to about 2 s longer than another one,
  and brings the phone back.
- Measured in Chrome only. Firefox and Safari have both APIs; how long they
  let a busy Worker live was not measured.
