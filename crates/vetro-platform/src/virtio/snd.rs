//! virtio-snd (OASIS virtio v1.2, §5.14): single stereo PCM playback stream
//! with deterministic guest-clock pacing.
//!
//! Linux's `virtio_snd.ko` (present in Cuttlefish's `vendor_dlkm`) probes this
//! device as ALSA card 0, device 0 (`/dev/snd/pcmC0D0p`), which Android's
//! `tinyalsa` primary audio HAL opens when
//! `androidboot.audio.tinyalsa.ignore_output=false`.
//!
//! Structure:
//! - Config space: `jacks = 0`, `streams = 1` (output), `chmaps = 1` (FL, FR).
//! - Four virtqueues: `0 = controlq`, `1 = eventq`, `2 = txq`, `3 = rxq`.
//! - Playback buffers submitted on `txq` are forwarded immediately to the
//!   [`AudioBackend`] sink, while their used-ring completions are paced by
//!   guest time (`now_ns`, updated from `CNTPCT`) according to each period's
//!   exact sample duration. This keeps execution and snapshots deterministic
//!   while preventing AudioFlinger from draining faster than guest time.
//! - On `PCM_STOP` or `PCM_RELEASE` all pending `txq` buffers are flushed at
//!   once so ALSA never stalls waiting for in-flight periods.

use core::any::Any;
use std::collections::VecDeque;

use super::*;

// ---- Virtqueue indices (§5.14.2) -------------------------------------------

const VQ_CONTROL: usize = 0;
const VQ_EVENT: usize = 1;
const VQ_TX: usize = 2;
const VQ_RX: usize = 3;

// ---- Request & status codes (§5.14.6) --------------------------------------

pub const R_JACK_INFO: u32 = 0x0001;
pub const R_JACK_REMAP: u32 = 0x0002;
pub const R_PCM_INFO: u32 = 0x0100;
/// The largest item size a query may ask for: the guest states it (Linux
/// asks for the size of the structure, 32 or 24 bytes), and the answer was
/// allocated at that size, up to 4 GiB (found by fuzzing, ADR 0100).
pub const MAX_INFO_SIZE: usize = 4096;
pub const R_PCM_SET_PARAMS: u32 = 0x0101;
pub const R_PCM_PREPARE: u32 = 0x0102;
pub const R_PCM_RELEASE: u32 = 0x0103;
pub const R_PCM_START: u32 = 0x0104;
pub const R_PCM_STOP: u32 = 0x0105;
pub const R_CHMAP_INFO: u32 = 0x0200;

pub const S_OK: u32 = 0x8000;
pub const S_BAD_MSG: u32 = 0x8001;
pub const S_NOT_SUPP: u32 = 0x8002;
pub const S_IO_ERR: u32 = 0x8003;

pub const D_OUTPUT: u8 = 0;
pub const D_INPUT: u8 = 1;

// ---- Sample formats & rates (linux/virtio_snd.h) ---------------------------

pub const FMT_S8: u8 = 3;
pub const FMT_U8: u8 = 4;
pub const FMT_S16: u8 = 5;
pub const FMT_S32: u8 = 17;
pub const FMT_FLOAT: u8 = 19;

pub const RATE_8000: u8 = 1;
pub const RATE_11025: u8 = 2;
pub const RATE_16000: u8 = 3;
pub const RATE_22050: u8 = 4;
pub const RATE_32000: u8 = 5;
pub const RATE_44100: u8 = 6;
pub const RATE_48000: u8 = 7;

const SUPPORTED_FORMATS: u64 = (1 << FMT_S16) | (1 << FMT_S32) | (1 << FMT_FLOAT);
const SUPPORTED_RATES: u64 = (1 << RATE_8000)
    | (1 << RATE_11025)
    | (1 << RATE_16000)
    | (1 << RATE_22050)
    | (1 << RATE_32000)
    | (1 << RATE_44100)
    | (1 << RATE_48000);

const CHMAP_FL: u8 = 3;
const CHMAP_FR: u8 = 4;

/// Maximum PCM payload accepted in one `txq` descriptor chain (1 MiB).
const MAX_TX_BYTES: usize = 1 << 20;

/// Supported PCM sample formats.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PcmFormat {
    S16,
    S32,
    Float,
}

impl PcmFormat {
    pub fn from_virtio(code: u8) -> Option<Self> {
        match code {
            FMT_S16 => Some(Self::S16),
            FMT_S32 => Some(Self::S32),
            FMT_FLOAT => Some(Self::Float),
            _ => None,
        }
    }

    pub fn to_virtio(self) -> u8 {
        match self {
            Self::S16 => FMT_S16,
            Self::S32 => FMT_S32,
            Self::Float => FMT_FLOAT,
        }
    }

    pub fn bytes_per_sample(self) -> usize {
        match self {
            Self::S16 => 2,
            Self::S32 | Self::Float => 4,
        }
    }
}

/// Converts a virtio-snd rate enum to Hz.
pub fn rate_hz(code: u8) -> Option<u32> {
    match code {
        RATE_8000 => Some(8_000),
        RATE_11025 => Some(11_025),
        RATE_16000 => Some(16_000),
        RATE_22050 => Some(22_050),
        RATE_32000 => Some(32_000),
        RATE_44100 => Some(44_100),
        RATE_48000 => Some(48_000),
        _ => None,
    }
}

