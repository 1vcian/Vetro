# Internet for the phone

By itself the phone in your browser is offline: a web page cannot open
network connections on its own, so the apps have nobody to talk to. A small
program on your own computer, **Vetro Connect**, opens those connections
for the phone. While it runs, apps load and web pages open; when you quit
it, the phone is offline again.

Nothing of ours sits in between: the traffic goes from your browser to
Vetro Connect on the same computer, and from there to the sites, over your
own connection.

## Get Vetro Connect

Choose your operating system and CPU on the site's
[Downloads page](https://1vcian.me/Vetro/downloads/#connect) ([Downloads](downloads.md)),
which lists the current build of each package with its SHA-256; every
release is also on the project's [releases page](https://github.com/1vcian/Vetro/releases).
The latest stable release, 0.1.0, is enough for internet in the browser.
**Run Android on this computer** (below) and the Raspberry Pi need the
0.1.1 release candidates (the Downloads page offers the newest one), which
GitHub lists above 0.1.0, marked "Pre-release".
Windows packages are EXE files. On macOS, unzip the app. Linux packages
for glibc systems (built on Ubuntu 22.04) are tar.gz archives containing
the executable `vetro-connect`. Choose `arm64` for Apple silicon or other
64-bit ARM machines, and `x64` for 64-bit Intel or AMD machines.

If a release predates the package for your machine, you can run the same
gateway from source with Python 3.10 or newer. Install your distribution's
Tk package for the graphical window on Linux.

```sh
python3 relay/py/connect.py
```

## Start it

Double-click it. There is nothing to choose:

1. Vetro Connect opens the phone's page in Chrome or Edge (in your default
   browser if neither is installed; Vetro itself needs Chrome or Edge, see
   [Getting started](getting-started.md)), and the phone starts by itself.
2. **Chrome asks whether the site may connect to apps on this device: click
   Allow.** It asks once. This is Chrome making sure you want a web page to
   talk to a program on your computer; without it the page cannot reach
   Vetro Connect and the phone stays offline.
3. A small window stays open. It says "Waiting for the page: allow the
   connection in Chrome if it asks" until the page has reached it, then "The
   phone's internet is on", with counters of connections and data.
   **Open Vetro** opens the phone's page again; **Quit** stops everything.

Keep the window open while you use the phone. Next time, start Vetro
Connect first: it opens the right page for you.

## Windows and macOS warn before opening it

The packaged programs are not signed (signing needs paid developer
accounts), so the system does not know who made them and says so:

- **Windows** shows "Windows protected your PC": click **More info**, then
  **Run anyway**.
- **macOS** says it could not verify the app. Close that message, open
  **System Settings → Privacy & Security**, scroll to the line about Vetro
  Connect and click **Open Anyway**. On macOS 14 and earlier you can
  instead Control-click the app, choose **Open**, and confirm.

You only do this the first time. If you would rather not, run it from the
source code as shown above: it is the same program. Each release also lists
the SHA-256 of its files, to check that a download is the one we built.

## What it does, and what it cannot do

- It listens **only on your own computer** (the address `127.0.0.1`): no
  other device on your network, and nobody on the internet, can use it.
- It answers **only the Vetro site**. Another web page open in your browser
  cannot use it.
- It carries **only web traffic**: connections to ports 80 (HTTP) and 443
  (HTTPS), and name lookups, which it answers from your computer's own DNS
  settings. Other ports and other kinds of traffic are refused, so apps
  fall back to ordinary HTTPS.
- It **refuses private and local addresses**: your router, the other
  devices at home or in the office, and your computer itself cannot be
  reached through it, and it does not tell the phone their addresses. The
  phone gets the public internet and nothing else.
- HTTPS stays encrypted from the app to the real server: Vetro Connect only
  passes encrypted bytes along.
- It keeps **no record** of sites, addresses or contents: only the counters
  you see in its window, which are gone when you quit.
- It installs nothing and leaves nothing running: **Quit** (or closing the
  window) ends it.

