# ADR 0050 — The network gateway on the user's own computer, in Python

- Status: accepted (M7, 2026-11-15); amended 2026-11-27 (desktop host
  architectures), 2026-11-29 (the site drives the local Android) and
  2026-12-03 (the display through the gateway's port). Builds on ADR 0048 (network gateway:
  protocol, safeguards), whose protocol and page client it uses unchanged.
  Spec: `docs/specs/relay.md` (section "Python gateway").

## Context
ADR 0048 gave the guest real internet through a gateway that opens the TCP
connections a page cannot open, and planned to run it on Cloudflare Workers.
The owner decided against Cloudflare: the free plan's CPU limit does not fit
a data pump (ADR 0048 already said the paid plan was needed), the account's
quotas are shared with his other projects, and Workers cannot reach sites
that are themselves behind Cloudflare. A server of ours is a cost and a
liability (an open TCP proxy, however well fenced).

The gateway can instead run where the user is: on their own computer, next
to the browser. The page talks to it on the loopback address; the
connections leave from the user's own network with the user's own address;
we operate nothing. The owner asked for it in Python, as something that can
be downloaded and run on Windows and macOS.

## Decision

1. **Where and with what.** `relay/py/`: the package `vetro_connect` and the
   entry script `connect.py`. **Python standard library only** at run time
   (Python 3.10+, asyncio): no `websockets`, no `aiohttp`, no `certifi`. The
   server side of WebSocket (RFC 6455) is written here (`ws.py`: the
   handshake, client-masked frames, the 7, 16 and 64 bit lengths, text,
   binary, ping, pong and close, continuation frames, a 64 KiB bound on a
   message, the close handshake; no extensions), and so is the small HTTP/1.1
   side (one request per connection, a 16 KiB head, a 4 KiB body).
2. **The same protocol, a port of the same code.** `protocol`, `policy`,
   `tokens`, `ledger`, `lane` and `gateway` are ports of
   `relay/src/{protocol,policy,token,ledger,lane,gateway}.mjs`, and
   `server.py` is the counterpart of `relay/src/node.mjs`. The page's
   `GatewayClient` (`web/node/relay.mjs`) works with it unchanged. The frame
   vectors (`relay/test/vectors.txt`) are checked by a third implementation.
3. **Loopback only.** It listens on `127.0.0.1`, never on the network's
   addresses. Port 8787, or a free one if that is taken (a port asked for
   with `--port` and taken is an error). `TOKEN_SECRET` is random at every
   start and never stored. Allowed origins: `https://1vcian.me` (the live
   site; `https://1vcian.github.io` redirects there), plus `--origin`
   (repeatable) for development. Origin check and tokens as in ADR 0048.
4. **The same destination safeguards**, which matter more here than on a
   server: they are what keeps a page from reaching the user's router, the
   devices of the local network and the services of the computer itself
   through the gateway. Only TCP 80 and 443; every address checked after
   resolution against the same ranges as `relay/src/policy.mjs` (a unit test
   compares the two tables); a `CONNECT` by name is refused if any of the
   name's addresses is blocked, and the connection goes to the checked
   address literal. No socket exists before the check has passed.
5. **Session ledger: same semantics, same `LIMIT_*` names; no cap on
   bandwidth and total bytes by default.** A gateway that serves only its
   own user on their own connection has nothing to ration: `LIMIT_RATE`,
   `LIMIT_BURST` and `LIMIT_BYTES` are unlimited unless set. Connections
   (32), lanes (8) and the DNS rate (20/s, burst 100) keep the spec's
   defaults; a lane carries 32 connections as in Node (`LANE_CONNS`). Idle
   connections (10 min) and the lane life (1 h) are unchanged.
