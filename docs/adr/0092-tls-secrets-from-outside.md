# ADR 0092 — HTTPS in clear from outside: TLS secrets found in the app's memory

- Status: proposed (M7, 2026-12-18). First slice done on the M3 guest kernel;
  Android is the next unit. Builds on ADR 0027 (introspection from outside),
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

- **Covered (slice 1, tested):** TLS 1.3 client connections of a Linux
  process, all three TLS 1.3 suites, secrets in the client's writable memory
  (OpenSSL 3.5, static, stripped).
- **Expected on Android, not yet tested:** Conscrypt/BoringSSL keeps the
  traffic secrets of an open connection in `SSL3_STATE`
  (`read_traffic_secret`, `write_traffic_secret`) for KeyUpdate, and the
  handshake secret in the handshake state until the handshake ends (freed
  and zeroed then). Apps that bundle BoringSSL (Chromium, WebView, Cronet,
  Flutter's `libflutter.so`) are the same case for this path: it does not
  look at the library. To be proved with an app of each kind.
- **Not covered:** TLS 1.2 and older (master secret, next), HelloRetryRequest,
  KeyUpdate (records after it), 0-RTT early data, QUIC/HTTP-3 (UDP, a
  different record protection: Chromium and WebView use it towards Google
  servers), the guest as TLS server, secrets kept outside the process
  (keystore/TEE-held keys are for client auth, not traffic, so they don't
  matter here), and libraries that keep only expanded AEAD keys.

### Cost

The guest's own time does not change: the search runs while the machine is
stopped between two instructions (virtual time is the instruction count), so
the phone does not see it; the user sees host time.

Measured in slice 1 (CI run 50327552995, `boot` job on `ubuntu-24.04-arm`,
release, native, 2026-12-18), the three connections of `tls.rs` together:
3 searches (one per connection: the first one found the handshake secret),
2 MiB of guest memory looked at, 32 704 candidates tried, 3 secrets accepted,
158 ms of host time: **4.84 µs per candidate**, about 16 000 candidates per
MiB looked at (the client's heap holds certificates, keys and ciphertext
buffers, all random-looking).

The same arithmetic for an Android app process, if the search read all of
its writable private memory (a few hundred MB: Java heap, native heap,
graphics buffers): at 16 000 candidates per MiB, 300 MiB is about 4.9 million
candidates, × 4.84 µs ≈ **24 s of host time per search**, natively; in the
browser (wasm, no AES instructions) a few times more; and a connection may
need more than one search. That is not usable, and it is why the next unit
narrows the search before Android: the native heap regions first (BoringSSL
allocates with `malloc`), a host-time budget per search, and no new search
until records that are still closed arrive. The density per MiB on Android
is not measured yet; it is the first number the next unit takes.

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
  1 MiB from the Worker's loop, at most 12 ms per slice, so the phone keeps
  running; it goes on while the guest is idle. Order: the native heap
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

## Consequences

- The snapshot format and the gateway protocol are unchanged.
- Next unit (Android): wire `TlsSecretTracer` into `vetro-wasm` (kernel
  profile from guest RAM as the Memory Scanner does, the tracer on the
  cores, a JSON view and the pcapng/key-log export in the Network panel),
  narrow the search for large processes, and prove it on 160cb2d with an
  `android-run/` push: the browser app or a catalog app fetching a page
  from a local HTTPS server with a known body.
