# ADR 0097 — A saved phone exported to a file and imported back

- Status: accepted (M6, 2026-12-19, branch `web/snapshot-export-import`).
  Extends ADR 0052 (the visitor's saved phone), 0087 (a saved phone keeps
  its image), 0088 (a save without room is refused) and 0091 (the kill-safe
  swap of a save). No change to the snapshot format the machine writes
  (`vetro-snapshot` version 4) or to vetro-wasm: the file carries the
  store's own `<key>.snap` bytes unchanged.

## Context

A visitor's saved phone lives only in the browser's origin-private storage
(OPFS, `vetro-snapshots/<key>.snap` and `<key>.json`, `web/node/persist.mjs`).
Clearing the site's data, another browser or another computer loses it.
`docs/research/post-launch-roadmap.md` item 8 asks for an export to a file
and an import back, streamed (a saved phone is about 0.7 GiB, 1-2 GiB after
large installs), with the imported file treated as untrusted input.

What a saved phone is, read from the code on 2026-12-19 (`cbe4ebf`):

- **Android**: one snapshot, `<key>.snap` plus its metadata `<key>.json`.
  The guest's disk writes are inside the snapshot (no separate overlay,
  ADR 0088 amendment). Next to it, optional hints that are not part of the
  phone: `<key>.jit` (ADR 0063) and `<key>.noprefetch`.
- **The Linux demo** with persistent disks keeps each disk's overlay apart
  (`vetro-overlays/*.cow`, ADR 0017) and the snapshot is valid only with
  the overlays at the generations it names (`staleReason`). With
  `persist=0` the snapshot alone is the machine.

The storage key (`savedPhoneKey`) is the machine key (image, boot images,
disk map, profile, RAM, devices, snapshot format and configuration hash),
plus the prebuilt source for an app's phone (ADR 0052).

## Decision

### 1. The file format: `vetro-phone` version 1

```
offset 0   8 bytes  magic "VETROPHN"
offset 8   u32 LE   file format version (1)
offset 12  u32 LE   header length H (2 ... 1 MiB)
offset 16  H bytes  header, UTF-8 JSON
offset 16+H         the parts, in the header's order, back to back
```

The header, written before any part (so everything is stated up front):

```json
{
  "format": "vetro-phone", "version": 1,
  "exportedAt": "2026-12-19T10:00:00.000Z",
  "os": "android",                       // or "linux"
  "image": "aosp-0.3 c60d1ad",           // the image's manifest version (Android), else null
  "key": "<storage key>",                // where the store keeps it (savedPhoneKey)
  "machineKey": "<machine key>",         // snapshotKey of the key parts
  "keyParts": { ... },                   // the key's parts, only to explain a mismatch
  "snapshot": { "format": 4, "configHash": "<16 hex digits>" },
  "meta": { ... },                       // the store's <key>.json, as saved
  "parts": [ { "name": "snapshot", "size": 759169024,
               "chunk": 16777216, "sha256": ["<64 hex>", ...] } ]
}
```