6. **DNS through the system resolver, not DNS over HTTPS.** A type A
   question is answered with the addresses `getaddrinfo` gives (IPv4 only,
   on a few daemon threads off the event loop, 5 s at most), TTL 60, as a
   well-formed answer with the query's id and question. Other question
   types get NOERROR with no records (the machine answers AAAA itself);
   failed lookups SERVFAIL; malformed queries FORMERR; queries far beyond
   the rate REFUSED, as in the JS. Reasons: no TLS trust store to bundle
   (the standard library has no portable one, and `certifi` is a
   dependency), and the user's own DNS (VPN, filters, hosts file) is
   respected. Details that follow from it:
   - "No such name" and "no address of this kind" are one error for
     `getaddrinfo`: both are answered NOERROR with no records, never
     NXDOMAIN (which would be wrong for a name that has only AAAA records).
   - Addresses the destination policy refuses are left out of the answers.
     They could not be connected to anyway, and the system resolver, unlike
     a public one, knows the names of the local network (`router.lan`,
     hosts file entries, mDNS): the guest's apps do not get to map it.
   - Names `getaddrinfo` would read as numbers (`127.1`, `0x7f.1`,
     `2130706433`) and names that are not host names never reach it.
7. **Nothing to choose at start.** Running it starts the gateway and opens
   `https://1vcian.me/Vetro/app/?gateway=http://127.0.0.1:PORT`, which
   starts the phone by itself with that gateway: in Chrome or Edge when
   found (the emulator is made for desktop Chromium), else in the default
   browser. `--no-browser` and `--url` are for tests and development. A
   small tkinter window (the console without tkinter or a display, or with
   `--no-ui`) shows the status, counters of connections, bytes, name
   lookups and refusals, and the buttons "Open Vetro" and "Quit". Until the
   page has asked for its first session the status reads "Waiting for the
   page: allow the connection in Chrome if it asks" (see below). Nothing
   about the traffic is shown, logged or kept except counters (ADR 0048,
   safeguard 5): no destinations, no names, no contents; even internal
   errors are only counted, because asyncio's own reports can name a peer.
8. **Packaging.** `.github/workflows/connect.yml` (`workflow_dispatch` and
   tags `connect-v*`) builds with a **pinned** PyInstaller
   (`relay/py/build-requirements.txt`, the whole tool chain pinned) on
   `windows-latest` (one `.exe`) and `macos-latest` (an `.app` in a `.zip`:
   PyInstaller deprecates a single-file `.app`, and a bare executable loses
   its executable bit in a browser download), runs the unit tests on both,
   checks that the built program starts and answers `/health`, uploads the
   two files as artifacts and, on a tag, attaches them to a release.
   PyInstaller is a build-time tool only; from source it is
   `python3 relay/py/connect.py`. The executables are **not signed**:
   Gatekeeper and SmartScreen warn, and the user guide says how to open
   them (`docs/user/internet.md`).
9. **Test-only options**, marked as such in `--help` and announced on
   stderr when used: `--test-connect-map` (destinations sent to local
   servers, behind the lane, so after the destination policy has passed on
   the address the guest asked for), `--test-hosts` (names from a table
   instead of the system resolver) and `--test-control` (counters and the
   kill switch over stdin/stdout). They are the child-process equivalent of
   the `connect` and `resolver` the JS tests inject.

