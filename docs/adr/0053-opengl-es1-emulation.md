# ADR 0053 — OpenGL ES 1 on the accelerated path

- Status: accepted (M10, 2026-11-30). Extends ADR 0037 (accelerated guest
  graphics). Interface: `docs/specs/gfxstream.md` ("OpenGL ES 1", the
  snapshot version).

## Context
Apps that draw with OpenGL ES 1.x (Java's `GL10` through `GLSurfaceView`,
old games, simple 2D puzzles) showed a black screen on the accelerated
path. The guest's `libGLESv1_CM_emulation` encodes ES1 calls with opcodes
1024..2047, and the decoder had tables only for renderControl and GLES2/3:
every ES1 call was skipped by length. The EGL configs advertise ES1, so the
app's context was created without error and then drew nothing. Found with
Flowit (F-Droid), taken off the live demo page for it; the embed issue to
ArchiveBox says it is being worked on.

WebGL2 has no fixed-function pipeline. Upstream's host has two answers: the
old translator onto desktop GL's compatibility profile, which WebGL does
not have, and `CoreProfileEngine`, which emulates ES1 on a core profile
with generated shaders.

## Decision
1. **Tables.** `tools/gfxstream/gen-tables.py` also generates GLES1's table
   from upstream's `codegen/gles1` specs of the same tag (android-15.0.0_r36),
   base opcode 1024.
2. **Forward what is shared.** An ES1 call whose GLES2 twin (same name, or
   the name without `OES`) has the same wire format goes to the GLES2
   handler unchanged: about 100 calls plus the framebuffer and blending OES
   aliases. Fixed-point forms of GLES2 calls are converted to float.
3. **Emulate the fixed function on GLES2.** `gl::es1` keeps the state WebGL
   lacks per ES1 context (matrix stacks, texture environments, alpha test,
   fog, point size, GENERATE_MIPMAP) and, at each draw, picks a generated
   GLSL ES 1.00 program from a key of that state, created through the GLES2
   handlers as an ordinary program of the context's share group, and sends
   its changed uniforms. Client arrays map onto fixed attribute locations;
   the current color, normal and texture coordinates are those attributes'
   current values, which is ES1's meaning. Everything therefore reaches the
   executor as GLES2 ops: the JS executor, the replay and the native
   recorder do not change.
4. **Snapshots.** The gfxstream snapshot goes to version 3 (version 2 plus
   the ES1 state of the contexts that have one). Version 2 is still read,
   so the published prebuilt snapshots keep working; the generated programs
   are restored like the guest's own.
5. **Scope of this slice.** What 2D and simple 3D apps use: matrices,
   colors, textures with the five classic environments by base format,
   alpha test, fog, GL_FIXED client arrays, GENERATE_MIPMAP. Lighting and
   materials, clip planes, logic ops, point sprites, texture coordinate
   generation, GL_COMBINE (drawn as MODULATE), OES_draw_texture (not
   advertised, so apps fall back to quads) and GL_FIXED arrays in buffer
   objects are accepted and logged once; they come in later slices.

## Consequences
- ES1 apps draw on WebGL2. `tests/web/gl.mjs` replays an ES1 frame in
  Chrome and compares it with the expected image; `cargo test -p
  vetro-gfxstream` checks the op stream and the snapshot round trip.
- One extra uniform upload pass per ES1 draw, skipped for unchanged values.
- An ES1 app that relies on lighting draws unlit until the next slice.

## Addendum (2026-11-30, second slice)
Lighting (eight lights, material, light model, color material,
normalization, two sides) and point sprites are emulated: per-vertex
lighting in the generated vertex shader, light positions and spot
directions transformed into eye coordinates when they are set, the normal
matrix computed on the host. Program keys become 64-bit and the gfxstream
snapshot goes to version 4 (2 and 3 still read). Still logged and not
emulated: clip planes, logic ops, point parameters, texture coordinate
generation, GL_COMBINE, OES_draw_texture, the matrix palette, GL_FIXED
arrays in buffer objects. `tests/web/gl.mjs` checks a lit frame in WebGL2.

## Addendum (2026-11-30, third slice)
GL_COMBINE (all functions, sources, operands and scales) and one user clip
plane are emulated; program keys become 128-bit (the combine setup of each
unit above bit 64) and the gfxstream snapshot goes to version 5 (2 to 4
still read). A bug of the first slice is fixed on the way: the scalar
glTexEnv forms were read as the vector forms ("glTexEnvi" contains a 'v'),
so any environment mode other than the default MODULATE was ignored.
OES_draw_texture stays unadvertised (apps fall back to quads), and GL_FIXED
arrays in buffer objects, texture coordinate generation, logic ops and
point parameters stay logged.

