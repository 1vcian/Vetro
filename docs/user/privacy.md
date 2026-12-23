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
  reads. These come from the project's file storage (Cloudflare R2, at
  `cdn.1vcian.me`), as plain files over HTTPS. The snapshot's pieces and
  the boot images are checked against the SHA-256 values published with
  the image before they are used; the pieces of the disk read on demand
  are not checked one by one (the
  [threat model](https://github.com/1vcian/Vetro/blob/main/docs/threat-model.md)
  says what each check does and does not cover);
- the app catalog, when the Apps panel shows it: the list of F-Droid apps
  from the same file storage, and the apps' icons and screenshots straight
  from F-Droid (`f-droid.org`);
- an app you install from the F-Droid catalog: its APK comes from F-Droid
  through a small relay of the project (`apk.1vcian.me`, because F-Droid's
  server does not let web pages read its files), and is checked against
  F-Droid's SHA-256 before it is installed.
- the demo video, only if you press play on the picture at the top of the home page: the player then loads from YouTube (`youtube-nocookie.com`), which receives what every web request carries. Nothing is requested from YouTube before that.
- Load sample traffic, in the Network tab, downloads one small file from this site when you press it; nothing about you or your phone is sent.

These are downloads **to** your browser. The requests carry what every web
request carries (your IP address, your browser's name) to the site's host,
to the file storage, to F-Droid and to the relay; Vetro adds no
identifiers, cookies or analytics of its own.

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
  only encrypted bytes, never what an app sends or receives over HTTPS (see
  also [An extra certificate authority in the phone image](#an-extra-certificate-authority-in-the-phone-image));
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

## An extra certificate authority in the phone image

The phone image's system trust store, the list of certificate authorities
the phone's system accepts for HTTPS, contains one authority that a
standard AOSP build does not have: **"Vetro Development CA (not for
production)"**, next to the standard ones. It is in the current image,
160cb2d, so in the phone in your browser and in the one Vetro Connect runs
on your computer, and it will be removed in the next image build.

It was added for a planned piece of the network analysis: a TLS endpoint
inside the offline sinkhole, so that an app's HTTPS handshake could
complete in the browser without any real server
([ADR 0029](https://github.com/1vcian/Vetro/blob/main/docs/adr/0029-tls-hooks-and-binder-decoder.md),
[ADR 0030](https://github.com/1vcian/Vetro/blob/main/docs/adr/0030-development-ca-trademarks-and-image-build.md)).
That endpoint has not been built. Nothing the project publishes (the site,
the emulator, Vetro Connect, the server gateway) contains the authority's
private key or signs a certificate with it, and none of them intercepts or
re-signs the phone's traffic: Vetro Connect and the gateway pass the
encrypted bytes between the phone and the real server unchanged. The only
use was a measurement tool of the project
(`tools/aosp/tls-handshake.mjs`), run by the owner, which connected the
phone to the owner's own test servers under `tls.1vcian.me` with
certificates signed by this authority. Those test certificates still exist
and are valid only for names under `tls.1vcian.me`.

Only the certificate is in the repository and in the image. The private key
was kept outside the repository, on the owner's computer; it was never in
the repository or in any published file, and building the image does not
need it. **The owner deleted the private key on 2026-12-10**, so no new
certificate can be signed with this authority.

What this meant in the worst case, while the key existed: whoever held it,
and could place themselves between the phone and a server, could have
presented a certificate for any site that the phone's system would accept
as valid, and read or changed that connection. Apps that pin their
server's certificate, or that trust only their own list of authorities,
were not affected; the browser and the apps that rely on the system's list
were. Whoever holds the keys of the test certificates above can still do
the same, but only for names under `tls.1vcian.me`.

To check it yourself: the certificate is
`guest/aosp/vendor/vetro/dev-ca/vetro-dev-ca.pem` in the repository
(SHA-256 fingerprint
`D8:5D:10:CB:24:C9:64:DC:DD:90:B0:72:85:25:D2:F8:51:12:41:CD:9D:82:B3:F5:78:DE:1C:DD:32:B4:A8:D5`,
valid until 23 September 2036), added by the two patches under
`guest/aosp/patches/external/conscrypt/` and
`guest/aosp/patches/system/ca-certificates/`. In the image it is the file
`79e94fc0.0` in `/apex/com.android.conscrypt/cacerts/` and
`/system/etc/security/cacerts/` (on the adb line:
`ls /apex/com.android.conscrypt/cacerts/79e94fc0.0`), and the image's
`build-info.txt` says `dev_ca=79e94fc0.0`.

## microG's signature check

The image also carries a small change to Android's package manager that
microG needs: microG presents itself to apps as Google Play Services, and
apps check that it is signed by Google. The change lets the system report
the Google signature that microG declares, instead of its real one, and
only when all of these hold: the app is microG's `com.google.android.gms`
or `com.android.vending`, it is signed with microG's official certificate,
and it holds a permission that only an app preinstalled in the system can
get. No other app can use it. The patch is
`guest/aosp/patches/frameworks/base/0001-*.patch`.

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
