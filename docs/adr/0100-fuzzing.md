# ADR 0100 — Fuzzing the readers of bytes someone else controls

- Status: accepted (M10, 2026-12-19, branch `quality/fuzzing`). No change to
  an interface in `docs/specs/` or between crates, nor to the snapshot
  format: the fixes are inside `vetro-machine` (restore), `vetro-platform`
  (GPU, sound, queue restore), `vetro-gfxstream` and `web/node/adb.mjs`.
  Amended 2026-12-19 (branch `web/apk-parser-bounds`): the APK parser
  bounded and fuzzed (`web/node/apk.mjs`, the `apk` target).

## Context

Nothing in Vetro was fuzzed (`docs/threat-model.md`, "Known gaps";
`docs/research/post-launch-roadmap.md`, "Security"). Since ADR 0097 a
visitor can import a saved phone from a file anyone can hand them; its
SHA-256 list and the snapshot's own checksum are written by whoever wrote
the file, so a crafted file reaches the snapshot parser. A panic in wasm is
a trap: the visitor's machine ends (`web/app/worker.mjs`, the loop's
`catch`), so "it only panics" is a finding, and so is an allocation the
input sizes (wasm32 has 4 GiB; an allocation that fails is a trap too).

## The ranking

Read from the code on 2026-12-19 (`2606f6f`). Who controls the bytes, and
what a failure costs:

