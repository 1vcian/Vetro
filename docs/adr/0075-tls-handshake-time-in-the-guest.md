# ADR 0075 — Where the guest's TLS handshake time goes

- Status: accepted (M7, 2026-12-04): the WebView's background downloads
  turned off at run time (ANDROID_TUNING, ADR 0070); the rest is a record of
  the measurements, with the changes that need a new snapshot or image
  written down for later.

## Context
`tests/web/android-online.mjs` went red with image fc198d7 because
example.com (Cloudflare) closes a TLS connection whose client has not
finished its handshake 15 s after the server's first flight, and the guest's
browser app needed 16–21 s when the test ran `uiautomator` at that moment;
without it 6–9 s (M7 progress, 2026-12-03). A visitor's first page on a
Cloudflare site has the same 15 s margin. The question: where do those
seconds go, per TLS client, and what can be cut.

## How it was measured
`tools/aosp/tls-handshake.mjs` (new): the app in headless Chrome on the
build VM (8 vCPUs, Chrome with WebGL2 on SwiftShader, the page's default
graphics), the published light prebuilt snapshot of image fc198d7 restored,
online through a local Node gateway whose connections are timed byte by byte
(client hello, the server's first flight, the client's next bytes = its
handshake finish). `*.tls.1vcian.me` resolves, in the gateway only, to four
local HTTPS servers with leaf certificates signed by Vetro's development CA
(ADR 0030): ECDSA P-256 or RSA 2048, TLS 1.3 or at most 1.2. (A reserved
name like `.test` is refused by Chromium for a system CA:
`net_error -210`, ERR_CERT_NON_UNIQUE_NAME.) Clients:

- the WebView shell (Browser2, Chromium 128's BoringSSL and the Android
  certificate verifier through Java), opened with `am start` like
  android-online does: the first page is the app's cold start, the next ones
  a new activity in the running app;
- Conscrypt (Java), `tools/aosp/tls/TlsProbe.java` run with `app_process`:
  DNS, TCP, handshake and the trust manager's `checkServerTrusted` timed in
  the guest, one process, several connections.

The page's stats every 250 ms (instructions, guest time, JIT counters), the
guest's CPU per thread before and after each step, and `simpleperf` (guest
cpu-clock, whole system) for the attribution. The client's part is
"flight → finish": from the server's last bytes of its first flight to the
client's next bytes.

## Results (build VM, 35–60 guest MIPS in Chrome)

| client, case | 1 core | 2 cores in parallel |
|---|---|---|
| WebView, the app's cold start: hello after the intent | 97–106 s | 77 s |
| WebView, cold start, flight → finish | 4.1, 8.4 s (fixture); 4.4 s (example.com) | 2.5 s (fixture) |
| WebView, running app, new host name (full handshake) | 5.3–6.6 s (7 cases); example.com 9.6 s | 2.4–4.5 s (5 cases); example.com 5.1 s |
| WebView, same with the background burst below | 22.1 s; the burst's own handshakes 12–37 s | — |
| WebView, resumed session | 0.07–0.39 s | 0.06–0.23 s |
| WebView, full handshake, verification cached (favicon) | 0.46 s | 0.81 s |
| Conscrypt, first connection of the process | 1.5 s | 2.1 s |
| Conscrypt, later full handshakes | 0.47–0.48 s | 0.46–0.84 s |
| Conscrypt, resumed | 0.17 s | 0.25 s |

TLS 1.3 against 1.2 and ECDSA against RSA server certificates: no
difference beyond the spread (WebView 5.3–6.0 s on one core, 2.4–3.9 s on
two). Conscrypt's `checkServerTrusted`: 40–90 ms of guest time.

