//! One step in system mode: interrupts, fetch with MMU, system
//! instructions, common interpreter and delivery of exceptions to the guest.

use crate::bits::field;
use crate::decode::{AtOp, Insn, PstateField, SysOp, SysReg, decode};
use crate::exec::Exception;
use crate::mem::{Access, Memory};
use crate::state::Cpu;

use super::except::{ExceptionKind, ec, esr};
use super::mem::{Pending, SysMem};
use super::regs::Deny;
use super::state::{Mode, PsciConduit, daif, sctlr};
use super::{AccessReq, AtResult, BusFault, CpuEnv, SysBus, SysEvent};

/// ISS of a WFI trap from EL0 (EC 0x01): CV = 1, COND = 0b1110, TI = 0.
const ISS_WFI: u64 = 1 << 24 | 0xe << 20;
/// ISS of an FP/SIMD trap from AArch64 (EC 0x07): CV = 1, COND = 0b1110.
const ISS_FP: u64 = 1 << 24 | 0xe << 20;

/// ISS of an MSR/MRS/SYS trap (EC 0x18) derived from the encoding:
/// Op0, Op2, Op1, CRn, Rt, CRm, direction (1 = read).
fn sysreg_iss(raw: u32) -> u64 {
    let f = |hi, lo| u64::from(field(raw, hi, lo));
    f(20, 19) << 20
        | f(7, 5) << 17
        | f(18, 16) << 14
        | f(15, 12) << 10
        | f(4, 0) << 5
        | f(11, 8) << 1
        | f(21, 21)
}

/// Instructions subject to the CPACR_EL1.FPEN trap.
fn is_fp(insn: &Insn) -> bool {
    matches!(
        insn,
        Insn::Simd(_)
            | Insn::Mrs { reg: SysReg::Fpcr | SysReg::Fpsr, .. }
            | Insn::Msr { reg: SysReg::Fpcr | SysReg::Fpsr, .. }
    )
}

/// The instructions `exec_system` handles (whatever it then does with
/// them): everything [`Cpu::step_plain`] leaves to [`Cpu::step_system`].
fn is_system(insn: &Insn) -> bool {
    matches!(
        insn,
        Insn::Wfi
            | Insn::Wfe
            | Insn::Yield
            | Insn::Hvc { .. }
            | Insn::Smc { .. }
            | Insn::Eret
            | Insn::MsrImm { .. }
            | Insn::Sys { .. }
            | Insn::CacheMaint
            | Insn::DcZva { .. }
            | Insn::Mrs { .. }
            | Insn::Msr { .. }
    )
}

/// Writes that can give an alignment fault from the interpreter
/// (exclusives and store-release): needed for WnR.
fn is_store(insn: &Insn) -> bool {
    matches!(insn, Insn::Exclusive { load: false, .. } | Insn::StoreRelease { .. })
}

/// A word decoded for [`Cpu::exec_plain_insn`]: an instruction that is not
/// a system one (ADR 0057), and whether the FP trap applies to it. A pure
/// function of the word, so whoever keeps it next to the word may reuse it
/// whenever the same word is fetched again (ADR 0059).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct PlainInsn {
    insn: Insn,
    fp: bool,
}

impl PlainInsn {
    /// `None` for an instruction that only a whole step executes.
    #[inline]
    pub fn decode(raw: u32) -> Option<PlainInsn> {
        let insn = decode(raw);
        (!is_system(&insn)).then(|| PlainInsn { insn, fp: is_fp(&insn) })
    }
}

impl Cpu {
    /// Executes an instruction in system mode, or takes an interrupt
    /// or an exception. Requires [`Cpu::reset_system`] (or
    /// `sys.mode = Mode::System`) before the first step.
    pub fn step_system<B: SysBus + ?Sized, E: CpuEnv + ?Sized>(
        &mut self,
        bus: &mut B,
        env: &mut E,
    ) -> SysEvent {
        debug_assert_eq!(self.sys.mode, Mode::System, "step_system in user mode");
        if let Some(ev) = self.take_interrupt(env) {
            return ev;
        }
        let pc = self.pc;
        if pc & 3 != 0 {
            return self.sync(esr(ec::PC_ALIGN, 0), Some(pc), pc);
        }
        let el = self.sys.el;
        let mut mem = SysMem::new(bus, self.translation_regs(), el);
        let raw = match mem.fetch(pc) {
            Ok(w) => w,
            Err(_) => return self.deliver_fault(mem.fault.take(), 0, false),
        };
        if self.sys.il {
            return self.sync(esr(ec::ILLEGAL_STATE, 0), None, pc);
        }
        let insn = decode(raw);
        if let Some(ev) = self.exec_system(insn, raw, &mut mem, env) {
            return ev;
        }
        self.exec_common(insn, raw, pc, &mut mem)
    }