- The one part of version 1 is the store's `<key>.snap`, byte for byte: no
  second snapshot format. Its hashes are SHA-256 of 16 MiB pieces (the
  prebuilt snapshots' `PREBUILT_CHUNK` and their per-chunk list, ADR 0031),
  so both sides hash with WebCrypto without holding the file whole
  (WebCrypto has no incremental digest).
- The file's length is exactly `16 + H + sum(part sizes)`.
- File name: `vetro-phone-<image or linux>-<date>.vetrophone`.

The hashes detect a damaged or cut copy, not a crafted file: whoever writes
the file writes its hashes too. Against a crafted file the defence is the
same as for any snapshot: the machine's parser refuses truncated and damaged
snapshots cleanly (`crates/vetro-machine/tests/snapshot_versions.rs`).

### 2. What is exported

The last save of the phone the page runs (its storage key), not the live
machine: the export says when that save was taken and that what was done
after it is not in the file (Save state first to include it). A phone whose
disks are kept apart (the Linux demo with persistent overlays: a
`meta.generations` entry not null) is refused in version 1 with a sentence;
a later version can add the overlays as parts. The JIT and prefetch hints
are not exported (hints, rebuilt on their own).

### 3. Streaming, and which browser gets what

Chosen on 2026-12-19 from what each browser offers (and measured, below):

- **Chrome and Edge** (`showSaveFilePicker`): the page asks where to save,
  hands the file handle to the machine's Worker, and the Worker writes the
  header and the snapshot through `createWritable()` in 16 MiB pieces
  (each re-hashed against the header as it goes). Saves are held for the
  whole export, so the file cannot change under it.
- **Firefox and Safari** (no `showSaveFilePicker`), and a page where the
  picker is refused (an embedded phone): a `Blob` made of the header and the
  OPFS file itself (`FileSystemFileHandle.getFile()`, a file on disk, not
  its bytes in memory), downloaded through an `<a download>` link. Nothing
  is copied: the browser reads the OPFS file as it downloads. The page
  cannot know when that download ends, so saves are held only while the
  hashes are computed; a save that replaces the snapshot during the
  download makes the browser report the download as failed, and the page
  says so before it starts ("do not save until it has finished").
- **Not chosen:** a download streamed through a service worker (the page's
  service worker, `coi-serviceworker`, exists only for isolation; a fetch
  route for downloads is more code in the most sensitive script, and
  Safari ends a service worker's long response unpredictably); a copy of
  the export assembled in OPFS first (a second 0.7-2 GiB on the visitor's
  disk for nothing the Blob above does not give).

Import is the same everywhere: an `<input type="file">` gives a `File`
(disk-backed in every browser), posted to the Worker (a handle, not its
bytes), read 16 MiB at a time into one buffer through the Blob's byte
stream (a BYOB reader; a plain reader's pieces copied, or `arrayBuffer()`,
where there is none). Reading each piece with `slice(a, b).arrayBuffer()`
(a new 16 MiB buffer each) and then with the stream's own pieces left the
page holding 363 MiB more on a 707 MiB import (measured below): the
buffers are collected late in the machine's Worker.

The size is shown before the download starts: the first click on
**Export** computes the header (a read of the saved phone, about one
second per GiB) and the button then says "Download (724 MiB)".

### 4. Import: everything checked before anything is written

In this order, each refusal a sentence the visitor understands
(`refusalText` in `web/node/phonefile.mjs`), all ending "Your saved phone
was not changed.":

1. **Format and version**: the magic, version 1 (a newer one: "exported by
   a newer version of Vetro, reload the page"), a header length within
   1 MiB, the header's JSON and every field's type, one part named
   `snapshot`, 16 MiB chunks, one 64-hex-digit hash per chunk.
2. **Sizes**: the declared sizes against the file's real length (shorter:
   "incomplete"; longer: "longer than it says"), a part of at most 8 GiB
   (more than a wasm32 machine can save), `meta.size` equal to the part.
3. **Identity** (ADR 0087): another operating system, another image ("This
   file holds a phone of system X, and this page runs system Y. A saved
   phone runs only on the system it was saved with"), another snapshot
   format, another device profile (screen, RAM), another app's phone, or
   any other machine key; the key is the rule, the key parts only say why.
4. **The snapshot's own header** (its first 36 bytes): `VETROSNP`, the
   format version and configuration hash this machine writes, the length
   it states equal to the part's size.
5. **Room** (ADR 0088): `navigator.storage.estimate()` must leave the part
   plus 64 MiB free; the previous saved phone stays until the swap, so the
   room needed is the whole file.
6. **Hashes**, piece by piece as the part is written: a piece that does not
   match stops the import ("damaged at 312 MiB").

The metadata is untrusted too: only known fields of the right type are kept
(`importMeta`); `from` (where the JIT hint and prefetch list are fetched,
ADR 0052) only if it is on the image's own origin; a phone whose disks are
kept apart is refused.

### 5. Import goes through the save's swap

The part is written to `<key>.new` and put in place by the same `#swap`
that makes a save kill-safe (ADR 0091), through `SnapshotStore.importTarget`
(which refuses a browser whose OPFS cannot move a file, where the swap
would not be safe). A refused, failed or interrupted import leaves the
saved phone exactly as it was; a kill inside the swap leaves the old phone
or the new one, whole (`#recover`).

While an export or an import runs, the page's own saves wait (and an
import waits for a save in progress to finish). After an import the Worker
takes no save at all (the running machine would overwrite what was just
imported) and the page reloads, which restores the imported phone by the
ordinary path. An import is refused while the phone is still arriving
(lazy restore, ADR 0078) or before the machine runs.

### 6. Amendment (2026-12-19): the import asks before it replaces

An import replaces, for good, the phone saved in this browser and the
running session; a wrong file chosen by mistake must not cost the
visitor their phone. After the checks that write nothing (1-5 above:
`checkPhoneFile`), the page stops and says in the status line next to the
buttons what the file holds (when its phone was saved, its size) and what
it replaces (the phone saved in this browser and when, or that there is
none; that it cannot be brought back; that Export keeps a copy first),
with two buttons, **Replace my phone** and **Cancel**: not a browser
`confirm()` dialog. Cancel changes nothing (the Worker drops the File it
was given). Replace runs the import, whose checks are made again. No
question when there is no saved phone in this browser and the visitor has
not used the running one (no input since it started). Tests: the Chrome
round trips answer Cancel (the saved phone's files hashed before and after,
equal; the session still answers) and then Replace.

## Measured

The default phone (tablet profile, image 160cb2d, 4 cores) on GitHub's
hosted `ubuntu-24.04` runners, headless Chrome,
`tests/web/android-snapfile.mjs` through `phone-tests`, 2026-12-19. The
saved phone is 707 MiB; the file 741,668,876 bytes (header 94 KiB).
"Page held" is the peak above the start of the JS heaps and ArrayBuffer
backing stores of the page and all its Workers (`Runtime.getHeapUsage`);
Chrome's RSS (all its processes) moves by 78-147 MiB in 10 s with the phone
running alone, so it is reported, not checked.

| Step | Time | Page held (ArrayBuffers) | Chrome's RSS, peak above start |
|---|---|---|---|
| Export: read and hash (first click) | 1.0-2.0 s | | |
| Export through the picker | 3.0-5.0 s | 78-84 MiB | 32-264 MiB |
| Export through the download | 2.5-5.0 s | 20-40 MiB | 30-115 MiB |
| Phone running alone, 10 s (control) | | 70-125 MiB | 78-151 MiB |
| Import, `arrayBuffer()` per piece | 10.2-11.2 s | | 272-407 MiB |
| Import, the stream's own pieces | 7.5 s | 363 MiB | 420 MiB |
| Import, BYOB into one buffer | 9.3-9.5 s | 124-133 MiB | 166-187 MiB |

Runs: 50425887861, 50426375091, 50426945899 (before the buffer change),
50432934939 (stream pieces), 50435099585 and 50436686878 (BYOB). With the
phone running, what the page holds moves as much on its own as during an
export or an import (the control row). After the import the page reloads,
restores the phone from the browser's storage and adb reads the marker
written before the export.

The Linux demo (1 core, 96 MB of random bytes in its RAM, a 103 MiB file;
`tests/web/browser-snapfile.mjs` in CI run 50440530489, arm runner), where
the machine is quiet: the page held 32 MiB more during the picker export
(the hashing buffer and the write's), 0 during the download, 16 MiB during
the import (its one buffer), 0 over 10 s alone; an import cut by a crash
after 32 MiB left the previous save, the imported machine had the same MD5
of the 96 MB in its RAM.

## Consequences

- A visitor can keep their phone outside the browser and bring it back in
  another browser profile or on another computer, as long as the image it
  was saved on is still published and Vetro's snapshot format has not
  changed (the file says which; a mismatch is refused with words, never
  restored wrongly).
- The file is the visitor's data in clear (everything the phone holds):
  the user page says so.
- A Firefox or Safari export can fail if a save replaces the snapshot
  during the download (stated on the page). Neither browser is tested in
  CI (roadmap item 9).

## Tests

- `node tests/web/unit.mjs` (Node, no browser): the header round trip;
  refusals for truncated, malformed, wrong-format, wrong-version,
  wrong-image, wrong-profile, lying-size, oversized and damaged inputs;
  `importMeta`; an import cut at every file operation (`KillableDir`)
  leaves the old phone or the new one whole, and a refused or failed
  import leaves it untouched; the reader's memory over a 512 MiB synthetic
  file.
- `tests/web/browser-snapfile.mjs` (CI `pages` job, headless Chrome, the
  Linux demo): export through the picker and through the download, the
  page's memory measured during both; the origin's storage wiped; a
  truncated file refused; the question answered Cancel (the saved phone
  byte for byte as before, the shell answers); an import cut by a renderer
  crash leaves the phone as it was; the file imported, the page reloads,
  the guest is where it was (its console and a file in its RAM).
- `tests/web/android-snapfile.mjs` (phone-tests workflow on a hosted
  runner): the same round trip with the default Android phone, a marker
  file in `/data` read back with adb after the import.
