# FAQ

## Is this a real phone system?

Yes. Vetro runs an unmodified build of the Android Open Source Project 15
(API 35), compiled for 64-bit ARM, on an ARM processor that Vetro emulates
itself. Apps run their own code, instruction by instruction, as they would
on a device.

## Is it Android?

It is built from the Android Open Source Project, but Vetro is an
independent project, not affiliated with or endorsed by Google. It has no
Google apps and no Google Play Services; it ships microG, an open-source
replacement for the basics many apps expect.

## Can I install apps from Google Play?

Not from inside Vetro: there is no Play Store. You can browse and install
over 4,100 open-source apps from the built-in **F-Droid** catalog, or
install any APK file you have by dragging it onto the page. Apps that
require Play Integrity (or the original Play Services) will not work.

## Where does the phone run?

On your own computer, in the browser tab: your processor does all the
work, and no server runs anything for you. The same phone can also be
embedded in another site (it still runs on the visitor's computer), or run
by Vetro Connect on your computer with QEMU. See
[Where the phone runs](where-it-runs.md).

## Why is it slower than my phone?

Every instruction of the emulated processor is translated and executed by
your browser, in WebAssembly, on as many of the phone's four cores as your
computer can run in parallel (half its threads, at most four, including in
an embedded phone on Chrome/Edge 137+). Vetro favours doing
exactly what a real processor does over speed. Ready-made phones avoid the
slowest part (the boot), and the JIT keeps the rest usable. See
[Speed and cores](speed-and-cores.md) for the measured times, and
[Troubleshooting](troubleshooting.md#the-phone-is-slow) for tips.

## Can the phone use more cores?

Yes, by itself: the phone has four cores, and the page runs half your
computer's threads' worth of them (two from 6 threads, four from 8),
switching them on a few seconds after the phone appears. The first visit
reloads the page once to allow it. `?cpus=1`, `2` or `4` in the address
chooses. See
[One core or more](speed-and-cores.md#one-core-or-more).

## Why do apps say they are offline?

The phone is online only while Vetro Connect runs on your computer (see
[Internet for the phone](internet.md)), and then for web traffic only (HTTP
and HTTPS). Without it, in a session started offline (`?net=offline`, the
sinkhole), or for an app that needs other ports, the app cannot reach its
server.
See [Network inspector and timeline](network-and-timeline.md#what-the-phones-network-is).

## Can apps tell they are running in Vetro?

The analysis happens in the emulator, outside the phone, so nothing is
injected into the apps. The system itself does not pretend to be a
particular commercial phone, though: its model name is "Vetro", and an app
that looks for signs of an emulator can find some.

## Does anything I do get uploaded?

No: the phone, its files and the analysis stay in your browser. When the
phone is online, its own internet traffic goes through Vetro Connect, on
your own computer, to the sites it contacts (HTTPS stays encrypted end to
end, and Vetro Connect keeps only counters). See [Privacy](privacy.md).

## Where are my apps and files kept?

In your browser's private storage for the site, as part of the saved phone.
See [Snapshots and saved data](snapshots-and-data.md).

## I closed the tab: did I lose my work?

You keep everything up to the last snapshot. Vetro saves at the home screen
and after each app install; **Save state**, under **Tools**, saves at any
other moment.

## Can I use it on my phone or tablet?

Not yet: Vetro needs a desktop version of Chrome or Edge and several GB of
memory.

## Can I run two phones at once?

Not in the same browser profile: they would share the same saved data. Each
[device profile](device-profiles.md) keeps its own saved phone, so you can
switch between them.

## How do I start again from a clean phone?

Open **Tools** under the screen and click **Delete saved data** (twice, to
confirm), then reload the page. See
[Starting over](snapshots-and-data.md#starting-over).

## Can I use Vetro for commercial work?

Yes. Vetro is open source under the GNU AGPL-3.0: any use is free,
commercial included; if you distribute Vetro or let people use a
modified version over a network, you must offer them its source under the
same licence. For a closed product, ask the author for a commercial licence. The system image contains open-source
components under their own licences (the Linux kernel's sources, and those
of the other GPL and LGPL parts, are published with every image: for the
current one, 160cb2d, see its
[sources README](https://cdn.1vcian.me/aosp/android-15.0.0_r36-BP1A.250505.005.D1-160cb2d/sources/README)).

## How do I report a bug?

On [GitHub](https://github.com/1vcian/Vetro/issues). The
[troubleshooting page](troubleshooting.md#reporting-a-problem) lists what to
include.