// ---- Audio backend ---------------------------------------------------------

/// Sink receiving guest PCM playback data.
pub trait AudioBackend: Any {
    /// Called when the guest submits a PCM playback buffer on stream 0.
    fn pcm_write(&mut self, sample_rate: u32, channels: u8, format: PcmFormat, bytes: &[u8]);
    /// Transient host buffer: no state saved by default.
    fn save_state(&self, _w: &mut vetro_snapshot::Writer) {}
    fn restore_state(&mut self, _r: &mut vetro_snapshot::Reader<'_>) -> vetro_snapshot::Result<()> {
        Ok(())
    }
}

/// Bounded in-memory stereo `f32` ring buffer (interleaved L, R in `[-1, 1]`).
///
/// Drops the oldest frames if the host does not drain (e.g. muted tab or
/// headless test), keeping memory bounded to at most `max_frames` stereo frames.
#[derive(Clone, Debug)]
pub struct RingAudio {
    samples: VecDeque<f32>,
    max_samples: usize,
    sample_rate: u32,
    pub total_frames: u64,
    pub dropped_frames: u64,
}

impl Default for RingAudio {
    fn default() -> Self {
        Self::new()
    }
}

impl RingAudio {
    /// Default capacity: 1 second of 48 kHz stereo (96,000 `f32` samples = 384 KiB).
    pub fn new() -> Self {
        Self::with_capacity_frames(48_000)
    }

    pub fn with_capacity_frames(max_frames: usize) -> Self {
        let max_samples = max_frames.max(256) * 2;
        Self {
            samples: VecDeque::new(),
            max_samples,
            sample_rate: 48_000,
            total_frames: 0,
            dropped_frames: 0,
        }
    }

    /// Sample rate of the most recent guest audio write (Hz).
    pub fn sample_rate(&self) -> u32 {
        self.sample_rate
    }

    /// Interleaved stereo `f32` samples currently queued.
    pub fn pending_samples(&self) -> usize {
        self.samples.len()
    }

    /// Drains up to `out.len()` (rounded down to an even stereo count) samples
    /// into `out`, returning `(samples_written, sample_rate)`.
    pub fn take(&mut self, out: &mut [f32]) -> (usize, u32) {
        let max = out.len() & !1;
        let n = (self.samples.len() & !1).min(max);
        for dst in out.iter_mut().take(n) {
            *dst = self.samples.pop_front().unwrap_or(0.0);
        }
        (n, self.sample_rate)
    }

    fn push_frame(&mut self, l: f32, r: f32) {
        if self.samples.len() + 2 > self.max_samples {
            let drop = (self.samples.len() + 2 - self.max_samples + 1) & !1;
            let actual = drop.min(self.samples.len());
            self.samples.drain(..actual);
            self.dropped_frames += (actual / 2) as u64;
        }
        self.samples.push_back(l.clamp(-1.0, 1.0));
        self.samples.push_back(r.clamp(-1.0, 1.0));
        self.total_frames += 1;
    }
}

impl AudioBackend for RingAudio {
    fn pcm_write(&mut self, sample_rate: u32, channels: u8, format: PcmFormat, bytes: &[u8]) {
        if sample_rate != self.sample_rate {
            self.samples.clear();
            self.sample_rate = sample_rate;
        }
        let ch = usize::from(channels.clamp(1, 2));
        let bps = format.bytes_per_sample();
        let frame_bytes = ch * bps;
        if frame_bytes == 0 {
            return;
        }
        let frames = bytes.len() / frame_bytes;
        for f in 0..frames {
            let base = f * frame_bytes;
            let read_sample = |c: usize| -> f32 {
                let off = base + c * bps;
                match format {
                    PcmFormat::S16 => {
                        let v = i16::from_le_bytes([bytes[off], bytes[off + 1]]);
                        f32::from(v) / 32768.0
                    }
                    PcmFormat::S32 => {
                        let v =
                            i32::from_le_bytes([bytes[off], bytes[off + 1], bytes[off + 2], bytes[off + 3]]);
                        (v as f64 / 2_147_483_648.0) as f32
                    }
                    PcmFormat::Float => {
                        let v =
                            f32::from_le_bytes([bytes[off], bytes[off + 1], bytes[off + 2], bytes[off + 3]]);
                        if v.is_finite() { v } else { 0.0 }
                    }
                }
            };
            let l = read_sample(0);
            let r = if ch == 1 { l } else { read_sample(1) };
            self.push_frame(l, r);
        }
    }
}

// ---- Stream state & VirtioSnd device ---------------------------------------

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum StreamState {
    Idle = 0,
    ParamsSet = 1,
    Prepared = 2,
    Running = 3,
}

