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
//! Lighting is per vertex, as ES 1.1's section 2.12 defines it (eight
//! lights, one material for both faces, the light model's ambient and two
//! sides, color material, normalization); point sprites replace texture
//! coordinates with `gl_PointCoord`.
//!
//! `GL_COMBINE` texture environments and one user clip plane are emulated
//! too.
//!
//! `GL_FIXED` arrays in buffer objects (WebGL has no fixed-point attributes)
//! are converted at each draw from a copy of the buffers' data kept here.
//!
//! Not emulated yet (logged once when used): logic ops, point parameters,
//! texture coordinate generation, the `OES_draw_texture` and matrix palette
//! extensions (not advertised).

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
const GL_ARRAY_BUFFER: u32 = 0x8892;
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
const GL_LIGHT0: u32 = 0x4000;
const GL_AMBIENT: u32 = 0x1200;
const GL_DIFFUSE: u32 = 0x1201;
const GL_SPECULAR: u32 = 0x1202;
const GL_POSITION: u32 = 0x1203;
const GL_SPOT_DIRECTION: u32 = 0x1204;
const GL_SPOT_EXPONENT: u32 = 0x1205;
const GL_SPOT_CUTOFF: u32 = 0x1206;
const GL_CONSTANT_ATTENUATION: u32 = 0x1207;
const GL_LINEAR_ATTENUATION: u32 = 0x1208;
const GL_QUADRATIC_ATTENUATION: u32 = 0x1209;
const GL_EMISSION: u32 = 0x1600;
const GL_SHININESS: u32 = 0x1601;
const GL_AMBIENT_AND_DIFFUSE: u32 = 0x1602;
const GL_LIGHT_MODEL_TWO_SIDE: u32 = 0x0B52;
const GL_LIGHT_MODEL_AMBIENT: u32 = 0x0B53;
const GL_COLOR_MATERIAL: u32 = 0x0B57;
const GL_NORMALIZE: u32 = 0x0BA1;
const GL_RESCALE_NORMAL: u32 = 0x803A;
const GL_POINT_SPRITE: u32 = 0x8861;
const GL_COORD_REPLACE: u32 = 0x8862;
const GL_CLIP_PLANE0: u32 = 0x3000;
// GL_COMBINE's parameters (ES 1.1 table 3.17).
const GL_COMBINE_RGB: u32 = 0x8571;
const GL_COMBINE_ALPHA: u32 = 0x8572;
const GL_RGB_SCALE: u32 = 0x8573;
const GL_ALPHA_SCALE: u32 = 0x0D1C;
const GL_SRC0_RGB: u32 = 0x8580;
const GL_SRC0_ALPHA: u32 = 0x8588;
const GL_OPERAND0_RGB: u32 = 0x8590;
const GL_OPERAND0_ALPHA: u32 = 0x8598;
const GL_ADD_SIGNED: u32 = 0x8574;
const GL_INTERPOLATE: u32 = 0x8575;
const GL_SUBTRACT: u32 = 0x84E7;
const GL_DOT3_RGB: u32 = 0x86AE;
const GL_DOT3_RGBA: u32 = 0x86AF;
const GL_CONSTANT: u32 = 0x8576;
const GL_PRIMARY_COLOR: u32 = 0x8577;
const GL_PREVIOUS: u32 = 0x8578;
const GL_SRC_COLOR: u32 = 0x0300;
const GL_ONE_MINUS_SRC_COLOR: u32 = 0x0301;
const GL_SRC_ALPHA: u32 = 0x0302;
const GL_ONE_MINUS_SRC_ALPHA: u32 = 0x0303;

/// One unit's GL_COMBINE setup.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Combine {
    pub rgb: u32,
    pub alpha: u32,
    pub src_rgb: [u32; 3],
    pub src_alpha: [u32; 3],
    pub op_rgb: [u32; 3],
    pub op_alpha: [u32; 3],
    pub rgb_scale: f32,
    pub alpha_scale: f32,
}

impl Default for Combine {
    fn default() -> Self {
        Self {
            rgb: GL_MODULATE,
            alpha: GL_MODULATE,
            src_rgb: [GL_TEXTURE, GL_PREVIOUS, GL_CONSTANT],
            src_alpha: [GL_TEXTURE, GL_PREVIOUS, GL_CONSTANT],
            op_rgb: [GL_SRC_COLOR, GL_SRC_COLOR, GL_SRC_ALPHA],
            op_alpha: [GL_SRC_ALPHA, GL_SRC_ALPHA, GL_SRC_ALPHA],
            rgb_scale: 1.0,
            alpha_scale: 1.0,
        }
    }
}

impl Combine {
    /// 27 bits: functions (3 + 3), sources (3 x 2 + 3 x 2), operands (3 x 2 + 3 x 1).
    fn bits(&self) -> u64 {
        let func = |f: u32| match f {
            GL_REPLACE => 0u64,
            GL_ADD => 2,
            GL_ADD_SIGNED => 3,
            GL_INTERPOLATE => 4,
            GL_SUBTRACT => 5,
            GL_DOT3_RGB => 6,
            GL_DOT3_RGBA => 7,
            _ => 1, // MODULATE
        };
        let src = |s: u32| match s {
            GL_CONSTANT => 1u64,
            GL_PRIMARY_COLOR => 2,
            GL_PREVIOUS => 3,
            _ => 0, // TEXTURE
        };
        let op_rgb = |o: u32| match o {
            GL_ONE_MINUS_SRC_COLOR => 1u64,
            GL_SRC_ALPHA => 2,
            GL_ONE_MINUS_SRC_ALPHA => 3,
            _ => 0,
        };
        let mut b = func(self.rgb) | func(self.alpha).min(5) << 3;
        for i in 0..3 {
            b |= src(self.src_rgb[i]) << (6 + 2 * i);
            b |= src(self.src_alpha[i]) << (12 + 2 * i);
            b |= op_rgb(self.op_rgb[i]) << (18 + 2 * i);
            b |= u64::from(self.op_alpha[i] == GL_ONE_MINUS_SRC_ALPHA) << (24 + i);
        }
        b
    }
}

