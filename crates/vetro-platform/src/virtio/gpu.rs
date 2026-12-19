//! virtio-gpu (virtio v1.2, §5.7): 2D, and 3D with a renderer (no blobs).
//!
//! Queues: 0 = control (readable command, writable response), 1 =
//! cursor (commands without a response). Feature offered: EDID (can be disabled).
//! 2D resources live in host memory (like QEMU's pixman
//! images); the guest copies the pixels into them from its backing memory with
//! TRANSFER_TO_HOST_2D and shows them with SET_SCANOUT and RESOURCE_FLUSH. The
//! result reaches the [`DisplayBackend`] (in the browser: canvas or WebGPU;
//! in tests: [`MemDisplay`]).
//!
//! Commands: GET_DISPLAY_INFO, GET_EDID, RESOURCE_CREATE_2D, RESOURCE_UNREF,
//! SET_SCANOUT, RESOURCE_FLUSH, TRANSFER_TO_HOST_2D,
//! RESOURCE_ATTACH_BACKING, RESOURCE_DETACH_BACKING; UPDATE_CURSOR and
//! MOVE_CURSOR on the cursor queue. Checks and errors like QEMU 10.0
//! (hw/display/virtio-gpu.c):
//! - resource id 0 or already used: ERR_INVALID_RESOURCE_ID; unknown
//!   format: ERR_INVALID_PARAMETER; over `max_hostmem` (256 MiB):
//!   ERR_OUT_OF_MEMORY;
//! - TRANSFER and FLUSH rectangles outside the resource, SET_SCANOUT ones
//!   outside or smaller than 16x16: ERR_INVALID_PARAMETER; nonexistent
//!   scanout: ERR_INVALID_SCANOUT_ID;
//! - TRANSFER, SET_SCANOUT and DETACH without backing, ATTACH on a resource
//!   that already has it, more than 16384 entries or entries outside RAM: ERR_UNSPEC;
//! - GET_CAPSET*, 3D commands and UUID: ERR_UNSPEC; blobs: ERR_INVALID_PARAMETER;
//! - with VIRTIO_GPU_FLAG_FENCE the response carries flags, fence_id and ctx_id:
//!   commands are executed immediately, so the fence is already signalled.
//!
//! Deliberate differences from QEMU, only on malformed requests that Linux doesn't
//! send: a command shorter than its structure gets
//! ERR_INVALID_PARAMETER (QEMU answers OK_NODATA without executing it, or for
//! the header stalls the queue). A response that doesn't fit in the writable
//! buffers is truncated, as in QEMU.
//!
//! The display: `set_display` changes the requested resolution of a
//! scanout (VIRTIO_GPU_EVENT_DISPLAY event with a configuration
//! interrupt, like resizing a window in QEMU).
//!
//! 3D (ADR 0037), only with [`GpuConfig::virgl`]: feature VIRGL, capsets from
//! the [`Renderer3d`], CTX_CREATE/DESTROY/ATTACH_RESOURCE/DETACH_RESOURCE,
//! RESOURCE_CREATE_3D, TRANSFER_TO_HOST_3D/FROM_HOST_3D and SUBMIT_3D. 3D
//! resources share the id space of 2D ones and take backing the same way;
//! their content belongs to the renderer, which also presents them when they
//! are scanouts (the [`DisplayBackend`] only hears that a 3D frame changed).
//! Without a renderer the 3D commands answer ERR_UNSPEC. Errors like QEMU's
//! virgl path (hw/display/virtio-gpu-virgl.c): unknown or duplicate resource
//! ERR_INVALID_RESOURCE_ID, unknown context ERR_INVALID_CONTEXT_ID, capset
//! index or id out of range ERR_INVALID_PARAMETER.

use core::any::Any;
use std::collections::{BTreeMap, BTreeSet};

use super::edid::{self, EdidInfo};
use super::*;

pub mod renderer;
pub use renderer::{Backing, Box3d, Capset, Create3d, Renderer3d, Transfer3d};

pub const F_VIRGL: u64 = 1 << 0;
pub const F_EDID: u64 = 1 << 1;

// Commands (enum virtio_gpu_ctrl_type).
pub const CMD_GET_DISPLAY_INFO: u32 = 0x0100;
pub const CMD_RESOURCE_CREATE_2D: u32 = 0x0101;
pub const CMD_RESOURCE_UNREF: u32 = 0x0102;
pub const CMD_SET_SCANOUT: u32 = 0x0103;
pub const CMD_RESOURCE_FLUSH: u32 = 0x0104;
pub const CMD_TRANSFER_TO_HOST_2D: u32 = 0x0105;
pub const CMD_RESOURCE_ATTACH_BACKING: u32 = 0x0106;
pub const CMD_RESOURCE_DETACH_BACKING: u32 = 0x0107;
pub const CMD_GET_CAPSET_INFO: u32 = 0x0108;
pub const CMD_GET_CAPSET: u32 = 0x0109;
pub const CMD_GET_EDID: u32 = 0x010a;
pub const CMD_RESOURCE_ASSIGN_UUID: u32 = 0x010b;
pub const CMD_RESOURCE_CREATE_BLOB: u32 = 0x010c;
pub const CMD_SET_SCANOUT_BLOB: u32 = 0x010d;
pub const CMD_CTX_CREATE: u32 = 0x0200;
pub const CMD_CTX_DESTROY: u32 = 0x0201;
pub const CMD_CTX_ATTACH_RESOURCE: u32 = 0x0202;
pub const CMD_CTX_DETACH_RESOURCE: u32 = 0x0203;
pub const CMD_RESOURCE_CREATE_3D: u32 = 0x0204;
pub const CMD_TRANSFER_TO_HOST_3D: u32 = 0x0205;
pub const CMD_TRANSFER_FROM_HOST_3D: u32 = 0x0206;
pub const CMD_SUBMIT_3D: u32 = 0x0207;
pub const CMD_UPDATE_CURSOR: u32 = 0x0300;
pub const CMD_MOVE_CURSOR: u32 = 0x0301;

// Responses.
pub const RESP_OK_NODATA: u32 = 0x1100;
pub const RESP_OK_DISPLAY_INFO: u32 = 0x1101;
pub const RESP_OK_CAPSET_INFO: u32 = 0x1102;
pub const RESP_OK_CAPSET: u32 = 0x1103;
pub const RESP_OK_EDID: u32 = 0x1104;
pub const RESP_ERR_UNSPEC: u32 = 0x1200;
pub const RESP_ERR_OUT_OF_MEMORY: u32 = 0x1201;
pub const RESP_ERR_INVALID_SCANOUT_ID: u32 = 0x1202;
pub const RESP_ERR_INVALID_RESOURCE_ID: u32 = 0x1203;
pub const RESP_ERR_INVALID_CONTEXT_ID: u32 = 0x1204;
pub const RESP_ERR_INVALID_PARAMETER: u32 = 0x1205;

pub const FLAG_FENCE: u32 = 1 << 0;
/// Bit of `events_read`: the display configuration has changed.
pub const EVENT_DISPLAY: u32 = 1 << 0;

/// Maximum scanouts (VIRTIO_GPU_MAX_SCANOUTS).
pub const MAX_SCANOUTS: u32 = 16;
/// Maximum backing entries for ATTACH_BACKING (like QEMU).
pub const MAX_BACKING_ENTRIES: u32 = 16384;
/// Cursor side (QEMU always allocates 64x64).
pub const CURSOR_SIZE: u32 = 64;

