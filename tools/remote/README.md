# Running on the build VM

One build VM (8 threads, 62 GB) serves every agent. Jobs go through one
queue, `tools/remote/vm-run.sh`, so that measurements run alone and
everything else runs side by side. Phone runs read the phone from a mirror of
the bucket on the VM, so they do not need port 8080.

## The rules (give these to an agent verbatim)

1. Everything on the VM goes through `tools/remote/vm-run.sh CLASS OWNER MINUTES -- COMMAND`; never a bare `ssh`, `test.sh` or `flock` for phone runs.
2. `timing` = the run measures time (boot, MIPS, frame times, download speed): it runs alone, nothing else on the VM.
3. `functional` = the run asks "does it work" (phone checks, tests, builds): up to 3 run at once; this is the default choice. A phone with 2 or 4 cores online adds `--weight 2` (it counts as two).
4. OWNER is your agent name. You may have ONE job waiting; a second is refused (exit 75) until the first starts. Never loop on submit.
5. MINUTES is a hard limit: the job and everything it started (Chrome, servers) is killed at it (exit 124). Give a realistic one, not a huge one.
6. Inside a job use `$VETRO_RUN_PORT` (and `$VETRO_RUN_PORTS`) for servers and `$VETRO_RUN_TMP` for Chrome profiles and scratch files; never port 8080 or a fixed /tmp path in a functional job.
7. Phone pages read the phone from the VM's mirror: wrap the command in `tools/remote/with-app.sh` and open `"$VETRO_APP_URL&cpus=1"` (it is `.../app/?os=android&manifest=http://127.0.0.1:18080/aosp/<image>/manifest.json&catalog=http://127.0.0.1:18080/catalog/v1.json`).
8. A run through the mirror has no real network in it: a run that measures the download must be `timing`, use the bucket (`with-app.sh --bucket`, port 8080) and say which it used.
9. `vm-run.sh status` shows who runs and who waits; `vm-run.sh cancel OWNER` withdraws your waiting job (`cancel JOB-ID` just that one job), `--running` stops your running one; `vm-run.sh follow OWNER` re-attaches to its output.
10. If the VM is off (exit 3), run light checks locally and functional phone checks on GitHub's runners (`tools/remote/gh-run.sh`).

## Commands

From an agent's worktree on the Mac:

```sh
# A functional phone run (live path, light phone, one core, 3 minutes of session):
tools/remote/vm-run.sh --no-artifacts functional web-agent 30 -- tools/remote/with-app.sh --build \
  sh -c 'node tools/aosp/live-path.mjs --url "$VETRO_APP_URL&cpus=1" --webgl --minutes 3 --profile "$VETRO_RUN_TMP/chrome" --out out/live-light'

# A timing run (alone on the VM; here against the real bucket, on port 8080):
tools/remote/vm-run.sh timing perf-agent 60 -- tools/remote/with-app.sh --bucket \
  sh -c 'node tools/aosp/live-path.mjs --url "$VETRO_APP_URL&cpus=4" --webgl --minutes 8 --profile "$VETRO_RUN_TMP/chrome" --out out/live-c4'

# Tests and builds are functional jobs too:
tools/remote/vm-run.sh functional cpu-agent 60 -- cargo test --release -p vetro-boot-tests

tools/remote/vm-run.sh status
tools/remote/vm-run.sh cancel web-agent            # withdraw the waiting job
tools/remote/vm-run.sh cancel web-agent --running  # stop the running one
tools/remote/vm-run.sh cancel 01234-web-agent      # withdraw one job by its id
tools/remote/vm-run.sh bump 01234-web-agent        # move a waiting job to the front (coordinator only)
tools/remote/vm-run.sh follow web-agent            # its output again, until it ends
tools/remote/vm-run.sh mirror status               # what the mirror has
tools/remote/vm-run.sh mirror sync                 # bring it up to date (a queued job)
```

