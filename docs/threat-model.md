# Threat model

This page covers what Vetro protects, from whom, and what does it. Each
protection named here points to the code that implements it. Gaps are listed
at the end. To report a problem, see [SECURITY.md](../SECURITY.md).

## What is protected

- **The visitor's computer and browser profile.** Code running in the
  emulated phone, or a page on another site, must not reach beyond the
  browser's sandbox or read the visitor's other data.
- **The data inside the emulated phone:** its memory, its disk, and the apps
  installed in it. The page keeps all of this in the browser's private
  storage for the site (OPFS).
- **The local network behind Vetro Connect.** The phone and web pages must
  not reach the router, other devices or the computer's own services through
  Connect.

## Trust boundaries

```
 app in the phone (untrusted)
   └─ guest OS (AOSP kernel and userspace, built by the project)
       └─ emulator: Rust compiled to WebAssembly, guest RAM in its linear memory
           └─ the page and its Workers (machine, cores, saver, fetcher)
               └─ the browser's sandbox
 ── loopback ──  Vetro Connect on 127.0.0.1 (gateway + optional local phone)
 ── internet ──  image, snapshot and catalog files (cdn.1vcian.me),
                 F-Droid APKs through apk.1vcian.me, the servers apps talk to
```

## Attackers and what stops them

### A malicious APK or guest code trying to escape

- The emulator is WebAssembly. The JIT also emits WebAssembly modules,
  which the browser compiles and validates
  ([`docs/specs/jit.md`](specs/jit.md) lines 18-25). Guest code never runs as
  host machine code. The WebAssembly sandbox and the browser's process
  sandbox are the walls. A bug in the emulator can corrupt the emulator's
  own memory, but nothing outside its WebAssembly instance.
- Virtio queues reject malformed rings. An `avail.idx` that jumps more than
  the queue size, a descriptor chain longer than the table (a loop), or a
  malformed device request is an error, not a hang or an out-of-range access
  ([`crates/vetro-platform/src/virtio/queue.rs`](../crates/vetro-platform/src/virtio/queue.rs)
  lines 37-77).
- Introspection only reads guest memory. Kernel list walks are capped, so a
  corrupted list cannot hang the page
  ([`crates/vetro-analysis/src/introspect/linux.rs`](../crates/vetro-analysis/src/introspect/linux.rs) line 27).

### Apps inside the phone and the phone's own services

The phone image is a debuggable development build (`userdebug`,
`ro.debuggable=1`) with SELinux permissive for the whole system
(`androidboot.selinux=permissive`, `getenforce` says `Permissive`): Android's
own walls between apps are weaker than on a production phone, by design, so
the analysis tools and the adb shell can reach everything. In particular the
file manager's service, `vetro-files`, runs as root and listens on
virtio-vsock port 5200 for any peer. Checked on 2026-12-20 (ADR 0109): a
process with an ordinary app's uid (10073) in the `untrusted_app` SELinux
domain (started with `su` and `runcon`, so without the seccomp filter of an
app forked by zygote) connected to that port through the guest's own CIDs
(1 and 3) and received the service's greeting (`VTRF`, version 2). The
protocol has no authentication, so an app inside the phone can ask the
service to read or write any file as root, and can tell from it that it
runs in Vetro. Nothing reaches the host this way: the service's requests act
inside the guest only. Accepting only the host's address (CID 2, which the
page connects from) is a small change to the service, waiting for the next
image.

### A malicious web page trying to drive Vetro Connect

- Connect listens on 127.0.0.1 only
  ([`relay/py/vetro_connect/server.py`](../relay/py/vetro_connect/server.py) lines 31, 223, 227).
- Origin allowlist, by default the Vetro site only, plus `--origin` for
  development ([`app.py`](../relay/py/vetro_connect/app.py) lines 530-534).
  It is checked on the session request
  ([`gateway.py`](../relay/py/vetro_connect/gateway.py) lines 80-105) and on
  the lane WebSocket (lines 140-142).
- DNS rebinding. A request whose `Host` is not a loopback name or address is
  refused ([`server.py`](../relay/py/vetro_connect/server.py) lines 43-51, 294).
  The machine endpoints require the exact `Host: 127.0.0.1:<port>`
  ([`machine.py`](../relay/py/vetro_connect/machine.py) lines 706, 723).
