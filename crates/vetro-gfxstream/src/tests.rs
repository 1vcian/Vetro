//! The decoder driven like the guest's gfxstream libraries drive it: pipes
//! over virtio-gpu 3D resources, renderControl and GLES calls encoded with
//! the generated tables, ops checked on a recording executor.

use std::cell::RefCell;
use std::rc::Rc;

use vetro_platform::virtio::gpu::{Backing, Box3d, Create3d, Rect, Renderer3d, Transfer3d};

use crate::exec::{CODES, Code, GlExecutor};
use crate::formats;
use crate::guest::{Guest, V, call};
use crate::tables::{gles2 as g, rc};

/// Records batches; read ops get bytes 0, 1, 2… (mod 251).
#[derive(Default)]
struct Log {
    batches: Vec<(Vec<u32>, Vec<u8>)>,
    /// Bytes each batch's read ops had to fill.
    outs: Vec<usize>,
}

struct FakeExec(Rc<RefCell<Log>>);

impl GlExecutor for FakeExec {
    fn execute(&mut self, words: &[u32], blob: &[u8], out: &mut [u8]) {
        for (i, b) in out.iter_mut().enumerate() {
            *b = (i % 251) as u8;
        }
        let mut log = self.0.borrow_mut();
        log.batches.push((words.to_vec(), blob.to_vec()));
        log.outs.push(out.len());
    }
}

/// Ops of all batches: (code, argument words).
fn ops(log: &Rc<RefCell<Log>>) -> Vec<(Code, Vec<u32>)> {
    let mut v = Vec::new();
    for (words, _) in &log.borrow().batches {
        let mut i = 0;
        while i < words.len() {
            let n = (words[i] & 0xffff) as usize;
            v.push((CODES[(words[i] >> 16) as usize].0, words[i + 1..i + n].to_vec()));
            i += n;
        }
    }
    v
}

fn guest() -> (Guest, Rc<RefCell<Log>>) {
    let log = Rc::new(RefCell::new(Log::default()));
    (Guest::new(Box::new(FakeExec(log.clone()))), log)
}

#[test]
fn process_pipe_and_render_control_handshake() {
    let (mut gu, _log) = guest();
    gu.open(1, "pipe:GLProcessPipe");
    gu.send(1, &100i32.to_le_bytes());
    let puid = u64::from_le_bytes(gu.recv(1, 8).try_into().unwrap());
    assert_eq!(puid, 1);

    gu.open(2, "pipe:opengles");
    let mut s = 0u32.to_le_bytes().to_vec(); // clientFlags
    s.extend(call(rc::rcGetRendererVersion, &[]));
    gu.send(2, &s);
    assert_eq!(gu.u32(2), 1);
    // The host extensions, too-small buffer first (negative size).
    gu.send(2, &call(rc::rcGetHostExtensionsString, &[V::S(4), V::O(4)]));
    let r = gu.recv(2, 8);
    let need = -i32::from_le_bytes(r[4..8].try_into().unwrap());
    assert_eq!(need as usize, crate::caps::GL_EXTENSIONS.len() + 1);
    gu.send(2, &call(rc::rcGetHostExtensionsString, &[V::S(need as u64), V::O(need as u32)]));
    let r = gu.recv(2, need as usize + 4);
    let s = String::from_utf8_lossy(&r[..need as usize - 1]).into_owned();
    assert!(s.contains("ANDROID_EMU_gles_max_version_3_0"));
    assert!(!s.contains("native_sync"), "no native sync in this slice");
    // Configs: count and attribute count, then the table.
    gu.send(2, &call(rc::rcGetNumConfigs, &[V::O(4)]));
    let r = gu.recv(2, 8);
    let (nattr, ncfg) =
        (u32::from_le_bytes(r[0..4].try_into().unwrap()), u32::from_le_bytes(r[4..8].try_into().unwrap()));
    assert_eq!((nattr, ncfg), (34, 6));
    let size = (ncfg + 1) * nattr * 4;
    gu.send(2, &call(rc::rcGetConfigs, &[V::S(u64::from(size)), V::O(size)]));
    let r = gu.recv(2, size as usize + 4);
    assert_eq!(u32::from_le_bytes(r[..4].try_into().unwrap()), 0x3025, "EGL_DEPTH_SIZE first");
    let attribs: Vec<u8> = [0x3024u32, 8, 0x3021, 8, 0x3038].iter().flat_map(|v| v.to_le_bytes()).collect();
    gu.send(2, &call(rc::rcChooseConfig, &[V::B(&attribs), V::S(20), V::O(8), V::S(2)]));
    let r = gu.recv(2, 12);
    assert_eq!(&r[8..12], &2u32.to_le_bytes(), "two RGBA8888 configs");
    assert_eq!(&r[0..4], &0u32.to_le_bytes());
    assert!(gu.gfx.gl.log.is_empty(), "{:?}", gu.gfx.gl.log);
}

