//! The virtio devices as a guest driver drives them: the guest is untrusted
//! code. An app cannot touch the rings (the kernel stands between), but a
//! guest kernel can write anything into its RAM and the device registers,
//! and a device that panics ends the visitor's machine.
//!
//! The input picks a device of the phone (disk, network with the real
//! stack, touchscreen, GPU with gfxstream, sound, vsock, console), does the
//! handshake a Linux driver does (features, queues in RAM, DRIVER_OK), then
//! runs a program: descriptor chains posted on a queue (with buffers the
//! input fills, readable or writable, chained, or with raw flags such as
//! INDIRECT), raw writes to RAM (the rings themselves), to the registers and
//! to the configuration space, and host-side service. At the end the
//! transport and device are saved, restored into a new one and saved again:
//! the same bytes (`Snapshot`), so every state reached here also tests the
//! restore code with a state a guest can make. Checked: no panic.

use vetro_machine::{NetLink, NetSetup};
use vetro_platform::MmioDevice;
use vetro_platform::virtio::{
    BlockBackend, BufferConsole, CowBackend, GpuConfig, GuestRam, InputConfig, MemBackend, MemDisplay,
    RingAudio, VirtioBlk, VirtioBlkConfig, VirtioConsole, VirtioDevice, VirtioGpu, VirtioInput, VirtioMmio,
    VirtioNet, VirtioSnd, VirtioVsock,
};
use vetro_snapshot::{Reader, Snapshot, Writer};

use crate::input::{Input, Script};

const RAM_BASE: u64 = 0x4000_0000;
const RAM_SIZE: usize = 1 << 20;
/// Where the queues' rings are (one 16 KiB area per queue).
const RINGS: u64 = RAM_BASE;
/// Where the buffers of the chains go (a bump allocator that wraps).
const BUFS: u64 = RAM_BASE + 0x4_0000;
const MAX_QUEUES: u32 = 8;
const QUEUE_SIZE: u16 = 64;
const MAX_OPS: usize = 200;
/// The virtio-mmio registers (virtio 1.2, 4.2.2).
const DEVICE_FEATURES: u64 = 0x010;
const DEVICE_FEATURES_SEL: u64 = 0x014;
const DRIVER_FEATURES: u64 = 0x020;
const DRIVER_FEATURES_SEL: u64 = 0x024;
const QUEUE_SEL: u64 = 0x030;
const QUEUE_NUM_MAX: u64 = 0x034;
const QUEUE_NUM: u64 = 0x038;
const QUEUE_READY: u64 = 0x044;
const QUEUE_NOTIFY: u64 = 0x050;
const STATUS: u64 = 0x070;
const QUEUE_DESC_LOW: u64 = 0x080;
const QUEUE_DESC_HIGH: u64 = 0x084;
const QUEUE_DRIVER_LOW: u64 = 0x090;
const QUEUE_DRIVER_HIGH: u64 = 0x094;
const QUEUE_DEVICE_LOW: u64 = 0x0a0;
const QUEUE_DEVICE_HIGH: u64 = 0x0a4;
/// The configuration space's offset in the registers.
const CONFIG: u64 = 0x100;

/// Device status bits (virtio 1.2, 2.1).
const ACKNOWLEDGE: u32 = 1;
const DRIVER: u32 = 2;
const DRIVER_OK: u32 = 4;
const FEATURES_OK: u32 = 8;

const F_NEXT: u16 = 1;
const F_WRITE: u16 = 2;

/// Guest RAM: 1 MiB at the virt machine's base.
struct VecRam(Vec<u8>);

impl GuestRam for VecRam {
    fn read(&self, addr: u64, buf: &mut [u8]) -> Result<(), vetro_platform::virtio::RamError> {
        let at = addr.checked_sub(RAM_BASE).map(|a| a as usize);
        match at.and_then(|a| self.0.get(a..a.checked_add(buf.len())?)) {
            Some(s) => {
                buf.copy_from_slice(s);
                Ok(())
            }
            None => Err(vetro_platform::virtio::RamError { addr, len: buf.len() }),
        }
    }
    fn write(&mut self, addr: u64, data: &[u8]) -> Result<(), vetro_platform::virtio::RamError> {
        let at = addr.checked_sub(RAM_BASE).map(|a| a as usize);
        match at.and_then(|a| self.0.get_mut(a..a.checked_add(data.len())?)) {
            Some(s) => {
                s.copy_from_slice(data);
                Ok(())
            }
            None => Err(vetro_platform::virtio::RamError { addr, len: data.len() }),
        }
    }
}

/// The devices, as the machine builds them.
const DEVICES: u8 = 7;

