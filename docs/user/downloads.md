# Downloads

The phone needs no download: the site fetches it. Everything Vetro hands
out is listed, with sizes and SHA-256 checksums, on the site's
[Downloads page](https://1vcian.me/Vetro/downloads/):

- **Vetro Connect**, the small program that puts the phone online
  ([Internet for the phone](internet.md)): Windows, macOS and Linux, x64
  and arm64.
- **The phone image** the live site runs (AOSP 15 with microG, built by
  Vetro for plain ARMv8.0) and its **ready-made phones**: snapshots at the
  home screen for each profile that has one (one phone for every number of
  cores: four cores, three parked until the page wakes them), and the demo
  phone with Minesweeper and Flowit running. You need them only to host
  the phone yourself or to keep a copy.
- **Sources**: the GPL and LGPL sources of the phone image, in the same
  release as the image.

All of them are GitHub releases of the project; the phone image is also on
the project's bucket, which serves as a mirror.

## Host the phone yourself

From the source, one command downloads a phone image release, checks
every file against its `SHA256SUMS` and lays it out like the project's
bucket:

```sh
node tools/release/fetch-image.mjs --tag image-160cb2d --out mirror/
```

To build the AOSP 15 image, ready-made snapshots and `.lazy` indexes from
scratch on your own Linux server, see
[Build and host your own image](build-your-own-image.md).

Serve `mirror/` over HTTPS with Range requests and CORS for your page's
origin, and open `app/?manifest=<your URL>/aosp/<version>/manifest.json`
([Address options](url-parameters.md)): the page boots from your server and
restores the ready-made phone for its profile from there, with as many cores
running as the page runs. A ready-made phone fits as long as the page's
machine (profile; the four cores), its
snapshot format and the image are the ones it was made with; otherwise the
page boots the phone from scratch instead.

## Check a download

Put the release's `SHA256SUMS` next to the files and run
`sha256sum -c SHA256SUMS --ignore-missing` (Linux) or
`shasum -a 256 -c SHA256SUMS --ignore-missing` (macOS); every line must
say `OK`. On Windows, `certutil -hashfile <file> SHA256` prints the hash to
compare with the one on the Downloads page.