/// A window surface on a gralloc buffer, a GL program and a frame, like
/// SurfaceFlinger's first composition.
#[test]
fn surface_program_and_frame() {
    let (mut gu, log) = guest();
    // The gralloc buffer: an RGBA8888 render target resource (ColorBuffer 7).
    let rgba = Create3d {
        target: 2,
        format: formats::VIRGL_FORMAT_R8G8B8A8_UNORM,
        bind: formats::VIRGL_BIND_RENDER_TARGET
            | formats::VIRGL_BIND_SAMPLER_VIEW
            | formats::VIRGL_BIND_SCANOUT,
        width: 64,
        height: 32,
        depth: 1,
        array_size: 1,
        ..Create3d::default()
    };
    assert_eq!(gu.gfx.resource_create(7, &rgba).unwrap(), 64 * 32 * 4);

    gu.open(1, "pipe:opengles");
    let mut s = 0u32.to_le_bytes().to_vec();
    s.extend(call(rc::rcCreateContext, &[V::S(1), V::S(0), V::S(3)]));
    gu.send(1, &s);
    let ctx = gu.u32(1);
    gu.send(1, &call(rc::rcCreateWindowSurface, &[V::S(1), V::S(64), V::S(32)]));
    let surf = gu.u32(1);
    let mut s = call(rc::rcSetWindowColorBuffer, &[V::S(u64::from(surf)), V::S(7)]);
    s.extend(call(rc::rcMakeCurrent, &[V::S(u64::from(ctx)), V::S(u64::from(surf)), V::S(u64::from(surf))]));
    gu.send(1, &s);
    assert_eq!(gu.u32(1), 1, "EGL_TRUE");

    // Program: a vertex and a fragment shader with an external sampler.
    let vs = b"#version 300 es\nin vec2 aPos;\nin vec2 aUv;\nuniform mat4 uMvp;\nout vec2 vUv;\nvoid main() { vUv = aUv; gl_Position = uMvp * vec4(aPos, 0.0, 1.0); }\n\0";
    let fs = b"#version 300 es\n#extension GL_OES_EGL_image_external_essl3 : require\nprecision mediump float;\nuniform samplerExternalOES uTex;\nuniform vec4 uTint[2];\nin vec2 vUv;\nout vec4 o;\nvoid main() { o = texture(uTex, vUv) * uTint[1]; }\n\0";
    gu.send(1, &call(g::glCreateShader, &[V::S(0x8B31)]));
    let vsh = gu.u32(1);
    gu.send(1, &call(g::glCreateShader, &[V::S(0x8B30)]));
    let fsh = gu.u32(1);
    gu.send(1, &call(g::glCreateProgram, &[]));
    let prog = gu.u32(1);
    let mut s = Vec::new();
    s.extend(call(g::glShaderString, &[V::S(u64::from(vsh)), V::B(vs), V::S(vs.len() as u64)]));
    s.extend(call(g::glShaderString, &[V::S(u64::from(fsh)), V::B(fs), V::S(fs.len() as u64)]));
    s.extend(call(g::glCompileShader, &[V::S(u64::from(vsh))]));
    s.extend(call(g::glCompileShader, &[V::S(u64::from(fsh))]));
    s.extend(call(g::glAttachShader, &[V::S(u64::from(prog)), V::S(u64::from(vsh))]));
    s.extend(call(g::glAttachShader, &[V::S(u64::from(prog)), V::S(u64::from(fsh))]));
    s.extend(call(g::glBindAttribLocation, &[V::S(u64::from(prog)), V::S(3), V::B(b"aUv\0")]));
    s.extend(call(g::glLinkProgram, &[V::S(u64::from(prog))]));
    s.extend(call(g::glGetProgramiv, &[V::S(u64::from(prog)), V::S(0x8B82), V::O(4)]));
    gu.send(1, &s);
    assert_eq!(gu.u32(1), 1, "LINK_STATUS");
    gu.send(1, &call(g::glGetProgramiv, &[V::S(u64::from(prog)), V::S(0x8B86), V::O(4)]));
    assert_eq!(gu.u32(1), 3, "ACTIVE_UNIFORMS: uMvp, uTex, uTint");
    // glGetActiveUniform(2): "uTint[0]", size 2, FLOAT_VEC4.
    gu.send(
        1,
        &call(
            g::glGetActiveUniform,
            &[V::S(u64::from(prog)), V::S(2), V::S(32), V::O(4), V::O(4), V::O(4), V::O(32)],
        ),
    );
    let r = gu.recv(1, 44);
    assert_eq!(&r[0..4], &8u32.to_le_bytes());
    assert_eq!(&r[4..8], &2u32.to_le_bytes());
    assert_eq!(&r[8..12], &0x8B52u32.to_le_bytes());
    assert_eq!(&r[12..20], b"uTint[0]");
    gu.send(
        1,
        &call(
            g::glGetActiveUniform,
            &[V::S(u64::from(prog)), V::S(1), V::S(32), V::O(0), V::O(4), V::O(4), V::O(32)],
        ),
    );
    let r = gu.recv(1, 40);
    assert_eq!(&r[4..8], &0x8D66u32.to_le_bytes(), "the guest still sees samplerExternalOES");
    // Locations: uMvp 0, uTex 1, uTint 2..3; attributes: aUv bound to 3,
    // aPos gets the lowest free one.
    for (name, want) in
        [(&b"uMvp\0"[..], 0), (b"uTex\0", 1), (b"uTint[1]\0", 3), (b"uTint[2]\0", -1), (b"nope\0", -1)]
    {
        gu.send(1, &call(g::glGetUniformLocation, &[V::S(u64::from(prog)), V::B(name)]));
        assert_eq!(gu.u32(1) as i32, want, "{}", String::from_utf8_lossy(name));
    }
    gu.send(1, &call(g::glGetAttribLocation, &[V::S(u64::from(prog)), V::B(b"aPos\0")]));
    assert_eq!(gu.u32(1), 0);
    gu.send(1, &call(g::glGetAttribLocation, &[V::S(u64::from(prog)), V::B(b"aUv\0")]));
    assert_eq!(gu.u32(1), 3);

    // A frame: clear, draw with a client-side vertex array, present.
    let tint: Vec<u8> = [1.0f32, 0.5, 0.25, 1.0].iter().flat_map(|f| f.to_bits().to_le_bytes()).collect();
    let verts: Vec<u8> = (0..8).flat_map(|i| (i as f32).to_bits().to_le_bytes()).collect();
    let mut s = Vec::new();
    s.extend(call(g::glUseProgram, &[V::S(u64::from(prog))]));
    s.extend(call(g::glUniform4fv, &[V::S(3), V::S(1), V::B(&tint)]));
    s.extend(call(g::glClearColor, &[V::S(0), V::S(0), V::S(0), V::S(u64::from(1f32.to_bits()))]));
    s.extend(call(g::glClear, &[V::S(0x4000)]));
    s.extend(call(g::glEnableVertexAttribArray, &[V::S(0)]));
    s.extend(call(
        g::glVertexAttribPointerData,
        &[V::S(0), V::S(2), V::S(0x1406), V::S(0), V::S(8), V::B(&verts), V::S(32)],
    ));
    s.extend(call(g::glDrawArrays, &[V::S(5), V::S(0), V::S(4)]));
    s.extend(call(rc::rcFlushWindowColorBufferAsync, &[V::S(u64::from(surf))]));
    gu.send(1, &s);
    gu.gfx.scanout(0, Some((7, Rect::new(0, 0, 64, 32))));
    Renderer3d::flush(&mut gu.gfx, 0, 7, Rect::new(0, 0, 64, 32));

    let o = ops(&log);
    let codes: Vec<Code> = o.iter().map(|(c, _)| *c).collect();
    // The ColorBuffer's texture, the surface on it, then the program.
    assert_eq!(codes[0], Code::Create);
    assert_eq!(codes[1], Code::TexAlloc);
    let cb_tex = o[0].1[1];
    let attach = o.iter().find(|(c, _)| *c == Code::SurfaceAttach).unwrap();
    let color = attach.1[1];
    assert_ne!(color, cb_tex, "the surface draws into its own color texture, not the ColorBuffer");
    assert_eq!(&attach.1[3..5], &[64, 32]);
    // Viewport from the surface at the first make-current.
    assert!(o.iter().any(|(c, a)| *c == Code::Viewport && a == &[0, 0, 64, 32]));
    // The auto-assigned attribute location is bound before the link.
    let link = codes.iter().position(|c| *c == Code::LinkProgram).unwrap();
    let binds: Vec<usize> =
        codes.iter().enumerate().filter(|(_, c)| **c == Code::BindAttribLocation).map(|(i, _)| i).collect();
    assert_eq!(binds.len(), 2);
    assert!(binds.iter().all(|&b| b < link));
    assert_eq!(codes[link + 1], Code::ProgramUniforms);
    assert!(codes.contains(&Code::Uniformfv));
    assert!(codes.contains(&Code::VertexData));
    assert!(codes.contains(&Code::DrawArrays));
    // The flush copies the surface into the ColorBuffer upside down (top
    // row first, Android's buffer order), after the draw and before the
    // present.
    let flip = codes.iter().position(|c| *c == Code::SurfaceFlush).expect("the flush copies the surface");
    assert_eq!(o[flip].1, [attach.1[0], cb_tex, 64, 32, 1]);
    assert!(codes.iter().rposition(|c| *c == Code::DrawArrays).unwrap() < flip);
    let present = o.iter().position(|(c, _)| *c == Code::Present).unwrap();
    assert!(flip < present);
    assert_eq!(o[present].1, [cb_tex, 64, 32]);
    // SurfaceFlinger binding the queued gralloc buffer while the app's
    // surface still points at it does not copy the surface over it again
    // (only a pbuffer's own ColorBuffer gets that).
    gu.send(1, &call(rc::rcBindTexture, &[V::S(7)]));
    Renderer3d::flush(&mut gu.gfx, 0, 7, Rect::new(0, 0, 64, 32));
    let flushes = ops(&log).iter().filter(|(c, _)| *c == Code::SurfaceFlush).count();
    assert_eq!(flushes, 1, "only the swap copies the window surface");
    // The shader text given to WebGL uses sampler2D.
    let lb = log.borrow();
    let blob: Vec<u8> = lb.batches.iter().flat_map(|b| b.1.clone()).collect();
    let text = String::from_utf8_lossy(&blob);
    assert!(text.contains("uniform sampler2D uTex"));
    assert!(!text.contains("GL_OES_EGL_image_external"));
    drop(lb);
    assert!(gu.gfx.gl.log.is_empty(), "{:?}", gu.gfx.gl.log);
}

