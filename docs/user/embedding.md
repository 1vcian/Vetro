# Put a live phone on your site

You can show an Android app on your own web page: visitors use it in a
real phone that runs in their browser, with nothing to install. Nothing
runs on your server or on Vetro's: the phone is emulated on the visitor's
computer.

See it working on the [live demo](https://1vcian.me/Vetro/live/), which
also writes the snippet for the app you pick.

## The snippet

```html
<iframe src="https://1vcian.me/Vetro/app/?embed=1&app=minesweeper"
        title="Try the app" allow="fullscreen"
        style="width: 360px; height: 680px; border: 0"></iframe>
```

- `embed=1` shows only the phone: its whole screen at its own proportions,
  as large as the frame allows, with a thin strip under it that links to
  Vetro (and holds Back, Home and Recents for a landscape screen; in
  portrait the phone has its own). Nothing is cropped or
  stretched: a frame with other proportions leaves a black margin.
- `app=<id>` installs that app from [Vetro's catalog](using-the-phone.md)
  if the phone does not have it yet, then opens it. Without it the phone
  shows its home screen.
- The phone is the **Light phone** profile: 540 x 960 in portrait, the
  layout of a 5-inch phone (360 x 640 dp). Another
  [device profile](device-profiles.md) can be named with `&profile=`.

For the light phone, a frame about 360 pixels wide and 680 high (the screen
plus the 40-pixel button bar) fits with no margin. The other parameters of
the app's address work too, for example `&net=offline`.

## Switch apps from your page

Buttons on your page can change the app in the running phone, without
reloading it (a reload would restore the saved phone and start over):

```js
const phone = document.querySelector('iframe').contentWindow;
phone.postMessage({ type: 'vetro:open-app', app: 'minesweeper' }, 'https://1vcian.me');
phone.postMessage({ type: 'vetro:home' }, 'https://1vcian.me');
```

The app is installed first if the phone does not have it yet.

## What visitors get

- The first visit downloads the ready-made phone (about 0.7 GB, once), then
  the app; a progress line on the screen says what is happening. A
  desktop Chrome or Edge with 8 GB of memory is needed, as for Vetro itself;
  on other browsers the frame explains what is missing.
- The phone is saved in the visitor's browser, for your site only. The next
  visit resumes it in seconds, with the app installed and whatever they did
  in it.
- The phone is offline unless the visitor runs
  [Vetro Connect](internet.md). An app that needs the internet should say
  so next to the frame.

## Your own app, from your own storage

Any app can have its own ready-made phone: only your app, already open and
pinned (Home and Back stay in it), with the phone's other apps switched
off. You make it once on your computer or in your CI, host the two files
wherever you like, and the embed loads them.

1. **Make the snapshot** (Node 22 and Chrome; no Rust build, it runs on
   the published Vetro, so it fits the engine your visitors get):

   ```sh
   git clone https://github.com/1vcian/Vetro && cd Vetro
   node --max-old-space-size=8192 tools/aosp/prebuilt-chrome.mjs \
     --site=https://1vcian.me/Vetro/ --profile=phone-light \
     --apk=path/to/your.apk --app-only --settle=1800 --warm
   ```

   It boots the phone from scratch in a headless Chrome (about 30 to 45
   minutes), installs your APK, opens it and saves the phone:
   `target/aosp/prebuilt-chrome/<key>.snap` (about 0.7 GB) and
   `<key>.json`.
2. **Host them** under one folder, as `snapshots/<key>.snap` and
   `snapshots/<key>.json`, on any HTTPS storage that serves large files
   (S3, R2, a web server; GitHub Pages refuses files over 100 MB). The
   folder must allow the origin `https://1vcian.me`
   (CORS: `GET`, `HEAD`, the `Range` request header, and `Content-Length`,
   `Content-Range`, `Accept-Ranges` exposed).
3. **Embed it** with `prebuilt=` pointing at that folder:

   ```html
   <iframe src="https://1vcian.me/Vetro/app/?embed=1&prebuilt=https://your-storage.example/vetro/"
           title="Try the app" allow="fullscreen"
           style="width: 360px; height: 680px; border: 0"></iframe>
   ```

When Vetro's engine changes the snapshot format, a snapshot made for the
old one no longer fits: the phone then starts from Vetro's own home screen
instead (your app is not on it), and the snapshot has to be made again with
step 1. Running step 1 in a scheduled CI job keeps it current.

Apps in Vetro's catalog can also be opened by id with `app=<id>`; the
catalog takes free and open-source apps whose source is published for the
exact version.

## Licence

Vetro is free for non-commercial use (PolyForm Noncommercial 1.0.0). To
embed it in a commercial product or site, ask the owner for a licence
through the repository.