impl StreamState {
    fn from_u8(v: u8) -> Option<Self> {
        match v {
            0 => Some(Self::Idle),
            1 => Some(Self::ParamsSet),
            2 => Some(Self::Prepared),
            3 => Some(Self::Running),
            _ => None,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct PendingTx {
    head: u16,
    writable: Vec<Buf>,
    dur_ns: u64,
    complete_at_ns: u64,
    status: u32,
}

#[derive(Clone, Debug)]
struct PcmStream {
    state: StreamState,
    buffer_bytes: u32,
    period_bytes: u32,
    channels: u8,
    format: PcmFormat,
    rate_code: u8,
    sample_rate: u32,
    /// Guest-clock cursor (ns) at which the last queued TX period ends.
    cursor_ns: u64,
}

impl Default for PcmStream {
    fn default() -> Self {
        Self {
            state: StreamState::Idle,
            buffer_bytes: 0,
            period_bytes: 0,
            channels: 2,
            format: PcmFormat::S16,
            rate_code: RATE_48000,
            sample_rate: 48_000,
            cursor_ns: 0,
        }
    }
}

impl PcmStream {
    fn frame_bytes(&self) -> usize {
        usize::from(self.channels) * self.format.bytes_per_sample()
    }

    fn duration_ns(&self, payload_bytes: usize) -> u64 {
        let fb = self.frame_bytes();
        if fb == 0 || self.sample_rate == 0 {
            return 1_000_000;
        }
        let frames = (payload_bytes / fb) as u128;
        let ns = (frames * 1_000_000_000u128) / u128::from(self.sample_rate);
        // Never zero for non-empty buffers so deadlines strictly advance.
        (ns as u64).max(1)
    }
}

pub struct VirtioSnd {
    backend: Box<dyn AudioBackend>,
    queue_sizes: [u16; 4],
    stream: PcmStream,
    pending_tx: VecDeque<PendingTx>,
    now_ns: u64,
}

impl VirtioSnd {
    pub fn new(backend: Box<dyn AudioBackend>) -> Self {
        Self {
            backend,
            queue_sizes: [64, 16, 64, 16],
            stream: PcmStream::default(),
            pending_tx: VecDeque::new(),
            now_ns: 0,
        }
    }

    pub fn backend_mut(&mut self) -> &mut dyn AudioBackend {
        self.backend.as_mut()
    }

    pub fn backend_as_mut<T: AudioBackend>(&mut self) -> Option<&mut T> {
        let b: &mut dyn Any = self.backend.as_mut();
        b.downcast_mut()
    }

    /// Updates the guest clock (ns) used to pace TX completions.
    pub fn set_now_ns(&mut self, now_ns: u64) {
        self.now_ns = now_ns;
    }

    /// Earliest guest-clock deadline (ns) at which a pending TX buffer completes.
    pub fn next_deadline_ns(&self) -> Option<u64> {
        if self.stream.state != StreamState::Running {
            return None;
        }
        self.pending_tx.iter().map(|p| p.complete_at_ns).filter(|&t| t != u64::MAX).min()
    }

    fn config_bytes(&self) -> [u8; 12] {
        let mut c = [0u8; 12];
        // jacks = 0, streams = 1, chmaps = 1.
        c[0..4].copy_from_slice(&0u32.to_le_bytes());
        c[4..8].copy_from_slice(&1u32.to_le_bytes());
        c[8..12].copy_from_slice(&1u32.to_le_bytes());
        c
    }

    fn write_bufs(ram: &mut dyn GuestRam, bufs: &[Buf], data: &[u8]) -> Result<usize, RamError> {
        let mut written = 0usize;
        for b in bufs {
            if written >= data.len() {
                break;
            }
            let n = (data.len() - written).min(b.len as usize);
            if n > 0 {
                ram.write(b.addr, &data[written..written + n])?;
                written += n;
            }
        }
        Ok(written)
    }

    fn flush_pending_tx(&mut self, tx: &mut Virtqueue, ram: &mut dyn GuestRam) -> Result<(), QueueError> {
        while let Some(p) = self.pending_tx.pop_front() {
            let mut resp = [0u8; 8];
            resp[0..4].copy_from_slice(&p.status.to_le_bytes());
            resp[4..8].copy_from_slice(&0u32.to_le_bytes());
            let written = Self::write_bufs(ram, &p.writable, &resp)?;
            tx.push_used(ram, p.head, written as u32)?;
        }
        self.stream.cursor_ns = self.now_ns;
        Ok(())
    }

    fn complete_due_tx(&mut self, tx: &mut Virtqueue, ram: &mut dyn GuestRam) -> Result<(), QueueError> {
        if self.stream.state != StreamState::Running {
            return Ok(());
        }
        while let Some(front) = self.pending_tx.front() {
            if front.complete_at_ns > self.now_ns {
                break;
            }
            let p = self.pending_tx.pop_front().unwrap();
            let mut resp = [0u8; 8];
            resp[0..4].copy_from_slice(&p.status.to_le_bytes());
            // Latency bytes = remaining queued periods * period_bytes (approximate).
            let latency = (self.pending_tx.len() as u32).saturating_mul(self.stream.period_bytes);
            resp[4..8].copy_from_slice(&latency.to_le_bytes());
            let written = Self::write_bufs(ram, &p.writable, &resp)?;
            tx.push_used(ram, p.head, written as u32)?;
        }
        Ok(())
    }

    fn handle_control(
        &mut self,
        req: &[u8],
        tx: &mut Virtqueue,
        ram: &mut dyn GuestRam,
    ) -> Result<Vec<u8>, QueueError> {
        if req.len() < 4 {
            return Ok(S_BAD_MSG.to_le_bytes().to_vec());
        }
        let code = u32::from_le_bytes([req[0], req[1], req[2], req[3]]);
        match code {
            R_PCM_INFO => {
                if req.len() < 16 {
                    return Ok(S_BAD_MSG.to_le_bytes().to_vec());
                }
                let start_id = u32::from_le_bytes([req[4], req[5], req[6], req[7]]);
                let count = u32::from_le_bytes([req[8], req[9], req[10], req[11]]);
                let size = u32::from_le_bytes([req[12], req[13], req[14], req[15]]) as usize;
                if start_id != 0 || count != 1 || !(32..=MAX_INFO_SIZE).contains(&size) {
                    return Ok(S_BAD_MSG.to_le_bytes().to_vec());
                }
                let mut out = vec![0u8; 4 + size];
                out[0..4].copy_from_slice(&S_OK.to_le_bytes());
                let info = &mut out[4..36];
                info[0..4].copy_from_slice(&0u32.to_le_bytes()); // hda_fn_nid
                info[4..8].copy_from_slice(&0u32.to_le_bytes()); // features
                info[8..16].copy_from_slice(&SUPPORTED_FORMATS.to_le_bytes());
                info[16..24].copy_from_slice(&SUPPORTED_RATES.to_le_bytes());
                info[24] = D_OUTPUT;
                info[25] = 1; // channels_min
                info[26] = 2; // channels_max
                Ok(out)
            }
            R_CHMAP_INFO => {
                if req.len() < 16 {
                    return Ok(S_BAD_MSG.to_le_bytes().to_vec());
                }
                let start_id = u32::from_le_bytes([req[4], req[5], req[6], req[7]]);
                let count = u32::from_le_bytes([req[8], req[9], req[10], req[11]]);
                let size = u32::from_le_bytes([req[12], req[13], req[14], req[15]]) as usize;
                if start_id != 0 || count != 1 || !(24..=MAX_INFO_SIZE).contains(&size) {
                    return Ok(S_BAD_MSG.to_le_bytes().to_vec());
                }
                let mut out = vec![0u8; 4 + size];
                out[0..4].copy_from_slice(&S_OK.to_le_bytes());
                let info = &mut out[4..28];
                info[0..4].copy_from_slice(&0u32.to_le_bytes()); // hda_fn_nid
                info[4] = D_OUTPUT;
                info[5] = 2; // stereo
                info[6] = CHMAP_FL;
                info[7] = CHMAP_FR;
                Ok(out)
            }
            R_PCM_SET_PARAMS => {
                if req.len() < 24 {
                    return Ok(S_BAD_MSG.to_le_bytes().to_vec());
                }
                let stream_id = u32::from_le_bytes([req[4], req[5], req[6], req[7]]);
                let buffer_bytes = u32::from_le_bytes([req[8], req[9], req[10], req[11]]);
                let period_bytes = u32::from_le_bytes([req[12], req[13], req[14], req[15]]);
                let _features = u32::from_le_bytes([req[16], req[17], req[18], req[19]]);
                let channels = req[20];
                let format_code = req[21];
                let rate_code = req[22];
                if stream_id != 0
                    || !(1..=2).contains(&channels)
                    || period_bytes == 0
                    || buffer_bytes < period_bytes
                {
                    return Ok(S_BAD_MSG.to_le_bytes().to_vec());
                }
                let Some(format) = PcmFormat::from_virtio(format_code) else {
                    return Ok(S_NOT_SUPP.to_le_bytes().to_vec());
                };
                let Some(sample_rate) = rate_hz(rate_code) else {
                    return Ok(S_NOT_SUPP.to_le_bytes().to_vec());
                };
                self.stream = PcmStream {
                    state: StreamState::ParamsSet,
                    buffer_bytes,
                    period_bytes,
                    channels,
                    format,
                    rate_code,
                    sample_rate,
                    cursor_ns: self.now_ns,
                };
                Ok(S_OK.to_le_bytes().to_vec())
            }
            R_PCM_PREPARE => {
                if req.len() < 8 || u32::from_le_bytes([req[4], req[5], req[6], req[7]]) != 0 {
                    return Ok(S_BAD_MSG.to_le_bytes().to_vec());
                }
                if self.stream.state == StreamState::Idle {
                    return Ok(S_BAD_MSG.to_le_bytes().to_vec());
                }
                self.stream.state = StreamState::Prepared;
                self.stream.cursor_ns = self.now_ns;
                Ok(S_OK.to_le_bytes().to_vec())
            }
            R_PCM_START => {
                if req.len() < 8 || u32::from_le_bytes([req[4], req[5], req[6], req[7]]) != 0 {
                    return Ok(S_BAD_MSG.to_le_bytes().to_vec());
                }
                if self.stream.state != StreamState::Prepared && self.stream.state != StreamState::Running {
                    return Ok(S_BAD_MSG.to_le_bytes().to_vec());
                }
                self.stream.state = StreamState::Running;
                // Arm deadlines for any buffers pre-queued while PREPARED
                // (OASIS virtio 1.2 §5.14.6.8.1).
                let mut cursor = self.stream.cursor_ns.max(self.now_ns);
                for p in &mut self.pending_tx {
                    if p.complete_at_ns == u64::MAX {
                        cursor = cursor.saturating_add(p.dur_ns);
                        p.complete_at_ns = cursor;
                    } else {
                        cursor = cursor.max(p.complete_at_ns);
                    }
                }
                self.stream.cursor_ns = cursor;
                Ok(S_OK.to_le_bytes().to_vec())
            }
            R_PCM_STOP => {
                if req.len() < 8 || u32::from_le_bytes([req[4], req[5], req[6], req[7]]) != 0 {
                    return Ok(S_BAD_MSG.to_le_bytes().to_vec());
                }
                self.stream.state = StreamState::Prepared;
                self.flush_pending_tx(tx, ram)?;
                Ok(S_OK.to_le_bytes().to_vec())
            }
            R_PCM_RELEASE => {
                if req.len() < 8 || u32::from_le_bytes([req[4], req[5], req[6], req[7]]) != 0 {
                    return Ok(S_BAD_MSG.to_le_bytes().to_vec());
                }
                self.stream.state = StreamState::ParamsSet;
                self.flush_pending_tx(tx, ram)?;
                Ok(S_OK.to_le_bytes().to_vec())
            }
            R_JACK_INFO | R_JACK_REMAP => Ok(S_NOT_SUPP.to_le_bytes().to_vec()),
            _ => Ok(S_NOT_SUPP.to_le_bytes().to_vec()),
        }
    }
}

impl VirtioDevice for VirtioSnd {
    fn device_id(&self) -> u32 {
        ID_SND
    }

    fn features(&self) -> u64 {
        0
    }

    fn queue_max_sizes(&self) -> &[u16] {
        &self.queue_sizes
    }

    fn read_config(&self, offset: u64, data: &mut [u8]) {
        read_config_bytes(&self.config_bytes(), offset, data);
    }

    fn reset(&mut self) {
        self.stream = PcmStream::default();
        self.pending_tx.clear();
    }

    fn service(&mut self, ctx: &mut ServiceCtx<'_>) -> Result<(), QueueError> {
        let (queues, ram) = (&mut *ctx.queues, &mut *ctx.ram);
        let (ctrl_slice, rest) = queues.split_at_mut(VQ_TX);
        let ctrl = &mut ctrl_slice[VQ_CONTROL];
        let tx = &mut rest[0];

        // 1. Handle control requests (may flush txq on STOP/RELEASE).
        while let Some(c) = ctrl.pop(ram)? {
            let rlen = c.readable_len().min(4096) as usize;
            let mut req = vec![0u8; rlen];
            let n = c.read(ram, 0, &mut req)?;
            req.truncate(n);
            let resp = self.handle_control(&req, tx, ram)?;
            let w = c.write(ram, 0, &resp)?;
            ctrl.push_used(ram, c.head, w as u32)?;
        }

        // 2. Drain newly submitted PCM playback buffers on txq.
        while let Some(c) = tx.pop(ram)? {
            let rlen = c.readable_len() as usize;
            if rlen < 4 {
                let mut resp = [0u8; 8];
                resp[0..4].copy_from_slice(&S_BAD_MSG.to_le_bytes());
                let w = c.write(ram, 0, &resp)?;
                tx.push_used(ram, c.head, w as u32)?;
                continue;
            }
            let mut hdr = [0u8; 4];
            c.read(ram, 0, &mut hdr)?;
            let stream_id = u32::from_le_bytes(hdr);
            let payload_len = (rlen - 4).min(MAX_TX_BYTES);
            if stream_id != 0 {
                let mut resp = [0u8; 8];
                resp[0..4].copy_from_slice(&S_BAD_MSG.to_le_bytes());
                let w = c.write(ram, 0, &resp)?;
                tx.push_used(ram, c.head, w as u32)?;
                continue;
            }
            if payload_len > 0 {
                let mut pcm = vec![0u8; payload_len];
                let n = c.read(ram, 4, &mut pcm)?;
                pcm.truncate(n);
                self.backend.pcm_write(
                    self.stream.sample_rate,
                    self.stream.channels,
                    self.stream.format,
                    &pcm,
                );
            }
            match self.stream.state {
                StreamState::Running => {
                    let dur = self.stream.duration_ns(payload_len);
                    let start = self.stream.cursor_ns.max(self.now_ns);
                    let done = start.saturating_add(dur);
                    self.stream.cursor_ns = done;
                    self.pending_tx.push_back(PendingTx {
                        head: c.head,
                        writable: c.writable.clone(),
                        dur_ns: dur,
                        complete_at_ns: done,
                        status: S_OK,
                    });
                }
                StreamState::Prepared => {
                    // OASIS virtio 1.2 §5.14.6.8.1: buffers enqueued while PREPARED
                    // must wait until PCM_START (or PCM_RELEASE) before completion.
                    let dur = self.stream.duration_ns(payload_len);
                    self.pending_tx.push_back(PendingTx {
                        head: c.head,
                        writable: c.writable.clone(),
                        dur_ns: dur,
                        complete_at_ns: u64::MAX,
                        status: S_OK,
                    });
                }
                StreamState::Idle | StreamState::ParamsSet => {
                    let mut resp = [0u8; 8];
                    resp[0..4].copy_from_slice(&S_BAD_MSG.to_le_bytes());
                    let w = c.write(ram, 0, &resp)?;
                    tx.push_used(ram, c.head, w as u32)?;
                }
            }
        }

        // 3. Complete any TX periods whose guest-clock deadline has elapsed.
        self.complete_due_tx(tx, ram)?;

        // Note: VQ_EVENT (1) and VQ_RX (3) remain idle (no jacks, no input stream).
        let _ = VQ_EVENT;
        let _ = VQ_RX;
        Ok(())
    }

    fn save_state(&self, w: &mut vetro_snapshot::Writer) {
        w.u8(self.stream.state as u8);
        w.u32(self.stream.buffer_bytes);
        w.u32(self.stream.period_bytes);
        w.u8(self.stream.channels);
        w.u8(self.stream.format.to_virtio());
        w.u8(self.stream.rate_code);
        w.u64(self.stream.cursor_ns);
        w.u64(self.now_ns);
        w.seq(&self.pending_tx, |w, p| {
            w.u16(p.head);
            w.u64(p.dur_ns);
            w.u64(p.complete_at_ns);
            w.u32(p.status);
            w.seq(&p.writable, |w, b| {
                w.u64(b.addr);
                w.u32(b.len);
            });
        });
        self.backend.save_state(w);
    }

    fn restore_state(&mut self, r: &mut vetro_snapshot::Reader<'_>) -> vetro_snapshot::Result<()> {
        let state = StreamState::from_u8(r.u8()?)
            .ok_or_else(|| vetro_snapshot::Error::invalid("virtio-snd stream state"))?;
        let buffer_bytes = r.u32()?;
        let period_bytes = r.u32()?;
        let channels = r.u8()?;
        let format = PcmFormat::from_virtio(r.u8()?)
            .ok_or_else(|| vetro_snapshot::Error::invalid("virtio-snd pcm format"))?;
        let rate_code = r.u8()?;
        let sample_rate =
            rate_hz(rate_code).ok_or_else(|| vetro_snapshot::Error::invalid("virtio-snd sample rate"))?;
        let cursor_ns = r.u64()?;
        let now_ns = r.u64()?;
        let pending = r.seq(16, |r| {
            let head = r.u16()?;
            let dur_ns = r.u64()?;
            let complete_at_ns = r.u64()?;
            let status = r.u32()?;
            let writable = r.seq(12, |r| Ok(Buf { addr: r.u64()?, len: r.u32()? }))?;
            Ok(PendingTx { head, writable, dur_ns, complete_at_ns, status })
        })?;
        self.stream = PcmStream {
            state,
            buffer_bytes,
            period_bytes,
            channels,
            format,
            rate_code,
            sample_rate,
            cursor_ns,
        };
        self.now_ns = now_ns;
        self.pending_tx = pending.into();
        self.backend.restore_state(r)
    }
}

#[cfg(test)]
mod tests {
    use super::super::testdrv::{Driver, Transport};
    use super::*;

    fn setup() -> Driver<VirtioMmio> {
        let dev = VirtioSnd::new(Box::new(RingAudio::new()));
        let mut d = Driver::new(VirtioMmio::new(Box::new(dev)));
        d.init(F_VERSION_1, 16);
        d
    }

    fn control(d: &mut Driver<VirtioMmio>, req: &[u8], resp_len: usize) -> Vec<u8> {
        let r = d.buf(req);
        let w = d.alloc(resp_len as u64, 4);
        d.add(VQ_CONTROL, &[(r, req.len() as u32, false), (w, resp_len as u32, true)]);
        d.t.service(&mut d.ram);
        let used = d.pop_used(VQ_CONTROL).expect("control completion");
        d.mem(w, used.1 as usize)
    }

    #[test]
    fn config_and_queries() {
        let mut d = setup();
        assert_eq!(d.t.cfg(0, 4), 0); // jacks
        assert_eq!(d.t.cfg(4, 4), 1); // streams
        assert_eq!(d.t.cfg(8, 4), 1); // chmaps

        let mut q = [0u8; 16];
        q[0..4].copy_from_slice(&R_PCM_INFO.to_le_bytes());
        q[4..8].copy_from_slice(&0u32.to_le_bytes());
        q[8..12].copy_from_slice(&1u32.to_le_bytes());
        q[12..16].copy_from_slice(&32u32.to_le_bytes());
        let resp = control(&mut d, &q, 36);
        assert_eq!(u32::from_le_bytes(resp[0..4].try_into().unwrap()), S_OK);
        assert_eq!(resp[4 + 24], D_OUTPUT);
        assert_eq!(resp[4 + 25], 1);
        assert_eq!(resp[4 + 26], 2);

        q[0..4].copy_from_slice(&R_CHMAP_INFO.to_le_bytes());
        q[12..16].copy_from_slice(&24u32.to_le_bytes());
        let ch = control(&mut d, &q, 28);
        assert_eq!(u32::from_le_bytes(ch[0..4].try_into().unwrap()), S_OK);
        assert_eq!(ch[4 + 5], 2);
        assert_eq!((ch[4 + 6], ch[4 + 7]), (CHMAP_FL, CHMAP_FR));
    }

    /// A query asking for items of almost 4 GiB is refused, not answered
    /// with an allocation of that size (found by fuzzing, ADR 0100).
    #[test]
    fn a_query_for_huge_items_is_refused() {
        let mut d = setup();
        for code in [R_PCM_INFO, R_CHMAP_INFO] {
            for size in [MAX_INFO_SIZE as u32 + 1, 0xffff_fff0] {
                let mut q = [0u8; 16];
                q[0..4].copy_from_slice(&code.to_le_bytes());
                q[8..12].copy_from_slice(&1u32.to_le_bytes());
                q[12..16].copy_from_slice(&size.to_le_bytes());
                let resp = control(&mut d, &q, 64);
                assert_eq!(u32::from_le_bytes(resp[0..4].try_into().unwrap()), S_BAD_MSG, "{code:#x} {size}");
            }
        }
    }

    #[test]
    fn playback_pacing_pcm_conversion_and_snapshot() {
        let mut d = setup();
        // Set params: 48 kHz, stereo, S16, 480 frames/period (10 ms = 1920 bytes).
        let mut params = [0u8; 24];
        params[0..4].copy_from_slice(&R_PCM_SET_PARAMS.to_le_bytes());
        params[4..8].copy_from_slice(&0u32.to_le_bytes());
        params[8..12].copy_from_slice(&7680u32.to_le_bytes());
        params[12..16].copy_from_slice(&1920u32.to_le_bytes());
        params[20] = 2;
        params[21] = FMT_S16;
        params[22] = RATE_48000;
        let r = control(&mut d, &params, 4);
        assert_eq!(u32::from_le_bytes(r[0..4].try_into().unwrap()), S_OK);

        let mut hdr = [0u8; 8];
        hdr[0..4].copy_from_slice(&R_PCM_PREPARE.to_le_bytes());
        assert_eq!(u32::from_le_bytes(control(&mut d, &hdr, 4)[0..4].try_into().unwrap()), S_OK);
        hdr[0..4].copy_from_slice(&R_PCM_START.to_le_bytes());
        assert_eq!(u32::from_le_bytes(control(&mut d, &hdr, 4)[0..4].try_into().unwrap()), S_OK);

        // Submit 480 stereo S16 frames (10 ms at 48 kHz) at guest time 1_000_000 ns.
        d.t.device_as_mut::<VirtioSnd>().unwrap().set_now_ns(1_000_000);
        let mut payload = vec![0u8; 4 + 1920];
        // Frame 0: L = +16384 (0.5), R = -16384 (-0.5).
        payload[4..6].copy_from_slice(&16384i16.to_le_bytes());
        payload[6..8].copy_from_slice(&(-16384i16).to_le_bytes());
        let p_addr = d.buf(&payload);
        let st_addr = d.alloc(8, 4);
        d.add(VQ_TX, &[(p_addr, payload.len() as u32, false), (st_addr, 8, true)]);
        d.t.service(&mut d.ram);

        // Not complete yet: deadline is 1_000_000 + 10_000_000 = 11_000_000 ns.
        assert!(d.pop_used(VQ_TX).is_none());
        assert_eq!(d.t.device_as_mut::<VirtioSnd>().unwrap().next_deadline_ns(), Some(11_000_000));

        // Audio backend already received the converted stereo f32 samples.
        let mut out = vec![0.0f32; 8];
        let (n, rate) =
            d.t.device_as_mut::<VirtioSnd>().unwrap().backend_as_mut::<RingAudio>().unwrap().take(&mut out);
        assert_eq!(rate, 48_000);
        assert_eq!(n, 8);
        assert!((out[0] - 0.5).abs() < 1e-4 && (out[1] + 0.5).abs() < 1e-4);

        // Snapshot round-trip preserves pending TX deadline.
        let mut sw = vetro_snapshot::Writer::new();
        d.t.device_as_mut::<VirtioSnd>().unwrap().save_state(&mut sw);
        let bytes = sw.into_bytes();
        let mut restored = VirtioSnd::new(Box::new(RingAudio::new()));
        let mut sr = vetro_snapshot::Reader::new(&bytes);
        restored.restore_state(&mut sr).unwrap();
        assert_eq!(restored.next_deadline_ns(), Some(11_000_000));

        // Advance guest clock to 11_000_000 ns -> TX completes with S_OK.
        d.t.device_as_mut::<VirtioSnd>().unwrap().set_now_ns(11_000_000);
        d.t.service(&mut d.ram);
        let used = d.pop_used(VQ_TX).expect("tx completion at deadline");
        assert_eq!(used.1, 8);
        let st = d.mem(st_addr, 8);
        assert_eq!(u32::from_le_bytes(st[0..4].try_into().unwrap()), S_OK);
        assert_eq!(d.t.device_as_mut::<VirtioSnd>().unwrap().next_deadline_ns(), None);
    }

    #[test]
    fn stop_flushes_pending_tx_immediately() {
        let mut d = setup();
        let mut params = [0u8; 24];
        params[0..4].copy_from_slice(&R_PCM_SET_PARAMS.to_le_bytes());
        params[8..12].copy_from_slice(&7680u32.to_le_bytes());
        params[12..16].copy_from_slice(&1920u32.to_le_bytes());
        params[20] = 1; // mono
        params[21] = FMT_FLOAT;
        params[22] = RATE_44100;
        control(&mut d, &params, 4);
        let mut hdr = [0u8; 8];
        hdr[0..4].copy_from_slice(&R_PCM_PREPARE.to_le_bytes());
        control(&mut d, &hdr, 4);
        hdr[0..4].copy_from_slice(&R_PCM_START.to_le_bytes());
        control(&mut d, &hdr, 4);

        let mut payload = vec![0u8; 4 + 16];
        payload[4..8].copy_from_slice(&0.25f32.to_le_bytes());
        let p_addr = d.buf(&payload);
        let st_addr = d.alloc(8, 4);
        d.add(VQ_TX, &[(p_addr, payload.len() as u32, false), (st_addr, 8, true)]);
        d.t.service(&mut d.ram);
        assert!(d.pop_used(VQ_TX).is_none());

        hdr[0..4].copy_from_slice(&R_PCM_STOP.to_le_bytes());
        assert_eq!(u32::from_le_bytes(control(&mut d, &hdr, 4)[0..4].try_into().unwrap()), S_OK);
        assert!(d.pop_used(VQ_TX).is_some());

        let mut out = [0.0f32; 4];
        let (n, rate) =
            d.t.device_as_mut::<VirtioSnd>().unwrap().backend_as_mut::<RingAudio>().unwrap().take(&mut out);
        assert_eq!(rate, 44_100);
        assert_eq!(n, 4);
        assert!((out[0] - 0.25).abs() < 1e-6 && (out[1] - 0.25).abs() < 1e-6);
    }

    #[test]
    fn prepared_prefill_waits_for_start() {
        let mut d = setup();
        let mut params = [0u8; 24];
        params[0..4].copy_from_slice(&R_PCM_SET_PARAMS.to_le_bytes());
        params[8..12].copy_from_slice(&16_384u32.to_le_bytes());
        params[12..16].copy_from_slice(&4_096u32.to_le_bytes());
        params[20] = 2; // stereo
        params[21] = FMT_S16;
        params[22] = RATE_48000;
        assert_eq!(u32::from_le_bytes(control(&mut d, &params, 4)[0..4].try_into().unwrap()), S_OK);
        let mut hdr = [0u8; 8];
        hdr[0..4].copy_from_slice(&R_PCM_PREPARE.to_le_bytes());
        assert_eq!(u32::from_le_bytes(control(&mut d, &hdr, 4)[0..4].try_into().unwrap()), S_OK);

        // Pre-fill 2 periods (48 frames = 1 ms each) while PREPARED.
        d.t.device_as_mut::<VirtioSnd>().unwrap().set_now_ns(5_000_000);
        let payload = vec![0u8; 4 + 48 * 4];
        let mut st_addrs = Vec::new();
        for _ in 0..2 {
            let p_addr = d.buf(&payload);
            let st_addr = d.alloc(8, 4);
            st_addrs.push(st_addr);
            d.add(VQ_TX, &[(p_addr, payload.len() as u32, false), (st_addr, 8, true)]);
        }
        d.t.service(&mut d.ram);
        // Must NOT complete before START, and must NOT schedule a deadline yet.
        assert!(d.pop_used(VQ_TX).is_none());
        assert_eq!(d.t.device_as_mut::<VirtioSnd>().unwrap().next_deadline_ns(), None);

        // Now send START at t = 10 ms: first period completes at 11 ms, second at 12 ms.
        d.t.device_as_mut::<VirtioSnd>().unwrap().set_now_ns(10_000_000);
        hdr[0..4].copy_from_slice(&R_PCM_START.to_le_bytes());
        assert_eq!(u32::from_le_bytes(control(&mut d, &hdr, 4)[0..4].try_into().unwrap()), S_OK);
        assert_eq!(d.t.device_as_mut::<VirtioSnd>().unwrap().next_deadline_ns(), Some(11_000_000));
        assert!(d.pop_used(VQ_TX).is_none());

        d.t.device_as_mut::<VirtioSnd>().unwrap().set_now_ns(11_000_000);
        d.t.service(&mut d.ram);
        assert!(d.pop_used(VQ_TX).is_some());
        assert!(d.pop_used(VQ_TX).is_none());
        assert_eq!(d.t.device_as_mut::<VirtioSnd>().unwrap().next_deadline_ns(), Some(12_000_000));

        d.t.device_as_mut::<VirtioSnd>().unwrap().set_now_ns(12_000_000);
        d.t.service(&mut d.ram);
        assert!(d.pop_used(VQ_TX).is_some());
        assert_eq!(d.t.device_as_mut::<VirtioSnd>().unwrap().next_deadline_ns(), None);
        for st_addr in st_addrs {
            assert_eq!(u32::from_le_bytes(d.mem(st_addr, 8)[0..4].try_into().unwrap()), S_OK);
        }
    }

    #[test]
    fn ring_audio_drops_oldest_when_full() {
        let mut ring = RingAudio::with_capacity_frames(256);
        let samples = vec![0u8; 512 * 4]; // 512 stereo S16 frames
        ring.pcm_write(48_000, 2, PcmFormat::S16, &samples);
        assert_eq!(ring.pending_samples(), 256 * 2);
        assert_eq!(ring.total_frames, 512);
        assert_eq!(ring.dropped_frames, 256);
    }
}