    /// The next instruction as [`Cpu::step_system`] would execute it, if it
    /// is a plain one: no system instruction (those of `exec_system`: system
    /// registers, PSTATE, TLBI/AT, WFI/WFE, HVC/SMC, ERET...), no FP trap,
    /// PSTATE.IL clear, an aligned PC whose fetch succeeds. `None` otherwise,
    /// and then nothing observable has changed (a fetch that faults leaves
    /// what [`Cpu::step_system`] leaves when it faults the same way: it
    /// faults again there).
    ///
    /// It does not look for interrupts: the caller knows none can be taken
    /// before this instruction (`step_system` found none before the previous
    /// one, and a plain instruction changes neither PSTATE.{A,I,F} nor, unless
    /// it accesses a device, the interrupt lines). A plain instruction never
    /// uses the environment (timer, GIC): only memory.
    pub fn step_plain<B: SysBus + ?Sized>(&mut self, bus: &mut B) -> Option<SysEvent> {
        let pa = self.plain_fetch_pa(bus)?;
        let mut w = [0u8; 4];
        if !bus.read_phys_ram(pa, &mut w) {
            return None;
        }
        self.exec_plain(bus, u32::from_le_bytes(w))
    }

    /// The physical address [`Cpu::step_plain`] fetches from: `None` if the
    /// PC is misaligned, PSTATE.IL is set or the translation faults (then
    /// `step_system` takes the fault).
    #[inline]
    pub fn plain_fetch_pa<B: SysBus + ?Sized>(&self, bus: &mut B) -> Option<u64> {
        debug_assert_eq!(self.sys.mode, Mode::System, "step_plain in user mode");
        let pc = self.pc;
        if pc & 3 != 0 || self.sys.il {
            return None;
        }
        let req = AccessReq { access: Access::Fetch, el: self.sys.el, aligned: true };
        bus.translate(&self.translation_regs(), pc, req).ok()
    }

    /// The second half of [`Cpu::step_plain`]: executes `raw`, which must be
    /// the word at the physical address [`Cpu::plain_fetch_pa`] gives (or
    /// one the caller knows it would give), if it is plain; `None`, nothing
    /// done, otherwise.
    #[inline]
    pub fn exec_plain<B: SysBus + ?Sized>(&mut self, bus: &mut B, raw: u32) -> Option<SysEvent> {
        self.exec_plain_insn(bus, raw, PlainInsn::decode(raw)?)
    }

    /// [`Cpu::exec_plain`] with the word already decoded
    /// ([`PlainInsn::decode`] of `raw`, ADR 0059).
    #[inline]
    pub fn exec_plain_insn<B: SysBus + ?Sized>(
        &mut self,
        bus: &mut B,
        raw: u32,
        d: PlainInsn,
    ) -> Option<SysEvent> {
        let pc = self.pc;
        if pc & 3 != 0 || self.sys.il || d.fp && self.fp_trapped() {
            return None;
        }
        let mut mem = SysMem::new(bus, self.translation_regs(), self.sys.el);
        Some(self.exec_common(d.insn, raw, pc, &mut mem))
    }

    /// The common interpreter for `insn` (fetched at `pc`) and what follows
    /// it in system mode: the next PC, SVC, and exceptions delivered.
    #[inline]
    fn exec_common<B: SysBus + ?Sized>(
        &mut self,
        insn: Insn,
        raw: u32,
        pc: u64,
        mem: &mut SysMem<'_, B>,
    ) -> SysEvent {
        match self.execute(insn, raw, mem) {
            Ok(target) => {
                self.pc = match target {
                    Some(t) => self.branch_addr(t),
                    None => pc.wrapping_add(4),
                };
                if let Insn::Svc { imm } = insn {
                    return self.sync(esr(ec::SVC, u64::from(imm)), None, self.pc);
                }
                SysEvent::Executed
            }
            Err(e) => match e {
                Exception::Undefined(_) => self.undefined(),
                Exception::Unimplemented { raw, what } => SysEvent::Unimplemented { raw, what },
                Exception::Breakpoint(imm) => self.sync(esr(ec::BRK, u64::from(imm)), None, pc),
                Exception::DataAbort { .. } | Exception::InstructionAbort { .. } => {
                    self.deliver_fault(mem.fault.take(), raw, false)
                }
                Exception::Alignment { addr } => {
                    let access = if is_store(&insn) { Access::Write } else { Access::Read };
                    let f = Pending::Abort { va: addr, fsc: BusFault::FSC_ALIGNMENT, ea: false, access };
                    self.deliver_fault(Some(f), raw, false)
                }
                // Architectural; QEMU does not check SCTLR_EL1.SA/SA0.
                Exception::SpAlignment => self.sync(esr(ec::SP_ALIGN, 0), None, pc),
                Exception::Svc(_) | Exception::PcAlignment { .. } => {
                    unreachable!("not produced by the common interpreter")
                }
            },
        }
    }

