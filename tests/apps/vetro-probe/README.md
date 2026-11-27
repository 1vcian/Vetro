# vetro-probe — test app for M7 (TLS) and M8 (Binder/privacy)

Minimal Android app for testing Vetro from the outside. The launcher activity,
`MainActivity`, performs two actions on a background thread when it starts.

1. **Sensitive accesses (M8):** reads the clipboard
   (`ClipboardManager.getPrimaryClip` → Binder `IClipboard.getPrimaryClip`)
   and `Settings.Secure.ANDROID_ID`
   (`IContentProvider.call` to the settings provider). The
   Binder decoder must report them as sensitive (clipboard, ANDROID_ID).
2. **HTTPS request (M7):** a `POST` to `https://<host>/v1/eventi` with
   JSON body `{"android_id":"...","ts":...}`, using `HttpsURLConnection`
   (Conscrypt: internal `libssl`). With a `TrustManager` that accepts Vetro's
   development CA (or, for the test only, any certificate), so
   the connection completes against the sinkhole's TLS endpoint. The
   TLS hooks capture URL, headers and body in clear text, attributed to
   `com.vetro.probe` and to the library.

The request host is passed as the extra `--es host api.esempio.test`
(default `api.esempio.test`, which the sinkhole resolves to a fake address).

## Building

Requires the Android SDK (build-tools 35 by default, platform android-34+),
Java 17+, and OpenSSL with `req -addext` support. `./build.sh` produces `vetro-probe.apk` signed with
a debug key generated on the fly. Then `adb install vetro-probe.apk` and
`adb shell am start -n com.vetro.probe/.MainActivity`.

## Android HTTPS acceptance test

The separate `HttpsFixture` activity presents a **Send HTTPS event** button.
One tap sends `{"event":"tap","fixture":1}` to
`https://https-fixture.vetro.test/v1/eventi`. The activity runs in its own
process and trusts the certificate generated alongside the APK. The test
gateway resolves that name and forwards its connection to a loopback HTTPS
server on the host. Other guest destinations are refused.

From the repository root, with desktop Chrome and Node 22+ installed, run

```sh
tests/apps/vetro-probe/build.sh
cargo build --release --target wasm32-unknown-unknown -p vetro-wasm
npm ci --prefix relay --omit=dev --ignore-scripts
node tests/web/android-https-fixture.mjs
```

The test opens the page on port 8080 and restores the matching prebuilt
snapshot. The default Android image and snapshot are downloaded from the
project's bucket. Set `VETRO_ANDROID_MANIFEST` to use a compatible mirror.

The first checkpoint verifies the POST at the TLS server. The next two
require the same method, URL and JSON in the Network inspector and in the
downloaded HAR. This is an opt-in acceptance test for M7. Until the Android
TLS capture is wired into the web inspector, the inspector checkpoint is
expected to fail even when delivery succeeds.