const CTRLQ: usize = 0;
const CURSORQ: usize = 1;
const HDR_LEN: usize = 24;
/// The longest control command read (SUBMIT_3D's command buffer included):
/// the length is the guest's to state (descriptors of up to 4 GiB each), so
/// a longer chain is refused with `RESP_ERR_OUT_OF_MEMORY` before anything
/// is allocated (fuzzing, ADR 0100). Far above what a driver submits.
pub const MAX_COMMAND: u64 = 64 << 20;
/// Bytes of the EDID buffer in the response.
const EDID_BLOB: usize = 1024;

/// 2D formats, with the values of `enum virtio_gpu_formats`. The name gives
/// the byte order in memory (B8G8R8A8: B in the first byte).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PixelFormat {
    B8G8R8A8 = 1,
    B8G8R8X8 = 2,
    A8R8G8B8 = 3,
    X8R8G8B8 = 4,
    R8G8B8A8 = 67,
    X8B8G8R8 = 68,
    A8B8G8R8 = 121,
    R8G8B8X8 = 134,
}

impl PixelFormat {
    pub fn from_virtio(v: u32) -> Option<Self> {
        use PixelFormat::*;
        Some(match v {
            1 => B8G8R8A8,
            2 => B8G8R8X8,
            3 => A8R8G8B8,
            4 => X8R8G8B8,
            67 => R8G8B8A8,
            68 => X8B8G8R8,
            121 => A8B8G8R8,
            134 => R8G8B8X8,
            _ => return None,
        })
    }

    /// All formats are 32-bit.
    pub const fn bytes_per_pixel(self) -> u32 {
        4
    }

    /// A pixel (4 bytes in memory) in RGBA; the X channel becomes 255.
    pub fn to_rgba(self, p: [u8; 4]) -> [u8; 4] {
        use PixelFormat::*;
        match self {
            B8G8R8A8 => [p[2], p[1], p[0], p[3]],
            B8G8R8X8 => [p[2], p[1], p[0], 255],
            A8R8G8B8 => [p[1], p[2], p[3], p[0]],
            X8R8G8B8 => [p[1], p[2], p[3], 255],
            R8G8B8A8 => [p[0], p[1], p[2], p[3]],
            X8B8G8R8 => [p[3], p[2], p[1], 255],
            A8B8G8R8 => [p[3], p[2], p[1], p[0]],
            R8G8B8X8 => [p[0], p[1], p[2], 255],
        }
    }
}

/// Rectangle (`struct virtio_gpu_rect`).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Rect {
    pub x: u32,
    pub y: u32,
    pub width: u32,
    pub height: u32,
}

impl Rect {
    pub const fn new(x: u32, y: u32, width: u32, height: u32) -> Self {
        Self { x, y, width, height }
    }

    fn parse(b: &[u8]) -> Self {
        Self { x: le32(b, 0), y: le32(b, 4), width: le32(b, 8), height: le32(b, 12) }
    }

    /// Inside a `w`x`h` area, with QEMU's checks (also against
    /// overflow of x + width, done in 64 bits).
    fn within(&self, w: u32, h: u32) -> bool {
        self.x <= w
            && self.y <= h
            && self.width <= w
            && self.height <= h
            && u64::from(self.x) + u64::from(self.width) <= u64::from(w)
            && u64::from(self.y) + u64::from(self.height) <= u64::from(h)
    }

    fn intersect(&self, o: &Rect) -> Option<Rect> {
        let x0 = self.x.max(o.x);
        let y0 = self.y.max(o.y);
        let x1 = (u64::from(self.x) + u64::from(self.width)).min(u64::from(o.x) + u64::from(o.width));
        let y1 = (u64::from(self.y) + u64::from(self.height)).min(u64::from(o.y) + u64::from(o.height));
        (x1 > u64::from(x0) && y1 > u64::from(y0))
            .then(|| Rect::new(x0, y0, (x1 - u64::from(x0)) as u32, (y1 - u64::from(y0)) as u32))
    }
}

/// The image of a scanout: the part of the resource chosen with
/// SET_SCANOUT. `data` starts at pixel (0, 0) of the scanout; rows
/// are `stride` bytes apart.
#[derive(Clone, Copy, Debug)]
pub struct Frame<'a> {
    pub width: u32,
    pub height: u32,
    pub stride: u32,
    pub format: PixelFormat,
    pub data: &'a [u8],
}

impl Frame<'_> {
    /// Pixel (x, y) in RGBA.
    pub fn rgba(&self, x: u32, y: u32) -> [u8; 4] {
        let o = (y * self.stride + x * 4) as usize;
        self.format.to_rgba(self.data[o..o + 4].try_into().unwrap())
    }
}

/// Cursor state of a scanout.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Cursor {
    /// Resource of the image (0 = cursor hidden).
    pub resource_id: u32,
    pub x: u32,
    pub y: u32,
    pub hot_x: u32,
    pub hot_y: u32,
    /// 64x64 image in B8G8R8A8 like the resource (empty if the resource
    /// is not 64x64 or absent), updated by UPDATE_CURSOR.
    pub image: Vec<u8>,
}

/// Where the image goes. The methods always receive already validated data.
pub trait DisplayBackend: Any {
    /// The `dirty` rectangle (scanout coordinates) of `frame` has
    /// changed. After SET_SCANOUT it arrives with the whole scanout.
    fn update(&mut self, scanout: u32, frame: &Frame<'_>, dirty: Rect);
    /// The scanout no longer shows anything.
    fn disable(&mut self, scanout: u32);
    /// Cursor defined (UPDATE_CURSOR) or moved (MOVE_CURSOR).
    fn cursor(&mut self, _scanout: u32, _cursor: &Cursor) {}
    /// The scanout shows a 3D resource (`width`x`height`, the scanout
    /// rectangle) whose `dirty` part changed: the pixels are the renderer's,
    /// which presents them itself. After SET_SCANOUT it arrives with the
    /// whole scanout.
    fn update_3d(&mut self, _scanout: u32, _width: u32, _height: u32, _dirty: Rect) {}
}

/// In-memory backend: the last image of every scanout, in RGBA.
#[derive(Clone, Debug, Default)]
pub struct MemDisplay {
    /// Per scanout: (width, height, RGBA pixels row by row).
    pub screens: BTreeMap<u32, (u32, u32, Vec<u8>)>,
    pub cursors: BTreeMap<u32, Cursor>,
    /// Updates received.
    pub updates: u64,
    /// 3D updates received and the last one: (scanout, width, height, dirty).
    pub updates_3d: u64,
    pub last_3d: Option<(u32, u32, u32, Rect)>,
}

impl MemDisplay {
    /// Pixel (x, y) of the scanout, in RGBA.
    pub fn pixel(&self, scanout: u32, x: u32, y: u32) -> Option<[u8; 4]> {
        let (w, h, px) = self.screens.get(&scanout)?;
        if x >= *w || y >= *h {
            return None;
        }
        let o = ((y * w + x) * 4) as usize;
        Some(px[o..o + 4].try_into().unwrap())
    }
}

impl DisplayBackend for MemDisplay {
    fn update(&mut self, scanout: u32, frame: &Frame<'_>, dirty: Rect) {
        self.updates += 1;
        let s = self.screens.entry(scanout).or_default();
        if (s.0, s.1) != (frame.width, frame.height) {
            *s = (frame.width, frame.height, vec![0; (frame.width * frame.height * 4) as usize]);
        }
        for y in dirty.y..dirty.y + dirty.height {
            for x in dirty.x..dirty.x + dirty.width {
                let o = ((y * frame.width + x) * 4) as usize;
                s.2[o..o + 4].copy_from_slice(&frame.rgba(x, y));
            }
        }
    }

    fn disable(&mut self, scanout: u32) {
        self.screens.remove(&scanout);
    }

