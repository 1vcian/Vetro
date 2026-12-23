# Put a live phone on your site

You can show an Android app on your own web page: visitors use it in a
real phone that runs in their browser, with nothing to install. Nothing
runs on your server or on Vetro's: the phone is emulated on the visitor's
computer.

See it working on [Vetro Live](https://1vcian.me/Vetro/live/), which
also writes the snippet for the app you pick. It shows the demo phone: the
home screen in front, with Minesweeper and Flowit already open behind it,
so its buttons switch between running apps instead of installing them.

## The snippet

```html
<iframe src="https://1vcian.me/Vetro/app/?embed=1&app=minesweeper"
        title="Try the app" allow="fullscreen"
        style="width: 360px; height: 680px; border: 0"></iframe>
```

- `embed=1` shows only the phone: its whole screen at its own proportions,
  as large as the frame allows, with built-in physical edge hardware
  buttons (Volume +, Volume −, Power / Lock) on the bezel and a thin strip
  under it that links to Vetro (and holds Back, Home and Recents on a
  profile whose screen has none of its own, such as the landscape `light`;
  the default phone and tablet profiles draw their own). Nothing is cropped
  or stretched: a frame with other proportions leaves a black margin.
- `app=<id>` installs that app from [Vetro's catalog](using-the-phone.md)
  if the phone does not have it yet, then opens it. Without it the phone
  shows its home screen.
- `demo=1` starts the shared demo phone (Minesweeper and Flowit installed
  and running) instead of the plain one, at its home screen when no `app=`
  is given: [Vetro Live](https://1vcian.me/Vetro/live/) uses it, so its
  buttons switch between apps that are already running, with nothing to
  install. Measured in a test run on 2026-12-03, with an older image (the
  computer was not recorded): the first switch to
  an app after the phone starts takes about 3 to 5 seconds for Flowit and 8
  to 11 for Minesweeper; later switches about 1.5 to 5 seconds, the time
  the emulated phone takes to bring the app back and redraw it. Leave it
  out to keep the plain phone, with only your app on it.
- The default embedded profile is **Light phone** (`phone-light`, 540 x 960
  portrait, 360 x 640 dp). Pass `&form=tablet` (or `&profile=tablet-light`)
  to embed the landscape tablet profile instead, or name any other
  [device profile](device-profiles.md) with `&profile=`.

For the light phone, a frame about 360 pixels wide and 680 high (the screen
plus the 40-pixel button bar) fits with no margin. The other parameters of
the app's address work too, for example `&net=offline`.

On a phone or tablet, which cannot run Vetro, the frame asks the visitor
before it downloads anything large (about 0.7 GB). It goes by the device,
not by the frame's size: a narrow frame on a desktop page starts at once.
If your page already asks, add `&confirmed=1` to the frame's address, as
[Vetro Live](https://1vcian.me/Vetro/live/) does after its own warning.

## Switch apps from your page

Buttons on your page can change the app in the running phone, without
reloading it (a reload would restore the saved phone and start over):

```js
const phone = document.querySelector('iframe').contentWindow;
phone.postMessage({ type: 'vetro:open-app', app: 'minesweeper' }, 'https://1vcian.me');
phone.postMessage({ type: 'vetro:home' }, 'https://1vcian.me');
// Hardware keys (the frame also draws its own Volume and Power buttons):
phone.postMessage({ type: 'vetro:volume', dir: 'up' }, 'https://1vcian.me');
phone.postMessage({ type: 'vetro:volume', dir: 'down' }, 'https://1vcian.me');
phone.postMessage({ type: 'vetro:power', down: true }, 'https://1vcian.me');
phone.postMessage({ type: 'vetro:power', down: false }, 'https://1vcian.me');
phone.postMessage({ type: 'vetro:mute' }, 'https://1vcian.me');
```

The app is installed first if the phone does not have it yet.

A message sent while the frame is still loading is lost. The phone posts
`{ type: 'vetro:ready' }` to your page when it takes requests (the phone
itself may still be starting: it keeps them until it can), so wait for it
and keep the last request until then:

```js
let ready = false, pending = null;
addEventListener('message', (e) => {
  if (e.origin !== 'https://1vcian.me' || e.data?.type !== 'vetro:ready') return;
  ready = true;
  if (pending) phone.postMessage(pending, 'https://1vcian.me');
});
function ask(msg) {
  if (ready) phone.postMessage(msg, 'https://1vcian.me');
  else pending = msg;
}
```

## When the app turns the screen

The phone follows an app that turns the screen (a landscape-only app on the portrait light phone): the
screen is shown upright, whole, inside your frame, so in a frame made for
the portrait phone it is smaller, with black margins. The phone then posts
`{ type: 'vetro:screen', width, height, rotation }` to your page whenever
the shown size changes (`width` and `height` are the screen as shown, in
the phone's pixels), so you can give the frame the turned proportions:

```js
addEventListener('message', (e) => {
  if (e.origin !== 'https://1vcian.me' || e.data?.type !== 'vetro:screen') return;
  const { width, height } = e.data;
  // The screen's long side 640 pixels, plus the 40-pixel strip under it.
  const long = 640;
  const [w, h] = width > height ? [long, Math.round(long * height / width)] : [Math.round(long * width / height), long];
  const frame = document.querySelector('iframe');
  frame.style.width = `${w}px`;
  frame.style.height = `${h + 40}px`;
});
```

If your page ignores these messages nothing breaks: the frame keeps its
size and the turned screen is shown whole inside it. `&rotate=0` in the
frame's address turns this off: the phone then always shows its physical
screen and posts no `vetro:screen`.

[Vetro Live](https://1vcian.me/Vetro/live/) does this: its frame turns
with the screen (`?rotate=0` in its own address is passed on to the phone).

## When the phone cannot be saved

The phone saves itself in the visitor's browser (after an app is installed,
and when it is at rest). After a very large install the browser page may
have no room left to save it: the phone goes on, says so under its progress
line, and posts `{ type: 'vetro:save-refused', since }` to your page, where
`since` is the time of the last save that worked (an ISO date string, or
`null` if there was none in this visit). What the visitor did after `since`
will be gone if the page is reloaded or closed. You can tell them, for
example:

```js
addEventListener('message', (e) => {
  if (e.origin !== 'https://1vcian.me' || e.data?.type !== 'vetro:save-refused') return;
  showNotice('The phone could not be saved: keep this page open to keep your changes.');
});
```

A later save that works clears the phone's own note; no message is posted
for it.

The phone also saves itself every 30 minutes while the visitor uses it,
and when your page has been in the background for 20 seconds (in both
cases only if the visitor did something since the last save, and at least
10 minutes after its last save). If the
browser ends the page (a discarded background tab, a crash), the next
visit says so on the phone's note and resumes its last save; a phone that
stops shows a **Resume from the last save** button in the frame. No
message is posted to your page for these.

## What visitors get

- The first visit downloads the ready-made phone (about 0.7 GB, once, then
  up to about 0.2 GB more in the background), then the app; a progress
  line on the screen says what is happening. For the catalog's demo apps
  (Minesweeper and Flowit) the ready-made phone already has both
  installed and running, so `app=` with either one needs no install:
  the app is in front about half a minute after the download
  (the same 2026-12-03 test run: the phone resumes in about 3 seconds,
  its connection for commands is ready about 12 seconds later, then the
  app takes about 15 seconds to come to the front), and the other one is
  in Recents. A
  desktop Chrome or Edge with 8 GB of memory is needed, as for Vetro itself;
  on other browsers the frame explains what is missing.
- The phone is saved in the visitor's browser, for your site only. The next
  visit resumes it in seconds, with the app installed and whatever they did
  in it. Each ready-made phone is kept apart: the plain home-screen phone
  (no `app=`), the demo phone (shared by Minesweeper, Flowit and
  `demo=1`), and the phone of an app without a ready-made phone of its own
  (the plain phone with that app installed). So a frame without `app=` or
  `demo=1` never shows the demo apps, and your app's phone never has them.
- The phone is offline unless the visitor runs
  [Vetro Connect](internet.md). An app that needs the internet should say
  so next to the frame.

## Limits

- The phone runs on the visitor's computer: desktop Chrome or Edge, about
  8 GB of memory, and a first download of about 0.7 GB. On other browsers
  the frame explains what is missing; [Vetro Live](https://1vcian.me/Vetro/live/)
  also warns phones and small computers before the download.
- Cores: in desktop Chrome or Edge 137 and later, an embedded phone runs
  as many cores as the full page would on that computer (`auto`: 4 with 8
  threads or more, 2 with 6 or 7, otherwise 1:
  [Speed and cores](speed-and-cores.md#one-core-or-more)), whatever your
  page sends: the frame makes itself
  cross-origin isolated with Document-Isolation-Policy. On its first visit
  the frame reloads itself once before the phone starts, so a message sent
  before `vetro:ready` is lost: wait for it, as above. In older browsers, or
  where the frame cannot install a service worker, it runs one core (the
  other three parked) and does not reload. Add `&dip=0` to the frame's
  address to keep it at one core with no reload
  ([Speed and cores](speed-and-cores.md#why-more-cores-need-a-reload)).
  Not tried yet: Edge itself (only Chrome was run), and Vetro Connect on the
  visitor's computer from an embedded phone.
- It is an emulated phone, slower than a real one: opening and switching
  apps takes seconds, as measured above.
- The demo phone has Minesweeper and Flowit. Any other catalog app is
  installed when it is asked for, which takes longer than a switch.

## Your own app

Any app can have its own ready-made phone: only your app, already open and
pinned (Home and Back stay in it), with the phone's other apps switched
off. There are two ways to get one.

### From Vetro's catalog

Free and open-source apps whose source is published for the exact version
can join [Vetro's catalog](using-the-phone.md): ask in the repository's
issues. The owner then adds the app (and, if useful, adds it to the shared
ready-made demo phone), and the snippet above works with `app=<id>`. Engine updates reach your embed by
themselves.

### On your own site

Host Vetro yourself (a fork of the repository, published with
`tools/pages/build.sh` on your domain) and make the snapshot against your
own deployment. Everything is served from your domain: no other site has
to allow yours. To serve the phone image too, mirror its release with
`tools/release/fetch-image.mjs` and point the page at it with `manifest=`
([Downloads](downloads.md)).

1. **Make the snapshot** (Node 22 and Chrome; no Rust build, it runs on
   the deployed site, so it fits the engine your visitors get):

   ```sh
   git clone https://github.com/1vcian/Vetro && cd Vetro
   node --max-old-space-size=8192 tools/aosp/prebuilt-chrome.mjs \
     --site=https://your-site.example/vetro/ --profile=phone-light \
     --apk=path/to/your.apk --app-only --settle=1800 --warm
   ```

   It boots the phone from scratch in a headless Chrome (about 15
   minutes), lets it settle (at most `--settle` seconds, here 30 minutes),
   installs your APK, opens it and saves the phone:
   `target/aosp/prebuilt-chrome/<key>.snap` (about 0.7 GB) and
   `<key>.json`.
2. **Host them** under one folder, as `snapshots/<key>.snap` and
   `snapshots/<key>.json`, on any HTTPS storage that serves large files
   (S3, R2, a web server; GitHub Pages refuses files over 100 MB). If the
   storage is not on the same origin as your Vetro pages, it must allow
   that origin (CORS: `GET`, `HEAD`, the `Range` request header, and
   `Content-Length`, `Content-Range`, `Accept-Ranges` exposed).
3. **Embed it** with `prebuilt=` pointing at that folder:

   ```html
   <iframe src="https://your-site.example/vetro/app/?embed=1&prebuilt=https://your-storage.example/vetro/"
           title="Try the app" allow="fullscreen"
           style="width: 360px; height: 680px; border: 0"></iframe>
   ```

When you update your copy of Vetro and the engine's snapshot format has
changed, a snapshot made for the old one no longer fits: the phone then
starts from the image's own home screen instead (your app is not on it),
and the snapshot has to be made again with step 1. Running step 1 in a
scheduled CI job keeps it current.

## Licence

Vetro is open source under the AGPL-3.0. Embedding the published site with the snippet above is
free for any site, commercial ones included. If you host your own modified
copy of Vetro (the self-hosting section), the AGPL asks you to offer its
source to your visitors. For a closed modified version, the owner can offer
other licence terms (ask through the repository) for the code he holds the
copyright in; contributions from others stay under AGPL-3.0-only unless
their authors agree otherwise.
