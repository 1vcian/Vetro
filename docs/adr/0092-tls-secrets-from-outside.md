# ADR 0092 — HTTPS in clear from outside: TLS secrets found in the app's memory

- Status: accepted (M7, 2026-12-18) for what the tests prove: TLS 1.3 on the
  M3 guest kernel (OpenSSL, three suites, Wireshark's own decryption) and on
  Android image 160cb2d in the browser (Conscrypt, and the WebView's own
  BoringSSL).
  Proposed, not proved: Cronet, Flutter, other bundled TLS libraries, TLS
  1.2. Builds on ADR 0027 (introspection from outside),
  0029 (TLS hooks), 0016 (pcapng, HAR), 0048 (gateway). Replaces the TLS
  sinkhole idea of ADR 0029 and 0030, whose development CA is gone (ADR 0030,
  status update of 2026-12-10).

## Context

People analysing apps on their own emulated phone first ask to see the HTTPS
traffic in clear. The project's rule is that nothing is installed in the app
or in the guest: no CA, no agent, no Frida, no adb reading memory. The
emulator looks at the whole machine from outside.

### What exists today (inventory, 2026-12-18, `dev` at 4d6d2f3)

| Piece | Where | What it does | Proved by |
|---|---|---|---|
| Invisible syscall hooks and breakpoints | `vetro-machine::hooks` (ADR 0027) | EL0 SVC/ERET events; breakpoints on EL0 addresses checked before each interpreter step, JIT told to stop there | `tests/boot/tests/introspect.rs` on the M3 guest (syscalls equal to `qemu-aarch64 -strace`, breakpoints fire once per call, same final state with and without hooks) |
| Kernel view: processes, VMAs, fds, sockets | `vetro-analysis::introspect` (`linux.rs`, `layout.rs`, BTF) | `task_struct`, maple-tree VMAs, `struct sock` 4-tuple, page cache | M3 guest: `introspect.rs`. Android GKI 6.6: used by the web Memory Scanner (`vetro-wasm::memscan`, profile loaded from guest RAM), no automated test |
| `TlsTracer` (ADR 0029) | `vetro-machine::tls` | breakpoints on `SSL_write`/`SSL_read`/`_ex` of every `libssl.so` (ELF dynamic symbols from the page cache), `SSL_read` buffer read at the return address | unit tests of the conversation model only; on the M3 guest "0 conversations, no crash" (there is no libssl); **never run on Android** (M7.md: needs the TLS endpoint and a snapshot) |
| TLS plaintext to HTTP and HAR | `vetro-analysis::net::tls`, `NetworkAnalysis::merge_tls` | `TlsConversation` to `HttpExchange { secure }` | unit tests (`net::tls`) |
| CLI exposure | `vetro boot --tls` (native only) | wires `TlsTracer` | the M3 run above |
| Web app | `web/app/analysis.mjs`, `vetro-wasm` | lists TLS flows with SNI from the capture (`inspector::tls_sni`); **no tracer is wired in `vetro-wasm`**: the browser phone has no TLS plaintext at all | `tests/web/inspector.mjs` (plain HTTP) |
| TLS sinkhole with the dev CA (ADR 0029/0030) | not built | — | the CA key was deleted on 2026-12-10 |

So: on the shipped Android image (160cb2d) nothing decrypts HTTPS today, in
the browser or natively; the only TLS code ever run is the M3 smoke test
with no TLS in the guest.

## Decision

### Secrets from memory, proved by the records they open

1. **What the socket carries.** The tracer watches the EL0 syscalls that
   move bytes on a socket (`read`/`write`, `recvfrom`/`sendto`,
   `readv`/`writev`, `recvmsg`/`sendmsg`) on return, with the count the
   kernel reports, and reads the buffers from guest memory. A socket becomes
   a TLS connection when its first bytes out are a ClientHello. These are the
   encrypted records exactly as the app sent and received them (no TCP
   reassembly, per process, per fd), plus the 4-tuple from `struct sock`.
2. **When to look for secrets.** When a record arrives that the secrets known
   cannot open, the process's writable private memory (heap and anonymous
   regions first) is searched, at most 8 times per connection.