## Chrome asks the user once (verified)
A public page that talks to the loopback address needs the user's
permission in Chrome. Verified on the live site on 2026-11-15 with Chrome
157, `https://1vcian.me/Vetro/app/?os=linux&gateway=http://127.0.0.1:PORT`
against the Node gateway allowing that origin, and on 2026-11-16 against
the Python gateway (`python3 relay/py/connect.py --no-browser --no-ui`,
the permission granted through the DevTools protocol: the guest resolved
`example.com` through the system resolver and fetched `http://example.com/`
from the internet; the program counted 1 connection, 87 bytes out, 932 in):
- Without the permission every request to the gateway fails with "Failed to
  fetch"; DevTools reports the CORS error `LocalNetworkAccessPermissionDenied`
  ("Permission was denied for this request to access the `loopback` address
  space"). There is no mixed-content problem: `http://127.0.0.1` and
  `ws://127.0.0.1` are accepted from the https page.
- The permission is `loopback-network` (the name in `navigator.permissions`;
  `loopbackNetwork` in the DevTools protocol's `Browser.grantPermissions`).
  `local-network` is a different one and is not needed. A normal Chrome
  window asks the user once for the site; headless Chrome cannot show the
  prompt, so it denies.
- With it granted: `fetch` of `/health` and `POST /session` answer 200 from
  the page and from a Worker, the WebSocket lane opens (hello received), and
  the BusyBox guest on the live site resolved `example.com` and fetched
  `http://example.com/` through the gateway on the Mac.
- Nothing is needed in the gateway's HTTP surface for it (no
  `Access-Control-Allow-Private-Network` header was required), so the
  surface stays exactly ADR 0048's.

The user guide tells the user to click Allow, and the status says so while
no session has arrived.

## Rejected alternatives
- **Cloudflare Workers** (ADR 0048's plan): out, for the reasons above.
- **A server of ours** (the Node gateway on a VM): works, and stays possible
  with the same protocol, but it is a cost and an open proxy to police.
- **Shipping the Node gateway to users**: needs Node and `ws` on the user's
  machine or a bundled runtime of tens of megabytes; the owner asked for
  Python.
- **`websockets` / `aiohttp`**: a dependency to pin, audit and bundle for a
  few hundred lines of protocol we can test against the browser's own
  client and the RFC's examples.
- **DNS over HTTPS as in Node**: needs a trust store, and ignores the user's
  resolver (decision 6).
- **A browser extension** (which could open sockets through native
  messaging): still needs a native program, plus a store review.
- **Listening on every interface** so that a phone or another computer
  could use the gateway: it would make the user's machine a proxy for the
  local network.

## Maintenance burden
3/5. A second implementation of the gateway to keep in step with
`relay/src/` (every protocol change now lands in Rust, JS and Python: the
shared vectors and the same client scenarios are the net), a hand-written
HTTP and WebSocket server, and two platforms packaged but not signed, with
a build that only runs on GitHub's Windows and macOS runners.

## Consequences
- The live site's `DEFAULT_GATEWAY` stays null: without the program the
  phone is offline (the sinkhole), with it the page is opened with
  `?gateway=…`. Making the page look for a local gateway by itself is a
  change to `web/` and a later decision.
- The sites see the user's own address, not a gateway's: the privacy page's
  sentence about the gateway's address is true only for a gateway we run.
- The secret changes at every start, so a page left open across a restart
  of the program keeps a token the new gateway refuses until the page
  renews it (up to 10 minutes) or is reloaded. The program opens the page
  again when it starts, which is the normal path.
- Firefox and Safari are not targets (the emulator is made for desktop
  Chromium); the permission above is Chrome's.
- The Node gateway and its tests stay as the reference implementation and
  for the Android runs in CI.

## Verification
- `python3 -m unittest discover -s relay/py -t relay/py` (standard library
  only): every vector of `relay/test/vectors.txt` decoded and encoded back;
  malformed frames; every blocked range (first and last address, neighbours
  allowed, the table compared with `policy.mjs`) and the ports; tokens;
  the ledger with the server's and the local defaults; the WebSocket codec
  (the RFC's examples, masking, the three length forms, fragments, control
  frames, sizes, close); DNS answers and the resolver; the HTTP side; lanes
  against fake sockets (the cases of `relay/test/unit.mjs`); the server over
  real loopback sockets (upgrade refusals, echo beyond the window, half
  close, a TCP reset, WebSocket violations, the port fallback, loopback
  only); the launcher (browser choice, options, status texts, the program
  as a child process).
- `node relay/test/python.mjs`: the scenarios of `relay/test/node.mjs` with
  the page's `GatewayClient` against `python3 relay/py/connect.py` as a
  child process (echo beyond the window with half close, policy refusals
  before any socket, names, DNS, lanes on demand and the lane limit, the
  kill switch, a foreign origin), and tokens byte for byte equal to
  `relay/src/token.mjs`'s, each verified by the other.
- `node relay/test/python-online.mjs`: a BusyBox guest under vetro-wasm in
  Node online through the Python gateway (the run of `tests/web/online.mjs`).
- `node relay/test/python-browser.mjs`: the app in headless Chrome online
  through the Python gateway (the first part of
  `tests/web/browser-online.mjs`): the browser's own `fetch`, with its CORS
  preflight, and `WebSocket` against the hand-written server.
- All four are in `tools/web-test.sh`.
- A mutation check while writing it (39 single changes that each break one
  safeguard or limit, in a copy): every one is caught by the unit tests, the
  end-to-end test, or both.
- Measured on the Mac (Apple silicon, loopback, 64 MiB each way with the
  page's client in Node acknowledging at once): 675–761 MiB/s down and
  275–283 MiB/s up, against 413–418 and 235–237 MiB/s for the Node gateway
  in the same harness. The gateway is not the slow part.
- By hand on the Mac: the status window (waiting, then online after the
  first session; Open Vetro; Quit; SIGTERM), and a trial build with the
  pinned PyInstaller (`Vetro Connect.app`, 29 MB, 11 MB zipped): it starts
  and answers `/health` and `/session`.
- Not verified: the workflow itself and the Windows executable (the
  workflow has not run), the program on Windows at all, Python 3.10 (3.11
  to 3.15 were run), the Gatekeeper and SmartScreen steps of the user guide,
  and Android through the Python gateway (Android online is verified with
  the Node gateway on a hosted runner; the Linux guest on the live site with
  the Python one).

## 2026-11-27 — Desktop host architectures

The Connect build matrix targets x86-64 and ARM64 on each of Windows,
Linux and macOS. Each job runs the gateway tests, builds with native
Python, starts the packaged program and queries its local HTTP endpoint.
Linux packages target glibc and are built on Ubuntu 22.04. Source use and
console mode remain available. The network gateway works independently
of any future local Android execution engine.

A local execution engine would need a separate capability check. An
ARM64 Android image can use compatible hardware virtualization on an ARM64
host. On Intel or AMD it needs instruction translation to execute the
same ARM64 binaries. Packaging the Python GUI for a host only establishes
that Connect can run there. A performance or Inspector compatibility claim
requires a running guest on that host.

[Build 46051987348](https://github.com/1vcian/Vetro/actions/runs/46051987348)
passed all six native jobs at commit `029a8b6`. Each produced a downloadable
artifact and passed the packaged gateway's headless startup, health and
origin checks. The release job was skipped on the test branch.

## 2026-11-29 — The site drives the local Android

With **Run Android on this computer**, Connect opens the site (`--url`,
default `https://1vcian.me/Vetro/app/`) with
`?gateway=http://127.0.0.1:<port>#local=<key>`. The site's entry point
(`web/app/start.mjs`) then imports the workspace module from that Connect
(`/machine/app/main.mjs`) instead of starting the browser emulator. The key
stays in the fragment, so it never reaches the site's server. Only a
`http://127.0.0.1:<port>` gateway is accepted, so a link cannot load code
from another host into the site's origin.

`/machine/*` answers CORS (and preflight) only for the allowed origins
(`--origin`, the site by default), and every control endpoint still needs
the key. The display is drawn in the page itself (noVNC over QEMU's
WebSocket, `viewer/display.js`), with no cross-origin frame. The site reads
the app catalog from R2 directly, as the browser emulator does; Connect's own
copy of the page (`/machine/app/#<key>`) still reads it through Connect.

## 2026-12-03 — The display through the gateway's port

QEMU's VNC WebSocket listens on a random loopback port, and the page used to
connect to it directly: seeing a computer without a screen (a Raspberry Pi
over SSH) needed two forwarded ports, one of them different at each start.
The display now goes through the gateway's own port: `GET /machine/display`,
a WebSocket upgrade, checked like the other local endpoints (Host
`127.0.0.1:<port>`, an allowed Origin or Connect's own, the key; the key in
the query, since a browser's WebSocket cannot send an Authorization header).
Connect then sends QEMU a clean upgrade (`GET /`, only the WebSocket headers:
no Origin, no key), and from QEMU's answer on pipes the bytes both ways. The
VNC password is still asked by QEMU. `viewer/display.js` comes from Connect
itself, so the page and the route always match, whatever version the site
is. One `ssh -L 8787:127.0.0.1:8787` is now enough.

## 2026-12-03 — Connect 0.1.1-rc.5: a phone that lasts, and a shared computer

A review of rc.4 found no critical issue; these decisions follow from it.

- **The machine's lane has no maximum life.** A page's lane ends after an
  hour and the page opens another; the local phone's lane (carried by the
  network helper, `machine_net.py`) had the same limit and nothing reopened
  it: Android lost the internet for good after 60 minutes. It now has no
  maximum life, a longer idle limit for guest connections (2 h 15 min:
  push channels send a keepalive every few minutes to tens of minutes, and
  Linux's own keepalive starts at two hours), and if it ends by itself
  (an error, a limit) while the internet is on, another opens a second
  later.
- **QEMU never outlives Connect.** QEMU with `-qmp stdio` survives its
  stdin closing: a Connect killed, crashed or with its console closed left
  it running, with the computer's memory and cores and the disk's write
  lock, and the next start failed. Three layers: QEMU's own `-pidfile`
  with the data directory's absolute path, so the next Connect finds a QEMU
  of this phone and stops it (SIGTERM, then SIGKILL after 10 s); it checks
  the process's command line (`/proc`, `ps`, or CIM on Windows) for
  `qemu-system-aarch64` and that pidfile's path, and never stops anything
  else. A lock on `connect.lock` (flock, or a byte-range lock on Windows;
  released by the system however the process ends) tells a live Connect of
  this phone from a dead one: a second Connect refuses to start the phone
  instead of stopping the first one's QEMU. Then `-run-with
  exit-with-parent=on` where `qemu-system-aarch64 -run-with help` lists it
  (QEMU 9.1 and later; the macOS build of QEMU 11.1 has it too, checked
  with a SIGKILLed parent), and on Windows a Job Object with
  `KILL_ON_JOB_CLOSE` (ctypes) holding QEMU. A QEMU left running by rc.4
  has no pidfile and must be stopped by hand once.
- **The guest syncs before it stops.** `quit` is a hard power-off for
  Android. Before it, Connect runs `sync` in the guest through adbd (a
  minimal ADB client over the helper's ADB channel; the image has no ADB
  authorization, ADR 0022), for at most 5 s. A second Ctrl+C or SIGTERM
  during the shutdown no longer interrupts it, and the window's refresh
  always schedules the next one, even when a call to the gateway's thread
  failed.
- **A shared computer.** The phone's directory is 0700 and its files
  (`userdata.qcow2`, `qemu.log`, the pidfile, the lock) 0600, also for an
  install made by an earlier Connect (fixed at every start); the folder
  above it too when it is Connect's own (`Vetro/`). The browser no longer
  gets the key in its command line (readable by other users in
  `/proc/<pid>/cmdline`): Connect opens a one-time local address,
  `/machine/open?once=…` (120 s, single use), which redirects (303) to the
  phone's address. The page removes `#local=<key>` from the address bar and
  the history once read (`web/app/local-key.mjs`, `history.replaceState`)
  and keeps it in `sessionStorage` for reloads of that tab. The console
  still prints the phone's whole address, for a computer reached over SSH.
  `/machine/status` and `/machine/events` (the display's password) and
  `/machine/inspect/*` need an allowed Origin, or a same-origin fetch of
  Connect's own page (no Origin on a same-origin GET, but `Sec-Fetch-Site:
  same-origin`), besides the key.
- **Executables.** `qemu-system-aarch64`, `qemu-img` and the helper are
  looked up in the PATH's absolute folders, never in the current directory
  (Windows' own search, and `shutil.which` there, look in it first: a
  packaged Connect started from Downloads would run a planted
  `qemu-img.exe`). The known install folders follow.
- **Stale data.** Staging left by a crash during `prepare` (`tmp…`,
  `new-….qcow2`) is removed at the next start once older than six hours,
  only inside the phone's directory and never through a link. The phones of
  earlier image versions (each a whole phone, 2.7 GB for f08b79e) are not
  deleted: the console and the window say where each is, its size, that
  this version starts a new phone, and that the folder can be deleted.
- **Smaller hardening.** `/session`, `/lane` and `/health` need a loopback
  Host (any port, since a tunnel may forward another one): a page whose
  own name was rebound to 127.0.0.1 is refused. Keys are compared as bytes
  (a non-ASCII `Authorization` made `compare_digest` raise: now a 403).
  The soft limit of open files is raised to the hard one (macOS starts
  programs at 256), and at most 64 connections may wait for their request
  head; beyond that the oldest is closed (300 idle local sockets made
  `/health` fail). The destination policy also refuses this computer's own
  IPv4 addresses (the default route's source address, the host name's
  addresses, and on Linux every LOCAL address of `/proc/net/fib_trie`, read
  again every minute in the background): a computer with a public address
  on an interface would otherwise expose its own services listening on
  0.0.0.0 to the guest. The viewer sends a lifted finger again when its
  POST failed (it used to drop the queue, and the finger stayed down in
  Android).

Open point: the router's public (WAN) address. A guest connecting to it
reaches the router's NAT loopback, and through it services the router
forwards to the local network. Connect cannot know that address without
asking a service outside the computer; blocking it is left for later.