    /// Unmasked FIQ, IRQ and SError, in this order (like QEMU for FIQ
    /// and IRQ). Taken between one instruction and the next, with ELR = PC.
    fn take_interrupt<E: CpuEnv + ?Sized>(&mut self, env: &mut E) -> Option<SysEvent> {
        let masks = self.sys.daif;
        let from_el = self.sys.el;
        let kind = if masks & daif::F == 0 && env.fiq_line() {
            ExceptionKind::Fiq
        } else if masks & daif::I == 0 && env.irq_line() {
            ExceptionKind::Irq
        } else if masks & daif::A == 0
            && let Some(iss) = self.sys.serror_pending.take()
        {
            let e = esr(ec::SERROR, u64::from(iss) & 0x1ff_ffff);
            self.take_exception(ExceptionKind::SError, Some(e), None, self.pc);
            return Some(SysEvent::Exception { kind: ExceptionKind::SError, esr: e, from_el });
        } else {
            return None;
        };
        self.take_exception(kind, None, None, self.pc);
        Some(SysEvent::Exception { kind, esr: 0, from_el })
    }

    /// Synchronous exception with ELR = `preferred`.
    fn sync(&mut self, esr: u64, far: Option<u64>, preferred: u64) -> SysEvent {
        let from_el = self.sys.el;
        self.take_exception(ExceptionKind::Sync, Some(esr), far, preferred);
        SysEvent::Exception { kind: ExceptionKind::Sync, esr, from_el }
    }

    /// UNDEFINED instruction at the current PC (EC 0x00).
    fn undefined(&mut self) -> SysEvent {
        self.sync(esr(ec::UNKNOWN, 0), None, self.pc)
    }

    /// MSR/MRS/SYS trap to EL1 (EC 0x18).
    fn sysreg_trap(&mut self, raw: u32) -> SysEvent {
        self.sync(esr(ec::SYSREG, sysreg_iss(raw)), None, self.pc)
    }

    fn deny(&mut self, d: Deny, raw: u32) -> SysEvent {
        match d {
            Deny::Undefined => self.undefined(),
            Deny::Trap => self.sysreg_trap(raw),
        }
    }

    /// Delivers a memory fault as an Instruction or Data Abort (or alignment
    /// fault), or returns it as a Vetro limitation. `cm`
    /// marks the maintenance instructions (AT).
    fn deliver_fault(&mut self, f: Option<Pending>, raw: u32, cm: bool) -> SysEvent {
        let lower = self.sys.el == 0;
        match f {
            Some(Pending::Abort { va, fsc, ea, access }) => {
                let fsc = u64::from(fsc);
                let ea = u64::from(ea) << 9;
                let e = match access {
                    Access::Fetch => {
                        esr(if lower { ec::INSN_ABORT_LOWER } else { ec::INSN_ABORT_SAME }, ea | fsc)
                    }
                    Access::Read | Access::Write => {
                        let wnr = u64::from(access == Access::Write) << 6;
                        let cm = u64::from(cm) << 8;
                        esr(
                            if lower { ec::DATA_ABORT_LOWER } else { ec::DATA_ABORT_SAME },
                            ea | cm | wnr | fsc,
                        )
                    }
                };
                self.sync(e, Some(va), self.pc)
            }
            Some(Pending::Unimplemented(what)) => SysEvent::Unimplemented { raw, what },
            None => SysEvent::Unimplemented { raw, what: "memory fault without details" },
        }
    }

