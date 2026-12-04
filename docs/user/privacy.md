# Privacy

**Vetro runs entirely in your browser.** The emulated phone, the apps you
install, the analysis of what they do, your recordings and your saved data
never leave your computer. There is no account, no login and no server
that receives your sessions. Only the phone's own internet traffic goes out,
and only while you run Vetro Connect (below).

## What your browser downloads

Opening Vetro downloads, like any web page does:

- the web app itself and the emulator (a WebAssembly file), from the site;
- the system image: the ready-made snapshot on the first visit, the boot
  images for a cold boot, and the pieces of the phone's disk the system
  reads. These come from the project's file storage (Cloudflare R2), as
  plain files; each piece is checked against a published SHA-256 before it
  is used.

These are downloads **to** your browser. The requests carry what every web
request carries (your IP address, your browser's name) to the site's host
and to the file storage; Vetro adds no identifiers, cookies or analytics of
its own.

## What stays in your browser

Everything else, in your browser's private storage for the site (OPFS),
which other sites cannot read:

- the saved phones: their memory, their disk changes, the apps you
  installed and their data. There is one for each device profile and each
  ready-made phone you started from, whatever the number of cores (the plain
  phone, the demo phone, a catalog app's phone), about 1 GB each;
- the pieces of the disk already downloaded;
- your recordings.

See [Snapshots and saved data](snapshots-and-data.md) for how to delete
them.

## Your clock and time zone

When the phone starts, the page sets the phone's clock to your computer's
time and its time zone to your browser's (only the zone's name, such as
`Europe/Rome`), so that its status bar shows your local time. Both are
handed to the emulated phone inside your browser and are not sent anywhere
by Vetro; apps on the phone see them as apps on a real phone see its clock.

## The APKs you drop

An APK you drag onto the page is read by the page and handed to the emulated
phone, inside your browser. It is not uploaded anywhere.

## The phone's own network traffic

By itself the emulated phone is offline: its network is a sinkhole inside
the page and nothing it sends reaches the internet. It goes online, like a
real phone whose apps talk to their servers, only while you run **Vetro
Connect** ([Internet for the phone](internet.md)): a small program on your
own computer, not a server of ours, which opens the connections a browser
page cannot open. What it does and does not do:

- it listens only on your own computer and answers only the Vetro site;
- it carries only web traffic (HTTP and HTTPS, ports 80 and 443) and name
  lookups, and refuses private and local addresses, so the phone cannot
  reach your router or the other devices of your network;
- HTTPS stays encrypted from the app to the real server: Vetro Connect sees
  only encrypted bytes, never what an app sends or receives over HTTPS;
- it keeps no log of contents, sites or addresses: only counters (how many
  connections and bytes), shown in its window and gone when you quit;
- it does not see your files, the phone's screen, the analysis or your
  recordings: those never leave your browser (unless you choose **Run
  Android on this computer**, below).

The sites the phone contacts see your own internet address, as they do when
you browse yourself, and name lookups go to the DNS your computer already
uses. What apps try to send, including any personal data they collect, is
still visible to you first, in the **Network** tab (see
[Network inspector and timeline](network-and-timeline.md)).

To keep the phone completely offline, do not start Vetro Connect, or add
`?net=offline` to the app's address.

### Run Android on this computer

In this mode the phone does not run in your browser: Vetro Connect runs it
on your computer, with QEMU ([Internet for the phone](internet.md)). Then,
on your computer only:

- Connect downloads the system image (checked against its published
  SHA-256) and keeps it, with the phone's own disk (`userdata.qcow2`, the
  apps you install and their data) and QEMU's log, in a folder of your user:
  `~/Library/Application Support/Vetro/<image>` on macOS,
  `%LOCALAPPDATA%\Vetro\<image>` on Windows, `~/.local/share/Vetro/<image>`
  (or `$XDG_DATA_HOME/Vetro/<image>`) on Linux. Delete that folder to start
  over.
- Connect sees the phone's screen: it passes it, through its own port on
  this computer (`/machine/display`), only to the page it opened (its own,
  or the Vetro site's) and only with the key Connect put in that page's
  address, a new one at each start; QEMU also asks for a password of its
  own.
- Touches, installs and adb from that page go to the phone through Connect,
  with the same key.
- For the page's **Network** tab, Connect keeps the phone's most recent
  network frames (at most about 2 MB) in memory; they are gone when the
  phone stops or you quit Connect.

Nothing of this is sent to us or to any other server.

## Exports

HAR files, pcapng captures, `.vrec` recordings and graphics captures
(`.vglcap.gz`, from **Capture graphics** or **Download error capture**
under **Tools**) you download are saved on your computer by your browser.
They can contain everything the apps sent and everything on the phone's
screen and memory at that time; a graphics capture holds the GPU's
contents (what was on screen, app windows, images and text), the page's
address and the device profile. Share them with care.

## The source code

The emulator and the web app are published at
[github.com/1vcian/Vetro](https://github.com/1vcian/Vetro), so you can
check all of this yourself.