#[test]
fn color_buffer_transfers_swizzle_bgra_and_read_back() {
    let (mut gu, log) = guest();
    let bgra = Create3d {
        target: 2,
        format: formats::VIRGL_FORMAT_B8G8R8A8_UNORM,
        bind: formats::VIRGL_BIND_SAMPLER_VIEW,
        width: 4,
        height: 2,
        depth: 1,
        array_size: 1,
        ..Create3d::default()
    };
    gu.gfx.resource_create(9, &bgra).unwrap();
    let ents = [(0x10_0000u64, 32u32)];
    let px: Vec<u8> = (0..32).collect();
    {
        let mut b = Backing::new(&mut gu.ram, &ents);
        b.write(0, &px);
        // The second row, pixels 1..3 (stride 16).
        let t = Transfer3d {
            bx: Box3d { x: 1, y: 1, w: 2, h: 1, d: 1, z: 0 },
            offset: 20,
            stride: 16,
            ..Transfer3d::default()
        };
        gu.gfx.transfer_to_host(0, 9, &t, &mut b).unwrap();
    }
    gu.gfx.flush_ops();
    let o = ops(&log);
    let up = o.iter().find(|(c, _)| *c == Code::TexUpload).unwrap();
    assert_eq!(&up.1[1..5], &[1, 1, 2, 1]);
    let lb = log.borrow();
    let blob = &lb.batches[0].1;
    let (off, len) = (up.1[7] as usize, up.1[8] as usize);
    assert_eq!(&blob[off..off + len], &[22, 21, 20, 23, 26, 25, 24, 27], "BGRA → RGBA");
    drop(lb);
    // Read back into the guest: RGBA from the executor → BGRA bytes.
    {
        let mut b = Backing::new(&mut gu.ram, &ents);
        let t = Transfer3d {
            bx: Box3d { x: 0, y: 0, w: 4, h: 2, d: 1, z: 0 },
            offset: 0,
            stride: 16,
            ..Transfer3d::default()
        };
        gu.gfx.transfer_from_host(0, 9, &t, &mut b).unwrap();
    }
    let mut back = vec![0u8; 8];
    Backing::new(&mut gu.ram, &ents).read(0, &mut back);
    assert_eq!(back, [2, 1, 0, 3, 6, 5, 4, 7]);
    assert!(ops(&log).iter().any(|(c, a)| *c == Code::ReadTexture && a[1..5] == [0, 0, 4, 2]));
}

#[test]
fn two_threads_switch_contexts_with_minimal_state() {
    let (mut gu, log) = guest();
    for c in [1, 2] {
        gu.open(c, "pipe:opengles");
        let mut s = 0u32.to_le_bytes().to_vec();
        s.extend(call(rc::rcCreateContext, &[V::S(0), V::S(0), V::S(3)]));
        gu.send(c, &s);
        let ctx = gu.u32(c);
        gu.send(c, &call(rc::rcMakeCurrent, &[V::S(u64::from(ctx)), V::S(0), V::S(0)]));
        assert_eq!(gu.u32(c), 1);
    }
    gu.send(1, &call(g::glEnable, &[V::S(0x0BE2)]));
    gu.send(2, &call(g::glClearColor, &[V::S(0), V::S(u64::from(1f32.to_bits())), V::S(0), V::S(0)]));
    gu.send(1, &call(g::glClear, &[V::S(0x4000)]));
    gu.gfx.flush_ops();
    let codes: Vec<Code> = ops(&log).iter().map(|(c, _)| *c).collect();
    // ctx1: Enable(BLEND); switch to ctx2: its default vertex array,
    // Disable(BLEND); ClearColor; back to ctx1: Enable, clear color back,
    // its vertex array; Clear.
    let tail: Vec<Code> = codes.iter().copied().filter(|c| *c != Code::Create).collect();
    assert_eq!(
        tail,
        [
            Code::BindVertexArray,
            Code::Enable,
            Code::Disable,
            Code::BindVertexArray,
            Code::ClearColor,
            Code::Enable,
            Code::ClearColor,
            Code::BindVertexArray,
            Code::Clear
        ]
    );
}

#[test]
fn synthetic_scene_binds_the_cpu_buffer_as_external_texture() {
    let (mut gu, log) = guest();
    let back = crate::guest::scene(&mut gu);
    assert_eq!(back.len(), 64 * 64 * 4);
    assert_eq!(crate::guest::scene_expected().len(), back.len());
    let o = ops(&log);
    let cb8 = gu.gfx.gl.cbs[&8].id;
    // rcBindTexture: the texture bound on unit 0 becomes buffer 8's.
    assert!(o.iter().any(|(c, a)| *c == Code::BindTexture && a == &[0x0DE1, cb8]));
    assert!(o.iter().any(|(c, _)| *c == Code::Present));
    assert!(o.iter().any(|(c, a)| *c == Code::ReadTexture && a[1..5] == [0, 0, 64, 64]));
    assert!(gu.gfx.gl.log.is_empty(), "{:?}", gu.gfx.gl.log);
}

/// Save after the scene, restore into a new renderer: the executor gets the
/// objects back with their ids and the read-back contents, and the guest's
/// render thread goes on with its context, program and pipe.
#[test]
fn snapshot_rebuilds_objects_and_the_guest_goes_on() {
    let (mut gu, log) = guest();
    crate::guest::scene(&mut gu);
    // A buffer object with content, to see it come back.
    let mut s = call(g::glGenBuffers, &[V::S(1), V::O(4)]);
    s.extend(call(g::glFinishRoundTrip, &[]));
    gu.send(1, &s);
    let r = gu.recv(1, 8);
    let buf = u32::from_le_bytes(r[..4].try_into().unwrap());
    let mut s = call(g::glBindBuffer, &[V::S(0x8892), V::S(u64::from(buf))]);
    s.extend(call(g::glBufferData, &[V::S(0x8892), V::S(12), V::B(&[1; 12]), V::S(0x88E4)]));
    gu.send(1, &s);
    // An immutable-storage texture (Skia's glyph atlases: glTexStorage2D
    // R8, contents by glTexSubImage2D only): its contents come back too.
    let mut s = call(g::glGenTextures, &[V::S(1), V::O(4)]);
    s.extend(call(g::glFinishRoundTrip, &[]));
    gu.send(1, &s);
    let atlas = u32::from_le_bytes(gu.recv(1, 8)[..4].try_into().unwrap());
    let mut s = call(g::glBindTexture, &[V::S(0x0DE1), V::S(u64::from(atlas))]);
    s.extend(call(g::glTexStorage2D, &[V::S(0x0DE1), V::S(1), V::S(0x8229), V::S(32), V::S(16)]));
    gu.send(1, &s);
    let atlas_id =
        gu.gfx.gl.shares.values().find_map(|s| s.textures.get(atlas)).expect("the atlas' host texture");
    let cb7 = gu.gfx.gl.cbs[&7].id;
    let prog_ids: Vec<u32> =
        gu.gfx.gl.shares.values().flat_map(|s| s.programs.values().map(|p| p.id)).collect();

    let mut w = vetro_snapshot::Writer::new();
    gu.gfx.save_state(&mut w);
    let bytes = w.into_bytes();
    let saves = log.borrow().batches.len();

    let (mut other, log2) = guest();
    other.gfx.restore_state(&mut vetro_snapshot::Reader::new(&bytes)).unwrap();
    // Pulled (ADR 0088 step 3), through a window smaller than one content:
    // the same batches, byte for byte, to the executor.
    let (mut pulled, log3) = guest();
    vetro_snapshot::pull::read_pulled(&bytes, 777, 256, |r| {
        let n = r.remaining();
        pulled.gfx.restore_state_pulled(r, n)
    })
    .unwrap();
    assert!(log3.borrow().batches == log2.borrow().batches, "the pulled restore rebuilds the same way");
    let o = ops(&log2);
    assert_eq!(o[0].0, Code::ResetAll);
    assert_eq!(o.last().unwrap().0, Code::ResetState);
    // ColorBuffer 7 with the bytes the save read back (the fake executor's
    // 0, 1, 2… pattern, whose position depends on the batch layout).
    let up = o.iter().find(|(c, a)| *c == Code::TexUpload && a[0] == cb7).expect("ColorBuffer 7 uploaded");
    assert_eq!(&up.1[1..5], &[0, 0, 64, 64]);
    for id in &prog_ids {
        assert!(o.iter().any(|(c, a)| *c == Code::LinkProgram && a == &[*id]), "program {id} relinked");
    }
    assert!(o.iter().any(|(c, a)| *c == Code::BufferUpload && a[2] == 0x88E4), "buffer content back");
    assert!(
        ops(&log)
            .iter()
            .any(|(c, a)| *c == Code::ReadTextureLevel && a[0] == atlas_id && a[3..5] == [32, 16]),
        "the storage texture is read back at the save"
    );
    let sub = o
        .iter()
        .find(|(c, a)| {
            *c == Code::TexSubImage2D && a[..2] == [0x0DE1, 0] && a[4..8] == [32, 16, 0x1903, 0x1401]
        })
        .expect("the storage texture's level uploaded as RED bytes");
    assert!(
        o.iter().position(|(c, a)| *c == Code::TexStorage2D && a[2] == 0x8229)
            < o.iter().position(|x| x == sub)
    );
    assert!(o.iter().any(|(c, _)| *c == Code::SurfaceAttach));
    assert!(saves > 0);

    // The guest goes on: same pipe (context 1), same GL context and names.
    let mut s = call(g::glClear, &[V::S(0x4000)]);
    s.extend(call(g::glFinishRoundTrip, &[]));
    other.send(1, &s);
    assert_eq!(other.recv(1, 4), [0, 0, 0, 0]);
    let o = ops(&log2);
    let n = o.len();
    assert!(o[n - 3..].iter().any(|(c, _)| *c == Code::Clear), "{:?}", &o[n - 6..]);
    assert!(other.gfx.gl.log.is_empty(), "{:?}", other.gfx.gl.log);
}