    /// Instructions with semantics specific to system mode.
    /// `None`: the instruction goes to the common interpreter.
    fn exec_system<B: SysBus + ?Sized, E: CpuEnv + ?Sized>(
        &mut self,
        insn: Insn,
        raw: u32,
        mem: &mut SysMem<'_, B>,
        env: &mut E,
    ) -> Option<SysEvent> {
        let el = self.sys.el;
        let sctlr = self.sys.sctlr_el1;
        if self.fp_trapped() && is_fp(&insn) {
            return Some(self.sync(esr(ec::FP_ACCESS, ISS_FP), None, self.pc));
        }
        let next = self.pc.wrapping_add(4);
        let ev = match insn {
            Insn::Wfi => {
                if el == 0 && sctlr & sctlr::NTWI == 0 {
                    return Some(self.sync(esr(ec::WFX, ISS_WFI), None, self.pc));
                }
                self.pc = next;
                SysEvent::WaitForInterrupt
            }
            Insn::Wfe | Insn::Yield => {
                self.pc = next;
                SysEvent::Yield
            }
            Insn::Hvc { imm } => {
                if el == 0 || self.sys.cfg.psci != PsciConduit::Hvc {
                    return Some(self.undefined());
                }
                self.pc = next;
                SysEvent::Hvc(imm)
            }
            Insn::Smc { imm } => {
                if el == 0 || self.sys.cfg.psci != PsciConduit::Smc {
                    return Some(self.undefined());
                }
                self.pc = next;
                SysEvent::Smc(imm)
            }
            Insn::Eret => {
                if el == 0 {
                    return Some(self.undefined());
                }
                self.exception_return();
                SysEvent::Executed
            }
            Insn::MsrImm { field, imm } => {
                match field {
                    PstateField::SpSel if el == 0 => return Some(self.undefined()),
                    PstateField::SpSel => self.set_el_sp(el, imm & 1 != 0),
                    _ if el == 0 && sctlr & sctlr::UMA == 0 => return Some(self.sysreg_trap(raw)),
                    PstateField::DaifSet => self.sys.daif |= u32::from(imm & 0xf) << 6,
                    PstateField::DaifClr => self.sys.daif &= !(u32::from(imm & 0xf) << 6),
                }
                self.pc = next;
                SysEvent::Executed
            }
            Insn::Sys { op, rt } => {
                if el == 0 {
                    return Some(self.undefined());
                }
                let xt = self.xr(rt);
                match op {
                    SysOp::Tlbi(t) => mem.bus.tlbi(t, xt),
                    SysOp::At(at) => {
                        let (access, level) = match at {
                            AtOp::S1e1r => (Access::Read, 1),
                            AtOp::S1e1w => (Access::Write, 1),
                            AtOp::S1e0r => (Access::Read, 0),
                            AtOp::S1e0w => (Access::Write, 0),
                        };
                        match mem.bus.at(&mem.regs, xt, access, level) {
                            AtResult::Par(p) => self.sys.par_el1 = p,
                            // External abort on the walk: Data Abort with CM = 1 and
                            // WnR = 1, like QEMU.
                            AtResult::Abort { fsc, ea } => {
                                let f = Pending::Abort { va: xt, fsc, ea, access: Access::Write };
                                return Some(self.deliver_fault(Some(f), raw, true));
                            }
                            AtResult::Unimplemented(what) => {
                                return Some(SysEvent::Unimplemented { raw, what });
                            }
                        }
                    }
                    // No cache modelled: like QEMU they do nothing.
                    SysOp::IcIall | SysOp::DcIvac | SysOp::DcSetWay => {}
                }
                self.pc = next;
                SysEvent::Executed
            }
            Insn::CacheMaint => {
                if el == 0 && sctlr & sctlr::UCI == 0 {
                    return Some(self.sysreg_trap(raw));
                }
                self.pc = next;
                SysEvent::Executed
            }
            Insn::DcZva { .. } => {
                if el == 0 && sctlr & sctlr::DZE == 0 {
                    return Some(self.sysreg_trap(raw));
                }
                return None;
            }
            Insn::Mrs { reg, rt } => {
                if let Err(d) = self.sysreg_access(reg, false) {
                    return Some(self.deny(d, raw));
                }
                let v = self.sysreg_read(reg, env);
                self.set_x(rt, v);
                self.pc = next;
                SysEvent::Executed
            }
            Insn::Msr { reg, rt } => {
                if let Err(d) = self.sysreg_access(reg, true) {
                    return Some(self.deny(d, raw));
                }
                let v = self.xr(rt);
                self.sysreg_write(reg, v, mem.bus, env);
                self.pc = next;
                SysEvent::Executed
            }
            _ => {
                debug_assert!(!is_system(&insn), "is_system out of step with exec_system");
                return None;
            }
        };
        debug_assert!(is_system(&insn), "is_system out of step with exec_system");
        Some(ev)
    }
}