    fn cursor(&mut self, scanout: u32, cursor: &Cursor) {
        self.cursors.insert(scanout, cursor.clone());
    }

    fn update_3d(&mut self, scanout: u32, width: u32, height: u32, dirty: Rect) {
        self.updates_3d += 1;
        self.last_3d = Some((scanout, width, height, dirty));
    }
}

/// Device configuration. `Debug` omits `virgl` when it is off: the machine's
/// snapshot key hashes this text, and 2D machines keep their key (and their
/// prebuilt snapshots, ADR 0031).
#[derive(Clone, PartialEq, Eq)]
pub struct GpuConfig {
    /// Number of scanouts (1..=16).
    pub scanouts: u32,
    /// Initial resolution of scanout 0 (QEMU's: 1280x800).
    pub width: u32,
    pub height: u32,
    /// Offers VIRTIO_GPU_F_EDID.
    pub edid: bool,
    /// Monitor described by the EDID (the preferred dimensions are taken
    /// from the scanout resolution).
    pub monitor: EdidInfo,
    /// Maximum resource memory (like QEMU's `max_hostmem`).
    pub max_hostmem: u64,
    /// Offers VIRTIO_GPU_F_VIRGL: 3D commands go to the [`Renderer3d`]
    /// installed with [`VirtioGpu::set_renderer`] (ADR 0037).
    pub virgl: bool,
}

impl core::fmt::Debug for GpuConfig {
    fn fmt(&self, f: &mut core::fmt::Formatter<'_>) -> core::fmt::Result {
        let mut d = f.debug_struct("GpuConfig");
        d.field("scanouts", &self.scanouts)
            .field("width", &self.width)
            .field("height", &self.height)
            .field("edid", &self.edid)
            .field("monitor", &self.monitor)
            .field("max_hostmem", &self.max_hostmem);
        if self.virgl {
            d.field("virgl", &self.virgl);
        }
        d.finish()
    }
}

impl Default for GpuConfig {
    fn default() -> Self {
        Self {
            scanouts: 1,
            width: 1280,
            height: 800,
            edid: true,
            monitor: EdidInfo::default(),
            max_hostmem: 256 << 20,
            virgl: false,
        }
    }
}

struct Resource {
    width: u32,
    height: u32,
    format: PixelFormat,
    /// Pixels, rows of `width * 4` bytes (pixman's 32-bit stride).
    data: Vec<u8>,
    /// Guest memory: (address, length).
    backing: Option<Vec<(u64, u32)>>,
    /// Scanouts showing it (one bit per scanout).
    scanouts: u32,
}

impl Resource {
    fn stride(&self) -> u32 {
        self.width * 4
    }
}

/// A 3D resource: the device keeps its arguments, backing and scanouts; the
/// content is the renderer's.
struct Res3d {
    args: Create3d,
    backing: Option<Vec<(u64, u32)>>,
    scanouts: u32,
    /// Host memory reported by the renderer.
    hostmem: u64,
}

#[derive(Clone, Debug, Default)]
struct Scanout {
    /// Resolution requested by the host (0x0 = display off).
    req_width: u32,
    req_height: u32,
    /// Resource shown (0 = none) and its part.
    resource_id: u32,
    rect: Rect,
    cursor: Cursor,
}

fn le32(b: &[u8], o: usize) -> u32 {
    u32::from_le_bytes(b[o..o + 4].try_into().unwrap())
}

fn le64(b: &[u8], o: usize) -> u64 {
    u64::from_le_bytes(b[o..o + 8].try_into().unwrap())
}

pub struct VirtioGpu {
    config: GpuConfig,
    backend: Box<dyn DisplayBackend>,
    resources: BTreeMap<u32, Resource>,
    res3d: BTreeMap<u32, Res3d>,
    contexts: BTreeSet<u32>,
    renderer: Option<Box<dyn Renderer3d>>,
    hostmem: u64,
    scanouts: Vec<Scanout>,
    events_read: u32,
    display_changed: bool,
    queue_sizes: [u16; 2],
}

impl VirtioGpu {
    /// 64-entry (control) and 16-entry (cursor) queues like QEMU without virgl.
    pub fn new(backend: Box<dyn DisplayBackend>, config: GpuConfig) -> Self {
        let n = config.scanouts.clamp(1, MAX_SCANOUTS) as usize;
        let mut scanouts = vec![Scanout::default(); n];
        scanouts[0].req_width = config.width;
        scanouts[0].req_height = config.height;
        Self {
            config,
            backend,
            resources: BTreeMap::new(),
            res3d: BTreeMap::new(),
            contexts: BTreeSet::new(),
            renderer: None,
            hostmem: 0,
            scanouts,
            events_read: 0,
            display_changed: false,
            queue_sizes: [64, 16],
        }
    }

    /// Changes backend (e.g. the browser's instead of [`MemDisplay`]):
    /// the new one immediately receives the image and cursor of every scanout.
    pub fn set_backend(&mut self, backend: Box<dyn DisplayBackend>) {
        self.backend = backend;
        for (i, s) in self.scanouts.iter().enumerate() {
            let full = Rect::new(0, 0, s.rect.width, s.rect.height);
            if let Some(r) = self.resources.get(&s.resource_id) {
                self.backend.update(i as u32, &Self::frame_of(r, s.rect), full);
            } else if self.res3d.contains_key(&s.resource_id) {
                self.backend.update_3d(i as u32, s.rect.width, s.rect.height, full);
            }
            if s.cursor != Cursor::default() {
                self.backend.cursor(i as u32, &s.cursor);
            }
        }
    }

    /// Installs the 3D renderer (used only with [`GpuConfig::virgl`]).
    pub fn set_renderer(&mut self, renderer: Box<dyn Renderer3d>) {
        self.renderer = Some(renderer);
    }

    /// Bytes of large contents the 3D renderer writes in a snapshot
    /// ([`Renderer3d::save_bytes_hint`]); 0 without one.
    pub fn save_bytes_hint(&self) -> usize {
        self.renderer.as_ref().map_or(0, |r| r.save_bytes_hint())
    }

    /// Typed access to the renderer.
    pub fn renderer_as_mut<T: Renderer3d>(&mut self) -> Option<&mut T> {
        let r: &mut dyn Any = self.renderer.as_mut()?.as_mut();
        r.downcast_mut()
    }

    pub fn renderer_as<T: Renderer3d>(&self) -> Option<&T> {
        let r: &dyn Any = self.renderer.as_ref()?.as_ref();
        r.downcast_ref()
    }

    /// The 3D resource shown on `scanout` and its rectangle, if any.
    pub fn scanout_3d(&self, scanout: u32) -> Option<(u32, Rect)> {
        let s = self.scanouts.get(scanout as usize)?;
        self.res3d.contains_key(&s.resource_id).then_some((s.resource_id, s.rect))
    }

    /// Existing 3D resources and contexts.
    pub fn resource_3d_count(&self) -> usize {
        self.res3d.len()
    }

    pub fn context_count(&self) -> usize {
        self.contexts.len()
    }

    pub fn backend_mut(&mut self) -> &mut dyn DisplayBackend {
        self.backend.as_mut()
    }

    /// Typed access to the backend.
    pub fn backend_as_mut<T: DisplayBackend>(&mut self) -> Option<&mut T> {
        let b: &mut dyn Any = self.backend.as_mut();
        b.downcast_mut()
    }

    pub fn backend_as<T: DisplayBackend>(&self) -> Option<&T> {
        let b: &dyn Any = self.backend.as_ref();
        b.downcast_ref()
    }

