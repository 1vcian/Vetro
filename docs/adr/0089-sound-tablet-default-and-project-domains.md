# ADR 0089 — Sound, the tablet as the default profile, and the project's own domains

- Status: accepted; recorded 2026-12-10, after the change shipped on
  2026-12-08 (images 558acf7, then 160cb2d; commits 58a4b76, e9bc05a,
  461e213, 25fb2ec, fed4507, 160cb2d, aec019f). This record describes the
  code as it is; where the reason for a choice is not written down in the
  repository, it says "reason not recorded". Builds on ADR 0011 (the
  machine), 0035 (device profiles), 0047 (gfxstream on WebGL2), 0052
  (embedded phones), 0073 (image releases), 0081 (rotation). Specs:
  `docs/specs/platform.md` (virtio-snd), `docs/specs/wasm.md` (ABI 28),
  `docs/specs/device-profiles.md`, `docs/specs/guest-image.md`.

## Context

Until image c60d1ad the phone had no sound device: the image's bootconfig
set `androidboot.audio.tinyalsa.ignore_output=true`, the page had no volume
keys, the app's default profile was `light` (960x600 at 180 dpi, a phone
layout in landscape) and the phones and catalog were served from the R2
bucket's own public address. Three changes landed together in the release
of 2026-12-08, without an ADR at the time; this record closes that gap.

## Decision

### 1. Sound: virtio-snd, drained into Web Audio

- **Device** (`crates/vetro-platform/src/virtio/snd.rs`, virtio 1.2
  §5.14, device id 25): one stereo PCM output stream, no jacks, one channel
  map (FL, FR); formats S16, S32 and FLOAT; rates 8000 to 48000 Hz;
  playback only (the rx and event queues stay idle). Buffers on the tx
  queue go straight to the host sink; their completions are paced by guest
  time (`CNTPCT`) at each period's exact duration, so execution and
  snapshots stay deterministic. The device's stream state and pending
  buffers are saved in snapshots. Details in `docs/specs/platform.md`.
- **Machine**: `Devices::snd` attaches it with a `RingAudio` sink (at most
  one second of 48 kHz stereo `f32`; the oldest frames are dropped when the
  host does not drain it).
- **WASM, ABI 28**: device bit `SND` (128) of `vetro_machine_new_with`,
  `vetro_audio_take` (drains interleaved stereo `f32` with its sample rate)
  and `vetro_audio_rate`.
- **Page**: the machine Worker drains the device on its loop
  (`pumpAudio`, `web/app/worker.mjs`) and transfers the samples to the page;
  `web/app/audio.mjs` (`AudioPlayer`) resamples them to the
  AudioContext's rate and plays them through an AudioWorklet
  (`web/app/audio-worklet.js`: a ring of 16,384 stereo frames, trimmed above
  ~220 ms, a fade to zero on underrun). The AudioContext starts on the
  visitor's first gesture (browser autoplay rules). A **Sound** button
  mutes and unmutes the page.
- **Guest**: the image sets `androidboot.audio.tinyalsa.ignore_output=false`
  (`BoardConfig.mk`) and blocklists `snd-aloop.ko`, which took card 0 from
  `virtio_snd.ko`; the page also passes `AUDIO_PARAMS`
  (`web/node/android.mjs`). Android's tinyalsa audio HAL opens
  `/dev/snd/pcmC0D0p`.
- **When it is on**: for images marked `audio: true` in `ANDROID_VERSIONS`
  (160cb2d); `?audio=1` turns it on for any image, `?audio=0` off. Older
  images keep no sound device, so their ready-made snapshot keys do not
  change.
- Reason for the choice of virtio-snd over other designs: reason not
  recorded.

### 2. Hardware keys

The page sends Android's volume keys on the virtio keyboard
(`VOLUME_KEYS`, `web/app/keymap.mjs`: `KEY_VOLUMEDOWN` 114, `KEY_VOLUMEUP`
115, already in the keyboard's advertised range, so snapshots do not
change), from **Vol −** and **Vol +** buttons in the page's strip
(Android, not embedded). Embedded phones (`?embed=1`) draw built-in edge
keys on the device frame: Volume +, Volume − and Power / Lock
(`embed-vol-up`, `embed-vol-down`, `embed-power` in `web/app/index.html`).

### 3. The tablet as the default profile

- The app's default profile (`DEFAULT_PROFILE`, `web/node/profiles.mjs`)
  is `tablet-light`: 960x600 at 160 dpi (600 dp smallest width, so
  Android uses its tablet layout and its own navigation bar in every
  rotation), 2 GiB, SKU `tablet`. `phone-light` (540x960, 240 dpi) is the
  other ready-made phone and the default for embedded phones
  (`EMBED_PROFILE`). `PREBUILT_PROFILES` is `tablet-light` and
  `phone-light`; image 160cb2d publishes these two plus the demo phone
  (`tools/release/image-160cb2d.json`).