| # | Reader | Who writes the bytes | A failure costs | Fuzzed |
|---|---|---|---|---|
| 1 | Snapshot restore: `vetro-snapshot` and every `restore` of `vetro-machine`, `-platform`, `-net`, `-cpu`, `-mmu`, `-gfxstream` | anyone who hands a visitor a `vetro-phone` file (ADR 0097); the import's hashes are the file's own, and the pulled restore (`load_state_stream`, the one the page uses) parses everything before it checks the checksum | the import has already replaced the saved phone (the swap of ADR 0091), so every later visit restores the same file and traps again until the visitor deletes it; a state accepted but impossible can trap later, while running | yes: `snapshot` |
| 2 | The `vetro-phone` header (`web/node/phonefile.mjs`) | the same | an exception other than a refusal is "Something went wrong"; a file accepted that should not be | yes: `phonefile` (Node) |
| 3 | The network stack (`vetro-net`), from the guest | any app (TCP and UDP payloads, connection patterns, DNS queries); a guest with root (the Linux demo's visitor on his own machine) whole frames | a trap ends the phone; a saved phone with the app in it traps again | yes: `net-stack` |
| 4 | The same stack, from the gateway (`Uplink::input`, `Frame::decode`) | the gateway: none is deployed by default (`DEFAULT_GATEWAY = null`), so the owner's own or the user's Vetro Connect | as 3 | yes: in `net-stack` |
| 5 | The page's adb client (`web/node/adb.mjs`) | the guest's adbd, or whatever answers on port 5555 before it | `pump()` is called by the machine's loop: an exception stops the phone | yes: `adb` (Node) |
| 6 | The virtio devices (`vetro-platform`) | the guest kernel (rings, registers, configuration space); an app cannot reach them without a kernel exploit | a trap ends the phone | yes: `virtio` |
| 7 | The network inspector (`vetro-analysis::net`: TCP reassembly, HTTP, gzip, JSON, form, multipart, protobuf, DNS, TLS 1.3 records) | any app's traffic | a trap ends the phone, only while the network panel is open | yes: `net-analysis` |
| 8 | The gateway's lane (`relay/src/lane.mjs`, `protocol.mjs`, `dns.mjs`) | any browser with a session token | `onMessage`'s promise is dropped by `relay/src/node.mjs`: a rejection is unhandled and ends the Node process, every visitor's lanes with it | yes: `gateway` (Node) |
| 9 | The instruction decoder and interpreter | any app's code | a wrong result or a trap | no: compared with QEMU on random programs (ADR 0006) and per instruction; a coverage-guided target is not added here |
| 10 | The lazy restore's side file (`vetro_snapshot::lazy::Index`), the disk map, the catalog | the image host (hashed, ADR 0031/0033) | as 1 | no (below) |
| 11 | Vetro Connect's Python gateway (`relay/py`) | the user's own browser on localhost | the user's own process | no (below) |
| 12 | The files client (`vetro-machine::files`, M8) and the pcapng reader | the guest's `vetro-files` daemon (analysis, parked); pcapng is read back only by tests | an analysis panel | no (below) |

## Decision

### Harnesses

The Rust targets are plain functions of the input's bytes in a workspace
crate, `crates/vetro-fuzz` (`TARGETS`): `fuzz/` (cargo-fuzz, libFuzzer) calls
them, and `crates/vetro-fuzz/tests/corpus.rs` replays them in every
`cargo test --workspace`. Each target builds what the phone builds:

- **`snapshot`**: one byte picks the machine (the phone's devices, GPU with
  gfxstream, keyboard, touchscreen, network, vsock, sound and a
  copy-on-write disk; with one core or with the Android machine's four; or
  `restore_old_file.rs`'s disk machine) and the pulled piece size; the rest
  is the snapshot's content. The harness writes the header the machine
  expects (magic, version, its configuration hash, length, checksum): a
  crafted file has all of them right, so the parser is what is tested.
  Every input is restored pulled and whole into new machines. Checked: both
  ways agree; a restored state saves, and that save restores to the same
  bytes; the restored machine runs 4000 steps. Seeds: each machine's save,
  fresh and with RAM, disk clusters, console and input queued, and
  `crates/vetro-machine/tests/data/disk-phone-v4.snap`.
- **`net-stack`**: a program of guest frames (raw; TCP and UDP built with
  right checksums and with sequence numbers that follow the stack's or are
  chosen; ARP, ICMP), time passing, gateway frames (raw, or answers to the
  stack's own requests), port forwarding calls (adb's connection) and a
  save and restore of the stack mid-conversation (it must save the bytes it
  was restored from). Seeds: DHCP, ARP, ping, DNS, HTTP with the sinkhole,
  the same online through the gateway, adb.
- **`virtio`**: a device of the phone driven as Linux's driver does (status,
  features, queues in RAM, DRIVER_OK), then chains posted on its queues
  (buffers the input fills, readable or writable, raw flags such as
  INDIRECT), raw writes to the rings, the registers and the configuration
  space; at the end the transport and device are saved and restored (the
  same bytes), so every state a guest can make also tests the restore code.
  A test checks every device's seed gets its chains used.
- **`net-analysis`**: frames of four connections (sequence numbers right on
  both sides, so payloads reach the decoders), DNS, time, candidate TLS
  secrets; then every view the page shows (inspector JSON, HAR, timeline).
  Seeds: HTTP with JSON, chunked, gzip, form and multipart bodies, DNS, and
  RFC 8448's TLS 1.3 connection with its secret.

The JavaScript readers have no coverage-guided fuzzer under Node;
`tests/web/fuzz.mjs` is a generator-and-mutator loop: byte mutations
(flips, interesting 32-bit values, inserts, deletes, splices) and
structure-aware ones that keep the outer framing right (the header's JSON
with the sizes and hashes made right again half the time; adb messages;
lane messages), each input with a 5 s limit and unhandled rejections
caught. What it does not give: no coverage feedback (inputs are not kept
for reaching new code, only at random), no sanitizer, no minimisation (the
saved inputs are written by hand from the finding). Targets: `phonefile`
(`checkPhoneFile`, `importPhoneFile` into a store: a refusal is a
`PhoneFileRefusal` with its sentence, an accepted file is stored byte for
byte, only known metadata fields with their types), `adb` (handshake, AUTH,
a shell, a line watcher and a push at once: `pump()` never throws, calls
fail only with `adb:` errors), `gateway` (a lane with fake sockets, resolver
and clock: `onMessage` never rejects, the lane sends only gateway frames
and nothing after it closed).

### Limits

Every Rust target runs under `tools/fuzz.sh` with libFuzzer's
`-timeout=30 -rss_limit_mb=2048 -malloc_limit_mb=1024` and a `-max_len`
(256 KiB for `snapshot`, 64 KiB for the others); the programs inside the
targets are bounded (200-400 operations), and so are the machines (1 MiB
of RAM). The replay test has the same 1 GiB single-allocation limit (a
global allocator that fails larger requests): natively a huge zeroed
allocation succeeds lazily and would hide an out-of-memory finding.

### Where it runs

- **On demand**: pushing `fuzz-run/<name>` runs `.github/workflows/fuzz.yml`
  (every target for 20 minutes; `fuzz-run/<name>--<minutes>` for that many,
  at most 300), one hosted runner per Rust target with libFuzzer's fork mode
  on its cores, the JavaScript targets in one more job. The corpus is kept
  in the Actions cache between runs; findings and the libFuzzer log are
  uploaded as artifacts (14 days) and named in the annotations. `ci.yml`
  ignores those branches.
- **On every push**: the regression pass. `cargo test --workspace` (the
  `native` job) runs `crates/vetro-fuzz/tests/corpus.rs`: every target's
  seeds and every file under `fuzz/regressions/<target>/` (0.2 s on the
  Mac). `tools/web-test.sh` runs `tests/web/fuzz.mjs` without arguments:
  the files under `tests/web/fuzz-regressions/<target>/` and 300 inputs of
  each JavaScript target from a fixed seed (under 1 s).
- **Not on a schedule.** A nightly budget of 30 minutes per target: four
  Rust jobs and one JavaScript job, about 5 x (30 + 6 to build) = 180
  runner-minutes a night, 5400 a month. GitHub's standard runners are free
  for a public repository; billed, at the 2-core Linux price ($0.008 a
  minute), about $43 a month. The owner decides.

## Results

All on GitHub's hosted `ubuntu-24.04` runners (4 cores, libFuzzer fork
mode on all four), release build with debug assertions and overflow
checks, ASan; 2026-12-19. Executions and libFuzzer's edge coverage (`cov`)
and features (`ft`) are its last status line.