The sites the phone contacts see your own internet address, as they do when
you browse yourself. What apps send is still visible to you first, in the
**Network** tab (see [Network inspector and timeline](network-and-timeline.md)).

## If the phone stays offline

- **The window keeps saying "Waiting for the page".** Chrome has not been
  allowed to connect. Look for Chrome's question in the phone's tab and
  click Allow. If you blocked it earlier, open the site's settings from the
  icon at the left of the address bar, allow the connection there, and
  reload the page.
- **You opened the phone's page yourself.** The page uses Vetro Connect only
  when it is opened with its address: use the **Open Vetro** button.
- **You restarted Vetro Connect.** A page left open from before finds it
  again by itself within a few seconds. If it does not (the window shows
  another address than before), use the page it opens.
- **Only some apps fail.** An app that needs something other than web
  traffic cannot reach its server; see the
  [FAQ](faq.md#why-do-apps-say-they-are-offline).

To keep the phone offline on purpose, do not start Vetro Connect, or add
`?net=offline` to the app's address (see
[Network inspector and timeline](network-and-timeline.md#what-the-phones-network-is)).

## Run Android on this computer

This needs Vetro Connect 0.1.1-rc.4 or later (see
[Get Vetro Connect](#get-vetro-connect)); use the current one,
0.1.1-rc.6, which also turns the screen with the phone, checks QEMU's
version before the download, and resumes a download that broke. In Vetro Connect select **Run
Android on this computer**. Connect opens a
local browser display. Install QEMU 8.1 or later on the host first, including
`qemu-system-aarch64` with VNC/WebSocket and virtio multitouch support,
and `qemu-img`. An older QEMU has no multitouch screen for the phone: Connect
says so and stops before downloading the image. Debian 12 and Raspberry Pi
OS 12 (bookworm) ship QEMU 7.2; install QEMU 10 from Debian's
bookworm-backports or use Debian 13 (trixie), or a Raspberry Pi OS based on it:

    echo 'deb http://deb.debian.org/debian bookworm-backports main' | sudo tee /etc/apt/sources.list.d/backports.list
    sudo apt update
    sudo apt install -t bookworm-backports qemu-system-arm qemu-utils

Ubuntu 22.04 ships 6.2; Ubuntu 24.04 has 8.2. On Apple silicon the Homebrew `qemu` package provides
both. On Windows Connect also looks under `Program Files\qemu`. On Linux
install your distribution's ARM system emulator, image utilities and UI
modules. When running Connect from source, first run
`cargo build --release -p vetro-connect-host` at the repository root.
The desktop packages include that helper.

Android gets half of this computer's cores (at least 2, at most 4) and up to
3 GB of memory, less on a small computer so that the system keeps 512 MB.
The image's native code runs on any 64-bit ARM processor (ARMv8.0, with or
without the crypto extensions). It runs on a Raspberry Pi 4 (2 GB, Raspberry
Pi OS 64-bit, QEMU 10) under KVM, with 2 cores and 1.25 GB for Android: it
works, slowly, because the Pi has no GPU that Android can use (it draws in
software) and its disk is the microSD card. A Raspberry Pi 5 or a computer
with more memory is faster.

The first start downloads about 1.7 GB of the official Vetro AOSP 15 image,
checks its hashes and assembles a sparse 15.1 GiB disk. Connect checks
first that the disk has room for it (the download, the data of the disk
built from it, and 1 GB for the phone's own data) and says how much is
missing if not. A download that breaks is tried again, from where it
stopped; if it still fails, starting the phone again resumes it. Allow enough space
for the full disk on filesystems without sparse allocation and for changes
made by Android. Later starts reuse the base and the local writable disk.
With local execution enabled, **Open Vetro** opens the Vetro site, which then drives the Android running on this computer with its hardware accelerator instead of starting the emulator in the browser. Chrome may ask to allow the site to reach this computer: allow it. Its screen, app catalog, APK drop area and ADB shell target the local Android device. The local phone has its own apps and data. Click or drag in the screen to
interact; the mouse wheel and the trackpad scroll as on the phone in the browser (a short drag of one finger). The screen keeps the phone's shape and turns with it (an app that wants portrait is shown upright; 0.1.1-rc.6 or later), with a thin strip under it like the embedded phone: Power at its left, and Back, Home and Recents whenever Android does not draw its own (on this phone's screen, always). Drop an APK on the screen or choose it in the Apps panel to install and open it. **Tools → Network** shows recent DNS queries and connections. **Timeline** reads the Android event log. The browser emulator remains the mode for instruction
replay, Binder/TLS hooks and the full Inspector.

**External internet** controls the gateway for either mode. Switching it
off closes the external connections; the local display and APK installation
continue to work. ARM64 hosts try the available hardware accelerator;
x64 hosts translate the same ARM64 image using QEMU TCG. The local display
shows the backend actually running. Untick local execution to stop the VM.
For a terminal launch use `python3 relay/py/connect.py --local-compute`;
add `--offline` to start with external guest networking disabled.

### A computer without a screen

Connect can run Android on a computer you reach over SSH (a Raspberry Pi,
a server with KVM) while you look at it from the browser on your own
computer. On the remote computer:

```sh
./vetro-connect --no-ui --no-browser --local-compute
```

The console says what the local phone does: the image download with its
progress (about 1.7 GB, only the first time), the disk being prepared,
`Starting Android · KVM`, `Running Android · KVM`, or why it failed. It also
prints the phone's address, which ends in `#local=` and a key, and the
`ssh` command to use from your computer.

On your own computer, forward the gateway's port. One tunnel carries
everything, the display included:

```sh
ssh -N -o ServerAliveInterval=15 -o ServerAliveCountMax=3 \
    -o ExitOnForwardFailure=yes -L 8787:127.0.0.1:8787 user@raspberrypi.local
```

The three options keep the tunnel honest: `ServerAlive*` notices within
about 45 seconds that the connection died (a laptop that slept, a Wi-Fi
that changed) instead of hanging on it, and `ExitOnForwardFailure` makes
`ssh` stop when it cannot forward the port, instead of running without it.
To reconnect by itself whenever it stops, run it in a loop:

```sh
while true; do
  ssh -N -o ServerAliveInterval=15 -o ServerAliveCountMax=3 \
      -o ExitOnForwardFailure=yes -L 8787:127.0.0.1:8787 user@raspberrypi.local
  sleep 5
done
```

So that the loop does not stop to ask for the password each time, give the
remote computer your SSH key once (`ssh-keygen` first if you have none):

```sh
ssh-copy-id user@raspberrypi.local
```

Then open the phone's address printed on the remote console in Chrome on
your computer. If Connect says it is running on a port other than 8787 (8787
was taken there), forward that port instead, with the same number on both
sides. The key in the address is what lets the page drive that Android:
share it only with whoever should. Once the page has read it, the key leaves
the address bar; reloading the page in the same tab still works.

When the page says "Vetro cannot reach Vetro Connect on this computer", the
tunnel is usually what dropped: start it again (or let the loop do it) and
reload the page.

If `raspberrypi.local` does not resolve (no mDNS on your network), your
router may know the computer as `raspberrypi.<router's domain>` instead
(for example `raspberrypi.lan` or `raspberrypi.home`), or use its address:
`arp -a` on your computer lists the devices on the network with their
addresses, and `hostname -I` on the remote computer prints its own.

## A gateway on a server

Vetro Connect is meant for your own computer. To give the phone internet
from a server instead (for a group, or a machine without a desktop), run
the same gateway in Node, most simply as a Docker container:

```sh
cd relay
echo "TOKEN_SECRET=$(openssl rand -hex 32)" > .env
docker compose up -d
```

Then open the site with `?gateway=https://your-host` (put the gateway
behind HTTPS, for example a reverse proxy). `ALLOWED_ORIGINS` in `.env`
lists the pages allowed to use it; `GATEWAY_ENABLED=0` refuses everything
until it is set back to `1` (run `docker compose up -d` after a change).
The gateway only carries the phone's connections; it does not run Android.