    /// Resolution requested for scanout `scanout` (0x0 = off), like
    /// resizing the window: the driver sees it with a
    /// configuration interrupt and rereads GET_DISPLAY_INFO.
    pub fn set_display(&mut self, scanout: u32, width: u32, height: u32) {
        if let Some(s) = self.scanouts.get_mut(scanout as usize) {
            s.req_width = width;
            s.req_height = height;
            self.events_read |= EVENT_DISPLAY;
            self.display_changed = true;
        }
    }

    /// The current image of the scanout, if it shows one.
    pub fn frame(&self, scanout: u32) -> Option<Frame<'_>> {
        let s = self.scanouts.get(scanout as usize)?;
        let r = self.resources.get(&s.resource_id)?;
        Some(Self::frame_of(r, s.rect))
    }

    pub fn cursor(&self, scanout: u32) -> Option<&Cursor> {
        self.scanouts.get(scanout as usize).map(|s| &s.cursor)
    }

    /// Existing 2D resources.
    pub fn resource_count(&self) -> usize {
        self.resources.len()
    }

    /// Memory taken by the resources.
    pub fn hostmem(&self) -> u64 {
        self.hostmem
    }

    fn frame_of(r: &Resource, rect: Rect) -> Frame<'_> {
        let stride = r.stride();
        let start = (rect.y * stride + rect.x * 4) as usize;
        Frame { width: rect.width, height: rect.height, stride, format: r.format, data: &r.data[start..] }
    }

    fn config_bytes(&self) -> [u8; 16] {
        let mut c = [0u8; 16];
        c[0..4].copy_from_slice(&self.events_read.to_le_bytes());
        c[8..12].copy_from_slice(&(self.scanouts.len() as u32).to_le_bytes());
        c[12..16].copy_from_slice(&(self.capsets().len() as u32).to_le_bytes());
        c
    }

    fn display_info(&self) -> Vec<u8> {
        let mut r = vec![0u8; HDR_LEN + 16 * 24];
        r[0..4].copy_from_slice(&RESP_OK_DISPLAY_INFO.to_le_bytes());
        for (i, s) in self.scanouts.iter().enumerate() {
            if s.req_width != 0 && s.req_height != 0 {
                let o = HDR_LEN + 24 * i;
                r[o + 8..o + 12].copy_from_slice(&s.req_width.to_le_bytes());
                r[o + 12..o + 16].copy_from_slice(&s.req_height.to_le_bytes());
                r[o + 16..o + 20].copy_from_slice(&1u32.to_le_bytes());
            }
        }
        r
    }

    fn get_edid(&self, cmd: &[u8]) -> Result<Vec<u8>, u32> {
        let scanout = le32(cmd, HDR_LEN);
        let s = self.scanouts.get(scanout as usize).ok_or(RESP_ERR_INVALID_PARAMETER)?;
        let info = EdidInfo { prefx: s.req_width, prefy: s.req_height, ..self.config.monitor.clone() };
        let mut r = vec![0u8; HDR_LEN + 8 + EDID_BLOB];
        r[0..4].copy_from_slice(&RESP_OK_EDID.to_le_bytes());
        r[HDR_LEN..HDR_LEN + 4].copy_from_slice(&(EDID_BLOB as u32).to_le_bytes());
        r[HDR_LEN + 8..].copy_from_slice(&edid::generate(&info, EDID_BLOB));
        Ok(r)
    }

    /// Capsets offered: the renderer's, only with 3D.
    fn capsets(&self) -> Vec<Capset> {
        match &self.renderer {
            Some(r) if self.config.virgl => r.capsets(),
            _ => Vec::new(),
        }
    }

    fn id_used(&self, id: u32) -> bool {
        id == 0 || self.resources.contains_key(&id) || self.res3d.contains_key(&id)
    }

    fn create_2d(&mut self, cmd: &[u8]) -> Result<(), u32> {
        let (id, format, width, height) =
            (le32(cmd, HDR_LEN), le32(cmd, HDR_LEN + 4), le32(cmd, HDR_LEN + 8), le32(cmd, HDR_LEN + 12));
        if self.id_used(id) {
            return Err(RESP_ERR_INVALID_RESOURCE_ID);
        }
        let format = PixelFormat::from_virtio(format).ok_or(RESP_ERR_INVALID_PARAMETER)?;
        // Both sides are the guest's: 2^32 x 4 x 2^32 does not fit a u64
        // (an overflow, found by fuzzing, ADR 0100).
        let size = u64::from(width).saturating_mul(4).saturating_mul(u64::from(height));
        if size.saturating_add(self.hostmem) >= self.config.max_hostmem {
            return Err(RESP_ERR_OUT_OF_MEMORY);
        }
        self.hostmem += size;
        let data = vec![0u8; size as usize];
        self.resources.insert(id, Resource { width, height, format, data, backing: None, scanouts: 0 });
        Ok(())
    }

    fn disable_scanout(&mut self, i: usize) {
        let s = &mut self.scanouts[i];
        if s.resource_id == 0 {
            return;
        }
        if let Some(r) = self.resources.get_mut(&s.resource_id) {
            r.scanouts &= !(1 << i);
        }
        if let Some(r) = self.res3d.get_mut(&s.resource_id) {
            r.scanouts &= !(1 << i);
            if let Some(rd) = self.renderer.as_mut() {
                rd.scanout(i as u32, None);
            }
        }
        s.resource_id = 0;
        s.rect = Rect::default();
        self.backend.disable(i as u32);
    }

    fn destroy(&mut self, id: u32) {
        let mask = match (self.resources.get(&id), self.res3d.get(&id)) {
            (Some(r), _) => r.scanouts,
            (_, Some(r)) => r.scanouts,
            _ => return,
        };
        for i in 0..self.scanouts.len() {
            if mask & (1 << i) != 0 {
                self.disable_scanout(i);
            }
        }
        if let Some(r) = self.resources.remove(&id) {
            self.hostmem -= r.data.len() as u64;
        }
        if let Some(r) = self.res3d.remove(&id) {
            self.hostmem -= r.hostmem;
            if let Some(rd) = self.renderer.as_mut() {
                rd.resource_destroy(id);
            }
        }
    }

    fn unref(&mut self, cmd: &[u8]) -> Result<(), u32> {
        let id = le32(cmd, HDR_LEN);
        if !self.resources.contains_key(&id) && !self.res3d.contains_key(&id) {
            return Err(RESP_ERR_INVALID_RESOURCE_ID);
        }
        self.destroy(id);
        Ok(())
    }

    /// Resource with backing (`virtio_gpu_find_check_resource` with
    /// require_backing).
    fn with_backing(&mut self, id: u32) -> Result<&mut Resource, u32> {
        let r = self.resources.get_mut(&id).ok_or(RESP_ERR_INVALID_RESOURCE_ID)?;
        if r.backing.is_none() {
            return Err(RESP_ERR_UNSPEC);
        }
        Ok(r)
    }

    fn set_scanout(&mut self, cmd: &[u8]) -> Result<(), u32> {
        let rect = Rect::parse(&cmd[HDR_LEN..]);
        let (scanout, id) = (le32(cmd, HDR_LEN + 16), le32(cmd, HDR_LEN + 20));
        let i = scanout as usize;
        if i >= self.scanouts.len() {
            return Err(RESP_ERR_INVALID_SCANOUT_ID);
        }
        if id == 0 {
            self.disable_scanout(i);
            return Ok(());
        }
        if self.res3d.contains_key(&id) {
            return self.set_scanout_3d(i, id, rect);
        }
        let r = self.with_backing(id)?;
        if rect.width < 16 || rect.height < 16 || !rect.within(r.width, r.height) {
            return Err(RESP_ERR_INVALID_PARAMETER);
        }
        r.scanouts |= 1 << i;
        let old = self.scanouts[i].resource_id;
        if old != id
            && let Some(o) = self.resources.get_mut(&old)
        {
            o.scanouts &= !(1 << i);
        }
        let s = &mut self.scanouts[i];
        s.resource_id = id;
        s.rect = rect;
        let r = &self.resources[&id];
        let full = Rect::new(0, 0, rect.width, rect.height);
        self.backend.update(scanout, &Self::frame_of(r, rect), full);
        Ok(())
    }

    /// SET_SCANOUT of a 3D resource: no backing needed (the pixels are the
    /// renderer's), same rectangle checks.
    fn set_scanout_3d(&mut self, i: usize, id: u32, rect: Rect) -> Result<(), u32> {
        let r = &self.res3d[&id];
        if rect.width < 16 || rect.height < 16 || !rect.within(r.args.width, r.args.height) {
            return Err(RESP_ERR_INVALID_PARAMETER);
        }
        let old = self.scanouts[i].resource_id;
        if old != id {
            if let Some(o) = self.resources.get_mut(&old) {
                o.scanouts &= !(1 << i);
            }
            if let Some(o) = self.res3d.get_mut(&old) {
                o.scanouts &= !(1 << i);
            }
        }
        self.res3d.get_mut(&id).unwrap().scanouts |= 1 << i;
        let s = &mut self.scanouts[i];
        s.resource_id = id;
        s.rect = rect;
        if let Some(rd) = self.renderer.as_mut() {
            rd.scanout(i as u32, Some((id, rect)));
        }
        let full = Rect::new(0, 0, rect.width, rect.height);
        self.backend.update_3d(i as u32, rect.width, rect.height, full);
        Ok(())
    }

    fn flush_3d(&mut self, id: u32, rect: Rect) -> Result<(), u32> {
        let r = &self.res3d[&id];
        if !rect.within(r.args.width, r.args.height) {
            return Err(RESP_ERR_INVALID_PARAMETER);
        }
        let mask = r.scanouts;
        for (i, s) in self.scanouts.iter().enumerate() {
            if mask & (1 << i) == 0 {
                continue;
            }
            if let Some(d) = rect.intersect(&s.rect) {
                let dirty = Rect::new(d.x - s.rect.x, d.y - s.rect.y, d.width, d.height);
                if let Some(rd) = self.renderer.as_mut() {
                    rd.flush(i as u32, id, dirty);
                }
                self.backend.update_3d(i as u32, s.rect.width, s.rect.height, dirty);
            }
        }
        Ok(())
    }

    fn flush(&mut self, cmd: &[u8]) -> Result<(), u32> {
        let rect = Rect::parse(&cmd[HDR_LEN..]);
        let id = le32(cmd, HDR_LEN + 16);
        if self.res3d.contains_key(&id) {
            return self.flush_3d(id, rect);
        }
        let r = self.resources.get(&id).ok_or(RESP_ERR_INVALID_RESOURCE_ID)?;
        if !rect.within(r.width, r.height) {
            return Err(RESP_ERR_INVALID_PARAMETER);
        }
        for (i, s) in self.scanouts.iter().enumerate() {
            if r.scanouts & (1 << i) == 0 {
                continue;
            }
            if let Some(d) = rect.intersect(&s.rect) {
                let dirty = Rect::new(d.x - s.rect.x, d.y - s.rect.y, d.width, d.height);
                self.backend.update(i as u32, &Self::frame_of(r, s.rect), dirty);
            }
        }
        Ok(())
    }

    fn transfer(&mut self, cmd: &[u8], ram: &dyn GuestRam) -> Result<(), u32> {
        let rect = Rect::parse(&cmd[HDR_LEN..]);
        let offset = le64(cmd, HDR_LEN + 16);
        let id = le32(cmd, HDR_LEN + 24);
        let r = self.with_backing(id)?;
        if !rect.within(r.width, r.height) {
            return Err(RESP_ERR_INVALID_PARAMETER);
        }
        let stride = u64::from(r.stride());
        let backing = r.backing.as_ref().unwrap();
        // Like QEMU: whole rows copied in one go if the
        // rectangle covers the full width, otherwise row by row
        // (source at offset + stride * row).
        if rect.x == 0 && rect.width == r.width {
            let dst = (u64::from(rect.y) * stride) as usize;
            let len = (stride * u64::from(rect.height)) as usize;
            read_backing(ram, backing, offset, &mut r.data[dst..dst + len]);
        } else {
            let row = (rect.width * 4) as usize;
            for h in 0..u64::from(rect.height) {
                let dst = ((u64::from(rect.y) + h) * stride + u64::from(rect.x) * 4) as usize;
                read_backing(ram, backing, offset + stride * h, &mut r.data[dst..dst + row]);
            }
        }
        Ok(())
    }

    fn attach_backing(&mut self, c: &DescChain, cmd: &[u8], ram: &dyn GuestRam) -> Result<(), u32> {
        let (id, n) = (le32(cmd, HDR_LEN), le32(cmd, HDR_LEN + 4));
        let slot = match (self.resources.get_mut(&id), self.res3d.get_mut(&id)) {
            (Some(r), _) => &mut r.backing,
            (_, Some(r)) => &mut r.backing,
            _ => return Err(RESP_ERR_INVALID_RESOURCE_ID),
        };
        if slot.is_some() || n > MAX_BACKING_ENTRIES {
            return Err(RESP_ERR_UNSPEC);
        }
        let mut ents = vec![0u8; 16 * n as usize];
        if c.read(ram, 32, &mut ents).map_err(|_| RESP_ERR_UNSPEC)? != ents.len() {
            return Err(RESP_ERR_UNSPEC);
        }
        let mut backing = Vec::with_capacity(n as usize);
        for e in ents.chunks(16) {
            let (addr, len) = (le64(e, 0), le32(e, 8));
            // Like dma_memory_map: every entry must lie entirely in RAM.
            let mut b = [0u8; 1];
            let last = addr.checked_add(u64::from(len).saturating_sub(1)).ok_or(RESP_ERR_UNSPEC)?;
            if len > 0 && (ram.read(addr, &mut b).is_err() || ram.read(last, &mut b).is_err()) {
                return Err(RESP_ERR_UNSPEC);
            }
            backing.push((addr, len));
        }
        *slot = Some(backing);
        Ok(())
    }

    fn detach_backing(&mut self, cmd: &[u8]) -> Result<(), u32> {
        let id = le32(cmd, HDR_LEN);
        if let Some(r) = self.res3d.get_mut(&id) {
            if r.backing.take().is_none() {
                return Err(RESP_ERR_UNSPEC);
            }
            return Ok(());
        }
        self.with_backing(id)?.backing = None;
        Ok(())
    }

    fn renderer(&mut self) -> Result<&mut Box<dyn Renderer3d>, u32> {
        self.renderer.as_mut().ok_or(RESP_ERR_UNSPEC)
    }

    fn capset_info(&self, cmd: &[u8]) -> Result<Vec<u8>, u32> {
        let index = le32(cmd, HDR_LEN) as usize;
        let caps = self.capsets();
        let c = caps.get(index).ok_or(RESP_ERR_INVALID_PARAMETER)?;
        let mut r = vec![0u8; HDR_LEN + 16];
        r[0..4].copy_from_slice(&RESP_OK_CAPSET_INFO.to_le_bytes());
        r[HDR_LEN..HDR_LEN + 4].copy_from_slice(&c.id.to_le_bytes());
        r[HDR_LEN + 4..HDR_LEN + 8].copy_from_slice(&c.max_version.to_le_bytes());
        r[HDR_LEN + 8..HDR_LEN + 12].copy_from_slice(&(c.data.len() as u32).to_le_bytes());
        Ok(r)
    }

    fn capset(&self, cmd: &[u8]) -> Result<Vec<u8>, u32> {
        let (id, version) = (le32(cmd, HDR_LEN), le32(cmd, HDR_LEN + 4));
        let caps = self.capsets();
        let c =
            caps.iter().find(|c| c.id == id && version <= c.max_version).ok_or(RESP_ERR_INVALID_PARAMETER)?;
        let mut r = vec![0u8; HDR_LEN];
        r[0..4].copy_from_slice(&RESP_OK_CAPSET.to_le_bytes());
        r.extend_from_slice(&c.data);
        Ok(r)
    }

    fn ctx_create(&mut self, cmd: &[u8]) -> Result<(), u32> {
        let ctx = le32(cmd, 16);
        let (nlen, context_init) = (le32(cmd, HDR_LEN) as usize, le32(cmd, HDR_LEN + 4));
        let name = &cmd[HDR_LEN + 8..HDR_LEN + 8 + nlen.min(64)];
        if ctx == 0 || self.contexts.contains(&ctx) {
            return Err(RESP_ERR_INVALID_CONTEXT_ID);
        }
        self.renderer()?.context_create(ctx, context_init, name)?;
        self.contexts.insert(ctx);
        Ok(())
    }

    fn ctx_of(&self, cmd: &[u8]) -> Result<u32, u32> {
        let ctx = le32(cmd, 16);
        if self.contexts.contains(&ctx) { Ok(ctx) } else { Err(RESP_ERR_INVALID_CONTEXT_ID) }
    }

    fn ctx_destroy(&mut self, cmd: &[u8]) -> Result<(), u32> {
        let ctx = self.ctx_of(cmd)?;
        self.contexts.remove(&ctx);
        self.renderer()?.context_destroy(ctx);
        Ok(())
    }

    fn ctx_resource(&mut self, cmd: &[u8], attach: bool) -> Result<(), u32> {
        let ctx = self.ctx_of(cmd)?;
        let id = le32(cmd, HDR_LEN);
        if !self.res3d.contains_key(&id) {
            return Err(RESP_ERR_INVALID_RESOURCE_ID);
        }
        let rd = self.renderer()?;
        if attach {
            rd.context_attach(ctx, id);
        } else {
            rd.context_detach(ctx, id);
        }
        Ok(())
    }

    fn create_3d(&mut self, cmd: &[u8]) -> Result<(), u32> {
        let w = |k: usize| le32(cmd, HDR_LEN + 4 * k);
        let id = w(0);
        let args = Create3d {
            target: w(1),
            format: w(2),
            bind: w(3),
            width: w(4),
            height: w(5),
            depth: w(6),
            array_size: w(7),
            last_level: w(8),
            nr_samples: w(9),
            flags: w(10),
        };
        if self.id_used(id) {
            return Err(RESP_ERR_INVALID_RESOURCE_ID);
        }
        let (max, used) = (self.config.max_hostmem, self.hostmem);
        let size = self.renderer()?.resource_create(id, &args)?;
        if size.saturating_add(used) >= max {
            self.renderer()?.resource_destroy(id);
            return Err(RESP_ERR_OUT_OF_MEMORY);
        }
        self.hostmem += size;
        self.res3d.insert(id, Res3d { args, backing: None, scanouts: 0, hostmem: size });
        Ok(())
    }

    fn transfer_3d(&mut self, cmd: &[u8], ram: &mut dyn GuestRam, to_host: bool) -> Result<(), u32> {
        let ctx = le32(cmd, 16);
        let w = |k: usize| le32(cmd, HDR_LEN + 4 * k);
        let t = Transfer3d {
            bx: Box3d { x: w(0), y: w(1), z: w(2), w: w(3), h: w(4), d: w(5) },
            offset: le64(cmd, HDR_LEN + 24),
            level: w(9),
            stride: w(10),
            layer_stride: w(11),
        };
        let id = w(8);
        let r = self.res3d.get(&id).ok_or(RESP_ERR_INVALID_RESOURCE_ID)?;
        let ents = r.backing.clone().ok_or(RESP_ERR_UNSPEC)?;
        let rd = self.renderer.as_mut().ok_or(RESP_ERR_UNSPEC)?;
        let mut backing = Backing::new(ram, &ents);
        if to_host {
            rd.transfer_to_host(ctx, id, &t, &mut backing)
        } else {
            rd.transfer_from_host(ctx, id, &t, &mut backing)
        }
    }

    fn submit_3d(&mut self, cmd: &[u8]) -> Result<(), u32> {
        let ctx = self.ctx_of(cmd)?;
        let size = le32(cmd, HDR_LEN) as usize;
        let body = cmd.get(HDR_LEN + 8..HDR_LEN + 8 + size).ok_or(RESP_ERR_INVALID_PARAMETER)?;
        self.renderer()?.submit(ctx, body)
    }

    /// Executes a command of the control queue; returns the response.
    fn command(&mut self, c: &DescChain, ram: &mut dyn GuestRam) -> Vec<u8> {
        let long = c.readable_len() > MAX_COMMAND;
        let cmd = if long {
            // Only the header (for the fence): the guest's length is not an allocation.
            let mut h = vec![0u8; HDR_LEN];
            let n = c.read(ram, 0, &mut h).unwrap_or(0);
            h.truncate(n);
            h
        } else {
            c.read_to_vec(ram, 0).unwrap_or_default()
        };
        let mut hdr = [0u8; HDR_LEN];
        let n = cmd.len().min(HDR_LEN);
        hdr[..n].copy_from_slice(&cmd[..n]);
        let ty = le32(&hdr, 0);
        let result = if long {
            Err(RESP_ERR_OUT_OF_MEMORY)
        } else if cmd.len() < HDR_LEN {
            Err(RESP_ERR_INVALID_PARAMETER)
        } else {
            self.dispatch(ty, c, &cmd, ram)
        };
        let mut resp = match result {
            Ok(Some(r)) => r,
            Ok(None) => RESP_OK_NODATA.to_le_bytes().into_iter().chain([0; HDR_LEN - 4]).collect(),
            Err(e) => e.to_le_bytes().into_iter().chain([0; HDR_LEN - 4]).collect(),
        };
        if le32(&hdr, 4) & FLAG_FENCE != 0 {
            let flags = le32(&resp, 4) | FLAG_FENCE;
            resp[4..8].copy_from_slice(&flags.to_le_bytes());
            resp[8..20].copy_from_slice(&hdr[8..20]); // fence_id, ctx_id
        }
        resp
    }

    fn dispatch(
        &mut self,
        ty: u32,
        c: &DescChain,
        cmd: &[u8],
        ram: &mut dyn GuestRam,
    ) -> Result<Option<Vec<u8>>, u32> {
        let virgl = self.config.virgl;
        // Length of every command (struct virtio_gpu_*).
        let need = match ty {
            CMD_GET_CAPSET_INFO | CMD_GET_CAPSET if virgl => HDR_LEN + 8,
            CMD_CTX_CREATE if virgl => HDR_LEN + 72,
            CMD_CTX_ATTACH_RESOURCE | CMD_CTX_DETACH_RESOURCE if virgl => HDR_LEN + 8,
            CMD_RESOURCE_CREATE_3D if virgl => HDR_LEN + 48,
            CMD_TRANSFER_TO_HOST_3D | CMD_TRANSFER_FROM_HOST_3D if virgl => HDR_LEN + 48,
            CMD_SUBMIT_3D if virgl => HDR_LEN + 8,
            CMD_GET_DISPLAY_INFO => HDR_LEN,
            CMD_GET_EDID => HDR_LEN + 8,
            CMD_RESOURCE_CREATE_2D => HDR_LEN + 16,
            CMD_RESOURCE_UNREF | CMD_RESOURCE_DETACH_BACKING => HDR_LEN + 8,
            CMD_SET_SCANOUT | CMD_RESOURCE_FLUSH => HDR_LEN + 24,
            CMD_TRANSFER_TO_HOST_2D => HDR_LEN + 32,
            CMD_RESOURCE_ATTACH_BACKING => HDR_LEN + 8,
            _ => HDR_LEN,
        };
        if cmd.len() < need {
            return Err(RESP_ERR_INVALID_PARAMETER);
        }
        match ty {
            CMD_GET_DISPLAY_INFO => Ok(Some(self.display_info())),
            CMD_GET_EDID if self.config.edid => self.get_edid(cmd).map(Some),
            CMD_RESOURCE_CREATE_2D => self.create_2d(cmd).map(|_| None),
            CMD_RESOURCE_UNREF => self.unref(cmd).map(|_| None),
            CMD_SET_SCANOUT => self.set_scanout(cmd).map(|_| None),
            CMD_RESOURCE_FLUSH => self.flush(cmd).map(|_| None),
            CMD_TRANSFER_TO_HOST_2D => self.transfer(cmd, ram).map(|_| None),
            CMD_RESOURCE_ATTACH_BACKING => self.attach_backing(c, cmd, ram).map(|_| None),
            CMD_RESOURCE_DETACH_BACKING => self.detach_backing(cmd).map(|_| None),
            CMD_GET_CAPSET_INFO if virgl => self.capset_info(cmd).map(Some),
            CMD_GET_CAPSET if virgl => self.capset(cmd).map(Some),
            CMD_CTX_CREATE if virgl => self.ctx_create(cmd).map(|_| None),
            CMD_CTX_DESTROY if virgl => self.ctx_destroy(cmd).map(|_| None),
            CMD_CTX_ATTACH_RESOURCE if virgl => self.ctx_resource(cmd, true).map(|_| None),
            CMD_CTX_DETACH_RESOURCE if virgl => self.ctx_resource(cmd, false).map(|_| None),
            CMD_RESOURCE_CREATE_3D if virgl => self.create_3d(cmd).map(|_| None),
            CMD_TRANSFER_TO_HOST_3D if virgl => self.transfer_3d(cmd, ram, true).map(|_| None),
            CMD_TRANSFER_FROM_HOST_3D if virgl => self.transfer_3d(cmd, ram, false).map(|_| None),
            CMD_SUBMIT_3D if virgl => self.submit_3d(cmd).map(|_| None),
            CMD_RESOURCE_CREATE_BLOB | CMD_SET_SCANOUT_BLOB => Err(RESP_ERR_INVALID_PARAMETER),
            // GET_EDID without the feature, capset, 3D, UUID: like QEMU's
            // default.
            _ => Err(RESP_ERR_UNSPEC),
        }
    }

    fn cursor_command(&mut self, cmd: &[u8]) {
        if cmd.len() < 56 {
            return;
        }
        let ty = le32(cmd, 0);
        let (scanout, x, y) = (le32(cmd, HDR_LEN), le32(cmd, HDR_LEN + 4), le32(cmd, HDR_LEN + 8));
        let (id, hot_x, hot_y) = (le32(cmd, HDR_LEN + 16), le32(cmd, HDR_LEN + 20), le32(cmd, HDR_LEN + 24));
        let Some(s) = self.scanouts.get_mut(scanout as usize) else { return };
        if ty == CMD_MOVE_CURSOR {
            s.cursor.x = x;
            s.cursor.y = y;
        } else {
            s.cursor =
                Cursor { resource_id: id, x, y, hot_x, hot_y, image: core::mem::take(&mut s.cursor.image) };
            if id > 0
                && let Some(r) = self.resources.get(&id)
                && (r.width, r.height) == (CURSOR_SIZE, CURSOR_SIZE)
            {
                s.cursor.image = r.data.clone();
            }
        }
        let c = s.cursor.clone();
        self.backend.cursor(scanout, &c);
    }
}