/// GLSL of a unit's GL_COMBINE (`bits` from `Combine::bits`), reading `t`
/// (the texel), `c` (previous), `p` (primary color) and `u_env{u}`; writes `c`.
fn combine_glsl(u: usize, bits: u64) -> String {
    let src = |k: u64| ["t", &format!("u_env{u}"), "p", "c"][k as usize].to_string();
    let rgb_arg = |i: usize| {
        let x = src((bits >> (6 + 2 * i)) & 3);
        match (bits >> (18 + 2 * i)) & 3 {
            0 => format!("{x}.rgb"),
            1 => format!("(1.0 - {x}.rgb)"),
            2 => format!("vec3({x}.a)"),
            _ => format!("vec3(1.0 - {x}.a)"),
        }
    };
    let alpha_arg = |i: usize| {
        let x = src((bits >> (12 + 2 * i)) & 3);
        if (bits >> (24 + i)) & 1 != 0 { format!("(1.0 - {x}.a)") } else { format!("{x}.a") }
    };
    let f = |func: u64, a: [String; 3]| match func {
        0 => a[0].clone(),
        2 => format!("{} + {}", a[0], a[1]),
        3 => format!("{} + {} - 0.5", a[0], a[1]),
        4 => format!("{} * {} + {} * (1.0 - {})", a[0], a[2], a[1], a[2]),
        5 => format!("{} - {}", a[0], a[1]),
        _ => format!("{} * {}", a[0], a[1]),
    };
    let rgb_func = bits & 7;
    let rgb = if rgb_func >= 6 {
        format!("vec3(4.0 * dot({} - 0.5, {} - 0.5))", rgb_arg(0), rgb_arg(1))
    } else {
        f(rgb_func, [rgb_arg(0), rgb_arg(1), rgb_arg(2)])
    };
    let alpha = if rgb_func == 7 {
        format!("4.0 * dot({} - 0.5, {} - 0.5)", rgb_arg(0), rgb_arg(1))
    } else {
        f((bits >> 3) & 7, [alpha_arg(0), alpha_arg(1), alpha_arg(2)])
    };
    format!(
        "{{ vec3 cr = {rgb}; float ca = {alpha}; c = vec4(clamp(cr * u_csc{u}.x, 0.0, 1.0), clamp(ca * u_csc{u}.y, 0.0, 1.0)); }}"
    )
}

/// Lights of the fixed-function pipeline (`GL_MAX_LIGHTS`).
pub const LIGHTS: usize = 8;

/// One light, as ES 1.1 keeps it: position and spot direction in eye
/// coordinates (transformed by the modelview when they were set).
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Light {
    pub on: bool,
    pub ambient: [f32; 4],
    pub diffuse: [f32; 4],
    pub specular: [f32; 4],
    pub position: [f32; 4],
    pub spot_dir: [f32; 3],
    pub spot_exp: f32,
    pub spot_cutoff: f32,
    /// Constant, linear, quadratic.
    pub atten: [f32; 3],
}

impl Light {
    fn initial(i: usize) -> Self {
        let white = if i == 0 { [1.0; 4] } else { [0.0, 0.0, 0.0, 1.0] };
        Self {
            on: false,
            ambient: [0.0, 0.0, 0.0, 1.0],
            diffuse: white,
            specular: white,
            position: [0.0, 0.0, 1.0, 0.0],
            spot_dir: [0.0, 0.0, -1.0],
            spot_exp: 0.0,
            spot_cutoff: 180.0,
            atten: [1.0, 0.0, 0.0],
        }
    }
}

/// The material (ES1 has one for both faces) and the light model.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Material {
    pub ambient: [f32; 4],
    pub diffuse: [f32; 4],
    pub specular: [f32; 4],
    pub emission: [f32; 4],
    pub shininess: f32,
    pub model_ambient: [f32; 4],
    pub two_side: bool,
    pub color_material: bool,
    pub normalize: bool,
}

impl Default for Material {
    fn default() -> Self {
        Self {
            ambient: [0.2, 0.2, 0.2, 1.0],
            diffuse: [0.8, 0.8, 0.8, 1.0],
            specular: [0.0, 0.0, 0.0, 1.0],
            emission: [0.0, 0.0, 0.0, 1.0],
            shininess: 0.0,
            model_ambient: [0.2, 0.2, 0.2, 1.0],
            two_side: false,
            color_material: false,
            normalize: false,
        }
    }
}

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
    pub programs: BTreeMap<u128, Program>,
    pub lights: [Light; LIGHTS],
    pub material: Material,
    pub point_sprite: bool,
    /// GL_COORD_REPLACE_OES per unit.
    pub coord_replace: [bool; UNITS],
    pub combine: [Combine; UNITS],
    pub clip_on: bool,
    /// User clip plane 0 in eye coordinates.
    pub clip: [f32; 4],
    /// GL_FIXED arrays in buffer objects, by attribute location: converted
    /// at each draw.
    pub fixed_arrays: [Option<FixedArray>; 5],
}

/// A GL_FIXED array in a buffer object.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct FixedArray {
    /// Host buffer id.
    pub buffer: u32,
    pub size: u32,
    pub stride: u32,
    pub offset: u32,
}