/// Fills each read op's bytes with the low byte of the object it reads (the
/// op's first argument), so every item's contents say where they came from.
struct ById;

impl GlExecutor for ById {
    fn execute(&mut self, words: &[u32], _blob: &[u8], out: &mut [u8]) {
        let (mut i, mut o) = (0, 0);
        while i < words.len() {
            let n = (words[i] & 0xffff) as usize;
            let (code, a) = (CODES[(words[i] >> 16) as usize].0, &words[i + 1..i + n]);
            let len = match code {
                Code::ReadTexture => a[7],
                Code::ReadTextureLevel => a[5],
                Code::ReadBufferData => a[2],
                _ => 0,
            } as usize;
            out[o..o + len].fill(a[0] as u8);
            o += len;
            i += n;
        }
        assert_eq!(o, out.len(), "every read byte accounted for");
    }
}

/// A save reads back one item per batch (ADR 0088 step 2) and writes each
/// item with the bytes read from its own object: colour buffers, texture
/// levels, buffers and surfaces, none of them another's or zeros (ADR 0096:
/// the snapshot test's phase B once fed one item's bytes to the first batch
/// and zeros to the rest, which a fill the same for every item cannot see).
#[test]
fn a_save_writes_each_item_with_its_own_bytes() {
    let (mut gu, _log) = guest();
    crate::guest::scene(&mut gu);
    crate::guest::scene_churn(&mut gu);
    gu.gfx.flush_ops();
    gu.gfx.gl.set_executor(Box::new(ById));
    let mut w = vetro_snapshot::Writer::new();
    gu.gfx.save_state(&mut w);
    let bytes = w.into_bytes();
    let c = crate::snapshot::Contents::read(&mut vetro_snapshot::Reader::new(&bytes)).unwrap();
    let gl = &gu.gfx.gl;
    let own = |what: &str, id: u32, b: &[u8]| {
        assert!(
            !b.is_empty() && b.iter().all(|&x| x == id as u8),
            "{what} (object {id}): {:?}",
            &b[..b.len().min(8)]
        );
    };
    assert!(!c.cbs.is_empty() && !c.levels.is_empty() && !c.bufs.is_empty() && !c.surfs.is_empty());
    for (h, b) in &c.cbs {
        own("colour buffer", gl.cbs[h].id, b);
    }
    for (&(tex, _, _), b) in &c.levels {
        own("texture level", tex, b);
    }
    for (&id, b) in &c.bufs {
        own("buffer", id, b);
    }
    for (h, b) in &c.surfs {
        own("surface", gl.surfaces[h].color, b);
    }
}

/// A deferred save (ADR 0046) of the renderer: the writer keeps what the
/// executor read back as it is, and the assembler makes of it the file a
/// normal save writes. `save_bytes_hint` is exactly what the save's
/// readbacks fill (the bytes a deferred save holds uncompressed), and it
/// counts every kind of content (it is 0 if `readbacks` forgets them).
#[test]
fn deferred_save_is_the_normal_save_and_the_hint_is_its_readbacks() {
    let (mut gu, log) = guest();
    crate::guest::scene(&mut gu);
    // A buffer object with content, as in the snapshot test.
    let mut s = call(g::glGenBuffers, &[V::S(1), V::O(4)]);
    s.extend(call(g::glFinishRoundTrip, &[]));
    gu.send(1, &s);
    let buf = u32::from_le_bytes(gu.recv(1, 8)[..4].try_into().unwrap());
    let mut s = call(g::glBindBuffer, &[V::S(0x8892), V::S(u64::from(buf))]);
    s.extend(call(g::glBufferData, &[V::S(0x8892), V::S(12), V::B(&[1; 12]), V::S(0x88E4)]));
    gu.send(1, &s);

    let hint = gu.gfx.save_bytes_hint();
    // The scene's 64x64 RGBA colour buffers and the 12-byte buffer at least.
    assert!(hint > 2 * 64 * 64 * 4 + 12, "hint {hint}");

    // One readback batch per item (ADR 0088 step 2): together they fill the hint.
    let filled = |from: usize| log.borrow().outs[from..].iter().sum::<usize>();
    let k = log.borrow().outs.len();
    let mut n = vetro_snapshot::Writer::new();
    n.section(b"GFXS", |w| gu.gfx.save_state(w));
    let normal = vetro_snapshot::encode_file(0x77, n.as_bytes());
    assert_eq!(filled(k), hint, "the hint is what the readbacks fill");
    assert!(log.borrow().outs.len() - k > 1, "read back one item at a time");

    let k = log.borrow().outs.len();
    let mut d = vetro_snapshot::Writer::deferred(0);
    d.section(b"GFXS", |w| gu.gfx.save_state(w));
    assert_eq!(filled(k), hint);
    let (plan, raw) = d.into_plan(0x77, 0);
    // The deferred writer holds the contents uncompressed.
    assert!(raw.len() >= hint, "{} bytes of raw stream for {hint} of contents", raw.len());
    assert!(normal.len() < raw.len(), "the normal save compresses ({} against {})", normal.len(), raw.len());
    for piece in [4096, raw.len()] {
        let file = vetro_snapshot::deferred::assemble(plan.clone(), &raw, piece).unwrap();
        assert!(file == normal, "pieces of {piece}: {} against {} bytes", file.len(), normal.len());
    }

    // The assembled file restores like the normal one.
    let (_, payload) = vetro_snapshot::decode_file(&normal).unwrap();
    let mut r = vetro_snapshot::Reader::new(payload);
    let (mut other, _) = guest();
    let mut sec = r.section(b"GFXS").unwrap();
    other.gfx.restore_state(&mut sec).unwrap();
    assert!(other.gfx.gl.log.is_empty(), "{:?}", other.gfx.gl.log);
}