/// Copies from the backing (entries in order, seen as contiguous space)
/// starting at `offset`; what the backing doesn't cover stays as it is, like
/// QEMU's `iov_to_buf`.
fn read_backing(ram: &dyn GuestRam, backing: &[(u64, u32)], mut offset: u64, out: &mut [u8]) {
    let mut done = 0usize;
    for &(addr, len) in backing {
        if done == out.len() {
            break;
        }
        let len = u64::from(len);
        if offset >= len {
            offset -= len;
            continue;
        }
        let n = ((len - offset) as usize).min(out.len() - done);
        // The entries were checked at ATTACH: RAM doesn't shrink.
        let _ = ram.read(addr + offset, &mut out[done..done + n]);
        done += n;
        offset = 0;
    }
}

impl VirtioDevice for VirtioGpu {
    fn device_id(&self) -> u32 {
        ID_GPU
    }

    fn features(&self) -> u64 {
        let mut f = if self.config.edid { F_EDID } else { 0 };
        if self.config.virgl {
            f |= F_VIRGL;
        }
        f
    }

    fn queue_max_sizes(&self) -> &[u16] {
        &self.queue_sizes
    }

    fn read_config(&self, offset: u64, data: &mut [u8]) {
        read_config_bytes(&self.config_bytes(), offset, data);
    }