Where the time goes (simpleperf, a new host name in the running app, one
core): in the 5.3 s of guest time between the intent and the page's request,
the handshake's own threads (NetworkService, Chrome_IOThread and the thread
pool's certificate verification through Conscrypt) took 77 of 1315 samples,
about 0.3 s of guest time, ~30 M instructions, of which BoringSSL's P-256
(`fiat_p256_*`) 8 samples. The rest is the activity's start and first frame:
the app's RenderThread and main thread, SurfaceFlinger, system_server's
binder threads, the dynamic linker, the renderer process, gralloc. Those run
at a higher priority (the top app's UI, RenderThread, SurfaceFlinger), so on
one core the handshake finishes only when that burst ends: its wall time is
the burst's length at the emulated CPU's speed, not its own work. The JIT
ran 96–97% of the instructions in those windows; the crypto instructions
(AES, PMULL, SHA) and the NEON paths are not where the time goes. The guest
sees the crypto extensions (`AT_HWCAP` 0x8ff: fp asimd evtstrm aes pmull
sha1 sha2 crc32 cpuid; ADR 0066's runtime checks find them).

Not the cause: the certificate store (one file read per issuer, cached),
OCSP or CT (none in WebView 128 for these chains), DNS (answered by the
gateway in milliseconds), the key exchange or the signature checks.

The background burst: the prebuilt snapshot is made offline (no gateway, ADR
0031), so the network-dependent jobs wait in it. Minutes after a restore,
when NetworkMonitor validates the visitor's network (its HTTPS probe to
www.google.com; ~3 minutes after the restore in an idle run, at a time that
varies with its back-off), they all run at once: rkpd's remote key
provisioning (staging server, 12 keys, ~2.4 s of guest CPU), the
statement service's app-link verification (g.co, app.goo.gl, ~2.5 s), and,
after the first WebView start, the WebView's variations seed
(clientservices.googleapis.com) and component updater (update.googleapis.com,
then downloads from edgedl.me.gvt1.com). 17.5 s of guest CPU in the first
7 idle minutes, most of it in that burst. A page opened during it waited
22 s for its handshake.

## Decision
1. The WebView's variations seed fetcher and component updater are turned
   off at run time, in ANDROID_TUNING (applied once per guest after adb
   connects, ADR 0070; a new snapshot made by the page carries it):
   `pm disable` of `org.chromium.android_webview.services.AwVariationsSeedFetcher`
   and `org.chromium.android_webview.nonembedded.AwComponentUpdateService`.
   Field trials and optional components (safety tips, origin trials and the
   like) are not needed to show pages; the downloads and their processing
   cost the visitor's emulated CPU at the worst time. rkpd and the statement
   service stay: keys for attestation (`remote_provisioning.tee.rkp_only=1`)
   and verified app links are functions apps see.
2. Two cores where the host has them (ADR 0042, the app's automatic choice)
   halve the handshake: the measurement above is the reason to keep them on.
3. `tools/aosp/tls-handshake.mjs` and `TlsProbe.java` stay as the measuring
   tool.

Measured, one pair on one core (the same steps: the browser's cold start on
example.com, three new host names in the running app, 200 s idle between
the last two): without the change the component updater opened three
connections to update.googleapis.com during the second page (its own
handshake 15.6 s); with it, none, and no other WebView download. The
pages' handshakes: 8.7 / 6.5 / 5.4 / 4.9 s without, 7.9 / 7.2 / 5.4 / 6.2 s
with: within the spread, since in this pair the downloads did not land on a
handshake. The guest CPU of the whole run: 59.5 s against 58.3 s. The gain
is the burst removed when it does coincide (the 22 s case above), not a
shorter handshake on a quiet guest.

## For later (a new snapshot or image)
- **The snapshot made with internet** (prebuilt-chrome.mjs with a local
  gateway, as android-online.mjs runs one): network validation and the
  waiting jobs (rkpd, app links) would run before the save, so a visitor's
  first minutes are free of them. Expected: the 22 s case above goes away
  (the burst is ~5 s of guest CPU, 10–15 s of wall time on one core).
  Needs new snapshots, and RKP keys from the staging server in a published
  snapshot (they expire; rkpd renews them).
- **A warm-up that opens the browser app once** before the snapshot does not
  shorten the handshake (a running app's new page took as long as the cold
  start's first one); it would shorten the first page's 77–106 s to the
  hello, if the app's process survives the compaction (lmkd may kill it).
- An image rebuild does not help the handshake: the crypto is a few percent
  of it.

## Consequences
- On one emulated core a first page still needs 4–9 s between the server's
  flight and the client's finish, more if the visitor does something heavy at
  the same moment; Cloudflare's 15 s leaves a margin of 1.7–3.5x. Two cores
  give 2.4–5 s.
- A tool command that starts a Java process while the browser handshakes
  (uiautomator, `am start -W`) takes the same CPU: tests read the screen
  after the page's bytes came (android-online.mjs does since 2026-12-03).
