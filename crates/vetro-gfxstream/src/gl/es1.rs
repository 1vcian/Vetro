//! OpenGL ES 1.1 (the "CM" profile) on top of the GLES2 path (ADR 0053).
//!
//! WebGL2 has no fixed-function pipeline, so an ES1 context is emulated the
//! way upstream's `CoreProfileEngine` does it: the calls ES1 shares with
//! GLES2 (textures, buffers, blending, depth, framebuffers, the OES
//! aliases) go to the GLES2 handlers unchanged; the fixed-function state
//! (matrix stacks, current color, normal and texture coordinates, client
//! arrays, texture environments, alpha test, fog, point size) is kept here
//! and, at each draw, becomes a generated GLSL program with its uniforms.
//! The programs are ordinary objects of the context's share group, created
//! through the GLES2 handlers, so snapshots rebuild them like the guest's own.
//!
//! Client arrays use fixed attribute locations (`ATTR_*`); the current
//! color, normal and texture coordinates are those attributes' current
//! values, which is what ES1 means by them.
//!
//! Not emulated yet (logged once when used): lighting and materials, user
//! clip planes, logic ops, point sprites and point parameters, texture
//! coordinate generation, `GL_COMBINE` (drawn as `GL_MODULATE`), the
//! `OES_draw_texture` and matrix palette extensions, `GL_FIXED` arrays in
//! buffer objects.

use std::collections::{BTreeMap, BTreeSet};
use std::sync::OnceLock;

use super::{Gl, Thread};
use crate::state;
use crate::tables::{GLES1, GLES1_BASE, GLES2, GLES2_BASE, gles1 as e, gles2 as g};
use crate::wire::{Arg, Args, Reply};

/// Attribute locations of the ES1 arrays.
pub const ATTR_VERTEX: u32 = 0;
pub const ATTR_COLOR: u32 = 1;
pub const ATTR_NORMAL: u32 = 2;
pub const ATTR_TEXCOORD: u32 = 3; // + unit
const ATTR_NAMES: [&str; 5] = ["a_pos", "a_color", "a_normal", "a_tc0", "a_tc1"];

/// Texture units of the fixed-function pipeline (`GL_MAX_TEXTURE_UNITS`).
pub const UNITS: usize = 2;
/// Matrix stacks: modelview, projection, one texture stack per unit.
const STACKS: usize = 2 + UNITS;
const STACK_DEPTH: [usize; STACKS] = [16, 2, 2, 2];

pub type Mat = [f32; 16];
const IDENTITY: Mat = [1., 0., 0., 0., 0., 1., 0., 0., 0., 0., 1., 0., 0., 0., 0., 1.];

const GL_TEXTURE_2D: u32 = 0x0DE1;
const GL_FLOAT: u32 = 0x1406;
const GL_FIXED: u32 = 0x140C;
const GL_MODELVIEW: u32 = 0x1700;
const GL_PROJECTION: u32 = 0x1701;
const GL_TEXTURE: u32 = 0x1702;
const GL_MODULATE: u32 = 0x2100;
const GL_DECAL: u32 = 0x2101;
const GL_ADD: u32 = 0x0104;
const GL_BLEND: u32 = 0x0BE2;
const GL_REPLACE: u32 = 0x1E01;
const GL_COMBINE: u32 = 0x8570;
const GL_TEXTURE_ENV: u32 = 0x2300;
const GL_TEXTURE_ENV_MODE: u32 = 0x2200;
const GL_TEXTURE_ENV_COLOR: u32 = 0x2201;
const GL_ALPHA_TEST: u32 = 0x0BC0;
const GL_FOG: u32 = 0x0B60;
const GL_LIGHTING: u32 = 0x0B50;
const GL_FOG_DENSITY: u32 = 0x0B62;
const GL_FOG_START: u32 = 0x0B63;
const GL_FOG_END: u32 = 0x0B64;
const GL_FOG_MODE: u32 = 0x0B65;
const GL_FOG_COLOR: u32 = 0x0B66;
const GL_LINEAR: u32 = 0x2601;
const GL_EXP: u32 = 0x0800;
const GL_EXP2: u32 = 0x0801;
const GL_ALWAYS: u32 = 0x0207;
const GL_GENERATE_MIPMAP: u32 = 0x8191;
const GL_VERTEX_ARRAY: u32 = 0x8074;
const GL_NORMAL_ARRAY: u32 = 0x8075;
const GL_COLOR_ARRAY: u32 = 0x8076;
const GL_TEXTURE_COORD_ARRAY: u32 = 0x8078;

/// One generated program: its guest name in the share group, its uniform
/// locations (in `UNIFORMS` order) and the values last sent (not saved: a
/// restored program gets them again).
#[derive(Clone, Debug, Default)]
pub struct Program {
    pub name: u32,
    pub locs: Vec<i32>,
    pub last: Vec<Vec<u32>>,
}

/// The fixed-function state of an ES1 context.
#[derive(Clone, Debug)]
pub struct Es1 {
    pub matrix_mode: u32,
    pub stacks: [Vec<Mat>; STACKS],
    pub client_unit: u32,
    pub tex2d: [bool; UNITS],
    pub env_mode: [u32; UNITS],
    pub env_color: [[f32; 4]; UNITS],
    pub alpha_test: bool,
    pub alpha_func: u32,
    pub alpha_ref: f32,
    pub fog: bool,
    pub fog_mode: u32,
    /// Density, start, end.
    pub fog_params: [f32; 3],
    pub fog_color: [f32; 4],
    pub lighting: bool,
    pub point_size: f32,
    /// Host textures with `GL_GENERATE_MIPMAP` on.
    pub gen_mipmap: BTreeSet<u32>,
    /// Program key → program.
    pub programs: BTreeMap<u32, Program>,
}

impl Default for Es1 {
    fn default() -> Self {
        Self {
            matrix_mode: GL_MODELVIEW,
            stacks: std::array::from_fn(|_| vec![IDENTITY]),
            client_unit: 0,
            tex2d: [false; UNITS],
            env_mode: [GL_MODULATE; UNITS],
            env_color: [[0.0; 4]; UNITS],
            alpha_test: false,
            alpha_func: GL_ALWAYS,
            alpha_ref: 0.0,
            fog: false,
            fog_mode: GL_EXP,
            fog_params: [1.0, 0.0, 1.0],
            fog_color: [0.0; 4],
            lighting: false,
            point_size: 1.0,
            gen_mipmap: BTreeSet::new(),
            programs: BTreeMap::new(),
        }
    }
}

// ---- matrices (column-major, like GL) ----

