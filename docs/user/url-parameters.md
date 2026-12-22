# Address options

The phone page (`app/`) needs no options: opened as it is, it starts the
phone with the defaults. Everything below is optional and goes after `?` in
the address, joined with `&`, for example
`app/?profile=tablet&gpu=swiftshader`. Every option also works with
`advanced=1` (the full setup form), where it fills the form's fields.

## For everyone

| Option | What it does |
|---|---|
| `profile=<id>` | The device profile: `tablet-light` (default), `phone-light`, `light`, `default`, `phone`, `small-phone`, `tablet` ([Device profiles](device-profiles.md)); an embedded phone uses `phone-light` unless one is named. |
| `profile=<url>` | A device profile from a JSON file at that address (relative or absolute; another site must allow it with CORS). It is checked exactly like a file chosen in the form. |
| `app=<id>` | Installs that catalog app if needed and opens it once the phone is ready. With a ready-made phone that already has it (the demo apps), it is only brought to the front. |
| `demo=1` | The shared demo phone (Minesweeper and Flowit installed and running) instead of the plain one; without `app=` it shows the home screen, with both apps behind it. It is saved as the same phone as `app=minesweeper` and `app=flowit`. |
| `form=phone`, `form=tablet` | A shorthand for the two everyday profiles: `phone` is `phone-light`, `tablet` the default `tablet-light`. `profile=` wins if both are given. |
| `embed=1` | Shows only the phone's screen, filling the page: for an iframe on another site ([Put a live phone on your site](embedding.md)). |
| `confirmed=1` | On a phone or tablet: starts without asking first, for an embedding page that has asked already ([Put a live phone on your site](embedding.md)). No effect on a desktop. |
| `gateway=<url>` | Real internet through that network gateway instead of looking for Vetro Connect on this computer ([Internet for the phone](internet.md)). |
| `net=offline` | No internet: the phone's traffic stays inside the browser (useful for analysis). |
| `gpu=swiftshader` | Draws the phone's graphics in the guest (slower) instead of with the browser's GPU (`gpu=webgl`, the default); its first start is a cold boot. |
| `graphics=full` | Android's own animations and blurs (slower to draw); light graphics are the default. |
| `cold=1` | Boots the system from scratch instead of from a ready-made snapshot (about 15 minutes with one core, about 10 with two, on GitHub's hosted test runners, without a GPU; [Speed and cores](speed-and-cores.md#a-ready-made-phone-not-a-boot)). |
| `lazy=1` | Experimental: streams only the head of the ready-made snapshot (87 to 102 MiB) to reach the home screen faster, paging the rest of RAM in on demand and in the background, first the pieces the phone's first minutes touch, in an order shipped with the site (ADR 0078, ADR 0105). By default the whole ~0.7 GB snapshot is downloaded once upfront: on a slow line lazy restore shows the phone sooner but its first actions come no sooner ([measured](speed-and-cores.md#a-first-visit-on-a-slower-line)). A page that is not cross-origin isolated ignores it and downloads the whole phone. `lazyorder=0` leaves the shipped order out (measurements). |
| `snapshot=0` | Doesn't resume from the snapshot saved in this browser. |
| `persist=0` | The phone's writes are not kept for the next visit. |
| `cpus=<n>`, `cpus=auto` | How many of the phone's four cores run: `1`, `2` or `4`, or `auto` (the default): 4 with 8 or more threads on this computer, 2 with 6 or 7, otherwise 1. More than one runs only on a cross-origin isolated page (the page reloads once to become one; an embedded phone too, in Chrome and Edge 137 and later). Every count uses the same ready-made and saved phone: the page switches the extra cores on or off a few seconds after the phone appears ([Speed and cores](speed-and-cores.md#one-core-or-more)). |
| `ram=<MiB>` | The phone's memory, overriding the profile's. |
| `audio=0` | No sound device in the phone (on by default with the current image; `audio=1` turns it on for an older one). The ready-made phones have it, so without it the first start is a cold boot. |
| `rotate=0` | The page does not turn with the phone's screen: it always shows the physical screen (an upright-only app on the landscape profile is shown sideways). By default the page follows the screen's rotation ([When an app turns the screen](using-the-phone.md#when-an-app-turns-the-screen)). |

## For developers

| Option | What it does |
|---|---|
| `advanced=1` | The full setup form, every option visible; the machine starts only with `autostart=1` too. |
| `os=linux` | The small Linux test system instead of the phone. With it: `kernel=`, `initrd=`, `disk=` (addresses), `cmdline=` (kernel command line), `pointer=tablet` or `multitouch`. |
| `manifest=<url>` | Another system image (its `manifest.json`). |
| `prebuilt=<url>` | Another folder of ready-made snapshots. |
| `catalog=<url>` | Another app catalog. |
| `files=<a,b>` | The folders the file manager shows first; `nofiles=1` turns the file manager off. |
| `threads=1` | The shared-memory engine even with one core (needs a cross-origin isolated page). |
| `dip=0` | In an embedded phone: no Document-Isolation-Policy, so no reload on the first visit and one core, as before Vetro used it ([Speed and cores](speed-and-cores.md#why-more-cores-need-a-reload)). |
| `webgpu=1` | Draws the screen with WebGPU instead of a 2D canvas, if the browser has it. |
| `pace=<x>` | For testing: guest time against the real clock, in guest seconds per real second (default 1). Below 1 a slow computer is paced like a fast one: `pace=0.1` reproduced on the build VM the install freeze of 2026-12-04 that the live site showed on a fast Mac (ADR 0042, amendment of 2026-12-04). The phone runs that much slower. |
| `rotate=log`, `rotate=watch` | Learns the screen's rotation another way than the default helper program (`rotate=turn`): from the system's own log (`log`, also `rotate=1`), or from an older helper program that costs the phone more when it starts (`watch`). Both turn the page as soon as the rotation is reported, before the turned frame is drawn (ADR 0081). |
| `gldiag=0`, `gldiag=ops` | Graphics diagnostics (ADR 0071, on by default with `gpu=webgl`): `0` turns off the GL error checks, the ring of recent drawing commands and the capture after the first error; `ops` checks after every command instead of once per batch (slow: names every failing command at once). |

## For measurements only

These change how the engine runs, to measure it (`tools/aosp/live-path.mjs`
and the ADRs named). They are not meant for normal use and may be removed.

| Option | What it does |
|---|---|
| `speed=<n>` | A fixed guest CPU speed (1 = the reference 100 MHz) instead of the automatic one (ADR 0051). |
| `jitthreshold=<n>`, `jitbatch=<n>`, `jitbudget=<MiB>` | When a block is compiled, blocks per module, memory for compiled code (ADR 0041). |
| `jitprofile=1`, `jitcount=1` | Extra counters in the page's statistics (ADR 0049). |
| `hotplug=0` | The machine with exactly the cores `cpus` asks for, as before ADR 0074, instead of the four-core phone with cores parked (another ready-made and saved phone; measurements). |
| `cputurns=1` | With `cpus=<n>` above 1: the cores in turns on one thread with the engine without threads, as on a page that is not cross-origin isolated (ADR 0042). |
| `jithot=0` | Turns off the saved hot-code hint (ADR 0063). |
| `jithint=0` | Does not fetch the hot-code hint published next to a ready-made snapshot (ADR 0064). |
| `installdexopt=guest`, `installdexopt=<filter>` | ART's compiler filter for app installs: the guest's own default, or another filter, instead of skipping dex2oat (ADR 0067). |