| Run | Commit | Per target | snapshot | net-stack | virtio | net-analysis | JavaScript (Node, no coverage) |
|---|---|---|---|---|---|---|---|
| 50466123649 | 330b0eb | 10 min | not run (cargo-fuzz did not build on the pinned nightly) | not run | (no target yet) | not run | 200 s each: phonefile 2.1 M inputs, adb 109 k, gateway 1.4 M; 0 findings |
| 50466982648 | 348cef5 | 20 min | 811 k execs, cov 5369, 2 crashes | 2.1 M, cov 5154, 0 | 2.2 M, cov 4449, 36 411 leaks | 11.4 M, cov 5308, 0 | 400 s each: 7.9 M, 225 k, 4.2 M; 0 |
| 50469500471 | c604be9 | 20 min | 1.2 M, cov 5435, 0 | 4.3 M, cov 5174, 0 | 62 crashes, 1 out-of-memory class | 13.6 M, cov 5354, 0 | 400 s each: 5.6 M, 189 k, 3.6 M; 0 |
| 50472029340 | 78fb7f0 | 45 min | 2.8 M, cov 5553, ft 11 911, 0 | 11.7 M, cov 5323, ft 30 438, 0 | 13.0 M, cov 5322, ft 12 750, 0 | 29.0 M, cov 5470, ft 23 828, 0 | 900 s each: 19.5 M, 265 k, 13.7 M; 0 |

Coverage is libFuzzer's count of instrumented edges reached, not a line
percentage (`cargo fuzz coverage` was not run). Executions per second:
snapshot about 250 (each input builds three machines), virtio about 900,
net-stack about 1100, net-analysis about 2400.

### Findings, each fixed with a test that fails without the fix

The minimal inputs are under `fuzz/regressions/<target>/` and
`tests/web/fuzz-regressions/<target>/` (written by hand from the finding,
or the artifact itself for the snapshot one, which holds only synthesised
fixture data); every one fails the replay without its fix (checked on the
Mac by reverting each fix).