pub fn mat_mul(a: &Mat, b: &Mat) -> Mat {
    let mut r = [0f32; 16];
    for c in 0..4 {
        for row in 0..4 {
            r[c * 4 + row] = (0..4).map(|k| a[k * 4 + row] * b[c * 4 + k]).sum();
        }
    }
    r
}

fn translate(x: f32, y: f32, z: f32) -> Mat {
    let mut m = IDENTITY;
    m[12] = x;
    m[13] = y;
    m[14] = z;
    m
}

fn scale(x: f32, y: f32, z: f32) -> Mat {
    let mut m = IDENTITY;
    m[0] = x;
    m[5] = y;
    m[10] = z;
    m
}

fn rotate(deg: f32, x: f32, y: f32, z: f32) -> Mat {
    let len = (x * x + y * y + z * z).sqrt();
    if len == 0.0 {
        return IDENTITY;
    }
    let (x, y, z) = (x / len, y / len, z / len);
    let (s, c) = deg.to_radians().sin_cos();
    let k = 1.0 - c;
    [
        x * x * k + c,
        y * x * k + z * s,
        x * z * k - y * s,
        0.0,
        x * y * k - z * s,
        y * y * k + c,
        y * z * k + x * s,
        0.0,
        x * z * k + y * s,
        y * z * k - x * s,
        z * z * k + c,
        0.0,
        0.0,
        0.0,
        0.0,
        1.0,
    ]
}

fn ortho(l: f32, r: f32, b: f32, t: f32, n: f32, f: f32) -> Mat {
    if l == r || b == t || n == f {
        return IDENTITY;
    }
    let mut m = IDENTITY;
    m[0] = 2.0 / (r - l);
    m[5] = 2.0 / (t - b);
    m[10] = -2.0 / (f - n);
    m[12] = -(r + l) / (r - l);
    m[13] = -(t + b) / (t - b);
    m[14] = -(f + n) / (f - n);
    m
}

fn frustum(l: f32, r: f32, b: f32, t: f32, n: f32, f: f32) -> Mat {
    if l == r || b == t || n == f || n <= 0.0 || f <= 0.0 {
        return IDENTITY;
    }
    let mut m = [0f32; 16];
    m[0] = 2.0 * n / (r - l);
    m[5] = 2.0 * n / (t - b);
    m[8] = (r + l) / (r - l);
    m[9] = (t + b) / (t - b);
    m[10] = -(f + n) / (f - n);
    m[11] = -1.0;
    m[14] = -2.0 * f * n / (f - n);
    m
}

// ---- program generation ----

/// Uniforms of a generated program, in `Program::locs` order.
const UNIFORMS: [&str; 12] = [
    "u_mvp", "u_mv", "u_tm0", "u_tm1", "u_env0", "u_env1", "u_aref", "u_fogc", "u_fogp", "u_psize", "u_s0",
    "u_s1",
];

/// Base format of a texture as the texture environment sees it.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Base {
    Alpha = 0,
    Luminance = 1,
    LuminanceAlpha = 2,
    Rgb = 3,
    Rgba = 4,
}

pub fn base_of(ifmt: u32) -> Base {
    match ifmt {
        0x1906 => Base::Alpha,
        0x1909 => Base::Luminance,
        0x190A => Base::LuminanceAlpha,
        0x1907 | 0x8051 | 0x8D62 => Base::Rgb, // RGB, RGB8, RGB565
        _ => Base::Rgba,
    }
}

fn env_index(mode: u32) -> u32 {
    match mode {
        GL_REPLACE => 1,
        GL_DECAL => 2,
        GL_BLEND => 3,
        GL_ADD => 4,
        _ => 0, // MODULATE, and COMBINE approximated by it
    }
}

/// The program key: per unit 7 bits (on, environment, base format), then
/// the alpha test function (4 bits, 0 = off) and the fog mode (2 bits).
pub fn key(units: [Option<(u32, Base)>; UNITS], alpha: Option<u32>, fog: Option<u32>) -> u32 {
    let mut k = 0u32;
    for (u, x) in units.iter().enumerate() {
        if let Some((env, base)) = x {
            k |= (1 | env_index(*env) << 1 | (*base as u32) << 4) << (7 * u);
        }
    }
    k |= alpha.map_or(0, |f| (f & 7) + 1) << 14;
    k |= match fog {
        Some(GL_LINEAR) => 1,
        Some(GL_EXP) => 2,
        Some(GL_EXP2) => 3,
        _ => 0,
    } << 18;
    k
}

