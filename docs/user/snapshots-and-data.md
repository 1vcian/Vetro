# Snapshots and saved data

## What a snapshot is

A snapshot is the whole machine frozen at one moment: the memory, the
processor, every device, and all the changes the phone has made to its disk.
Restoring it brings the phone back exactly as it was, running apps
included, without booting again.

## When Vetro saves

With the phone, Vetro saves a snapshot:

- about five seconds (of phone time) after the home screen first appears;
- after you install an app;
- whenever you click **Save state**, under **Tools** below the screen.
- when the page has been in the background for 20 seconds (another tab in
  front, the window minimised), and every 30 minutes while you use it, if
  you did something on the phone since the last save. These saves are at
  least 10 minutes apart (each writes about 0.7 GB, so at most about 4 GB
  an hour). The phone keeps running meanwhile (taps are not slower; a save
  takes about ten seconds); the save waits for a pause in your taps.

The line next to that button says when the last snapshot was saved, how big
it is and how long it took.

**The next visit resumes from the last snapshot.** Anything you did after
it (a setting you changed, a file an app wrote) is not in it. Before closing
the tab, click **Save state** (under **Tools**) if you want to keep your
latest changes.

If the browser ends the page on its own (Chrome closes background tabs to
free memory, or the tab crashes), the next visit resumes from the last
snapshot too, and a note under the progress line says what happened and
which save the phone came back from. A save cut short by such an end never
damages the previous one: the phone comes back from the previous save or
the new one, whole.

If the phone stops (an error, or a part of it that failed), the page says
so and offers **Resume from the last save**, which reloads the page. If it
stops answering without a word, a note says so after about 45 seconds; a
reload resumes the last save.

## Where it is kept

Everything is kept in your browser's private storage for the site (the
Origin Private File System, OPFS). It is not visible as normal files on your
computer, and it is not sent anywhere.
To keep your phone outside the browser, or move it to another browser or
computer, export it to a file and import it there:
[Keep your phone in a file](export-and-import.md).

| What | Why | Size |
|---|---|---|
| Snapshots | resume the phone as you left it | about 1 GB for each saved phone (see below), more as you install apps |
| Disk pieces | the parts of the phone's disk already read, so they are not downloaded again | grows as you use the phone, up to a few GB |
| Recordings | keyframes and logs of [record and replay](record-and-replay.md) | depends on the recording |
| Boot images | only after a cold boot | about 136 MiB |

Each [device profile](device-profiles.md) has its own snapshot: the phone
you set up with the Phone profile and the one with the Tablet profile are
two separate machines, and switching between them does not lose either.
The same is true for a new version of the system image or of Vetro that
changes the machine: the old snapshot is not used, and the first start
downloads (or boots) a fresh one.

The number of cores (`?cpus=`) is not: the phone has four cores, and the
same saved phone comes back with as many running as the page can run
([Speed and cores](speed-and-cores.md#one-core-or-more)). A phone saved
before this version with one or two cores is still found and keeps that
core count until you start over. For the same profile, each ready-made
phone you start from is kept apart: the
plain phone, the demo phone (`?demo=1`, also used by `?app=minesweeper` and
`?app=flowit`), and the phone of each other catalog app you open with
`?app=` (the plain phone with that app installed). Opening the plain phone
after a demo leaves both saved, so the space taken adds up: about 1 GB for
each of them.

When a system image is retired (no longer offered, as image f08b79e on
3 December 2026), the phone you had on it cannot start again. The next
time the phone starts on the new image, Vetro deletes what your browser
kept for the old one: its snapshots, its boot images and its disk pieces.
Snapshots of other images and of the Linux demo are kept, and so are boot
images that another image still uses.

One limitation for developers: phones saved before 3 December 2026 do not
record which image they are for, and Vetro takes them all for phones of the
retired image. If you saved a phone of an image of your own
(`?manifest=`) before that date, it is deleted the first time you start a
published image in the same browser; phones saved since then record their
image and are kept.

## Starting over

To throw away the saved phone and start from the ready-made snapshot again:

1. Open **Tools**, below the phone screen.
2. Click **Delete saved data**, then click it again to confirm. The phone
   stops first (it keeps those files open while it runs).
3. Reload the page.

It deletes the snapshots, the saved disk changes, the disk pieces and the
recordings. The next start is a first visit again: it downloads the
ready-made snapshot.

To remove absolutely everything Vetro stored, including the boot images of
a cold boot, clear the site's data in the browser: in Chrome, click the
icon to the left of the address, then **Site settings** and
**Delete data**, or go to `chrome://settings/content/all` and remove the
site.

## Options in the setup form

The normal page always uses the defaults. The full setup form
(`app/?advanced=1`, for developers) has these options; they are on by
default and are best left on:

- **OPFS cache**: keep the disk pieces already read;
- **persistent disks**: keep the disk changes (with the phone they are part
  of the snapshot);
- **cached snapshot**: download the ready-made snapshot, save snapshots, and
  resume from them.

With **cached snapshot** off (or `snapshot=0` in the address) nothing is
saved and nothing is resumed: the phone does a cold boot every time (about 15
minutes with one core on GitHub's hosted test runners, without a GPU). It is meant for development, not for everyday use.
