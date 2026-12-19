# ADR 0098 — The clipboard both ways, and any file dropped on the phone

- Status: accepted (M5, 2026-12-19). Code on branch
  `web/clipboard-and-file-drop`; the results are in "Verification" below.

## Context

Two everyday gaps on the app page (roadmap item 7,
`docs/research/post-launch-roadmap.md`):

- Text could not cross between the computer and the phone. The visitor's
  paste shortcut on the screen sent Ctrl+V (or Cmd+V) to Android, which
  pasted Android's own clipboard; text copied in the phone stayed there.
- Only APK files could be dropped on the phone. Any other file went to the
  installer and failed.

The published image (`android-15.0.0_r36-BP1A.250505.005.D1-160cb2d`) cannot
be rebuilt in this unit, so everything below must work with that image as it
is.

What already exists and is reused:

- The page's adb client (`web/node/adb.mjs`, ADR 0028), held by the Worker:
  `shell` (with standard input, shell protocol v2) and `push` (the sync
  service). A dropped APK reaches the guest through it (`adb-request
  install`: push to `/data/local/tmp`, `pm install`).
- The rotation watcher (ADR 0081): a tiny Java program pushed as a dex and
  run with `app_process` over adb, which reaches a hidden system interface
  (IWindowManager) with no change to the image. The same technique serves the
  clipboard.
- The keyboard path: `KeyboardEvent.code` to a Linux key code, sent to the
  guest's virtio keyboard (`web/app/keymap.mjs`).

## Decision

### Android's clipboard from the page: a helper run once per action

The image has no shell command that sets or reads the clipboard: the
clipboard service is listed by `cmd -l`, but `cmd clipboard help` answers
"No shell command implementation." (on the published image, phone-tests
runs 50424628475 and 50432730780). The page brings a helper instead,
`web/node/clipboard-helper/VetroClip.java`, about 4 KiB of dex in
`web/node/clipboard.mjs`. It talks to the clipboard service the way an app's
`ClipboardManager` does, through its binder interface
(`android.content.IClipboard`), as the shell package (`com.android.shell`,
the identity adb's shell has). The interface is hidden, so the helper reaches
it by reflection and builds against the public SDK (`build.sh` needs only a
JDK and the Android SDK, unlike the rotation watcher, which needs an AOSP
tree). The arguments that changed between Android versions (attribution tag,
user, device) are filled by type, so one dex fits the image's signature.

- `VetroClip set` reads its standard input (UTF-8) and makes it the primary
  clip, plain text.
- `VetroClip get` prints the primary clip's text; exit code 3 if the
  clipboard is empty, 4 if the clip has no text (an image, a URI).

The Worker pushes the dex once per session (to
`/data/local/tmp/vetro-clip.dex`) and runs one helper per action: nothing
keeps running in the guest between actions. The text goes to the helper on
its standard input, never on a command line, so no text needs quoting.

### Paste into the phone

- **When the computer's clipboard is read.** Only on an explicit action of
  the visitor: the paste shortcut (Ctrl+V; on a Mac Cmd+V) while the phone's
  screen has the keyboard focus, or the **Paste** button under the screen.
  Never in the background, never on page load, never on focus. The shortcut
  uses the browser's own `paste` event, which hands the page the text of that
  one paste and needs no permission; the button uses
  `navigator.clipboard.readText()`, for which Chrome asks the visitor's
  permission the first time.
- **What is read.** The clipboard's plain text only (`text/plain`); images and
  files on the clipboard are not read.
- **Where it goes.** To the guest only: the Worker sets Android's clipboard
  with it (the helper above) and then presses Ctrl+V on the guest's keyboard,
  so the focused field pastes it as if typed. It is not stored by the page,
  not saved anywhere but the guest (where Android keeps its clipboard in
  memory; a saved phone keeps the guest's memory), not logged (the Worker's
  input log records that a paste happened and its length, not its text), and
  not sent over the network.
- **Limit.** 256 KiB of UTF-8 text (the clip crosses one binder transaction);
  more is refused with a message.
- **Which clipboard wins.** The shortcut used to paste Android's own clipboard
  (text copied inside the phone). It still does when the computer's clipboard
  has not changed since the last paste through the page: the page remembers
  the last text it sent (in memory, for the session) and, if the shortcut
  brings the same text again, only presses Ctrl+V in the guest. So text
  copied inside the phone can still be pasted inside the phone, unless the
  computer's clipboard changed in between. The very first paste of a session
  always sends the computer's text.
- **Mac.** Cmd is the Meta key to Android (pressed alone it opens the app
  list). When Cmd+V is taken as a paste, the page sends Android a Ctrl press
  while Cmd is down (so Android does not take the Cmd release as Cmd alone)
  and Cmd's release before the guest's Ctrl+V (Android's text fields paste on
  Ctrl+V with no other modifier).

### Copy out of the phone

The visitor copies text inside the phone as usual (select, Copy), then uses
the **Copy** button under the screen: the Worker runs `VetroClip get` and the
page writes the text to the computer's clipboard. Browsers let a page write
the clipboard only during a user gesture; the guest's answer takes longer than
the gesture lasts, so the page calls `navigator.clipboard.write()` at once,
inside the click, with a `ClipboardItem` whose text is a Promise resolved when
the guest answers (Chrome supports this). The guest's clipboard is read only
on that click: the page does not watch it. An empty clipboard, or a clip that
is not text, is reported under the screen and leaves the computer's
clipboard unchanged.

No keyboard shortcut copies out in this unit: Ctrl+C (Cmd+C) keeps going to
the guest, where it copies inside the phone. A shortcut would have to press
Ctrl+C in the guest, wait for the app to copy, then read the clipboard, with
no signal of when the app has copied.

### Any file dropped on the phone

- A dropped file whose name ends in `.apk` is installed and opened exactly as
  before (the same message, the same code path). Every other dropped file
  goes to the phone's **Download** folder (`/sdcard/Download`). A drop of
  several files installs the first APK and copies the others.
- **No double buffering.** The page hands the `File` itself to the Worker
  (structured clone: a handle, not the bytes); the Worker's adb client reads
  it one 1 MiB slice at a time (`push` of a Blob) and waits for the guest to
  take each slice before reading the next. The file is never whole in the
  page's memory. (An APK still goes as one buffer: the installer reads its
  manifest first. That path is unchanged.)