Options before the class: `--dir DIR` (another worktree), `--detach` (queue
and return; prints the job id), `--max-wait MIN` (give up after MIN minutes
in the queue, exit 75), `--weight 2` (a functional job that counts as two of
the three slots: a phone with 2 or 4 cores online, a parallel build),
`--no-sync` (do not rsync the worktree: needed while
another job of the same worktree is queued or running, since syncing would
change its files under it; the submit says so), `--no-artifacts` (sync the
sources only, not `target/guest-kernel`, `target/guest-bins` and
`target/aosp/out`, 1.6 GB, which a page that reads the mirror does not need).

The job lives on the VM, not in the ssh session: if `vm-run.sh` is
interrupted (an agent's 10-minute tool limit, the Mac sleeping), the job goes
on until it ends or reaches its limit; `follow` picks its output up again and
returns its exit status. Its log stays in `~/vm-run/done/<id>/log` for a
week. The worktree is synced to `~/vetro-test/<name>` as with `test.sh`;
`out/...` paths in the examples are inside it (fetch them with `rsync`/`scp`).

## Classes and the queue

- **timing**: exclusive. It starts only when nothing else of the queue runs,
  and holds `~/vm-measure.lock` exclusively while it runs.
- **functional**: up to 3 slots at once (`~/vm-run/slots` changes it; a job
  with `--weight 2` takes two), never while a timing job runs; each holds
  `~/vm-measure.lock` shared.
- **One queue, in arrival order, with backfill.** A job starts when it is
  the first waiting job and its class allows it. A functional job further
  back may start earlier in an idle slot (backfill) when it fits in the free
  slots now and cannot delay a job ahead of it: the first job held must still
  start as soon as any running job ends, and every job ahead must still fit
  beside the jobs that passed it. So a weight-1 job runs beside a weight-2 one
  while another weight-2 job waits for the third slot to grow into two.
  Nothing passes a waiting timing job: once a timing job waits, functional
  jobs that arrive after it wait behind it (a turnstile), and timing jobs are
  served in arrival order: a timing job waits at most for the jobs already
  running to end.
- **`bump JOB-ID`** moves one waiting job to the front; it is refused while a
  timing job runs or waits ahead of it, or when a job ahead was queued by an
  older queue version.
- **One waiting job per owner**: a second submit while the first still waits
  is refused with exit 75 and a message; once it has started the owner may
  queue the next. A long-running owner cannot fill the slots ahead of others:
  their earlier jobs are ahead in the queue.
- **Old-style `flock ~/vm-measure.lock CMD`** still works and is excluded
  correctly: it waits for running queue jobs (they hold the lock), queue jobs
  wait for it, and while it is waiting no new functional job starts (the
  queue reads `/proc/locks`). Do not use it for new work.
- **Limits and cleanup**: each job runs in its own session under a supervisor
  that is a child subreaper. At the end, at the time limit (SIGTERM, then
  SIGKILL 20 s later; exit 124), on `cancel --running` or if the supervisor is
  signalled, every process of the job is killed (its session, every
  descendant, even ones that called `setsid` like Chrome, and anything
  carrying `VETRO_RUN_ID=<id>`), its temporary directory removed and the lock
  released. If a supervisor itself is killed with SIGKILL, the next queue
  operation (any submit, `status`, a waiting job's poll) cleans up after it.

Job environment:

| Variable | Value |
|---|---|
| `VETRO_RUN_ID`, `VETRO_RUN_OWNER`, `VETRO_RUN_CLASS` | the job |
| `VETRO_RUN_PORT` | the first of its ports: 20000 + 100 x slot for a functional job; 8080 for a timing job (the only one allowed on 8080) |
| `VETRO_RUN_PORTS` | its 100 ports, `first-last` |
| `VETRO_RUN_TMP`, `TMPDIR` | its temporary directory, removed at the end |
| `VETRO_RUN_LOG` | its log file |
| `VETRO_MIRROR` | `http://127.0.0.1:18080` |
| `VETRO_MIRROR_MANIFEST`, `VETRO_MIRROR_CATALOG` | the mirror's image manifest and app catalog |
| `VETRO_MIRROR_QUERY` | `manifest=...&catalog=...`, for a page address |
| `VETRO_QEMU_AARCH64`, `VETRO_QEMU_SYSTEM_AARCH64`, `VETRO_CHROME`, `PATH` | as in `test.sh` (QEMU 10 in `~/qemu/bin`, cargo) |

## How many functional jobs at once

Measured on this VM (8 threads, 62 GB) with `tests/remote/vm-sample.py`
(every 5 s: the VM's CPU and memory, and per run the CPU time and Pss of all
of its Chrome's processes), phone runs in headless Chrome with WebGL
(`live-path.mjs --webgl`; `tests/remote/vm-smoke.sh` repeats them):

| Phone run (each alone on the VM) | CPU, threads: median / p90 / max | Memory (Pss): median / max |
|---|---|---|
| 1 core online (live path, live site, 10 min) | 1.30 / 2.57 / 3.50 | 2.6 / 3.4 GiB |
| 2 cores online (3 runs of 6 min) | 2.3-2.5 / 3.5-3.7 / 4.4 | 3.1-3.2 / 3.75 GiB |
| 4 cores online (2 live paths, 2 cold boots, 5-14 min) | 2.3-4.0 / 4.5-5.5 / 5.6 | 1.6-3.1 / 4.4 GiB |

(2026-12-04, sampled while other agents' timing runs held the VM; the
overlap measured by `tests/remote/vm-smoke.sh` is in `docs/progress/M4.md`.)

Memory is never the limit (three runs take at most about 11 of 62 GB); CPU
is. Three one-core runs need about 4 threads at their medians and, even if
their p90 peaks met, under 8: so **3 slots**, and a phone with 2 or 4 cores
online counts as two (`--weight 2`): one such run and one one-core run, or
three one-core runs. Functional phone runs should keep one core online
(`cpus=1`, which is also what `auto` does on the phone today) unless the
cores are what they check. `~/vm-run/slots` changes the count for everyone.

## The mirror of the bucket

`~/vetro-mirror/` is laid out exactly like the bucket: the current image
(`aosp/<version>/` with `manifest.json`, the boot images, `super.img`,
`userdata.img`, `web/disk.json`, `web/disk-head.bin`, `sources/`), every
ready-made phone (`snapshots/<key>.json|.snap|.jit`, `apps/demo/snapshots/`,
and each app's `apps/<id>/snapshots/<key>.json` that points at the shared
demo phone), and the app catalog (`catalog/v1.json`, its APKs and icons).
`tools/remote/mirror.mjs` builds and updates it; `tools/remote/mirror-serve.mjs`
serves it, read-only, on `http://127.0.0.1:18080` (started on demand by the
first job that needs it and left running; `vm-queue.py mirror-start`).

**Address options.** A page on any port and origin runs the phone from the
mirror with two options:

```
manifest=http://127.0.0.1:18080/aosp/android-15.0.0_r36-BP1A.250505.005.D1-fc198d7/manifest.json
catalog=http://127.0.0.1:18080/catalog/v1.json
```

- `manifest=` moves the whole image: the boot images and the disk map are
  read next to it, and so are the ready-made phones (`snapshots/<key>.json`,
  `.snap`, `.jit` next to the manifest; `app=<id>` and `demo=1` look in
  `apps/<id>/snapshots/` and `apps/demo/snapshots/` next to it). `prebuilt=`
  is not needed.
- `catalog=` moves the app catalog; its APKs and icons are relative to it.
- Nothing else of the page goes to the bucket: the app, the wasm and the
  `android-prebuilt.json` hint come from the page's own server, and the phone
  has no network unless `gateway=` is given. This was checked with Chrome
  told that the bucket's host is unreachable (`--host-resolver-rules`): see
  the smoke test in `docs/progress/M4.md`.
- Tools that take a manifest take the mirror's: `tests/web/android-chrome.mjs`
  (`VETRO_ANDROID_MANIFEST=$VETRO_MIRROR_MANIFEST`), `check-phones.mjs
  --manifest $VETRO_MIRROR_MANIFEST --port $VETRO_RUN_PORT`.

**No real network in it.** A run through the mirror reads the phone from the
VM's disk: its download times say nothing about a visitor's. A run that
measures the download must use the bucket (a timing job, port 8080,
`with-app.sh --bucket`) and its report must say which it used.

**Checked files.** Every file is checked against the bucket's own index
files: the image's files against `manifest.json` (size and SHA-256),
`disk-head.bin` against `web/disk.json`, each `.snap` against its info file,
each APK against `catalog/v1.json`. The bucket gives no SHA-256 for three
kinds: the `.jit` hints (their size is in the info file), `.blocks.json` and
the catalog's icons: those are checked by size (and against the image's
GitHub release, `phones.json`, when it lists them). The index files themselves
are copied as fetched.

**Sync.** `vm-run.sh mirror sync` (a functional job of owner `mirror`,
rate-limited to 20 MB/s at nice 19 / idle I/O; `--now` runs it at once
outside the queue) fetches the index files, compares them with what the
mirror verified (`.mirror/state.json`), downloads only what changed, each
file into a temporary dot-name next to its place (the server never serves a
dot path) renamed into place once verified, writes the index files last
(the data before the files that name it), and removes files no longer on the
bucket. The bucket has no listing, so phones are found by key: the release
definitions (`tools/release/image-*.json`), the image's GitHub releases, the
live site's `android-prebuilt.json`, the info files a page asked the mirror
for and did not find (`.mirror/misses.log`: the next sync fetches them if the
bucket has them), and `--key KEY`. A new phone published on the bucket under
a key none of these name is not mirrored until one does: a run that asks for
it gets a 404 (a cold boot), logged, and the next sync picks it up.

## GitHub's hosted runners

When the VM is off or busy with timing runs, a functional phone check can run
on GitHub's hosted runners: `nightly.yml` runs its Android jobs (`android`:
tests/web/android-chrome.mjs; `android-online`: the gateway; `live-path`) for
every push of a branch named `android-run/<name>`, about 15 minutes, results
as annotations:

```sh
tools/remote/gh-run.sh start web-agent-install     # push HEAD as android-run/web-agent-install
tools/remote/gh-run.sh wait web-agent-install      # wait, then print each job's result and annotations
tools/remote/gh-run.sh read web-agent-install      # the same, for a finished run (or a run id)
tools/remote/gh-run.sh clean web-agent-install     # delete the branch afterwards
```

The runners have 4 threads and no GPU, build the wasm themselves and use the
real bucket on port 8080; they differ from each other by up to about 1.5x, so
they are for "does it work", not for timing comparisons. An experiment's
variants are extra rows of `live-path`'s matrix on the branch's own commit
(never merged).

## Tests

```sh
python3 tests/remote/test_vm_queue.py -v      # on the VM (Linux): the queue with dummy jobs, its own lock dir
node tests/remote/mirror-serve.test.mjs       # anywhere: the mirror's server
tests/remote/vm-smoke.sh                      # from the Mac, VM free: real phones through the queue and the mirror
```

## Reading the screen during a measurement

A test or probe that reads the phone's picture while it measures should
follow the frames rather than a timer: read the canvas again only after the
page drew a new frame (`vetroState.gpu.frames` changed), from a small copy,
and take screenshots at events (a turn, an action). Each read of the WebGL
canvas is host work beside the machine's; how much it slows the guest has
not been measured (job 00119's slow turns, first blamed on a 250 ms
sampler, were the guest itself: 0.2 x real time with no sampler at all in
job 00125, Settings relaying out after its restart).
