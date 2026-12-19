# Keep your phone in a file

Your saved phone lives in your browser's private storage for the site
([Snapshots and saved data](snapshots-and-data.md)). If you clear the
site's data, use another browser or another computer, it is not there. To
keep it, export it to a file; to bring it back, import that file.

## Export

1. Click **Save state** under **Tools**, below the phone screen, if you
   want what you did in the last minutes in the file: the export holds the
   phone's **last save**, not what is on the screen now.
2. Click **Export saved phone**. Vetro reads the saved phone (a second or
   two) and the button becomes **Download (724 MiB)**, with the size of the
   file; the line next to it says when that save was taken.
3. Click **Download**.
   - In Chrome and Edge a window asks where to keep the file; the line
     next to the button shows how much has been written.
   - In other browsers (Firefox, Safari) the file arrives as an ordinary
     download. Do not click **Save state** until the download has finished:
     a save replaces the file the browser is reading, and the download
     would fail.

The file is named like `vetro-phone-<system>-<date>.vetrophone` and is
about as big as the saved phone (0.7 GB, more after you install large
apps).

**The file holds everything in your phone**: its apps, their data, any
account you signed in to, files and photos. Keep it as you would keep the
phone itself, and do not share it.

## Import

1. Open the page with the same system and the same device profile as the
   phone in the file, and wait until the phone is running.
2. Click **Import saved phone** under **Tools** and choose the file.
3. Vetro checks the file. If the import would replace a phone, the line
   next to the button says what is in the file (when it was saved, its
   size) and what it replaces (the phone saved in this browser, and when,
   or that there is none), with two buttons: **Replace my phone** and
   **Cancel**. Cancel changes nothing. There is no question when this
   browser has no saved phone and you have not used the one running yet.
4. Vetro writes the file; the line shows how far it is. When it is done
   the page reloads and the phone from the file comes back, as it was when
   it was saved.

The import **replaces** the phone saved in this browser for that system and
profile, and the phone running now: neither can be brought back. To keep
it, click **Cancel**, then **Export saved phone** (and **Save state** first
for what you did since its last save), and import again.

Before anything is written, Vetro checks that the file is a phone exported
from Vetro, that it is whole, that it is for the system, device profile and
Vetro version this page runs, and that the browser has room for it. If a
check fails, the line next to the button says why in a sentence, and
**your saved phone is not changed**. The same is true if the import is
interrupted (the tab closed, the browser ended): the next visit resumes the
phone you had before.

| What the page says | What to do |
|---|---|
| This file is not a phone exported from Vetro | Choose the `.vetrophone` file. |
| This file is incomplete, or damaged | The copy was cut or changed: download or copy it again. |
| This file holds a phone of system X, and this page runs system Y | A saved phone runs only on the system it was saved with. If system X is still offered, choose it (System, with `?advanced=1` in the address) and import again. |
| ... another device profile | Choose that profile, then import again. |
| ... a version of Vetro whose saved phones this page cannot read | The way Vetro saves phones has changed since the export; the file cannot be used with this version. |
| There is not enough room in this browser's storage | Free disk space, or delete saved data you do not need. The import needs the file's size free, because your current phone stays until the new one is whole. |

## Limits

- The Linux demo with persistent disks (the default for Linux) keeps its
  disk apart from its saved state, and cannot be exported yet. With
  `persist=0` in the address it can.
- A file works only while its system image is published and Vetro saves
  phones the same way. Both are named in the file.
- Exports and imports are tested in Chrome (desktop). Firefox and Safari
  use the download and the same import, but they are not tested.