fn device(which: u8) -> Box<dyn VirtioDevice> {
    match which % DEVICES {
        0 => {
            let base: Vec<u8> = (0..64 * 4096u32).map(|i| (i / 4096) as u8).collect();
            let cow = CowBackend::new(MemBackend::from_vec(base).read_only());
            Box::new(VirtioBlk::new(Box::new(cow) as Box<dyn BlockBackend>, VirtioBlkConfig::default()))
        }
        1 => {
            let setup = NetSetup::default();
            Box::new(VirtioNet::new(Box::new(NetLink::new(&setup)), setup.mac))
        }
        2 => Box::new(VirtioInput::new(InputConfig::multitouch())),
        3 => {
            let cfg = GpuConfig { width: 64, height: 48, virgl: true, ..GpuConfig::default() };
            let mut gpu = VirtioGpu::new(Box::new(MemDisplay::default()), cfg);
            let exec = Box::new(vetro_machine::vetro_gfxstream::NullExecutor::default());
            gpu.set_renderer(Box::new(vetro_machine::vetro_gfxstream::Gfxstream::new(exec, (64, 48))));
            Box::new(gpu)
        }
        4 => Box::new(VirtioSnd::new(Box::new(RingAudio::new()))),
        5 => Box::new(VirtioVsock::new(3)),
        _ => Box::new(VirtioConsole::new(Box::new(BufferConsole::default()))),
    }
}

struct Queue {
    size: u16,
    desc: u64,
    avail: u64,
    avail_idx: u16,
}

struct Drv {
    t: VirtioMmio,
    ram: VecRam,
    queues: Vec<Queue>,
    next_buf: u64,
}

impl Drv {
    fn rd(&mut self, off: u64) -> u32 {
        self.t.read(off, 4) as u32
    }
    fn wr(&mut self, off: u64, v: u32) {
        self.t.write(off, 4, u64::from(v));
    }
    fn wr64(&mut self, lo: u64, hi: u64, v: u64) {
        self.wr(lo, v as u32);
        self.wr(hi, (v >> 32) as u32);
    }

    /// What Linux's virtio_mmio does at probe: status, features, queues.
    fn handshake(&mut self, i: &mut Input<'_>) {
        self.wr(STATUS, 0);
        self.wr(STATUS, ACKNOWLEDGE);
        self.wr(STATUS, ACKNOWLEDGE | DRIVER);
        let mask = u64::from(i.u32()) | (u64::from(i.u32()) << 32);
        for sel in 0..2 {
            self.wr(DEVICE_FEATURES_SEL, sel);
            let f = u64::from(self.rd(DEVICE_FEATURES)) << (32 * sel);
            self.wr(DRIVER_FEATURES_SEL, sel);
            self.wr(DRIVER_FEATURES, ((f & !mask) >> (32 * sel)) as u32);
        }
        self.wr(STATUS, ACKNOWLEDGE | DRIVER | FEATURES_OK);
        for q in 0..MAX_QUEUES {
            self.wr(QUEUE_SEL, q);
            let max = self.rd(QUEUE_NUM_MAX);
            if max == 0 {
                break;
            }
            let size = (max as u16).min(QUEUE_SIZE);
            let base = RINGS + u64::from(q) * 0x4000;
            let (desc, avail, used) = (base, base + 0x1000, base + 0x2000);
            self.wr(QUEUE_NUM, u32::from(size));
            self.wr64(QUEUE_DESC_LOW, QUEUE_DESC_HIGH, desc);
            self.wr64(QUEUE_DRIVER_LOW, QUEUE_DRIVER_HIGH, avail);
            self.wr64(QUEUE_DEVICE_LOW, QUEUE_DEVICE_HIGH, used);
            self.wr(QUEUE_READY, 1);
            self.queues.push(Queue { size, desc, avail, avail_idx: 0 });
        }
        self.wr(STATUS, ACKNOWLEDGE | DRIVER | FEATURES_OK | DRIVER_OK);
    }

    fn buf(&mut self, len: u32) -> u64 {
        let len = u64::from(len).min(0x4_0000);
        if self.next_buf + len > RAM_BASE + RAM_SIZE as u64 {
            self.next_buf = BUFS;
        }
        let at = self.next_buf;
        self.next_buf += len.next_multiple_of(16);
        at
    }

