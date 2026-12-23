//! The machine: CPU, MMU and board, with the execution loop.

use vetro_cpu::sys::{CpuEnv, SysEvent};
use vetro_cpu::{Cpu, SysConfig};
use vetro_jit::{Next, SysJitDyn, SysJitStats};
use vetro_mmu::{Mmu, MmuBus};
use vetro_platform::virtio::{
    GpuConfig, InputConfig, MemDisplay, RingAudio, VirtioGpu, VirtioInput, VirtioNet, VirtioSnd, VirtioVsock,
};
use vetro_platform::{VirtDtbConfig, VirtioDevice, map, virt_dtb};

use crate::board::{Board, BoardCell, Env, Phys};
use crate::boot::{self, BootError, BootPlan, RamConfig};
use crate::hooks::{Breakpoint, GuestView, Hooks, Tracer};
use crate::net::{self, NetLink, NetSetup, NetStack, TappedFrame};
use crate::psci::{self, Call};

pub mod kstats;
mod lazy;
mod parallel;
mod record;
pub mod smp;
mod snapshot;
pub use snapshot::DeferredSave;

pub use parallel::Core;

pub use record::RecordOptions;

/// Physical address bits of the Cortex-A53 (ID_AA64MMFR0.PARange = 40 bits).
const PA_BITS: u32 = 40;

/// Machine configuration.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct MachineConfig {
    /// RAM from `0x4000_0000`.
    pub ram_size: u64,
    /// Initial RTC time (seconds since the epoch): external time, fixed.
    pub now_secs: u64,
    /// Seed of the randomness offered to the guest (`rng-seed` in the device tree).
    pub seed: u64,
    /// Cores (1..=16, ADR 0042): with more than one they run in turns on one
    /// thread ([`smp`]), deterministically.
    pub cpus: u32,
}

impl Default for MachineConfig {
    fn default() -> Self {
        // 1 GiB like the `-m 1G` of the reference test; fixed time like the
        // virtual time of the user mode layer.
        MachineConfig { ram_size: 1 << 30, now_secs: 1_767_225_600, seed: 0x5645_5452_4f00_0001, cpus: 1 }
    }
}

/// The absolute pointing device.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Pointer {
    /// QEMU's `virtio-tablet-device`: absolute pointer with buttons.
    Tablet,
    /// QEMU's `virtio-multitouch-device`: direct multi-contact touchscreen
    /// (the one Android wants).
    Multitouch,
}

/// virtio-mmio devices of the machine, besides GIC, UART and RTC.
///
/// They are attached in this order, each in the highest free slot (like
/// QEMU's `-device` in command-line order): GPU in slot 31, keyboard in 30,
/// pointer in 29, network in 28, vsock in the next free one. The default is
/// the one of the boot test compared against QEMU
/// (`tests/boot/src/lib.rs`, `QEMU_MACHINE`): 1280x800 GPU, keyboard,
/// tablet and virtio-net with the sinkhole (in QEMU `-netdev user`), without
/// vsock (QEMU in a container has no vhost-vsock).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Devices {
    pub gpu: Option<GpuConfig>,
    pub keyboard: bool,
    pub pointer: Option<Pointer>,
    /// virtio-net with the `vetro-net` stack and the sinkhole.
    pub net: Option<NetSetup>,
    /// Guest CID, if there is virtio-vsock.
    pub vsock_cid: Option<u64>,
    /// virtio-snd stereo playback device (OASIS virtio 1.2 §5.14).
    pub snd: bool,
}

impl Default for Devices {
    fn default() -> Self {
        Devices {
            gpu: Some(GpuConfig::default()),
            keyboard: true,
            pointer: Some(Pointer::Tablet),
            net: Some(NetSetup::default()),
            vsock_cid: None,
            snd: false,
        }
    }
}

impl Devices {
    /// No virtio devices (the M3 machine).
    pub fn none() -> Self {
        Devices { gpu: None, keyboard: false, pointer: None, net: None, vsock_cid: None, snd: false }
    }
}

/// virtio-mmio slots of the attached devices.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Slots {
    pub gpu: Option<u32>,
    pub keyboard: Option<u32>,
    pub pointer: Option<u32>,
    pub net: Option<u32>,
    pub vsock: Option<u32>,
    pub snd: Option<u32>,
}

/// Why [`Machine::run`] stopped.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Stop {
    /// The instruction quantum ran out: execution can continue.
    Budget,
    /// PSCI SYSTEM_OFF (or CPU_OFF of the only CPU).
    PowerOff,
    /// PSCI SYSTEM_RESET.
    Reset,
    /// WFI with no possible interrupts and no timer deadlines: the guest is
    /// waiting for input (for example from the console).
    Idle,
    /// Instruction or configuration that Vetro does not implement.
    Unimplemented { pc: u64, raw: u32, what: &'static str },
    /// A virtio-blk request is waiting for data from the host
    /// (`BlockError::NotReady`, e.g. a disk downloaded in pieces in the browser).
    /// No instruction executed since the request arrived: guest time is
    /// stopped. The host provides the data to the backend (from
    /// [`Machine::device`], which makes the device be serviced again) and
    /// calls [`Machine::run`] again: the request completes at the same
    /// instruction count as with an always-ready disk.
    Blocked,
}

pub struct Machine {
    pub cpu: Cpu,
    pub mmu: Mmu,
    /// The devices behind a lock, the RAM and the cores' lines (ADR 0042).
    pub board: std::sync::Arc<BoardCell>,
    seed: u64,
    /// Instructions executed (and time steps skipped in WFIs): the clock.
    pub steps: u64,
    /// Next CNTPCT at which something changes by itself: the timer changes
    /// level or a network stack timer expires (cache).
    timer_deadline: Option<u64>,
    /// Next CNTPCT at which to call `poll` on the network stack.
    net_deadline: Option<u64>,
    /// Next CNTPCT at which a pending virtio-snd playback period completes.
    snd_deadline: Option<u64>,
    slots: Slots,
    /// The JIT, if active ([`Machine::set_jit`]).
    jit: Option<Box<dyn SysJitDyn>>,
    /// What the interpreter does before calling the JIT again: nothing
    /// (`Jit`), one instruction (`One`), up to the next branch (`Cold`).
    interp: Next,
    /// A WFI interrupted by [`Stop::Blocked`]: it is resumed before the
    /// next instruction.
    wfi_pending: bool,
    /// Configuration and devices it was built with (for the configuration
    /// hash in snapshots).
    cfg: MachineConfig,
    devices: Devices,
    /// Console output taken from the UART and not yet given to the host, with
    /// the byte count (M10).
    console: record::ConsoleTap,
    /// Recording or replay in progress (M10, ADR 0019).
    rr: record::Rr,
    /// Outcome of the last replay (even a finished one).
    replay_status: Option<crate::record::ReplayStatus>,
    /// Introspection hook points (ADR 0027).
    hooks: Hooks,
    /// The socket tap is on (ADR 0092): a copy of `board.tap`'s flag, read
    /// once per interpreter step.
    tap_on: bool,
    /// Counters for measurements (not in snapshots, no effect on execution).
    perf: Perf,
    /// Kernel and user accounting (research; off unless enabled; not state).
    kstats: Option<Box<kstats::KStats>>,
    /// The other cores and their round robin, with more than one core
    /// (ADR 0042); `cpu`, `interp` and `wfi_pending` are the running core's.
    smp: Option<Box<smp::Smp>>,
    /// Cores (`cfg.cpus`).
    ncpu: u64,
    /// The cores guest time is shared by: the counter advances once every
    /// `tcores * speed` steps of the clock. In turns, the cores that are on
    /// (PSCI), so a core parked with CPU_OFF (Linux CPU hotplug) costs no
    /// guest time: with one core on of four, guest time runs as on a one-core
    /// machine (ADR 0074). `ncpu` with the cores in parallel, which
    /// share the clock by the cores that run (`parallel::share`).
    tcores: u64,
    /// Guest CPU speed (ADR 0051): instructions per core in a nominal one
    /// (10 ns of guest time), 1 by default. The counter advances once every
    /// `ncpu * speed` steps of the clock.
    speed: u64,
    /// What the clock adds to `steps` (ADR 0051): chosen at every change of
    /// speed so that the counter goes on from where it was. 0 until the
    /// first change.
    bias: i64,
    /// Broadcasts of the running core still to be acknowledged (cores in
    /// parallel, ADR 0042; always empty in turns).
    waits: Vec<(usize, u64)>,
    /// With the cores in parallel: core 0's state (`cpu`, `mmu`, `jit`
    /// are then unused).
    par: Option<Box<parallel::ParCore>>,
    /// The JIT's hot region starts across the switches between turns and
    /// parallel (ADR 0063, 0074): a switch changes the JIT's mode, which
    /// forgets every block, so the starts compiled before it are kept here
    /// for [`Machine::jit_hot_starts`] and seeded again after it, with the
    /// ones seeded at the restore (`hot_seed`). Host-side knowledge only.
    hot_carry: Vec<(u64, u8)>,
    hot_seed: Vec<(u64, u8)>,
}

/// How [`Machine::run_cpu`] ends a stretch of one core.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Exit {
    Stop(Stop),
    /// WFE or YIELD with several cores: the turn ends here.
    Yield,
    /// PSCI CPU_OFF with several cores: the core stops.
    Off,
}

/// Where the machine's steps go, for measurements ([`Machine::perf`]).
/// Not part of the state: not saved, not compared.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Perf {
    /// Instructions executed by the interpreter.
    pub interp_steps: u64,
    /// Steps skipped by WFI (time jumped to the next deadline) and WFIs.
    pub wfi_steps: u64,
    pub wfis: u64,
    /// Calls to `sync_irqs` and virtio services.
    pub syncs: u64,
    pub services: u64,
    /// Of `interp_steps`, those on cold code (the JIT answered
    /// `Next::Cold`: below the hot threshold or waiting for compilation).
    pub interp_cold: u64,
    /// Of `interp_cold`, those run as plain steps (ADR 0057).
    pub interp_plain: u64,
}

/// The page a cold run's plain steps fetch from ([`Machine::step_plain`]).
#[derive(Clone, Copy)]
struct CodePage {
    /// Virtual page (`pc >> 12`).
    vpage: u64,
    /// Offset of its physical page in RAM.
    offset: usize,
    /// [`Mmu::stamp`] after its translation.
    stamp: u64,
}

/// Largest guest CPU speed ([`Machine::set_speed`], ADR 0051).
pub const MAX_SPEED: u32 = 64;

/// How instructions become guest time (ADR 0051): the cores, the guest CPU
/// speed and the clock's bias. [`Machine::guest_clock`] gives the machine's;
/// whoever follows a record log without running it (the replay's timeline)
/// applies the log's speed changes to a copy with [`GuestClock::set_speed`].
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct GuestClock {
    pub cores: u64,
    pub speed: u64,
    pub bias: i64,
}

impl GuestClock {
    /// The clock at instruction count `steps`.
    pub fn clock(&self, steps: u64) -> u64 {
        (i128::from(steps) + i128::from(self.bias)).max(0) as u64
    }

    /// Clock steps per nominal step (10 ns of guest time).
    pub fn rate(&self) -> u64 {
        self.cores * self.speed
    }

    /// Nominal steps at instruction count `steps`.
    pub fn nominal(&self, steps: u64) -> u64 {
        self.clock(steps) / self.rate()
    }

    /// Guest time in nanoseconds at instruction count `steps`.
    pub fn guest_ns(&self, steps: u64) -> u64 {
        self.nominal(steps) * 10
    }

    /// The speed changes at instruction count `steps`: the nominal steps so
    /// far stay what they are (the new bias makes the clock an exact
    /// multiple of the new rate there).
    pub fn set_speed(&mut self, steps: u64, speed: u64) {
        let nominal = self.nominal(steps);
        self.speed = speed;
        self.bias = (i128::from(nominal) * i128::from(self.rate()) - i128::from(steps)) as i64;
    }

    /// The cores guest time is shared by change at instruction count
    /// `steps` (ADR 0074), as [`GuestClock::set_speed`].
    pub fn set_cores(&mut self, steps: u64, cores: u64) {
        let nominal = self.nominal(steps);
        self.cores = cores.max(1);
        self.bias = (i128::from(nominal) * i128::from(self.rate()) - i128::from(steps)) as i64;
    }
}

/// CNTPCT after `steps` nominal steps: 62.5 MHz over a nominal 100 MHz.
fn counter(steps: u64) -> u64 {
    steps / 8 * 5 + steps % 8 * 5 / 8
}

/// First instruction count at which CNTPCT is at least `c`; `u64::MAX` if
/// there is none (a deadline the guest set beyond the counter of `u64::MAX`
/// steps: `c / 5 * 8` overflowed there, and the loop below never ended).
fn steps_for(c: u64) -> u64 {
    if c > counter(u64::MAX) {
        return u64::MAX;
    }
    let mut s = c / 5 * 8;
    while counter(s) < c {
        s += 1;
    }
    s
}

impl Machine {
    /// Machine with the default devices ([`Devices::default`]).
    pub fn new(cfg: &MachineConfig) -> Self {
        Self::with_devices(cfg, &Devices::default())
    }