/// GLSL ES 1.00 sources (vertex, fragment) of the program for `key`.
pub fn sources(key: u32) -> (String, String) {
    let unit = |u: usize| {
        let b = key >> (7 * u);
        (b & 1 != 0).then_some(((b >> 1) & 7, (b >> 4) & 7))
    };
    let alpha = (key >> 14) & 15;
    let fog = (key >> 18) & 3;
    let mut vs = String::from(
        "attribute vec4 a_pos;\nattribute vec4 a_color;\nuniform mat4 u_mvp;\nuniform float u_psize;\nvarying vec4 v_color;\n",
    );
    let mut fs = String::from("precision highp float;\nvarying vec4 v_color;\n");
    let mut vmain =
        String::from("  gl_Position = u_mvp * a_pos;\n  v_color = a_color;\n  gl_PointSize = u_psize;\n");
    let mut fmain = String::from("  vec4 c = v_color;\n  vec4 t;\n");
    for u in 0..UNITS {
        let Some((env, base)) = unit(u) else { continue };
        vs += &format!("attribute vec4 a_tc{u};\nuniform mat4 u_tm{u};\nvarying vec4 v_tc{u};\n");
        vmain += &format!("  v_tc{u} = u_tm{u} * a_tc{u};\n");
        fs += &format!("uniform sampler2D u_s{u};\nuniform vec4 u_env{u};\nvarying vec4 v_tc{u};\n");
        fmain += &format!("  t = texture2DProj(u_s{u}, v_tc{u});\n");
        // ES 1.1 table 3.15/3.16, by base format: A, L, LA, RGB, RGBA.
        let (rgb_only, alpha_only) = (base == 1 || base == 3, base == 0);
        let line = match env {
            // REPLACE
            1 if alpha_only => "c.a = t.a;",
            1 if rgb_only => "c.rgb = t.rgb;",
            1 => "c = t;",
            // DECAL (defined for RGB and RGBA only)
            2 if base == 3 => "c.rgb = t.rgb;",
            2 if base == 4 => "c.rgb = mix(c.rgb, t.rgb, t.a);",
            2 => "",
            // BLEND
            3 if alpha_only => "c.a *= t.a;",
            3 if rgb_only => &format!("c.rgb = mix(c.rgb, u_env{u}.rgb, t.rgb);"),
            3 => &format!("c.rgb = mix(c.rgb, u_env{u}.rgb, t.rgb); c.a *= t.a;"),
            // ADD
            4 if alpha_only => "c.a *= t.a;",
            4 if rgb_only => "c.rgb += t.rgb;",
            4 => "c.rgb += t.rgb; c.a *= t.a;",
            // MODULATE
            _ if alpha_only => "c.a *= t.a;",
            _ if rgb_only => "c.rgb *= t.rgb;",
            _ => "c *= t;",
        };
        fmain += &format!("  {line}\n");
    }
    fmain += "  c = clamp(c, 0.0, 1.0);\n";
    if alpha != 0 {
        fs += "uniform float u_aref;\n";
        // NEVER, LESS, EQUAL, LEQUAL, GREATER, NOTEQUAL, GEQUAL, ALWAYS.
        let pass = [
            "false",
            "c.a < u_aref",
            "c.a == u_aref",
            "c.a <= u_aref",
            "c.a > u_aref",
            "c.a != u_aref",
            "c.a >= u_aref",
            "true",
        ][(alpha - 1) as usize];
        fmain += &format!("  if (!({pass})) discard;\n");
    }
    if fog != 0 {
        vs += "uniform mat4 u_mv;\nvarying float v_eyez;\n";
        vmain += "  v_eyez = abs((u_mv * a_pos).z);\n";
        fs += "uniform vec4 u_fogc;\nuniform vec3 u_fogp;\nvarying float v_eyez;\n";
        let f = match fog {
            1 => "(u_fogp.z - v_eyez) / (u_fogp.z - u_fogp.y)",
            2 => "exp(-u_fogp.x * v_eyez)",
            _ => "exp(-(u_fogp.x * v_eyez) * (u_fogp.x * v_eyez))",
        };
        fmain += &format!("  c.rgb = mix(u_fogc.rgb, c.rgb, clamp({f}, 0.0, 1.0));\n");
    }
    vs += &format!("void main() {{\n{vmain}}}\n");
    fs += &format!("void main() {{\n{fmain}  gl_FragColor = c;\n}}\n");
    (vs, fs)
}

// ---- the ES1 → GLES2 opcode map ----

/// For each ES1 opcode, the GLES2 opcode with the same name (or the name
/// without its `OES` suffix) and the same wire format, if any.
fn same_as_gles2() -> &'static [Option<u32>] {
    static MAP: OnceLock<Vec<Option<u32>>> = OnceLock::new();
    MAP.get_or_init(|| {
        GLES1
            .iter()
            .map(|op1| {
                let names = [Some(op1.name), op1.name.strip_suffix("OES")];
                GLES2.iter().position(|op2| {
                    names.contains(&Some(op2.name)) && op2.params == op1.params && op2.ret == op1.ret
                })
            })
            .map(|p| p.map(|i| GLES2_BASE + i as u32))
            .collect()
    })
}

/// The GLES2 opcode an ES1 opcode is forwarded to unchanged, if any.
pub fn gles2_of(op: u32) -> Option<u32> {
    same_as_gles2().get(op.checked_sub(GLES1_BASE)? as usize).copied().flatten()
}

fn fx(v: u32) -> f32 {
    v as i32 as f32 / 65536.0
}

fn fbits(v: f32) -> u64 {
    u64::from(v.to_bits())
}

/// Float values of a pointer argument: floats, or 16.16 fixed with `fixed`.
fn floats(a: &Args<'_, '_>, i: usize, fixed: bool) -> Vec<f32> {
    a.u32s(i).into_iter().map(|v| if fixed { fx(v) } else { f32::from_bits(v) }).collect()
}

/// An ES1 scalar argument as a float: a float, or 16.16 fixed.
fn scalar(a: &Args<'_, '_>, i: usize, fixed: bool) -> f32 {
    if fixed { fx(a.u(i)) } else { a.f(i) }
}

