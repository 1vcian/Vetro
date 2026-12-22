# Using the phone

The screen on the left of the page is the phone's touchscreen. **Click it
once** to give it the keyboard: a coloured outline shows that it has the
focus.

## Touch

The mouse plays the part of your finger.

| You do | The phone sees |
|---|---|
| Click | A tap |
| Press, hold, release | A long press |
| Press and drag | A swipe or a scroll |
| Drag from the top edge downwards | The notification shade |

For Back, Home and Recents, use the navigation buttons Android draws on the
screen (the default tablet and phone profiles have them), Esc and Alt+Esc
on the keyboard, or the adb line. On a profile where Android draws none
(the landscape `light` and `default` profiles), the page shows its own
**Back**, **Home** and **Recents** below the screen.

Notes:

- The mouse wheel does not scroll: drag with the mouse instead, as you would
  with a finger.
- A mouse has one pointer, so two-finger gestures such as pinch to zoom are
  not possible yet.
- A touchscreen or a pen on your computer works too: each finger becomes a
  touch on the phone (up to ten).

## When an app turns the screen

Many phone apps only work upright. When Android turns its display for such
an app on a landscape screen, the page turns with it: the screen becomes a
portrait box with the app upright, and turns back when you go Home. Taps
and drags land where you see them. The same works the other way on the
portrait profiles, for an app that only works in landscape. The default
tablet and phone profiles keep Android's own Back, Home and Recents in
every rotation; on the older landscape `light` profile a turned screen
keeps an empty strip along its left side (where Android would put its
keys) and the page shows its own Back, Home and Recents.

To learn when the display turns, the page starts a small helper program
in the phone. It starts it once the phone is idle after it appears (at
the latest a minute and a half after it shows), or at once when you open
or install an app from the Apps panel, so the phone's first seconds are
not slowed. An app you open by
hand on the phone's own screen in those first seconds may stay sideways
until then; it turns as soon as the page starts following.

`rotate=0` in the address (`app/?rotate=0`) turns this off: the page then
always shows the phone's physical screen, as before.

## Keyboard

When the screen has the focus, the keys go to the phone as if a USB keyboard
were plugged in. The phone uses its own keyboard layout (US English by
default), so it reads the **position** of each key, not the character your
computer's layout prints on it.

Useful keys:

| Key | Effect |
|---|---|
| Esc | Back |
| Alt+Esc | Home |
| Arrows, Tab, Enter | Move between fields and buttons, confirm |
| Volume keys, if your keyboard has them | Volume |

Holding a key repeats it, as on a real keyboard. The page does not pass the
clipboard to the phone yet: to put text into a field, type it, or use the
adb line (`input text hello`).

When you click outside the screen, every key still held is released, so no
key stays stuck.

## Sound and volume

The phone has sound: what its apps play comes out of your computer's
speakers. Browsers let a page play sound only after you interact with it,
so the sound starts after your first click on the screen or on one of its
buttons. Under the screen:

- **Vol −** and **Vol +** are the phone's volume keys (Android shows its
  volume slider);
- **Sound** mutes the page, and unmutes it (the button then says
  **Muted**), without changing the phone's own volume.

`audio=0` in the address turns the phone's sound device off
([Address options](url-parameters.md)).

An [embedded phone](embedding.md) has the same keys on the edge of its
frame: Volume +, Volume − and Power.

## The power button

**Power** under the screen is the phone's side button:

- a short press turns the screen off, and another one turns it back on;
- a long press (hold it for a second or two) opens the power menu.

Vetro keeps the screen on while the tab is open, so you normally do not need
it.

The other buttons under the screen: **Pause** freezes the whole phone (see
[Memory scanner and VM pause](memory-scanner.md)), and **Tablet** /
**Phone** switches between the default tablet profile and the light phone
profile ([Device profiles](device-profiles.md)); each keeps its own saved
phone.

## Installing apps from F-Droid, Featured, or your own APK

The **Apps** panel next to the phone screen has three tabs:

- **F-Droid**: browse and search **4,100+ hardware-compatible open-source
  Android apps** (automatically filtered to exclude apps requiring camera,
  Bluetooth, NFC, telephony, or biometrics, and refreshed every 12 hours).
  Filter by category, expand **Preview** to view screenshots, and install any
  app in one click (every APK is verified against its SHA-256 checksum).
- **Installed**: lists all user-installed apps on the phone together with
  their Android package name (useful for finding them in the
  [memory scanner](memory-scanner.md) or `/data/data` in the
  [file manager](file-manager.md)), with **Open** and **Uninstall** buttons.
- **Featured**: curated quick-start apps ready to try in one click.

You can also drag any `.apk` file from your computer and drop it **on the phone screen**
or on the dashed box in the Apps panel next to it, or click **choose it** and
pick the file.

Vetro then:

1. sends the APK to the phone and installs it (as `adb install` would);
2. opens the app's main screen;
3. saves the machine, so the app is still there at your next visit.

The line under the drop box shows each step, and how long it took. Installing needs the adb
connection, which is ready shortly after the home screen: if you drop an APK
earlier, it waits for it.

Things to know:

- The phone is **64-bit only** (arm64). Apps that ship only 32-bit native
  code (`armeabi-v7a`) cannot be installed.
- There is no Google Play and no Google Play Services; microG provides the
  basics that many apps expect. Apps that require Play Integrity will not
  work.
- Split APKs (App Bundles delivered as several files) are not supported by
  drag and drop yet: use a single, universal APK.

![Vetro's small test app, installed by dropping its APK, after one tap](images/app.jpg)

## The adb line

Under **Tools** (the small toggle below the screen) there is a command line
connected to the phone's adb shell. Type a command and press **Run** (or Enter): the output appears
below it, with the exit code when it is not zero. The shell runs as the
`shell` user; this is a development (userdebug) build, so `su 0 <command>`
runs a command as root.

The phone answers one request at a time, and app installs use the same
line: a command typed meanwhile waits its turn. Next to it the page says
`queued`, and what it waits for, then `running`, with the seconds; its
output always appears under the command it belongs to.

Some examples:

```sh
getprop ro.build.version.release          # the system version
pm list packages -3                       # the apps you installed
am start -n com.example/.MainActivity     # open an activity
input keyevent KEYCODE_HOME               # press Home
input text hello                          # type text into the focused field
dumpsys window | grep mCurrentFocus       # which window has the focus
settings put system screen_brightness 200 # change a setting
```

The line runs `adb shell` commands only: there is no `adb push` or
`adb pull` here. To move files, use the [file manager](file-manager.md).

![Tools: the boot phases, adb connected and the adb line](images/adb.jpg)

## The serial console

The black box under **Tools** is the system's serial console. It shows the
kernel and system log, and it is also a shell (as the `shell` user, like the
adb line): click it, type a command, then Enter. The adb line is usually more
convenient, because its output is not mixed with the log.
