# Getting started

## What you need

- **A desktop browser based on Chromium**: Google Chrome or Microsoft Edge,
  a recent version. Other browsers are not supported yet (see
  [Troubleshooting](troubleshooting.md#browser-support)).
- **A computer with at least 8 GB of memory.** The phone gets 2 GiB of its
  own, and the tab needs close to 3 GiB in total while it runs.
- **About 1 GB of free disk space** for the saved phone, plus room for the
  apps you install.
- **A good connection for the first visit**: it downloads about 0.7 GB once,
  then, on a fast line, about 0.2 GB more of the phone's disk in the background.

Phones and tablets cannot run Vetro yet: it needs a desktop browser. Opened
on one, the page asks before it downloads the phone, and links a video of
Vetro at work.

If the browser cannot run Vetro (it lacks WebAssembly SIMD, for example), or
may not run it well (a desktop browser other than Chrome, Edge or Firefox,
a phone, too little memory), the page says so in a box above the screen instead of
failing silently.

## Open the site

Go to [1vcian.me/Vetro](https://1vcian.me/Vetro/) and click
**Vetro Analysis**. That is all: there is nothing to choose. The phone starts
by itself, with the settings that suit most people (the current system
image, the tablet profile, a 960 x 600 landscape screen, and as many of
the phone's four processor cores as your computer can run: 4 with 8
threads or more, 2 with 6 or 7, otherwise 1, switched on a few seconds
after the phone appears; see
[Speed and cores](speed-and-cores.md#one-core-or-more)).

The phone runs on your computer, inside the tab: nothing runs on a server.
For the other places it can run (embedded in a site, or on your computer
through Vetro Connect), see [Where the phone runs](where-it-runs.md).

The app's own address, [1vcian.me/Vetro/app/](https://1vcian.me/Vetro/app/),
does the same: bookmark it to go straight to the phone.

## The first visit

Booting the phone system from nothing took 13 to 28 minutes on the
project's slow test machines, so Vetro does not make you wait for it. Instead, the first start
downloads a **ready-made snapshot**: the whole machine saved at the home
screen, about 0.7 GB.

- One line at the top of the page says what is happening: how much of the
  download is done (for example "Downloading the phone: 120 MiB of 700 MiB,
  about 30 s left"), then "Starting the phone…", then **Ready**.
- Every piece is checked (SHA-256) before it is written, so a damaged
  download is never used.
- If the download stops (a closed tab, a lost connection), reload the page:
  it resumes where it stopped.
- When the download is done the machine is restored and the home screen
  appears, immediately responsive. On an M2 Pro Mac with a fast connection
  (about 700 Mbit/s, 2026-12-10, two runs) the phone was ready 15.0 and
  15.4 s after the start, the download included; a slower connection or
  computer takes longer ([Measured](speed-and-cores.md#measured)).

The phone's disk is not downloaded as a whole: Vetro reads the pieces the
system needs, when it needs them, and keeps them. The first time you open
an app you may notice a short wait while its files arrive.

Ready-made phones exist for some profiles only (the same phone whatever
the number of cores); the list,
and what happens with the others, is in
[Speed and cores](speed-and-cores.md#which-ready-made-phones-exist).

## Later visits

From the second visit on, nothing large is downloaded again. The machine
resumes from the snapshot saved in your browser (7.0 and 7.5 s after the
start on the same Mac),
and you find the phone as you left it at the last save: installed apps,
settings and files included.

Vetro saves the machine by itself at the home screen and after you install
an app. See [Snapshots and saved data](snapshots-and-data.md).

## The page

The page shows only what you need to use the phone:

- **the phone screen**, with its buttons below it: **Vol −**, **Vol +** and
  **Sound**, **Power**, **Pause**, and the **Tablet** / **Phone** switch
  ([Using the phone](using-the-phone.md));
- **the Apps panel** next to it: suggested apps to install with one click,
  and the box where you can drop an APK file (you can also drop it on the
  screen);
- **the progress line** at the top.

Everything else is under **Tools**, a small toggle below the screen, closed
until you open it:

- **Save state** and **Delete saved data**
  ([Snapshots and saved data](snapshots-and-data.md));
- the boot phases, the adb connection and an adb command line
  ([Using the phone](using-the-phone.md#the-adb-line));
- **the console**: the system's log, as a serial cable would show it;
- **Guest files**: the [file manager](file-manager.md);
- **the analysis tabs**: **Network**, **Timeline**, **Recording** and
  **Memory** ([Network inspector and timeline](network-and-timeline.md),
  [Record and replay](record-and-replay.md),
  [Memory scanner](memory-scanner.md)).

![The page with the phone at the home screen](images/home.jpg)

## The Linux demo

The landing page also links a small **Linux demo**
([app/?os=linux](https://1vcian.me/Vetro/app/?os=linux)): a Linux 6.18
system with a BusyBox shell, ready in a few seconds. Its shell is the
console next to the screen: click it and type commands.

## For developers: every option

Adding `?advanced=1` to the app's address shows the full setup form, with
every option the defaults hide: the system (AOSP or the Linux demo), the
image version or any `manifest.json`, the [device profile](device-profiles.md),
**cold boot** instead of the ready-made snapshot, full animations and blurs,
RAM, screen size, cores, JIT, network, storage options and, for Linux, the
kernel, initramfs, disk and command line. Tools are open in this mode, and
nothing starts until you click **Start**.

The same options work as address parameters on the normal page, which then
starts by itself with them, for example `?profile=phone`, `?cold=1`,
`?cpus=2`, `?gpu=swiftshader` or `?graphics=full`.

The system's screen is drawn by your browser's graphics card (WebGL2). On a
browser without WebGL2 the app draws it on the emulated processor instead,
by itself; it is slower, but everything works. Ready-made snapshots are
published for WebGL2 only, so there the first start is a cold boot.
`?gpu=swiftshader` asks for that on purpose.

A **cold boot** boots the system from nothing instead of downloading the
snapshot. It downloads only the boot images (about 136 MiB) and the disk
pieces the system reads, and it took about 15 minutes before the home
screen with one core (about 10 with two) on GitHub's hosted test runners, without a GPU. The boot phases under Tools show each one as it happens (kernel,
init, zygote, graphics, system_server, boot finished, home screen). When the
home screen is up, Vetro saves the machine, and later visits resume from
there as usual. Measured times are in
[Speed and cores](speed-and-cores.md#measured).
