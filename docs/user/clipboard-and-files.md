# Copy, paste and files

Text can go from your computer into the phone and back, and any file can be
dropped onto the phone.

## Paste text into the phone

1. Copy the text on your computer as usual.
2. In the phone, tap the text field where it should go.
3. Click the phone's screen (so it has the keyboard) and press **Ctrl+V**
   (**Cmd+V** on a Mac), or click **Paste** under the screen.

The text lands in the field as if you had typed it. The first time you use
the **Paste** button, Chrome asks whether the page may see your clipboard;
the keyboard shortcut does not need that permission.

What the page reads, and when: only the text on your clipboard, only at the
moment you press the shortcut or click Paste. Never in the background, never
when the page opens. The text goes to the phone's own clipboard and nowhere
else: it is not kept by the page and not sent over the network. Apps in the
phone can see what you paste, as on any phone (Android may show a short
"pasted from your clipboard" note).

Text copied inside the phone can still be pasted inside the phone with the
shortcut: when your computer's clipboard has not changed since your last
paste, the shortcut pastes the phone's own clipboard. If you copy something
new on the computer, the next shortcut sends that instead.

Limits: plain text only (no images), at most 256 KiB at a time. Ctrl+V on a
Mac (not Cmd+V) still pastes the phone's own clipboard.

Speed: a paste or a copy takes a fraction of a second once the phone has
been running for a minute or two. Right after the phone appears, the first
one can take several seconds: the phone first starts the small helper that
reaches its clipboard (the same one that follows the screen's rotation).

On a Mac, Cmd+C, Cmd+X, Cmd+A and Cmd+Z on the phone's screen do what they
do on the Mac (copy, cut, select all, undo) inside the phone.

## Copy text out of the phone

1. In the phone, select text and choose **Copy** (or press Ctrl+C, Cmd+C
   on a Mac, on the phone's screen).
2. Click **Copy** under the screen.

Your computer's clipboard now holds that text. The phone's clipboard is read
only when you click the button. If it is empty, or holds something that is
not text, the line under the screen says so and your computer's clipboard is
left as it was.

## Drop a file onto the phone

Drag a file from your computer onto the phone's screen (or onto the "Drop an
APK here" box):

- An **APK** is installed and opened, as before.
- **Any other file** goes to the phone's **Download** folder. Photos and
  videos show up in the gallery, and every file in the Files app under
  Downloads.

Notes:

- A file can be at most 256 MiB, and the phone needs room for it plus
  64 MiB. A file that is too large is refused, with the reason under the
  screen.
- Names are tidied for the phone: characters such as `/ \ : * ? " ' $ ` ;`
  become `_`, and a name starting with a dot or a dash loses it. If a file
  with the same name is already there, the new one becomes `name (1).ext`.
- The phone's storage lives in your browser's memory: large files make the
  saved phone larger.

Not yet: dropping a file onto Vetro Connect's viewer (it installs APKs only),
and copying images through the clipboard.