impl Gl {
    /// Runs a GLES2 call made up by the emulation; returns its return value.
    fn g2(&mut self, t: &mut Thread, op: u32, args: &[Arg<'_>]) -> u64 {
        let mut r = Reply::new(&GLES2[(op - GLES2_BASE) as usize], args);
        self.gles(t, op, &Args(args), &mut r);
        r.ret
    }

    fn es1(&self, t: &Thread) -> Option<&Es1> {
        self.ctxs.get(&t.ctx)?.es1.as_deref()
    }

    fn es1_mut(&mut self, t: &Thread) -> Option<&mut Es1> {
        self.ctxs.get_mut(&t.ctx)?.es1.as_deref_mut()
    }

    /// The ES1 state of the current context, created with ES1's initial
    /// current values the first time.
    fn es1_init(&mut self, t: &mut Thread) {
        let Some(c) = self.ctxs.get_mut(&t.ctx) else { return };
        if c.es1.is_some() {
            return;
        }
        c.es1 = Some(Box::default());
        let one = 1f32.to_bits();
        self.vertex_attrib(t, ATTR_COLOR, 0, [one, one, one, one]);
        self.vertex_attrib(t, ATTR_NORMAL, 0, [0, 0, one, one]);
    }

    fn active_unit(&self, t: &Thread) -> usize {
        self.ctx(t).map_or(0, |c| c.state.active_texture as usize).min(UNITS - 1)
    }

    /// The matrix stack the matrix calls change now.
    fn stack_mut(&mut self, t: &Thread) -> Option<&mut Vec<Mat>> {
        let unit = self.active_unit(t);
        let e = self.es1_mut(t)?;
        let k = match e.matrix_mode {
            GL_PROJECTION => 1,
            GL_TEXTURE => 2 + unit,
            _ => 0,
        };
        Some(&mut e.stacks[k])
    }

    fn mult(&mut self, t: &Thread, m: Mat) {
        if let Some(s) = self.stack_mut(t)
            && let Some(top) = s.last_mut()
        {
            *top = mat_mul(top, &m);
        }
    }

    fn warn_es1(&mut self, name: &str) {
        self.warn(format!("OpenGL ES 1 {name} is not emulated"));
    }

    /// Decodes one ES1 call (opcode in GLES1's table).
    pub(super) fn gles1(&mut self, t: &mut Thread, op: u32, a: &Args<'_, '_>, r: &mut Reply) {
        if !self.activate(t) {
            return;
        }
        self.es1_init(t);
        let name = GLES1[(op - GLES1_BASE) as usize].name;
        let fixed =
            name.ends_with('x') || name.ends_with("xOES") || name.ends_with("xv") || name.ends_with("xvOES");
        match op {
            // ---- matrices ----
            e::glMatrixMode => {
                let m = a.u(0);
                if let Some(e) = self.es1_mut(t)
                    && matches!(m, GL_MODELVIEW | GL_PROJECTION | GL_TEXTURE)
                {
                    e.matrix_mode = m;
                }
            }
            e::glLoadIdentity => {
                if let Some(top) = self.stack_mut(t).and_then(|s| s.last_mut()) {
                    *top = IDENTITY;
                }
            }
            e::glLoadMatrixf
            | e::glLoadMatrixx
            | e::glLoadMatrixxOES
            | e::glMultMatrixf
            | e::glMultMatrixx
            | e::glMultMatrixxOES => {
                let v = floats(a, 0, fixed);
                if v.len() < 16 {
                    return;
                }
                let m: Mat = std::array::from_fn(|i| v[i]);
                if matches!(op, e::glMultMatrixf | e::glMultMatrixx | e::glMultMatrixxOES) {
                    self.mult(t, m);
                } else if let Some(top) = self.stack_mut(t).and_then(|s| s.last_mut()) {
                    *top = m;
                }
            }
            e::glPushMatrix => {
                let unit = self.active_unit(t);
                let mode = self.es1(t).map_or(GL_MODELVIEW, |e| e.matrix_mode);
                let k = match mode {
                    GL_PROJECTION => 1,
                    GL_TEXTURE => 2 + unit,
                    _ => 0,
                };
                if let Some(s) = self.stack_mut(t)
                    && s.len() < STACK_DEPTH[k]
                {
                    let top = *s.last().unwrap_or(&IDENTITY);
                    s.push(top);
                }
            }
            e::glPopMatrix => {
                if let Some(s) = self.stack_mut(t)
                    && s.len() > 1
                {
                    s.pop();
                }
            }
            e::glTranslatef | e::glTranslatex | e::glTranslatexOES => {
                let m = translate(scalar(a, 0, fixed), scalar(a, 1, fixed), scalar(a, 2, fixed));
                self.mult(t, m);
            }
            e::glScalef | e::glScalex | e::glScalexOES => {
                let m = scale(scalar(a, 0, fixed), scalar(a, 1, fixed), scalar(a, 2, fixed));
                self.mult(t, m);
            }
            e::glRotatef | e::glRotatex | e::glRotatexOES => {
                let m = rotate(
                    scalar(a, 0, fixed),
                    scalar(a, 1, fixed),
                    scalar(a, 2, fixed),
                    scalar(a, 3, fixed),
                );
                self.mult(t, m);
            }
            e::glOrthof
            | e::glOrthofOES
            | e::glOrthox
            | e::glOrthoxOES
            | e::glFrustumf
            | e::glFrustumfOES
            | e::glFrustumx
            | e::glFrustumxOES => {
                let v: [f32; 6] = std::array::from_fn(|i| scalar(a, i, fixed));
                let m = if name.starts_with("glOrtho") {
                    ortho(v[0], v[1], v[2], v[3], v[4], v[5])
                } else {
                    frustum(v[0], v[1], v[2], v[3], v[4], v[5])
                };
                self.mult(t, m);
            }
            // ---- current values ----
            e::glColor4f | e::glColor4x | e::glColor4xOES | e::glColor4ub => {
                let v: [u32; 4] = std::array::from_fn(|i| {
                    if op == e::glColor4ub { a.u(i) as f32 / 255.0 } else { scalar(a, i, fixed) }.to_bits()
                });
                self.vertex_attrib(t, ATTR_COLOR, 0, v);
            }
            e::glNormal3f | e::glNormal3x | e::glNormal3xOES => {
                let v = [
                    scalar(a, 0, fixed).to_bits(),
                    scalar(a, 1, fixed).to_bits(),
                    scalar(a, 2, fixed).to_bits(),
                    1f32.to_bits(),
                ];
                self.vertex_attrib(t, ATTR_NORMAL, 0, v);
            }
            e::glMultiTexCoord4f | e::glMultiTexCoord4x | e::glMultiTexCoord4xOES => {
                let unit = a.u(0).wrapping_sub(0x84C0);
                if (unit as usize) < UNITS {
                    let v: [u32; 4] = std::array::from_fn(|i| scalar(a, 1 + i, fixed).to_bits());
                    self.vertex_attrib(t, ATTR_TEXCOORD + unit, 0, v);
                }
            }
            // ---- client arrays ----
            e::glClientActiveTexture => {
                let unit = a.u(0).wrapping_sub(0x84C0);
                if let Some(e) = self.es1_mut(t)
                    && (unit as usize) < UNITS
                {
                    e.client_unit = unit;
                }
            }
            e::glEnableClientState | e::glDisableClientState => {
                if let Some(loc) = self.array_attrib(t, a.u(0)) {
                    let op2 = if op == e::glEnableClientState {
                        g::glEnableVertexAttribArray
                    } else {
                        g::glDisableVertexAttribArray
                    };
                    self.g2(t, op2, &[Arg::S(u64::from(loc))]);
                }
            }
            e::glVertexPointerData
            | e::glColorPointerData
            | e::glNormalPointerData
            | e::glTexCoordPointerData
            | e::glVertexPointerOffset
            | e::glColorPointerOffset
            | e::glNormalPointerOffset
            | e::glTexCoordPointerOffset => self.array_pointer(t, op, a),
            e::glPointSizePointerData
            | e::glPointSizePointerOffset
            | e::glWeightPointerData
            | e::glWeightPointerOffset
            | e::glMatrixIndexPointerData
            | e::glMatrixIndexPointerOffset => self.warn_es1(name),
            // ---- drawing ----
            e::glDrawArrays | e::glDrawElementsOffset | e::glDrawElementsData => {
                self.es1_prepare(t);
                if let Some(op2) = gles2_of(op) {
                    self.gles(t, op2, a, r);
                }
            }
            // ---- capabilities ----
            e::glEnable | e::glDisable => {
                let on = op == e::glEnable;
                let cap = a.u(0);
                if state::cap_index(cap).is_some() {
                    self.g2(t, if on { g::glEnable } else { g::glDisable }, &[Arg::S(u64::from(cap))]);
                    return;
                }
                let unit = self.active_unit(t);
                let Some(e) = self.es1_mut(t) else { return };
                match cap {
                    GL_TEXTURE_2D => e.tex2d[unit] = on,
                    GL_ALPHA_TEST => e.alpha_test = on,
                    GL_FOG => e.fog = on,
                    GL_LIGHTING => {
                        e.lighting = on;
                        if on {
                            self.warn_es1("lighting");
                        }
                    }
                    // Lights, color material, normalization, smoothing,
                    // multisampling, point sprites, clip planes, logic ops:
                    // accepted, not emulated.
                    _ => {}
                }
            }
            e::glIsEnabled => {
                let cap = a.u(0);
                if state::cap_index(cap).is_some() {
                    self.gles(t, g::glIsEnabled, a, r);
                    return;
                }
                let unit = self.active_unit(t);
                let arrays = self.array_attrib(t, cap).map(|loc| {
                    self.ctx(t).is_some_and(|c| {
                        c.vao_attribs.get(&c.state.vao).is_some_and(|v| v[loc as usize].enabled)
                    })
                });
                r.ret = u64::from(arrays.unwrap_or_else(|| {
                    self.es1(t).is_some_and(|e| match cap {
                        GL_TEXTURE_2D => e.tex2d[unit],
                        GL_ALPHA_TEST => e.alpha_test,
                        GL_FOG => e.fog,
                        GL_LIGHTING => e.lighting,
                        _ => false,
                    })
                }));
            }
            // ---- texture environment and parameters ----
            e::glTexEnvf
            | e::glTexEnvi
            | e::glTexEnvx
            | e::glTexEnvxOES
            | e::glTexEnvfv
            | e::glTexEnviv
            | e::glTexEnvxv
            | e::glTexEnvxvOES => {
                let (target, pname) = (a.u(0), a.u(1));
                if target != GL_TEXTURE_ENV {
                    return; // POINT_SPRITE_OES's COORD_REPLACE
                }
                let vector = name.contains('v');
                let vals: Vec<f32> = if vector {
                    match op {
                        e::glTexEnvfv => floats(a, 2, false),
                        e::glTexEnviv => a.u32s(2).into_iter().map(|v| v as i32 as f32).collect(),
                        _ => floats(a, 2, true),
                    }
                } else {
                    vec![match op {
                        e::glTexEnvf => a.f(2),
                        e::glTexEnvi => a.i(2) as f32,
                        _ => a.i(2) as f32, // enum values travel unscaled
                    }]
                };
                let unit = self.active_unit(t);
                match pname {
                    GL_TEXTURE_ENV_MODE => {
                        // An enum: integer forms carry it as is, fv as a float.
                        let mode = if vector && op != e::glTexEnvfv {
                            a.u32s(2).first().copied().unwrap_or(GL_MODULATE)
                        } else {
                            vals.first().copied().unwrap_or(0.0) as u32
                        };
                        if mode == GL_COMBINE {
                            self.warn_es1("GL_COMBINE (drawn as GL_MODULATE)");
                        }
                        if let Some(e) = self.es1_mut(t) {
                            e.env_mode[unit] = mode;
                        }
                    }
                    GL_TEXTURE_ENV_COLOR if vals.len() >= 4 => {
                        let mut c: [f32; 4] = std::array::from_fn(|i| vals[i]);
                        if op == e::glTexEnviv {
                            // Integers map linearly onto [-1, 1].
                            c = c.map(|v| v / i32::MAX as f32);
                        }
                        if let Some(e) = self.es1_mut(t) {
                            e.env_color[unit] = c;
                        }
                    }
                    _ => {}
                }
            }
            e::glTexParameteri
            | e::glTexParameterf
            | e::glTexParameterx
            | e::glTexParameterxOES
            | e::glTexParameteriv
            | e::glTexParameterfv
            | e::glTexParameterxv
            | e::glTexParameterxvOES => {
                let (target, pname) = (a.u(0), a.u(1));
                let vector = name.ends_with('v') || name.ends_with("vOES");
                let v = if vector { a.u32s(2).first().copied().unwrap_or(0) } else { a.u(2) };
                let value = if matches!(op, e::glTexParameterf | e::glTexParameterfv) {
                    f32::from_bits(v) as u32
                } else {
                    v
                };
                if pname == GL_GENERATE_MIPMAP {
                    let tex = self.bound_texture(t, target);
                    if let Some(e) = self.es1_mut(t) {
                        if value != 0 {
                            e.gen_mipmap.insert(tex);
                        } else {
                            e.gen_mipmap.remove(&tex);
                        }
                    }
                    return;
                }
                if pname == 0x8B9D {
                    return; // TEXTURE_CROP_RECT_OES: only for draw_texture
                }
                match op {
                    // Fixed-point forms carry enums unscaled: integer calls.
                    e::glTexParameterx | e::glTexParameterxOES => {
                        self.g2(
                            t,
                            g::glTexParameteri,
                            &[Arg::S(u64::from(target)), Arg::S(u64::from(pname)), Arg::S(u64::from(v))],
                        );
                    }
                    e::glTexParameterxv | e::glTexParameterxvOES => {
                        self.g2(
                            t,
                            g::glTexParameteriv,
                            &[Arg::S(u64::from(target)), Arg::S(u64::from(pname)), Arg::In(a.bytes(2))],
                        );
                    }
                    _ => {
                        if let Some(op2) = gles2_of(op) {
                            self.gles(t, op2, a, r);
                        }
                    }
                }
            }
            e::glTexImage2D | e::glTexSubImage2D | e::glCopyTexImage2D | e::glCopyTexSubImage2D => {
                if let Some(op2) = gles2_of(op) {
                    self.gles(t, op2, a, r);
                }
                let (target, level) = (a.u(0), a.i(1));
                let tex = self.bound_texture(t, target);
                if level == 0
                    && target == GL_TEXTURE_2D
                    && self.es1(t).is_some_and(|e| e.gen_mipmap.contains(&tex))
                {
                    self.g2(t, g::glGenerateMipmap, &[Arg::S(u64::from(target))]);
                }
            }
            // ---- per-fragment state ----
            e::glAlphaFunc | e::glAlphaFuncx | e::glAlphaFuncxOES => {
                let (func, reference) = (a.u(0), scalar(a, 1, fixed).clamp(0.0, 1.0));
                if let Some(e) = self.es1_mut(t) {
                    e.alpha_func = func;
                    e.alpha_ref = reference;
                }
            }
            e::glFogf | e::glFogx | e::glFogxOES | e::glFogfv | e::glFogxv | e::glFogxvOES => {
                let pname = a.u(0);
                let vector = name.contains('v');
                let vals = if vector { floats(a, 1, fixed) } else { vec![scalar(a, 1, fixed)] };
                // The mode is an enum: unscaled in the fixed forms.
                let mode = if fixed {
                    if vector { a.u32s(1).first().copied().unwrap_or(0) } else { a.u(1) }
                } else {
                    vals.first().copied().unwrap_or(0.0) as u32
                };
                let Some(e) = self.es1_mut(t) else { return };
                let first = vals.first().copied().unwrap_or(0.0);
                match pname {
                    GL_FOG_MODE => e.fog_mode = mode,
                    GL_FOG_DENSITY => e.fog_params[0] = first,
                    GL_FOG_START => e.fog_params[1] = first,
                    GL_FOG_END => e.fog_params[2] = first,
                    GL_FOG_COLOR if vals.len() >= 4 => {
                        e.fog_color = std::array::from_fn(|i| vals[i].clamp(0.0, 1.0))
                    }
                    _ => {}
                }
            }
            e::glPointSize | e::glPointSizex | e::glPointSizexOES => {
                let s = scalar(a, 0, fixed);
                if let Some(e) = self.es1_mut(t) {
                    e.point_size = s;
                }
            }
            e::glShadeModel | e::glHint => {
                if op == e::glHint {
                    self.gles(t, g::glHint, a, r);
                }
            }
            // ---- fixed-point forms of GLES2 calls ----
            e::glClearColorx | e::glClearColorxOES => {
                let args: Vec<Arg<'_>> = (0..4).map(|i| Arg::S(fbits(fx(a.u(i))))).collect();
                self.g2(t, g::glClearColor, &args);
            }
            e::glClearDepthx | e::glClearDepthxOES | e::glClearDepthfOES => {
                self.g2(t, g::glClearDepthf, &[Arg::S(fbits(scalar(a, 0, fixed)))]);
            }
            e::glDepthRangex | e::glDepthRangexOES | e::glDepthRangefOES => {
                self.g2(
                    t,
                    g::glDepthRangef,
                    &[Arg::S(fbits(scalar(a, 0, fixed))), Arg::S(fbits(scalar(a, 1, fixed)))],
                );
            }
            e::glLineWidthx | e::glLineWidthxOES => {
                self.g2(t, g::glLineWidth, &[Arg::S(fbits(fx(a.u(0))))]);
            }
            e::glPolygonOffsetx | e::glPolygonOffsetxOES => {
                self.g2(t, g::glPolygonOffset, &[Arg::S(fbits(fx(a.u(0)))), Arg::S(fbits(fx(a.u(1))))]);
            }
            e::glSampleCoveragex | e::glSampleCoveragexOES => {
                self.g2(t, g::glSampleCoverage, &[Arg::S(fbits(fx(a.u(0)))), Arg::S(u64::from(a.u(1)))]);
            }
            e::glGetTexParameterxv | e::glGetTexParameterxvOES => {
                self.gles(t, g::glGetTexParameteriv, a, r);
            }
            // ---- queries ----
            e::glGetIntegerv | e::glGetFloatv | e::glGetBooleanv | e::glGetFixedv | e::glGetFixedvOES => {
                let pname = a.u(0);
                let vals = match self.es1_get(t, pname) {
                    Some(v) => v,
                    None => {
                        // GLES2 state, as floats for the fixed-point form.
                        let as_float = matches!(op, e::glGetFixedv | e::glGetFixedvOES);
                        let op2 =
                            if as_float { g::glGetFloatv } else { gles2_of(op).unwrap_or(g::glGetIntegerv) };
                        self.gles(t, op2, a, r);
                        if as_float {
                            let out = r.out(0);
                            for c in out.as_chunks_mut::<4>().0 {
                                let f = f32::from_le_bytes(*c);
                                c.copy_from_slice(&((f * 65536.0) as i32).to_le_bytes());
                            }
                        }
                        return;
                    }
                };
                match op {
                    e::glGetFloatv => r.out_f32s(0, &vals),
                    e::glGetBooleanv => {
                        let out = r.out(0);
                        for (o, v) in out.iter_mut().zip(&vals) {
                            *o = u8::from(*v != 0.0);
                        }
                    }
                    e::glGetIntegerv => {
                        r.out_i32s(0, &vals.iter().map(|v| v.round() as i32).collect::<Vec<_>>())
                    }
                    _ => r.out_i32s(0, &vals.iter().map(|v| (v * 65536.0) as i32).collect::<Vec<_>>()),
                }
            }
            // ---- not emulated: replies stay zero ----
            _ if name.starts_with("glLight")
                || name.starts_with("glMaterial")
                || name.starts_with("glClipPlane")
                || name.starts_with("glPointParameter")
                || name.starts_with("glTexGen")
                || name.starts_with("glDrawTex")
                || name.starts_with("glGetLight")
                || name.starts_with("glGetMaterial")
                || name.starts_with("glGetClipPlane")
                || name.starts_with("glGetTexEnv")
                || name.starts_with("glGetTexGen")
                || name == "glLogicOp"
                || name == "glCurrentPaletteMatrixOES"
                || name == "glLoadPaletteFromModelViewMatrixOES"
                || name == "glQueryMatrixxOES"
                || name.starts_with("glMultiDraw") =>
            {
                let what = name.trim_end_matches("OES").trim_end_matches(['f', 'x', 'i', 'v']).to_owned();
                self.warn_es1(&what);
            }
            _ => match gles2_of(op) {
                Some(op2) => self.gles(t, op2, a, r),
                None => {
                    self.stats.unhandled += 1;
                    self.warn(format!("unhandled OpenGL ES 1 call {name}"));
                }
            },
        }
    }

    /// The attribute location of an ES1 array (`GL_VERTEX_ARRAY`…).
    fn array_attrib(&self, t: &Thread, array: u32) -> Option<u32> {
        Some(match array {
            GL_VERTEX_ARRAY => ATTR_VERTEX,
            GL_COLOR_ARRAY => ATTR_COLOR,
            GL_NORMAL_ARRAY => ATTR_NORMAL,
            GL_TEXTURE_COORD_ARRAY => ATTR_TEXCOORD + self.es1(t)?.client_unit,
            _ => return None,
        })
    }

    /// An ES1 array pointer as the GLES2 attribute pointer of its location.
    fn array_pointer(&mut self, t: &mut Thread, op: u32, a: &Args<'_, '_>) {
        // (location, size, first argument after size) by call.
        let client_unit = self.es1(t).map_or(0, |e| e.client_unit);
        let (loc, size, rest) = match op {
            e::glVertexPointerData | e::glVertexPointerOffset => (ATTR_VERTEX, a.u(0), 1),
            e::glColorPointerData | e::glColorPointerOffset => (ATTR_COLOR, a.u(0), 1),
            e::glNormalPointerData | e::glNormalPointerOffset => (ATTR_NORMAL, 3, 0),
            e::glTexCoordPointerData => (ATTR_TEXCOORD + a.u(0).min(UNITS as u32 - 1), a.u(1), 2),
            _ => (ATTR_TEXCOORD + client_unit, a.u(0), 1), // glTexCoordPointerOffset
        };
        let ty = a.u(rest);
        let stride = a.u(rest + 1);
        // Colors and normals of integer types are normalized.
        let norm = matches!(loc, ATTR_COLOR | ATTR_NORMAL) && ty != GL_FLOAT && ty != GL_FIXED;
        let data_form = matches!(
            op,
            e::glVertexPointerData
                | e::glColorPointerData
                | e::glNormalPointerData
                | e::glTexCoordPointerData
        );
        if data_form {
            // Packed by the guest (no stride); GL_FIXED becomes float.
            let bytes = a.bytes(rest + 2);
            let converted: Vec<u8>;
            let (ty, data) = if ty == GL_FIXED {
                converted = bytes
                    .as_chunks::<4>()
                    .0
                    .iter()
                    .flat_map(|c| fx(u32::from_le_bytes(*c)).to_le_bytes())
                    .collect();
                (GL_FLOAT, &converted[..])
            } else {
                (ty, bytes)
            };
            self.g2(
                t,
                g::glVertexAttribPointerData,
                &[
                    Arg::S(u64::from(loc)),
                    Arg::S(u64::from(size)),
                    Arg::S(u64::from(ty)),
                    Arg::S(u64::from(norm)),
                    Arg::S(0),
                    Arg::In(data),
                    Arg::S(data.len() as u64),
                ],
            );
        } else {
            if ty == GL_FIXED {
                self.warn_es1("GL_FIXED arrays in buffer objects");
            }
            let offset = a.u(rest + 2);
            self.g2(
                t,
                g::glVertexAttribPointerOffset,
                &[
                    Arg::S(u64::from(loc)),
                    Arg::S(u64::from(size)),
                    Arg::S(u64::from(ty)),
                    Arg::S(u64::from(norm)),
                    Arg::S(u64::from(stride)),
                    Arg::S(u64::from(offset)),
                ],
            );
        }
    }

    /// ES1 state for glGet*, as floats (None: GLES2 state).
    fn es1_get(&self, t: &Thread, pname: u32) -> Option<Vec<f32>> {
        let e = self.es1(t)?;
        let c = self.ctx(t)?;
        let unit = (c.state.active_texture as usize).min(UNITS - 1);
        let top = |k: usize| e.stacks[k].last().copied().unwrap_or(IDENTITY).to_vec();
        let attrib = |loc: u32| c.state.attribs[loc as usize].1.map(f32::from_bits).to_vec();
        Some(match pname {
            0x0BA0 => vec![e.matrix_mode as f32],
            0x0BA6 => top(0),
            0x0BA7 => top(1),
            0x0BA8 => top(2 + unit),
            0x0BA3 => vec![e.stacks[0].len() as f32],
            0x0BA4 => vec![e.stacks[1].len() as f32],
            0x0BA5 => vec![e.stacks[2 + unit].len() as f32],
            0x0D36 => vec![STACK_DEPTH[0] as f32],
            0x0D38 => vec![STACK_DEPTH[1] as f32],
            0x0D39 => vec![STACK_DEPTH[2] as f32],
            0x84E2 => vec![UNITS as f32],                    // MAX_TEXTURE_UNITS
            0x0D31 => vec![8.0],                             // MAX_LIGHTS
            0x0D32 => vec![1.0],                             // MAX_CLIP_PLANES
            0x0B00 => attrib(ATTR_COLOR),                    // CURRENT_COLOR
            0x0B02 => attrib(ATTR_NORMAL)[..3].to_vec(),     // CURRENT_NORMAL
            0x0B03 => attrib(ATTR_TEXCOORD + unit as u32),   // CURRENT_TEXTURE_COORDS
            0x84E1 => vec![(0x84C0 + e.client_unit) as f32], // CLIENT_ACTIVE_TEXTURE
            0x0BC1 => vec![e.alpha_func as f32],
            0x0BC2 => vec![e.alpha_ref],
            0x0B11 => vec![e.point_size],
            0x0B54 => vec![0x1D01 as f32], // SHADE_MODEL: SMOOTH
            GL_FOG_MODE => vec![e.fog_mode as f32],
            GL_FOG_DENSITY => vec![e.fog_params[0]],
            GL_FOG_START => vec![e.fog_params[1]],
            GL_FOG_END => vec![e.fog_params[2]],
            GL_FOG_COLOR => e.fog_color.to_vec(),
            _ => return None,
        })
    }

    /// Before an ES1 draw: the program for the current fixed-function state,
    /// bound, with its uniforms up to date.
    fn es1_prepare(&mut self, t: &mut Thread) {
        let Some(c) = self.ctx(t) else { return };
        let Some(e) = c.es1.as_deref() else { return };
        let share = self.shares.get(&c.share);
        let units: [Option<(u32, Base)>; UNITS] = std::array::from_fn(|u| {
            let tex = c.state.textures[u][0];
            (e.tex2d[u] && tex != 0).then(|| {
                let base = share
                    .and_then(|s| s.tex_info.get(&tex))
                    .and_then(|ti| ti.levels.get(&(GL_TEXTURE_2D, 0)))
                    .map_or(Base::Rgba, |l| base_of(l.ifmt));
                (e.env_mode[u], base)
            })
        });
        let alpha =
            (e.alpha_test && e.alpha_func != GL_ALWAYS).then_some(e.alpha_func.wrapping_sub(0x0200) & 7);
        let fog = e.fog.then_some(e.fog_mode);
        let k = key(units, alpha, fog);
        let mv = e.stacks[0].last().copied().unwrap_or(IDENTITY);
        let p = e.stacks[1].last().copied().unwrap_or(IDENTITY);
        let tm: [Mat; UNITS] = std::array::from_fn(|u| e.stacks[2 + u].last().copied().unwrap_or(IDENTITY));
        let words = |v: &[f32]| v.iter().map(|f| f.to_bits()).collect::<Vec<u32>>();
        let values: [Vec<u32>; 12] = [
            words(&mat_mul(&p, &mv)),
            words(&mv),
            words(&tm[0]),
            words(&tm[1]),
            words(&e.env_color[0]),
            words(&e.env_color[1]),
            words(&[e.alpha_ref]),
            words(&e.fog_color),
            words(&e.fog_params),
            words(&[e.point_size]),
            vec![0],
            vec![1],
        ];
        let program = e.programs.get(&k).map(|p| p.name);
        let name = match program {
            Some(n) => n,
            None => self.es1_program(t, k),
        };
        if name == 0 {
            return;
        }
        let host = self.share_of(t).and_then(|s| s.programs.get(&name)).map_or(0, |p| p.id);
        if self.ctx(t).is_some_and(|c| c.state.program != host) {
            self.g2(t, g::glUseProgram, &[Arg::S(u64::from(name))]);
        }
        let Some(prog) = self.es1(t).and_then(|e| e.programs.get(&k)).cloned() else { return };
        let mut last = prog.last.clone();
        last.resize(UNIFORMS.len(), Vec::new());
        for (i, v) in values.iter().enumerate() {
            let loc = prog.locs[i];
            if loc < 0 || last[i] == *v {
                continue;
            }
            let data: Vec<u8> = v.iter().flat_map(|w| w.to_le_bytes()).collect();
            let loc_arg = Arg::S(u64::from(loc as u32));
            match v.len() {
                16 => self.g2(t, g::glUniformMatrix4fv, &[loc_arg, Arg::S(1), Arg::S(0), Arg::In(&data)]),
                4 => self.g2(t, g::glUniform4fv, &[loc_arg, Arg::S(1), Arg::In(&data)]),
                3 => self.g2(t, g::glUniform3fv, &[loc_arg, Arg::S(1), Arg::In(&data)]),
                _ if i >= 10 => self.g2(t, g::glUniform1i, &[loc_arg, Arg::S(u64::from(v[0]))]),
                _ => self.g2(t, g::glUniform1fv, &[loc_arg, Arg::S(1), Arg::In(&data)]),
            };
            last[i] = v.clone();
        }
        if let Some(p) = self.es1_mut(t).and_then(|e| e.programs.get_mut(&k)) {
            p.last = last;
        }
    }

    /// Creates and links the program for `key` through the GLES2 handlers;
    /// returns its guest name (0 if the context is gone).
    fn es1_program(&mut self, t: &mut Thread, key: u32) -> u32 {
        let (vs, fs) = sources(key);
        let prog = self.g2(t, g::glCreateProgram, &[]) as u32;
        for (ty, src) in [(0x8B31u64, vs), (0x8B30, fs)] {
            let sh = self.g2(t, g::glCreateShader, &[Arg::S(ty)]);
            let mut text = src.into_bytes();
            text.push(0);
            let len = text.len() as u64;
            self.g2(t, g::glShaderString, &[Arg::S(sh), Arg::In(&text), Arg::S(len)]);
            self.g2(t, g::glCompileShader, &[Arg::S(sh)]);
            self.g2(t, g::glAttachShader, &[Arg::S(u64::from(prog)), Arg::S(sh)]);
            // Flagged for deletion: it goes with the program.
            self.g2(t, g::glDeleteShader, &[Arg::S(sh)]);
        }
        for (loc, attr) in ATTR_NAMES.iter().enumerate() {
            let mut n = attr.as_bytes().to_vec();
            n.push(0);
            self.g2(t, g::glBindAttribLocation, &[Arg::S(u64::from(prog)), Arg::S(loc as u64), Arg::In(&n)]);
        }
        self.g2(t, g::glLinkProgram, &[Arg::S(u64::from(prog))]);
        let locs = UNIFORMS
            .iter()
            .map(|u| {
                let mut n = u.as_bytes().to_vec();
                n.push(0);
                self.g2(t, g::glGetUniformLocation, &[Arg::S(u64::from(prog)), Arg::In(&n)]) as u32 as i32
            })
            .collect();
        match self.es1_mut(t) {
            Some(e) => {
                e.programs.insert(key, Program { name: prog, locs, last: Vec::new() });
                prog
            }
            None => 0,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn matrices_follow_gl() {
        // glOrthof(0, 2, 0, 2, -1, 1) maps (2, 2) to (1, 1).
        let m = ortho(0.0, 2.0, 0.0, 2.0, -1.0, 1.0);
        let x = m[0] * 2.0 + m[12];
        let y = m[5] * 2.0 + m[13];
        assert_eq!((x, y), (1.0, 1.0));
        // Rotating (1, 0, 0) by 90° around z gives (0, 1, 0).
        let r = rotate(90.0, 0.0, 0.0, 1.0);
        assert!((r[0]).abs() < 1e-6 && (r[1] - 1.0).abs() < 1e-6);
        // Translate then scale: T * S applied to (1, 1, 1) is (1 + s, 1 + s, 1 + s) shifted.
        let ts = mat_mul(&translate(1.0, 2.0, 3.0), &scale(2.0, 2.0, 2.0));
        assert_eq!([ts[0], ts[12], ts[13], ts[14]], [2.0, 1.0, 2.0, 3.0]);
    }

    #[test]
    fn every_shared_call_maps_to_its_gles2_twin() {
        // A handful that must forward unchanged, OES aliases included.
        for (op1, op2) in [
            (e::glBindTexture, g::glBindTexture),
            (e::glBlendFunc, g::glBlendFunc),
            (e::glDrawArrays, g::glDrawArrays),
            (e::glBindFramebufferOES, g::glBindFramebuffer),
            (e::glGenerateMipmapOES, g::glGenerateMipmap),
        ] {
            assert_eq!(gles2_of(op1), Some(op2), "{}", GLES1[(op1 - GLES1_BASE) as usize].name);
        }
        assert_eq!(gles2_of(e::glColor4f), None);
    }

    #[test]
    fn shaders_follow_the_texture_environment() {
        let k = key([Some((GL_MODULATE, Base::Alpha)), None], Some(4), None);
        let (vs, fs) = sources(k);
        assert!(vs.contains("v_tc0 = u_tm0 * a_tc0"));
        assert!(!vs.contains("a_tc1"));
        assert!(fs.contains("c.a *= t.a;"), "an alpha texture modulates only alpha:\n{fs}");
        assert!(fs.contains("if (!(c.a > u_aref)) discard;"), "GL_GREATER:\n{fs}");
        let (_, fs) = sources(key([Some((GL_REPLACE, Base::Rgba)), None], None, Some(GL_LINEAR)));
        assert!(fs.contains("c = t;") && fs.contains("u_fogp.z - v_eyez"));
    }
}