3. **What counts as a secret.** Every window of the hash length (32 or 48
   bytes) that looks random (at least 22 of 32, or 32 of 48, distinct byte
   values; a real secret fails this about once in a million) is a candidate,
   8-byte aligned offsets first, then the rest. A candidate is tried in two
   roles of the TLS 1.3 key schedule (RFC 8446 §7.1): as a traffic secret
   (it must open a captured record of one direction as sequence 0) and as
   the handshake secret (with the hash of ClientHello and ServerHello, both
   in clear, it must open the server's first encrypted record). **A candidate
   is kept only if the AEAD tag of a captured record verifies**: a wrong
   guess cannot produce plaintext. The handshake secret gives all four
   secrets (handshake and application, both directions) once the server's
   Finished is decrypted.
4. **Output.** The decrypted application data as `TlsConversation` (so the
   existing inspector and HAR take it, `secure: true`), the NSS key log
   (`CLIENT_TRAFFIC_SECRET_0 ...`), and a pcapng with a **Decryption Secrets
   Block** holding the key log: Wireshark opens one file and decrypts it.
5. **Saying "not supported".** Each connection has a status line:
   `decrypted n/n records`, `secrets not found (k searches, n records
   closed)`, `not supported: TLS version 0x0303`, `HelloRetryRequest`,
   `KeyUpdate`, `cipher suite ...`, `not a TLS stream`. A connection is never
   silently missing: if the socket endpoints cannot be read it is still
   followed, with 0.0.0.0:0.

Code: `vetro-analysis::net::tls13` (records, key schedule, AEAD, search, key
log), `vetro-analysis::net::pcapng::write_with_secrets`,
`vetro-machine::tls_secrets::TlsSecretTracer`. The crypto primitives are the
RustCrypto crates (`aes-gcm`, `chacha20poly1305`, `chacha20`, `hkdf`,
`sha2`; MIT/Apache-2.0, pure Rust, build for wasm32): the first dependencies
of `vetro-analysis`.

### Why not read the plaintext at `SSL_read`/`SSL_write` (ADR 0029)

| | Buffers at `SSL_read`/`SSL_write` (ADR 0029) | Secrets from memory (this ADR) |
|---|---|---|
| Needs from the guest | the library's exported symbols, per process; return-address breakpoints for `SSL_read` | syscall numbers (ABI) and the kernel's BTF; nothing about the TLS library |
| Libraries covered | those whose symbols are found (system/Conscrypt `libssl.so`); not static copies (Chromium, WebView, Cronet, Flutter) | any library that keeps a TLS 1.3 secret in the process's writable memory while the connection is in use |
| Cost on the guest's path | a breakpoint on every `SSL_*` call: interpreter steps, JIT regions split (`set_stops`) | nothing per call; host time once per new connection (the search) |
| Wireshark | no: plaintext only | yes: the key log in the pcapng, and the whole TLS stream, alerts included |
| Correctness | the buffer is the plaintext; attribution of `SSL*` to a socket is heuristic (last `connect` of the thread) | the AEAD tag proves every record; the socket is the fd of the syscall |
| Failure | silent if a symbol is missing or renamed | explicit status per connection |

The SSL hooks stay (nothing is removed); they become an alternative for
TLS 1.2 until this path covers it.

### Addresses on image 160cb2d as shipped

None are needed: no TLS library symbols, no structure offsets, no image
rebuild. What the path uses on Android is the kernel profile (GKI kallsyms
and BTF, loaded from the boot image or from guest RAM, ADR 0027) and the
syscall ABI. If the profile lacks the socket structures, connections are
still decrypted with unknown endpoints. If a library wipes or never stores
the secrets in process memory, the status says "secrets not found".

### Coverage

- **Proved, M3 guest kernel** (`tests/boot/tests/tls.rs`): TLS 1.3 client
  connections of a Linux process, all three TLS 1.3 suites, secrets in the
  client's writable memory (OpenSSL 3.5, static, stripped).
- **Proved, Android 160cb2d in the browser** (`tests/web/android-tls.mjs`,
  `android-run/tls-2` .. `tls-7`): an app using the platform's TLS
  (Conscrypt/BoringSSL, `HttpsURLConnection`): request and response equal
  byte for byte to what a local TLS 1.3 server received and sent, found in
  one search of about 6 MiB. Android's own system connections in the same
  runs (network stack, statement service, rkpd) were decrypted too.
- **Proved, WebView** (Chromium's BoringSSL inside the WebView APK,
  version 128; `android-run/tls-7`, run 50360001885, and again in runs
  50387323104 and 50422806510, where the page and the favicon went over one
  kept-alive connection, 1 127 bytes in and 26 827 out): the page request
  and its 26 723-byte response equal byte for byte, both WebView connections
  decrypted (5/5 and 10/10 records), one search each. Earlier runs found the
  two things that stood in the way: the `MSG_PEEK` reads (above), and the
  order of the searches: with system connections searched first, the
  WebView's turn came minutes later, and one of its connections was only
  partly decrypted (`tls-6`, 7 of 12 records, 82 MiB); with apps first, one
  search of 6 MiB each.
- **Expected, not tested:** Cronet and Chromium-based browsers (the same
  library as the WebView, in another APK), Flutter (`libflutter.so`'s BoringSSL): the method does not look
  at the library, but no test shows them.
- **Not covered:** TLS 1.2 and older, HelloRetryRequest, KeyUpdate (records
  after it), 0-RTT early data, QUIC/HTTP-3, the guest as TLS server,
  connections already open when the decryption is turned on, connections
  whose process ended (or whose library freed and zeroed the TLS state)
  before the search reached them: BoringSSL zeroes its state when a
  connection is freed, so a short connection of a busy phone can be missed;
  its status says "secrets not found" or "the process ended".
- **What TLS 1.2 needs** (after this unit): the 48-byte master secret as a
  third role of a candidate, checked by deriving the key block (PRF with
  the two hello randoms, both in clear) and opening a record: AEAD suites
  (AES-GCM, ChaCha20-Poly1305) with the explicit nonce of TLS 1.2 records;
  CBC suites need the MAC key and the MAC check instead of the tag; the
  extended master secret (RFC 7627) changes nothing for us, since the
  master secret itself is what is found. Key log label `CLIENT_RANDOM`.

### Cost

The guest's own time does not change: the search runs while the machine's
Worker is between two slices, and nothing of it is guest work; the visitor
sees host time.

**Slice 1, native** (CI run 50327552995, `boot` job, `ubuntu-24.04-arm`,
release): the three connections of `tls.rs`: 3 searches, 2 MiB, 32 704
candidates, 158 ms: 4.84 µs per candidate, about 16 000 candidates per MiB.
The same arithmetic for a whole Android app process (300 MiB) gave ~24 s of
host time per search natively: why the search is narrowed.

**Android in the browser** (headless Chrome on the hosted runner, wasm with
the JIT, real internet through the test's gateway):

- Conscrypt app: one search, 6 MiB, 2 173 to 17 719 candidates, under
  0.4 s of Worker time.
- WebView app (`tls-7`): one search per connection, 6 MiB, 1 147 and
  2 081 candidates; the three searches of that run took 271 ms of Worker
  time in all.
- The whole session of `tls-6` (7 connections, apps and system): 8 searches
  (1 gave up), 133 MiB read, 175 339 candidates (1 315 per MiB on average),
  12.0 s of Worker time: 68 µs per candidate, page reading included. The
  per-candidate cost in wasm is ~14 times the native one (no AES or SHA
  instructions, 48-byte suites with SHA-384).
- Worst case per connection, by the limits: 160 000 candidates or 128 MiB
  (whichever first), at 68 µs: about 11 s of Worker time per search, at most
  four searches per connection.
- What the visitor sees while a search runs (`tls-6`, search at half of the
  Worker's time): the guest at 41 MIPS instead of 100 and an adb round trip
  of 2.2 s instead of 0.56 s; the longest stretch with a search going on was
  23.6 s. The search now takes at most a quarter of the Worker (4 ms after
  each 12 ms slice). Measured with real internet on (`android-run/tls-8`,
  run 50387323104, the final code): while a search ran the guest did 43.8
  MIPS (49.7 in the samples without one, taken during app installs) and adb
  answered in 1.36 s (at most 1.61 s); the longest stretch with a search
  going on was 41 s, a WebView connection whose data was already decrypted
  but whose handshake records were still closed (it kept being searched for
  the handshake secret, 3 searches, 84 MiB: a waste the next unit should
  remove by not searching for handshake secrets once the application data
  of both directions is open). Run 50422806510 (`tls-9`): 37.5 MIPS with a
  search, adb 1.59 s (at most 1.91 s), longest stretch 44 s, the same
  shape; 84 MiB and 102 155 candidates in 9.4 s of Worker time, 92 µs per
  candidate. The panel says "the phone runs slower
  until it ends" next to the search's progress, and the checkbox's title
  says so.
- **Apps first.** A connection of a process with a package (uid >= 10000,
  an app) is searched before any system connection; the system's are
  searched only when no app waits. That is the cheapest notion of "the app
  the visitor is looking at"; a better one would be the foreground app
  (from the activity manager, read through adb or Binder from outside) or
  an explicit choice in the panel.

**The tap.** Off: same instruction counts and same logs as `dev` (the boot
tests compare them); timings of the `boot` job, dev at ebe17ab (run
50342222697) against this branch with the tap compiled in and off (run
50344793735), same runner type: native interpreter 9.82 / 9.92 s, interpreter
in V8 16.60 / 16.76 s, JIT in V8 3.35 / 3.19 s, JIT threads build 3.28 /
3.50 s, native JIT 26.03 / 26.38 s, two cores native 9.96 / 9.97 s, two
cores JIT in Node 3.53 / 3.51 s: every difference is within the spread of
runners (another run of the branch, 50347024467, took 8.61 s and 2.05 s for
the first two). On: in the browser the cores run in parallel
(`ParCore::stretch`), where the tap is a test on each interpreter step that
changes the exception level; translated code (the JIT) is untouched, since
SVC ends a block and ERET is never translated. In the single-core loop
(cores in turns, the native tests) the plain-step fast path for cold code is
also off while the tap is on, as for the hooks of ADR 0027; the JIT keeps
running. Measured in the browser with a syscall-bound loop (`dd bs=64`,
200 000 tiny syscalls, alternating off and on in one session): off/on
medians 2 800/3 156 ms (`tls-2`), 3 332/2 924 (`tls-3`), 2 860/2 851
(`tls-4`), 2 687/2 523 (`tls-6`), 2 721/2 604 ms (`tls-7`): no difference beyond the noise. Taps
and app opening are not syscall-bound, so the tap alone does not slow the
phone visibly; the searches do (above).

**Reading memory without the device lock.** `Machine::with_guest` keeps its
lock for every existing caller (Memory Scanner, file views, introspection,
the CLI tracers); the search uses a separate `Machine::linux_unlocked`,
which reads the RAM as the cores do while they run. It is right only for a
reader whose result is checked independently of the moment it reads: the
TLS search, where a candidate counts only if a record's tag verifies.

### In the browser on Android (unit 2)

- **The socket tap** (`vetro-machine::socktap`). The first slice used the
  syscall hooks of ADR 0027, which exist only in the single-core loop. The
  phone in the browser runs its cores in parallel Workers (ADR 0042), so the
  bytes are now taken by a tap that every core runs: at an SVC from EL0 for
  a read/write family syscall it remembers the call by SP_EL1, in a table
  shared by the cores (a thread that sleeps in `read` may return on another
  core); at the return to EL0 it copies the bytes, only for a socket it
  follows (first bytes out a ClientHello) or for a write that starts with
  one. SVC and ERET always run in the interpreter, so the JIT is untouched.
  The events go to one queue; the machine's Worker feeds them to
  `TlsSecretTracer` after each quantum (`vetro_run`).
- **Off unless asked.** The Network panel's **Decrypt HTTPS** turns it on
  (`vetro_tls_set`); off, each interpreter step tests one `bool` the core
  already holds (the single-core loop also keeps its plain-step fast path
  only while the tap is off), and nothing else runs. The tap never writes
  into the guest, so a recording made with it on replays identically with
  it off; recording itself is refused with the cores in parallel (ADR 0042),
  as before. Nothing of it is in snapshots: after a restore it is off.
- **The kernel profile** is the Memory Scanner's (kallsyms and BTF of the
  boot image's kernel). On Android the sockets of Java code are IPv6
  sockets with IPv4-mapped addresses: `Linux::socket_endpoints` now reads
  `skc_v6_daddr`/`skc_v6_rcv_saddr` when the BTF has them (the first
  Android run showed 0.0.0.0:0 for every connection).
- **A paced search** (`TlsSecretTracer::work`). A search is queued when
  records arrive that the known secrets cannot open, and runs in pieces of
  256 KiB from the Worker's loop, at most 4 ms after each 12 ms slice of
  the guest, so the phone keeps running; it goes on while the guest is idle. Order: the native heap
  (`[heap]`, `[anon:scudo:*]`, `[anon:libc_malloc]`, PartitionAlloc), the
  other anonymous regions, file data, and last the Java heap, graphics
  buffers and stacks; the 8-byte aligned offsets of every region first,
  then the other offsets of the anonymous regions. Pages never touched cost
  a page-table walk and do not count. A search stops at 128 MiB read or
  160 000 candidates (its time budget, counted in work so it does not depend
  on the host), and a connection is searched again only when new records it
  cannot open have arrived, at most four times. Once the server's
  application data is readable, the handshake-secret role is no longer
  tried (it doubled each candidate's cost for nothing visible).
- **What the visitor sees.** A line per TLS connection (process, server,
  status: decrypted n/n, searching x of y MiB, secrets not found after
  N MiB, the process ended before its search, not supported: ...), the
  decrypted requests in the list marked **TLS** and in the HAR, and two
  exports: the key log and the pcapng with the key log inside. The key log
  stays in the page until exported (`docs/user/privacy.md`).
- **The page's interface** is ABI 29 of `vetro-wasm` (`docs/specs/wasm.md`):
  `vetro_tls_set`, `vetro_tls_pump`, `vetro_tls_state`, `vetro_tls_keylog`,
  `vetro_tls_streams`, `vetro_inspect_pcapng_keys`. A page with an older
  cached wasm stops at the loader's version check instead of calling a
  missing export.
- **Chromium peeks.** Chromium checks an idle socket with
  `recv(..., MSG_PEEK)`; the bytes come again on the next read. The tap
  skips reads with `MSG_PEEK` (they broke the record framing: "not a TLS
  stream" on WebView connections in `tls-4`).

## Rejected alternatives

- **A CA in the guest and a TLS-terminating sinkhole** (ADR 0029/0030): it
  installs something in the guest, breaks with certificate pinning, and the
  key is gone.
- **Fixed BoringSSL structure offsets** (`ssl->s3->read_traffic_secret`):
  silently wrong on another build; the search needs none, and the tag check
  makes any found value certain. Offsets may come back only as a hint to
  search a smaller region first, never as the proof.
- **Breakpoints on the key-log path** (`ssl_log_secret`): it is not exported
  (only in Android's mini debug info, `.gnu_debugdata`), and it returns early
  when no key-log callback is set, so the arguments are there but the
  function is internal and changes between versions.
- **Hand-written AES-GCM/ChaCha20-Poly1305**: vetted crates instead, checked
  against RFC 8448 and against Wireshark's own decryption.

## Verification

- `cargo test -p vetro-analysis` (`net::tls13`, `net::pcapng`): the RFC 8448
  §3 handshake (records and secrets extracted from the RFC text): the
  handshake secret gives the four secrets the RFC derives and every record of
  both directions; the application secrets alone give the data; a secret
  buried at an odd offset in random-looking memory is found by the search;
  low-entropy memory yields no candidates; every suite opens what its AEAD
  seals (the cheap last-byte filter agrees with the tag); TLS 1.2 and non-TLS
  streams say "not supported"; the Decryption Secrets Block reads back.
- `tests/boot/tests/tls.rs` (CI `boot` job, release): `vetro-tls-client`
  (OpenSSL, static, stripped) in the M3 guest fetches a 50 KB page from
  `openssl s_server -WWW` on the host through the test's gateway, once per
  suite; no CA in the guest. Every encrypted record opened; request and
  response equal byte for byte to what the client sent and the server
  served, and to the client's own `cksum`; four secrets per connection; no
  plaintext in the capture; the pcapng with the key log decrypted by `tshark`
  in Docker to the same bytes (`tools/analysis/tls-check.sh`, tshark's
  `follow,tls,yaml`, whose output names the peer of every chunk; the peer is
  matched to the client by its port).
  The test also checks the capture itself: frames in time order, and for
  each connection every byte its socket moved present once, with no hole,
  and both FINs.

### Wireshark stops some streams after 16 KiB (default preferences)

The comparison with tshark failed in about one session in sixteen (runs
50354424206, 50382124445, 50390246571, 50400936410): tshark gave the first
16 384 bytes of one stream's response and nothing after, while our decoder
had all 51 045. Waiting for the connections' close before taking the
capture did not change it. What was observed, on the kept captures of runs
50400936410 (stream 2) and 50390246571 (stream 1), against the streams of the
same files that tshark followed to the end:

- the capture is complete and in order: every server segment once,
  contiguous sequence numbers, no retransmission or overlap, times never
  going back, both FINs; it is what crossed virtio-net;
- the two failing streams have one shape the others do not: the two
  NewSessionTicket records and the start of the first 16 KiB data record
  share one segment; that data record then ends exactly at the end of a
  short segment sent after a pure ACK (80 and 95 bytes, with PSH); the next
  data record starts at the start of the next segment. In every stream
  that passed, either the tickets came in a segment of their own (the data
  record then starts a segment), or the record that ends at a segment end
  did not begin in a segment holding complete records before it;
- tshark 4.2.2 (Ubuntu 24.04) on the failing capture: 16 384 bytes with
  default preferences and with two-pass analysis (`-2`), all 51 045 with
  `tcp.reassemble_out_of_order:TRUE`; its TLS debug log shows every record
  of the stream authenticated, so the key log is right and the loss is in
  the TCP reassembly feeding the follow; the same happened with tshark 4.4
  (Debian trixie, the image of `tools/analysis/check.sh`), which made the
  thirty-session runs red until the preference was set.

So the frames are legitimate traffic (the segmentation is the network
stack's, the same a real network can produce) and Wireshark 4.2/4.4 with
default preferences mishandles this shape. Nothing in the capture is
changed for it: `tools/analysis/tls-check.sh` sets
`tcp.reassemble_out_of_order:TRUE` (with it, thirty sessions in one job were
green: run 50408812478), and the user guide tells people who open the file
themselves to set it. An upstream report to Wireshark with a minimal capture
is open work, not done here.

- `tests/web/android-tls.mjs` (nightly job `android-tls`, any
  `android-run/` push): image 160cb2d from the prebuilt snapshot in headless
  Chrome, the Network panel's "Decrypt HTTPS" clicked, real internet through
  the test's gateway except the fixture's name, which goes to a local
  `node:tls` server (TLS 1.3) that records every byte. The probe app
  (Conscrypt) and the WebView app each fetch a known body; for every
  connection the server served, the decrypted stream must equal the bytes
  it received and sent; the endpoints must be read from the kernel; the key
  log and the pcapng with keys are exported through the panel's buttons;
  the tap's cost and the guest's speed during searches are measured.

## Consequences

- The snapshot format and the gateway protocol are unchanged; the tap is
  not saved, and a restored phone starts with it off.
- `vetro-wasm` ABI 29; `SockLayout` reads the IPv6 address fields when the
  BTF has them.
- Next: TLS 1.2 (above); the foreground app first; the cost per candidate
  in wasm (a SHA-2 and AES path without the generic crates, or a filter
  that skips ciphertext copies the process holds).