1. **adb: an AUTH token longer than the key threw out of `pump()`**
   (`tests/web/fuzz.mjs`, first local run). `adbPadding` wrote the token at
   a negative offset: `RangeError`, out of `pump()`, which the machine's
   loop calls; the phone stopped. AOSP's adb ignores a token that is not
   20 bytes; so does the client now, and `adbPadding` refuses a long one
   with an `adb:` error. Test: `tests/web/adb.mjs` (tokens of 0, 19, 21,
   300, 4096 bytes); input `adb/auth-token-longer-than-the-key.bin`.
2. **adb: bytes that are not adb threw out of `pump()`**: `decodeMessages`
   throws on a wrong magic or a message over 16 MiB, by design, but
   `pump()` let it out, so the same stopped phone. Now the connection is
   lost (`lost = 'protocol: …'`, every call fails with an `adb:` error) and
   the page reconnects as after a close. Test in `tests/web/adb.mjs`; input
   `adb/message-with-a-wrong-magic.bin`.
3. **virtio-gpu: a control command allocated the length the guest stated**
   (local run of `virtio`, `malloc(4294706589)`). `DescChain::read_to_vec`
   allocated the chain's readable length (up to 4 GiB a descriptor) before
   reading; in wasm that allocation fails and the machine traps (on wasm32
   the length was also cut to 32 bits). A command longer than
   `MAX_COMMAND` (64 MiB) is now refused with `ERR_OUT_OF_MEMORY`, its fence
   kept, after reading only its header; virtio-net already bounded its
   frames. Test `gpu::tests::a_command_longer_than_the_limit_is_refused_unread`;
   input `virtio/gpu-command-of-4-gib.bin`.
4. **Snapshot: a core restored in user mode** (run 50466982648, 2 crashes,
   both this). The machine restored a `CPU ` section whose mode was user;
   the first step failed `step_system`'s assertion (debug), and a release
   build ran a state no machine can have. A restored core that is not in
   system mode is refused (`Error::Invalid`), for core 0 and for every core
   in `SMP `. Test `snapshot_versions::a_core_restored_in_user_mode_is_refused`
   (one and four cores); input `snapshot/core-in-user-mode.bin`.
5. **virtio: a restored queue error kept the file's string for ever**
   (run 50466982648, the 36 411 leaks: every input that left a device with
   a malformed-request error, saved and restored). The restore made the
   message `&'static` with `Box::leak`, as long as the file said. The five
   messages are now constants (`queue::malformed::ALL`) and a restore takes
   one of them back, or refuses the file. Test
   `net::tests::a_restored_error_message_is_one_of_the_devices_own`. (No
   saved input: the replay does not detect leaks natively.)
6. **virtio-gpu: RESOURCE_CREATE_2D overflowed** `width x 4 x height`
   (run 50469500471, 31 of the 62 crashes). Saturating now, so the largest
   sizes are out of memory. Test
   `gpu::tests::a_2d_resource_of_the_largest_size_is_out_of_memory`; input
   `virtio/gpu-2d-resource-of-the-largest-size.bin`.
7. **gfxstream: a colour buffer's size overflowed** `width x height x bpp`
   (same run, 15 crashes); the device's `size + used` could overflow next.
   Both saturate; the device refuses it as out of memory. Test
   `tests::the_largest_colour_buffer_has_a_saturated_size`
   (vetro-gfxstream); input `virtio/gpu-3d-colour-buffer-of-the-largest-size.bin`.
8. **virtio-snd: PCM_INFO and CHMAP_INFO allocated the item size the guest
   asked for** (same run, the out-of-memory class, 17 inputs), up to 4 GiB.
   An item size over `MAX_INFO_SIZE` (4096; Linux asks for 32 and 24) is
   now `S_BAD_MSG`. Test `snd::tests::a_query_for_huge_items_is_refused`;
   input `virtio/sound-query-for-items-of-4-gib.bin`.

Findings 3 to 8 need a guest kernel that misbehaves (or a crafted
snapshot, for 4 and 5); 1 and 2 need whatever answers the page on the
guest's port 5555. None was reachable by an ordinary app as far as the
code shows. Every finding's class was replayed on the fixed code (all 63
artifacts of run 50469500471 pass), and run 50472029340 (45 minutes a
target) found nothing.