    /// A chain of descriptors on queue `q`, published and notified.
    fn post(&mut self, i: &mut Input<'_>) {
        if self.queues.is_empty() {
            return;
        }
        let q = usize::from(i.u8()) % self.queues.len();
        let n = 1 + usize::from(i.u8() % 8);
        let raw_flags = i.u8();
        let (size, desc, avail, idx) = {
            let x = &self.queues[q];
            (x.size, x.desc, x.avail, x.avail_idx)
        };
        let head = (idx.wrapping_mul(8)) % size;
        for k in 0..n {
            let d = (head + k as u16) % size;
            let writable = i.u8() & 1 != 0;
            let len = if i.u8() & 3 == 0 { i.u32() } else { u32::from(i.u16() % 4096) };
            let addr = self.buf(len);
            if !writable {
                let data = i.piece(4096);
                let _ = self.ram.write(addr, &data[..data.len().min(len as usize)]);
            }
            let mut flags = if writable { F_WRITE } else { 0 };
            if k + 1 < n {
                flags |= F_NEXT;
            }
            if raw_flags & 0x80 != 0 && k == 0 {
                flags = u16::from(raw_flags & 0x7);
            }
            let next = (d + 1) % size;
            let mut e = [0u8; 16];
            e[..8].copy_from_slice(&addr.to_le_bytes());
            e[8..12].copy_from_slice(&len.to_le_bytes());
            e[12..14].copy_from_slice(&flags.to_le_bytes());
            e[14..16].copy_from_slice(&next.to_le_bytes());
            let _ = self.ram.write(desc + 16 * u64::from(d), &e);
        }
        let slot = avail + 4 + 2 * u64::from(idx % size);
        let _ = self.ram.write(slot, &head.to_le_bytes());
        let idx = idx.wrapping_add(1);
        let _ = self.ram.write(avail + 2, &idx.to_le_bytes());
        self.queues[q].avail_idx = idx;
        self.wr(QUEUE_NOTIFY, q as u32);
        self.t.service(&mut self.ram);
    }

    fn step(&mut self, i: &mut Input<'_>) {
        match i.u8() % 6 {
            0 | 1 => self.post(i),
            2 => {
                let at = RAM_BASE + u64::from(i.u32() % RAM_SIZE as u32);
                let data = i.piece(256);
                let _ = self.ram.write(at, data);
            }
            3 => {
                let off = u64::from(i.u8() & 0x3f) * 4;
                let v = i.u32();
                self.wr(off, v);
            }
            4 => {
                let off = CONFIG + u64::from(i.u8());
                let size = [1u8, 2, 4, 8][usize::from(i.u8() & 3)];
                if i.u8() & 1 == 0 {
                    self.t.read(off, size);
                } else {
                    let v = u64::from(i.u32()) | (u64::from(i.u32()) << 32);
                    self.t.write(off, size, v);
                }
            }
            _ => self.t.service(&mut self.ram),
        }
    }
}

/// One input.
pub fn run(data: &[u8]) {
    drive(data);
}

/// The used index of each queue after an input (the seeds' control: the
/// device answered the chains).
pub fn used(data: &[u8]) -> Vec<u16> {
    let d = drive(data);
    let mut out = Vec::new();
    for q in 0..d.queues.len() as u64 {
        let mut b = [0u8; 2];
        let _ = d.ram.read(RINGS + q * 0x4000 + 0x2000 + 2, &mut b);
        out.push(u16::from_le_bytes(b));
    }
    out
}

fn drive(data: &[u8]) -> Drv {
    let mut i = Input::new(data);
    let which = i.u8();
    let mut d = Drv {
        t: VirtioMmio::new(device(which)),
        ram: VecRam(vec![0; RAM_SIZE]),
        queues: Vec::new(),
        next_buf: BUFS,
    };
    d.handshake(&mut i);
    for _ in 0..MAX_OPS {
        if i.is_empty() {
            break;
        }
        d.step(&mut i);
    }
    let mut w = Writer::new();
    d.t.save(&mut w);
    let bytes = w.into_bytes();
    let mut t = VirtioMmio::new(device(which));
    t.restore(&mut Reader::new(&bytes))
        .unwrap_or_else(|e| panic!("a device's own save does not restore: {e}"));
    let mut w2 = Writer::new();
    t.save(&mut w2);
    assert!(w2.into_bytes() == bytes, "a restored device saves other bytes");
    d
}

/// Seeds: every device, its handshake with all features, then a few
/// chains on each queue (a disk read and write, a frame, GPU and sound
/// requests are what the input's bytes make of them).
pub fn seeds() -> Vec<Vec<u8>> {
    let mut out = Vec::new();
    for dev in 0..DEVICES {
        let mut s = Script::default();
        s.u8(dev).u32(0).u32(0);
        for q in 0..4u8 {
            // A request: a readable header of 16 bytes, a writable buffer
            // of 512, a writable status byte.
            s.u8(0).u8(q).u8(2).u8(0);
            s.u8(0).u8(1).u16(16).piece(&[1, 0, 0, 0, 0, 0, 0, 0, 2, 0, 0, 0, 0, 0, 0, 0]);
            s.u8(1).u8(1).u16(512);
            s.u8(1).u8(1).u16(1);
            s.u8(5);
        }
        out.push(s.0);
    }
    out
}