- Lane tokens are HMAC-SHA256 over a per-run secret
  ([`tokens.py`](../relay/py/vetro_connect/tokens.py) lines 41-54). They are
  bound to the requesting origin and live 10 minutes, and a session lasts at
  most 2 hours (lines 21-23, 76-103).
- Machine control is separate from the relay. The local phone's touch, adb,
  network inspector and display need a different random key (32 bytes, new
  at every start), compared in constant time, plus an allowed origin. The
  browser receives that key through a one-time address that expires
  ([`machine.py`](../relay/py/vetro_connect/machine.py) lines 340-345, 449-480,
  700-709, 741-778).
- Relay destinations: TCP 80 and 443 only, public IPv4 unicast only. Private,
  loopback, link-local, CGNAT, multicast, reserved and the computer's own
  addresses are refused. The check runs after name resolution, on every
  address a name resolves to
  ([`policy.py`](../relay/py/vetro_connect/policy.py) lines 19-38, 74-97;
  [`lane.py`](../relay/py/vetro_connect/lane.py) lines 323-350).
- Size limits: 16 KiB request head and 4 KiB body (32 KiB for adb polls),
  a 10 s request timeout, 64 waiting connections
  ([`server.py`](../relay/py/vetro_connect/server.py) lines 34-42, 150), 64 KiB
  WebSocket messages ([`ws.py`](../relay/py/vetro_connect/ws.py) line 33),
  16 KiB data frames ([`protocol.py`](../relay/py/vetro_connect/protocol.py)
  line 21), and a per-lane connection limit
  ([`lane.py`](../relay/py/vetro_connect/lane.py) line 324).

### A network attacker

- HTTPS stays end to end between the app in the phone and its server.
  Connect and the gateway pass TCP bytes and do not terminate TLS (see the
  development CA below for the one exception in the current image).
- Downloads in the browser, all over HTTPS from `cdn.1vcian.me` (F-Droid
  APKs from `f-droid.org` through `apk.1vcian.me`):
  - the boot images are checked against the SHA-256 in the image's
    `manifest.json` ([`web/app/worker.mjs`](../web/app/worker.mjs) lines 1508-1509);
  - the ready-made snapshot is checked chunk by chunk against the SHA-256
    list in its info file ([`web/node/prebuilt.mjs`](../web/node/prebuilt.mjs)
    lines 528-591; lazy restore: [`web/node/lazy.mjs`](../web/node/lazy.mjs) line 277);
  - catalog and F-Droid APKs are checked for size and SHA-256 against the
    catalog entry ([`web/node/catalog.mjs`](../web/node/catalog.mjs) lines 184-188, 221).
- The SHA-256 lists come from the same server (manifest, snapshot info,
  catalog index). They are not signed and not pinned in the page, so they
  protect against corruption and a tampered mirror path, not against a
  compromised file host.
- Not verified: the pieces of the phone's disk that the page reads with
  HTTP Range requests. The disk map's text is hashed only to name the
  block cache ([`web/node/disk.mjs`](../web/node/disk.mjs) lines 264-271).
- Vetro Connect pins the SHA-256 of the image's `manifest.json` and
  `disk.json` in its code. It checks every file it downloads against those
  and deletes a file that does not match
  ([`relay/py/vetro_connect/machine_image.py`](../relay/py/vetro_connect/machine_image.py)
  lines 22-25, 258-260, 323-348).

### Someone using the APK relay as a proxy

- `apk.1vcian.me` is a Cloudflare Worker
  ([`tools/catalog/fdroid-worker.js`](../tools/catalog/fdroid-worker.js),
  ADR 0089 and its amendment of 2026-12-19). It fetches only
  `https://f-droid.org/repo/<name>.apk`, `<name>` one segment of
  `[A-Za-z0-9._-]` starting with a letter or digit, for GET and HEAD; it
  forwards no query, header or body, follows no redirect and refuses an
  upstream `Content-Length` over 2 GiB. A request whose `Origin` is not
  `https://1vcian.me` or a loopback page gets `403` with nothing fetched.
  `tests/web/fdroid-worker.mjs` checks this without the network, also
  against loosened copies of the Worker.