    fn write_config(&mut self, offset: u64, data: &[u8]) {
        // events_clear (offset 4) clears the bits of events_read.
        let mut v = [0u8; 4];
        for (i, &b) in data.iter().enumerate() {
            if let Some(k) = (offset + i as u64).checked_sub(4).filter(|&k| k < 4) {
                v[k as usize] = b;
            }
        }
        self.events_read &= !u32::from_le_bytes(v);
    }

    fn reset(&mut self) {
        let ids: Vec<u32> = self.resources.keys().chain(self.res3d.keys()).copied().collect();
        for id in ids {
            self.destroy(id);
        }
        self.contexts.clear();
        if let Some(rd) = self.renderer.as_mut() {
            rd.reset();
        }
        for s in &mut self.scanouts {
            s.cursor = Cursor::default();
        }
        self.display_changed = false;
    }

    fn service(&mut self, ctx: &mut ServiceCtx<'_>) -> Result<(), QueueError> {
        if core::mem::take(&mut self.display_changed) {
            ctx.config_changed();
        }
        let (queues, ram) = (&mut *ctx.queues, &mut *ctx.ram);
        let q = &mut queues[CTRLQ];
        while let Some(c) = q.pop(ram)? {
            let resp = self.command(&c, ram);
            let n = c.write(ram, 0, &resp)?;
            q.push_used(ram, c.head, n as u32)?;
        }
        let q = &mut queues[CURSORQ];
        while let Some(c) = q.pop(ram)? {
            let mut cmd = [0u8; 56];
            let n = c.read(ram, 0, &mut cmd)?;
            self.cursor_command(&cmd[..n]);
            q.push_used(ram, c.head, 0)?;
        }
        Ok(())
    }

