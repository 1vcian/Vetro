# Vetro user guide

Vetro is a complete arm64 phone system that runs inside a browser tab. It
boots Vetro's own build of the Android Open Source Project (AOSP 15, with
microG instead of Google services) on an emulated ARM64 processor, and runs
real apps on it. You can also look at what
those apps do: their memory and their network traffic, from outside the
phone; the files they write, through a small Vetro service in the system
image; and, with the Linux demo, a recording you can replay instruction by
instruction.

By default the whole machine runs on your own computer, in your browser,
and what it saves stays in your browser's private storage: nothing needs to
be installed, and nothing runs on a server. Two other ways exist: the
same phone embedded in any web page, and the same phone run by Vetro
Connect, a small program on your computer
([Where the phone runs](where-it-runs.md)).

> Vetro is an independent project. It is not affiliated with or endorsed by
> Google. Android is a trademark of Google LLC. The Android robot is
> reproduced or modified from work created and shared by Google and used
> according to terms described in the Creative Commons 3.0 Attribution
> License.

## Start here

1. [Getting started](getting-started.md): open the site, what the first
   visit downloads, and why later visits are fast.
2. [Where the phone runs](where-it-runs.md): in the browser tab, on your
   computer with Vetro Connect, or embedded in a site; who does the
   computing in each, and how to choose.
3. [Speed and cores](speed-and-cores.md): ready-made phones, one core or
   more (`cpus=`), the JIT, and measured times.
4. [Using the phone](using-the-phone.md): touch, keyboard, sound and the
   hardware buttons, screen rotation, installing apps from the catalog or
   an APK by drag and drop, and the adb line.
   [Copy, paste and files](clipboard-and-files.md): text between your
   computer and the phone, and any file dropped onto it.
5. [Internet for the phone](internet.md): Vetro Connect, the small program
   on your own computer that puts the phone online, and can also run the
   phone itself.
6. [Put a live phone on your site](embedding.md): an iframe that shows one
   app in a real phone, for your visitors (**Vetro Live**).
7. [Downloads](downloads.md): Vetro Connect, the phone image, its
   ready-made phones and their sources, with checksums.

## Looking inside

- [Memory scanner and VM pause](memory-scanner.md): freeze the entire phone at any instruction, search and refine any process's RAM out-of-band, edit or freeze values live, and inspect hex dumps.
- [Network inspector and timeline](network-and-timeline.md): the requests
  apps make, and which of your actions caused them.
- [HTTPS in clear](https.md): the apps' HTTPS decrypted from outside, with
  nothing installed in the phone, and a capture Wireshark decrypts.
- [File manager](file-manager.md): browse, view and edit the files in the
  guest while it runs (including `/data/data`, SQLite and SharedPreferences),
  through a small Vetro service in the system image, not from outside.
- [Record and replay](record-and-replay.md): record a session, replay it
  exactly, and jump back to any instruction (with the Linux demo; not yet
  with the Android phone).

## Your data and your machine

- [Snapshots and saved data](snapshots-and-data.md): what is saved, when,
  and how to start over.
- [Keep your phone in a file](export-and-import.md): export the saved
  phone and import it in another browser or on another computer.
- [Device profiles](device-profiles.md): phone, small phone or tablet:
  screen size, density, memory and device name.
- [Address options](url-parameters.md): every option you can add to the
  page's address (profile, app, internet, graphics, ...).
- [Privacy](privacy.md): what stays in your browser (everything) and the
  few things that are downloaded.
- [Build your own phone image and snapshots](build-your-own-image.md):
  copy-pasteable commands to rebuild AOSP 15 + microG, the 3 ready-made
  snapshots, `.lazy` side files, and self-host on your own Linux server.

## When something goes wrong

- [Troubleshooting](troubleshooting.md): memory, browser support, slow
  starts, clearing data.
- [FAQ](faq.md): short answers to common questions.
- [Diagnostic report](diagnostic-report.md): what the page can tell about a
  problem, shown to you before you copy it into a bug report; it sends
  nothing.

## Status

Vetro is under active development, and the current work is on the phone
itself: speed, stability and the apps it runs. The phone system, the F-Droid
and Featured app catalogs, installed app management, drag and drop
installation, embedded phones, the out-of-band memory scanner with full VM
pause/play, the network inspector, HTTPS in clear for TLS 1.3, the file
manager, record and replay, copy and paste, file drop, export and import of
the saved phone and the diagnostic report all work in the browser today
(record and replay with the Linux demo; on the Android phone recording
cannot start yet, because its first keyframe does not fit in the page's
memory, and the page says so).
HTTPS in clear for TLS 1.2 and other TLS libraries, and reporting every
access to sensitive data, are still in progress; those pieces are marked as
such in these pages. The project plan and its progress are in
the repository: [github.com/1vcian/Vetro](https://github.com/1vcian/Vetro).