- What it does not stop: a client that forges `Origin` can still download
  F-Droid's public APKs through it, and nothing counts requests, so one
  client can spend the account's Worker request quota (daily on Cloudflare's
  Free plan) and stop installs until it resets. The fix for that is a rate rule in Cloudflare (the owner's
  configuration).

### A tampered image, snapshot or catalog file

- Downloaded files: as above.
- A saved snapshot carries a format version, a configuration hash, a length
  and a checksum, all checked before anything is read. Reads past the end
  fail ([`crates/vetro-snapshot/src/lib.rs`](../crates/vetro-snapshot/src/lib.rs)
  lines 430-456, 677-698). The checksum is a non-cryptographic hash
  (line 574): it detects corruption, not deliberate tampering. Snapshots live
  in the site's own browser storage, and writing there needs control of the
  browser (out of scope).
- A saved phone imported from a file (ADR 0097,
  [`web/node/phonefile.mjs`](../web/node/phonefile.mjs)) is untrusted input:
  anyone can hand a visitor a file. Before anything is written the page
  checks its format and version, a header of at most 1 MiB with every
  field's type, the declared sizes against the file's real length (at most
  8 GiB), the image and machine it is for, the snapshot's own header, and
  the room left; each 16 MiB piece is checked against its SHA-256 as it is
  written, and the file replaces the saved phone only through the
  kill-safe swap, so a refused or cut import leaves it as it was. Only known
  metadata fields are kept (the address the JIT hint is fetched from only on
  the image's own origin). The SHA-256 list is in the same file: it detects
  a damaged copy, not a crafted one. A crafted file with matching hashes
  reaches the snapshot parser, whose defence is the one above, fuzzed
  since 2026-12-19 ([ADR 0100](adr/0100-fuzzing.md)).
  The export holds everything in the phone, in clear; the user guide says
  so.
- Catalog entries are validated (for example a 64-hex-digit SHA-256) before
  use ([`web/node/catalog.mjs`](../web/node/catalog.mjs) lines 28, 68-69).

### The computer's clipboard and files dropped on the phone

- The computer's clipboard is read only on the visitor's own action (the
  paste shortcut on the focused screen, or the Paste button), plain text
  only, and goes nowhere but the guest's clipboard: not stored by the page,
  not logged (the input log keeps its length), not sent over the network.
  The guest's clipboard is read only when the visitor clicks Copy; nothing
  watches it ([ADR 0098](adr/0098-clipboard-and-file-drop.md)). An app in the
  phone can read what was pasted into the phone, as on any phone.
- A dropped file's name is untrusted input. It is reduced to a safe set of
  characters (no slash, quote, `$`, backquote or other shell character, no
  leading dot or dash, at most 200 bytes) before it reaches the guest, the
  copy goes through adb's sync service rather than a shell, and every shell
  command that carries the name quotes it as well
  ([`web/node/file-drop.mjs`](../web/node/file-drop.mjs); tests in
  `tests/web/unit.mjs` run hostile names through a real `sh`). A file over
  256 MiB, or larger than the guest's free space less 64 MiB, is refused.

### Another site embedding the phone in an iframe

- The embedded page is cross-origin, so the embedding page cannot read its
  DOM, its storage or the phone. It can only post messages. The phone
  accepts messages only from its parent window and only five shapes: open a
  catalog app by id, home, power, volume, mute
  ([`web/app/main.mjs`](../web/app/main.mjs) lines 1927-1945;
  [`web/app/embed.mjs`](../web/app/embed.mjs) lines 89-97).
- The phone tells the parent only that it is ready, its screen size and
  rotation, and that a save was refused (`postMessage` to `*`,
  [`main.mjs`](../web/app/main.mjs) lines 330, 1775, 1951).
- The embedded phone cannot reach the host page. Any site may embed it: the
  app sets no `frame-ancestors`.

## The development CA

Image 160cb2d's system trust store contains "Vetro Development CA (not for
production)". Its private key was deleted by the owner on 2026-12-10. The
certificate is removed in the next image build. Details and how to check it:
[Privacy: An extra certificate authority in the phone image](user/privacy.md#an-extra-certificate-authority-in-the-phone-image).

## Detection is not a security property

The analysis reads the guest from outside and injects nothing into it
([`docs/specs/introspection.md`](specs/introspection.md) line 106), with
one exception: the file manager works through `vetro-files`, a service of
the system image that runs as root in a permissive SELinux domain of its
own, started only on a debuggable build such as the published `userdebug`
image, and answers the page over virtio-vsock
([`file-manager.md`](user/file-manager.md),
[`vetro-files.rc`](../guest/aosp/device/vetro/vetro_arm64/vetro-files/vetro-files.rc)).
Nothing is added to the apps either way. This hides
nothing about the platform: an app can still tell that it runs on an
emulated device (CPU features, timing, devices). No anti-detection is claimed.

## Known gaps

- Fuzzing ([ADR 0100](adr/0100-fuzzing.md)) covers the snapshot restore,
  the network stack (from the guest and from the gateway), the virtio
  devices, the network inspector's decoders (libFuzzer, `crates/vetro-fuzz`,
  `fuzz/`) and, without coverage feedback, the `vetro-phone` header, the
  page's adb client, the gateway's lane and the APK parser
  (`tests/web/fuzz.mjs`; the parser's inflate, string pools, attributes and
  resource references are bounded since ADR 0100's amendment of
  2026-12-19). It runs on demand (`fuzz-run/<name>` branches), not on a
  schedule; every push replays the seeds and the saved findings. Not
  fuzzed: the instruction decoder (compared with QEMU instead, ADR 0006),
  the lazy restore's side file, Vetro Connect's Python gateway and the
  files client.