    /// Resources (block-compressed pixels, backing, scanouts showing them),
    /// scanouts (requested resolution, resource and rectangle, cursor), events.
    /// The display backend is a link: it isn't saved, and at
    /// restore it receives the image and cursor of every scanout again.
    fn save_state(&self, w: &mut vetro_snapshot::Writer) {
        w.len_of(self.scanouts.len());
        w.seq(&self.resources, |w, (&id, r)| {
            w.u32(id);
            w.u32(r.width);
            w.u32(r.height);
            w.u32(r.format as u32);
            vetro_snapshot::compress(w, &r.data);
            w.opt(r.backing.as_ref(), |w, b| {
                w.seq(b, |w, &(addr, len)| {
                    w.u64(addr);
                    w.u32(len);
                })
            });
            w.u32(r.scanouts);
        });
        // 3D only with virgl (the configuration is part of the snapshot key):
        // 2D-only snapshots keep their format.
        if self.config.virgl {
            w.seq(&self.res3d, |w, (&id, r)| {
                w.u32(id);
                let a = &r.args;
                for v in [
                    a.target,
                    a.format,
                    a.bind,
                    a.width,
                    a.height,
                    a.depth,
                    a.array_size,
                    a.last_level,
                    a.nr_samples,
                    a.flags,
                ] {
                    w.u32(v);
                }
                w.opt(r.backing.as_ref(), |w, b| {
                    w.seq(b, |w, &(addr, len)| {
                        w.u64(addr);
                        w.u32(len);
                    })
                });
                w.u32(r.scanouts);
                w.u64(r.hostmem);
            });
            w.seq(&self.contexts, |w, &c| w.u32(c));
        }
        w.u64(self.hostmem);
        for s in &self.scanouts {
            w.u32(s.req_width);
            w.u32(s.req_height);
            w.u32(s.resource_id);
            for v in [s.rect.x, s.rect.y, s.rect.width, s.rect.height] {
                w.u32(v);
            }
            let c = &s.cursor;
            for v in [c.resource_id, c.x, c.y, c.hot_x, c.hot_y] {
                w.u32(v);
            }
            w.bytes(&c.image);
        }
        w.u32(self.events_read);
        w.bool(self.display_changed);
        if self.config.virgl {
            w.opt(self.renderer.as_ref(), |w, rd| rd.save_state(w));
        }
    }