/// An OpenGL ES 1 app (ADR 0053), driven like `libGLESv1_CM_emulation`:
/// matrices, a fixed-point client array, a texture with GENERATE_MIPMAP and
/// a draw become a generated program, attribute data and uniforms; the
/// state survives a snapshot and the app goes on drawing. Before ES1 was
/// emulated every one of these calls was skipped and the app drew nothing.
#[test]
fn opengl_es1_draws_through_a_generated_program_and_survives_a_snapshot() {
    use crate::tables::gles1 as e;
    let (mut gu, log) = guest();
    let rgba = Create3d {
        target: 2,
        format: formats::VIRGL_FORMAT_R8G8B8A8_UNORM,
        bind: formats::VIRGL_BIND_RENDER_TARGET | formats::VIRGL_BIND_SCANOUT,
        width: 64,
        height: 32,
        depth: 1,
        array_size: 1,
        ..Create3d::default()
    };
    gu.gfx.resource_create(7, &rgba).unwrap();
    gu.open(1, "pipe:opengles");
    let mut s = 0u32.to_le_bytes().to_vec();
    s.extend(call(rc::rcCreateContext, &[V::S(1), V::S(0), V::S(1)])); // GLES 1
    gu.send(1, &s);
    let ctx = gu.u32(1);
    gu.send(1, &call(rc::rcCreateWindowSurface, &[V::S(1), V::S(64), V::S(32)]));
    let surf = gu.u32(1);
    let mut s = call(rc::rcSetWindowColorBuffer, &[V::S(u64::from(surf)), V::S(7)]);
    s.extend(call(rc::rcMakeCurrent, &[V::S(u64::from(ctx)), V::S(u64::from(surf)), V::S(u64::from(surf))]));
    gu.send(1, &s);
    assert_eq!(gu.u32(1), 1);

    let f = |v: f32| V::S(u64::from(v.to_bits()));
    let fixed: Vec<u8> = [0i32, 0, 64 << 16, 0, 0, 32 << 16].iter().flat_map(|v| v.to_le_bytes()).collect();
    let uv: Vec<u8> = [0f32, 0., 1., 0., 0., 1.].iter().flat_map(|v| v.to_le_bytes()).collect();
    let mut s = Vec::new();
    s.extend(call(e::glMatrixMode, &[V::S(0x1701)]));
    s.extend(call(e::glLoadIdentity, &[]));
    s.extend(call(e::glOrthof, &[f(0.), f(64.), f(0.), f(32.), f(-1.), f(1.)]));
    s.extend(call(e::glMatrixMode, &[V::S(0x1700)]));
    s.extend(call(e::glLoadIdentity, &[]));
    s.extend(call(e::glTranslatex, &[V::S(1 << 16), V::S(0), V::S(0)]));
    s.extend(call(e::glColor4f, &[f(1.), f(0.5), f(0.), f(1.)]));
    s.extend(call(e::glGenTextures, &[V::S(1), V::O(4)]));
    s.extend(call(e::glFinishRoundTrip, &[]));
    gu.send(1, &s);
    let tex = u32::from_le_bytes(gu.recv(1, 8)[..4].try_into().unwrap());
    let mut s = Vec::new();
    s.extend(call(e::glBindTexture, &[V::S(0x0DE1), V::S(u64::from(tex))]));
    s.extend(call(e::glTexParameteri, &[V::S(0x0DE1), V::S(0x8191), V::S(1)])); // GENERATE_MIPMAP
    s.extend(call(
        e::glTexImage2D,
        &[
            V::S(0x0DE1),
            V::S(0),
            V::S(0x1906),
            V::S(2),
            V::S(2),
            V::S(0),
            V::S(0x1906),
            V::S(0x1401),
            V::B(&[9; 4]),
        ],
    ));
    s.extend(call(e::glEnable, &[V::S(0x0DE1)]));
    s.extend(call(e::glTexEnvx, &[V::S(0x2300), V::S(0x2200), V::S(0x2100)])); // MODULATE, unscaled
    s.extend(call(e::glAlphaFunc, &[V::S(0x0204), f(0.5)])); // GREATER
    s.extend(call(e::glEnable, &[V::S(0x0BC0)]));
    s.extend(call(e::glEnableClientState, &[V::S(0x8074)]));
    s.extend(call(e::glEnableClientState, &[V::S(0x8078)]));
    s.extend(call(e::glVertexPointerData, &[V::S(2), V::S(0x140C), V::S(0), V::B(&fixed), V::S(24)]));
    s.extend(call(e::glTexCoordPointerData, &[V::S(0), V::S(2), V::S(0x1406), V::S(0), V::B(&uv), V::S(24)]));
    s.extend(call(e::glDrawArrays, &[V::S(4), V::S(0), V::S(3)]));
    s.extend(call(e::glGetFloatv, &[V::S(0x0BA6), V::O(64)])); // MODELVIEW_MATRIX
    s.extend(call(e::glFinishRoundTrip, &[]));
    gu.send(1, &s);
    let mv = gu.recv(1, 68);
    assert_eq!(f32::from_le_bytes(mv[48..52].try_into().unwrap()), 1.0, "glTranslatex(1.0) in the modelview");

    let o = ops(&log);
    let codes: Vec<Code> = o.iter().map(|(c, _)| *c).collect();
    assert!(
        o.iter().any(|(c, a)| *c == Code::VertexAttrib4f && a[0] == 1 && a[2] == 0.5f32.to_bits()),
        "current color"
    );
    assert!(codes.contains(&Code::GenerateMipmap), "GENERATE_MIPMAP after the level-0 upload");
    let data = o.iter().find(|(c, a)| *c == Code::VertexData && a[0] == 0).expect("vertex data");
    assert_eq!(&data.1[..4], &[0, 2, 0x1406, 0], "GL_FIXED arrives as float, unnormalized");
    let link = codes.iter().position(|c| *c == Code::LinkProgram).expect("a generated program");
    let use_p = codes.iter().position(|c| *c == Code::UseProgram).unwrap();
    let draw = codes.iter().rposition(|c| *c == Code::DrawArrays).unwrap();
    assert!(link < use_p && use_p < draw);
    assert!(codes[use_p..draw].contains(&Code::UniformMatrixfv), "u_mvp before the draw");
    let blob: Vec<u8> = log.borrow().batches.iter().flat_map(|b| b.1.clone()).collect();
    let text = String::from_utf8_lossy(&blob);
    assert!(text.contains("c.a *= t.a;"), "an ALPHA texture under MODULATE");
    assert!(text.contains("if (!(c.a > u_aref)) discard;"));
    assert!(gu.gfx.gl.log.is_empty(), "{:?}", gu.gfx.gl.log);

    // Lighting state too (snapshot version 4).
    let amb: Vec<u8> = [0.1f32, 0.2, 0.3, 1.0].iter().flat_map(|v| v.to_le_bytes()).collect();
    let mut s = call(e::glEnable, &[V::S(0x4003)]); // LIGHT3
    s.extend(call(e::glLightfv, &[V::S(0x4003), V::S(0x1200), V::B(&amb)]));
    s.extend(call(e::glMaterialf, &[V::S(0x0408), V::S(0x1601), f(12.0)]));
    s.extend(call(e::glFinishRoundTrip, &[]));
    gu.send(1, &s);
    gu.recv(1, 4);
    // A snapshot keeps the fixed-function state and the program.
    let mut w = vetro_snapshot::Writer::new();
    gu.gfx.save_state(&mut w);
    let bytes = w.into_bytes();
    let (mut other, log2) = guest();
    other.gfx.restore_state(&mut vetro_snapshot::Reader::new(&bytes)).unwrap();
    let e1 = other.gfx.gl.ctxs[&ctx].es1.as_deref().expect("ES1 state restored");
    assert_eq!(e1.stacks[0].last().unwrap()[12], 1.0);
    assert!(e1.alpha_test && e1.tex2d[0]);
    assert!(e1.lights[3].on && e1.lights[3].ambient == [0.1, 0.2, 0.3, 1.0] && e1.material.shininess == 12.0);
    let links = ops(&log2).iter().filter(|(c, _)| *c == Code::LinkProgram).count();
    let mut s = call(e::glDrawArrays, &[V::S(4), V::S(0), V::S(3)]);
    s.extend(call(e::glFinishRoundTrip, &[]));
    other.send(1, &s);
    other.recv(1, 4);
    let o = ops(&log2);
    assert!(o.iter().any(|(c, _)| *c == Code::DrawArrays));
    assert_eq!(
        o.iter().filter(|(c, _)| *c == Code::LinkProgram).count(),
        links,
        "the restored program is reused"
    );
    assert!(other.gfx.gl.log.is_empty(), "{:?}", other.gfx.gl.log);
}
/// The scalar forms of glTexEnv set the environment (they were read as the
/// vector forms: "glTexEnvi" contains a 'v'), and GL_COMBINE's parameters
/// arrive (`guest::scene_es1_combine`).
#[test]
fn opengl_es1_scalar_tex_env_sets_combine() {
    let (mut gu, _log) = guest();
    crate::guest::scene_es1_combine(&mut gu);
    let e = gu.gfx.gl.ctxs.values().find_map(|c| c.es1.as_deref()).expect("an ES1 context");
    assert_eq!(e.env_mode[0], 0x8570, "COMBINE");
    let c = e.combine[0];
    assert_eq!((c.rgb, c.alpha), (0x8575, 0x1E01));
    assert_eq!(c.src_rgb, [0x1702, 0x8577, 0x1702]);
    assert_eq!(c.op_rgb[2], 0x0302);
    assert!(e.clip_on && (e.clip[3] - 32.0).abs() < 1e-5, "{:?}", e.clip);
    assert!(gu.gfx.gl.log.is_empty(), "{:?}", gu.gfx.gl.log);
}