- The page lifecycle is handled (ADR 0091: a save when the page is hidden
  and every 30 minutes while it is used, at least 10 minutes apart, a save
  swap that survives a kill, the previous page's end said), but nothing is
  saved when the tab is closed: a crash or a close of a tab in front loses
  up to the last 30 minutes. A visitor's snapshot damaged by a power loss
  fails its checksum and the phone boots from scratch.
- The APK relay (`apk.1vcian.me`) has no rate limit of its own and serves a
  forged `Origin`; the repository's version of 2026-12-19 is deployed only
  when the owner deploys it.
- Disk pieces fetched by HTTP Range are not checked against a hash. The
  page's SHA-256 lists are not signed.
- Code modified across cores is tested for the architecture's required
  sequence only (the writer's `DC CVAU; DSB ISH; IC IVAU; DSB ISH`, the
  reader's `ISB`:
  [`cross_core_code.rs`](../crates/vetro-machine/tests/cross_core_code.rs),
  `tests/web/cross-core.mjs`); [ADR 0093](adr/0093-isb-drops-stale-code.md)
  fixed the JIT running stale code after the `ISB`. Without an `ISB` a core
  may run old code until its next JIT run, which the architecture allows.
  Concurrent modification and execution of the same instruction is not
  tested.
- Store-exclusive accepts ABA (a compare-and-exchange against the loaded
  value), like QEMU ([`crates/vetro-cpu/src/exec.rs`](../crates/vetro-cpu/src/exec.rs) lines 542-544):
  a STXR succeeds after another core wrote the location back to the value
  the LDXR saw, or wrote that same value, where the architecture requires a
  failure. `store_exclusive_is_a_compare_and_exchange` in
  [`litmus.rs`](../crates/vetro-machine/tests/litmus.rs) pins this down.
- Verification against real hardware is limited to 21 LTP tests run natively.
- Introspection reads failures as empty results, not errors, and has some
  fixed fallbacks when BTF lacks a field
  ([`layout.rs`](../crates/vetro-analysis/src/introspect/layout.rs) line 163).
- GPU readbacks are host-dependent bytes that the guest sees and that are
  not in the replay log ([`docs/specs/gfxstream.md`](specs/gfxstream.md) lines 163-168).

## Out of scope

- An attacker who already controls the visitor's browser or computer.
- Bugs of the browser itself, including its WebAssembly and sandbox.
- Physical access to the computer.
- Bugs in AOSP, microG or apps, unless Vetro's changes cause them.
