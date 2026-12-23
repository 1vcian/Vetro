# Memory scanner and VM pause

The **Memory** tab, under **Tools** → analysis panels, is an out-of-band process memory scanner, live value editor, freezer, and hex viewer (GameGuardian / Cheat Engine style). It runs entirely in the emulator outside the guest: nothing is injected into Android and no root agent runs inside the app. Reading leaves no trace inside the guest; a value you set or freeze is written into the app's memory, where the app sees it.

> **Browser emulator only:** the Memory Scanner and VM Pause/Play inspect and freeze guest RAM directly inside Vetro's WebAssembly emulator, so they are **not yet available** when running Android natively on your computer through [Vetro Connect](where-it-runs.md#on-your-computer-with-vetro-connect).

## Pausing and resuming the phone

Click **⏸ Pause** (next to the screen controls or inside the **Memory** tab) to freeze the entire virtual machine at the exact instruction: all virtual CPU cores stop and the guest clock stops advancing. Click **▶ Play** to resume from the exact same state.

You can scan, refine, inspect hex dumps, and write modified values both while the phone is **paused** and while it is **running**.

## How it works

The first time you open the **Memory** tab, Vetro loads the Android kernel's symbol table (`kallsyms`) and type layout (`BTF`) from the image's `boot.img` and caches it in your browser's OPFS storage. From there, Vetro walks the kernel's `init_task` process list, each process's Linux 6.6 `maple_tree` VMA mappings, and ARM64 stage-1 page tables directly in guest physical RAM.

## Selecting a process

Use the searchable process box to find any running Android process by app name, package ID, PID, or tag:

- User-installed apps (from F-Droid, Featured, or drag-and-drop APKs) are **pinned to the top and highlighted in green** with an `INSTALLED` badge and their display name (for example `Flowit — Block Puzzle · com.bytehamster.flowitgame`).
- Installed apps that are **not running** are listed too, greyed, with an **Open** button (Enter on the highlighted row does the same): an app has memory to scan only while it runs. Once you open one, from this list or from its card, the list is read again by itself every 2 seconds until the app's process appears, for about a minute at most; an app opened from this list is then selected.
- **Refresh processes** reads the list again at any time, for example after you started an app on the phone's own screen.

## Scanning, refining, editing, and freezing

1. Pick a target process and a value type: **Any (Auto)** (default — scans Int32, Int64, Int16, Float, and Double in a single pass, or UTF-8 for text, and labels each hit with its matched type), **Int32 (Dword)**, **Int64 (Qword)**, **Int16 (Word)**, **Byte (U8)**, **Float (F32)**, **Double (F64)**, **Text (UTF-8)**, or **Hex bytes**.
2. Leave **writable only** checked to focus on heap, stack, and Dalvik/ART spaces (faster and avoids read-only code/libraries).
3. Enter the current value (for example a score, counter, or health value) and click **New scan**.
4. Play or interact with the app until the value changes, then narrow down the matches with:
   - **Exact**: match the new value typed in the input;
   - **Changed** / **Unchanged**: keep addresses whose value changed (or stayed the same) since the previous scan;
   - **Increased** / **Decreased**: keep numeric values that went up or down;
   - **Refresh**: re-read current values of all remaining matches without filtering.
5. Once narrowed down:
   - **Modify (`Set`)**: type a new value (for example `9999`) and click **Set** to patch guest physical RAM live.
   - **Freeze**: check the freeze box to keep re-writing that value automatically while the phone runs.
   - **Hex**: open a 128-byte live hex + ASCII dump centered around that virtual address.

Click **Reset** to clear stored matches and release all active freezes.
