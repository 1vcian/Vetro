# Diagnostic report

Vetro sends nothing about your visit to anyone, so when something goes
wrong nobody knows unless you tell us. The diagnostic report collects what
the page knows about the problem, so you can paste it into a bug report.

## Getting it

- Click **Diagnostic report** at the bottom of the page. It is there whether
  the phone works or not: a browser Vetro cannot run in, a download that
  stopped, a phone that stopped.
- When the line at the top of the page shows an error, the same button is
  also next to it.

The report opens in a window that shows **all** of its text. Read it, then
click **Copy** or **Download** (a `.txt` file). The page does not send it:
you choose whether to paste it into
[an issue on GitHub](https://github.com/1vcian/Vetro/issues), and you can
delete any line before you do.

In an embedded phone (Vetro Live, or a phone on another website), the
button appears on the phone's screen when it shows an error, and the report
opens inside the phone's frame. The website around the phone does not get
the report. If that site does not let the frame use the clipboard, Copy
selects the text so you can copy it with the keyboard; Download works as
usual.

## What is in it

- The version of the page (the commit it was built from) and of the phone
  image, the device profile, and how many cores were chosen and used.
- The browser and computer facts that change how Vetro runs: the browser's
  name and version, the number of processor threads, the memory the browser
  reports, the graphics card's name, and whether cross-origin isolation,
  shared memory, private storage (OPFS), WebGL2 and WebGPU are available.
- What the page did: its state (running, hidden, stopped and why), how the
  previous visit ended, the download and restore times, the saves, the
  storage used, the speed counters of the emulator and of its JIT, the
  graphics mode and its error counts.
- The line at the top of the page, the last errors, and the page's own last
  status lines.

## What is never in it

- Anything from inside the phone: the screen, the console, what you typed,
  the clipboard, files, installed apps and their names, adb output, the
  phone's network traffic and the sites it reached.
- The part of the page address after `?` or `#`, and IP addresses.

Status lines that might name a file or an app of yours are left out (the
report says how many), and every remaining line is cleaned: addresses lose
their `?` part, IP addresses, app package names and phone file paths are
replaced with `[ip]`, `[package]` and `[guest path]`.

## For a drawing problem

Add a graphics capture too: **Tools**, **Capture graphics**
([Troubleshooting](troubleshooting.md#something-is-drawn-wrong)).