    /// Machine with the chosen virtio devices. The GPU starts with a
    /// [`MemDisplay`]; the browser replaces it with `VirtioGpu::set_backend`
    /// (from [`Machine::gpu`]).
    pub fn with_devices(cfg: &MachineConfig, devices: &Devices) -> Self {
        assert!(
            (1..=smp::MAX_CPUS).contains(&cfg.cpus),
            "{} cores: 1..={} supported",
            cfg.cpus,
            smp::MAX_CPUS
        );
        let mut cpu = Cpu::new();
        cpu.reset_system(SysConfig::default());
        let mut board = Board::with_cpus(cfg.ram_size, cfg.now_secs, cfg.cpus as usize);
        let mut slots = Slots::default();
        let mut attach = |dev: Box<dyn VirtioDevice>| {
            Some(board.virt.attach_virtio_next(dev).expect("32 slots are enough for the machine's devices"))
        };
        if let Some(g) = &devices.gpu {
            let mut gpu = VirtioGpu::new(Box::new(MemDisplay::default()), g.clone());
            if g.virgl {
                // gfxstream on 3D (ADR 0037). It draws nothing until the host
                // gives it an executor (WebGL2 in the browser).
                let exec = Box::new(vetro_gfxstream::NullExecutor::default());
                gpu.set_renderer(Box::new(vetro_gfxstream::Gfxstream::new(exec, (g.width, g.height))));
            }
            slots.gpu = attach(Box::new(gpu));
        }
        if devices.keyboard {
            slots.keyboard = attach(Box::new(VirtioInput::new(InputConfig::keyboard())));
        }
        if let Some(p) = devices.pointer {
            let cfg = match p {
                Pointer::Tablet => InputConfig::tablet(),
                Pointer::Multitouch => InputConfig::multitouch(),
            };
            slots.pointer = attach(Box::new(VirtioInput::new(cfg)));
        }
        if let Some(n) = &devices.net {
            slots.net = attach(Box::new(VirtioNet::new(Box::new(NetLink::new(n)), n.mac)));
        }
        if let Some(cid) = devices.vsock_cid {
            slots.vsock = attach(Box::new(VirtioVsock::new(cid)));
        }
        if devices.snd {
            slots.snd = attach(Box::new(VirtioSnd::new(Box::new(RingAudio::new()))));
            if let Some(slot) = slots.snd {
                board.host_slots |= 1 << slot;
            }
        }
        Machine {
            cpu,
            mmu: Mmu::new(PA_BITS),
            board: std::sync::Arc::new(BoardCell::new(board)),
            steps: 0,
            timer_deadline: None,
            net_deadline: None,
            snd_deadline: None,
            seed: cfg.seed,
            slots,
            jit: None,
            interp: Next::Jit,
            wfi_pending: false,
            cfg: cfg.clone(),
            devices: devices.clone(),
            console: record::ConsoleTap::default(),
            rr: record::Rr::Off,
            replay_status: None,
            hooks: Hooks::default(),
            tap_on: false,
            perf: Perf::default(),
            kstats: None,
            smp: (cfg.cpus > 1).then(|| Box::new(smp::Smp::new(cfg.cpus as usize))),
            ncpu: u64::from(cfg.cpus),
            // Only core 0 is on at first.
            tcores: 1,
            speed: 1,
            bias: 0,
            waits: Vec::new(),
            par: None,
            hot_carry: Vec::new(),
            hot_seed: Vec::new(),
        }
    }

    /// Number of cores.
    pub fn cpus(&self) -> u32 {
        self.ncpu as u32
    }

    /// The core that runs now (the one in [`Machine::cpu`]); 0 with one core.
    pub fn current_cpu(&self) -> usize {
        self.smp.as_ref().map_or(0, |s| s.cur)
    }

    /// The registers of core `i` (the running one is [`Machine::cpu`]).
    pub fn cpu_of(&self, i: usize) -> Option<&Cpu> {
        match &self.smp {
            None => (i == 0).then_some(&self.cpu),
            Some(s) if i == s.cur => Some(&self.cpu),
            Some(s) => s.vcpus.get(i).map(|v| &v.cpu),
        }
    }

    /// Whether core `i` is on (PSCI).
    pub fn cpu_on(&self, i: usize) -> bool {
        match &self.smp {
            None => i == 0,
            Some(s) => s.vcpus.get(i).is_some_and(|v| v.on),
        }
    }

    /// The clock the guest's time is counted from: the instruction count
    /// plus the bias of the speed changes (ADR 0051).
    pub(crate) fn clock(&self) -> u64 {
        self.clock_at(self.steps)
    }

    /// The clock at instruction count `steps`.
    fn clock_at(&self, steps: u64) -> u64 {
        (i128::from(steps) + i128::from(self.bias)).max(0) as u64
    }

    /// Clock steps per nominal step (10 ns of guest time): one per core and
    /// per unit of speed.
    pub(crate) fn rate(&self) -> u64 {
        self.tcores * self.speed
    }

    /// The cores that are on (PSCI), at least one.
    fn cores_on(&self) -> u64 {
        self.smp.as_ref().map_or(1, |s| s.vcpus.iter().filter(|v| v.on).count().max(1) as u64)
    }

    /// Shares guest time among `k` cores from this instruction on (ADR
    /// 0074): like a change of speed, the counter goes on from
    /// where it was, and from here a nominal step is `k * speed` steps.
    pub(crate) fn set_time_cores(&mut self, k: u64) {
        if k == self.tcores {
            return;
        }
        let mut c = self.guest_clock();
        c.set_cores(self.steps, k);
        (self.tcores, self.bias) = (c.cores, c.bias);
    }

    /// The cores guest time is shared by now (see `tcores`).
    pub fn time_cores(&self) -> u32 {
        self.tcores as u32
    }

    /// The instruction count at clock value `clock` (the inverse of
    /// [`Machine::clock`]).
    pub(crate) fn steps_of(&self, clock: u64) -> u64 {
        (i128::from(clock) - i128::from(self.bias)).clamp(0, i128::from(u64::MAX)) as u64
    }

    /// CNTPCT at the current clock.
    fn now(&self) -> u64 {
        counter(self.clock() / self.rate())
    }

    /// First instruction count at which CNTPCT is at least `c`.
    fn steps_at(&self, c: u64) -> u64 {
        let clock = i128::from(steps_for(c)) * i128::from(self.rate());
        (clock - i128::from(self.bias)).clamp(0, i128::from(u64::MAX)) as u64
    }

    /// How this machine's instructions become guest time now (ADR 0051).
    pub fn guest_clock(&self) -> GuestClock {
        GuestClock { cores: self.tcores, speed: self.speed, bias: self.bias }
    }

    /// Guest CPU speed (ADR 0051): how many instructions per core make 10 ns
    /// of guest time. 1 is the 100 MHz of the reference machine.
    pub fn speed(&self) -> u32 {
        self.speed as u32
    }

    /// Changes the guest CPU speed from this instruction on (ADR 0051): the
    /// counter goes on from its current value, `speed` times slower per
    /// instruction. Through [`Machine::input`] it is recorded
    /// ([`crate::Input::Speed`]). False (nothing changes) if `speed` is not
    /// in `1..=MAX_SPEED`. With the cores in parallel the other cores pause
    /// for the change (ADR 0103, `set_speed_parallel`), which fails if one
    /// of them does not pause in time.
    pub(crate) fn set_speed(&mut self, speed: u32) -> bool {
        if speed == 0 || speed > MAX_SPEED {
            return false;
        }
        if self.is_parallel() {
            return u64::from(speed) == self.speed || self.set_speed_parallel(u64::from(speed));
        }
        let mut c = self.guest_clock();
        c.set_speed(self.steps, u64::from(speed));
        (self.speed, self.bias) = (c.speed, c.bias);
        true
    }

    /// Turns on (or removes) the system mode JIT. The result of the
    /// execution does not change: same instructions, same interrupts at the
    /// same points, same output (see `vetro_jit::sys`).
    pub fn set_jit(&mut self, mut jit: Option<Box<dyn SysJitDyn>>) {
        if let Some(j) = jit.as_mut() {
            self.rr.note_jit();
            j.set_stops(&self.hooks.stops());
            // Several cores: WFE and YIELD end a turn, so the regions leave them
            // to the interpreter (ADR 0042).
            j.set_yields(self.smp.is_some());
        }
        self.jit = jit;
        self.interp = Next::Jit;
        self.hot_carry.clear();
        self.hot_seed.clear();
    }

    // ---- Introspection (ADR 0027) ------------------------------------------

    /// Sets (or removes) the introspection event tracer; returns the
    /// previous one. Does not change the execution.
    pub fn set_tracer(&mut self, tracer: Option<Box<dyn Tracer>>) -> Option<Box<dyn Tracer>> {
        core::mem::replace(&mut self.hooks.tracer, tracer)
    }

    /// The tracer, with its type.
    pub fn tracer_mut<T: Tracer>(&mut self) -> Option<&mut T> {
        self.hooks.tracer_any()?.downcast_mut::<T>()
    }

    /// Turns EL0 syscall events on or off
    /// ([`crate::hooks::Event::SyscallEnter`] and `SyscallExit`).
    /// Turns the socket tap on or off (ADR 0092, [`crate::socktap`]): the
    /// bytes of TLS sockets, on every core, for
    /// [`crate::tls_secrets::TlsSecretTracer`]. Off, the queue is emptied.
    pub fn set_socket_tap(&mut self, on: bool) {
        self.tap_on = on;
        self.board.tap.set(on);
    }

    pub fn socket_tap_on(&self) -> bool {
        self.tap_on
    }

    /// The tap's events since the last call, and how many were dropped so far.
    pub fn socket_tap_take(&mut self) -> (Vec<crate::socktap::TapEvent>, u64) {
        (self.board.tap.take(), self.board.tap.dropped())
    }

    pub fn trace_syscalls(&mut self, on: bool) {
        self.hooks.syscalls = on;
        if !on {
            self.hooks.forget_pending();
        }
    }

    /// Adds an invisible breakpoint on an EL0 address; returns its number.
    /// The JIT no longer puts the address into its regions.
    pub fn add_breakpoint(&mut self, bp: Breakpoint) -> u32 {
        let id = self.hooks.add(bp);
        self.sync_stops();
        id
    }

    /// Removes a breakpoint: false if it was not there.
    pub fn remove_breakpoint(&mut self, id: u32) -> bool {
        let found = self.hooks.remove(id);
        self.sync_stops();
        found
    }

    /// The breakpoints, with their number.
    pub fn breakpoints(&self) -> Vec<(u32, Breakpoint)> {
        self.hooks.breakpoints()
    }

    fn sync_stops(&mut self) {
        let stops = self.hooks.stops();
        if let Some(j) = self.jit.as_mut() {
            j.set_stops(&stops);
        }
    }