/// A gfxstream snapshot written by the version-2 code (every prebuilt
/// snapshot published before ADR 0053, and visitors' saved phones) still
/// restores, and the guest goes on drawing with its old program, texture
/// alias and vertex array. Made at commit acfc2f7~1 by saving
/// `guest::scene` with the null executor.
#[test]
fn a_version_2_snapshot_still_restores() {
    let bytes = include_bytes!("../tests/fixtures/scene-snapshot-v2.bin");
    assert_eq!(u32::from_le_bytes(bytes[..4].try_into().unwrap()), 2, "the fixture is version 2");
    let (mut gu, log) = guest();
    gu.gfx.restore_state(&mut vetro_snapshot::Reader::new(bytes)).unwrap();
    let progs: Vec<u32> = gu.gfx.gl.shares.values().flat_map(|s| s.programs.values().map(|p| p.id)).collect();
    assert!(!progs.is_empty());
    crate::guest::scene_redraw(&mut gu);
    let o = ops(&log);
    for id in &progs {
        assert!(o.iter().any(|(c, a)| *c == Code::LinkProgram && a == &[*id]), "program {id} relinked");
    }
    assert!(o.iter().any(|(c, _)| *c == Code::DrawArrays), "the guest draws again");
    assert!(gu.gfx.gl.log.is_empty(), "{:?}", gu.gfx.gl.log);
}

/// GL_FIXED arrays in buffer objects (WebGL has none): the buffer's data is
/// converted to floats at each draw, for glDrawArrays and for indices in an
/// element buffer, and the array survives a snapshot (version 7).
#[test]
fn opengl_es1_fixed_arrays_in_buffer_objects() {
    use crate::tables::gles1 as e;
    let (mut gu, log) = guest();
    gu.color_buffer(7, formats::VIRGL_FORMAT_R8G8B8A8_UNORM, 8, 8);
    gu.open(1, "pipe:opengles");
    let mut s = 0u32.to_le_bytes().to_vec();
    s.extend(call(rc::rcCreateContext, &[V::S(0), V::S(0), V::S(1)]));
    gu.send(1, &s);
    let ctx = gu.u32(1);
    gu.send(1, &call(rc::rcCreateWindowSurface, &[V::S(0), V::S(8), V::S(8)]));
    let surf = gu.u32(1);
    let mut s = call(rc::rcSetWindowColorBuffer, &[V::S(u64::from(surf)), V::S(7)]);
    s.extend(call(rc::rcMakeCurrent, &[V::S(u64::from(ctx)), V::S(u64::from(surf)), V::S(u64::from(surf))]));
    gu.send(1, &s);
    assert_eq!(gu.u32(1), 1);
    gu.send(1, &call(e::glGenBuffers, &[V::S(2), V::O(8)]));
    let r = gu.recv(1, 8);
    let (vbo, ibo) =
        (u32::from_le_bytes(r[..4].try_into().unwrap()), u32::from_le_bytes(r[4..8].try_into().unwrap()));
    // Three 2D vertices in 16.16, after 4 bytes of padding, stride 12.
    let mut data = vec![0u8; 4];
    for v in [[1i32, 2], [3, 4], [5, 6]] {
        data.extend((v[0] << 16).to_le_bytes());
        data.extend((v[1] << 16).to_le_bytes());
        data.extend([0; 4]);
    }
    let idx: Vec<u8> = [2u16, 0].iter().flat_map(|i| i.to_le_bytes()).collect();
    let mut s = call(e::glBindBuffer, &[V::S(0x8892), V::S(u64::from(vbo))]);
    s.extend(call(e::glBufferData, &[V::S(0x8892), V::S(data.len() as u64), V::B(&data), V::S(0x88E4)]));
    s.extend(call(e::glBindBuffer, &[V::S(0x8893), V::S(u64::from(ibo))]));
    s.extend(call(e::glBufferData, &[V::S(0x8893), V::S(4), V::B(&idx), V::S(0x88E4)]));
    s.extend(call(e::glEnableClientState, &[V::S(0x8074)]));
    s.extend(call(e::glVertexPointerOffset, &[V::S(2), V::S(0x140C), V::S(12), V::S(4)]));
    s.extend(call(e::glDrawArrays, &[V::S(0), V::S(1), V::S(2)])); // vertices 1 and 2: 3 needed
    s.extend(call(e::glDrawElementsOffset, &[V::S(0), V::S(2), V::S(0x1403), V::S(0)]));
    s.extend(call(e::glFinishRoundTrip, &[]));
    gu.send(1, &s);
    gu.recv(1, 4);
    let floats = |v: &[f32]| v.iter().flat_map(|f| f.to_le_bytes()).collect::<Vec<u8>>();
    let want = floats(&[1., 2., 3., 4., 5., 6.]);
    let o = ops(&log);
    let datas = o.iter().filter(|(c, a)| *c == Code::VertexData && a[..3] == [0, 2, 0x1406]).count();
    assert_eq!(datas, 2, "one float upload per draw");
    let blob: Vec<u8> = log.borrow().batches.iter().flat_map(|b| b.1.clone()).collect();
    assert!(blob.windows(want.len()).any(|w| w == want), "the fixed-point vertices as floats");
    assert!(gu.gfx.gl.log.is_empty(), "{:?}", gu.gfx.gl.log);

    let mut w = vetro_snapshot::Writer::new();
    gu.gfx.save_state(&mut w);
    let bytes = w.into_bytes();
    let (mut other, log2) = guest();
    other.gfx.restore_state(&mut vetro_snapshot::Reader::new(&bytes)).unwrap();
    let mut s = call(e::glDrawArrays, &[V::S(0), V::S(0), V::S(3)]);
    s.extend(call(e::glFinishRoundTrip, &[]));
    other.send(1, &s);
    other.recv(1, 4);
    let o = ops(&log2);
    assert!(
        o.iter().any(|(c, a)| *c == Code::VertexData && a[..3] == [0, 2, 0x1406]),
        "converted after a restore too"
    );
    assert!(other.gfx.gl.log.is_empty(), "{:?}", other.gfx.gl.log);
}

/// Ops of a `Recorder` log: (code, argument words).
fn recorder_ops(rec: &[u8]) -> Vec<(Code, Vec<u32>)> {
    let u = |p: usize| u32::from_le_bytes(rec[p..p + 4].try_into().unwrap());
    let (mut v, mut p) = (Vec::new(), 0);
    while p + 12 <= rec.len() {
        let (nw, nb, no) = (u(p) as usize, u(p + 4) as usize, u(p + 8) as usize);
        let words: Vec<u32> = (0..nw).map(|i| u(p + 12 + i * 4)).collect();
        let mut i = 0;
        while i < words.len() {
            let n = (words[i] & 0xffff) as usize;
            v.push((CODES[(words[i] >> 16) as usize].0, words[i + 1..i + n].to_vec()));
            i += n;
        }
        p += 12 + nw * 4 + nb + no;
    }
    assert_eq!(p, rec.len(), "whole batches");
    v
}