- **Size.** At most 256 MiB per file (the guest's storage lives in the page's
  memory, ADR 0088), and not more than the guest's free space minus 64 MiB.
  A refused file is named with the reason under the screen.
- **The name is untrusted input.** `safeFileName` (`web/node/file-drop.mjs`)
  keeps the last path component only, keeps letters, digits, marks, spaces
  and `_-.,()[]+=@`, turns every other character (control characters,
  slashes, quotes, `$`, backquotes, `;`, `&`, `|`, `<`, `>`, `*`, `?`, `!`,
  `#`, `~`, `%`, `{`, `}`, `:`, `\`) into `_`, removes leading dots and
  dashes (no hidden file, nothing that reads as an option), and limits the
  name to 200 bytes of UTF-8 keeping the extension. On top of that, every
  shell command that carries a name single-quotes it (`shellQuote`), and the
  copy itself goes through the sync service, not a shell. An existing file is
  not overwritten: `name (1).ext`, `name (2).ext`, ... are tried.
- **Visible to the Files app and the gallery.** The file is written through
  the shared storage (the FUSE view MediaProvider serves), and the media
  scanner is told about it (`ACTION_MEDIA_SCANNER_SCAN_FILE`), so an image is
  in the gallery's index at once.

### Where this lives

`web/app/main.mjs` (the shortcut, the buttons, the drop), `web/app/worker.mjs`
(the adb operations `clip-set`, `clip-get`, `push-file`),
`web/node/clipboard.mjs` and `web/node/file-drop.mjs` (no Node API; the
Worker imports them), `web/node/adb.mjs` (`push` of a Blob). Vetro Connect's
viewer has its own drop and keyboard code (`relay/py/vetro_connect/viewer/
workspace.js`): it is not changed in this unit; the modules above are ready
for it.

## Alternatives not taken

- **Typing the text** (`input text`, or key presses): no need, since the
  helper sets the clipboard. Typing would also lose characters the guest's
  keyboard layout has no key for, and be slow for long text.
- **A helper that stays running and watches the guest's clipboard** (a
  primary-clip listener): the text would reach the page every time the guest
  copies, without the visitor asking. Reading on the click is enough.
- **Reading the computer's clipboard when the phone gets the focus**, to have
  it ready: that is reading it in the background. Not done.
- **Writing the dropped file with the file manager's daemon** (`vetro-files`,
  ADR 0020): it writes under `/data/media` as root, past MediaProvider, so the
  gallery would not see the file and its owner would be wrong.

## Verification

Green on a hosted runner: `phone-tests` run 50432730780 (job `clipdrop`,
phone-light, one core, 2026-12-19): every check below passed. Measured
there:

- the first paste, from the paste event to the guest's clipboard set:
  35.6 s, of which 35.3 s is the helper's run (`app_process` starting
  the runtime in the emulated phone while Settings' search had just
  cold-started) and 0.23 s the dex push; reading the clipboard for Copy:
  9.6 s. Slow, but the visitor sees a line under the screen meanwhile, and
  the work runs only on the visitor's action.
- the repeat, run 50434277274 (same commit's tests, green again): first
  paste 54.0 s (helper 53.6 s), Copy 9.9 s.
- dropped files: a 271-byte PNG in 15.5 s, a 50 KB text file in 7.0 s, a
  13-byte file in 5.3 s (each: the name check, the push, the media scan).

Earlier runs of the same test found test problems, not product ones: no
text field found in a fixed 8 s (run 50424628475), and the Copy click
landing below the headless window (run 50426432637).

Tests:

- `tests/web/unit.mjs`: `safeFileName` with hostile names (shell
  metacharacters, path traversal, control characters, long names), the
  candidates, the quoting (a hostile name run through a real `sh`), the
  drop's refusal, the helper's dex against its SHA-256, `clipGetResult`.
- `tests/web/adb.mjs`: `push` of a Blob: the same bytes on the device, read
  in 1 MiB slices.
- `tests/web/browser-clipdrop.mjs` (phone in Chrome, `phone-tests` job
  `clipdrop`): paste through the page's paste event into the guest's
  clipboard and into a text field; Copy back to the computer's clipboard
  (Unicode, several lines); a dropped PNG and a dropped text file in
  `/sdcard/Download` with the same bytes (SHA-256) and in MediaStore; a
  hostile name; a file over the limit refused; an APK drop installed and
  opened as before.

## Amendment (2026-12-19): one start, not one per action

The first version ran the helper once per action. Its cost is `app_process`
starting a runtime in the emulated phone: on a hosted runner the first paste
took 35.6 s and 54.0 s, every Copy about 10 s (runs 50432730780,
50434277274). A visitor would not believe that works. So the helper is
started once and kept:

- **`VetroClip serve`** stays on one adb stream and answers one line per
  request line on its standard input: `set <base64>` -> `clip ok`, `get` ->
  `clip text <base64>`, `clip empty` or `clip notext`; `clip err <message>`
  on failure; `clip ready` once it reached the clipboard service. The page's
  side is `ClipServer` (`web/node/clipboard.mjs`); the stream's standard
  input is written with shell protocol v2 stdin packets (`AdbClient.lines()`
  gained `send`). The text is base64 on its line, so no character of it is
  special. The one-shot `set` and `get` remain, for a shell.
- **Where it runs, two candidates, measured on the same push:**
  - **(a) inside the rotation watcher's process** (the default source,
    RotationTurn, ADR 0081 amended below): the watcher's command runs
    `VetroClip serve RotationTurn` with both dexes on the class path, so the
    helper costs no runtime start of its own. RotationTurn runs on a thread
    of its own, unchanged (its dex is the published one); it gets a standard
    input that ends when the real one ends, so it still exits with the
    stream, and its lines share the standard output (the helper's all start
    with `clip`, which RotationTurn's never do). When the visitor pastes
    before the watcher has started, the paste asks it to start now (as an
    install does, ADR 0081's `asked`) and waits for it.
  - **(b) a process of its own** (`vetro-clip`), started on the first paste
    or Copy and kept on its own stream (`?clipvia=own`, also used whenever
    the rotation source is not the default one).
  Both stop a helper left by a restored phone by name first (`pkill -x`, the
  watcher's precedent), so a restored phone never has two.
- **Nothing starts before the visitor asks for the clipboard** beyond what
  already ran: (a) reuses the watcher, which the page starts anyway; (b)
  starts on the first clipboard action.
- **Drops.** The media scanner broadcast is an `am`, another runtime start.
  MediaProvider indexes a file written through the shared storage when it
  is closed, so the drop no longer sends the broadcast (kept as the
  `scan: true` measurement knob of `vetroAndroid.dropOptions`). The kept
  helper cannot do the scan itself without an app context, and does not
  need to. Each drop records the time of its name check (a plain `sh`),
  its push and, if asked, the broadcast.

- **Drops, the name check.** The shell line that picked the name took 3
  to 10 s on a runner (run 50436816471: `mkdir`, `df`, `tail`, `awk`, each
  a program started in the emulated phone). When the kept helper already
  runs, it answers instead (`plan <dir> <names>`: free space with
  `StatFs`, the first name that does not exist), with no program started;
  otherwise one shell line with `df` as its only program. The media scanner
  broadcast runs on its own stream after the drop has answered.
- **Stopping a left-over helper.** `pkill -x` did not stop the ready-made
  phone's own watcher (run 50436816471: two `vetro-rotation` after the
  restore, the snapshot's pid 1745 and the page's). The helper's commands
  stop left-overs with `kill -9 $(pidof <name>)`.
- **The Mac's edit keys.** On a Mac, Cmd+C, Cmd+X, Cmd+A and Cmd+Z (with
  Shift, redo) reach Android as Ctrl+letter (Meta+C would open Contacts):
  Ctrl down, Cmd released, the letter pressed and released, Ctrl up, all at
  the keydown (Chrome on a Mac sends no keyup for a letter released while
  Cmd is down). Cmd+V is the paste above.

The choice between (a) and (b) and the numbers are under "Verification
(amendment)" below.

### Verification (amendment)

Both candidates on the same push, phone-tests run 50438387460 (hosted
runners, phone-light, one core, 2026-12-19; `clipdrop` is (a),
`clipdrop-own` is (b)):

| | (a) in the watcher | (b) its own process |
|---|---|---|
| first paste | 8 972 ms (the watcher was still starting: 8 697 ms of wait) | 38 256 ms (38 094 ms the helper's start) |
| second paste | 183 ms | 270 ms |
| Copy | 361 ms | 246 ms |
| round trip, Paste / Copy | 229 / 233 ms | 174 / 237 ms |
| extra guest memory | none (one `vetro-rotation`, PSS 49.7 MB, as before) | one more process, PSS 46.9 MB |
| left-over watcher after the restore | stopped (one `vetro-rotation`) | two `vetro-rotation` (this mode leaves RotationTurn's own command, `pkill -x`, unchanged) |

In run 50436816471, (a)'s first paste took 24.3 s: the paste came before
the page had started the watcher, so it waited for the start. The visitor
pays that wait only for a paste in the first minutes after the phone
appears, before the watcher has started by itself (ADR 0081: when the guest
is idle, at the latest 90 s after the phone is ready).

**Decision: (a), the helper inside the rotation watcher's process,** the
default. It holds no extra memory, needs no runtime start of its own, and
its actions answer in 0.2-0.4 s. (b) stays as `?clipvia=own`, used whenever
the rotation source is not the default one. The rotation tests stayed green
on the same push (`rotation`, `rotation-pages`, and every other phone
test of the workflow).

Drops (the same runs, (a)): the name check 0.1-0.8 s when asked of the
helper (3-10 s with the old shell line); the push 1.1-2.2 s, but 7.2 s for
the first file into Download in both modes (not looked into further); the
scanner broadcast, now after the answer, 2.3-2.6 s when timed. The text
file is in MediaStore's downloads only after the broadcast (run 50436816471
without it: missing after 40 s), so the broadcast stays.

The Mac keys: `clipdrop-mac` (the same test with `navigator.platform`
'MacIntel', CDP key events with Cmd) green in run 50439755022: Cmd pressed
alone opened the taskbar's overlay (the control), Cmd+V pasted (236 ms)
into Settings' search with the overlay not opening, Cmd+A and Cmd+C copied
inside the phone, and Cmd+V with the computer's clipboard unchanged pasted
the phone's own copy. Not run on a real Mac: the Mac may not build the
release WebAssembly (the agents' rules), and the only builds there (2026-12-08)
have no ready-made phone. Chrome's own Cmd+V binding on a Mac (the paste
event) is the browser's standard; the page's handling of the keys is what
this test covers.

## Amendment (2026-12-19, later): the `audio` failure on dev, and stray adb packets

On dev with this unit merged (abef082) the phone test `audio` failed once
(run 50442995990): the first adb request after "adb ready" ended with
"adb: connection closed". The page lost its whole adb connection (the
transport, not one stream). Then 21 runs of `audio` on abef082 and 21
without this unit all passed (the orchestrator's count). The suspect was
the stronger kill of a left-over watcher. On tablet-light, the page may
start the watcher the moment adb is ready, because the gate's conditions
were already met while adb connected. So the kill of the snapshot's
watcher can coincide with the test's first request.

- **Not reproduced:** 40 more runs of `audio` on abef082 with diagnostics
  (runs 50453029079 and 50453030971, 20 jobs each) all passed. With the
  orchestrator's runs that is 1 failure in 62 with this unit, 0 in 21
  without: not enough to tell. `browser-audio.mjs` now prints, when an adb
  request fails, the page's adb state (the Worker's reason for the lost
  connection), its last status lines and, once the page has reconnected,
  the guest's adbd log and processes. A failed request's error now carries
  the lost connection's reason (`adb: connection closed (<reason>)`).
- **The suspected case does not lead to that error.** A packet from the
  saved session's streams travels on the saved session's TCP connection.
  The snapshot restores that connection's host side, which no one reads,
  so the packet never reaches the page's new connection. And a stray CLSE
  closes one stream, not the connection.
- **Fixed anyway:** the client did take a CLSE or WRTE for one of its local
  ids whose sender id was not the stream's peer (another stream that once
  had the same local id). A CLSE like that closed a live stream. AOSP's adb
  ignores such packets, and now so does `AdbClient`. `tests/web/adb.mjs`
  checks it and fails without the fix.
- **Every watcher command stops a left-over watcher the same way**
  (`kill -9 $(pidof ...)`): `ROTATION_TURN`, `ROTATION_WATCH` and
  `ROTATION_TURN_CLIP`. `clipdrop-own` asserts one `vetro-rotation`
  and one `vetro-clip`.