    fn restore_state(&mut self, r: &mut vetro_snapshot::Reader<'_>) -> vetro_snapshot::Result<()> {
        self.restore_from(r)
    }

    /// The resources' contents and the renderer's read from the source as
    /// they come (ADR 0088 step 3).
    fn restore_state_pulled(
        &mut self,
        r: &mut vetro_snapshot::PullReader<'_>,
        _len: u64,
    ) -> vetro_snapshot::Result<()> {
        self.restore_from(r)
    }
}

/// What the GPU's state is restored from: a whole buffer or a pulled source,
/// each giving the renderer its own kind (the renderer's state is the last
/// part of the device's).
trait RendererInput: vetro_snapshot::Input {
    fn restore_renderer(&mut self, rd: &mut dyn Renderer3d) -> vetro_snapshot::Result<()>;
}

impl RendererInput for vetro_snapshot::Reader<'_> {
    fn restore_renderer(&mut self, rd: &mut dyn Renderer3d) -> vetro_snapshot::Result<()> {
        rd.restore_state(self)
    }
}

impl RendererInput for vetro_snapshot::PullReader<'_> {
    fn restore_renderer(&mut self, rd: &mut dyn Renderer3d) -> vetro_snapshot::Result<()> {
        let len = self.remaining();
        rd.restore_state_pulled(self, len)
    }
}

impl VirtioGpu {
    fn restore_from<I: RendererInput>(&mut self, r: &mut I) -> vetro_snapshot::Result<()> {
        use vetro_snapshot::Error;
        r.expect_u64("GPU scanouts", self.scanouts.len() as u64)?;
        let n = r.len_of(20)?;
        let mut resources = BTreeMap::new();
        for _ in 0..n {
            let id = r.u32()?;
            let (width, height) = (r.u32()?, r.u32()?);
            let format =
                PixelFormat::from_virtio(r.u32()?).ok_or_else(|| Error::invalid("resource format"))?;
            let data = r.decompress()?;
            if id == 0 || data.len() as u64 != u64::from(width) * 4 * u64::from(height) {
                return Err(Error::invalid(format!("GPU resource {id}")));
            }
            let backing = r.opt(|r| r.seq(12, |r| Ok((r.u64()?, r.u32()?))))?;
            let scanouts = r.u32()?;
            resources.insert(id, Resource { width, height, format, data, backing, scanouts });
        }
        self.resources = resources;
        self.res3d.clear();
        self.contexts.clear();
        if self.config.virgl {
            let n = r.len_of(4 * 11 + 1 + 4 + 8)?;
            for _ in 0..n {
                let id = r.u32()?;
                let mut v = [0u32; 10];
                for x in &mut v {
                    *x = r.u32()?;
                }
                let args = Create3d {
                    target: v[0],
                    format: v[1],
                    bind: v[2],
                    width: v[3],
                    height: v[4],
                    depth: v[5],
                    array_size: v[6],
                    last_level: v[7],
                    nr_samples: v[8],
                    flags: v[9],
                };
                let backing = r.opt(|r| r.seq(12, |r| Ok((r.u64()?, r.u32()?))))?;
                let (scanouts, hostmem) = (r.u32()?, r.u64()?);
                if id == 0 || self.resources.contains_key(&id) {
                    return Err(Error::invalid(format!("GPU 3D resource {id}")));
                }
                self.res3d.insert(id, Res3d { args, backing, scanouts, hostmem });
            }
            let n = r.len_of(4)?;
            for _ in 0..n {
                self.contexts.insert(r.u32()?);
            }
        }
        self.hostmem = r.u64()?;
        for s in &mut self.scanouts {
            s.req_width = r.u32()?;
            s.req_height = r.u32()?;
            s.resource_id = r.u32()?;
            s.rect = Rect::new(r.u32()?, r.u32()?, r.u32()?, r.u32()?);
            if s.resource_id != 0 {
                let ok = match (self.resources.get(&s.resource_id), self.res3d.get(&s.resource_id)) {
                    (Some(res), _) => s.rect.within(res.width, res.height),
                    (_, Some(res)) => s.rect.within(res.args.width, res.args.height),
                    _ => false,
                };
                if !ok {
                    return Err(Error::invalid(format!("scanout on resource {}", s.resource_id)));
                }
            }
            s.cursor = Cursor {
                resource_id: r.u32()?,
                x: r.u32()?,
                y: r.u32()?,
                hot_x: r.u32()?,
                hot_y: r.u32()?,
                image: r.vec()?,
            };
        }
        self.events_read = r.u32()?;
        self.display_changed = r.bool()?;
        if self.config.virgl {
            let present = r.bool()?;
            match (present, self.renderer.as_mut()) {
                (true, Some(rd)) => r.restore_renderer(rd.as_mut())?,
                (false, _) => {}
                (true, None) => {
                    return Err(Error::invalid("GPU snapshot with a 3D renderer, none installed"));
                }
            }
        }
        // The attached display shows the restored state.
        for (i, s) in self.scanouts.iter().enumerate() {
            let full = Rect::new(0, 0, s.rect.width, s.rect.height);
            match self.resources.get(&s.resource_id) {
                Some(res) => {
                    self.backend.update(i as u32, &Self::frame_of(res, s.rect), full);
                }
                None if self.res3d.contains_key(&s.resource_id) => {
                    // The renderer presents the restored contents now: the
                    // guest may not flush again until something changes.
                    if let Some(rd) = self.renderer.as_mut() {
                        rd.flush(i as u32, s.resource_id, full);
                    }
                    self.backend.update_3d(i as u32, s.rect.width, s.rect.height, full);
                }
                None => self.backend.disable(i as u32),
            }
            if s.cursor != Cursor::default() {
                self.backend.cursor(i as u32, &s.cursor);
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests;
#[cfg(test)]
mod tests3d;