/// A graphics capture's keyframe (ADR 0071): the snapshot's rebuild (reset,
/// objects, contents read back now), a present of the scanout, then the
/// live state the decoder had applied (here the scene's program, its
/// external texture and the window's framebuffer), so the guest's next
/// batches replay after it as they ran. The live renderer only reads back:
/// its applied state and the ops that follow are those it would have had
/// without the keyframe.
#[test]
fn capture_keyframe_rebuilds_then_applies_the_live_state() {
    let (mut gu, log) = guest();
    crate::guest::scene(&mut gu);
    let applied = gu.gfx.gl.applied.clone();
    assert_ne!(applied.program, 0, "the scene leaves its program bound");
    let before = log.borrow().batches.len();
    assert_eq!(gu.gfx.capture_keyframe(0), None, "over the limit: nothing read back");
    assert_eq!(log.borrow().batches.len(), before);
    let n_ops = ops(&log).len();
    let key = gu.gfx.capture_keyframe(usize::MAX).expect("a keyframe");
    assert!(
        log.borrow().batches.len() > before,
        "live batches: the readbacks, one per item (ADR 0088 step 2)"
    );
    let read = ops(&log).split_off(n_ops);
    assert!(
        read.iter()
            .all(|(c, _)| matches!(c, Code::ReadTexture | Code::ReadTextureLevel | Code::ReadBufferData)),
        "{read:?}"
    );
    assert_eq!(gu.gfx.gl.applied, applied, "the live state is untouched");

    let o = recorder_ops(&key);
    assert_eq!(o[0].0, Code::ResetAll);
    let cb7 = gu.gfx.gl.cbs[&7].id;
    let reset = o.iter().position(|(c, _)| *c == Code::ResetState).expect("the rebuild's end");
    let present = o.iter().position(|(c, a)| *c == Code::Present && a == &[cb7, 64, 64]).expect("scanout 0");
    assert!(reset < present);
    let tail = &o[present + 1..];
    assert!(tail.iter().any(|(c, a)| *c == Code::UseProgram && a == &[applied.program]), "{tail:?}");
    assert!(
        tail.iter()
            .any(|(c, a)| *c == Code::BindFramebuffer && a[1] == applied.draw_fbo && applied.draw_fbo != 0),
        "{tail:?}"
    );

    // The guest goes on with the live renderer, as without the keyframe.
    let mut s = call(g::glClear, &[V::S(0x4000)]);
    s.extend(call(g::glFinishRoundTrip, &[]));
    gu.send(1, &s);
    let o = ops(&log);
    let next: Vec<Code> = o[o.len() - 2..].iter().map(|(c, _)| *c).collect();
    assert!(next.contains(&Code::Clear), "{next:?}");
    assert!(gu.gfx.gl.log.is_empty(), "{:?}", gu.gfx.gl.log);
}

/// Texture swizzle (ADR 0072): Skia sets the identity on a texture's first
/// bind (`GL_TEXTURE_SWIZZLE_R` = `GL_RED` ...), which WebGL2 rejects with
/// INVALID_ENUM. The identity never reaches WebGL, live or at a snapshot's
/// restore, but stays in the texture's record; any other swizzle is logged.
#[test]
fn texture_swizzle_is_kept_but_never_set_on_webgl() {
    let (mut gu, log) = guest();
    crate::guest::scene(&mut gu);
    let mut s = call(g::glGenTextures, &[V::S(1), V::O(4)]);
    s.extend(call(g::glFinishRoundTrip, &[]));
    gu.send(1, &s);
    let tex = u32::from_le_bytes(gu.recv(1, 8)[..4].try_into().unwrap());
    let before = ops(&log).len();
    let mut s = call(g::glBindTexture, &[V::S(0x0DE1), V::S(u64::from(tex))]);
    s.extend(call(g::glTexStorage2D, &[V::S(0x0DE1), V::S(1), V::S(0x8229), V::S(4), V::S(4)]));
    s.extend(call(g::glTexParameteri, &[V::S(0x0DE1), V::S(0x2801), V::S(0x2600)])); // MIN_FILTER NEAREST
    for (pname, v) in [(0x8E42, 0x1903), (0x8E43, 0x1904), (0x8E44, 0x1905)] {
        s.extend(call(g::glTexParameteri, &[V::S(0x0DE1), V::S(pname), V::S(v)]));
    }
    s.extend(call(g::glTexParameteriv, &[V::S(0x0DE1), V::S(0x8E45), V::B(&0x1906u32.to_le_bytes())]));
    s.extend(call(g::glFinishRoundTrip, &[]));
    gu.send(1, &s);
    gu.recv(1, 4);
    let is_swizzle = |(c, a): &(Code, Vec<u32>)| {
        matches!(c, Code::TexParameteri | Code::TexParameterf) && (0x8E42..=0x8E46).contains(&a[1])
    };
    let o = ops(&log);
    assert!(o[before..].iter().any(|(c, a)| *c == Code::TexParameteri && a == &[0x0DE1, 0x2801, 0x2600]));
    assert!(!o.iter().any(is_swizzle), "a swizzle reached WebGL");
    assert!(gu.gfx.gl.log.is_empty(), "{:?}", gu.gfx.gl.log);
    let tex_id = gu.gfx.gl.shares.values().find_map(|s| s.textures.get(tex)).unwrap();
    let params = |gl: &crate::gl::Gl| {
        gl.shares.values().find_map(|s| s.tex_info.get(&tex_id)).map(|ti| ti.params.clone()).unwrap()
    };
    let kept = params(&gu.gfx.gl);
    assert_eq!(kept.get(&0x8E42), Some(&(false, 0x1903)));
    assert_eq!(kept.get(&0x8E45), Some(&(false, 0x1906)));

    // Restored: the record comes back whole, WebGL gets no swizzle.
    let mut w = vetro_snapshot::Writer::new();
    gu.gfx.save_state(&mut w);
    let (mut other, log2) = guest();
    other.gfx.restore_state(&mut vetro_snapshot::Reader::new(&w.into_bytes())).unwrap();
    let o = ops(&log2);
    assert!(o.iter().any(|(c, a)| *c == Code::TexParameteri && a == &[0x0DE1, 0x2801, 0x2600]));
    assert!(!o.iter().any(is_swizzle), "a swizzle reached WebGL at the restore");
    assert_eq!(params(&other.gfx.gl), kept);

    // A swizzle that is not the identity (alpha from red, as an R8 texture
    // read as alpha would need) cannot be applied: logged, not sent.
    let mut s = call(g::glTexParameteri, &[V::S(0x0DE1), V::S(0x8E45), V::S(0x1903)]);
    s.extend(call(g::glTexParameterf, &[V::S(0x0DE1), V::S(0x8E42), V::S(u64::from(0.0f32.to_bits()))]));
    s.extend(call(g::glFinishRoundTrip, &[]));
    gu.send(1, &s);
    gu.recv(1, 4);
    assert!(!ops(&log).iter().any(is_swizzle));
    assert_eq!(
        gu.gfx.gl.log,
        [
            "texture swizzle 0x8e45 = 0x1903 not applied (WebGL2 has no texture swizzle)",
            "texture swizzle 0x8e42 = 0x0 not applied (WebGL2 has no texture swizzle)"
        ]
    );
}

/// A new name from a `glGen*` call.
fn gen_name(gu: &mut Guest, op: u32) -> u32 {
    let mut s = call(op, &[V::S(1), V::O(4)]);
    s.extend(call(g::glFinishRoundTrip, &[]));
    gu.send(1, &s);
    u32::from_le_bytes(gu.recv(1, 8)[..4].try_into().unwrap())
}

/// Replays a restore's ops on a model of WebGL2's bindings and object
/// lifetimes: every op that needs a binding has it (an attachment needs a
/// live framebuffer bound, an attribute pointer a live ARRAY_BUFFER), and
/// every bind names a live object (WebGL binds the default for an unknown
/// one). Returns the violations.
fn binding_violations(o: &[(Code, Vec<u32>)]) -> Vec<String> {
    use crate::exec::Kind;
    use std::collections::HashSet;
    let mut live: HashSet<(u32, u32)> = HashSet::new();
    let (mut draw, mut array) = (0u32, 0u32);
    let mut bad = Vec::new();
    let is = |live: &HashSet<(u32, u32)>, k: Kind, id: u32| id == 0 || live.contains(&(k as u32, id));
    for (i, (c, a)) in o.iter().enumerate() {
        match c {
            Code::ResetAll => live.clear(),
            Code::Create => {
                live.insert((a[0], a[1]));
            }
            Code::Delete => {
                live.remove(&(a[0], a[1]));
            }
            Code::BindFramebuffer => {
                if !is(&live, Kind::Framebuffer, a[1]) {
                    bad.push(format!(
                        "op {i}: BindFramebuffer of a framebuffer that does not exist ({})",
                        a[1]
                    ));
                }
                if a[0] == 0x8CA9 || a[0] == 0x8D40 {
                    draw = if is(&live, Kind::Framebuffer, a[1]) { a[1] } else { 0 };
                }
            }
            Code::FramebufferTexture2D | Code::FramebufferRenderbuffer if draw == 0 => {
                bad.push(format!("op {i}: {c:?} {a:x?} with no framebuffer bound"));
            }
            Code::BindBuffer if a[0] == 0x8892 => {
                if !is(&live, Kind::Buffer, a[1]) {
                    bad.push(format!("op {i}: BindBuffer of a buffer that does not exist ({})", a[1]));
                }
                array = if is(&live, Kind::Buffer, a[1]) { a[1] } else { 0 };
            }
            Code::BindVertexArray if !is(&live, Kind::VertexArray, a[0]) => {
                bad.push(format!("op {i}: BindVertexArray of a vertex array that does not exist ({})", a[0]));
            }
            Code::VertexAttribPointer | Code::VertexAttribIPointer if array == 0 => {
                bad.push(format!("op {i}: {c:?} {a:x?} with no ARRAY_BUFFER bound"));
            }
            _ => {}
        }
    }
    bad
}

