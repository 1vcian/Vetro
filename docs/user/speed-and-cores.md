# Speed and cores

This page is about the phone in the browser tab: why the first start is a
download, how many processor cores the phone gets, and how fast it is. For
the phone that Vetro Connect runs on your own computer, see
[Where the phone runs](where-it-runs.md).

Vetro emulates an ARM64 processor in WebAssembly. It is slower than a real
phone: the numbers at the end of this page say by how much on the machines
the project measures on.

## A ready-made phone, not a boot

Booting the phone system from nothing on the emulated processor takes
between about 13 and 28 minutes on the machines measured below, depending
on the machine and the number of cores. So the site does not make you wait
for it. It publishes **ready-made phones**: snapshots of the whole machine
(memory, processor state, devices) taken at the home screen, after a boot
made in advance.

- **The first visit** downloads one of them, about 0.7 GB, once. Every
  piece is checked (SHA-256) before it is used, and a stopped download
  resumes where it stopped. Then the machine is restored and the home
  screen is there: the phone continues immediately from the moment the
  snapshot was taken. (Pass `?lazy=1` to try experimental on-demand RAM
  streaming.)
- **Later visits** download nothing large. The phone resumes from the copy
  saved in your browser, in seconds, as you left it at the last save
  ([Snapshots and saved data](snapshots-and-data.md)).
- The phone's disk is never downloaded as a whole: the pieces the system
  reads arrive when it needs them, and are kept. That is why the first
  opening of an app is slower than the next ones.

