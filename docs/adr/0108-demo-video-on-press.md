# ADR 0108 — The demo video on the landing page: loaded from YouTube only on a press

- Status: accepted (M10, 2026-12-20, branch `site/hero-demo-video`). The
  landing page (`web/site/index.html`) and its tests only: no change to the
  app pages or to any interface in `docs/specs/`.

## Context

The landing page loaded nothing from another site: no script, no font and
no image from elsewhere, which `tests/web/pages.mjs` checks and which
matches what the site says about privacy. The project's demo video (one
take, real time, about 2.5 minutes) is on YouTube (`N92bBW48z6g`) and the
README links it. The owner wants it one press away on the landing page: a
play button on the tablet's picture in the hero that plays the video in an
iframe.

## Decision

- **Click to load.** The play button over the hero's picture is a plain
  link to the video on YouTube (what a visitor without scripts gets). A few
  lines of inline script turn it into a button (`role="button"`, Enter and
  Space) that, on a press, puts YouTube's player in an iframe in place of
  the picture, in the same mock browser window. A modified click (new tab,
  middle button) still follows the link.
- **Nothing before the press.** No thumbnail from YouTube (the poster is the
  site's own picture), no preconnect, no script, no frame. The iframe is
  created by the press.
- **The privacy-enhanced address**:
  `https://www.youtube-nocookie.com/embed/N92bBW48z6g?autoplay=1&rel=0&playsinline=1`,
  with `allow="autoplay; encrypted-media; fullscreen; picture-in-picture"`,
  `allowfullscreen`, `referrerpolicy="strict-origin-when-cross-origin"` (an
  embed whose request carries no origin shows "video player configuration
  error") and a `title`.
- **No layout change.** The frame is absolutely positioned over the
  picture's box (841 × 524, about 16:10); the picture stays in the layout,
  hidden, and YouTube letterboxes the 16:9 video in that box (thin bars above
  and below). The small phone picture that overlaps the window's corner is
  hidden while the video shows.
- **A way back.** A Close button in the mock window's bar, and Escape,
  remove the frame, which stops the video; the picture and the play button
  come back. Focus moves to Close when the player opens (Tab then enters the
  player) and back to the play button when it closes.
- **Informed press.** The button's visible label is "Play the demo", its
  accessible name "Play the demo video, from YouTube", and the caption adds
  "Play loads the 2.5-minute demo from YouTube." after its existing
  sentence.
- **Isolation does not apply.** The app's `coi-serviceworker` is
  registered from `app/` with its default scope, `/Vetro/app/`; GitHub Pages
  cannot send `Service-Worker-Allowed`, so no worker can control `/Vetro/`,
  and Pages sends no COOP/COEP. The landing page is therefore never
  cross-origin isolated and a plain YouTube frame is not blocked there; no
  `credentialless` attribute is needed. A test checks it (below).

### Tests

`tests/web/landing-video.mjs`, run by `tests/web/pages.mjs` (CI's `pages`
job, on the built site) and on its own against `web/site` without a build:
every request to another origin is answered by the test with a stub page
(DevTools Fetch domain), so nothing reaches YouTube and the test does not
depend on YouTube answering a hosted runner. Before the press: no request to
another origin, no frame, the button centred on the picture with its link,
role and name, the caption. After a real click, Enter, or Space: exactly one
frame with the address and attributes above, in the picture's box (the
window and the picture do not move), picture and button hidden, the small
phone not covering the frame, focus on Close, the frame committed with that
address in its own process. Close and Escape: no frame, picture and button
back, focus on the button. At 1400 and at 375 CSS pixels. Last, after the
app pages: the app's worker registered as the app registers it isolates a
document under `app/`, a wider scope is refused (`SecurityError`), and the
landing page afterwards is neither controlled nor isolated, and the cycle
passes again.

Measured by hand on 2026-12-20 in headless Chrome 159 on the Mac with the
real YouTube (not in CI): the player loads and plays with sound, its
`currentTime` advancing about one second per second; Firefox 162 (WebDriver
BiDi, local): the frame, its attributes, the hidden picture and small phone,
Escape and focus behave the same. Safari not tried (safaridriver is not
enabled on this Mac).

## Consequences

- A visitor who presses play is seen by a third party: YouTube's player then
  loads from `www.youtube-nocookie.com` and, through it, from Google's
  servers (`googlevideo.com`, `ytimg.com`, `ggpht.com`, `gstatic.com`,
  `googleapis.com`, `www.google.com` in the run above), which receive what
  every web request carries (the address, the browser's name, the referring
  origin). The privacy page (`docs/user/privacy.md`) says so in a line
  under "What your browser downloads", in the owner's wording (approved on
  2026-12-20).
- Comments that said the landing page loads nothing from another site now
  say "unless the visitor presses play" (`tools/pages/build.sh`, the page's
  own header comment, `tests/web/pages.mjs`).
- The landing page has a script now, inline and small; with scripts off the
  button is a link to YouTube.
- Browsers that refuse autoplay with sound in a frame show the player paused
  on its first frame; one more press plays it.

## Rejected

- **Embedding the player on load**: YouTube would see every visitor of the
  landing page, and the page would load a large script before anyone asked
  for it.
- **Hosting the video on the site or the bucket**: the file's size (a
  2.5-minute screen recording) and the bandwidth it costs per view, for a
  page that is otherwise a few hundred kilobytes.
- **A link only**: the README already has it; the owner asked for the
  video in the page.
