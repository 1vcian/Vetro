# ADR 0100 — Fuzzing the readers of bytes someone else controls

- Status: accepted (M10, 2026-12-19, branch `quality/fuzzing`). No change to
  an interface in `docs/specs/` or between crates, nor to the snapshot
  format: the fixes are inside `vetro-machine` (restore), `vetro-platform`
  (GPU, sound, queue restore), `vetro-gfxstream` and `web/node/adb.mjs`.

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

Two things seen while reading `web/node/apk.mjs` for the ranking, not
found by a fuzzer and not changed (no target covers it): `zipRead`
decompresses an entry without a bound before comparing it with its stated
size (a small APK can expand to gigabytes in the Worker), and
`resolveResource` follows references 8 deep across every configuration
(a crafted `resources.arsc` with a reference cycle fans out as
configurations^8; only `tools/catalog/add.mjs` calls it).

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
- The APK parser (`web/node/apk.mjs`): APKs come from the catalog
  (hashed) or from the visitor himself.