/// Floats of `n` elements of a GL_FIXED array in `data`, packed.
pub fn fixed_to_floats(data: &[u8], fa: &FixedArray, n: usize) -> Vec<u8> {
    let size = fa.size as usize;
    let stride = if fa.stride == 0 { size * 4 } else { fa.stride as usize };
    let mut out = Vec::with_capacity(n * size * 4);
    for i in 0..n {
        for c in 0..size {
            let at = fa.offset as usize + i * stride + c * 4;
            let v = data.get(at..at + 4).map_or(0, |b| u32::from_le_bytes(b.try_into().unwrap()));
            out.extend_from_slice(&fx(v).to_le_bytes());
        }
    }
    out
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
            lights: std::array::from_fn(Light::initial),
            material: Material::default(),
            point_sprite: false,
            coord_replace: [false; UNITS],
            combine: [Combine::default(); UNITS],
            clip_on: false,
            clip: [0.0; 4],
            fixed_arrays: [None; 5],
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

fn transform(m: &Mat, v: [f32; 4]) -> [f32; 4] {
    std::array::from_fn(|r| (0..4).map(|k| m[k * 4 + r] * v[k]).sum())
}

/// The inverse of `m` (None if singular).
pub fn invert(m: &Mat) -> Option<Mat> {
    let mut inv = [0f32; 16];
    let a = m;
    inv[0] = a[5] * a[10] * a[15] - a[5] * a[11] * a[14] - a[9] * a[6] * a[15]
        + a[9] * a[7] * a[14]
        + a[13] * a[6] * a[11]
        - a[13] * a[7] * a[10];
    inv[4] = -a[4] * a[10] * a[15] + a[4] * a[11] * a[14] + a[8] * a[6] * a[15]
        - a[8] * a[7] * a[14]
        - a[12] * a[6] * a[11]
        + a[12] * a[7] * a[10];
    inv[8] = a[4] * a[9] * a[15] - a[4] * a[11] * a[13] - a[8] * a[5] * a[15]
        + a[8] * a[7] * a[13]
        + a[12] * a[5] * a[11]
        - a[12] * a[7] * a[9];
    inv[12] = -a[4] * a[9] * a[14] + a[4] * a[10] * a[13] + a[8] * a[5] * a[14]
        - a[8] * a[6] * a[13]
        - a[12] * a[5] * a[10]
        + a[12] * a[6] * a[9];
    inv[1] = -a[1] * a[10] * a[15] + a[1] * a[11] * a[14] + a[9] * a[2] * a[15]
        - a[9] * a[3] * a[14]
        - a[13] * a[2] * a[11]
        + a[13] * a[3] * a[10];
    inv[5] = a[0] * a[10] * a[15] - a[0] * a[11] * a[14] - a[8] * a[2] * a[15]
        + a[8] * a[3] * a[14]
        + a[12] * a[2] * a[11]
        - a[12] * a[3] * a[10];
    inv[9] = -a[0] * a[9] * a[15] + a[0] * a[11] * a[13] + a[8] * a[1] * a[15]
        - a[8] * a[3] * a[13]
        - a[12] * a[1] * a[11]
        + a[12] * a[3] * a[9];
    inv[13] = a[0] * a[9] * a[14] - a[0] * a[10] * a[13] - a[8] * a[1] * a[14]
        + a[8] * a[2] * a[13]
        + a[12] * a[1] * a[10]
        - a[12] * a[2] * a[9];
    inv[2] = a[1] * a[6] * a[15] - a[1] * a[7] * a[14] - a[5] * a[2] * a[15]
        + a[5] * a[3] * a[14]
        + a[13] * a[2] * a[7]
        - a[13] * a[3] * a[6];
    inv[6] = -a[0] * a[6] * a[15] + a[0] * a[7] * a[14] + a[4] * a[2] * a[15]
        - a[4] * a[3] * a[14]
        - a[12] * a[2] * a[7]
        + a[12] * a[3] * a[6];
    inv[10] = a[0] * a[5] * a[15] - a[0] * a[7] * a[13] - a[4] * a[1] * a[15]
        + a[4] * a[3] * a[13]
        + a[12] * a[1] * a[7]
        - a[12] * a[3] * a[5];
    inv[14] = -a[0] * a[5] * a[14] + a[0] * a[6] * a[13] + a[4] * a[1] * a[14]
        - a[4] * a[2] * a[13]
        - a[12] * a[1] * a[6]
        + a[12] * a[2] * a[5];
    inv[3] = -a[1] * a[6] * a[11] + a[1] * a[7] * a[10] + a[5] * a[2] * a[11]
        - a[5] * a[3] * a[10]
        - a[9] * a[2] * a[7]
        + a[9] * a[3] * a[6];
    inv[7] = a[0] * a[6] * a[11] - a[0] * a[7] * a[10] - a[4] * a[2] * a[11]
        + a[4] * a[3] * a[10]
        + a[8] * a[2] * a[7]
        - a[8] * a[3] * a[6];
    inv[11] = -a[0] * a[5] * a[11] + a[0] * a[7] * a[9] + a[4] * a[1] * a[11]
        - a[4] * a[3] * a[9]
        - a[8] * a[1] * a[7]
        + a[8] * a[3] * a[5];
    inv[15] = a[0] * a[5] * a[10] - a[0] * a[6] * a[9] - a[4] * a[1] * a[10]
        + a[4] * a[2] * a[9]
        + a[8] * a[1] * a[6]
        - a[8] * a[2] * a[5];
    let det = a[0] * inv[0] + a[1] * inv[4] + a[2] * inv[8] + a[3] * inv[12];
    if det.abs() < 1e-30 {
        return None;
    }
    Some(inv.map(|x| x / det))
}

/// The normal matrix: the inverse transpose of the modelview's upper 3x3
/// (column-major), the identity if that is singular.
pub fn normal_matrix(m: &Mat) -> [f32; 9] {
    let a = |r: usize, c: usize| m[c * 4 + r];
    // Cofactors: inverse transpose = cofactor matrix / determinant.
    let cof = |r: usize, c: usize| {
        let (r1, r2) = ((r + 1) % 3, (r + 2) % 3);
        let (c1, c2) = ((c + 1) % 3, (c + 2) % 3);
        a(r1, c1) * a(r2, c2) - a(r1, c2) * a(r2, c1)
    };
    let det = a(0, 0) * cof(0, 0) + a(0, 1) * cof(0, 1) + a(0, 2) * cof(0, 2);
    if det.abs() < 1e-20 {
        return [1., 0., 0., 0., 1., 0., 0., 0., 1.];
    }
    std::array::from_fn(|i| cof(i % 3, i / 3) / det)
}

// ---- program generation ----

/// How a uniform is sent.
#[derive(Clone, Copy, Debug)]
enum U {
    M4,
    M3,
    V4(u32),
    V3,
    F,
    I,
}

/// Uniforms of a generated program, in `Program::locs` order (programs
/// restored from an older snapshot may have fewer: the rest are absent).
const UNIFORMS: [(&str, U); 28] = [
    ("u_mvp", U::M4),
    ("u_mv", U::M4),
    ("u_tm0", U::M4),
    ("u_tm1", U::M4),
    ("u_env0", U::V4(1)),
    ("u_env1", U::V4(1)),
    ("u_aref", U::F),
    ("u_fogc", U::V4(1)),
    ("u_fogp", U::V3),
    ("u_psize", U::F),
    ("u_s0", U::I),
    ("u_s1", U::I),
    ("u_nm", U::M3),
    ("u_lamb", U::V4(LIGHTS as u32)),
    ("u_ldif", U::V4(LIGHTS as u32)),
    ("u_lspe", U::V4(LIGHTS as u32)),
    ("u_lpos", U::V4(LIGHTS as u32)),
    ("u_lspot", U::V4(LIGHTS as u32)),
    ("u_latt", U::V4(LIGHTS as u32)),
    ("u_mamb", U::V4(1)),
    ("u_mdif", U::V4(1)),
    ("u_mspe", U::V4(1)),
    ("u_memi", U::V4(1)),
    ("u_mshin", U::F),
    ("u_lmamb", U::V4(1)),
    ("u_csc0", U::V4(1)),
    ("u_csc1", U::V4(1)),
    ("u_clip", U::V4(1)),
];

/// What lighting a program does (none: no `Lit`).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Lit {
    /// Enabled lights, bit i = GL_LIGHTi.
    pub lights: u8,
    pub color_material: bool,
    pub normalize: bool,
    pub two_side: bool,
}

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
        GL_COMBINE => 5,
        _ => 0, // MODULATE
    }
}

