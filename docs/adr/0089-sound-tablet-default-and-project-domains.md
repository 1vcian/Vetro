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
