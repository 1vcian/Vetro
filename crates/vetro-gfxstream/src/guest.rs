//! A guest stand-in for tests and tools: encodes renderControl/GLES calls
//! like emugen's encoders and talks through pipes on virtio-gpu 3D
//! resources, as `libEGL_emulation` over `virtio-gpu-pipe` does. Also the
//! synthetic scene of the rendering test (`examples/scene.rs`,
//! `tests/web/gl.mjs`).

use vetro_platform::virtio::gpu::{Backing, Box3d, Create3d, Rect, Renderer3d, Transfer3d};
use vetro_platform::virtio::{GuestRam, RamError};

use crate::exec::GlExecutor;
use crate::tables::{GLES1, GLES1_BASE, GLES2, GLES2_BASE, RC, RC_BASE, gles2 as g, rc};
use crate::wire::P;
use crate::{Gfxstream, formats};

/// Guest memory for the pipes' backing.
pub struct Ram(pub Vec<u8>);

impl GuestRam for Ram {
    fn read(&self, addr: u64, buf: &mut [u8]) -> Result<(), RamError> {
        let a = addr as usize;
        buf.copy_from_slice(self.0.get(a..a + buf.len()).ok_or(RamError { addr, len: buf.len() })?);
        Ok(())
    }
    fn write(&mut self, addr: u64, data: &[u8]) -> Result<(), RamError> {
        let a = addr as usize;
        self.0.get_mut(a..a + data.len()).ok_or(RamError { addr, len: data.len() })?.copy_from_slice(data);
        Ok(())
    }
}

/// An argument of [`call`].
pub enum V<'a> {
    S(u64),
    B(&'a [u8]),
    O(u32),
}