- The page offers a Tablet / Phone switch and `?form=tablet|phone`
  (`web/app/launch.mjs`).
- Reason, as written in docs/PLAN.md ("Known open items", decided
  2026-12-06): native form factors where Android handles the navigation
  keys in every rotation without Launcher3 patches (the ADR 0081 Launcher3
  patch was dropped from the image in 461e213), and the tablet as the
  default because it is larger and easier to read.
- The image side (wallpaper per SKU, a compact tablet taskbar) is in
  `docs/specs/guest-image.md`.

### 4. The project's own domains

- Images, ready-made phones and the catalog are read from
  `https://cdn.1vcian.me` (`R2_AOSP`, `web/node/android.mjs`;
  `CATALOG_URL`, `web/node/catalog.mjs`; `FDROID_INDEX_URL`,
  `web/node/fdroid.mjs`; Connect's `machine_image.BASE`). It is the R2
  bucket behind a custom domain.
- F-Droid installs: the F-Droid index is a static file on the bucket
  (`tools/catalog/build-fdroid-index.py`, `upload-fdroid.sh`); an install
  downloads the APK through `https://apk.1vcian.me/apk/<name>.apk`
  (`FDROID_APK_BASE`), a Cloudflare Worker (`tools/catalog/fdroid-worker.js`,
  `wrangler.toml`) that streams `https://f-droid.org/repo/<name>.apk` with
  CORS and `Cross-Origin-Resource-Policy: cross-origin` headers, for GET
  and HEAD only and APK names only. The page checks every download against
  the SHA-256 in the index.
- Reason for serving from the project's own domain: docs/PLAN.md X3 sets
  "served from a domain of the project's" as the target; why that target
  was set: reason not recorded.
- This Worker is not the network gateway: ADR 0065 (no Cloudflare Worker
  for the gateway) is unchanged.

## Consequences

- ABI 28; the snapshot of a machine with sound carries the device's state.
  A phone saved without the device keeps restoring without it (its key
  does not change).
- The images before 160cb2d (fc198d7, c60d1ad, 558acf7) are retired
  (`RETIRED_ANDROID`) and no longer on the bucket.
- Tests: `snd.rs` unit tests (configuration and queries, pacing, PCM
  conversion and snapshot, STOP flushing, buffers queued while PREPARED);
  `tests/web/unit.mjs` (the resampler and ring of `audio.mjs`, device
  profiles); `crates/vetro-machine/src/profile.rs` (`tablet-light`'s
  bootconfig string).
- Open: Vetro Connect's local phone (QEMU) has no sound path in this
  record; whether it should is not decided.

## Amendment of 2026-12-19: the APK Worker is not an open proxy (branch `security/apk-proxy-checks`)

Roadmap item 0a asked for proof that `tools/catalog/fdroid-worker.js`
(deployed as `vetro-fdroid-apk`, answering on `https://apk.1vcian.me`)
cannot be used as an open proxy, with negative tests.

### What was checked

- The Worker as it was (`bc21c89`), read and then run in Node against a
  recording `fetch` (`tests/web/fdroid-worker.mjs`, no network): its path
  pattern `^\/apk\/([A-Za-z0-9._-]+\.apk)$` on the parsed URL already kept
  every request on `https://f-droid.org/repo/<one segment>.apk`. Absolute
  URLs, `//host`, `@`, encoded slashes and backslashes, ports, control
  characters, Unicode lookalikes and traversals that still end in `.apk`
  all ended in a 404 with nothing fetched; the query and fragment were
  never forwarded; methods other than GET, HEAD and OPTIONS got a 405.
  What the same test showed against it (212 failed checks): any or no
  `Origin` got the APK (with `Access-Control-Allow-Origin:
  https://1vcian.me`), so the Worker was a public mirror of F-Droid's APKs
  for any client that is not a browser page on another site; names such as
  `..apk` or `-x.apk` and names of any length were fetched; an upstream
  redirect was followed to wherever it pointed; a `fetch` that threw became
  Cloudflare's error page without CORS headers; there was no size bound.
- f-droid.org itself, two HEAD requests on 2026-12-19: the smallest APK in
  the index (`com.zinaro.cachecleanerwidget_1.apk`) and the largest
  (`sh.fhs.ksre_205.apk`) both answer `200` directly from nginx with
  `Content-Length` (8 947 and 1 480 381 082 bytes): no redirect, no mirror.
- The deployed Worker, 16 requests on 2026-12-19 (HEAD where it was
  enough): it answers like the repository's file at `bc21c89`, header for
  header. A real APK: `200`, `Content-Length: 8947`, and its GET body has the
  index's SHA-256. A foreign `Origin`, no `Origin` and Vetro Connect's
  `http://127.0.0.1:8787` all got the APK with `Access-Control-Allow-Origin:
  https://1vcian.me`. Traversal, non-APK name, URL in the path, `//host`,
  unknown APK: `404`; POST and PUT `405`; OPTIONS `204`. `/apk/../../x/<name>`
  and `/apk/..%2f..%2fx.apk` never reached the Worker: Cloudflare's edge
  answered `400` itself.
- Found on the way: Vetro Connect's viewer runs on `http://127.0.0.1:8787`
  (or another free port), which was not in the Worker's list, so the Worker
  answered it with `Access-Control-Allow-Origin: https://1vcian.me` and the
  browser must refuse the body: F-Droid installs from Connect's viewer
  cannot have worked through this Worker. Inferred from the headers above
  and the CORS rules; not run in a browser.

### What changed (`tools/catalog/fdroid-worker.js`)

- **Origin:** only `https://1vcian.me` and loopback pages
  (`http://127.0.0.1:<port>`, `http://localhost:<port>`,
  `http://[::1]:<port>`) are served, and the allowed origin is echoed. Any
  other `Origin`, `null`, or none gets `403` before anything is fetched,
  without CORS headers. A real install receives the same bytes and headers
  as before: a browser's cross-origin `fetch` always sends `Origin`, and the
  page's is `https://1vcian.me`. What changes: Connect's viewer gets its own
  origin back (its installs can work), and `curl` without an `Origin`
  header gets `403`. Sending a forged `Origin` still works; this stops other
  sites' pages and casual hot-linking, not a determined client.
- **Name:** one segment that starts with a letter or a digit, at most 200
  characters before `.apk` (every one of the 4 169 names of the index of
  2026-12-08 fits; the longest has 62).
- **Redirects:** `redirect: 'manual'`; any answer that is neither `2xx` nor
  a `4xx`/`5xx` (a `3xx`, or an opaque redirect) becomes `502`, and its
  `Location` is not passed on. Decision: no redirect is followed, not even to
  f-droid.org itself, because f-droid.org answers `200` directly today; if it
  starts redirecting to mirrors, installs fail with `502` (the page says the
  download status) and the mirrors get added by name then.
- **Errors:** a `fetch` that throws is `502` with CORS headers; an
  upstream error's body is cancelled.
- **Size:** an upstream `Content-Length` over 2 GiB (or not a number) is
  `502`. No real APK is refused: the largest is 1.48 GB. The page
  already refuses a body longer than the index says (`downloadApk`).
- `405` carries `Allow: GET, HEAD, OPTIONS`; the User-Agent upstream is
  `Vetro-FDroid-Proxy/0.3`.

The tests (`tests/web/fdroid-worker.mjs`, run by `tools/web-test.sh` after
the unit tests; `tools/ci-changes.sh` counts the Worker's file as `web`)
make 248 requests and then make them again against 14 loosened copies of the
Worker (any name, slashes or `%` in the name, no length bound, names
starting with a dot, no method check, POST allowed, no origin check,
loopback on any host, redirects followed, a redirect's status passed on, no
size cap, the query forwarded, the request's headers forwarded); each copy
must fail at least one check.

### Size and rate

- What bounds the Worker today, from Cloudflare's documentation as known on
  2026-12-19 (not measured here): a streamed body (`new
  Response(upstream.body)`) has no size limit and uses almost no CPU time,
  so the CPU limit per request does not bound a download; the bound is the
  account's request quota (100 000 Worker requests a day on the Free plan,
  after which requests fail until the next day rather than cost money) and
  one request per install. The upstream fetch is cached at Cloudflare's
  edge for a day (`cacheEverything`), which saves f-droid.org's bandwidth
  for popular APKs, but files over 512 MB are not cached on the Free, Pro
  and Business plans and are fetched from f-droid.org every time.
- What the code adds without state: the 2 GiB `Content-Length` cap above,
  and the refusals that cost no upstream fetch. A tighter cap (512 MB would
  refuse 5 of the 4 169 apps of the index) changes what visitors can
  install and is the owner's call.
- Rate: the code cannot count requests without state. Two ways exist, both
  configured in Cloudflare and so the owner's: a rate-limiting rule on
  `apk.1vcian.me/apk/*` in the dashboard (per IP), or Workers' rate-limiting
  binding in `wrangler.toml`. Recommendation: a rule of a few dozen requests
  a minute per IP is far above one visitor's installs and keeps one client
  from spending the day's quota. Also the owner's: whether the Worker's
  `workers.dev` address (`workers_dev = true`, still allowed by Connect's
  CSP) should stay on; it runs the same code.

### Deploying

The change takes effect only when the owner deploys the Worker (from
`tools/catalog/`, `npx wrangler deploy`, or the same file pasted into the
dashboard's editor; check that `apk.1vcian.me` still routes to it). The
page is not changed and works with either Worker: both serve its origin the
same way.
