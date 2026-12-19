# ADR 0096 — The GPU snapshot test hands over every readback batch

- Status: accepted (M4, 2026-12-18).

## Context

`tests/web/gl.mjs` turned red once CI really ran it (ADR 0094): "after
snapshot and restore the redraw differs in 9216 bytes". It passes at
b32220b~1 and fails from b32220b on (run 50353938181), on arm64 and x64.

b32220b (ADR 0088 step 2) made a save read the GPU's contents back one item
per batch instead of all items in one batch. The product follows that
change: the page's executor (`JsExecutor`, `vetro_host.gl_execute`) runs
every batch synchronously and fills its reads, each read op restores the GL
bindings it touched (`#readTexture`, `#readLevel`, `#withBuffer` in
`web/app/gl.mjs`), and the file is the same byte for byte.

The test harness did not follow it. The snapshot test runs in two phases:
phase A replays the scene and the save's readbacks in Chrome, phase B (the
`snapshot` example, in Rust) saves again with the bytes phase A read back.
Phase A kept only the **last** batch's bytes, and phase B's `Scripted`
executor answered only its **first** batch with them, silently, leaving the
other batches zeros. With the scene's five items (save batches, in order:
colour buffer 7, 64x64; colour buffer 8, the 16x16 external texture; a 4x4
texture level; the 8-byte index buffer; the window surface, 64x64), colour
buffer 7 got the surface's pixels and the external texture, the level, the
index buffer and the surface got zeros. After the restore the redraw draws
its quad with zero indices (a degenerate strip: nothing drawn) over a
surface restored as zeros. The exact count of 9216 bytes was not derived by
hand; gl.mjs passing with the fix confirms the cause.

## Decision

- `snapshot save` writes the save's batches after the scene and
  `snap-a-save.json` with the index of the first of them; phase A
  concatenates the bytes of every batch from there, in order; gl.mjs checks
  there is more than one.
- `Scripted` answers each batch with the next slice of those bytes, panics if
  the readbacks ask for more than phase A read back, and the example checks
  that all of them were used: a mismatch of the protocol stops the test with
  its reason instead of becoming a pixel difference.
- A unit test of the product (`a_save_writes_each_item_with_its_own_bytes`,
  `crates/vetro-gfxstream/src/tests.rs`) fills every read with the id of the
  object it reads and checks each saved item carries its own object's
  bytes; the existing fake executor filled every batch the same way and
  could not tell items apart.

No change to the save, the restore or the snapshot format (version 4).

## Consequences

- Phones saved by visitors since b32220b, and the ready-made phones of image
  160cb2d, are not affected: the fault was in the test's harness only.
- The capture test in gl.mjs (`snapshot capture`) used the same protocol and
  gets the same fix.