    /// The machine read-only (registers and RAM), to read the guest
    /// between one quantum and the next.
    pub fn with_guest<R>(&self, f: impl FnOnce(&GuestView<'_>) -> R) -> R {
        let b = self.board.borrow();
        f(&GuestView { cpu: self.core0(), ram: &b.ram, steps: self.steps })
    }

    /// Core 0's state as it is now: with the cores in parallel it lives in
    /// `par` (ADR 0042) and `cpu` is left empty, so the introspection (the
    /// memory scanner's freezer, the TLS search) would read zero registers
    /// and find no kernel (ADR 0109).
    fn core0(&self) -> &Cpu {
        self.par.as_ref().map_or(&self.cpu, |p| &p.cpu)
    }

    /// Like [`Machine::with_guest`], without taking the devices' lock: the
    /// RAM as the cores read it, while they may be running (ADR 0092). For a
    /// long read whose result does not depend on a consistent moment (the
    /// TLS memory search: a candidate counts only if it opens a record), so
    /// the other cores' device accesses are not held for its duration.
    pub fn with_guest_unlocked<R>(&self, f: impl FnOnce(&GuestView<'_>) -> R) -> R {
        f(&GuestView { cpu: self.core0(), ram: self.board.ram(), steps: self.steps })
    }

    /// Measurement counters ([`Perf`]).
    pub fn perf(&self) -> Perf {
        self.perf
    }

    /// Starts kernel and user accounting ([`kstats::KStats`]; research, no
    /// effect on execution). The counters start from zero.
    pub fn kstats_enable(&mut self) {
        self.kstats = Some(Box::default());
    }

    /// The kernel and user counters, if enabled.
    pub fn kstats(&self) -> Option<&kstats::KStats> {
        self.kstats.as_deref()
    }

    /// The kernel and user counters as one list ([`kstats::KStats::flat`])
    /// followed by the MMU's table walks (EL0, EL1), if enabled.
    pub fn kstats_flat(&self) -> Option<Vec<u64>> {
        let k = self.kstats.as_deref()?;
        let mut v = k.flat();
        v.extend_from_slice(&self.mmu.walks);
        v.extend(k.time_ms.iter().map(|ms| (ms * 1000.0) as u64));
        Some(v)
    }

    /// The host clock (ms) for the kernel and user host time
    /// ([`kstats::KStats::time_ms`]; measurements only, never machine state).
    pub fn kstats_set_clock(&mut self, clock: fn() -> f64) {
        if let Some(k) = self.kstats.as_deref_mut() {
            k.clock = Some(clock);
        }
    }

    /// JIT counters, if active.
    pub fn jit_stats(&self) -> Option<SysJitStats> {
        // With the cores in parallel, core 0's JIT is in its parallel state.
        match &self.par {
            Some(p) => p.jit.as_ref().map(|j| j.stats()),
            None => self.jit.as_ref().map(|j| j.stats()),
        }
    }

    /// The starts of the regions the JIT has compiled (ADR 0063); empty
    /// without the JIT. Host-side knowledge only: not part of the state.
    pub fn jit_hot_starts(&self) -> Vec<(u64, u8)> {
        let Some(j) = self.jit.as_ref() else { return Vec::new() };
        let mut keys = j.hot_starts();
        keys.extend_from_slice(&self.hot_carry);
        keys.sort_unstable();
        keys.dedup();
        keys
    }

    /// Before a change of the JIT's mode (turns and parallel, ADR 0042),
    /// which forgets every block: the starts it compiled, kept for the hint.
    pub(crate) fn keep_hot(&mut self, jit: &dyn SysJitDyn) {
        self.hot_carry.extend(jit.hot_starts());
        self.hot_carry.sort_unstable();
        self.hot_carry.dedup();
    }

    /// After the change: what was hot is hot again (compiled at its next
    /// entry, as with the hint of ADR 0063), not after the threshold.
    pub(crate) fn reseed_hot(&self, jit: &mut dyn SysJitDyn) {
        jit.seed_hot(&self.hot_carry);
        jit.seed_hot(&self.hot_seed);
    }

    /// Makes these region starts hot at once (ADR 0063): they are compiled
    /// the first time they are entered instead of after the threshold. The
    /// execution does not change (same instructions, same interrupts), only
    /// which tier runs it.
    pub fn jit_seed_hot(&mut self, keys: &[(u64, u8)]) {
        if let Some(j) = self.jit.as_mut() {
            j.seed_hot(keys);
            self.hot_seed = keys.to_vec();
        }
    }

    /// Interpreter instructions per class, if the JIT counts them
    /// (`SysJitConfig::profile`).
    pub fn jit_profile(&self) -> Option<&vetro_jit::Profile> {
        self.jit.as_ref().and_then(|j| j.profile())
    }

    /// With the JIT's profile: the instructions its regions executed by how
    /// their code runs and by class, and the `hot` hottest base blocks
    /// (`SysJit::path_report`, measurements).
    pub fn jit_path_report(&mut self, n: usize, hot: usize) -> Option<String> {
        self.jit.as_mut().and_then(|j| j.path_report(n, hot))
    }

    /// With the cores in parallel, services the GPU only on the host's
    /// thread, core 0's (ADR 0069): its renderer draws with a context that
    /// belongs to that thread (WebGL in the page's Worker). Another core that
    /// touches the GPU leaves it to core 0 and kicks it. No effect with the
    /// cores in turns; host configuration, not in snapshots.
    pub fn set_gpu_on_host_thread(&self, on: bool) {
        let Some(slot) = self.slots.gpu else { return };
        let mut b = self.board.borrow_mut();
        if on {
            b.host_slots |= 1 << slot;
        } else {
            b.host_slots &= !(1 << slot);
        }
    }

    /// Slots of the attached virtio devices.
    pub fn slots(&self) -> Slots {
        self.slots
    }

    /// Acts on the virtio device in slot `slot`, of type `T`. The device
    /// is serviced before the next instruction (host events, data and
    /// configuration changes reach the guest).
    ///
    /// A closure cannot be recorded: during a recording (M10, ADR 0019)
    /// the access ends up in the log as an opaque event, and the replay
    /// stops there. Inputs go through [`Machine::input`]; reads through
    /// [`Machine::device_view`]; the data of an awaited disk through
    /// [`Machine::host_link`].
    pub fn device<T: VirtioDevice, R>(
        &mut self,
        slot: Option<u32>,
        f: impl FnOnce(&mut T) -> R,
    ) -> Option<R> {
        self.note_opaque(slot);
        self.device_raw(slot, f)
    }

    /// Like [`Machine::device`], for the external links of a device that
    /// are not guest inputs: the data of a disk the machine is waiting for
    /// ([`Stop::Blocked`], ADR 0014; guest time is stopped, and in replay
    /// the disk must give the same data). Not recorded.
    pub fn host_link<T: VirtioDevice, R>(
        &mut self,
        slot: Option<u32>,
        f: impl FnOnce(&mut T) -> R,
    ) -> Option<R> {
        self.device_raw(slot, f)
    }

    /// The virtio device in slot `slot`, read-only, with no effect on the
    /// machine.
    pub fn device_view<T: VirtioDevice, R>(&self, slot: Option<u32>, f: impl FnOnce(&T) -> R) -> Option<R> {
        let b = self.board.borrow();
        Some(f(b.virt.virtio(slot?)?.device_as::<T>()?))
    }

    /// The GPU, read-only (image, cursor, resources).
    pub fn gpu_view<R>(&self, f: impl FnOnce(&VirtioGpu) -> R) -> Option<R> {
        self.device_view(self.slots.gpu, f)
    }

    /// virtio-vsock, read-only (connection state, ready bytes).
    pub fn vsock_view<R>(&self, f: impl FnOnce(&VirtioVsock) -> R) -> Option<R> {
        self.device_view(self.slots.vsock, f)
    }

    fn device_raw<T: VirtioDevice, R>(
        &mut self,
        slot: Option<u32>,
        f: impl FnOnce(&mut T) -> R,
    ) -> Option<R> {
        let mut b = self.board.borrow_mut();
        let slot = slot?;
        let d = b.virt.virtio_mut(slot)?.device_as_mut::<T>()?;
        let r = f(d);
        b.virtio_dirty = true;
        // Another core may service the rest before core 0 looks (ADR 0069).
        b.host_slot_touched(slot);
        Some(r)
    }

    /// The GPU, if present.
    pub fn gpu<R>(&mut self, f: impl FnOnce(&mut VirtioGpu) -> R) -> Option<R> {
        self.device(self.slots.gpu, f)
    }

    /// The keyboard, if present.
    pub fn keyboard<R>(&mut self, f: impl FnOnce(&mut VirtioInput) -> R) -> Option<R> {
        self.device(self.slots.keyboard, f)
    }

    /// The tablet or the touchscreen, if present.
    pub fn pointer<R>(&mut self, f: impl FnOnce(&mut VirtioInput) -> R) -> Option<R> {
        self.device(self.slots.pointer, f)
    }

    /// The network stack (with the sinkhole), if there is virtio-net: event
    /// log, connections and recorded bytes, statistics. After the access the
    /// stack is polled (`poll`) before the next instruction, so whatever
    /// the host changes upstream reaches the guest.
    ///
    /// Like [`Machine::device`], during a recording it is an opaque access:
    /// host connections go through [`Machine::input`] with
    /// [`Input::HostNet`](crate::record::Input::HostNet).
    pub fn net<R>(&mut self, f: impl FnOnce(&mut NetStack) -> R) -> Option<R> {
        self.note_opaque(self.slots.net);
        self.net_raw(f)
    }

    fn net_raw<R>(&mut self, f: impl FnOnce(&mut NetStack) -> R) -> Option<R> {
        self.net_input_link(|l| f(&mut l.stack))
    }

    /// The network link (stack and host frames) as an input: the device is
    /// serviced and the stack is polled (`poll`) before the next
    /// instruction.
    fn net_input_link<R>(&mut self, f: impl FnOnce(&mut NetLink) -> R) -> Option<R> {
        let r =
            self.device_raw(self.slots.net, |d: &mut VirtioNet| d.backend_as_mut::<NetLink>().map(f))??;
        self.net_deadline = Some(0);
        self.timer_deadline = Some(0);
        Some(r)
    }

    /// Where the interrupts and the virtio queues are, as text (ADR 0106):
    /// for a page whose adb went silent, what the devices and the cores see.
    /// The cores' shared state (on, IRQ line, kicks, WFI wake time, timer
    /// deadline, horizon), each core's GIC CPU interface, and per virtio
    /// device its status, InterruptStatus, the GIC state of its SPI and its
    /// queues' indices (the device's and the guest's rings); then the
    /// network stack's host connections (TCP sequence state). Reads only:
    /// no effect on the machine, any time, cores in parallel or not.
    pub fn irq_diag(&self) -> String {
        use vetro_platform::virtio::mmio::VirtioMmio;
        let b = self.board.borrow();
        let mut s = format!(
            "steps={} cntpct={} cores in parallel: {}\n{}",
            self.steps,
            b.cntpct,
            self.is_parallel() as u8,
            b.cores.debug_text()
        );
        let gic = b.virt.gic();
        for c in 0..gic.cpus() {
            s += &format!("\ngic {}", gic.debug_cpu(c));
        }
        let named = [
            ("gpu", self.slots.gpu),
            ("keyboard", self.slots.keyboard),
            ("pointer", self.slots.pointer),
            ("net", self.slots.net),
            ("vsock", self.slots.vsock),
            ("snd", self.slots.snd),
        ];
        let ram = crate::board::RamRef(&b.ram);
        for k in 0..vetro_platform::map::VIRTIO_SLOTS as u32 {
            let Some(t) = b.virt.virtio(k).filter(|t: &&VirtioMmio| t.device().is_some()) else { continue };
            let name = named.iter().find(|(_, s)| *s == Some(k)).map_or("disk/other", |(n, _)| n);
            let intid = vetro_platform::map::SPI_BASE + vetro_platform::map::VIRTIO_SPI_BASE + k;
            s += &format!(
                "\nvirtio slot {k} ({name}): status={:#x} interrupt_status={:#x} error={:?}; {}",
                t.status(),
                t.interrupt_status(),
                t.last_error(),
                gic.debug_irq(0, intid).unwrap_or_default()
            );
            for q in 0.. {
                let Some(vq) = t.queue(q) else { break };
                s += &format!("\n  queue {q}: {}", vq.debug(&ram));
            }
        }
        drop(b);
        if let Some(conns) = self.net_view(|n| {
            n.host_conns()
                .filter_map(|id| n.host_conn_debug(id).map(|d| format!("\nhost conn {id:?}: {d}")))
                .collect::<String>()
        }) {
            s += &conns;
        }
        s
    }

    /// The network stack, read-only (log, connections, sinkhole bytes), with
    /// no effect on the machine: it can be called at any time without
    /// changing the execution.
    pub fn net_view<R>(&self, f: impl FnOnce(&NetStack) -> R) -> Option<R> {
        let b = self.board.borrow();
        let d = b.virt.virtio(self.slots.net?)?.device_as::<VirtioNet>()?;
        Some(f(&d.backend_as::<NetLink>()?.stack))
    }

    /// Turns on or off the capture of Ethernet frames at the virtio-net
    /// boundary (M7, ADR 0016). Observation only: the execution stays the
    /// same, and the capture does not go into snapshots. `false` if the
    /// machine has no network.
    pub fn net_tap(&mut self, on: bool) -> bool {
        self.net_link(|l| l.set_tap(on)).is_some()
    }

    /// The frames captured by [`Machine::net_tap`] since the last call, in
    /// order, with their instant in virtual time. Does not change the execution.
    pub fn net_tap_take(&mut self) -> Vec<TappedFrame> {
        self.net_link(NetLink::take_tapped).unwrap_or_default()
    }

    /// The frames the guest's connections produced for the network gateway
    /// since the last call (ADR 0048), encoded as on the gateway's wire.
    /// An output: taking them does not change the execution (in replay they
    /// are produced again and must be discarded).
    pub fn relay_take(&mut self) -> Vec<Vec<u8>> {
        self.net_link(|l| {
            l.stack
                .upstream_mut()
                .take_outbox()
                .iter()
                .map(|f| f.encode_from(vetro_net::Side::Machine))
                .collect()
        })
        .unwrap_or_default()
    }

    /// The virtio-net backend without marking the devices to be serviced.
    fn net_link<R>(&mut self, f: impl FnOnce(&mut NetLink) -> R) -> Option<R> {
        let mut b = self.board.borrow_mut();
        let d = b.virt.virtio_mut(self.slots.net?)?.device_as_mut::<VirtioNet>()?;
        Some(f(d.backend_as_mut::<NetLink>()?))
    }

    /// virtio-vsock, if present.
    pub fn vsock<R>(&mut self, f: impl FnOnce(&mut VirtioVsock) -> R) -> Option<R> {
        self.device(self.slots.vsock, f)
    }

    /// virtio-snd, if present.
    pub fn snd<R>(&mut self, f: impl FnOnce(&mut VirtioSnd) -> R) -> Option<R> {
        self.device(self.slots.snd, f)
    }

    /// Drains interleaved stereo `f32` audio samples from virtio-snd's
    /// [`RingAudio`] backend without marking virtio dirty: returns
    /// `(samples_written, sample_rate_hz)`.
    pub fn audio_take(&mut self, out: &mut [f32]) -> (usize, u32) {
        let Some(slot) = self.slots.snd else { return (0, 0) };
        let mut b = self.board.borrow_mut();
        b.virt
            .virtio_mut(slot)
            .and_then(|t| t.device_as_mut::<VirtioSnd>())
            .and_then(|d| d.backend_as_mut::<RingAudio>())
            .map(|r| r.take(out))
            .unwrap_or((0, 0))
    }

    /// Current virtio-snd playback sample rate in Hz (0 if no sound device).
    pub fn audio_rate(&self) -> u32 {
        let Some(slot) = self.slots.snd else { return 0 };
        let mut b = self.board.borrow_mut();
        b.virt
            .virtio_mut(slot)
            .and_then(|t| t.device_as_mut::<VirtioSnd>())
            .and_then(|d| d.backend_as_mut::<RingAudio>())
            .map(|r| r.sample_rate())
            .unwrap_or(0)
    }

    pub(super) fn refresh_snd_deadline(&mut self) {
        let Some(slot) = self.slots.snd else {
            self.snd_deadline = None;
            return;
        };
        let b = self.board.borrow();
        let next_ns =
            b.virt.virtio(slot).and_then(|t| t.device_as::<VirtioSnd>()).and_then(|d| d.next_deadline_ns());
        self.snd_deadline = next_ns.map(|ns| Self::cnt_at_ns(ns).max(b.cntpct + 1));
    }

    fn ns_at_cnt(cnt: u64) -> u64 {
        (u128::from(cnt) * 1_000_000_000 / u128::from(map::CNTFRQ_HZ)) as u64
    }

    fn cnt_at_ns(ns: u64) -> u64 {
        let c = (u128::from(ns) * u128::from(map::CNTFRQ_HZ)).div_ceil(1_000_000_000);
        c.min(u128::from(u64::MAX)) as u64
    }

    /// Loads an arm64 Linux kernel (`Image`) with initramfs and command line,
    /// like QEMU's `-kernel/-initrd/-append`: copies the pieces into RAM,
    /// generates the device tree and prepares the entry registers.
    pub fn load_linux(
        &mut self,
        image: &[u8],
        initrd: Option<&[u8]>,
        bootargs: &str,
    ) -> Result<BootPlan, BootError> {
        let ram_size = self.board.borrow().ram.size();
        let ram = RamConfig::virt(ram_size);
        let initrd_len = initrd.map(|i| i.len() as u64);
        // The initramfs position does not depend on the DTB: a first plan
        // fixes it, then the DTB is generated and the plan redone with its length.
        let first = boot::plan(ram, image, initrd_len, 0)?;
        let dtb = virt_dtb(&VirtDtbConfig {
            cpus: self.ncpu as u32,
            ram_size,
            bootargs: bootargs.to_string(),
            initrd: first.initrd.map(|r| (r.addr, r.end())),
            seed: Some(self.seed),
            pad_to: vetro_platform::fdt::QEMU_FDT_SIZE,
            ..VirtDtbConfig::default()
        });
        let plan = boot::plan(ram, image, initrd_len, dtb.len() as u64)?;
        {
            let b = self.board.borrow();
            for (pa, bytes) in plan.segments(image, initrd, &dtb) {
                assert!(b.ram.write(pa, bytes), "segment outside RAM: the plan rules it out");
            }
        }
        let e = plan.entry;
        if let Some(s) = self.smp.as_mut() {
            // Core 0 runs the kernel; the others wait for PSCI CPU_ON.
            let n = s.vcpus.len();
            **s = smp::Smp::new(n);
            self.board.borrow_mut().virt.set_current_cpu(0);
            self.wfi_pending = false;
            self.interp = Next::Jit;
            self.set_time_cores(1);
        }
        self.cpu.reset_system(SysConfig::default());
        self.cpu.pc = e.pc;
        self.cpu.x = [0; 31];
        self.cpu.x[..4].copy_from_slice(&e.x);
        Ok(plan)
    }

    /// Loads kernel, initrd and command line prepared by the Android
    /// bootloader ([`crate::android`]): like [`Machine::load_linux`] with the
    /// pieces taken from `boot.img`, `vendor_boot.img` and `init_boot.img`.
    pub fn load_android(&mut self, boot: &crate::android::AndroidBoot) -> Result<BootPlan, BootError> {
        self.load_linux(&boot.kernel, boot.initrd(), &boot.cmdline)
    }

    /// Queues bytes on the console (PL011) as if they came from the keyboard:
    /// [`Machine::input`] with [`Input::Console`](crate::record::Input::Console).
    pub fn console_input(&mut self, bytes: &[u8]) {
        self.input(crate::record::Input::Console(bytes.to_vec()));
    }

    /// Drives an input line of the PL061 GPIO (line 3 is the power
    /// button): [`Machine::input`] with
    /// [`Input::Gpio`](crate::record::Input::Gpio).
    pub fn gpio_input(&mut self, line: u32, level: bool) {
        self.input(crate::record::Input::Gpio { line, level });
    }

    /// Consumes the console output.
    pub fn console_output(&mut self) -> Vec<u8> {
        self.drain_console();
        core::mem::take(&mut self.console.buf)
    }

    /// A virtio-blk request is waiting for data from the host ([`Stop::Blocked`]).
    pub fn blocked(&self) -> bool {
        self.board.borrow().host_wait
    }

    /// Guest time in nanoseconds (10 ns per nominal step: one instruction
    /// per core at speed 1).
    pub fn guest_ns(&self) -> u64 {
        self.clock() / self.rate() * 10
    }

    fn sync_irqs(&mut self) {
        self.perf.syncs += 1;
        let now = self.now();
        let mut b = self.board.borrow_mut();
        b.cntpct = now;
        let net_due = self.net_deadline.is_some_and(|d| b.cntpct >= d);
        let snd_due = self.snd_deadline.is_some_and(|d| b.cntpct >= d);
        if let Some(slot) = self.slots.net
            && (net_due || b.virtio_dirty)
        {
            let now = net::micros(b.cntpct);
            let link = b
                .virt
                .virtio_mut(slot)
                .and_then(|t| t.device_as_mut::<VirtioNet>())
                .and_then(|d| d.backend_as_mut::<NetLink>())
                .expect("virtio-net with NetLink in the network slot");
            link.now = now;
            if net_due {
                link.stack.poll(now);
                if link.stack.pending_frames() > 0 {
                    b.virtio_dirty = true;
                }
            }
        }
        if let Some(slot) = self.slots.snd
            && (snd_due || b.virtio_dirty)
        {
            let now_ns = Self::ns_at_cnt(b.cntpct);
            if let Some(snd) = b.virt.virtio_mut(slot).and_then(|t| t.device_as_mut::<VirtioSnd>()) {
                snd.set_now_ns(now_ns);
            }
            if snd_due {
                b.virtio_dirty = true;
            }
        }
        let serviced = b.virtio_dirty;
        if serviced {
            self.perf.services += 1;
            b.service_virtio();
        }
        if let Some(slot) = self.slots.net
            && (net_due || serviced)
        {
            let link = b
                .virt
                .virtio_mut(slot)
                .and_then(|t| t.device_as_mut::<VirtioNet>())
                .and_then(|d| d.backend_as_mut::<NetLink>())
                .expect("virtio-net with NetLink in the network slot");
            // Never in the past: a deadline already reached repeats at the
            // next counter tick.
            self.net_deadline = link.stack.next_deadline().map(|t| net::counter_at(t).max(b.cntpct + 1));
        }
        if let Some(slot) = self.slots.snd
            && (snd_due || serviced)
        {
            let next_ns = b
                .virt
                .virtio(slot)
                .and_then(|t| t.device_as::<VirtioSnd>())
                .and_then(|d| d.next_deadline_ns());
            self.snd_deadline = next_ns.map(|ns| Self::cnt_at_ns(ns).max(b.cntpct + 1));
        }
        b.update_irqs();
        let timer = b.virt.timer().next_deadline(b.cntpct);
        let min_opt = |a: Option<u64>, c: Option<u64>| match (a, c) {
            (Some(x), Some(y)) => Some(x.min(y)),
            (x, y) => x.or(y),
        };
        self.timer_deadline = min_opt(min_opt(timer, self.net_deadline), self.snd_deadline);
    }

    /// Steps the JIT can execute now without changing anything compared to
    /// the interpreter, up to `end`: none if the interpreter would take
    /// an interrupt (or PSTATE.IL, or a misaligned PC), otherwise up to the
    /// next timer deadline (there the interpreter updates the interrupt
    /// lines before the instruction).
    fn jit_budget(&mut self, end: u64) -> Option<u64> {
        let s = &self.cpu.sys;
        if s.il || self.cpu.pc & 3 != 0 {
            return None;
        }
        // PSTATE.I and PSTATE.A (bits 7 and 8 of DAIF), like `take_interrupt`.
        if s.daif & 1 << 7 == 0 && Env::new(&self.board, self.current_cpu()).irq_line() {
            return None;
        }
        if s.daif & 1 << 8 == 0 && s.serror_pending.is_some() {
            return None;
        }
        let mut limit = end - self.steps;
        if let Some(d) = self.timer_deadline {
            let at = self.steps_at(d);
            if at <= self.steps {
                return None;
            }
            limit = limit.min(at - self.steps);
        }
        Some(limit)
    }

    /// Executes at most `budget` instructions. During a replay (M10) the
    /// instructions stop at every log event to apply it, and at the end of
    /// the recording ([`Machine::replay_status`]).
    pub fn run(&mut self, budget: u64) -> Stop {
        if self.par.is_some() {
            return self.run_parallel(budget);
        }
        if self.rr.replaying() {
            return self.run_replay(budget);
        }
        let stop = self.run_quantum(budget);
        if let Some(k) = self.kstats.as_deref_mut() {
            k.pause(self.cpu.sys.el);
        }
        if self.rr.recording() {
            self.after_quantum();
        }
        stop
    }

    /// A quantum of at most `budget` instructions, with no recording or
    /// replay.
    fn run_quantum(&mut self, budget: u64) -> Stop {
        let end = self.steps.saturating_add(budget);
        if self.smp.is_some() {
            return self.run_smp(end);
        }
        match self.run_cpu(end) {
            Exit::Stop(s) => s,
            // Only with several cores.
            Exit::Yield | Exit::Off => unreachable!("one core: no turns"),
        }
    }

    /// Several cores (ADR 0042, [`smp`]): turns in round robin up to `end`.
    /// Where a turn ends depends only on the clock and on the guest, so the
    /// host's quanta never change the interleaving.
    fn run_smp(&mut self, end: u64) -> Stop {
        loop {
            if self.steps >= end {
                return Stop::Budget;
            }
            let s = self.smp.as_ref().expect("several cores");
            if self.steps >= s.turn_end || !s.vcpus[s.cur].on {
                let Some(k) = s.next_on() else {
                    return Stop::PowerOff;
                };
                self.switch_to(k);
            }
            let turn_end = self.smp.as_ref().expect("several cores").turn_end;
            match self.run_cpu(end.min(turn_end)) {
                Exit::Stop(Stop::Budget) => {}
                Exit::Yield => self.end_turn(),
                Exit::Off => {
                    let s = self.smp.as_mut().expect("several cores");
                    s.vcpus[s.cur].on = false;
                    self.end_turn();
                    let k = self.cores_on();
                    self.set_time_cores(k);
                }
                Exit::Stop(other) => return other,
            }
        }
    }

    fn end_turn(&mut self) {
        let steps = self.steps;
        self.smp.as_mut().expect("several cores").turn_end = steps;
    }

    /// Makes core `k` the running one and starts its turn.
    fn switch_to(&mut self, k: usize) {
        let s = self.smp.as_mut().expect("several cores");
        let c = s.cur;
        if k != c {
            let parked = &mut s.vcpus[c];
            core::mem::swap(&mut self.cpu, &mut parked.cpu);
            parked.interp = self.interp;
            parked.wfi_pending = self.wfi_pending;
            let next = &mut s.vcpus[k];
            core::mem::swap(&mut self.cpu, &mut next.cpu);
            self.interp = next.interp;
            self.wfi_pending = next.wfi_pending;
            s.cur = k;
            let mut b = self.board.borrow_mut();
            b.virt.set_current_cpu(k);
            b.lines_changed();
            b.irq_dirty = true;
        }
        s.turn_end = self.steps.saturating_add(smp::QUANTUM);
    }

    /// PSCI CPU_ON (QEMU's `arm_set_cpu_on`): the core with affinity
    /// `target` starts at `entry` in EL1h, in its reset state, with x0 =
    /// `context`, at its next turn.
    fn psci_cpu_on(&mut self, target: u64, entry: u64, context: u64) -> i64 {
        let Some(s) = self.smp.as_mut() else {
            // One core: it is the caller, so it is on.
            return if target == vetro_platform::gic::cpu_affinity(0) {
                psci::RET_ALREADY_ON
            } else {
                psci::RET_INVALID_PARAMS
            };
        };
        let Some(i) = s.by_affinity(target) else {
            return psci::RET_INVALID_PARAMS;
        };
        if s.vcpus[i].on {
            return psci::RET_ALREADY_ON;
        }
        let mut v = smp::Vcpu::off(i);
        v.cpu.pc = entry;
        v.cpu.x[0] = context;
        v.on = true;
        s.vcpus[i] = v;
        let k = self.cores_on();
        self.set_time_cores(k);
        psci::RET_SUCCESS
    }

    /// PSCI AFFINITY_INFO at level 0: on (0) or off (1).
    fn psci_affinity_info(&self, target: u64) -> i64 {
        let i = match &self.smp {
            None => (target == vetro_platform::gic::cpu_affinity(0)).then_some(0),
            Some(s) => s.by_affinity(target),
        };
        match i {
            None => psci::RET_INVALID_PARAMS,
            Some(i) if self.cpu_on(i) => psci::AFFINITY_ON,
            Some(_) => psci::AFFINITY_OFF,
        }
    }

    /// The running core up to `end` (or until it stops, or ends its turn).
    fn run_cpu(&mut self, end: u64) -> Exit {
        self.sync_irqs();
        if self.blocked() {
            return Exit::Stop(Stop::Blocked);
        }
        if core::mem::take(&mut self.wfi_pending)
            && let Some(stop) = self.wait_for_interrupt(end)
        {
            return Exit::Stop(stop);
        }
        let smp = self.smp.is_some();
        let core = self.current_cpu();
        if let Some(k) = self.kstats.as_deref_mut() {
            k.tick(self.cpu.sys.el);
        }
        // The cold run goes on with plain steps (`step_plain`) up to this
        // instruction count (exclusive; 0: whole steps).
        let mut plain_until = 0;
        // The last step was a plain one (CNTPCT not written for it).
        let mut plain_last = false;
        // The page plain steps fetch from (`step_plain`).
        let mut code = None;
        while self.steps < end {
            if self.steps < plain_until {
                if let Some((ev, more)) = self.step_plain(core, &mut code) {
                    plain_last = true;
                    if !more {
                        plain_until = 0;
                    }
                    if let SysEvent::Unimplemented { raw, what } = ev {
                        self.steps -= 1;
                        self.set_clock_at(self.steps);
                        return Exit::Stop(Stop::Unimplemented { pc: self.cpu.pc, raw, what });
                    }
                    // Executed, or an exception taken: nothing else to do.
                    continue;
                }
                // Not a plain instruction: a whole step, as before.
                plain_until = 0;
            }
            plain_last = false;
            code = None;
            let now = self.now();
            {
                let mut b = self.board.borrow_mut();
                b.cntpct = now;
                let crossed = self.timer_deadline.is_some_and(|d| now >= d);
                if b.irq_dirty || b.virtio_dirty || crossed {
                    drop(b);
                    self.sync_irqs();
                    if self.blocked() {
                        return Exit::Stop(Stop::Blocked);
                    }
                }
            }
            if self.interp == Next::Jit
                && self.jit.is_some()
                && let Some(limit) = self.jit_budget(end)
            {
                // The clock for MRS CNTPCT/CNTVCT inside regions: the counter
                // is that of clock / rate (several cores, ADR 0042; the guest
                // CPU speed, ADR 0051).
                let (clock, rate) = (self.clock(), self.rate());
                let jit = self.jit.as_mut().expect("checked above");
                let cntvoff = self.board.borrow().virt.timer().cntvoff;
                jit.set_time(vetro_jit::Clock { div: rate, ..vetro_jit::Clock::new(clock, cntvoff) });
                let mut phys = Phys::single(&self.board, core, &mut self.waits);
                let el = self.cpu.sys.el;
                let r = jit.run(&mut self.cpu, &mut self.mmu, &mut phys, limit);
                self.steps += r.steps;
                if let Some(k) = self.kstats.as_deref_mut() {
                    // One EL per run: exceptions and ERET end it.
                    k.ran(core, el, r.steps, false);
                    k.tick(self.cpu.sys.el);
                }
                self.interp = if r.next == Next::Jit && r.steps == 0 { Next::One } else { r.next };
                if r.steps > 0 {
                    continue;
                }
            }
            let old_pc = self.cpu.pc;
            let old_el = self.cpu.sys.el;
            let hooked = self.hooks.armed();
            let tapped = self.tap_on;
            let pre = if hooked { self.hooks.pre(&self.cpu) } else { None };
            if let Some(jit) = self.jit.as_mut()
                && jit.profiling()
            {
                jit.profile_step(
                    &self.cpu,
                    &mut self.mmu,
                    &mut Phys::single(&self.board, core, &mut self.waits),
                );
            }
            let daif = self.cpu.sys.daif;
            let (ev, quiet) = {
                let mut phys = Phys::single(&self.board, core, &mut self.waits);
                let mut bus = MmuBus::new(&mut self.mmu, &mut phys);
                let mut env = Env::new(&self.board, core);
                let ev = self.cpu.step_system(&mut bus, &mut env);
                // Nothing the checks of the next step look at has changed:
                // no device, timer or GIC register touched, the same
                // interrupt masks.
                (ev, !phys.mmio && !env.touched && self.cpu.sys.daif == daif)
            };
            // WFE and YIELD are executed instructions; with several cores
            // they also end the turn (below).
            let yielded = ev == SysEvent::Yield;
            let ev = if yielded { SysEvent::Executed } else { ev };
            self.steps += 1;
            self.perf.interp_steps += 1;
            self.perf.interp_cold += (self.interp == Next::Cold) as u64;
            if let Some(k) = self.kstats.as_deref_mut() {
                k.step(core, old_el, self.cpu.sys.el, &ev, self.cpu.x[8]);
            }
            // Only the steps of interest: a breakpoint at the PC, or an
            // EL change (SVC from EL0, ERET to EL0).
            if hooked && (pre.is_some() || old_el != self.cpu.sys.el) {
                let b = self.board.borrow();
                self.hooks.after(old_el, &ev, pre, &self.cpu, &b.ram, self.steps);
            }
            // The socket tap (ADR 0092), only when on and on an EL change.
            if tapped && old_el != self.cpu.sys.el {
                self.board.tap.after(old_el, &ev, &self.cpu, self.board.ram(), self.steps);
            }
            if self.interp == Next::Cold {
                // Up to the next branch (or page change, or event).
                let next = old_pc.wrapping_add(4);
                if !(ev == SysEvent::Executed && self.cpu.pc == next && next >> 12 == old_pc >> 12) {
                    self.interp = Next::Jit;
                } else if quiet && !hooked && !tapped && !self.jit.as_ref().is_some_and(|j| j.profiling()) {
                    // The cold run goes on with plain steps (`step_plain`):
                    // nothing a whole step checks can change before the next
                    // timer deadline, unless an instruction is not plain.
                    plain_until = self.plain_limit(end);
                }
            } else {
                self.interp = Next::Jit;
            }
            match ev {
                SysEvent::Executed | SysEvent::Exception { .. } => {
                    if yielded && smp {
                        return Exit::Yield;
                    }
                }
                SysEvent::Yield => unreachable!("mapped to Executed above"),
                SysEvent::WaitForInterrupt => {
                    if let Some(stop) = self.wait_for_interrupt(end) {
                        return Exit::Stop(stop);
                    }
                }
                SysEvent::Hvc(_) | SysEvent::Smc(_) => {
                    let x = [self.cpu.x[0], self.cpu.x[1], self.cpu.x[2], self.cpu.x[3]];
                    match psci::call(x) {
                        Call::Ret(v) => self.cpu.x[0] = v as u64,
                        Call::Suspend => {
                            self.cpu.x[0] = 0;
                            if let Some(stop) = self.wait_for_interrupt(end) {
                                return Exit::Stop(stop);
                            }
                        }
                        Call::CpuOn { target, entry, context } => {
                            self.cpu.x[0] = self.psci_cpu_on(target, entry, context) as u64;
                        }
                        Call::AffinityInfo { target } => {
                            self.cpu.x[0] = self.psci_affinity_info(target) as u64;
                        }
                        // CPU_OFF of the only core powers the machine off.
                        Call::CpuOff if smp => return Exit::Off,
                        Call::CpuOff | Call::SystemOff => return Exit::Stop(Stop::PowerOff),
                        Call::SystemReset => return Exit::Stop(Stop::Reset),
                    }
                }
                SysEvent::Unimplemented { raw, what } => {
                    self.steps -= 1;
                    return Exit::Stop(Stop::Unimplemented { pc: self.cpu.pc, raw, what });
                }
            }
        }
        if plain_last {
            // As a whole step would have left it.
            self.set_clock_at(self.steps - 1);
        }
        Exit::Stop(Stop::Budget)
    }

    /// One plain step of a cold run (ADR 0057): the next instruction if it
    /// is plain ([`Cpu::step_plain`]), with none of the checks of a whole
    /// step in `run_cpu`. Exact because the whole step before it (or a
    /// plain one) left nothing for them to find, and a plain step changes
    /// none of it: no interrupt line, device or timer (an access to a
    /// device ends the run), no PSTATE mask, no system register, and the
    /// run ends before the next timer deadline ([`Machine::plain_limit`]).
    /// CNTPCT on the board is not brought up to date: only devices and
    /// system registers read it, and the next whole step (or the end of
    /// `run_cpu`) writes it. `None`: not plain, nothing done.
    /// `Some((event, more))` once executed: `more` if the cold run goes on
    /// with plain steps (no device accessed, and the next instruction is the
    /// following one in the same page).
    ///
    /// The fetch goes through `code`, the page of the run's code: virtual
    /// page, offset of its physical page in RAM and the MMU's stamp for it
    /// ([`Mmu::stamp`]). While the stamp stays the same the translation
    /// would give the same page (the translation registers and the EL do
    /// not change in plain steps, and `code` is dropped at every whole
    /// step), so the word is read straight from RAM; the bytes are read
    /// every time, so code written meanwhile is what runs.
    #[inline]
    fn step_plain(&mut self, core: usize, code: &mut Option<CodePage>) -> Option<(SysEvent, bool)> {
        let old_pc = self.cpu.pc;
        let mut phys = Phys::single(&self.board, core, &mut self.waits);
        let ram = self.board.ram();
        let raw = match *code {
            Some(c) if c.vpage == old_pc >> 12 && self.mmu.stamp(old_pc) == c.stamp => {
                ram.word(c.offset + (old_pc & 0xffc) as usize)
            }
            _ => {
                let mut bus = MmuBus::new(&mut self.mmu, &mut phys);
                let pa = self.cpu.plain_fetch_pa(&mut bus)?;
                let offset = ram.page_offset(pa)?;
                *code = Some(CodePage { vpage: old_pc >> 12, offset, stamp: self.mmu.stamp(old_pc) });
                ram.word(offset + (pa & 0xffc) as usize)
            }
        };
        let old_el = self.cpu.sys.el;
        let mut bus = MmuBus::new(&mut self.mmu, &mut phys);
        let ev = self.cpu.exec_plain(&mut bus, raw)?;
        let mmio = phys.mmio;
        if let Some(k) = self.kstats.as_deref_mut() {
            k.step(core, old_el, self.cpu.sys.el, &ev, self.cpu.x[8]);
        }
        self.steps += 1;
        self.perf.interp_steps += 1;
        self.perf.interp_cold += 1;
        self.perf.interp_plain += 1;
        let next = old_pc.wrapping_add(4);
        let cold = ev == SysEvent::Executed && self.cpu.pc == next && next >> 12 == old_pc >> 12;
        if !cold {
            self.interp = Next::Jit;
        }
        // After a device access the next step is a whole one: its checks
        // look at the lines and the devices again.
        Some((ev, cold && !mmio))
    }

    /// CNTPCT on the board as a whole step at instruction count `steps`
    /// writes it.
    fn set_clock_at(&mut self, steps: u64) {
        let now = counter(self.clock_at(steps) / self.rate());
        self.board.borrow_mut().cntpct = now;
    }

    /// Instruction count up to which (exclusive) a cold run may go on with
    /// plain steps: `end`, or the first count at which a whole step would
    /// find the timer deadline crossed.
    fn plain_limit(&self, end: u64) -> u64 {
        match self.timer_deadline {
            Some(d) => end.min(self.steps_at(d)),
            None => end,
        }
    }

    /// WFI: if no interrupt is ready, time jumps to the next deadline
    /// (timer or network stack); with no deadlines the machine is
    /// idle. A deadline beyond `end`, the end of the quantum, stops time
    /// there instead (`Stop::Budget`) and the WFI goes on in the next quantum:
    /// an input the host gives in between wakes the guest at that instruction
    /// instead of at the deadline, and the host's clock (the browser's real
    /// time) is never overtaken by more than a quantum. The guest sees the
    /// same thing either way: nothing happens during a WFI but interrupts.
    ///
    /// With several cores `end` is also the end of the core's turn: a core
    /// with nothing to do waits until then (the others run in the
    /// meantime), and the machine is idle only when every core that is on
    /// waits with no interrupt and no deadline.
    fn wait_for_interrupt(&mut self, end: u64) -> Option<Stop> {
        self.sync_irqs();
        if self.blocked() {
            self.wfi_pending = true;
            return Some(Stop::Blocked);
        }
        // Like a real CPU, WFI ends only with an interrupt: data arriving
        // on the UART without its interrupt enabled does not wake it.
        if self.board.borrow().virt.irq_line() {
            return None;
        }
        match self.timer_deadline {
            Some(d) if self.steps_at(d) > end => {
                // Skipped too, though the WFI goes on: whoever measures the
                // instructions really executed (the page's guest CPU speed,
                // ADR 0051) subtracts these from the clock.
                self.perf.wfi_steps += end.saturating_sub(self.steps);
                self.steps = self.steps.max(end);
                self.wfi_pending = true;
                Some(Stop::Budget)
            }
            Some(d) => {
                let to = self.steps.max(self.steps_at(d));
                self.perf.wfis += 1;
                self.perf.wfi_steps += to - self.steps;
                self.steps = to;
                self.sync_irqs();
                None
            }
            None if self.smp.is_some() && !self.others_idle() => {
                self.perf.wfi_steps += end.saturating_sub(self.steps);
                self.steps = self.steps.max(end);
                self.wfi_pending = true;
                Some(Stop::Budget)
            }
            None => Some(Stop::Idle),
        }
    }

    /// With several cores: every other core that is on waits in a WFI with
    /// no interrupt for it and no timer deadline.
    fn others_idle(&self) -> bool {
        let Some(s) = &self.smp else { return true };
        let b = self.board.borrow();
        s.vcpus.iter().enumerate().filter(|&(i, v)| i != s.cur && v.on).all(|(i, v)| {
            v.wfi_pending && !b.virt.irq_line_of(i) && b.virt.timers[i].next_deadline(b.cntpct).is_none()
        })
    }

    /// Physical start address of RAM.
    pub fn ram_base() -> u64 {
        map::RAM_BASE
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use vetro_platform::virtio::{self as vio, BlockBackend, BlockError, MemBackend, VirtioBlk};

    /// A virtio device that raises a configuration interrupt every time it
    /// is serviced while `on` (ADR 0106): a device with more work right after
    /// the guest acknowledged the last interrupt.
    struct Raiser(std::sync::Arc<core::sync::atomic::AtomicBool>);

    impl vio::VirtioDevice for Raiser {
        fn device_id(&self) -> u32 {
            vio::ID_BLOCK
        }
        fn features(&self) -> u64 {
            0
        }
        fn queue_max_sizes(&self) -> &[u16] {
            &[]
        }
        fn read_config(&self, _offset: u64, data: &mut [u8]) {
            data.fill(0);
        }
        fn service(&mut self, ctx: &mut vio::ServiceCtx<'_>) -> Result<(), vio::QueueError> {
            if self.0.load(core::sync::atomic::Ordering::SeqCst) {
                ctx.config_changed();
            }
            Ok(())
        }
        fn save_state(&self, _w: &mut vetro_snapshot::Writer) {}
        fn restore_state(&mut self, _r: &mut vetro_snapshot::Reader<'_>) -> vetro_snapshot::Result<()> {
            Ok(())
        }
    }

    /// ADR 0106, at the machine's level, with one core (cores in turns): the
    /// guest acknowledges a virtio interrupt with a store to INTERRUPT_ACK;
    /// the machine services the device after that access, the device raises
    /// the line again, and only then the lines reach the GIC. Before the fix
    /// the edge-triggered SPI saw the line high, then high: no edge, never
    /// pending again (the stall of the four-core phones, here with one core).
    #[test]
    fn virtio_interrupt_raised_right_after_the_guests_ack_is_not_lost() {
        use vetro_platform::gic::*;
        let mut m = Machine::with_devices(
            &MachineConfig { ram_size: 16 << 20, ..MachineConfig::default() },
            &Devices::none(),
        );
        let on = std::sync::Arc::new(core::sync::atomic::AtomicBool::new(false));
        let (slot, intid) = {
            let mut b = m.board.borrow_mut();
            let slot = b.virt.attach_virtio_next(Box::new(Raiser(on.clone()))).unwrap();
            let intid = map::SPI_BASE + map::VIRTIO_SPI_BASE + slot;
            let base = map::VIRTIO_BASE + u64::from(slot) * map::VIRTIO_SLOT_SIZE;
            let bus = &mut b.virt.bus;
            assert!(bus.write(base + vio::STATUS, 4, 1 | 2 | u64::from(vio::STATUS_DRIVER_OK)));
            assert!(bus.write(map::GICR_BASE + GICR_WAKER, 4, 0));
            bus.write(map::GICD_BASE + GICD_CTLR, 4, u64::from(GICD_CTLR_ENABLE_GRP1));
            let (reg, bit) = (u64::from(intid / 32) * 4, intid % 32);
            bus.write(map::GICD_BASE + GICD_IGROUPR + reg, 4, 0xFFFF_FFFF);
            bus.write(map::GICD_BASE + GICD_ISENABLER + reg, 4, 1 << bit);
            // Rising edge, as in the device tree.
            bus.write(map::GICD_BASE + GICD_ICFGR + u64::from(intid / 16) * 4, 4, 2 << ((intid % 16) * 2));
            let g = b.virt.gic_mut();
            g.write_pmr(0xF0);
            g.write_igrpen1(1);
            // The device raises its line; the interrupt is taken (IAR).
            on.store(true, core::sync::atomic::Ordering::SeqCst);
            b.service_virtio();
            b.update_irqs();
            assert_eq!(
                b.virt.gic().irq_state(intid),
                Some((true, true, false)),
                "the first interrupt is pending"
            );
            assert_eq!(b.virt.gic_mut().read_iar1(), u64::from(intid));
            // The guest's handler: str w1, [x0] (the acknowledgement); b .
            let code = [0xb900_0001u32, 0x1400_0000];
            for (i, w) in code.iter().enumerate() {
                assert!(b.ram.write(map::RAM_BASE + 4 * i as u64, &w.to_le_bytes()));
            }
            (slot, intid)
        };
        m.cpu.pc = map::RAM_BASE;
        m.cpu.x[0] = map::VIRTIO_BASE + u64::from(slot) * map::VIRTIO_SLOT_SIZE + vio::INTERRUPT_ACK;
        m.cpu.x[1] = u64::from(vio::INT_CONFIG);
        m.run(1000);
        let mut b = m.board.borrow_mut();
        assert!(
            b.virt.virtio(slot).unwrap().irq_level(),
            "the device raised the line again after the acknowledgement"
        );
        assert_eq!(
            b.virt.gic().irq_state(intid),
            Some((true, true, true)),
            "the second raise is an edge: pending while the first is active"
        );
        b.virt.gic_mut().write_eoir1(u64::from(intid));
        assert!(b.virt.irq_line_of(0), "and is delivered after the EOI");
    }

    /// ADR 0106: a machine saved right after a device raised its line (the
    /// raise not yet brought to the GIC) takes that interrupt once restored:
    /// the fall at the guest's acknowledgement is in the GIC's saved state
    /// and the raise in the device's, so no transient state is lost.
    #[test]
    fn virtio_raise_saved_before_the_lines_update_is_taken_after_restore() {
        use vetro_platform::gic::*;
        let cfg = MachineConfig { ram_size: 16 << 20, ..MachineConfig::default() };
        let build = |on: &std::sync::Arc<core::sync::atomic::AtomicBool>| {
            let m = Machine::with_devices(&cfg, &Devices::none());
            let slot = m.board.borrow_mut().virt.attach_virtio_next(Box::new(Raiser(on.clone()))).unwrap();
            (m, slot)
        };
        let on = std::sync::Arc::new(core::sync::atomic::AtomicBool::new(false));
        let (mut m, slot) = build(&on);
        let intid = map::SPI_BASE + map::VIRTIO_SPI_BASE + slot;
        let base = map::VIRTIO_BASE + u64::from(slot) * map::VIRTIO_SLOT_SIZE;
        {
            let mut b = m.board.borrow_mut();
            let bus = &mut b.virt.bus;
            assert!(bus.write(base + vio::STATUS, 4, 1 | 2 | u64::from(vio::STATUS_DRIVER_OK)));
            assert!(bus.write(map::GICR_BASE + GICR_WAKER, 4, 0));
            bus.write(map::GICD_BASE + GICD_CTLR, 4, u64::from(GICD_CTLR_ENABLE_GRP1));
            let (reg, bit) = (u64::from(intid / 32) * 4, intid % 32);
            bus.write(map::GICD_BASE + GICD_IGROUPR + reg, 4, 0xFFFF_FFFF);
            bus.write(map::GICD_BASE + GICD_ISENABLER + reg, 4, 1 << bit);
            bus.write(map::GICD_BASE + GICD_ICFGR + u64::from(intid / 16) * 4, 4, 2 << ((intid % 16) * 2));
            let g = b.virt.gic_mut();
            g.write_pmr(0xF0);
            g.write_igrpen1(1);
            on.store(true, core::sync::atomic::Ordering::SeqCst);
            b.service_virtio();
            b.update_irqs();
            assert_eq!(b.virt.gic_mut().read_iar1(), u64::from(intid));
            on.store(false, core::sync::atomic::Ordering::SeqCst);
            // The guest acknowledges (str w1, [x0]; b .) and ends the interrupt.
            for (i, w) in [0xb900_0001u32, 0x1400_0000].iter().enumerate() {
                assert!(b.ram.write(map::RAM_BASE + 4 * i as u64, &w.to_le_bytes()));
            }
        }
        m.cpu.pc = map::RAM_BASE;
        m.cpu.x[0] = base + vio::INTERRUPT_ACK;
        m.cpu.x[1] = u64::from(vio::INT_CONFIG);
        m.run(1000);
        {
            let mut b = m.board.borrow_mut();
            b.virt.gic_mut().write_eoir1(u64::from(intid));
            assert_eq!(b.virt.gic().irq_state(intid), Some((true, false, false)));
            // More work: the device raises its line, the lines not updated yet.
            on.store(true, core::sync::atomic::Ordering::SeqCst);
            b.service_virtio();
            on.store(false, core::sync::atomic::Ordering::SeqCst);
            assert!(b.virt.virtio(slot).unwrap().irq_level());
            assert_eq!(b.virt.gic().irq_state(intid), Some((true, false, false)), "not in the GIC yet");
        }
        let saved = m.save();
        let off = std::sync::Arc::new(core::sync::atomic::AtomicBool::new(false));
        let (mut r, _) = build(&off);
        r.load_state(&saved).unwrap();
        r.run(100);
        let b = r.board.borrow_mut();
        assert_eq!(
            b.virt.gic().irq_state(intid),
            Some((true, true, false)),
            "the restored machine takes the interrupt"
        );
        assert!(b.virt.irq_line_of(0));
    }

    /// ADR 0106: the diagnostics name every core, its GIC interface, and
    /// each virtio device with its SPI's state and queues; reading them
    /// changes nothing.
    #[test]
    fn irq_diag_names_cores_devices_and_queues() {
        let cfg = MachineConfig { ram_size: 16 << 20, cpus: 2, ..MachineConfig::default() };
        let m = Machine::with_devices(&cfg, &Devices::default());
        let steps = m.steps;
        let t = m.irq_diag();
        assert!(t.contains("\ncore 0: on=1") && t.contains("\ncore 1: on=0"), "{t}");
        assert!(t.contains("\ngic core 0:") && t.contains("\ngic core 1:"), "{t}");
        let net = t.lines().find(|l| l.contains("(net)")).expect("the network device");
        let spi = map::SPI_BASE + map::VIRTIO_SPI_BASE + m.slots.net.unwrap();
        assert!(net.contains(&format!("intid {spi}: enabled=0 pending=0")), "{net}");
        assert!(t.contains("  queue 0: not ready") && t.contains("  queue 1: not ready"), "{t}");
        assert_eq!(m.steps, steps);
    }

    /// WFI with bytes arriving on the UART but without its interrupt: no
    /// wakeup, and with no timer deadlines the machine is idle (before, it
    /// spun idly one instruction at a time).
    #[test]
    fn wfi_non_si_sveglia_senza_interrupt() {
        let mut m = Machine::new(&MachineConfig { ram_size: 1 << 20, ..MachineConfig::default() });
        let code = [0xd503_207fu32, 0x1400_0000]; // wfi; b .
        {
            let b = m.board.borrow_mut();
            for (i, w) in code.iter().enumerate() {
                assert!(b.ram.write(map::RAM_BASE + 4 * i as u64, &w.to_le_bytes()));
            }
        }
        m.cpu.pc = map::RAM_BASE;
        m.console_input(b"x");
        assert_eq!(m.run(1_000_000), Stop::Idle);
        assert!(m.steps < 10, "stops right away, does not use up the quantum");
    }

    /// A WFI whose timer deadline is past the end of the quantum stops time at
    /// the end of the quantum (not at the deadline) and goes on in the next
    /// one; in small quanta or in one large quantum the guest ends up in the
    /// same state at the same instruction.
    #[test]
    fn wfi_stops_at_the_end_of_the_quantum() {
        // printf '...' | tools/a64asm.sh
        let code = [
            0xd51be340u32, // msr CNTV_CVAL_EL0, x0
            0xd2800021,    // mov x1, #0x1
            0xd51be321,    // msr CNTV_CTL_EL0, x1
            0xd503207f,    // wfi
            0x91000442,    // add x2, x2, #0x1
            0x14000000,    // b .
        ];
        let machine = || {
            let mut m = Machine::new(&MachineConfig { ram_size: 1 << 20, ..MachineConfig::default() });
            {
                let b = m.board.borrow_mut();
                for (i, w) in code.iter().enumerate() {
                    assert!(b.ram.write(map::RAM_BASE + 4 * i as u64, &w.to_le_bytes()));
                }
            }
            m.cpu.pc = map::RAM_BASE;
            // Deadline at CNTVCT 625 000: 1 000 000 instructions.
            m.cpu.x[0] = 625_000;
            m
        };
        let deadline = steps_for(625_000);
        let mut small = machine();
        assert_eq!(small.run(10_000), Stop::Budget);
        assert_eq!(small.steps, 10_000, "time stops at the end of the quantum, not at the deadline");
        assert_eq!(small.cpu.x[2], 0, "still in the WFI");
        // The time skipped to the end of the quantum counts as skipped, like
        // the time skipped to a deadline: only the four instructions before
        // the WFI were executed.
        assert_eq!(small.perf().wfi_steps, 10_000 - 4, "skipped steps");
        while small.steps < deadline + 100 {
            assert_eq!(small.run(10_000.min(deadline + 100 - small.steps)), Stop::Budget);
        }
        let mut large = machine();
        assert_eq!(large.run(deadline + 100), Stop::Budget);
        assert_eq!(small.steps, large.steps);
        assert_eq!(small.cpu.x[2], 1, "woken at the deadline");
        assert_eq!((small.cpu.pc, small.cpu.x), (large.cpu.pc, large.cpu.x));
    }

    /// A JIT that never has code: every block is cold, so `run_cpu` runs it
    /// with a whole step and then plain steps (ADR 0057).
    struct ColdJit;

    impl SysJitDyn for ColdJit {
        fn run(
            &mut self,
            _cpu: &mut Cpu,
            _mmu: &mut Mmu,
            _phys: &mut dyn vetro_jit::SysPhys,
            _budget: u64,
        ) -> vetro_jit::SysRun {
            vetro_jit::SysRun { steps: 0, next: Next::Cold, flushed: 0 }
        }
        fn stats(&self) -> SysJitStats {
            SysJitStats::default()
        }
        fn set_stops(&mut self, _stops: &[u64]) {}
        fn set_yields(&mut self, _on: bool) {}
    }

    /// Plain steps on cold code (ADR 0057) give exactly what whole steps
    /// give: same instructions, registers, counter and interrupts at the
    /// same instructions, quantum after quantum. The guest takes a timer
    /// interrupt that is already pending when it unmasks IRQs (taken right
    /// after the MSR DAIFClr), raises an SGI with an MMIO write to
    /// GICR_ISPENDR0 in the middle of a straight-line run (taken right after
    /// the store), rewrites an instruction ahead of it in the same run (the
    /// new one executes), and rearms the timer from its handler so that its
    /// interrupts land inside straight-line runs. Red if plain steps go
    /// past a timer deadline, past a device access, past an unmasking, or
    /// fetch a stale instruction.
    #[test]
    fn plain_steps_on_cold_code_are_whole_steps() {
        // printf '...' | tools/a64asm.sh
        let code = [
            0x10004000u32, // adr x0, 0x800 <vectors>
            0xd518c000,    // msr VBAR_EL1, x0
            0xd2a10001,    // mov x1, #0x8000000 (GICD)
            0x52800242,    // mov w2, #0x12
            0xb9000022,    // str w2, [x1]  (GICD_CTLR: ARE, EnableGrp1)
            0xd2a10161,    // mov x1, #0x80b0000 (GICR SGI frame)
            0x52a10002,    // mov w2, #0x8000000 (PPI 27, virtual timer)
            0x321f0042,    // orr w2, w2, #0x2 (SGI 1)
            0xb9008022,    // str w2, [x1, #0x80]  (IGROUPR0)
            0xb9010022,    // str w2, [x1, #0x100]  (ISENABLER0)
            0xd2801fe2,    // mov x2, #0xff
            0xd5184602,    // msr ICC_PMR_EL1, x2
            0xd2800022,    // mov x2, #0x1
            0xd518cce2,    // msr ICC_IGRPEN1_EL1, x2
            0xd2a80035,    // mov x21, #0x40010000 (IRQ log)
            0xd2a80048,    // mov x8, #0x40020000 (data)
            0x10000452,    // adr x18, 0xc8 <patch>
            0x1800042f,    // ldr w15, 0xc8 <patch>
            0x111001f0,    // add w16, w15, #0x400 (add x13, x13, #2)
            0xd53be044,    // mrs x4, CNTVCT_EL0
            0x91000c84,    // add x4, x4, #0x3
            0xd51be344,    // msr CNTV_CVAL_EL0, x4
            0xd2800022,    // mov x2, #0x1
            0xd51be322,    // msr CNTV_CTL_EL0, x2
            0xd503201f,    // nop
            0xd503201f,    // nop
            0xd503201f,    // nop
            0xd503201f,    // nop
            0xd503201f,    // nop
            0xd503201f,    // nop
            0xd503201f,    // nop
            0xd503201f,    // nop
            0xd50342ff,    // msr DAIFClr, #0x2
            0x91000463,    // add x3, x3, #0x1 (0x84: the timer interrupt is taken here)
            0x910004a5,    // loop: add x5, x5, #0x1
            0x8b0500c6,    // add x6, x6, x5
            0xca0600e7,    // eor x7, x7, x6
            0xf9000107,    // str x7, [x8]
            0xf9400109,    // ldr x9, [x8]
            0x8b0900c6,    // add x6, x6, x9
            0xf24000bf,    // tst x5, #0x1
            0x1a9001f1,    // csel w17, w15, w16, eq
            0xb9000251,    // str w17, [x18]  (rewrites `patch`)
            0xf24014bf,    // tst x5, #0x3f
            0x54000081,    // b.ne 0xc0 <skip>
            0x52800042,    // mov w2, #0x2
            0xb9020022,    // str w2, [x1, #0x200]  (GICR_ISPENDR0: SGI 1)
            0x91000718,    // add x24, x24, #0x1 (0xbc: the SGI is taken here)
            0xca0500e7,    // skip: eor x7, x7, x5
            0x91000cc6,    // add x6, x6, #0x3
            0x910005ad,    // patch: add x13, x13, #0x1
            0xaa070129,    // orr x9, x9, x7
            0xcb060129,    // sub x9, x9, x6
            0xf9000509,    // str x9, [x8, #0x8]
            0xf940050a,    // ldr x10, [x8, #0x8]
            0x8b0a0339,    // add x25, x25, x10
            0xca19035a,    // eor x26, x26, x25
            0x9100077b,    // add x27, x27, #0x1
            0x17ffffe8,    // b 0x88 <loop>
        ];
        // IRQ from the current EL with SP_ELx (VBAR + 0x280).
        let handler = [
            0xd538cc0au32, // mrs x10, ICC_IAR1_EL1
            0xd538402b,    // mrs x11, ELR_EL1
            0x92402e97,    // and x23, x20, #0xfff
            0xf8377aab,    // str x11, [x21, x23, lsl #3]
            0x91000694,    // add x20, x20, #0x1
            0xf1006d5f,    // cmp x10, #0x1b
            0x54000081,    // b.ne 0xaa8 <vectors+0x2a8>
            0xd53be04c,    // mrs x12, CNTVCT_EL0
            0x9101858c,    // add x12, x12, #0x61
            0xd51be34c,    // msr CNTV_CVAL_EL0, x12
            0xd518cc2a,    // msr ICC_EOIR1_EL1, x10
            0xd69f03e0,    // eret
        ];
        let machine = |cold: bool| {
            let mut m = Machine::new(&MachineConfig { ram_size: 1 << 20, ..MachineConfig::default() });
            {
                let b = m.board.borrow_mut();
                for (i, w) in code.iter().enumerate() {
                    assert!(b.ram.write(map::RAM_BASE + 4 * i as u64, &w.to_le_bytes()));
                }
                for (i, w) in handler.iter().enumerate() {
                    assert!(b.ram.write(map::RAM_BASE + 0xa80 + 4 * i as u64, &w.to_le_bytes()));
                }
            }
            m.cpu.pc = map::RAM_BASE;
            if cold {
                m.set_jit(Some(Box::new(ColdJit)));
            }
            m
        };
        let (mut whole, mut plain) = (machine(false), machine(true));
        let state = |m: &Machine| {
            let b = m.board.borrow();
            (m.steps, m.cpu.pc, m.cpu.x, m.cpu.sys.daif, m.cpu.sys.el, b.cntpct)
        };
        while whole.steps < 200_000 {
            assert_eq!(whole.run(997), Stop::Budget);
            assert_eq!(plain.run(997), Stop::Budget);
            assert_eq!(state(&whole), state(&plain), "at {} instructions", whole.steps);
        }
        let log = |m: &Machine| {
            let mut v = vec![0u8; 8 * 4096];
            assert!(m.board.borrow().ram.read(map::RAM_BASE + 0x1_0000, &mut v));
            v.chunks(8).map(|c| u64::from_le_bytes(c.try_into().unwrap())).collect::<Vec<_>>()
        };
        let (lw, lp) = (log(&whole), log(&plain));
        assert_eq!(lw, lp);
        let irqs = plain.cpu.x[20];
        assert!(irqs > 1000, "{irqs} interrupts");
        assert!(plain.cpu.x[24] > 20, "{} SGIs", plain.cpu.x[24]);
        assert_eq!(lp[0], map::RAM_BASE + 0x84, "the pending timer interrupt right after the unmasking");
        assert!(lp.contains(&(map::RAM_BASE + 0xbc)), "the SGI right after the MMIO store");
        // The rewritten instruction ran: add #1 and add #2 in turn.
        let x5 = plain.cpu.x[5];
        assert!(plain.cpu.x[13] > x5 && plain.cpu.x[13] < 2 * x5, "x13 {} x5 {x5}", plain.cpu.x[13]);
        // Timer interrupts inside straight-line runs, not only at their ends.
        let inside = lp.iter().filter(|&&a| a > map::RAM_BASE + 0xc0 && a < map::RAM_BASE + 0xe8).count();
        assert!(inside > 100, "{inside} interrupts inside the run after `skip`");
        let p = plain.perf();
        assert!(p.interp_plain > p.interp_steps / 2, "{} plain of {}", p.interp_plain, p.interp_steps);
        assert_eq!(whole.perf().interp_plain, 0);
    }

    /// The page cache of plain steps (ADR 0057) follows the TLB: in one
    /// straight-line run the guest maps its code page elsewhere without a
    /// TLBI, then a load whose TLB entry takes the code page's slot pushes
    /// the old translation out. The next fetch walks the tables again and
    /// runs the instruction of the new page, with whole steps and with plain
    /// steps alike. Red if plain steps keep fetching from the page they
    /// started on.
    #[test]
    fn plain_steps_fetch_through_the_tlb() {
        // printf '...' | tools/a64asm.sh
        let code = [
            0xd503201fu32, // nop
            0xd2a80101,    // mov x1, #0x40080000
            0xf2840001,    // movk x1, #0x2000 (the L3 table of the code)
            0xd2a80002,    // mov x2, #0x40000000
            0xf2828062,    // movk x2, #0x1403 (page at PA 0x40001000)
            0xf9000022,    // str x2, [x1]  (VA 0x40000000 -> PA 0x40001000, no TLBI)
            0xd2a80403,    // mov x3, #0x40200000 (same TLB slot as the code)
            0xf9400064,    // ldr x4, [x3]
            0x910004a5,    // add x5, x5, #0x1 (old page)
            0x14000000,    // b .
        ];
        let base = map::RAM_BASE;
        let machine = |cold: bool| {
            let mut m = Machine::new(&MachineConfig { ram_size: 1 << 20, ..MachineConfig::default() });
            {
                let b = m.board.borrow_mut();
                let w32 = |a: u64, w: u32| assert!(b.ram.write(a, &w.to_le_bytes()));
                let w64 = |a: u64, w: u64| assert!(b.ram.write(a, &w.to_le_bytes()));
                for (i, w) in code.iter().enumerate() {
                    w32(base + 4 * i as u64, *w);
                    // The new page: the same code but `add x5, x5, #0x64`.
                    w32(base + 0x1000 + 4 * i as u64, if i == 8 { 0x910190a5 } else { *w });
                }
                // 4 KiB granule, 39-bit VA: L1, L2, two L3 tables.
                let (l1, l2, l3a, l3b) = (base + 0x8_0000, base + 0x8_1000, base + 0x8_2000, base + 0x8_3000);
                w64(l1 + 8, l2 | 3);
                w64(l2, l3a | 3);
                w64(l2 + 8, l3b | 3);
                for i in 0..256 {
                    w64(l3a + 8 * i, (base + 0x1000 * i) | 0x403);
                }
                w64(l3b, (base + 0x7_0000) | 0x403);
            }
            let s = &mut m.cpu.sys;
            s.mair_el1 = 0xff;
            s.tcr_el1 = 25 | 1 << 23;
            s.ttbr0_el1 = base + 0x8_0000;
            s.sctlr_el1 |= 1;
            m.cpu.pc = base;
            if cold {
                m.set_jit(Some(Box::new(ColdJit)));
            }
            m
        };
        let (mut whole, mut plain) = (machine(false), machine(true));
        assert_eq!(whole.run(100), Stop::Budget);
        assert_eq!(plain.run(100), Stop::Budget);
        assert_eq!(whole.cpu.x[5], 100, "the new page's instruction");
        assert_eq!((plain.steps, plain.cpu.pc, plain.cpu.x), (whole.steps, whole.cpu.pc, whole.cpu.x));
        assert!(plain.perf().interp_plain >= 7, "{} plain steps", plain.perf().interp_plain);
    }

    /// The guest CPU speed (ADR 0051): at a change the counter goes on from
    /// its value and then needs `speed` times the instructions per tick; the
    /// conversions invert each other with a positive and a negative bias;
    /// speeds out of range change nothing.
    #[test]
    fn speed_change_keeps_the_counter_and_scales_it() {
        let mut m = Machine::new(&MachineConfig { ram_size: 1 << 20, ..MachineConfig::default() });
        m.steps = 10_000_007;
        let (c0, ns0) = (m.now(), m.guest_ns());
        assert_eq!(c0, counter(10_000_007));
        assert!(!m.set_speed(0) && !m.set_speed(MAX_SPEED + 1));
        assert_eq!((m.speed(), m.now()), (1, c0));
        assert!(m.set_speed(4));
        assert_eq!((m.speed(), m.now(), m.guest_ns()), (4, c0, ns0), "the counter goes on from where it was");
        // 4 instructions per nominal step now: 8 nominal steps are 5 ticks.
        let s0 = m.steps;
        m.steps += 4 * 800;
        assert_eq!(m.guest_ns() - ns0, 8000);
        assert!((m.now() - c0).abs_diff(500) <= 1, "{} ticks", m.now() - c0);
        // steps_at is the first instruction count at which the counter is there.
        for c in [c0 + 1, c0 + 7, c0 + 12_345, c0 + 625_000] {
            let at = m.steps_at(c);
            let mut probe = Machine::new(&MachineConfig { ram_size: 1 << 20, ..MachineConfig::default() });
            (probe.speed, probe.bias) = (m.speed, m.bias);
            probe.steps = at;
            assert!(probe.now() >= c, "c = {c}");
            probe.steps = at - 1;
            assert!(probe.now() < c, "c = {c}");
        }
        assert_eq!(m.steps_of(m.clock()), m.steps);
        assert!(m.bias > 0);
        // Slower again: the bias becomes negative, the counter still goes on.
        m.steps = s0 + 1_000_000_000;
        let c1 = m.now();
        assert!(m.set_speed(1));
        assert!(m.bias < 0, "bias {}", m.bias);
        assert_eq!(m.now(), c1);
        m.steps += 8;
        assert_eq!(m.now(), c1 + 5);
        assert_eq!(m.steps_of(m.clock()), m.steps);
        // A deadline already past is now.
        assert!(m.steps_at(1) <= m.steps);
    }

    /// With the speed raised (an input, ADR 0051) a timer deadline comes
    /// after `speed` times the instructions: from the start, and from the
    /// middle of the wait, where only what is left is stretched.
    #[test]
    fn timer_deadline_follows_the_speed() {
        // printf '...' | tools/a64asm.sh (as in `wfi_stops_at_the_end_of_the_quantum`)
        let code = [
            0xd51be340u32, // msr CNTV_CVAL_EL0, x0
            0xd2800021,    // mov x1, #0x1
            0xd51be321,    // msr CNTV_CTL_EL0, x1
            0xd503207f,    // wfi
            0x91000442,    // add x2, x2, #0x1
            0x14000000,    // b .
        ];
        let machine = || {
            let mut m = Machine::new(&MachineConfig { ram_size: 1 << 20, ..MachineConfig::default() });
            {
                let b = m.board.borrow_mut();
                for (i, w) in code.iter().enumerate() {
                    assert!(b.ram.write(map::RAM_BASE + 4 * i as u64, &w.to_le_bytes()));
                }
            }
            m.cpu.pc = map::RAM_BASE;
            // Deadline at CNTVCT 625 000: 1 000 000 nominal steps.
            m.cpu.x[0] = 625_000;
            m
        };
        let run_to = |m: &mut Machine, steps: u64| {
            while m.steps < steps {
                assert_eq!(m.run(100_000.min(steps - m.steps)), Stop::Budget);
            }
        };
        // Speed 4 from the first instruction: woken at 4 000 000 instructions.
        let mut m = machine();
        assert_eq!(m.input(crate::Input::Speed(4)), crate::Reply::Done);
        run_to(&mut m, 3_999_000);
        assert_eq!(m.cpu.x[2], 0, "still in the WFI at {}", m.steps);
        run_to(&mut m, 4_000_100);
        assert_eq!(m.cpu.x[2], 1, "woken at the deadline");
        assert_eq!(m.guest_ns() / 1_000_000, 10, "10 ms of guest time");
        // Speed 4 halfway (500 000 instructions, counter 312 500): the other
        // half takes 2 000 000.
        let mut m = machine();
        run_to(&mut m, 500_000);
        assert_eq!(m.input(crate::Input::Speed(4)), crate::Reply::Done);
        run_to(&mut m, 2_499_000);
        assert_eq!(m.cpu.x[2], 0, "still in the WFI at {}", m.steps);
        run_to(&mut m, 2_500_100);
        assert_eq!(m.cpu.x[2], 1, "woken at the deadline");
        // Out of range: rejected, nothing changes.
        assert_eq!(m.input(crate::Input::Speed(0)), crate::Reply::Rejected);
        assert_eq!(m.speed(), 4);
        // The snapshot carries speed and bias; one at speed 1 does not.
        let bytes = m.save();
        let mut other = machine();
        other.load_state(&bytes).unwrap();
        assert_eq!((other.speed(), other.bias, other.now(), other.steps), (4, m.bias, m.now(), m.steps));
        assert_eq!(other.save(), bytes);
        let plain = machine().save();
        assert!(!plain.windows(4).any(|w| w == b"CLK "), "no CLK section at speed 1");
        assert!(bytes.windows(4).any(|w| w == b"CLK "));
        other.load_state(&plain).unwrap();
        assert_eq!((other.speed(), other.bias), (1, 0), "a snapshot without the section is speed 1");
    }

    /// Devices in the slots of QEMU's `-device`s, in the same order
    /// (tests/boot/src/lib.rs, `QEMU_MACHINE`); the host reaches them by type
    /// and every access makes them be serviced.
    #[test]
    fn dispositivi_negli_slot_di_qemu() {
        let cfg = MachineConfig { ram_size: 1 << 20, ..MachineConfig::default() };
        let m = Machine::new(&cfg);
        assert_eq!(
            m.slots(),
            Slots {
                gpu: Some(31),
                keyboard: Some(30),
                pointer: Some(29),
                net: Some(28),
                vsock: None,
                snd: None
            }
        );
        assert_eq!(m.net_view(|s| s.config().guest_ip), Some(std::net::Ipv4Addr::new(10, 0, 2, 15)));
        let devices =
            Devices { pointer: Some(Pointer::Multitouch), vsock_cid: Some(5), ..Devices::default() };
        let mut m = Machine::with_devices(&cfg, &devices);
        assert_eq!(m.slots().vsock, Some(27));
        assert_eq!(m.vsock(|v| v.guest_cid()), Some(5));
        assert_eq!(m.gpu(|g| g.resource_count()), Some(0));
        m.board.borrow_mut().virtio_dirty = false;
        m.pointer(|p| p.touch(0, Some((1, 2))));
        assert!(m.board.borrow().virtio_dirty, "the host touched a device");
        assert_eq!(m.pointer(|p| p.config().clone()), Some(InputConfig::multitouch()));
        let m = Machine::with_devices(&cfg, &Devices::none());
        assert_eq!(m.slots(), Slots::default());
        assert!(m.board.borrow().virt.virtio(31).unwrap().device().is_none());
    }

    /// Disk that answers `NotReady` until the host opens it (like the
    /// browser's HTTP disk before the data arrives).
    pub(super) struct Gate {
        pub(super) open: bool,
        pub(super) disk: MemBackend,
    }

    impl BlockBackend for Gate {
        fn size(&self) -> u64 {
            self.disk.size()
        }
        fn read_sectors(&mut self, sector: u64, buf: &mut [u8]) -> Result<(), BlockError> {
            if !self.open {
                return Err(BlockError::NotReady);
            }
            self.disk.read_sectors(sector, buf)
        }
        fn write_sectors(&mut self, sector: u64, data: &[u8]) -> Result<(), BlockError> {
            self.disk.write_sectors(sector, data)
        }
        fn flush(&mut self) -> Result<(), BlockError> {
            Ok(())
        }
    }

    const R: u64 = map::RAM_BASE;
    pub(super) const DATA: u64 = R + 0x5000;
    pub(super) const USED: u64 = R + 0x3000;

    /// A machine with a virtio-blk already initialized (as the driver would
    /// do) and a read of sector 1 published in the queue; the code
    /// notifies the queue and then counts in x2 forever.
    pub(super) fn blk_machine(open: bool) -> (Machine, u32) {
        blk_machine_cpus(open, 1)
    }

    /// [`blk_machine`] with `cpus` cores (the others off).
    pub(super) fn blk_machine_cpus(open: bool, cpus: u32) -> (Machine, u32) {
        blk_machine_backend(Box::new(Gate { open, disk: test_disk() }), cpus)
    }

    /// The disk of [`blk_machine`]: byte i is `i * 7 + i / 512`.
    pub(super) fn test_disk() -> MemBackend {
        MemBackend::from_vec((0..2048u32).map(|i| (i * 7 + i / 512) as u8).collect())
    }

    /// [`blk_machine_cpus`] with the disk's backend.
    pub(super) fn blk_machine_backend(backend: Box<dyn BlockBackend>, cpus: u32) -> (Machine, u32) {
        let cfg = MachineConfig { ram_size: 1 << 20, cpus, ..MachineConfig::default() };
        let mut m = Machine::with_devices(&cfg, &Devices::none());
        let blk = VirtioBlk::new(backend, Default::default());
        let slot = m.board.borrow_mut().virt.attach_virtio_next(Box::new(blk)).unwrap();
        let base = map::VIRTIO_BASE + u64::from(slot) * map::VIRTIO_SLOT_SIZE;
        {
            let mut b = m.board.borrow_mut();
            let mut w = |off: u64, v: u64| assert!(b.virt.bus.write(base + off, 4, v));
            let (ack, drv, fok, dok) = (
                u64::from(vio::STATUS_ACKNOWLEDGE),
                u64::from(vio::STATUS_DRIVER),
                u64::from(vio::STATUS_FEATURES_OK),
                u64::from(vio::STATUS_DRIVER_OK),
            );
            w(vio::STATUS, 0);
            w(vio::STATUS, ack | drv);
            w(vio::DRIVER_FEATURES_SEL, 1);
            w(vio::DRIVER_FEATURES, 1); // VIRTIO_F_VERSION_1
            w(vio::STATUS, ack | drv | fok);
            w(vio::QUEUE_SEL, 0);
            w(vio::QUEUE_NUM, 8);
            w(vio::QUEUE_DESC_LOW, R + 0x1000);
            w(vio::QUEUE_DRIVER_LOW, R + 0x2000);
            w(vio::QUEUE_DEVICE_LOW, USED);
            w(vio::QUEUE_READY, 1);
            w(vio::STATUS, ack | drv | fok | dok);
            let ram = &mut b.ram;
            let desc = |i: u64, addr: u64, len: u32, flags: u16, next: u16| {
                let mut d = [0u8; 16];
                d[0..8].copy_from_slice(&addr.to_le_bytes());
                d[8..12].copy_from_slice(&len.to_le_bytes());
                d[12..14].copy_from_slice(&flags.to_le_bytes());
                d[14..16].copy_from_slice(&next.to_le_bytes());
                (R + 0x1000 + 16 * i, d)
            };
            // IN from sector 1: header, 512 bytes of data (writable),
            // status byte (writable). Flags: 1 = NEXT, 2 = WRITE.
            for (a, d) in
                [desc(0, R + 0x4000, 16, 1, 1), desc(1, DATA, 512, 3, 2), desc(2, R + 0x6000, 1, 2, 0)]
            {
                assert!(ram.write(a, &d));
            }
            let mut hdr = [0u8; 16];
            hdr[8] = 1;
            assert!(ram.write(R + 0x4000, &hdr));
            assert!(ram.write(R + 0x2000, &[0, 0, 1, 0, 0, 0])); // avail: idx 1, ring[0] = 0
            let code: [u32; 3] = [
                0xb9000001, // str w1, [x0]
                0x91000442, // add x2, x2, #0x1
                0x17ffffff, // b .-4
            ];
            for (i, c) in code.iter().enumerate() {
                assert!(ram.write(R + 4 * i as u64, &c.to_le_bytes()));
            }
        }
        m.cpu.pc = R;
        m.cpu.x[0] = base + vio::QUEUE_NOTIFY;
        (m, slot)
    }

    fn ram(m: &Machine, pa: u64, len: usize) -> Vec<u8> {
        let mut v = vec![0; len];
        assert!(m.board.borrow().ram.read(pa, &mut v));
        v
    }

    /// A disk that is not ready stops the machine right after the
    /// notification, without advancing time; when the host opens the disk
    /// the request completes at the same instruction count as with an
    /// always-ready disk, and the rest of the execution is identical.
    #[test]
    fn disco_non_pronto_ferma_il_tempo_del_guest() {
        let (mut ready, _) = blk_machine(true);
        assert_eq!(ready.run(1000), Stop::Budget);

        let (mut m, slot) = blk_machine(false);
        assert_eq!(m.run(1000), Stop::Blocked);
        assert_eq!(m.steps, 1, "only the notification: no instruction after the request");
        assert!(m.blocked());
        assert_eq!(m.run(1000), Stop::Blocked, "without data it stays stopped");
        assert_eq!(m.steps, 1);
        assert_eq!(ram(&m, USED + 2, 2), [0, 0], "no response to the guest");
        m.device::<VirtioBlk, _>(Some(slot), |b| b.backend_as_mut::<Gate>().unwrap().open = true).unwrap();
        assert_eq!(m.run(999), Stop::Budget);
        assert!(!m.blocked());
        assert_eq!(m.steps, ready.steps);
        assert_eq!(m.cpu.x[2], ready.cpu.x[2]);
        assert_eq!(ram(&m, USED, 16), ram(&ready, USED, 16));
        assert_eq!(ram(&m, DATA, 512), ram(&ready, DATA, 512));
        let expected: Vec<u8> = (512..516u32).map(|i| (i * 7 + 1) as u8).collect();
        assert_eq!(ram(&m, DATA, 4), expected, "sector 1 of the disk");
        assert_eq!(ram(&m, USED + 2, 2), [1, 0], "one response in the used ring");
    }

    #[test]
    fn counter_at_62_5_mhz() {
        assert_eq!(counter(8), 5);
        assert_eq!(counter(100_000_000), 62_500_000);
        let top = counter(u64::MAX);
        for c in [0, 1, 4, 5, 6, 999, 62_500_000, top - 1, top] {
            let s = steps_for(c);
            assert!(counter(s) >= c && (s == 0 || counter(s - 1) < c), "c = {c}");
        }
        // Beyond the counter of u64::MAX steps there is no such count.
        // Red before the clamp: `c / 5 * 8` overflowed (a panic in debug, a
        // loop without end in release).
        for c in [top + 1, 0xf000_0000_0000_0000, u64::MAX] {
            assert_eq!(steps_for(c), u64::MAX, "c = {c:#x}");
        }
    }

    /// A guest that arms its timer with a deadline near the end of the
    /// counter (any value of CNTP_CVAL_EL0 is valid) is just never woken by
    /// it: its WFI waits to the end of every quantum. Red without the clamp in `steps_for`: a
    /// panic in debug, the host's thread stuck forever in release.
    #[test]
    fn a_timer_deadline_at_the_end_of_the_counter() {
        // From tools/a64asm.sh.
        let code = [
            0xd2fe0000u32, // mov x0, #0xf000000000000000
            0xd51be240,    // msr CNTP_CVAL_EL0, x0
            0xd2800020,    // mov x0, #0x1
            0xd51be220,    // msr CNTP_CTL_EL0, x0
            0xd503207f,    // wfi
            0x17ffffff,    // b .-4
        ];
        let mut m = Machine::new(&MachineConfig { ram_size: 1 << 20, ..MachineConfig::default() });
        {
            let b = m.board.borrow_mut();
            for (i, w) in code.iter().enumerate() {
                assert!(b.ram.write(map::RAM_BASE + 4 * i as u64, &w.to_le_bytes()));
            }
        }
        m.cpu.pc = map::RAM_BASE;
        for _ in 0..4 {
            assert_eq!(m.run(10_000), Stop::Budget);
        }
        assert_eq!(m.steps, 40_000);
    }
}
