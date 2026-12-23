# Troubleshooting

The progress line at the top of the page, next to "Vetro", always says
what the machine is doing, and shows errors. The console, under **Tools**,
shows the system's own log; the full setup form (`app/?advanced=1`) also
shows a detailed status line. Start from those.

## Browser support

| Browser | Status |
|---|---|
| Google Chrome, desktop | supported (CI's browser tests run in Chrome) |
| Microsoft Edge, desktop | supported (Chrome's engine; not run by CI's tests) |
| Other Chromium-based browsers (Brave, Opera, Vivaldi) | usually work; not tested |
| Firefox, desktop | runs: Firefox 161 passed every phase of an on-demand run on GitHub's Linux runners, the ready-made phone included, at Chrome's speed on the same runner type (2026-12-19, [ADR 0101](https://github.com/1vcian/Vetro/blob/main/docs/adr/0101-firefox-and-safari-runs.md)); measured on demand, not on every change; the page shows no notice. An embedded phone runs one core there (by design: the frame isolates itself only in Chromium 137 and later; not measured) (with Vetro Connect: not tested) |
| Safari, desktop | Safari 27.2 restored the phone and reached the launcher in the same runs, but on GitHub's virtual Macs its screen stayed black (on a real Mac, Safari 26.5 drew the phone on 2026-12-10; Safari 27 on a real Mac not yet tried); on the site it runs one core, because it does not honour the isolation the service worker asks for; the page shows a notice (with Vetro Connect: not tested) |
| Any browser on iPhone or iPad | not supported in the tab (with Vetro Connect: not tested) |
| Browsers on Android phones and tablets | not supported in the tab (with Vetro Connect: not tested) |

Use a recent version: running the emulator in the browser tab needs WebAssembly
with SIMD and tail calls, Web Workers and the Origin Private File System, all
present in current desktop Chrome and Edge, the browsers Vetro is made
for; CI's browser tests run in Chrome. Current desktop Firefox and Safari
have them too (each one checked in the runs above); those two are measured
on demand, not on every change, so expect rough edges. With [Vetro Connect](internet.md#run-android-on-this-computer)
running Android locally on a computer (QEMU), the browser only displays the
screen, so other browsers may work for that, but Firefox, Safari and mobile
browsers have not been tested with it. The page offers Connect's local
`http://127.0.0.1:<port>/machine/app/#<key>` address for browsers, such as
Safari, that block the site's requests to this computer. A browser on
another device (a phone, a tablet) reaches Connect only through a tunnel to
the computer that runs it ([A computer without a screen](internet.md#a-computer-without-a-screen)). When something is missing in the browser tab
the page shows a notice above the screen: **This browser cannot run Vetro** (the
phone is not started) or **This browser may not run Vetro well** (a desktop
browser other than Chrome, Edge or Firefox, such as Safari, where the notice
says: "Vetro is made for desktop Chrome and Edge, and also runs in Firefox.
If it does not start or is very slow in this browser, you can try Vetro
Connect on your computer."; or less memory than the phone needs: the phone
starts anyway). On a phone or tablet the page asks first, **Vetro needs
desktop Chrome or Edge**: nothing large is downloaded until you press
**Download and continue**.

Private (incognito) windows are not recommended: browsers give them much
less storage, which may not fit the saved phone, and they forget everything
when closed, so every visit downloads the ready-made snapshot again.

## Memory

The phone has 2 GiB of RAM of its own (1.5 GiB with the Small phone
profile), and the tab needs close to 3 GiB in total while it runs.

- **"Aw, Snap!" or "Out of memory"**: the browser stopped the tab. Close
  other tabs and programs, then reload. A computer with 8 GB of memory is
  the practical minimum; 16 GB is comfortable.
- The browser keeps a single tab below 4 GiB of WebAssembly memory, so the
  phone's RAM cannot go above 3 GiB.
- Run only one Vetro tab at a time: two phones would need twice the memory
  and share the same saved data, so a second tab of the site does not start
  a phone. It says **"Vetro is open in another tab or window of this site,
  or still closing there. This page starts by itself once that one is
  closed."** and starts by itself when the first tab is closed.
- **The phone's storage counts against the same 4 GiB.** Everything the
  phone writes to its storage (installed apps, downloads, files you drop on
  it) is kept in the tab's memory, and space the phone frees is not given
  back to the tab. After the ready-made phone there is room for about
  1.6 GB of new data in all: for example one very large app (an app of
  360 MB takes about 700 MB once installed) and about 1 GB of files.
  Writing over files you deleted reuses their room. Close to the limit the
  page says "This phone is close to what this page can hold"; at the limit
  the phone stops before the write that does not fit, and reloading the
  page resumes it from the last save. To start again with all the room,
  see [Starting over](snapshots-and-data.md#starting-over).
- **After a reload the page may wait for the page before it**: first for
  the saved phone's files (up to 15 seconds), then for the memory (up to 20
  seconds). The status line says which. Each normally takes three seconds
  at most. If the memory does not come back, the page says that the
  browser "has not given back the memory of the page before this one yet":
  reload once more, or close the tab and open Vetro in a new one; your saved
  phone is kept. Reloading a nearly
  full phone several times in a row with more than one core can leave the
  tab without an answer: close the tab and open Vetro in a new one.

## Storage

The saved phone takes about 1 GB, and the disk pieces grow as you use it.

- **"QuotaExceededError"** or a save that fails: the browser refused more
  storage. Free some disk space. Chrome gives a site a share of the free
  space on the disk, so a nearly full disk leaves Vetro very little.
- To reclaim the space, see
  [Starting over](snapshots-and-data.md#starting-over).

## The first start is slow, or stops

- The download of the ready-made snapshot shows its progress on the line
  at the top. If it stops ("The download stopped"), reload the page: it
  resumes where it stopped, and pieces already checked are not downloaded
  again.
- **"Nothing arrived for 30 s: trying again"** on that line means the
  connection went quiet: the page asks again by itself, from the last piece
  it checked, up to seven times. If every attempt stays quiet it stops with
  "The download stopped (nothing arrived for 30 s, 7 times in a row)": check
  the connection, then reload the page.
- **"There is no ready-made phone for this version of Vetro yet"** means
  the site has no ready-made phone for this exact combination of Vetro
  version, system image and device profile, so the phone boots from
  scratch (about 15 minutes with one core, about 10 with two, on GitHub's hosted test runners, without a GPU). It happens
  right after a new version is published, before its ready-made phones are
  uploaded. **"There is no ready-made phone for the … device profile"**
  means the profile has none (a profile of your own, or one without; the
  table is in
  [Which ready-made phones exist](speed-and-cores.md#which-ready-made-phones-exist)).
  The number of cores never matters. Leaving it to finish is fine: the next
  start is fast.
- **"Waiting for the network"** under the progress line means the phone
  needs a part of its disk that has not arrived and the connection is gone:
  the phone is paused (its clock stopped, so the system sees no error) and
  goes on by itself when the connection is back; reloading the page resumes
  it from its last save.
- A cold boot shows each phase under **Tools**. Long pauses in
  "system_server" and before the home screen are normal on an emulated
  processor.

## The phone is slow

Vetro emulates an ARM processor instruction by instruction, in WebAssembly;
it is much slower than a real phone. The phone has four emulated cores;
how many run depends on your computer and the page. [Speed and cores](speed-and-cores.md) explains why and
shows the measured times.

- The JIT is always on in the normal page (only the developer form,
  `?advanced=1`, can turn it off): it translates the phone's code into
  WebAssembly ([The JIT](speed-and-cores.md#the-jit)).
- On a computer with 6 or 7 threads the page runs two of the phone's
  cores in parallel (four with 8 threads or more), a few seconds after
  the phone appears; it reloads once on the first visit for that. With
  fewer threads, in an embedded phone in a browser older than Chrome or
  Edge 137, or where the page cannot be cross-origin isolated (some
  private windows), one core runs. The status
  line says how many are online
  ([One core or more](speed-and-cores.md#one-core-or-more)).
- Keep the tab in the foreground: browsers slow down background tabs.
- The first time an app opens, its files are still arriving: the second
  time is faster.
- Smaller screens are cheaper to draw: the default tablet profile
  (`tablet-light`) draws 960 x 600 (see [Device profiles](device-profiles.md)).
- Window, transition and app animations are off by default; `?graphics=full` in the address (or **full animations and
  blurs** in the setup form, `?advanced=1`) brings the system's own back,
  at the cost of more frames to draw.

## The screen stays black

- During a cold boot the screen stays off until the graphics start; the
  boot phases under **Tools** say which phase the system is in.
- After a restore the screen may show "Vetro is starting…" for a while:
  the system is finishing its start-up.
- Click the screen and press a key: if the display went to sleep, it wakes
  up. The **Power** button turns it on too.

## Something is drawn wrong

Missing pieces, wrong colors, garbage or a frozen picture while the phone
still answers are graphics bugs. With the browser's GPU (`gpu=webgl`, the
default) the page watches for them:

- **Tools** shows "GL errors" when the browser's WebGL refused a drawing
  command, with the command's name (for example `GL errors: 1 kind
  (DrawElements INVALID_OPERATION)`). The status line says so the first
  time, and the browser console has a `vetro-gl:` line with the details.
- After the first such error the page records the graphics by itself: a
  **Download error capture** button appears under **Tools**.
- Whenever the picture looks wrong, even with no error, press **Capture
  graphics** under **Tools** while the problem is on screen. The page
  records the next few frames (up to 3 seconds; touching the screen so the
  phone redraws helps) and downloads a `vetro-gl-….vglcap.gz` file.

Attach the file to the issue. It holds the GPU's contents at that moment
(the screen, app windows, images and text drawn on them), the drawing
commands of those frames, the browser's GPU name and limits, the errors
seen, and the page's address and profile: whatever was on screen can be
seen in it, so capture a screen without private information. Developers
replay it with `node tests/web/gl.mjs --recording=FILE` (ADR 0071).

To check whether the browser's GPU is the cause, start once with
`?gpu=swiftshader` in the address (the phone draws in the guest instead;
the first start is a cold boot).

## Keys or clicks do nothing

- A white ripple shows where you touched: the press arrived. The phone can
  take a few seconds to redraw, especially right after a start, while the
  system is still busy.
- While the machine saves its state (a note at the bottom of the screen
  says so) the phone is stopped; your touch is handled when it is done. The
  automatic save after an install waits until you stop touching the screen
  for a few seconds.
- Click the screen first, so it has the keyboard (a coloured outline shows
  it).
- During a replay, your inputs are ignored on purpose: wait for the replay
  to end.
- Characters come out wrong: the phone uses a US English keyboard layout and
  reads the position of the keys, not the characters of your layout (see
  [Using the phone](using-the-phone.md#keyboard)).

## Installing an APK fails

The error from the installer is shown under the drop box. The usual ones:

- `INSTALL_FAILED_NO_MATCHING_ABIS`: the app has only 32-bit native code;
  the phone is 64-bit only.
- `INSTALL_FAILED_OLDER_SDK`: the app needs a newer system than Android 15
  (API 35).
- **waiting for adbd**: the system has not finished starting; the install
  begins by itself when adb connects.

## Clearing data

- **Start over with the saved phone**: **Delete saved data** under
  **Tools**, then reload ([details](snapshots-and-data.md#starting-over)).
- **Remove everything**: clear the site's data in the browser settings.
- If the page itself seems stuck after an update, reload it while holding
  Shift, so the browser fetches the new version of the app.

## Reporting a problem

Click **Diagnostic report** at the bottom of the page (or next to the error
at the top), read it, copy it, and paste it into an issue on
[GitHub](https://github.com/1vcian/Vetro/issues) with a few words on what
you did and what happened. The report holds the browser, the device profile,
the progress line, the page's state and errors, and nothing from inside the
phone ([Diagnostic report](diagnostic-report.md)). For a drawing problem,
add a graphics capture (see
[Something is drawn wrong](#something-is-drawn-wrong)).
