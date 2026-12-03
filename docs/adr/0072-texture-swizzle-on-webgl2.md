# ADR 0072 — Texture swizzle on WebGL2

- Status: accepted (M10, 2026-12-03). Builds on ADR 0037 (the gfxstream op
  stream on WebGL2) and 0071 (the GL error checks that found it).

## Context
GLES 3.0 has per-texture swizzle (`GL_TEXTURE_SWIZZLE_R/G/B/A`, values
`GL_RED`, `GL_GREEN`, `GL_BLUE`, `GL_ALPHA`, `GL_ZERO`, `GL_ONE`); WebGL2
does not expose it, so `texParameteri` with those names raises
`INVALID_ENUM` and does nothing. The always-on GL error checks (ADR 0071)
found it at once on Android 15: `TexParameteri INVALID_ENUM 0xde1 0x8e42
0x1903` (`GL_TEXTURE_SWIZZLE_R` = `GL_RED`), 132-172 times per session.

Who sets it, and to what: Skia's Ganesh GL backend, `GrGLGpu::bindTexture`
(Android 15's `external/skia`, the same in Chromium's m120 Skia). On a
texture's first bind (and after a context reset), when the context has
texture swizzle (GLES >= 3.0, which the decoder reports), it sets the four
components to the **identity**: `R=GL_RED, G=GL_GREEN, B=GL_BLUE,
A=GL_ALPHA`, and nothing else ever: `NonsamplerState::fSwizzleIsRGBA` is
always true. Skia applies its read swizzles (an R8 texture read as alpha,
`000r`; gray, `rrr1`; RGB888x, `rgb1`) in the shaders it generates, not
through the texture. HWUI, SurfaceFlinger's RenderEngine and WebView all
draw through Skia. So the error was noise, not a wrong picture: WebGL2
samples every texture with the identity, which is what was asked.

Measured on Android (below): no swizzle other than the identity in a whole
session (install, taps, a WebView page, Settings scrolled).

## Decision
- The decoder keeps every swizzle the guest sets in the texture's record
  (`TexInfo::params`, as before: snapshots keep it, and a future emulation
  would find it), but never sends `GL_TEXTURE_SWIZZLE_*` to WebGL2
  (`gl::texture_swizzle`, `Gl::tex_param`), live or when a snapshot's
  restore (or a capture's keyframe) sets a texture's parameters again.
- The identity is exact: it is what WebGL2 samples with.
- Any other swizzle cannot be applied: it is logged once per parameter and
  value (`texture swizzle 0x8e45 = 0x1903 not applied ...`, in the page's
  console as `vetro-gl:` and in `vetroState.gpu.log`), so an app that
  relies on one is seen. `tests/web/android-chrome.mjs` prints those lines
  and fails if a swizzle reaches WebGL2 again.

## Alternatives
- **Emulate any swizzle in the shaders** (rewrite each `texture()` of a
  sampler, a program variant per combination of the swizzles of the
  textures bound to its samplers, chosen at each draw, with the uniforms
  copied between variants): exact for every mapping, but a large piece of
  machinery (and a per-draw lookup) for something no Android 15 component
  uses. Taken up if the log above ever shows a swizzle that matters.
- **Convert the data at upload** (an R8 texture swizzled to alpha uploaded
  as ALPHA): the swizzle is set after the texture's storage exists (Skia
  sets it at the first bind), so the texture would have to be recreated,
  and ALPHA is not renderable while Skia draws into R8 masks.
- **Lower the reported GLES version** so that Skia skips the swizzle: it
  would turn off the rest of GLES 3.0 too.

## Snapshots
The record is unchanged (the parameters were already saved), so the
gfxstream snapshot format (version 7) and the snapshot keys of the
published ready-made snapshots do not change. Those snapshots hold the
identity swizzles of their textures; restoring them no longer sends them to
WebGL2.

## Measurements
- Cost: none on the decoder's path (a range check on the parameter name;
  four ops fewer per new texture); `tests/web/gl.mjs` unchanged.
- Android 15 from the prebuilt snapshot on hosted runners (the nightly
  `android` job's session: install, taps, navigation keys, a WebView page,
  Settings scrolled), main (178ae7a) against this change, same day:
  - main: `TexParameteri INVALID_ENUM 0xde1 0x8e42 0x1903`, 136 and 152
    times (132 in ADR 0071's run), the only error kind;
  - this change, two runs: no swizzle error, and the decoder logged no
    swizzle other than the identity ("texture swizzles not applied:
    none"); the capture taken while Settings scrolled replays to the
    page's last frame (0 of 576,000 pixels differ), as before.
  - With the swizzle gone, the checks show what it hid: one batch per
    session with `INVALID_OPERATION` that the probe could not name (it did
    not come back while every op was checked). Not this ADR's; a follow-up.
- The image did not change and could not: WebGL2 had been ignoring the
  identity, which is what it samples with.

## Tests
- `texture_swizzle_is_kept_but_never_set_on_webgl` (vetro-gfxstream): the
  identity, through `glTexParameteri` and `glTexParameteriv`, reaches no op,
  live or at a snapshot's restore, and comes back in the record; a swizzle
  that is not the identity (also through `glTexParameterf`) is logged.
- The synthetic scene (`guest::scene`, `tests/web/gl.mjs` in Chrome) sets
  Skia's identity swizzle on the texture it samples: no GL error, the image
  is the expected one. Without the change the scene's GL error check fails.
- `tests/web/android-chrome.mjs`: no `TexParameter*` error on a swizzle
  name in a real Android session.