Two things seen while reading `web/node/apk.mjs` for the ranking:
`zipRead` decompressed an entry without a bound before comparing it with
its stated size, and `resolveResource` followed references 8 deep across
every configuration. Both were confirmed, bounded and the parser added as
the `apk` target on 2026-12-19 (amendment at the end).

## What is not fuzzed, and why

- The instruction decoder and interpreter: ADR 0006's random programs
  against QEMU and the per-instruction tests already exercise them with a
  stronger oracle than "no panic"; a coverage-guided decoder target would
  find panics only (none of the decoder's paths allocate).
- The lazy restore's side file and the disk map: they come from the image
  host and are hashed against lists from the same host (ADR 0031); a
  compromised host is outside the threat model's scope. The side file is
  checked against the snapshot's head (`lazy::head_matches`).
- Vetro Connect's Python gateway: it listens to the user's own browser on
  localhost; a fuzzer for it (atheris) would need a second toolchain.
- The files client and the vsock daemon protocol (M8), and the pcapng
  reader: analysis is parked (the first release is emulation), and the
  pcapng reader is reached only by tests.
- The APK parser (`web/node/apk.mjs`) was here until the amendment of
  2026-12-19; it is now the `apk` target. What of it is still not covered
  is in the amendment.

## Amendment of 2026-12-19: the APK parser (branch `web/apk-parser-bounds`)

`web/node/apk.mjs` reads APKs from three places in the page: a file the
visitor drops or chooses (`web/app/main.mjs` → the Worker's `adbInstall`),
the F-Droid search (`web/app/fdroid.mjs`, in the page's main thread, then
the Worker) and the catalog (`web/app/catalog.mjs`, the same); Vetro
Connect's viewer (`relay/py/vetro_connect/viewer/workspace.js`) calls it
too. All of them reach `apkInfo` only (`zipEntries`, `zipRead`,
`parseAxml`); `parseArsc`, `resolveResource` and `apkIcon` are reached only
from `tools/catalog/add.mjs` and the tests (checked with `git grep`). The
catalog's and F-Droid's APKs are hash-checked first, so the bytes a
stranger controls are a dropped file's, and a dropped file can come from
anyone.

### The two things seen while reading, confirmed

Measured on the Mac (Node 22.20) at `a5465a5`, with inputs built by code
(`tests/web/apk-build.mjs`, scripts kept out of the repository):

- **`zipRead` inflated without a bound.** An APK whose `AndroidManifest.xml`
  is deflated zeros stating 1000 bytes: 16 KB of APK → 16 MiB inflated, 112
  MiB peak RSS, 36 ms; 64 KB → 64 MiB, 265 MiB, 104 ms; 255 KB → 256 MiB,
  854 MiB, 371 ms; then "wrong decompressed length". About 3.3 bytes of
  memory per byte of expansion, so a 4 MB APK would ask the Worker for
  about 13 GiB. Real.
- **`resolveResource` fanned out.** A `resources.arsc` of 1088 bytes whose
  entries 0x7f010000 and 0x7f010001 refer to each other in 6
  configurations: 10 077 696 values, 4.4 s, 1.5 GiB (3 configurations:
  19 683 values; 5: 1 953 125, 0.8 s). The values grow as configurations^9.
  Real, but only for the catalog tool.

Two more found by reading the same code for the fuzzer, both reached from
the page:

- **A string pool whose strings overlap** (offsets 4 bytes apart, each
  claiming 16 384 UTF-16 units) was decoded once per string: 2048 strings
  in a 49 KB manifest took 2.5 s and 1.9 GB; 8192 in 98 KB ran Node out of
  memory at 4 GB after 14 s.
- **Attributes of size 0**: an element claiming 65 535 attributes read
  them all from the same 20 bytes: 0.53 ms per 56-byte element, so a 64
  KB deflated manifest (about a million elements) would hold the Worker
  for minutes in one synchronous call.

### The bounds

- `zipRead` inflates a piece at a time into a buffer of the size the entry
  states and refuses as soon as the output would pass it; a stated size
  over `ZIP_READ_MAX` (64 MiB) is refused before inflating. The 256 MiB
  case is now refused in 3 ms with no memory growth (46 MiB peak RSS, the
  process's own). What real APKs need, over the catalog's three APKs and
  four F-Droid ones (FairEmail, KeePassDX, AntennaPod,
  NewPipe; 7 APKs, 450 MB, downloaded and hash-checked on 2026-12-19):
  the manifest, the only entry the page reads, is 2 to 117 KiB inflated
  (Chromium's the largest: a margin of 560 times); `resources.arsc` is
  stored, never inflated, in all seven (33 MiB in Chromium, which would
  fit inflated too); icons are under 30 KiB. Stored entries are copied as
  they are (no amplification: the copy is bounded by the file). The catalog
  tool's extraction of Chromium's `ChromePublic.apk` (364 MiB) from its
  snapshot ZIP asks for a larger cap (`{ max }`).
- `resolveResource` keeps a reference to an id already being resolved as
  a reference (a cycle is not followed round again) and looks at no more
  than `RESOLVE_BUDGET` (65 536) configurations per call, past which the
  table is refused. Every resource id of the seven real tables (65 642
  ids) resolved: the most configurations one call looked at is 296
  (FairEmail), so the margin is 221 times. A sparse type is searched by
  halves inside its chunk, as Android does.
- A string pool's offsets lie inside its chunk; strings at the same offset
  are decoded once; the characters decoded from distinct offsets are at
  most 4 times the chunk's bytes (the seven APKs' pools, manifests and
  resource tables: at most 0.91).
- An element's attributes lie inside its chunk, at least 20 bytes each
  (every real AXML's size).
- Every exported reader refuses only with `ApkError`, whose message is a
  sentence the page shows after the file's name ("not an APK, or an APK cut short: there is no
  ZIP directory at its end", "the APK is damaged or incomplete (…)", "the APK's
  AndroidManifest.xml is too large to read (…)"); an error from the bytes
  (a read out of bounds, a deflate stream that does not decode) becomes
  "the APK is damaged or incomplete" with its text. A manifest whose
  package is not a string is refused; an activity whose name is not a
  string is no launcher (it threw a TypeError).

No real APK that works today is refused: the old and new parsers give the
same `apkInfo`, the same `apkIcon`, the same bytes for the manifest and
`resources.arsc`, the same string pools and the same `resolveResource`
for all 65 642 ids of the seven APKs (0 differences). `apkInfo` takes 1-8
ms on them, `apkIcon` 1-180 ms (Chromium's adaptive icon).

### The page when the parser refuses

The Worker's `adbInstall` rejects; the reply carries the message; the
page shows `<file>: <sentence>` under the drop area and records it
(`vetroAndroid.state().installs`); the phone keeps running. The catalog
and F-Droid cards show `failed: <sentence>`. No unhandled rejection: the
inflate's reader is cancelled with its rejection handled. One gap found
on the way: a dropped file the browser cannot read (moved since it was
chosen, too large for memory) was an unhandled rejection in the page with
nothing said; now it is said. `tests/web/browser-clipdrop.mjs` drops three
refused APKs (not a ZIP, cut in half, the 64 MiB expansion) on the real
phone before the good one, and checks the sentence on the page and that
the good APK still installs and opens. Its first run (phone-tests run
50489513190) showed that an APK cut in half loses the ZIP directory at
its end and was refused as "not a ZIP archive", which misleads someone
with a broken download; the sentence now says "not an APK, or an APK cut
short".

### The `apk` target

`tests/web/fuzz.mjs`'s fourth target. Seeds built in code: the test app's
manifest (`tests/web/testdata/tocco-manifest.axml`, deflated) with a
stored and a deflated file; synthetic APKs whose icon is a raster through
`resources.arsc`, an adaptive icon, a path, and a reference cycle.
Mutations: the ZIP read back into its files (inflated), one file's body
mutated with its chunks' alignment kept (32- and 16-bit interesting
values) or byte-level, a method flipped, a name changed, a file doubled
or dropped, then zipped again with the stated sizes right 85 % of the
time (else 0, ±1, double, 64 MiB, 64 MiB + 1, 4 GiB − 1); or byte-level on
the whole file. Each input goes through `apkInfo`, `apkIcon`,
`zipEntries`, `zipRead` of up to 12 entries, `parseAxml`, `parseArsc` and
`rasterType` on each, and `resolveResource` of the icon and of the first
ids of each type. Invariants: every refusal is an `ApkError` whose message
starts "not an APK" or "the APK" and holds no `undefined`/`NaN`; a
deflated entry read is exactly its stated size; `resolveResource` stays
within its budget; `apkInfo`'s package is a non-empty string; an icon's
bytes are of the type it says; 2 s per input at most (the driver's 5 s
cannot stop a synchronous loop: a hang there stops the run, which the
job's limit reports).

Saved inputs (`tests/web/fuzz-regressions/apk/`), one per finding above,
each a whole APK: `manifest-that-expands-past-its-size.bin` (4 MiB of
zeros, stated 1000), `resource-reference-cycle.bin` (6 configurations),
`resource-references-that-fan-out.bin` (a chain of 9 in 5
configurations), `string-pool-with-overlapping-strings.bin` (8192
strings), `attributes-of-size-zero.bin` (4000 elements). Every fix has a
unit test that fails without it (`tests/web/unit.mjs`, "what a crafted
APK cannot make the parser do", checked on the Mac by reverting each fix:
the expansion, the string-pool budget, the attribute bound, the cycle
guard, the budget, the package check). The replay of the saved inputs
fails without the cycle guard and budget (both inputs: millions of
values) and without the attribute bound (4.4 s); it does not fail without
the expansion bound or the string-pool budget, because the fuzzer's
invariants do not measure memory (the unit test does, with peak RSS for
the expansion).

Runs: locally (Mac, 2026-12-19) 240 s, 1 500 281 inputs, 0 findings
(outcomes: 1 193 618 refused by `apkInfo`, 222 606 read, 84 057 with an
icon). In CI, all 2026-12-19:

- fuzz run 50489511199 (17e2fb2, `fuzz-run/apk-1--60--apk`, `apk` only,
  3600 s on a hosted runner): 9 536 594 inputs, 0 findings (outcomes:
  7 751 744 refused by `apkInfo`, 1 643 849 read, 141 001 with an icon);
- phone-tests run 50489513190 (17e2fb2): `android-catalog`,
  `android-responsiveness` (installs through the page) and `android-node`
  (cold boot in Node, `apkInfo` then `adb install it.vetro.tocco: Success`,
  touch received) passed; `clipdrop` failed because the test expected
  "damaged" for an APK cut in half, which the parser refused as not a
  ZIP (above): the message was changed, not the bound;
- phone-tests run 50489623514 (17e2fb2): `android-https-fixture` passed
  (the probe APK installed through the page, its HTTPS POST received);
- phone-tests run 50490716857 (2e4e46c): `clipdrop` passed, the three
  refusals shown on the page and the good APK installed and opened;
- ci runs 50489504836 (17e2fb2, every job) and 50490711210 (2e4e46c)
  green, the web tests and the replay of the saved inputs included.

`fuzz.yml` takes the targets from the branch name since this amendment:
`fuzz-run/<name>--<minutes>--<target>[,<target>]` (or the dispatch's
`targets`); the JavaScript job divides its minutes among the JavaScript
targets it runs.

Still not covered: no coverage feedback (most mutated inputs stop at the
ZIP or the manifest: 80 % of the local run); memory per input is not an
invariant (open: it would need V8's `gc` exposed and a threshold); the
adaptive icon's SVG path (`apkIcon` with nested `inset`, `bitmap`,
`shape`) is reached only through the seeds' one adaptive icon. Open, code
left as it is: the parser has no ZIP64, so APKs over 4 GiB are not read;
Vetro Connect's viewer (`relay/py/vetro_connect/viewer/workspace.js`)
calls `apkInfo` too and shows the refusal's message as it is, but no test
drops a refused APK there.