A ready-made phone fits one exact combination of system image,
[device profile](device-profiles.md), graphics (WebGL2) and Vetro's
snapshot format: it keeps working across Vetro versions until one of those
changes. The page looks for the one that fits its own combination. It
does not depend on the number of cores: every ready-made phone is a
four-core phone made with three of its cores parked (switched off inside
the phone's system), and the page switches on as many as your computer can
run ([One core or more](#one-core-or-more)).

## Which ready-made phones exist

For the current image (558acf7), the site has these ready-made
phones (the [Downloads page](downloads.md) lists them with their
checksums). Each is a four-core phone made with three cores parked, so the
same phone serves every number of cores:

| Profile | 4 cores (3 parked) |
|---|---|
| `tablet-light` (the default, 960 x 600, 160 dpi native tablet) | yes |
| `phone-light` (540 x 960, embedded phones) | yes |
| The demo phone (`phone-light` with Minesweeper and Flowit running, `demo=1`) | yes |

With any other profile there is nothing to download, and the first
start is a **cold boot**: the page boots the phone from scratch. It
downloads only the boot images (about 136 MiB) and the disk pieces the
system reads, and takes about 15 minutes with one core and 10 with two on
GitHub's hosted runners, 28 and 17 minutes on the project's build VM
([Measured](#measured)), longer on a slower computer. The page says
so on its progress line. When the home screen is up the phone is saved,
and later visits resume it in seconds.

The demo phone is also what `app=minesweeper` and `app=flowit` start
from. Other catalog apps have no ready-made phone of their own: the page
takes the plain one and installs the app on it. The same happens with the
demo apps on another profile: the plain ready-made phone for that profile,
if one exists, with the app installed.

## One core or more

Everyone gets the same phone, with four cores. How many of them run
depends on your computer and on the page:

| Address | Cores that run |
|---|---|
| (nothing), or `?cpus=auto` | 4 with 8 threads or more on this computer, 2 with 6 or 7, otherwise 1 |
| `?cpus=1`, `?cpus=2`, `?cpus=4` | that many |

More than one core runs only where the page is cross-origin isolated
([below](#why-more-cores-need-a-reload)), an embedded phone included;
otherwise one core runs and the other three stay parked.

The phone appears with the cores it was saved with (a ready-made phone:
one), and the page switches the others on, or off, a few seconds later,
once its connection to the phone's system (adb) is up. On the project's
build VM the phone appeared 22 to 25 s after Start (the download
included), and with `cpus=4` its four cores were running 38 s after Start
(Chrome, 2026-12-03,
[ADR 0074](https://github.com/1vcian/Vetro/blob/main/docs/adr/0074-one-snapshot-cores-parked-with-hotplug.md)).
Until then the phone runs on one core, as fast as a phone that only has
one ([Measured](#measured)).

With more than one, each core runs on its own thread (a Web Worker), in
parallel with the others. The code that the JIT compiles on one core is
shared with the others, so each piece of the phone's code is compiled once,
not once per core. The phone's 3D graphics stay on the first core's thread,
which owns the page's WebGL2 context; the other cores do everything else
in parallel. A parked core's thread sleeps.

Each core needs a thread of your computer for itself, and the page, the
graphics and the browser need about two more. That is why `auto` runs 4
cores from 8 threads and 2 from 6, and one core on a computer with 4
threads: there two cores were slower than one at every step
([measured](#measured), [ADR 0042](https://github.com/1vcian/Vetro/blob/main/docs/adr/0042-multi-core-guest.md)).

The phone saved in your browser is the same whatever the number of cores:
start it with another `cpus=` (or on a page that is not isolated) and it
comes back with that many cores running. A phone you saved before this
version, made with one or two cores, is still found and keeps that core
count until you [start over](snapshots-and-data.md#starting-over).

## Why more cores need a reload

Cores that run in parallel share the phone's memory between threads.
Browsers allow that only on a page that is **cross-origin isolated**: a
page that promises not to load anything from another site unless that site
agrees. The site cannot send the two headers that make a page isolated
(GitHub Pages serves it), so the app installs a small service worker that
adds them, and **reloads the page once**. This happens the first time you
open the page on a computer with at least 6 threads (where `auto` runs more
than one core), or with `cpus=` above 1; later visits are isolated from the
start.

An **embedded phone** (`embed=1` in a frame on another site, or the live
demo) cannot use those two headers: a frame is isolated by them only when
the page around it is isolated too, which ordinary sites are not. There the
service worker sends another header instead, Document-Isolation-Policy,
which isolates the phone's frame by itself, whatever the page around it
does. Desktop Chrome and Edge have it from version 137. The frame reloads
once on its first visit, before the phone starts; `&dip=0` in its address
turns this off.

If the page cannot become isolated, the phone runs one core and parks the
others. That happens:

- in an embedded phone in a browser without Document-Isolation-Policy
  (Chrome or Edge before 137, other browsers), or with `dip=0`: no reload
  there;
- in a browser or window without service workers (some private windows).

Measured in Chrome (2026-12-04): a phone frame on a page with no isolation
headers was isolated, with third-party cookies blocked and in an Incognito
window too. Edge was not run.

The phone that Vetro Connect runs on your computer never uses the service
worker: its cores are QEMU's.

## The JIT

The JIT is always on in the normal page. It translates the parts of the
phone's code that run often into WebAssembly modules, which the browser
compiles to your processor's own code; the rest is run by an interpreter.
On the small Linux guest's kernel boot it was 3.1 times faster than the
interpreter (1.52 s against 4.77 s, both in V8; Apple M2 Pro, Node,
2026-09-25, [progress log](https://github.com/1vcian/Vetro/blob/main/docs/progress/M4.md)).
A fresh tab starts with nothing compiled, so the first minutes are slower
than the next ones.

Two small files help it start sooner:

- **The JIT hint of a ready-made phone** (about 0.4 to 0.5 MB): a list of
  the code that was hot when the phone was made, published next to each
  ready-made phone. The page fetches it during the download and the first
  core compiles that code early; the other cores share what it compiles.
  Measured on the build VM with one core (Chrome, 2026-12-03, 3 + 3 first
  visits): five actions 73.4 s with it against 76.9 s without (medians),
  Settings 12.5 against 15.9 s. `?jithint=0` turns it off.
- **The hint of your saved phone**: when the page saves the phone, it
  keeps the list of hot code next to it, and seeds the JIT with it at the
  next restore. `?jithot=0` turns it off.

## Tips

- Keep the tab in the foreground: browsers slow down background tabs.
- Close other heavy tabs and programs: the tab needs close to 3 GiB of
  memory, and each core needs a free thread.
- The page picks the cores itself: 4 with 8 threads or more, 2 with 6 or
  7, otherwise 1. `?cpus=1` runs one core and leaves more of the computer free.
- The second opening of an app is faster than the first (its files are
  already there, and its code is compiled).
- Smaller screens are cheaper to draw: the light profiles are the
  defaults. `?graphics=full` brings back the system's animations, at the
  cost of more frames to draw.
- On an ARM64 computer, [Vetro Connect](where-it-runs.md#on-your-computer-with-vetro-connect)
  can run the same phone with the computer's hardware virtualization.

## Measured

Every number here was measured by the project, on the machine named; the
links lead to the decision records with the full method. "Build VM" is the
project's Linux build machine (8 threads, 64 GB, no GPU: headless Chrome
draws WebGL2 with its software renderer). Hosted runners are GitHub
Actions' Linux machines (4 threads). A desktop computer with a GPU may be
faster or slower.

**Cold boot to the home screen** (wall time, no ready-made phone):

| Where | 1 core | 2 cores | 4 cores |
|---|---|---|---|
| Build VM, Chrome 154, image fc198d7, 2026-12-03 ([ADR 0042](https://github.com/1vcian/Vetro/blob/main/docs/adr/0042-multi-core-guest.md)) | 1709 s, 1679 s | 1097 s, 1003 s, 993 s | 800 s, 816 s |
| Hosted runners, headless Chrome, 2026-12-03 ([ADR 0069](https://github.com/1vcian/Vetro/blob/main/docs/adr/0069-webgl-gpu-with-parallel-cores.md)) | 907 s, 937 s | 615 s, 584 s | not measured |

**From a ready-made phone**, the user's path: the app drawer, Settings,
Home, a catalog app opened, Home. Build VM, Chrome 154, the `light`
profile (one core with its JIT hint, two and four without), two runs each,
2026-12-03
([ADR 0042](https://github.com/1vcian/Vetro/blob/main/docs/adr/0042-multi-core-guest.md)):

| | 1 core | 2 cores | 4 cores |
|---|---|---|---|
| the five actions | 76-118 s | 46-49 s | 36-42 s |
| Settings, of those | 15.5-59.1 s | 11.0-11.9 s | 7.8-8.5 s |

**The same phone with cores parked**: a four-core phone with some of its
cores parked against a phone that only has that many, the same five
actions, build VM, Chrome 154, image fc198d7, two runs each, 2026-12-03
([ADR 0074](https://github.com/1vcian/Vetro/blob/main/docs/adr/0074-one-snapshot-cores-parked-with-hotplug.md)):

| Cores running | A phone with that many | The four-core phone, the others parked |
|---|---|---|
| 1 (one thread, as on a page that is not isolated) | 113.7, 117.3 s | 93.9, 92.5 s |
| 2 | 71.2, 73.1 s | 73.5, 67.3 s |
| 4 | 55.7 s (a second run, slow at every step, 135.0 s) | 54.1, 53.3 s |

**Two cores against one on a 4-thread computer**: hosted runners (4
threads, headless Chrome, WebGL drawn in software), the same build, the
user path of `tools/aosp/live-path.mjs`, two runs each, 2026-12-06
(nightly run 47601300546); this is why `auto` runs one core below 6
threads ([ADR 0042](https://github.com/1vcian/Vetro/blob/main/docs/adr/0042-multi-core-guest.md)):

| Step | 2 cores | 1 core |
|---|---|---|
| App drawer | 2.2, 2.4 s | 1.1, 1.1 s |
| Settings | 12.5, 13.5 s | 8.9, 8.7 s |
| Home key | 6.6, 7.2 s | 3.5, 4.0 s |
| Minesweeper installed | 26.4, 27.5 s | 17.7, 16.7 s |
| Minesweeper opened | 11.0, 17.0 s | 5.7, 6.3 s |
| Warm start | 5.2, 6.8 s | 3.5, 4.1 s |
| Cold start | 6.8, 8.0 s | 4.0, 4.6 s |

**Other steps**, one core:

| Step | Time | Where |
|---|---|---|
| Restore from the phone saved in the browser | 7.1-7.3 s | Build VM, Chrome, 3 runs, 2026-12-02 ([ADR 0066](https://github.com/1vcian/Vetro/blob/main/docs/adr/0066-image-native-code-armv8.0.md)) |
| adb ready after that restore | 24.3-27.0 s | same runs |
| A catalog app installed (first visit) | 9.7-11.9 s | Hosted runners, Chrome, 5 runs, 2026-12-03 ([ADR 0067](https://github.com/1vcian/Vetro/blob/main/docs/adr/0067-install-without-dex2oat.md)) |
| That app opened, press to settled | 6.3-8.5 s | same runs |

**Against the Android SDK emulator on the same computer** (an older image, before
most of the work above): on an M2 Pro Mac, Chrome with the Metal renderer,
one core, 2026-11-27, median of 5 launches
([progress log](https://github.com/1vcian/Vetro/blob/main/docs/progress/M4.md)):
Settings showed its content in 19.63 s in Vetro and in 1.91 s in the
Android SDK emulator with hardware virtualization (HVF); Minesweeper's
first screen in 8.64 s against 1.58 s.
