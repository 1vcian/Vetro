# ADR 0094 — CI checks that check: Chrome on the arm runner, tests that follow the default phone, tools that ask the guest for little

- Status: accepted (M5, 2026-12-18).

## Context

Four agents working on 2026-12-18 met CI checks that checked nothing, or
that were red for reasons unrelated to their change:

1. **The Chrome tests of `tools/web-test.sh` skipped in CI.** The `boot` job
   of `ci.yml` runs on `ubuntu-24.04-arm`, which has no browser, so all 16
   Chrome scripts printed `SKIP: Chrome not found (VETRO_CHROME)` and the job
   was green (run 50342112407): `browser.mjs`, `browser-analysis.mjs`,
   `browser-catalog.mjs`, the Chrome half of `gl.mjs`, `browser-smp.mjs`,
   `browser-retired.mjs`, `browser-phones.mjs`, `browser-live.mjs`,
   `browser-isolation.mjs`, `dip-isolation.mjs`, `browser-dip-embed.mjs`,
   `isolation-first-visit.mjs`, `browser-online.mjs`, `browser-speed.mjs`,
   `relay/test/python-browser.mjs`, `relay/test/connect-viewer.mjs`. No other
   job ran them: the `pages` job (x64, Chrome preinstalled) runs only
   `pages.mjs`.
2. **The nightly `android` job was red** on a stale expectation: the adb
   serial `VETRO00001`, the image's own, while the default profile has been
   `tablet-light` (serial `VETROTABLET1`) since ADR 0089.
3. **`live-path` died at its last step with two cores**: "no answer in
   180 s" from `logcat -d ... | grep -E PATTERN | tail -n 600` (the
   `--guest-phases` guest log), in all four `&cpus=2` jobs of run
   50342176885.
4. **`android-online (node)`** was red when example.com closed the
   connection 15 s after its first flight, before the guest finished the
   TLS handshake.

## Decision

1. **Google Chrome stable for arm64 on the arm runner**, from Google's own
   apt repository (`tools/ci-chrome.sh`: the signing key's fingerprint
   checked, `EB4C 1BFD 4F04 2F6D DDCC EC91 7721 F63B D38B 4796`; apt checks
   every package against it). Google has published arm64 Linux builds of
   stable Chrome in that repository (same version as amd64: 159.0.8154.112
   on 2026-12-18). Moving the Chrome tests to an x64 job was the
   alternative: it would rebuild vetro-wasm, the threads build and the
   native reference there, and wait for the boot job's kernel cache; the
   install costs one step of the job that already has them. The web step
   runs with `VETRO_REQUIRE_BROWSER=1`, as the `pages` step already did: a
   missing Chrome is a failure, as `VETRO_REQUIRE_ORACLE` makes a missing
   QEMU one. Its limit goes from 60 to 120 minutes (16 more Chrome scripts,
   each with its own 15-minute limit).
2. **`tests/web/android-chrome.mjs` expects the serial of the profile the
   page started** (`vetroAndroid.state().profile.id`, its file in
   `web/app/profiles/`, `profileExpect`), from `adb devices` and from the
   guest's `ro.serialno`.
3. **`tools/aosp/live-path.mjs` picks the guest log's lines on the host.**
   The guest dumps its log to a file and sends it (`cat`); the same pattern
   is applied in Node. Each step's wall time, guest time and MIPS are kept
   (`guestLogCost`); a step that times out says how fast the guest ran
   meanwhile, which separates a slow command from a stuck guest.
4. **`android-online` stays on example.com.** Its red is the guest's
   handshake, not the site (below).

## Evidence

**live-path (3).** The page's own counters, sampled every 5 s by the tool
(`measurements-first.json`, the `timeline`), during the guest-log command:
the guest ran at a steady ~400 MIPS with guest time equal to real time, the
whole time. One core (run 50341740499, `default`): the command after the
opening kept it busy ~125 s, the one at the end ~138 s (~50-60 G guest
instructions each), and finished. Two cores (run 50342176885, `base-1`):
busy at ~400 MIPS from 301 s to 476 s, when the 180 s eval limit ended the
run. The guest did not stop answering: the tool asked for a minute or two of
emulated CPU in one command, and with two cores it took longer than the
limit. (The adb requests of the page are served one at a time, so a probe
like `echo` behind the slow command could not have told the difference; the
guest's instruction rate does.) The split measurement is in the progress
log of 2026-12-18.

**android-online (4).** The test times every example.com connection byte by
byte (`events`: `>N` bytes out, `<N` in, at ms since it opened). The client
hello, the server's first flight (3.2 kB) at once, then the guest's next
bytes (`>64`, its handshake finish) after:

| runs | flight → finish |
|---|---|
| passed, 2026-12-03 … 2026-12-18 (11 jobs) | 2.3, 3.6, 4.4, 4.5, 4.6, 5.6, 5.9, 5.9, 5.9, 9.1, 9.6 s |
| failed | 16.4 s (47166494200), 21.1 s (47166494200, `&cpus=1`), 20.0 s (50343410201), 25.7 s (50342176885) |

Every failure is cut at 15.0 s after the flight (`15007`, `15009`, `15015`,
`15016 remote end`): the site's rule, applied the same way every time. The
guest exceeds it in 2 of the 6 node jobs of 2026-12-18. ADR 0075 measured
4-9 s on one core on a quiet guest and 22 s when a background burst (the
network-validation jobs a restored snapshot made offline runs a few
minutes in) lands on the handshake, and wrote down the fix for later (a
snapshot made with internet). A visitor's first page on a Cloudflare site
has the same 15 s. That is a product finding, not a flaky outside site: a
local server would hide it.

## Consequences

- The boot job installs ~140 MB of Chrome (about a minute) and runs the 16
  Chrome scripts; some may be red now that they run, each one either stale
  (fixed in the test) or a product finding (reported).
- `tests/web/browser-*.mjs` scripts run only on the build VM before
  (audio, navigation keys, taps, Settings entries, rotation, an older image)
  and the `android-*.mjs` diagnostics run nowhere now that the VM is gone.
  Not changed here.
- `android-online` stays red about one run in three until the guest's
  handshake fits Cloudflare's 15 s (ADR 0075, "For later").