/// The program key: per unit 7 bits (on, environment, base format), then
/// the alpha test function (4 bits, 0 = off), the fog mode (2 bits), the
/// enabled lights (8 bits), lighting, color material, normalization, two
/// sides, then coordinate replacement per unit (point sprites), the clip
/// plane; above bit 64 each unit's GL_COMBINE setup (27 bits, when its
/// environment is GL_COMBINE).
pub fn key(
    units: [Option<(u32, Base)>; UNITS],
    alpha: Option<u32>,
    fog: Option<u32>,
    lit: Option<Lit>,
    sprite: [bool; UNITS],
    combine: [u64; UNITS],
    clip: bool,
) -> u128 {
    let mut k = 0u64;
    for (u, x) in units.iter().enumerate() {
        if let Some((env, base)) = x {
            k |= u64::from(1 | env_index(*env) << 1 | (*base as u32) << 4) << (7 * u);
        }
    }
    k |= u64::from(alpha.map_or(0, |f| (f & 7) + 1)) << 14;
    k |= match fog {
        Some(GL_LINEAR) => 1u64,
        Some(GL_EXP) => 2,
        Some(GL_EXP2) => 3,
        _ => 0,
    } << 18;
    if let Some(l) = lit {
        k |= u64::from(l.lights) << 20 | 1 << 28;
        k |= u64::from(l.color_material) << 29 | u64::from(l.normalize) << 30 | u64::from(l.two_side) << 31;
    }
    for (u, on) in sprite.iter().enumerate() {
        k |= u64::from(*on) << (32 + u);
    }
    k |= u64::from(clip) << 36;
    let mut hi = 0u64;
    for (u, x) in units.iter().enumerate() {
        if matches!(x, Some((GL_COMBINE, _))) {
            hi |= (combine[u] & ((1 << 27) - 1)) << (27 * u);
        }
    }
    u128::from(hi) << 64 | u128::from(k)
}

/// The vertex shader's lighting function (ES 1.1, 2.12.1): one light's
/// contribution, with the light's position and spot direction in eye
/// coordinates; `at` is (constant, linear, quadratic, cos(cutoff) or -2 for
/// no spot), `sp` (direction, exponent).
const LIGHT_FN: &str = "
uniform vec4 u_lamb[8];
uniform vec4 u_ldif[8];
uniform vec4 u_lspe[8];
uniform vec4 u_lpos[8];
uniform vec4 u_lspot[8];
uniform vec4 u_latt[8];
uniform vec4 u_mamb;
uniform vec4 u_mdif;
uniform vec4 u_mspe;
uniform vec4 u_memi;
uniform float u_mshin;
uniform vec4 u_lmamb;
vec4 light(vec3 n, vec3 v, vec4 ma, vec4 md, vec4 la, vec4 ld, vec4 ls, vec4 lp, vec4 sp, vec4 at) {
  vec3 l;
  float att = 1.0;
  if (lp.w != 0.0) {
    vec3 d = lp.xyz / lp.w - v;
    float dist = length(d);
    l = dist > 0.0 ? d / dist : vec3(0.0, 0.0, 1.0);
    att = 1.0 / max(at.x + at.y * dist + at.z * dist * dist, 1e-6);
  } else {
    l = normalize(lp.xyz);
  }
  if (at.w > -1.5) {
    float s = dot(-l, normalize(sp.xyz));
    att *= s >= at.w ? (sp.w == 0.0 ? 1.0 : pow(max(s, 0.0), sp.w)) : 0.0;
  }
  float nl = dot(n, l);
  vec4 c = ma * la + max(nl, 0.0) * md * ld;
  if (nl > 0.0) {
    float nh = max(dot(n, normalize(l + vec3(0.0, 0.0, 1.0))), 0.0);
    c += (u_mshin == 0.0 ? 1.0 : pow(nh, u_mshin)) * u_mspe * ls;
  }
  return att * c;
}
";

