# Speed and cores

This page is about the phone in the browser tab: why the first start is a
download, how many processor cores the phone gets, and how fast it is. For
the phone that Vetro Connect runs on your own computer, see
[Where the phone runs](where-it-runs.md).

Vetro emulates an ARM64 processor in WebAssembly. It is slower than a real
phone: the numbers at the end of this page say by how much, first on an M2
Pro Mac, then on the project's slower test machines.

## A ready-made phone, not a boot

Booting the phone system from nothing on the emulated processor took
between about 13 and 28 minutes on the project's slow test machines
([Measured](#slow-test-machines-no-gpu)), depending on the machine and the
number of cores; it has not been timed on a desktop Mac. So the site does not make you wait
for it. It publishes **ready-made phones**: snapshots of the whole machine
(memory, processor state, devices) taken at the home screen, after a boot
made in advance.

- **The first visit** downloads one of them, 708 MiB, once. Every
  piece is checked (SHA-256) before it is used, and a stopped download
  resumes where it stopped. Then the machine is restored and the home
  screen is there (15.0 and 15.4 s after Start on an M2 Pro Mac with a
  fast connection, [Measured](#measured)): the phone continues immediately from the moment the
  snapshot was taken. (Pass `?lazy=1` to try experimental on-demand RAM
  streaming: the phone shows sooner on a slow line, but its first actions
  do not come sooner; [measured](#a-first-visit-on-a-slower-line).)
- **Later visits** download nothing large. The phone resumes from the copy
  saved in your browser (7.0 and 7.5 s after Start on the same Mac), as you
  left it at the last save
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

For the current image (160cb2d), the site has these ready-made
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
system reads. On the project's slow test machines it took about 15
minutes with one core and 10 with two on GitHub's hosted runners, 28 and
17 minutes on the build VM
([Measured](#slow-test-machines-no-gpu)). The page says
so on its progress line. When the home screen is up the phone is saved,
and later visits resume it from there.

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
once its connection to the phone's system (adb) is up. On an M2 Pro Mac
(2026-12-10, `auto`, two runs of each visit) all four cores were running
14.6 and 15.1 s after Start on a first visit and 7.0 and 6.0 s after Start
on a later one. On the project's build VM the phone appeared 22 to 25 s after Start (the download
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
Since 2026-12-19 the guest's speed also rises with the cores in parallel
([The guest's speed](#the-guests-speed)); on those 4-thread hosts two
cores then ran one guest thread in 34 and 42.5 s against 61 and 51.5 s on
one core, and the user's path took the same time as before (medians,
[ADR 0103](https://github.com/1vcian/Vetro/blob/main/docs/adr/0103-guest-speed-with-the-cores-in-parallel.md)).
`auto` still runs one core there.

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

- **The JIT hint of a ready-made phone** (about 0.2 to 0.3 MB): a list of
  the code that was hot when the phone was made, published next to each
  ready-made phone. The page fetches it during the download and the first
  core compiles that code early; the other cores share what it compiles.
  Measured on the build VM with one core (Chrome, 2026-12-03, 3 + 3 first
  visits): five actions 73.4 s with it against 76.9 s without (medians),
  Settings 12.5 against 15.9 s. `?jithint=0` turns it off.
- **The hint of your saved phone**: when the page saves the phone, it
  keeps the list of hot code next to it, and seeds the JIT with it at the
  next restore. `?jithot=0` turns it off.

## The guest's speed

The phone's clock is the number of instructions its processor has run. At
speed 1 a core runs a nominal 100 MHz of the phone's own time; when your
computer can run more, the page raises the speed (2, 4, 8…) so the phone's
time keeps up, and lowers it when your computer falls behind. It decides
once a second ([ADR 0051](https://github.com/1vcian/Vetro/blob/main/docs/adr/0051-guest-cpu-speed.md)).
Since 2026-12-19 it does so with the cores in parallel too: before, every
page with more than one core ran at speed 1
([ADR 0103](https://github.com/1vcian/Vetro/blob/main/docs/adr/0103-guest-speed-with-the-cores-in-parallel.md)).
A change pauses the cores briefly (at most 10.8 ms measured for one
change). `?speed=<n>` fixes it ([Address options](url-parameters.md)).

While the phone is busy, its clock can run behind real time, down to about
0.43 of it: timers and timeouts inside the phone stay exact in the phone's
own time, but anything paced by time, such as an animation, takes longer to
watch.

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

Every number here was measured by the project, on the machine named; a
slower connection or a slower computer gives longer times.

### On an M2 Pro Mac

**First visits, 2026-12-19** (the latest set; the landing page quotes it).
An M2 Pro Mac (12 threads, 16 GB), the live site after its deploys of that
day, image 160cb2d, the default `tablet-light` profile, four cores running
(`auto`), headless Chrome, `tools/aosp/live-path.mjs --visit first`, two
first visits, the Mac's own connection
([progress log](https://github.com/1vcian/Vetro/blob/main/docs/progress/M10.md)):

| Step | First visit |
|---|---|
| Start to the home screen ready | 15.8, 16.2 s (the download 8.5, 9.3 s of it) |
| Start to the adb connection | 19.9, 21.5 s |
| App drawer: settled | 1.10, 1.06 s |
| Settings, tapped on its drawer icon: first change, settled | 5.6, 4.3 s; 8.8, 7.5 s |
| Minesweeper installed from the catalog | 6.7, 7.1 s |
| Minesweeper opened just after the install: settled | 3.5, 3.3 s |
| Minesweeper started again (warm, and after `am force-stop`): settled | 2.35, 2.30 s; 2.18, 2.25 s |

Later visits were not timed that day. **Later visits and an earlier set,
2026-12-10:** the same Mac, Chrome 158 with WebGL2, two runs of a first
visit and two of a later one. The download of the ready-made phone (708 MiB)
took 8.0 and 8.2 s, about 700 Mbit/s.

| Step | First visit | Later visit |
|---|---|---|
| Start to the home screen ready | 15.0, 15.4 s (the download 8.0, 8.2 s of it) | 7.5, 7.0 s |
| Start to the adb connection (needed to install apps) | 19.5, 20.1 s | 10.6, 10.1 s |
| App drawer: first change | 0.77, 0.63 s | 0.48, 0.51 s |
| App drawer: settled | 1.12, 1.18 s | 1.11, 1.16 s |
| Settings started by intent (`am start`): first change | 3.1, 3.2 s | 2.4, 2.6 s |
| Settings started by intent: settled | 5.3, 5.7 s | 4.4, 4.7 s |
| Minesweeper installed from the catalog | 8.1, 9.3 s | (already installed) |
| Minesweeper opened: first change | 3.4, 5.5 s (just after the install) | 2.0, 2.0 s |
| Minesweeper opened: settled | 3.5, 5.9 s (just after the install) | 2.2, 2.4 s |
| Minesweeper after `am force-stop`: settled | 2.24, 2.00 s | 2.24, 1.95 s |
| The five actions (drawer, Settings, Home, Minesweeper, Home), settled, summed | 12.7, 15.8 s | 11.2, 11.2 s |

In these runs the tool's tap on Settings' icon in the app drawer missed:
it tapped where an older profile's drawer had the icon, beside the
tablet's drawer (found on 2026-12-18,
[progress log](https://github.com/1vcian/Vetro/blob/main/docs/progress/M4.md)).
So the tool started Settings by intent: the Settings rows are that intent,
not a tap. An earlier run of
the same tool on the same Mac (2026-12-09, one first and one later visit)
was consistent: ready in 16.3 s (download 8.7 s) and 7.5 s, the drawer
settled in 1.0 and 1.2 s, Settings 2.9 / 5.3 s and 2.6 / 4.9 s (first
change / settled), the install 8.3 s.

**The first minute of a first visit.** The steps above come a minute or
more after the phone appears. On a first visit the phone's disk is not in
the browser yet: what the first actions need is read from the network one
piece after another, and that wait, not the line's speed, is what made
them slow. On a line of 40 Mbit/s or more the page now fetches those
pieces in the background right after the phone appears (about 160 to 240
MiB more on a first visit); on a slower line, or when the browser asks to
save data, it does not.
Measured on the same Mac with it, first visits on 2026-12-18 (runs without
it in brackets):

- the demo page's Minesweeper, 3 s after the phone appeared: 10.0 and
  13.4 s (16.8 and 20.8 s); 30 s after: 3.8 s (12.4 s); a later visit:
  9.8 and 11.2 s;
- the tablet and the phone, tapping at once: the app drawer settled in 1.9
  and 1.6 s (2.8 to 3.1 s); an app tapped in the drawer first answered in
  8.7 and 5.5 s (10.9 and 10.1 s); Minesweeper installed from the Apps
  panel in 20.2 and 21.4 s (24.0 and 27.4 s) and opened in 5.6 s (6.0 and
  10.7 s).

On the live site after the deploy, on 2026-12-19 (two first visits of the
demo page, the same Mac): the phone showed 12.2 and 12.9 s after the page
opened, and Minesweeper, 3 s later, opened in 12.0 and 10.6 s, of which
0.4 and 0.5 s waiting for the disk
([progress log](https://github.com/1vcian/Vetro/blob/main/docs/progress/M10.md)).

What remains in those first seconds is the phone still settling after its
start, the same on later visits. The extra download is the part of the
disk these actions read; on a metered line it is that much more data
([ADR 0090](https://github.com/1vcian/Vetro/blob/main/docs/adr/0090-first-half-minute-of-a-first-visit.md)).

**Against the Android SDK emulator.** On an M2 Pro Mac on 2026-11-27
([progress log](https://github.com/1vcian/Vetro/blob/main/docs/progress/M4.md)),
the Android SDK emulator, which needs installing and runs the guest with
the Mac's hardware virtualization (HVF), showed Minesweeper's first screen
after a force-stop in 1.58 s and Settings' content in 1.91 s (medians of
5). Vetro's closest figures above are Minesweeper after `am force-stop`,
1.95 to 2.24 s, and Settings by intent, 4.4 to 5.7 s settled; there
Settings was force-stopped first, here it was not, and the criteria differ
(a thumbnail match there, the screen settled here), so the comparison is
approximate. The emulator was not measured again on 2026-12-10.

### Measured on 2026-12-19

**The guest processor, cores in parallel.** The M2 Pro Mac above, four cores
online, a guest shell loop of 300 000 iterations (`live-path.mjs
--cpu-bench 300000`): one guest thread took 92.0 and 91.4 s at speed 1 (the
live site before the change) against 29.8 and 30.0 s with the automatic
speed, which rose to 4; two threads at once 93.6 and 96.6 s against 34.5
and 31.8 s. Settings and Minesweeper opened in the same time with both
builds (7.4 and 8.6 s, 3.3 and 3.5 s): those actions are mostly the JIT
compiling and the phone's own timers
([ADR 0103](https://github.com/1vcian/Vetro/blob/main/docs/adr/0103-guest-speed-with-the-cores-in-parallel.md)).

**An hour of use.** GitHub's 4-thread Linux runners, 80 minutes of ordinary
use per run (the drawer, Settings, apps opened, installed and uninstalled,
idle minutes). With two of the four cores online, what `auto` gives a
computer with 6 or 7 threads, Chrome's page process reached its 8 GiB data
limit on Linux and crashed after 20 to 41 minutes in 5 of 6 runs: the code
the running cores compiled was also sent to the parked cores, which never
read it. They are now sent nothing: no crash in 10 runs, the page's memory
flat over the last 30 minutes, at most 5948 to 6504 MiB; with one core and
with four, at most 5670 and 6269 MiB. Chrome on Windows and macOS, which do
not have that limit, was not measured
([ADR 0104](https://github.com/1vcian/Vetro/blob/main/docs/adr/0104-renderer-memory-over-an-hour.md)).

#### A first visit on a slower line

GitHub's runners (4 threads, WebGL2 drawn in software, so slower than a
desktop computer), one line shaped for the page and all its Workers, three
first visits per case, medians, seconds from the page opening
([ADR 0105](https://github.com/1vcian/Vetro/blob/main/docs/adr/0105-lazy-restore-as-the-default.md),
runs 50531158510 and 50537472643):

| Line, page | Phone on screen | adb ready | First action settled |
|---|---|---|---|
| 50 Mbit/s, demo phone (Minesweeper 3 s after the phone shows) | 126.8 | 134.7 | 169.0 |
| 50 Mbit/s, tablet (app drawer 2 s after the phone shows) | 131.5 | 150.9 | 134.1 |
| 20 Mbit/s, demo phone | 312.4 | 319.7 | 386.2 |

With `?lazy=1` the phone shows after the first 87 to 102 MiB: 22 s at 50
Mbit/s, 52 s at 20. But the restored phone touches 55 to 65% of its memory
within its first 2 to 5 seconds, so the first app came no sooner (170
against 169 s at 50 Mbit/s, 374 against 386 s at 20), an app tapped right
after the phone showed did not open within 60 to 90 s at 50 Mbit/s, and on
a fast line the tablet's drawer took 16 to 61 s against 2 to 7 s. That is
why the whole download stays the default.

### Slow test machines (no GPU)

These are much slower than a desktop computer. The cold boot below has
been timed only on these machines, not on a desktop Mac; visitors never
cold-boot: they restore a ready-made phone. "Build VM" is the
project's Linux build machine (8 threads, 64 GB, no GPU: headless Chrome
draws WebGL2 with its software renderer). Hosted runners are GitHub
Actions' Linux machines (4 threads, no GPU). The links lead to the
decision records with the full method.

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

**An older measurement on an M2 Pro Mac**, before most of the work above
(an older image, one core, Chrome with the Metal renderer, 2026-11-27,
median of 5 launches after a force-stop,
[progress log](https://github.com/1vcian/Vetro/blob/main/docs/progress/M4.md)):
Settings showed its content in 19.63 s and Minesweeper's first screen in
8.64 s.
