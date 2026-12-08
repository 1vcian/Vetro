# Build your own phone image and snapshots

Everything needed to reproduce Vetro's AOSP 15 + microG system image, its
ready-made snapshots, their `.lazy` side files, and a self-hosted deployment is
in the [GitHub repository](https://github.com/1vcian/Vetro). You can run the
entire pipeline on your own x86_64 Linux server — no cloud VM or third-party
service is required.

> **Hardware requirements**: an x86_64 Linux host (Ubuntu 24.04 recommended)
> with at least **32 GB RAM** (64 GB recommended for parallel `m droid`),
> **350 GB free disk space** for the AOSP 15 tree and build outputs, and a
> recent desktop **Google Chrome** (for generating the WebGL2 ready-made
> snapshots).

---

## 1. Install dependencies on a fresh Ubuntu 24.04 server

```bash
sudo apt-get update
sudo apt-get install -y \
  git git-lfs curl wget rsync unzip zip python3 python3-pip \
  bc bison build-essential flex g++-multilib gcc-multilib gnupg gperf \
  lib32ncurses-dev lib32z1-dev libgl1-mesa-dev liblz4-tool libxml2-utils \
  xsltproc zlib1g-dev fontconfig gdisk erofs-utils e2fsprogs \
  qemu-system-arm qemu-utils awscli

# Google's `repo` tool (AOSP checkout)
mkdir -p ~/bin
curl -fsSL https://storage.googleapis.com/git-repo-downloads/repo -o ~/bin/repo
chmod +x ~/bin/repo
export PATH="$HOME/bin:$PATH"

# Rust (Vetro's pinned nightly + wasm32 target are read from rust-toolchain.toml)
curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh -s -- -y
source "$HOME/.cargo/env"

# Node.js >= 22 (for snapshot generation, release tools, and tests)
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
sudo apt-get install -y nodejs

# Google Chrome (used headless by prebuilt-chrome.mjs to create WebGL2 snapshots)
wget -qO /tmp/chrome.deb https://dl.google.com/linux/direct/google-chrome-stable_current_amd64.deb
sudo apt-get install -y /tmp/chrome.deb && rm -f /tmp/chrome.deb
```

---

## 2. Clone Vetro and sync AOSP 15 (`android-15.0.0_r36`)

```bash
git clone https://github.com/1vcian/Vetro.git ~/Vetro

mkdir -p ~/aosp && cd ~/aosp
repo init -u https://android.googlesource.com/platform/manifest \
  -b android-15.0.0_r36 --depth=1
repo sync -c -j"$(nproc)" --no-tags --no-clone-bundle
```

*(Only needed once per server — subsequent AOSP rebuilds are incremental and
typically finish in 5–15 minutes.)*

---

## 3. Apply Vetro's device tree, patches, microG, and build AOSP 15

`tools/aosp/remote/prepare.sh` automatically applies every patch under
`guest/aosp/patches/`, checks the development CA, and downloads & SHA-256
verifies the microG APKs pinned in `guest/aosp/vendor/vetro/microg/microg.lock`.

```bash
cd ~/Vetro
REV="$(git rev-parse --short HEAD)"
OUT="image-out/$REV"

# Sync device/vetro, vendor/vetro, vetro-files, apply patches, compile & pack:
bash tools/aosp/remote/job-build.sh "$REV" "$OUT"
```

When `job-build.sh` finishes, `~/$OUT/out/` contains `boot.img`,
`vendor_boot.img`, `init_boot.img`, `super.img`, `userdata.img`,
`build-info.txt`, and `SHA256SUMS`, all verified.

---

## 4. Stage the image and build the 3 ready-made snapshots + `.lazy` files

First, export the GPL/LGPL sources once (or reuse an existing `sources/` folder
from a previous image release) and lay out the bucket directory (`manifest.json`
+ `web/disk.json` + `web/disk-head.bin`):

```bash
cd ~/Vetro
REV="$(git rev-parse --short HEAD)"
VERSION="android-15.0.0_r36-BP1A.250505.005.D1-$REV"

# First time on a fresh server: collect the GPL/LGPL sources archive once
bash tools/aosp/remote/gpl.sh "$HOME/image-out/sources-base"

# Lay out ~/image-out/stage/aosp/$VERSION/ exactly as R2 / self-hosting expects
bash tools/aosp/remote/stage-image.sh \
  "image-out/$REV" "image-out/stage" "$HOME/image-out/sources-base"
```

Next, build the **3 ready-made 4-core (3 parked) WebGL2 + audio snapshots**
(`tablet-light`, clean `phone-light`, and `demo` with Minesweeper + Flowit) and
generate + verify their `.lazy` side files (~90 MiB upfront startup instead of
~713 MiB):

```bash
cd ~/Vetro
export VETRO_STAGE_DIR="$HOME/image-out/stage"
export VETRO_PHONES_DIR="$HOME/image-out/phones"
export VETRO_MAKE_AUDIO=1
export VETRO_RUN_PORT=20000
export VETRO_RUN_TMP="$(mktemp -d)"

# Mirror the small curated catalog (Flowit & Minesweeper APKs) locally once
export VETRO_MIRROR="$HOME/vetro-mirror"
mkdir -p "$VETRO_MIRROR/catalog"
curl -fsSL https://pub-06e88fdd7f374fffb06844d60083f2ae.r2.dev/catalog/v1.json \
  -o "$VETRO_MIRROR/catalog/v1.json"

for phone in tablet-light phone-light demo; do
  bash tools/aosp/remote/make-phone.sh "$VERSION" "$phone"
done

# Generate and verify the .lazy side file for each snapshot (ADR 0078)
D="$VETRO_STAGE_DIR/aosp/$VERSION"
for snap in "$D"/snapshots/*.snap "$D"/apps/demo/snapshots/*.snap; do
  out="${snap%.snap}.lazy"
  cargo run --release -p vetro-snapshot --example lazy-index -- "$snap" "$out"
  cargo run --release -p vetro-snapshot --example lazy-index -- --check "$snap" "$out"
done
```

---

## 5. Self-host or upload to Cloudflare R2 / GitHub Releases

### Host on your own HTTPS server

Serve `~/image-out/stage/` over HTTPS with:
- HTTP `Range` request support (`Accept-Ranges: bytes`, status `206`),
- CORS headers allowing your Vetro site origin (`Access-Control-Allow-Origin`).

Then open Vetro pointing at your manifest:

```text
https://<your-vetro-host>/app/?manifest=https://<your-files-host>/aosp/<VERSION>/manifest.json
```

### Upload to a Cloudflare R2 bucket

Store your bucket credentials in `~/.config/vetro/r2.env` (never committed):

```sh
R2_ACCOUNT_ID=...
R2_ACCESS_KEY_ID=...
R2_SECRET_ACCESS_KEY=...
R2_BUCKET=vetro-images
R2_PUBLIC_URL=https://pub-....r2.dev
```

Sync the staged folder to R2:

```bash
set -a; source ~/.config/vetro/r2.env; set +a
AWS_ACCESS_KEY_ID="$R2_ACCESS_KEY_ID" \
AWS_SECRET_ACCESS_KEY="$R2_SECRET_ACCESS_KEY" \
AWS_DEFAULT_REGION=auto \
  aws s3 sync --endpoint-url "https://$R2_ACCOUNT_ID.r2.cloudflarestorage.com" \
    "$HOME/image-out/stage/aosp/$VERSION/" \
    "s3://$R2_BUCKET/aosp/$VERSION/"
```

### Build the static web site and F-Droid proxy

- **Static site (`target/pages/`)**: `sh tools/pages/build.sh` builds the full
  web site (`Vetro Analysis`, `Vetro Live`, `Downloads`, User Guide, and WASM
  modules) ready for GitHub Pages or any static server.
- **F-Droid catalog index**: `.github/workflows/fdroid-index.yml` refreshes
  `catalog/fdroid-index.json` every 12 hours via
  `tools/catalog/build-fdroid-index.mjs`.
- **F-Droid APK CORS proxy**: deploy `tools/catalog/fdroid-worker.js` to
  Cloudflare Workers (0 Worker requests for browsing/icons/screenshots; 1
  request only per explicit APK install).
- **GitHub Release & Downloads page data**: create
  `tools/release/image-<REV>.json` and run
  `node tools/release/image-release.mjs --def tools/release/image-<REV>.json --out /tmp/rel --site-data web/site/downloads/data.json`.