/// GLSL ES 1.00 sources (vertex, fragment) of the program for `key`.
pub fn sources(key: u128) -> (String, String) {
    let hi = (key >> 64) as u64;
    let key = key as u64;
    let clip = (key >> 36) & 1 != 0;
    let unit = |u: usize| {
        let b = (key >> (7 * u)) as u32;
        (b & 1 != 0).then_some(((b >> 1) & 7, (b >> 4) & 7))
    };
    let alpha = ((key >> 14) & 15) as u32;
    let fog = (key >> 18) & 3;
    let lit = (key >> 28) & 1 != 0;
    let lights = ((key >> 20) & 0xFF) as u8;
    let (color_material, normalize, two_side) =
        ((key >> 29) & 1 != 0, (key >> 30) & 1 != 0, (key >> 31) & 1 != 0);
    let sprite = |u: usize| (key >> (32 + u)) & 1 != 0;
    let mut vs = String::from(
        "attribute vec4 a_pos;\nattribute vec4 a_color;\nuniform mat4 u_mvp;\nuniform float u_psize;\nvarying vec4 v_color;\n",
    );
    let mut fs = String::from("precision highp float;\nvarying vec4 v_color;\n");
    let mut vmain =
        String::from("  gl_Position = u_mvp * a_pos;\n  v_color = a_color;\n  gl_PointSize = u_psize;\n");
    let mut fmain = String::from("  vec4 c = v_color;\n  vec4 t;\n");
    if fog != 0 || lit || clip {
        vs += "uniform mat4 u_mv;\n";
    }
    if clip {
        vs += "uniform vec4 u_clip;\nvarying float v_clip;\n";
        vmain += "  v_clip = dot(u_clip, u_mv * a_pos);\n";
        fs += "varying float v_clip;\n";
        fmain = format!("  if (v_clip < 0.0) discard;\n{fmain}");
    }
    if lit {
        vs += "attribute vec3 a_normal;\nuniform mat3 u_nm;\n";
        vs += LIGHT_FN;
        let (ma, md) = if color_material { ("a_color", "a_color") } else { ("u_mamb", "u_mdif") };
        vmain += "  vec4 eye = u_mv * a_pos;\n  vec3 v = eye.xyz / eye.w;\n  vec3 n = u_nm * a_normal;\n";
        if normalize {
            vmain += "  n = normalize(n);\n";
        }
        let shade = |n: &str| {
            let mut x = format!("u_memi + {ma} * u_lmamb");
            for i in 0..LIGHTS {
                if lights & (1 << i) != 0 {
                    x += &format!(
                        " + light({n}, v, {ma}, {md}, u_lamb[{i}], u_ldif[{i}], u_lspe[{i}], u_lpos[{i}], u_lspot[{i}], u_latt[{i}])"
                    );
                }
            }
            format!("vec4(clamp(({x}).rgb, 0.0, 1.0), {md}.a)")
        };
        vmain += &format!("  v_color = {};\n", shade("n"));
        if two_side {
            vs += "varying vec4 v_back;\n";
            fs += "varying vec4 v_back;\n";
            vmain += &format!("  v_back = {};\n", shade("-n"));
            fmain = fmain.replace("vec4 c = v_color;", "vec4 c = gl_FrontFacing ? v_color : v_back;");
        }
    }
    fmain += "  vec4 p = c;\n";
    for u in 0..UNITS {
        let Some((env, base)) = unit(u) else { continue };
        if env == 5 {
            fs += &format!("uniform vec4 u_csc{u};\n");
        }
        vs += &format!("attribute vec4 a_tc{u};\nuniform mat4 u_tm{u};\nvarying vec4 v_tc{u};\n");
        vmain += &format!("  v_tc{u} = u_tm{u} * a_tc{u};\n");
        fs += &format!("uniform sampler2D u_s{u};\nuniform vec4 u_env{u};\nvarying vec4 v_tc{u};\n");
        if sprite(u) {
            fmain += &format!("  t = texture2D(u_s{u}, gl_PointCoord);\n");
        } else {
            fmain += &format!("  t = texture2DProj(u_s{u}, v_tc{u});\n");
        }
        // ES 1.1 table 3.15/3.16, by base format: A, L, LA, RGB, RGBA.
        let (rgb_only, alpha_only) = (base == 1 || base == 3, base == 0);
        let comb;
        let line = match env {
            5 => {
                comb = combine_glsl(u, (hi >> (27 * u)) & ((1 << 27) - 1));
                &comb
            }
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
        vs += "varying float v_eyez;\n";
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

/// The value of uniform `i` (`UNIFORMS` order) for the state `e`, as words.
fn uniform_value(e: &Es1, i: usize) -> Vec<u32> {
    let top = |k: usize| e.stacks[k].last().copied().unwrap_or(IDENTITY);
    let words = |v: &[f32]| v.iter().map(|f| f.to_bits()).collect::<Vec<u32>>();
    let per_light =
        |f: &dyn Fn(&Light) -> [f32; 4]| words(&e.lights.iter().flat_map(f).collect::<Vec<f32>>());
    let m = &e.material;
    match i {
        0 => words(&mat_mul(&top(1), &top(0))),
        1 => words(&top(0)),
        2 | 3 => words(&top(i)),
        4 | 5 => words(&e.env_color[i - 4]),
        6 => words(&[e.alpha_ref]),
        7 => words(&e.fog_color),
        8 => words(&e.fog_params),
        9 => words(&[e.point_size]),
        10 => vec![0],
        11 => vec![1],
        12 => words(&normal_matrix(&top(0))),
        13 => per_light(&|l| l.ambient),
        14 => per_light(&|l| l.diffuse),
        15 => per_light(&|l| l.specular),
        16 => per_light(&|l| l.position),
        17 => per_light(&|l| [l.spot_dir[0], l.spot_dir[1], l.spot_dir[2], l.spot_exp]),
        18 => per_light(&|l| {
            let cut = if l.spot_cutoff >= 180.0 { -2.0 } else { l.spot_cutoff.to_radians().cos() };
            [l.atten[0], l.atten[1], l.atten[2], cut]
        }),
        19 => words(&m.ambient),
        20 => words(&m.diffuse),
        21 => words(&m.specular),
        22 => words(&m.emission),
        23 => words(&[m.shininess]),
        24 => words(&m.model_ambient),
        25 | 26 => {
            let c = &e.combine[i - 25];
            words(&[c.rgb_scale, c.alpha_scale, 0.0, 0.0])
        }
        _ => words(&e.clip),
    }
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
        // The pointer forms (…fv, …iv, …xv, …xvOES); not `contains('v')`:
        // "glTexEnvi" has one in "Env".
        let vector = name.ends_with('v') || name.ends_with("vOES");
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
                self.es1_fixed_arrays(t, op, a);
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
                    GL_LIGHTING => e.lighting = on,
                    GL_COLOR_MATERIAL => e.material.color_material = on,
                    // Rescaling is drawn as normalizing (the same for
                    // uniform scales, which is what it is for).
                    GL_NORMALIZE | GL_RESCALE_NORMAL => e.material.normalize = on,
                    GL_POINT_SPRITE => e.point_sprite = on,
                    GL_CLIP_PLANE0 => e.clip_on = on,
                    l if (GL_LIGHT0..GL_LIGHT0 + LIGHTS as u32).contains(&l) => {
                        e.lights[(l - GL_LIGHT0) as usize].on = on;
                    }
                    // Smoothing, multisampling, clip planes, logic ops:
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
                        GL_COLOR_MATERIAL => e.material.color_material,
                        GL_NORMALIZE | GL_RESCALE_NORMAL => e.material.normalize,
                        GL_POINT_SPRITE => e.point_sprite,
                        GL_CLIP_PLANE0 => e.clip_on,
                        l if (GL_LIGHT0..GL_LIGHT0 + LIGHTS as u32).contains(&l) => {
                            e.lights[(l - GL_LIGHT0) as usize].on
                        }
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
                if target == GL_POINT_SPRITE && pname == GL_COORD_REPLACE {
                    let v = if vector { a.u32s(2).first().copied().unwrap_or(0) } else { a.u(2) };
                    let on = if matches!(op, e::glTexEnvf | e::glTexEnvfv) {
                        f32::from_bits(v) != 0.0
                    } else {
                        v != 0
                    };
                    let unit = self.active_unit(t);
                    if let Some(e) = self.es1_mut(t) {
                        e.coord_replace[unit] = on;
                    }
                    return;
                }
                if target != GL_TEXTURE_ENV {
                    return;
                }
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
                    _ => {
                        // GL_COMBINE's enums (unscaled in every integer and
                        // fixed form, floats in f/fv) and scales.
                        let raw = if matches!(op, e::glTexEnvf | e::glTexEnvfv) {
                            vals.first().copied().unwrap_or(0.0) as u32
                        } else if vector {
                            a.u32s(2).first().copied().unwrap_or(0)
                        } else {
                            a.u(2)
                        };
                        let scale = vals.first().copied().unwrap_or(1.0);
                        let Some(e) = self.es1_mut(t) else { return };
                        let cb = &mut e.combine[unit];
                        match pname {
                            GL_COMBINE_RGB => cb.rgb = raw,
                            GL_COMBINE_ALPHA => cb.alpha = raw,
                            GL_RGB_SCALE => cb.rgb_scale = scale,
                            GL_ALPHA_SCALE => cb.alpha_scale = scale,
                            p if (GL_SRC0_RGB..GL_SRC0_RGB + 3).contains(&p) => {
                                cb.src_rgb[(p - GL_SRC0_RGB) as usize] = raw
                            }
                            p if (GL_SRC0_ALPHA..GL_SRC0_ALPHA + 3).contains(&p) => {
                                cb.src_alpha[(p - GL_SRC0_ALPHA) as usize] = raw;
                            }
                            p if (GL_OPERAND0_RGB..GL_OPERAND0_RGB + 3).contains(&p) => {
                                cb.op_rgb[(p - GL_OPERAND0_RGB) as usize] = raw;
                            }
                            p if (GL_OPERAND0_ALPHA..GL_OPERAND0_ALPHA + 3).contains(&p) => {
                                cb.op_alpha[(p - GL_OPERAND0_ALPHA) as usize] = raw;
                            }
                            _ => {}
                        }
                    }
                }
            }
            e::glGetTexEnvfv | e::glGetTexEnviv | e::glGetTexEnvxv | e::glGetTexEnvxvOES => {
                let (target, pname) = (a.u(0), a.u(1));
                let unit = self.active_unit(t);
                let Some(e) = self.es1(t) else { return };
                let cb = &e.combine[unit];
                // Enums come back as integers (floats for fv), colors and
                // scales as values.
                let (vals, is_enum): (Vec<f32>, bool) = match (target, pname) {
                    (GL_POINT_SPRITE, GL_COORD_REPLACE) => {
                        (vec![f32::from(u8::from(e.coord_replace[unit]))], true)
                    }
                    (GL_TEXTURE_ENV, GL_TEXTURE_ENV_MODE) => (vec![e.env_mode[unit] as f32], true),
                    (GL_TEXTURE_ENV, GL_TEXTURE_ENV_COLOR) => (e.env_color[unit].to_vec(), false),
                    (GL_TEXTURE_ENV, GL_COMBINE_RGB) => (vec![cb.rgb as f32], true),
                    (GL_TEXTURE_ENV, GL_COMBINE_ALPHA) => (vec![cb.alpha as f32], true),
                    (GL_TEXTURE_ENV, GL_RGB_SCALE) => (vec![cb.rgb_scale], false),
                    (GL_TEXTURE_ENV, GL_ALPHA_SCALE) => (vec![cb.alpha_scale], false),
                    (GL_TEXTURE_ENV, p) if (GL_SRC0_RGB..GL_SRC0_RGB + 3).contains(&p) => {
                        (vec![cb.src_rgb[(p - GL_SRC0_RGB) as usize] as f32], true)
                    }
                    (GL_TEXTURE_ENV, p) if (GL_SRC0_ALPHA..GL_SRC0_ALPHA + 3).contains(&p) => {
                        (vec![cb.src_alpha[(p - GL_SRC0_ALPHA) as usize] as f32], true)
                    }
                    (GL_TEXTURE_ENV, p) if (GL_OPERAND0_RGB..GL_OPERAND0_RGB + 3).contains(&p) => {
                        (vec![cb.op_rgb[(p - GL_OPERAND0_RGB) as usize] as f32], true)
                    }
                    (GL_TEXTURE_ENV, p) if (GL_OPERAND0_ALPHA..GL_OPERAND0_ALPHA + 3).contains(&p) => {
                        (vec![cb.op_alpha[(p - GL_OPERAND0_ALPHA) as usize] as f32], true)
                    }
                    _ => return,
                };
                match op {
                    e::glGetTexEnvfv => r.out_f32s(0, &vals),
                    e::glGetTexEnviv => {
                        r.out_i32s(0, &vals.iter().map(|v| v.round() as i32).collect::<Vec<_>>())
                    }
                    _ => r.out_i32s(
                        0,
                        &vals
                            .iter()
                            .map(|v| if is_enum { *v as i32 } else { (v * 65536.0) as i32 })
                            .collect::<Vec<_>>(),
                    ),
                }
            }
            e::glClipPlanef
            | e::glClipPlanefOES
            | e::glClipPlanefIMG
            | e::glClipPlanex
            | e::glClipPlanexOES
            | e::glClipPlanexIMG => {
                if a.u(0) != GL_CLIP_PLANE0 {
                    return; // GL_MAX_CLIP_PLANES is 1
                }
                let fixed = name.contains("Planex");
                let v = floats(a, 1, fixed);
                if v.len() < 4 {
                    return;
                }
                // To eye coordinates: the equation times the inverse modelview.
                let mv = self.es1(t).and_then(|e| e.stacks[0].last().copied()).unwrap_or(IDENTITY);
                let inv = invert(&mv).unwrap_or(IDENTITY);
                let eye: [f32; 4] = std::array::from_fn(|c| (0..4).map(|r| v[r] * inv[c * 4 + r]).sum());
                if let Some(e) = self.es1_mut(t) {
                    e.clip = eye;
                }
            }
            e::glGetClipPlanef | e::glGetClipPlanefOES | e::glGetClipPlanex | e::glGetClipPlanexOES => {
                if a.u(0) != GL_CLIP_PLANE0 {
                    return;
                }
                let Some(c) = self.es1(t).map(|e| e.clip) else { return };
                if name.contains("Planex") {
                    r.out_i32s(0, &c.map(|v| (v * 65536.0) as i32));
                } else {
                    r.out_f32s(0, &c);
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
            e::glBufferData | e::glBufferSubData => {
                if let Some(op2) = gles2_of(op) {
                    self.gles(t, op2, a, r);
                }
                let target = a.u(0);
                let id = self.bound_buffer(t, target);
                let Some(sh) = self.share_of(t) else { return };
                if id == 0 {
                    return;
                }
                let copy = sh.shadows.entry(id).or_default();
                if op == e::glBufferData {
                    let size = a.i(1).max(0) as usize;
                    let data = a.bytes(2);
                    *copy = data.get(..size).map_or_else(|| vec![0; size], <[u8]>::to_vec);
                    copy.resize(size, 0);
                } else {
                    let (off, data) = (a.u(1) as usize, a.bytes(3));
                    if let Some(dst) = copy.get_mut(off..off + data.len()) {
                        dst.copy_from_slice(data);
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
            // ---- lighting ----
            e::glLightf | e::glLightfv | e::glLightx | e::glLightxv | e::glLightxOES | e::glLightxvOES => {
                let (light, pname) = (a.u(0).wrapping_sub(GL_LIGHT0) as usize, a.u(1));
                if light >= LIGHTS {
                    return;
                }
                let vals = if vector { floats(a, 2, fixed) } else { vec![scalar(a, 2, fixed)] };
                let mv = self.es1(t).and_then(|e| e.stacks[0].last().copied()).unwrap_or(IDENTITY);
                let Some(e) = self.es1_mut(t) else { return };
                let l = &mut e.lights[light];
                let v4 = |d: [f32; 4]| std::array::from_fn(|i| vals.get(i).copied().unwrap_or(d[i]));
                let first = vals.first().copied().unwrap_or(0.0);
                match pname {
                    GL_AMBIENT => l.ambient = v4(l.ambient),
                    GL_DIFFUSE => l.diffuse = v4(l.diffuse),
                    GL_SPECULAR => l.specular = v4(l.specular),
                    GL_POSITION => l.position = transform(&mv, v4([0.0, 0.0, 1.0, 0.0])),
                    GL_SPOT_DIRECTION => {
                        let d = transform(&mv, v4([0.0, 0.0, -1.0, 0.0]));
                        l.spot_dir = [d[0], d[1], d[2]];
                    }
                    GL_SPOT_EXPONENT => l.spot_exp = first,
                    GL_SPOT_CUTOFF => l.spot_cutoff = first,
                    GL_CONSTANT_ATTENUATION => l.atten[0] = first,
                    GL_LINEAR_ATTENUATION => l.atten[1] = first,
                    GL_QUADRATIC_ATTENUATION => l.atten[2] = first,
                    _ => {}
                }
            }
            e::glMaterialf
            | e::glMaterialfv
            | e::glMaterialx
            | e::glMaterialxv
            | e::glMaterialxOES
            | e::glMaterialxvOES => {
                let pname = a.u(1);
                let vals = if vector { floats(a, 2, fixed) } else { vec![scalar(a, 2, fixed)] };
                let Some(e) = self.es1_mut(t) else { return };
                let m = &mut e.material;
                let v4 = |d: [f32; 4]| std::array::from_fn(|i| vals.get(i).copied().unwrap_or(d[i]));
                match pname {
                    GL_AMBIENT => m.ambient = v4(m.ambient),
                    GL_DIFFUSE => m.diffuse = v4(m.diffuse),
                    GL_AMBIENT_AND_DIFFUSE => {
                        m.ambient = v4(m.ambient);
                        m.diffuse = v4(m.diffuse);
                    }
                    GL_SPECULAR => m.specular = v4(m.specular),
                    GL_EMISSION => m.emission = v4(m.emission),
                    GL_SHININESS => m.shininess = vals.first().copied().unwrap_or(0.0).clamp(0.0, 128.0),
                    _ => {}
                }
            }
            e::glLightModelf
            | e::glLightModelfv
            | e::glLightModelx
            | e::glLightModelxv
            | e::glLightModelxOES
            | e::glLightModelxvOES => {
                let pname = a.u(0);
                let vals = if vector { floats(a, 1, fixed) } else { vec![scalar(a, 1, fixed)] };
                let Some(e) = self.es1_mut(t) else { return };
                match pname {
                    GL_LIGHT_MODEL_AMBIENT if vals.len() >= 4 => {
                        e.material.model_ambient = std::array::from_fn(|i| vals[i]);
                    }
                    GL_LIGHT_MODEL_TWO_SIDE => e.material.two_side = vals.first().is_some_and(|v| *v != 0.0),
                    _ => {}
                }
            }
            e::glGetLightfv
            | e::glGetLightxv
            | e::glGetLightxvOES
            | e::glGetMaterialfv
            | e::glGetMaterialxv
            | e::glGetMaterialxvOES => {
                let pname = a.u(1);
                let Some(e) = self.es1(t) else { return };
                let vals: Vec<f32> = if name.starts_with("glGetLight") {
                    let Some(l) = e.lights.get(a.u(0).wrapping_sub(GL_LIGHT0) as usize) else { return };
                    match pname {
                        GL_AMBIENT => l.ambient.to_vec(),
                        GL_DIFFUSE => l.diffuse.to_vec(),
                        GL_SPECULAR => l.specular.to_vec(),
                        GL_POSITION => l.position.to_vec(),
                        GL_SPOT_DIRECTION => l.spot_dir.to_vec(),
                        GL_SPOT_EXPONENT => vec![l.spot_exp],
                        GL_SPOT_CUTOFF => vec![l.spot_cutoff],
                        GL_CONSTANT_ATTENUATION => vec![l.atten[0]],
                        GL_LINEAR_ATTENUATION => vec![l.atten[1]],
                        GL_QUADRATIC_ATTENUATION => vec![l.atten[2]],
                        _ => return,
                    }
                } else {
                    let m = &e.material;
                    match pname {
                        GL_AMBIENT => m.ambient.to_vec(),
                        GL_DIFFUSE => m.diffuse.to_vec(),
                        GL_SPECULAR => m.specular.to_vec(),
                        GL_EMISSION => m.emission.to_vec(),
                        GL_SHININESS => vec![m.shininess],
                        _ => return,
                    }
                };
                if fixed {
                    r.out_i32s(0, &vals.iter().map(|v| (v * 65536.0) as i32).collect::<Vec<_>>());
                } else {
                    r.out_f32s(0, &vals);
                }
            }
            _ if name.starts_with("glPointParameter")
                || name.starts_with("glTexGen")
                || name.starts_with("glDrawTex")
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
        if let Some(e) = self.es1_mut(t)
            && let Some(f) = e.fixed_arrays.get_mut(loc as usize)
        {
            *f = None;
        }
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
            let offset = a.u(rest + 2);
            let buffer = self.bound_buffer(t, GL_ARRAY_BUFFER);
            if ty == GL_FIXED && buffer != 0 {
                // Converted at each draw (es1_fixed_arrays).
                if let Some(e) = self.es1_mut(t) {
                    e.fixed_arrays[loc as usize] = Some(FixedArray { buffer, size, stride, offset });
                }
                return;
            }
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

    /// Before an ES1 draw: each enabled GL_FIXED array in a buffer object
    /// becomes client float data covering the vertices the draw reads.
    fn es1_fixed_arrays(&mut self, t: &mut Thread, op: u32, a: &Args<'_, '_>) {
        let Some(arrays) = self.es1(t).map(|e| e.fixed_arrays) else { return };
        if arrays.iter().all(Option::is_none) {
            return;
        }
        // Vertices read: first + count, or the largest index + 1.
        let max_index = |idx: &[u8], ty: u32, count: usize| -> usize {
            let n = match ty {
                0x1401 => idx.iter().take(count).map(|&b| usize::from(b)).max(),
                0x1403 => idx
                    .as_chunks::<2>()
                    .0
                    .iter()
                    .take(count)
                    .map(|c| usize::from(u16::from_le_bytes(*c)))
                    .max(),
                _ => idx.as_chunks::<4>().0.iter().take(count).map(|c| u32::from_le_bytes(*c) as usize).max(),
            };
            n.map_or(0, |m| m + 1)
        };
        let n = match op {
            e::glDrawArrays => (a.i(1).max(0) + a.i(2).max(0)) as usize,
            e::glDrawElementsData => max_index(a.bytes(3), a.u(2), a.i(1).max(0) as usize),
            _ => {
                // glDrawElementsOffset: the indices are in the element buffer.
                let eb = self.element_buffer(t);
                let (count, ty, off) = (a.i(1).max(0) as usize, a.u(2), a.u(3) as usize);
                let idx = self
                    .share_of(t)
                    .and_then(|s| s.shadows.get(&eb))
                    .map(|d| d.get(off..).unwrap_or(&[]).to_vec());
                idx.map_or(0, |idx| max_index(&idx, ty, count))
            }
        };
        let enabled: [bool; 5] = std::array::from_fn(|loc| {
            self.ctx(t).is_some_and(|c| c.vao_attribs.get(&c.state.vao).is_some_and(|v| v[loc].enabled))
        });
        for (loc, fa) in arrays.iter().enumerate() {
            let Some(fa) = fa else { continue };
            if !enabled[loc] {
                continue;
            }
            let data = self
                .share_of(t)
                .and_then(|s| s.shadows.get(&fa.buffer))
                .map(|d| fixed_to_floats(d, fa, n))
                .unwrap_or_default();
            // GL_FIXED is never normalized.
            self.g2(
                t,
                g::glVertexAttribPointerData,
                &[
                    Arg::S(loc as u64),
                    Arg::S(u64::from(fa.size)),
                    Arg::S(u64::from(GL_FLOAT)),
                    Arg::S(0),
                    Arg::S(0),
                    Arg::In(&data),
                    Arg::S(data.len() as u64),
                ],
            );
            // The Data call cleared the record: keep it for the next draws.
            if let Some(e) = self.es1_mut(t) {
                e.fixed_arrays[loc] = Some(*fa);
            }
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
        let m = &e.material;
        let lit = e.lighting.then(|| Lit {
            lights: e.lights.iter().enumerate().fold(0u8, |b, (i, l)| b | u8::from(l.on) << i),
            color_material: m.color_material,
            normalize: m.normalize,
            two_side: m.two_side,
        });
        let sprite: [bool; UNITS] = std::array::from_fn(|u| e.point_sprite && e.coord_replace[u]);
        let combine: [u64; UNITS] = std::array::from_fn(|u| e.combine[u].bits());
        let k = key(units, alpha, fog, lit, sprite, combine, e.clip_on);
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
        // Only the uniforms the program has, and only those that changed.
        let Some(e) = self.es1(t) else { return };
        let Some(prog) = e.programs.get(&k) else { return };
        let mut changed: Vec<(usize, i32, Vec<u32>)> = Vec::new();
        for (i, &loc) in prog.locs.iter().enumerate().take(UNIFORMS.len()) {
            if loc < 0 {
                continue;
            }
            let v = uniform_value(e, i);
            if prog.last.get(i) != Some(&v) {
                changed.push((i, loc, v));
            }
        }
        if changed.is_empty() {
            return;
        }
        for (i, loc, v) in &changed {
            let (i, loc) = (*i, *loc);
            let data: Vec<u8> = v.iter().flat_map(|w| w.to_le_bytes()).collect();
            let loc_arg = Arg::S(u64::from(loc as u32));
            match UNIFORMS[i].1 {
                U::M4 => self.g2(t, g::glUniformMatrix4fv, &[loc_arg, Arg::S(1), Arg::S(0), Arg::In(&data)]),
                U::M3 => self.g2(t, g::glUniformMatrix3fv, &[loc_arg, Arg::S(1), Arg::S(0), Arg::In(&data)]),
                U::V4(n) => self.g2(t, g::glUniform4fv, &[loc_arg, Arg::S(u64::from(n)), Arg::In(&data)]),
                U::V3 => self.g2(t, g::glUniform3fv, &[loc_arg, Arg::S(1), Arg::In(&data)]),
                U::I => self.g2(t, g::glUniform1i, &[loc_arg, Arg::S(u64::from(v[0]))]),
                U::F => self.g2(t, g::glUniform1fv, &[loc_arg, Arg::S(1), Arg::In(&data)]),
            };
        }
        if let Some(p) = self.es1_mut(t).and_then(|e| e.programs.get_mut(&k)) {
            p.last.resize(UNIFORMS.len(), Vec::new());
            for (i, _, v) in changed {
                p.last[i] = v;
            }
        }
    }

    /// Creates and links the program for `key` through the GLES2 handlers;
    /// returns its guest name (0 if the context is gone).
    fn es1_program(&mut self, t: &mut Thread, key: u128) -> u32 {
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
            .map(|(u, _)| {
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
        let k = key(
            [Some((GL_MODULATE, Base::Alpha)), None],
            Some(4),
            None,
            None,
            [false; UNITS],
            [0; UNITS],
            false,
        );
        let (vs, fs) = sources(k);
        assert!(vs.contains("v_tc0 = u_tm0 * a_tc0"));
        assert!(!vs.contains("a_tc1"));
        assert!(fs.contains("c.a *= t.a;"), "an alpha texture modulates only alpha:\n{fs}");
        assert!(fs.contains("if (!(c.a > u_aref)) discard;"), "GL_GREATER:\n{fs}");
        let (_, fs) = sources(key(
            [Some((GL_REPLACE, Base::Rgba)), None],
            None,
            Some(GL_LINEAR),
            None,
            [false; UNITS],
            [0; UNITS],
            false,
        ));
        assert!(fs.contains("c = t;") && fs.contains("u_fogp.z - v_eyez"));
    }

    #[test]
    fn lighting_shaders_and_the_normal_matrix() {
        let lit = Lit { lights: 0b101, color_material: true, normalize: true, two_side: true };
        let (vs, fs) = sources(key([None, None], None, None, Some(lit), [false; UNITS], [0; UNITS], false));
        assert!(vs.contains("u_lpos[0]") && vs.contains("u_lpos[2]") && !vs.contains("u_lpos[1]"), "{vs}");
        assert!(vs.contains("light(n, v, a_color, a_color,"), "color material: {vs}");
        assert!(vs.contains("n = normalize(n);") && vs.contains("v_back ="));
        assert!(fs.contains("gl_FrontFacing ? v_color : v_back"));
        let (_, fs) = sources(key(
            [Some((GL_MODULATE, Base::Rgba)), None],
            None,
            None,
            None,
            [true, false],
            [0; UNITS],
            false,
        ));
        assert!(fs.contains("texture2D(u_s0, gl_PointCoord)"));
        // Scaling x by 2 scales normals' x by 1/2.
        let n = normal_matrix(&scale(2.0, 1.0, 1.0));
        assert_eq!([n[0], n[4], n[8]], [0.5, 1.0, 1.0]);
        // A rotation is its own normal matrix.
        let r = rotate(30.0, 0.0, 0.0, 1.0);
        let n = normal_matrix(&r);
        assert!((n[1] - r[1]).abs() < 1e-6 && (n[3] - r[4]).abs() < 1e-6);
    }

    #[test]
    fn combine_and_clip_shaders() {
        let cb = Combine {
            rgb: GL_INTERPOLATE,
            alpha: GL_REPLACE,
            src_rgb: [GL_TEXTURE, GL_PRIMARY_COLOR, GL_TEXTURE],
            src_alpha: [GL_PRIMARY_COLOR, GL_PREVIOUS, GL_CONSTANT],
            op_rgb: [GL_SRC_COLOR, GL_ONE_MINUS_SRC_COLOR, GL_SRC_ALPHA],
            ..Combine::default()
        };
        let k = key(
            [Some((GL_COMBINE, Base::Rgba)), None],
            None,
            None,
            None,
            [false; UNITS],
            [cb.bits(), 0],
            true,
        );
        let (vs, fs) = sources(k);
        assert!(fs.contains("t.rgb * vec3(t.a) + (1.0 - p.rgb) * (1.0 - vec3(t.a))"), "{fs}");
        assert!(fs.contains("float ca = p.a;"), "{fs}");
        assert!(
            vs.contains("v_clip = dot(u_clip, u_mv * a_pos)") && fs.contains("if (v_clip < 0.0) discard;")
        );
        // Inverse.
        let m = mat_mul(&translate(1.0, 2.0, 3.0), &rotate(40.0, 1.0, 1.0, 0.0));
        let i = mat_mul(&m, &invert(&m).unwrap());
        assert!(i.iter().zip(IDENTITY).all(|(a, b)| (a - b).abs() < 1e-5));
    }
}
