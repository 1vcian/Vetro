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
  screen is there: the phone continues from the moment the snapshot was
  taken.
- **Later visits** download nothing large. The phone resumes from the copy
  saved in your browser, in seconds, as you left it at the last save
  ([Snapshots and saved data](snapshots-and-data.md)).
- The phone's disk is never downloaded as a whole: the pieces the system
  reads arrive when it needs them, and are kept. That is why the first
  opening of an app is slower than the next ones.

A ready-made phone fits one exact combination of system image,
[device profile](device-profiles.md), number of cores, graphics (WebGL2)
and Vetro's snapshot format: it keeps working across Vetro versions until
one of those changes. The page looks for the one that fits its own
combination.

## Which ready-made phones exist

For the current image (fc198d7), the site has these ready-made phones (the
[Downloads page](downloads.md) lists them with their checksums):

| Profile | 1 core | 2 cores | 4 cores |
|---|---|---|---|
| `light` (the default, 960 x 600) | yes | yes | yes |
| `phone-light` (540 x 960, embedded phones) | yes | yes | no |
| `default` (1280 x 800) | yes | no | no |
| The demo phone (`phone-light` with Minesweeper and Flowit running, `demo=1`) | yes | no | no |

With any other combination there is nothing to download, and the first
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
demo apps on another profile or core count: the plain ready-made phone for
that profile and core count, if one exists, with the app installed.

## One core or more

The phone gets **one core** unless the address asks for more:

| Address | Cores |
|---|---|
| (nothing) | 1 |
| `?cpus=2` | 2 |
| `?cpus=4` | 4 |
| `?cpus=auto` | 4 with 8 threads or more on this computer, 2 with 4 to 7, otherwise 1 |

With more than one, each core runs on its own thread (a Web Worker), in
parallel with the others. The code that the JIT compiles on one core is
shared with the others, so each piece of the phone's code is compiled once,
not once per core. The phone's 3D graphics stay on the first core's thread,
which owns the page's WebGL2 context; the other cores do everything else
in parallel.

Each core needs a thread of your computer for itself, and the browser needs
about one more for compiling the JIT's code. That is why `auto` takes at most
half the threads ([ADR 0042](https://github.com/1vcian/Vetro/blob/main/docs/adr/0042-multi-core-guest.md)).

The phone saved in your browser belongs to its core count: starting with
another count looks for another ready-made phone, and your saved phone
comes back when you return to the count it was made with.

## Why more cores need a reload

Cores that run in parallel share the phone's memory between threads.
Browsers allow that only on a page that is **cross-origin isolated**: a
page that promises not to load anything from another site unless that site
agrees. The site cannot send the two headers that make a page isolated
(GitHub Pages serves it), so the app installs a small service worker that
adds them, and **reloads the page once**. This happens the first time you
open the page with `cpus=` set to anything other than 1 (`auto` included);
later visits are isolated from the start.

If the page cannot become isolated, the phone starts with one core and the
status line says so ("2 cores need cross-origin isolation …: starting with
one"). That happens:

- in an embedded phone (`embed=1`): a frame can only be isolated when the
  page around it is isolated too and allows it, which ordinary sites are
  not;
- in a browser or window without service workers (some private windows).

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
  one-core ready-made phone. The page fetches it during the download and
  compiles that code early. Measured on the build VM (Chrome, 2026-12-03,
  3 + 3 first visits): five actions 73.4 s with it against 76.9 s without
  (medians), Settings 12.5 against 15.9 s. There is none for more cores.
  `?jithint=0` turns it off.
- **The hint of your saved phone**: when the page saves the phone, it
  keeps the list of hot code next to it, and seeds the JIT with it at the
  next restore. `?jithot=0` turns it off.

## Tips

- Keep the tab in the foreground: browsers slow down background tabs.
- Close other heavy tabs and programs: the tab needs close to 3 GiB of
  memory, and each core needs a free thread.
- With 4 threads or more, try `?cpus=2`; with 8 or more, `?cpus=4` (or
  `?cpus=auto`). The `light` profile has ready-made phones for all three.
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
