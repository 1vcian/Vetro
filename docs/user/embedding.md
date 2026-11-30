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

## Your own app

Only apps in Vetro's catalog open by themselves. The catalog takes free and
open-source apps whose source is published for the exact version; ask in
the [project's repository](https://github.com/1vcian/Vetro) to add yours.

## Licence

Vetro is free for non-commercial use (PolyForm Noncommercial 1.0.0). To
embed it in a commercial product or site, ask the owner for a licence
through the repository.