/// A snapshot's restore replays the framebuffer attachments and vertex
/// attribute pointers of the live objects only, each with its object bound.
/// The record kept the attachments of framebuffers and the pointers of
/// vertex arrays the guest had deleted (and pointers into deleted buffers):
/// their replay bound nothing (the object no longer exists) and every one
/// failed with INVALID_OPERATION on WebGL, after every restore of a phone.
#[test]
fn restore_replays_attachments_and_pointers_with_their_bindings() {
    let (mut gu, log) = guest();
    crate::guest::scene(&mut gu);
    let tex = gen_name(&mut gu, g::glGenTextures);
    let rb = gen_name(&mut gu, g::glGenRenderbuffers);
    let mut s = call(g::glBindTexture, &[V::S(0x0DE1), V::S(u64::from(tex))]);
    s.extend(call(g::glTexStorage2D, &[V::S(0x0DE1), V::S(1), V::S(0x8058), V::S(8), V::S(8)]));
    s.extend(call(g::glBindRenderbuffer, &[V::S(0x8D41), V::S(u64::from(rb))]));
    s.extend(call(g::glRenderbufferStorage, &[V::S(0x8D41), V::S(0x88F0), V::S(8), V::S(8)]));
    gu.send(1, &s);
    // Framebuffer `kept` stays; `gone` is deleted with its attachments.
    let kept = gen_name(&mut gu, g::glGenFramebuffers);
    let gone = gen_name(&mut gu, g::glGenFramebuffers);
    let mut s = Vec::new();
    for fb in [kept, gone] {
        s.extend(call(g::glBindFramebuffer, &[V::S(0x8D40), V::S(u64::from(fb))]));
        s.extend(call(
            g::glFramebufferTexture2D,
            &[V::S(0x8D40), V::S(0x8CE0), V::S(0x0DE1), V::S(u64::from(tex)), V::S(0)],
        ));
        s.extend(call(
            g::glFramebufferRenderbuffer,
            &[V::S(0x8D40), V::S(0x821A), V::S(0x8D41), V::S(u64::from(rb))],
        ));
    }
    s.extend(call(g::glBindFramebuffer, &[V::S(0x8D40), V::S(0)]));
    s.extend(call(g::glDeleteFramebuffers, &[V::S(1), V::B(&gone.to_le_bytes())]));
    gu.send(1, &s);
    // Vertex array `va` stays, `vb` is deleted; buffer `dead` is deleted
    // while `va`'s attribute 1 still points into it.
    let va = gen_name(&mut gu, g::glGenVertexArrays);
    let vb = gen_name(&mut gu, g::glGenVertexArrays);
    let buf = gen_name(&mut gu, g::glGenBuffers);
    let dead = gen_name(&mut gu, g::glGenBuffers);
    let mut s = Vec::new();
    for b in [buf, dead] {
        s.extend(call(g::glBindBuffer, &[V::S(0x8892), V::S(u64::from(b))]));
        s.extend(call(g::glBufferData, &[V::S(0x8892), V::S(64), V::B(&[7; 64]), V::S(0x88E4)]));
    }
    let ptr = |i: u64, b: u32| {
        let mut s = call(g::glBindBuffer, &[V::S(0x8892), V::S(u64::from(b))]);
        s.extend(call(
            g::glVertexAttribPointerOffset,
            &[V::S(i), V::S(2), V::S(0x1406), V::S(0), V::S(28), V::S(8)],
        ));
        s
    };
    s.extend(call(g::glBindVertexArray, &[V::S(u64::from(vb))]));
    s.extend(ptr(0, buf));
    s.extend(call(g::glBindVertexArray, &[V::S(u64::from(va))]));
    s.extend(ptr(0, buf));
    s.extend(ptr(1, dead));
    s.extend(call(g::glBindVertexArray, &[V::S(0)]));
    s.extend(call(g::glBindBuffer, &[V::S(0x8892), V::S(0)]));
    s.extend(call(g::glDeleteVertexArrays, &[V::S(1), V::B(&vb.to_le_bytes())]));
    s.extend(call(g::glDeleteBuffers, &[V::S(1), V::B(&dead.to_le_bytes())]));
    s.extend(call(g::glFinishRoundTrip, &[]));
    gu.send(1, &s);
    gu.recv(1, 4);
    assert!(gu.gfx.gl.log.is_empty(), "{:?}", gu.gfx.gl.log);
    let live = binding_violations(&ops(&log));
    assert!(live.is_empty(), "the live stream: {live:#?}");
    let share = gu.gfx.gl.shares.values().find(|s| s.textures.get(tex).is_some()).unwrap();
    let (tex_id, rb_id, buf_id) = (
        share.textures.get(tex).unwrap(),
        share.renderbuffers.get(rb).unwrap(),
        share.buffers.get(buf).unwrap(),
    );

    // A delete prunes the records now; snapshots saved before that (the
    // published ones) still hold them: the records of deleted objects.
    for c in gu.gfx.gl.ctxs.values_mut() {
        if let Some((&(fbo, at), v)) = c.fb_ops.iter().next() {
            assert_ne!(fbo, 0xdead);
            let v = v.clone();
            c.fb_ops.insert((0xdead, at), v);
        }
        if let Some((_, attrs)) = c.vao_attribs.iter().next() {
            let attrs = *attrs;
            c.vao_attribs.insert(0xbeef, attrs);
        }
    }

    let mut w = vetro_snapshot::Writer::new();
    gu.gfx.save_state(&mut w);
    let (mut other, log2) = guest();
    other.gfx.restore_state(&mut vetro_snapshot::Reader::new(&w.into_bytes())).unwrap();
    let o = ops(&log2);
    let bad = binding_violations(&o);
    assert!(bad.is_empty(), "the restore: {bad:#?}");
    // The live framebuffer gets both attachments back, the live vertex
    // array its pointer into the live buffer.
    assert!(o.iter().any(|(c, a)| *c == Code::FramebufferTexture2D && a[1..4] == [0x8CE0, 0x0DE1, tex_id]));
    assert!(o.iter().any(|(c, a)| *c == Code::FramebufferRenderbuffer && a[1..] == [0x821A, 0x8D41, rb_id]));
    let bind = o.iter().position(|(c, a)| *c == Code::BindBuffer && a == &[0x8892, buf_id]).unwrap();
    assert_eq!(o[bind + 1], (Code::VertexAttribPointer, vec![0, 2, 0x1406, 0, 28, 8]));
    // The keyframe of a capture (ADR 0071) is the same replay.
    let key = gu.gfx.capture_keyframe(usize::MAX).expect("a keyframe");
    let bad = binding_violations(&recorder_ops(&key));
    assert!(bad.is_empty(), "the keyframe: {bad:#?}");
}

/// A colour buffer of the largest width and height: its size saturates (the
/// device then refuses it as over its memory) instead of overflowing
/// width x height x 4 (found by fuzzing, ADR 0100).
#[test]
fn the_largest_colour_buffer_has_a_saturated_size() {
    let (mut gu, _log) = guest();
    let huge = Create3d {
        target: 2,
        format: formats::VIRGL_FORMAT_R8G8B8A8_UNORM,
        bind: formats::VIRGL_BIND_RENDER_TARGET,
        width: u32::MAX,
        height: u32::MAX,
        depth: 1,
        array_size: 1,
        ..Create3d::default()
    };
    assert_eq!(gu.gfx.resource_create(7, &huge).unwrap(), u64::MAX);
}