/// One call encoded like emugen's encoders.
pub fn call(op: u32, args: &[V<'_>]) -> Vec<u8> {
    let spec = if op >= RC_BASE {
        &RC[(op - RC_BASE) as usize]
    } else if op >= GLES2_BASE {
        &GLES2[(op - GLES2_BASE) as usize]
    } else {
        &GLES1[(op - GLES1_BASE) as usize]
    };
    assert_eq!(spec.params.len(), args.len(), "{}", spec.name);
    let mut body = Vec::new();
    for (p, a) in spec.params.iter().zip(args) {
        match (p, a) {
            (P::S1, V::S(v)) => body.push(*v as u8),
            (P::S2, V::S(v)) => body.extend_from_slice(&(*v as u16).to_le_bytes()),
            (P::S4, V::S(v)) => body.extend_from_slice(&(*v as u32).to_le_bytes()),
            (P::S8, V::S(v)) => body.extend_from_slice(&v.to_le_bytes()),
            (P::In, V::B(b)) => {
                body.extend_from_slice(&(b.len() as u32).to_le_bytes());
                body.extend_from_slice(b);
            }
            (P::Out, V::O(n)) => body.extend_from_slice(&n.to_le_bytes()),
            _ => panic!("argument kind for {}", spec.name),
        }
    }
    let mut p = op.to_le_bytes().to_vec();
    p.extend_from_slice(&((body.len() + 8) as u32).to_le_bytes());
    p.extend(body);
    p
}

const PIPE_BASE: u64 = 0x1000;
const PIPE_SIZE: u32 = 1 << 20;
/// Backing of the ColorBuffer resources (after the pipes).
const CB_BASE: u64 = 40 << 20;

/// A guest with one pipe per virtio context.
pub struct Guest {
    pub gfx: Gfxstream,
    pub ram: Ram,
    /// Per context, where the next write goes in the pipe buffer: like
    /// upstream `VirtioGpuPipeStream`, writes follow each other in the
    /// buffer (the transfer box's x is the offset) until a read or a wrap.
    written: std::collections::BTreeMap<u32, u32>,
}

impl Guest {
    pub fn new(exec: Box<dyn GlExecutor>) -> Self {
        Self {
            gfx: Gfxstream::new(exec, (1280, 800)),
            ram: Ram(vec![0; 64 << 20]),
            written: Default::default(),
        }
    }

    /// Opens virtio context `ctx` with its pipe resource (id 100 + ctx) and
    /// connects to `service`.
    pub fn open(&mut self, ctx: u32, service: &str) {
        self.gfx.context_create(ctx, 0, b"test").unwrap();
        let res = 100 + ctx;
        let args = Create3d {
            target: 0,
            format: 64,
            bind: 1 << 17,
            width: PIPE_SIZE,
            height: 1,
            ..Create3d::default()
        };
        self.gfx.resource_create(res, &args).unwrap();
        self.gfx.context_attach(ctx, res);
        let mut s = service.as_bytes().to_vec();
        s.push(0);
        self.send(ctx, &s);
    }

    fn ents(ctx: u32) -> [(u64, u32); 1] {
        [(PIPE_BASE + u64::from(ctx) * u64::from(PIPE_SIZE), PIPE_SIZE)]
    }

    pub fn send(&mut self, ctx: u32, data: &[u8]) {
        let ents = Self::ents(ctx);
        let mut pos = self.written.get(&ctx).copied().unwrap_or(0);
        if data.len() as u32 > PIPE_SIZE - pos {
            pos = 0;
        }
        let mut b = Backing::new(&mut self.ram, &ents);
        b.write(u64::from(pos), data);
        let t = Transfer3d {
            bx: Box3d { x: pos, w: data.len() as u32, h: 1, d: 1, ..Box3d::default() },
            ..Transfer3d::default()
        };
        self.gfx.transfer_to_host(ctx, 100 + ctx, &t, &mut b).unwrap();
        self.written.insert(ctx, pos + data.len() as u32);
    }

    pub fn recv(&mut self, ctx: u32, n: usize) -> Vec<u8> {
        self.written.insert(ctx, 0);
        let ents = Self::ents(ctx);
        let mut b = Backing::new(&mut self.ram, &ents);
        let t = Transfer3d {
            bx: Box3d { x: 0, w: n as u32, h: 1, d: 1, ..Box3d::default() },
            ..Transfer3d::default()
        };
        self.gfx.transfer_from_host(ctx, 100 + ctx, &t, &mut b).unwrap();
        let mut out = vec![0; n];
        b.read(0, &mut out);
        out
    }

    pub fn u32(&mut self, ctx: u32) -> u32 {
        u32::from_le_bytes(self.recv(ctx, 4).try_into().unwrap())
    }

    /// A gralloc-like ColorBuffer resource `res` of `w`x`h`.
    pub fn color_buffer(&mut self, res: u32, format: u32, w: u32, h: u32) {
        let args = Create3d {
            target: 2,
            format,
            bind: formats::VIRGL_BIND_RENDER_TARGET
                | formats::VIRGL_BIND_SAMPLER_VIEW
                | formats::VIRGL_BIND_SCANOUT,
            width: w,
            height: h,
            depth: 1,
            array_size: 1,
            ..Create3d::default()
        };
        self.gfx.resource_create(res, &args).unwrap();
    }

    fn cb_ents(res: u32) -> [(u64, u32); 1] {
        [(CB_BASE + u64::from(res % 16) * (1 << 20), 1 << 20)]
    }

    /// The guest writes `px` (rows of `stride` bytes) into the buffer and
    /// flushes it to the host, like gralloc unlock after a CPU write.
    pub fn upload(&mut self, res: u32, w: u32, h: u32, stride: u32, px: &[u8]) {
        let ents = Self::cb_ents(res);
        let mut b = Backing::new(&mut self.ram, &ents);
        b.write(0, px);
        let t = Transfer3d { bx: Box3d { x: 0, y: 0, z: 0, w, h, d: 1 }, stride, ..Transfer3d::default() };
        self.gfx.transfer_to_host(0, res, &t, &mut b).unwrap();
    }

    /// The buffer read back into guest memory (gralloc lock for a CPU read).
    pub fn download(&mut self, res: u32, w: u32, h: u32, bpp: u32) -> Vec<u8> {
        let ents = Self::cb_ents(res);
        let mut b = Backing::new(&mut self.ram, &ents);
        let t = Transfer3d {
            bx: Box3d { x: 0, y: 0, z: 0, w, h, d: 1 },
            stride: w * bpp,
            ..Transfer3d::default()
        };
        self.gfx.transfer_from_host(0, res, &t, &mut b).unwrap();
        let mut out = vec![0; (w * h * bpp) as usize];
        b.read(0, &mut out);
        out
    }
}

/// Size of the scene's window.
pub const SCENE_SIZE: u32 = 64;

/// The synthetic scene of the rendering test, driven the way SurfaceFlinger
/// drives gfxstream: a window surface on an RGBA8888 buffer (resource 7), a
/// clear, a scissored clear of the bottom-left quadrant, and a BGRA8888
/// buffer (resource 8, written by the CPU) sampled as an external texture
/// through rcBindTexture onto the top-right quadrant with a client-side
/// vertex array; then the window is presented on scanout 0 and read back
/// into guest memory. Returns the bytes the guest reads back (texture row 0
/// first) — zeros unless the executor renders.
pub fn scene(gu: &mut Guest) -> Vec<u8> {
    let n = SCENE_SIZE;
    gu.color_buffer(7, formats::VIRGL_FORMAT_R8G8B8A8_UNORM, n, n);
    gu.color_buffer(8, formats::VIRGL_FORMAT_B8G8R8A8_UNORM, 16, 16);
    // The CPU buffer: left half green, right half blue (B, G, R, A bytes).
    let mut px = Vec::new();
    for _y in 0..16 {
        for x in 0..16 {
            px.extend_from_slice(if x < 8 { &[0, 255, 0, 255] } else { &[255, 0, 0, 255] });
        }
    }
    gu.upload(8, 16, 16, 64, &px);

    gu.open(1, "pipe:opengles");
    let mut s = 0u32.to_le_bytes().to_vec();
    s.extend(call(rc::rcCreateContext, &[V::S(0), V::S(0), V::S(3)]));
    gu.send(1, &s);
    let ctx = gu.u32(1);
    gu.send(1, &call(rc::rcCreateWindowSurface, &[V::S(0), V::S(u64::from(n)), V::S(u64::from(n))]));
    let surf = gu.u32(1);
    let mut s = call(rc::rcSetWindowColorBuffer, &[V::S(u64::from(surf)), V::S(7)]);
    s.extend(call(rc::rcMakeCurrent, &[V::S(u64::from(ctx)), V::S(u64::from(surf)), V::S(u64::from(surf))]));
    gu.send(1, &s);
    assert_eq!(gu.u32(1), 1);

    let vs = b"#version 300 es\nin vec2 aPos;\nout vec2 vUv;\nvoid main() { vUv = aPos; gl_Position = vec4(aPos, 0.0, 1.0); }\n\0";
    let fs = b"#version 300 es\n#extension GL_OES_EGL_image_external_essl3 : require\nprecision mediump float;\nuniform samplerExternalOES uTex;\nin vec2 vUv;\nout vec4 o;\nvoid main() { o = texture(uTex, vUv); }\n\0";
    gu.send(1, &call(g::glCreateShader, &[V::S(0x8B31)]));
    let vsh = gu.u32(1);
    gu.send(1, &call(g::glCreateShader, &[V::S(0x8B30)]));
    let fsh = gu.u32(1);
    gu.send(1, &call(g::glCreateProgram, &[]));
    let prog = gu.u32(1);
    gu.send(1, &call(g::glGenTextures, &[V::S(1), V::O(4)]));
    let tex = gu.u32(1);
    gu.send(1, &call(g::glGenBuffers, &[V::S(1), V::O(4)]));
    let indices = gu.u32(1);
    let (p, v, f) = (u64::from(prog), u64::from(vsh), u64::from(fsh));
    let mut s = Vec::new();
    s.extend(call(g::glShaderString, &[V::S(v), V::B(vs), V::S(vs.len() as u64)]));
    s.extend(call(g::glShaderString, &[V::S(f), V::B(fs), V::S(fs.len() as u64)]));
    s.extend(call(g::glCompileShader, &[V::S(v)]));
    s.extend(call(g::glCompileShader, &[V::S(f)]));
    s.extend(call(g::glAttachShader, &[V::S(p), V::S(v)]));
    s.extend(call(g::glAttachShader, &[V::S(p), V::S(f)]));
    s.extend(call(g::glLinkProgram, &[V::S(p)]));
    // Skia discards its shader objects after linking. The linked executable
    // must remain drawable, including when a snapshot rebuilds its program.
    for shader in [v, f] {
        s.extend(call(g::glDetachShader, &[V::S(p), V::S(shader)]));
        s.extend(call(g::glDeleteShader, &[V::S(shader)]));
    }
    // Background, then the bottom-left quadrant red.
    let c = |x: f32| V::S(u64::from(x.to_bits()));
    s.extend(call(g::glViewport, &[V::S(0), V::S(0), V::S(u64::from(n)), V::S(u64::from(n))]));
    s.extend(call(g::glClearColor, &[c(0.25), c(0.5), c(0.75), c(1.0)]));
    s.extend(call(g::glClear, &[V::S(0x4000)]));
    s.extend(call(g::glEnable, &[V::S(0x0C11)]));
    s.extend(call(g::glScissor, &[V::S(0), V::S(0), V::S(u64::from(n / 2)), V::S(u64::from(n / 2))]));
    s.extend(call(g::glClearColor, &[c(1.0), c(0.0), c(0.0), c(1.0)]));
    s.extend(call(g::glClear, &[V::S(0x4000)]));
    s.extend(call(g::glDisable, &[V::S(0x0C11)]));
    // The external texture: the CPU buffer bound through rcBindTexture.
    s.extend(call(g::glActiveTexture, &[V::S(0x84C0)]));
    s.extend(call(g::glBindTexture, &[V::S(0x8D65), V::S(u64::from(tex))]));
    s.extend(call(rc::rcBindTexture, &[V::S(8)]));
    s.extend(call(g::glTexParameteri, &[V::S(0x8D65), V::S(0x2801), V::S(0x2600)]));
    s.extend(call(g::glTexParameteri, &[V::S(0x8D65), V::S(0x2800), V::S(0x2600)]));
    // Skia's first bind of a texture on GLES 3: the identity swizzle, which
    // WebGL2 does not take (ADR 0072); the texture samples unchanged.
    for (pname, v) in [(0x8E42, 0x1903), (0x8E43, 0x1904), (0x8E44, 0x1905), (0x8E45, 0x1906)] {
        s.extend(call(g::glTexParameteri, &[V::S(0x8D65), V::S(pname), V::S(v)]));
    }
    s.extend(call(g::glUseProgram, &[V::S(p)]));
    s.extend(call(g::glUniform1i, &[V::S(0), V::S(0)]));
    // Quad on the top-right quadrant (NDC 0..1), client-side array.
    let quad: Vec<u8> =
        [0.0f32, 0.0, 1.0, 0.0, 0.0, 1.0, 1.0, 1.0].iter().flat_map(|x| x.to_bits().to_le_bytes()).collect();
    s.extend(call(g::glEnableVertexAttribArray, &[V::S(0)]));
    s.extend(call(
        g::glVertexAttribPointerData,
        &[V::S(0), V::S(2), V::S(0x1406), V::S(0), V::S(8), V::B(&quad), V::S(32)],
    ));
    // Chromium uploads index data through ARRAY_BUFFER before using it as
    // ELEMENT_ARRAY_BUFFER. GLES permits this; WebGL needs separate objects.
    s.extend(call(g::glBindBuffer, &[V::S(0x8892), V::S(u64::from(indices))]));
    s.extend(call(g::glBufferData, &[V::S(0x8892), V::S(8), V::B(&[0; 8]), V::S(0x88E4)]));
    s.extend(call(g::glBindBuffer, &[V::S(0x8893), V::S(u64::from(indices))]));
    s.extend(call(g::glDrawElementsOffset, &[V::S(5), V::S(4), V::S(0x1403), V::S(0)]));
    // Updating after the first draw must refresh any cached element copy.
    s.extend(call(g::glBufferSubData, &[V::S(0x8892), V::S(0), V::S(8), V::B(&[0, 0, 1, 0, 2, 0, 3, 0])]));
    s.extend(call(g::glDrawElementsOffset, &[V::S(5), V::S(4), V::S(0x1403), V::S(0)]));
    s.extend(call(rc::rcFlushWindowColorBufferAsync, &[V::S(u64::from(surf))]));
    gu.send(1, &s);
    gu.gfx.scanout(0, Some((7, Rect::new(0, 0, n, n))));
    Renderer3d::flush(&mut gu.gfx, 0, 7, Rect::new(0, 0, n, n));
    gu.download(7, n, n, 4)
}

/// After [`scene`], on its render thread: objects an app creates and deletes
/// again, as Android's UI does all the time (a framebuffer with a texture
/// attached; a vertex array with a pointer into a buffer), plus a vertex
/// array that stays with a pointer into a buffer deleted under it. Their
/// records must not reach a snapshot's restore (each failed with
/// INVALID_OPERATION on WebGL). The bindings are put back as the scene left
/// them, so [`scene_redraw`] draws the same.
pub fn scene_churn(gu: &mut Guest) {
    let gen_ = |gu: &mut Guest, op: u32| {
        gu.send(1, &call(op, &[V::S(1), V::O(4)]));
        u64::from(gu.u32(1))
    };
    let del = |op: u32, name: u64| call(op, &[V::S(1), V::B(&(name as u32).to_le_bytes())]);
    // The scene's ARRAY_BUFFER, by its guest name.
    let array = {
        let gl = &gu.gfx.gl;
        let c = gl.ctxs.values().next().expect("the scene's context");
        let id = c.state.buffers[crate::state::buffer_slot(0x8892).unwrap()];
        u64::from(gl.shares[&c.share].buffers.guest_of(id))
    };
    let (tex, fb) = (gen_(gu, g::glGenTextures), gen_(gu, g::glGenFramebuffers));
    let (va, vb) = (gen_(gu, g::glGenVertexArrays), gen_(gu, g::glGenVertexArrays));
    let buf = gen_(gu, g::glGenBuffers);
    let mut s = Vec::new();
    // On a unit the scene does not use (WebGL has one binding for 2D and
    // external textures).
    s.extend(call(g::glActiveTexture, &[V::S(0x84C5)]));
    s.extend(call(g::glBindTexture, &[V::S(0x0DE1), V::S(tex)]));
    s.extend(call(
        g::glTexImage2D,
        &[
            V::S(0x0DE1),
            V::S(0),
            V::S(0x1908),
            V::S(4),
            V::S(4),
            V::S(0),
            V::S(0x1908),
            V::S(0x1401),
            V::B(&[0; 64]),
        ],
    ));
    s.extend(call(g::glBindTexture, &[V::S(0x0DE1), V::S(0)]));
    s.extend(call(g::glActiveTexture, &[V::S(0x84C0)]));
    s.extend(call(g::glBindFramebuffer, &[V::S(0x8D40), V::S(fb)]));
    s.extend(call(
        g::glFramebufferTexture2D,
        &[V::S(0x8D40), V::S(0x8CE0), V::S(0x0DE1), V::S(tex), V::S(0)],
    ));
    s.extend(call(g::glBindFramebuffer, &[V::S(0x8D40), V::S(0)]));
    s.extend(del(g::glDeleteFramebuffers, fb));
    s.extend(del(g::glDeleteTextures, tex));
    s.extend(call(g::glBindBuffer, &[V::S(0x8892), V::S(buf)]));
    s.extend(call(g::glBufferData, &[V::S(0x8892), V::S(32), V::B(&[0; 32]), V::S(0x88E4)]));
    for vao in [va, vb] {
        s.extend(call(g::glBindVertexArray, &[V::S(vao)]));
        s.extend(call(
            g::glVertexAttribPointerOffset,
            &[V::S(1), V::S(2), V::S(0x1406), V::S(0), V::S(8), V::S(0)],
        ));
    }
    s.extend(call(g::glBindVertexArray, &[V::S(0)]));
    s.extend(call(g::glBindBuffer, &[V::S(0x8892), V::S(array)]));
    s.extend(del(g::glDeleteVertexArrays, vb));
    s.extend(del(g::glDeleteBuffers, buf));
    gu.send(1, &s);
}

/// The image [`scene`] must produce (texture row 0 first, RGBA): the
/// quadrant colors, with the texture's quad sampling the buffer's left half
/// (green) on the left of the quadrant and the right half (blue) on the
/// right. The flush turned the window's rows top first: GL's bottom-left
/// quadrant (red) is at the end of the buffer.
pub fn scene_expected() -> Vec<u8> {
    let n = SCENE_SIZE;
    let mut v = Vec::new();
    for y in (0..n).rev() {
        for x in 0..n {
            let px: [u8; 4] = if x < n / 2 && y < n / 2 {
                [255, 0, 0, 255]
            } else if x >= n / 2 && y >= n / 2 {
                // u = (x - n/2) / (n/2): left half of the buffer is green.
                if x < n / 2 + n / 4 { [0, 255, 0, 255] } else { [0, 0, 255, 255] }
            } else {
                [64, 128, 191, 255]
            };
            v.extend_from_slice(&px);
        }
    }
    v
}

/// After [`scene`] (possibly across a snapshot): the same render thread
/// clears only GL's bottom-left quadrant to black and draws the textured
/// quad again with the program, external texture and vertex array it already
/// had, then swaps and reads the window back. Checks that programs,
/// uniforms, texture aliases and state survive, and that the window surface
/// kept what was drawn before the swap (EGL_SWAP_BEHAVIOR_PRESERVED).
pub fn scene_redraw(gu: &mut Guest) -> Vec<u8> {
    let n = SCENE_SIZE;
    // The checked-in version-2 scene predates the index buffer. Keep its
    // original array draw while exercising restored indices for new scenes.
    let indexed =
        gu.gfx.gl.ctxs.values().any(|c| c.vao_elements.get(&c.state.vao).is_some_and(|id| *id != 0));
    let c = |x: f32| V::S(u64::from(x.to_bits()));
    let quad: Vec<u8> =
        [0.0f32, 0.0, 1.0, 0.0, 0.0, 1.0, 1.0, 1.0].iter().flat_map(|x| x.to_bits().to_le_bytes()).collect();
    let mut s = Vec::new();
    s.extend(call(g::glEnable, &[V::S(0x0C11)]));
    s.extend(call(g::glScissor, &[V::S(0), V::S(0), V::S(u64::from(n / 2)), V::S(u64::from(n / 2))]));
    s.extend(call(g::glClearColor, &[c(0.0), c(0.0), c(0.0), c(1.0)]));
    s.extend(call(g::glClear, &[V::S(0x4000)]));
    // Clear the textured quadrant too: otherwise preserved surface pixels
    // could hide a failed draw from a program that did not survive restore.
    s.extend(call(
        g::glScissor,
        &[V::S(u64::from(n / 2)), V::S(u64::from(n / 2)), V::S(u64::from(n / 2)), V::S(u64::from(n / 2))],
    ));
    s.extend(call(g::glClear, &[V::S(0x4000)]));
    s.extend(call(g::glDisable, &[V::S(0x0C11)]));
    s.extend(call(
        g::glVertexAttribPointerData,
        &[V::S(0), V::S(2), V::S(0x1406), V::S(0), V::S(8), V::B(&quad), V::S(32)],
    ));
    if indexed {
        s.extend(call(g::glDrawElementsOffset, &[V::S(5), V::S(4), V::S(0x1403), V::S(0)]));
    } else {
        s.extend(call(g::glDrawArrays, &[V::S(5), V::S(0), V::S(4)]));
    }
    // The scene's only window surface (also after a restore).
    let surf = *gu.gfx.gl.surfaces.keys().next().expect("the scene's window surface");
    s.extend(call(rc::rcFlushWindowColorBufferAsync, &[V::S(u64::from(surf))]));
    gu.send(1, &s);
    Renderer3d::flush(&mut gu.gfx, 0, 7, Rect::new(0, 0, n, n));
    gu.download(7, n, n, 4)
}

/// The image of [`scene_redraw`]: the scene's, with GL's bottom-left
/// quadrant (the last rows, on the left) black instead of red.
pub fn scene_redraw_expected() -> Vec<u8> {
    let n = SCENE_SIZE;
    scene_expected()
        .as_chunks::<4>()
        .0
        .iter()
        .enumerate()
        .flat_map(|(i, p)| {
            let (x, y) = (i as u32 % n, i as u32 / n);
            if x < n / 2 && y >= n / 2 { vec![0, 0, 0, 255] } else { p.to_vec() }
        })
        .collect()
}

/// An OpenGL ES 1 frame (ADR 0053), encoded like `libGLESv1_CM_emulation`,
/// on a 64x64 window (ColorBuffer 7): an orthographic projection, a
/// GL_FIXED vertex array, an unsigned-byte color array (right half red, moved
/// there by the modelview), a LUMINANCE texture with GENERATE_MIPMAP and a
/// mipmapped filter (incomplete, hence black, without the generated levels)
/// modulating the current color (left quarter green, next quarter black),
/// and a translucent quad over everything that the alpha test discards.
pub fn scene_es1(gu: &mut Guest) -> Vec<u8> {
    use crate::tables::gles1 as e;
    let n = SCENE_SIZE;
    gu.color_buffer(7, formats::VIRGL_FORMAT_R8G8B8A8_UNORM, n, n);
    gu.open(1, "pipe:opengles");
    let mut s = 0u32.to_le_bytes().to_vec();
    s.extend(call(rc::rcCreateContext, &[V::S(0), V::S(0), V::S(1)]));
    gu.send(1, &s);
    let ctx = gu.u32(1);
    gu.send(1, &call(rc::rcCreateWindowSurface, &[V::S(0), V::S(u64::from(n)), V::S(u64::from(n))]));
    let surf = gu.u32(1);
    let mut s = call(rc::rcSetWindowColorBuffer, &[V::S(u64::from(surf)), V::S(7)]);
    s.extend(call(rc::rcMakeCurrent, &[V::S(u64::from(ctx)), V::S(u64::from(surf)), V::S(u64::from(surf))]));
    gu.send(1, &s);
    assert_eq!(gu.u32(1), 1);
    gu.send(1, &call(e::glGenTextures, &[V::S(1), V::O(4)]));
    let tex = gu.u32(1);

    let c = |x: f32| V::S(u64::from(x.to_bits()));
    let h = n as i32;
    // A 32 x 64 quad as a triangle strip, 16.16 fixed point.
    let quad: Vec<u8> =
        [0, 0, 32, 0, 0, h, 32, h].iter().flat_map(|v: &i32| (v << 16).to_le_bytes()).collect();
    let red: Vec<u8> = [[255u8, 0, 0, 255]; 4].concat();
    let uv: Vec<u8> = [0f32, 0., 1., 0., 0., 1., 1., 1.].iter().flat_map(|v| v.to_le_bytes()).collect();
    let mut s = Vec::new();
    s.extend(call(e::glViewport, &[V::S(0), V::S(0), V::S(u64::from(n)), V::S(u64::from(n))]));
    s.extend(call(e::glClearColor, &[c(0.), c(0.), c(0.), c(1.)]));
    s.extend(call(e::glClear, &[V::S(0x4000)]));
    s.extend(call(e::glMatrixMode, &[V::S(0x1701)]));
    s.extend(call(e::glLoadIdentity, &[]));
    s.extend(call(e::glOrthof, &[c(0.), c(n as f32), c(0.), c(n as f32), c(-1.), c(1.)]));
    s.extend(call(e::glMatrixMode, &[V::S(0x1700)]));
    s.extend(call(e::glPushMatrix, &[]));
    s.extend(call(e::glTranslatef, &[c(32.), c(0.), c(0.)]));
    s.extend(call(e::glEnableClientState, &[V::S(0x8074)]));
    s.extend(call(e::glEnableClientState, &[V::S(0x8076)]));
    s.extend(call(e::glVertexPointerData, &[V::S(2), V::S(0x140C), V::S(0), V::B(&quad), V::S(32)]));
    s.extend(call(e::glColorPointerData, &[V::S(4), V::S(0x1401), V::S(0), V::B(&red), V::S(16)]));
    s.extend(call(e::glDrawArrays, &[V::S(5), V::S(0), V::S(4)]));
    s.extend(call(e::glPopMatrix, &[]));
    s.extend(call(e::glDisableClientState, &[V::S(0x8076)]));
    // The texture: two texels, white then black.
    s.extend(call(e::glBindTexture, &[V::S(0x0DE1), V::S(u64::from(tex))]));
    s.extend(call(e::glTexParameteri, &[V::S(0x0DE1), V::S(0x2801), V::S(0x2700)])); // NEAREST_MIPMAP_NEAREST
    s.extend(call(e::glTexParameteri, &[V::S(0x0DE1), V::S(0x2800), V::S(0x2600)])); // NEAREST
    s.extend(call(e::glTexParameteri, &[V::S(0x0DE1), V::S(0x8191), V::S(1)])); // GENERATE_MIPMAP
    s.extend(call(e::glPixelStorei, &[V::S(0x0CF5), V::S(1)]));
    s.extend(call(
        e::glTexImage2D,
        &[
            V::S(0x0DE1),
            V::S(0),
            V::S(0x1909),
            V::S(2),
            V::S(1),
            V::S(0),
            V::S(0x1909),
            V::S(0x1401),
            V::B(&[255, 0]),
        ],
    ));
    s.extend(call(e::glEnable, &[V::S(0x0DE1)]));
    s.extend(call(e::glColor4f, &[c(0.), c(1.), c(0.), c(1.)]));
    s.extend(call(e::glEnableClientState, &[V::S(0x8078)]));
    s.extend(call(e::glTexCoordPointerData, &[V::S(0), V::S(2), V::S(0x1406), V::S(0), V::B(&uv), V::S(32)]));
    s.extend(call(e::glDrawArrays, &[V::S(5), V::S(0), V::S(4)]));
    // A translucent white quad over the whole window: discarded.
    s.extend(call(e::glDisable, &[V::S(0x0DE1)]));
    s.extend(call(e::glDisableClientState, &[V::S(0x8078)]));
    s.extend(call(e::glColor4f, &[c(1.), c(1.), c(1.), c(0.25)]));
    s.extend(call(e::glAlphaFunc, &[V::S(0x0204), c(0.5)]));
    s.extend(call(e::glEnable, &[V::S(0x0BC0)]));
    s.extend(call(e::glScalef, &[c(2.), c(1.), c(1.)]));
    s.extend(call(e::glDrawArrays, &[V::S(5), V::S(0), V::S(4)]));
    s.extend(call(rc::rcFlushWindowColorBufferAsync, &[V::S(u64::from(surf))]));
    gu.send(1, &s);
    gu.gfx.scanout(0, Some((7, Rect::new(0, 0, n, n))));
    Renderer3d::flush(&mut gu.gfx, 0, 7, Rect::new(0, 0, n, n));
    gu.download(7, n, n, 4)
}

/// The image of [`scene_es1`]: columns 0..16 green, 16..32 black, 32..64
/// red, on every row.
pub fn scene_es1_expected() -> Vec<u8> {
    let n = SCENE_SIZE;
    let mut v = Vec::new();
    for _y in 0..n {
        for x in 0..n {
            v.extend_from_slice(match x {
                0..16 => &[0, 255, 0, 255],
                16..32 => &[0, 0, 0, 255],
                _ => &[255, 0, 0, 255],
            });
        }
    }
    v
}

/// A lit OpenGL ES 1 frame (ADR 0053), 64x64: the left half lit by a white
/// directional light0 along +z with a material of diffuse (0.5, 0.25, 0),
/// the light model's ambient set to black (orange); the right half with
/// color material on (current color (0, 0.5, 0)), a modelview scaling z by
/// 1/2 and the normal (0, 0, 4) normalized (green at half: without
/// GL_NORMALIZE the normal would be 2 long and the green saturate), and the
/// light set while the modelview was a rotation of the z axis away from the
/// quad, so its stored direction must have been transformed: (0, 0, 1)
/// rotated back to +z.
pub fn scene_es1_lit(gu: &mut Guest) -> Vec<u8> {
    use crate::tables::gles1 as e;
    let n = SCENE_SIZE;
    gu.color_buffer(7, formats::VIRGL_FORMAT_R8G8B8A8_UNORM, n, n);
    gu.open(1, "pipe:opengles");
    let mut s = 0u32.to_le_bytes().to_vec();
    s.extend(call(rc::rcCreateContext, &[V::S(0), V::S(0), V::S(1)]));
    gu.send(1, &s);
    let ctx = gu.u32(1);
    gu.send(1, &call(rc::rcCreateWindowSurface, &[V::S(0), V::S(u64::from(n)), V::S(u64::from(n))]));
    let surf = gu.u32(1);
    let mut s = call(rc::rcSetWindowColorBuffer, &[V::S(u64::from(surf)), V::S(7)]);
    s.extend(call(rc::rcMakeCurrent, &[V::S(u64::from(ctx)), V::S(u64::from(surf)), V::S(u64::from(surf))]));
    gu.send(1, &s);
    assert_eq!(gu.u32(1), 1);

    let c = |x: f32| V::S(u64::from(x.to_bits()));
    let fv = |v: &[f32]| v.iter().flat_map(|x| x.to_le_bytes()).collect::<Vec<u8>>();
    let h = n as f32;
    let left = fv(&[0., 0., 32., 0., 0., h, 32., h]);
    let right = fv(&[32., 0., 64., 0., 32., h, 64., h]);
    let mut s = Vec::new();
    s.extend(call(e::glViewport, &[V::S(0), V::S(0), V::S(u64::from(n)), V::S(u64::from(n))]));
    s.extend(call(e::glClearColor, &[c(0.), c(0.), c(0.), c(1.)]));
    s.extend(call(e::glClear, &[V::S(0x4000)]));
    s.extend(call(e::glMatrixMode, &[V::S(0x1701)]));
    s.extend(call(e::glOrthof, &[c(0.), c(h), c(0.), c(h), c(-10.), c(10.)]));
    s.extend(call(e::glMatrixMode, &[V::S(0x1700)]));
    // The light, given in a rotated frame: (0, 1, 0) there is +z in eye space.
    s.extend(call(e::glRotatef, &[c(90.), c(1.), c(0.), c(0.)]));
    s.extend(call(e::glLightfv, &[V::S(0x4000), V::S(0x1203), V::B(&fv(&[0., 1., 0., 0.]))]));
    s.extend(call(e::glLoadIdentity, &[]));
    s.extend(call(e::glLightModelfv, &[V::S(0x0B53), V::B(&fv(&[0., 0., 0., 1.]))]));
    s.extend(call(e::glMaterialfv, &[V::S(0x0408), V::S(0x1200), V::B(&fv(&[0., 0., 0., 1.]))]));
    s.extend(call(e::glMaterialfv, &[V::S(0x0408), V::S(0x1201), V::B(&fv(&[0.5, 0.25, 0., 1.]))]));
    s.extend(call(e::glEnable, &[V::S(0x0B50)])); // LIGHTING
    s.extend(call(e::glEnable, &[V::S(0x4000)])); // LIGHT0
    s.extend(call(e::glNormal3f, &[c(0.), c(0.), c(1.)]));
    s.extend(call(e::glEnableClientState, &[V::S(0x8074)]));
    s.extend(call(e::glVertexPointerData, &[V::S(2), V::S(0x1406), V::S(0), V::B(&left), V::S(32)]));
    s.extend(call(e::glDrawArrays, &[V::S(5), V::S(0), V::S(4)]));
    // Right: color material, a scaled modelview, a long normal, normalized.
    s.extend(call(e::glEnable, &[V::S(0x0B57)])); // COLOR_MATERIAL
    s.extend(call(e::glEnable, &[V::S(0x0BA1)])); // NORMALIZE
    s.extend(call(e::glColor4f, &[c(0.), c(0.5), c(0.), c(1.)]));
    s.extend(call(e::glScalef, &[c(1.), c(1.), c(0.5)]));
    s.extend(call(e::glNormal3f, &[c(0.), c(0.), c(4.)]));
    s.extend(call(e::glVertexPointerData, &[V::S(2), V::S(0x1406), V::S(0), V::B(&right), V::S(32)]));
    s.extend(call(e::glDrawArrays, &[V::S(5), V::S(0), V::S(4)]));
    s.extend(call(rc::rcFlushWindowColorBufferAsync, &[V::S(u64::from(surf))]));
    gu.send(1, &s);
    gu.gfx.scanout(0, Some((7, Rect::new(0, 0, n, n))));
    Renderer3d::flush(&mut gu.gfx, 0, 7, Rect::new(0, 0, n, n));
    gu.download(7, n, n, 4)
}

/// The image of [`scene_es1_lit`]: columns 0..32 (128, 64, 0), 32..64
/// (0, 128, 0), on every row.
pub fn scene_es1_lit_expected() -> Vec<u8> {
    let n = SCENE_SIZE;
    let mut v = Vec::new();
    for _y in 0..n {
        for x in 0..n {
            v.extend_from_slice(if x < 32 { &[128, 64, 0, 255] } else { &[0, 128, 0, 255] });
        }
    }
    v
}

/// An OpenGL ES 1 frame with GL_COMBINE and a user clip plane (ADR 0053),
/// 64x64: a full-window quad with the current color blue and a 1x1 RGBA
/// texture (255, 0, 0, 128) combined by INTERPOLATE(texture, primary,
/// texture alpha) for RGB and REPLACE(primary) for alpha, so
/// (0.502, 0, 0.498); clip plane 0 is (-1, 0, 0, 16) given under a
/// modelview translating x by 16, so it keeps eye x <= 32: the left half
/// purple, the right half the black clear color.
pub fn scene_es1_combine(gu: &mut Guest) -> Vec<u8> {
    use crate::tables::gles1 as e;
    let n = SCENE_SIZE;
    gu.color_buffer(7, formats::VIRGL_FORMAT_R8G8B8A8_UNORM, n, n);
    gu.open(1, "pipe:opengles");
    let mut s = 0u32.to_le_bytes().to_vec();
    s.extend(call(rc::rcCreateContext, &[V::S(0), V::S(0), V::S(1)]));
    gu.send(1, &s);
    let ctx = gu.u32(1);
    gu.send(1, &call(rc::rcCreateWindowSurface, &[V::S(0), V::S(u64::from(n)), V::S(u64::from(n))]));
    let surf = gu.u32(1);
    let mut s = call(rc::rcSetWindowColorBuffer, &[V::S(u64::from(surf)), V::S(7)]);
    s.extend(call(rc::rcMakeCurrent, &[V::S(u64::from(ctx)), V::S(u64::from(surf)), V::S(u64::from(surf))]));
    gu.send(1, &s);
    assert_eq!(gu.u32(1), 1);
    gu.send(1, &call(e::glGenTextures, &[V::S(1), V::O(4)]));
    let tex = gu.u32(1);

    let c = |x: f32| V::S(u64::from(x.to_bits()));
    let fv = |v: &[f32]| v.iter().flat_map(|x| x.to_le_bytes()).collect::<Vec<u8>>();
    let h = n as f32;
    let quad = fv(&[0., 0., h, 0., 0., h, h, h]);
    let uv = fv(&[0., 0., 1., 0., 0., 1., 1., 1.]);
    let env = |pname: u64, v: u64| call(e::glTexEnvi, &[V::S(0x2300), V::S(pname), V::S(v)]);
    let mut s = Vec::new();
    s.extend(call(e::glViewport, &[V::S(0), V::S(0), V::S(u64::from(n)), V::S(u64::from(n))]));
    s.extend(call(e::glClearColor, &[c(0.), c(0.), c(0.), c(1.)]));
    s.extend(call(e::glClear, &[V::S(0x4000)]));
    s.extend(call(e::glMatrixMode, &[V::S(0x1701)]));
    s.extend(call(e::glOrthof, &[c(0.), c(h), c(0.), c(h), c(-1.), c(1.)]));
    s.extend(call(e::glMatrixMode, &[V::S(0x1700)]));
    s.extend(call(e::glTranslatef, &[c(16.), c(0.), c(0.)]));
    s.extend(call(e::glClipPlanef, &[V::S(0x3000), V::B(&fv(&[-1., 0., 0., 16.]))]));
    s.extend(call(e::glLoadIdentity, &[]));
    s.extend(call(e::glEnable, &[V::S(0x3000)]));
    s.extend(call(e::glBindTexture, &[V::S(0x0DE1), V::S(u64::from(tex))]));
    s.extend(call(e::glTexParameteri, &[V::S(0x0DE1), V::S(0x2801), V::S(0x2600)]));
    s.extend(call(
        e::glTexImage2D,
        &[
            V::S(0x0DE1),
            V::S(0),
            V::S(0x1908),
            V::S(1),
            V::S(1),
            V::S(0),
            V::S(0x1908),
            V::S(0x1401),
            V::B(&[255, 0, 0, 128]),
        ],
    ));
    s.extend(call(e::glEnable, &[V::S(0x0DE1)]));
    s.extend(env(0x2200, 0x8570)); // TEXTURE_ENV_MODE = COMBINE
    s.extend(env(0x8571, 0x8575)); // COMBINE_RGB = INTERPOLATE
    s.extend(env(0x8580, 0x1702)); // SRC0_RGB = TEXTURE
    s.extend(env(0x8581, 0x8577)); // SRC1_RGB = PRIMARY_COLOR
    s.extend(env(0x8582, 0x1702)); // SRC2_RGB = TEXTURE
    s.extend(env(0x8592, 0x0302)); // OPERAND2_RGB = SRC_ALPHA
    s.extend(env(0x8572, 0x1E01)); // COMBINE_ALPHA = REPLACE
    s.extend(env(0x8588, 0x8577)); // SRC0_ALPHA = PRIMARY_COLOR
    s.extend(call(e::glColor4f, &[c(0.), c(0.), c(1.), c(1.)]));
    s.extend(call(e::glEnableClientState, &[V::S(0x8074)]));
    s.extend(call(e::glEnableClientState, &[V::S(0x8078)]));
    s.extend(call(e::glVertexPointerData, &[V::S(2), V::S(0x1406), V::S(0), V::B(&quad), V::S(32)]));
    s.extend(call(e::glTexCoordPointerData, &[V::S(0), V::S(2), V::S(0x1406), V::S(0), V::B(&uv), V::S(32)]));
    s.extend(call(e::glDrawArrays, &[V::S(5), V::S(0), V::S(4)]));
    s.extend(call(rc::rcFlushWindowColorBufferAsync, &[V::S(u64::from(surf))]));
    gu.send(1, &s);
    gu.gfx.scanout(0, Some((7, Rect::new(0, 0, n, n))));
    Renderer3d::flush(&mut gu.gfx, 0, 7, Rect::new(0, 0, n, n));
    gu.download(7, n, n, 4)
}

/// The image of [`scene_es1_combine`]: columns 0..32 (128, 0, 127), 32..64
/// black.
pub fn scene_es1_combine_expected() -> Vec<u8> {
    let n = SCENE_SIZE;
    let mut v = Vec::new();
    for _y in 0..n {
        for x in 0..n {
            v.extend_from_slice(if x < 32 { &[128, 0, 127, 255] } else { &[0, 0, 0, 255] });
        }
    }
    v
}
