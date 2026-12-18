//! Out-of-band guest process memory scanner, viewer, and live patcher
//! (GameGuardian / Cheat Engine style).
//!
//! Uses `vetro_analysis::introspect` (`Linux` + `Kernel` kallsyms/BTF loaded
//! directly from guest physical RAM) so process listing, memory scanning,
//! value modification, and value freezing work completely outside the guest,
//! invisible to apps, and even while the entire machine is paused.

use std::fmt::Write as _;

use vetro_analysis::introspect::Kernel;
use vetro_analysis::introspect::linux::{VM_READ, VM_WRITE};

use crate::Vm;

const MAX_HITS: usize = 200_000;
const RETURN_HITS: usize = 200;
const MAX_VMA_BYTES: u64 = 256 << 20;
const RAM_BASE: u64 = 0x4000_0000;

/// Supported value encodings for scans.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[repr(u32)]
pub enum ValType {
    U8 = 0,
    I16 = 1,
    I32 = 2,
    I64 = 3,
    F32 = 4,
    F64 = 5,
    Utf8 = 6,
    Hex = 7,
    Any = 8,
}

impl ValType {
    fn from_u32(v: u32) -> Option<Self> {
        Some(match v {
            0 => Self::U8,
            1 => Self::I16,
            2 => Self::I32,
            3 => Self::I64,
            4 => Self::F32,
            5 => Self::F64,
            6 => Self::Utf8,
            7 => Self::Hex,
            8 => Self::Any,
            _ => return None,
        })
    }

    fn as_str(self) -> &'static str {
        match self {
            Self::U8 => "u8",
            Self::I16 => "i16",
            Self::I32 => "i32",
            Self::I64 => "i64",
            Self::F32 => "f32",
            Self::F64 => "f64",
            Self::Utf8 => "utf8",
            Self::Hex => "hex",
            Self::Any => "any",
        }
    }

    fn align(self) -> usize {
        match self {
            Self::U8 | Self::Utf8 | Self::Hex | Self::Any => 1,
            Self::I16 => 2,
            Self::I32 | Self::F32 => 4,
            Self::I64 | Self::F64 => 8,
        }
    }

    fn fixed_size(self) -> Option<usize> {
        Some(match self {
            Self::U8 => 1,
            Self::I16 => 2,
            Self::I32 | Self::F32 => 4,
            Self::I64 | Self::F64 => 8,
            Self::Utf8 | Self::Hex | Self::Any => return None,
        })
    }
}

/// Expands a UTF-8 user string into all matching concrete encodings for `ValType::Any`.
fn any_targets(raw: &[u8]) -> Result<Vec<(ValType, Vec<u8>)>, &'static str> {
    let s = core::str::from_utf8(raw).unwrap_or("").trim();
    if s.is_empty() {
        return Err("value is empty");
    }
    let mut out = Vec::new();
    if let Ok(n) = s.parse::<i64>() {
        if (i32::MIN as i64..=u32::MAX as i64).contains(&n) {
            out.push((ValType::I32, (n as i32).to_le_bytes().to_vec()));
        }
        out.push((ValType::I64, n.to_le_bytes().to_vec()));
        if (i16::MIN as i64..=u16::MAX as i64).contains(&n) {
            out.push((ValType::I16, (n as i16).to_le_bytes().to_vec()));
        }
        out.push((ValType::F32, (n as f32).to_le_bytes().to_vec()));
        out.push((ValType::F64, (n as f64).to_le_bytes().to_vec()));
    } else if let Ok(f) = s.parse::<f64>()
        && f.is_finite()
    {
        out.push((ValType::F32, (f as f32).to_le_bytes().to_vec()));
        out.push((ValType::F64, f.to_le_bytes().to_vec()));
    } else {
        out.push((ValType::Utf8, raw.to_vec()));
    }
    Ok(out)
}

/// Scan / refinement operation.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[repr(u32)]
pub enum ScanMode {
    NewExact = 0,
    RefineExact = 1,
    RefineChanged = 2,
    RefineUnchanged = 3,
    RefineIncreased = 4,
    RefineDecreased = 5,
    Refresh = 6,
}

impl ScanMode {
    fn from_u32(v: u32) -> Option<Self> {
        Some(match v {
            0 => Self::NewExact,
            1 => Self::RefineExact,
            2 => Self::RefineChanged,
            3 => Self::RefineUnchanged,
            4 => Self::RefineIncreased,
            5 => Self::RefineDecreased,
            6 => Self::Refresh,
            _ => return None,
        })
    }
}

#[derive(Clone, Debug)]
struct Hit {
    va: u64,
    ty: ValType,
    prev: Vec<u8>,
    cur: Vec<u8>,
    region: String,
}

#[derive(Clone, Debug)]
struct FrozenEntry {
    pid: i32,
    va: u64,
    bytes: Vec<u8>,
}

/// Per-VM memory scanner state.
#[derive(Default)]
pub struct MemScanner {
    pub(crate) kernel: Option<Kernel>,
    pid: i32,
    val_type: Option<ValType>,
    hits: Vec<Hit>,
    freezes: Vec<FrozenEntry>,
}

impl MemScanner {
    pub fn clear(&mut self) {
        self.hits.clear();
        self.freezes.clear();
        self.pid = 0;
        self.val_type = None;
    }

    pub fn clear_hits(&mut self) {
        self.hits.clear();
    }
}

fn json_escape(out: &mut String, s: &str) {
    out.push('"');
    for c in s.chars() {
        match c {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => {
                let _ = write!(out, "\\u{:04x}", c as u32);
            }
            c => out.push(c),
        }
    }
    out.push('"');
}

fn err_json(msg: &str) -> Vec<u8> {
    let mut s = String::from("{\"ok\":false,\"error\":");
    json_escape(&mut s, msg);
    s.push('}');
    s.into_bytes()
}

fn format_val(ty: ValType, bytes: &[u8]) -> String {
    match ty {
        ValType::U8 if bytes.len() == 1 => bytes[0].to_string(),
        ValType::I16 if bytes.len() == 2 => i16::from_le_bytes([bytes[0], bytes[1]]).to_string(),
        ValType::I32 if bytes.len() == 4 => {
            i32::from_le_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]).to_string()
        }
        ValType::I64 if bytes.len() == 8 => i64::from_le_bytes(bytes.try_into().unwrap()).to_string(),
        ValType::F32 if bytes.len() == 4 => {
            let v = f32::from_le_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]);
            format!("{v:.4}")
        }
        ValType::F64 if bytes.len() == 8 => {
            let v = f64::from_le_bytes(bytes.try_into().unwrap());
            format!("{v:.6}")
        }
        ValType::Utf8 => String::from_utf8_lossy(bytes).into_owned(),
        _ => {
            let mut s = String::with_capacity(bytes.len() * 3);
            for (i, b) in bytes.iter().enumerate() {
                if i > 0 {
                    s.push(' ');
                }
                let _ = write!(s, "{b:02x}");
            }
            s
        }
    }
}

fn matches_target(ty: ValType, cand: &[u8], target: &[u8]) -> bool {
    if cand.len() != target.len() {
        return false;
    }
    match ty {
        ValType::F32 => {
            let a = f32::from_le_bytes(cand.try_into().unwrap());
            let b = f32::from_le_bytes(target.try_into().unwrap());
            a.is_finite() && (a - b).abs() <= 0.01_f32.max(b.abs() * 1e-4)
        }
        ValType::F64 => {
            let a = f64::from_le_bytes(cand.try_into().unwrap());
            let b = f64::from_le_bytes(target.try_into().unwrap());
            a.is_finite() && (a - b).abs() <= 0.001_f64.max(b.abs() * 1e-6)
        }
        _ => cand == target,
    }
}

fn cmp_numeric(ty: ValType, cur: &[u8], prev: &[u8]) -> Option<std::cmp::Ordering> {
    if cur.len() != prev.len() {
        return None;
    }
    match ty {
        ValType::U8 => Some(cur[0].cmp(&prev[0])),
        ValType::I16 => {
            Some(i16::from_le_bytes(cur.try_into().ok()?).cmp(&i16::from_le_bytes(prev.try_into().ok()?)))
        }
        ValType::I32 => {
            Some(i32::from_le_bytes(cur.try_into().ok()?).cmp(&i32::from_le_bytes(prev.try_into().ok()?)))
        }
        ValType::I64 => {
            Some(i64::from_le_bytes(cur.try_into().ok()?).cmp(&i64::from_le_bytes(prev.try_into().ok()?)))
        }
        ValType::F32 => {
            let a = f32::from_le_bytes(cur.try_into().ok()?);
            let b = f32::from_le_bytes(prev.try_into().ok()?);
            a.partial_cmp(&b)
        }
        ValType::F64 => {
            let a = f64::from_le_bytes(cur.try_into().ok()?);
            let b = f64::from_le_bytes(prev.try_into().ok()?);
            a.partial_cmp(&b)
        }
        ValType::Utf8 | ValType::Hex | ValType::Any => Some(cur.cmp(prev)),
    }
}

/// Locates the running ARM64 kernel `Image` inside guest physical RAM and loads
/// its `kallsyms` + `BTF` metadata once (fallback when `vetro_mem_load_kernel`
/// has not been called with `boot.img`).
pub(crate) fn ensure_kernel(vm: &mut Vm) -> Result<(), String> {
    if vm.memscan.kernel.is_some() {
        return Ok(());
    }
    let mut header = [0u8; 64];
    let mut found = None;
    for off in [0x20_0000u64, 0x0, 0x8_0000, 0x40_0000, 0x80_0000, 0x200_0000] {
        let base = RAM_BASE + off;
        if vm.m.read_phys(base, &mut header) && &header[56..60] == b"ARM\x64" {
            let img_size = u64::from_le_bytes(header[16..24].try_into().unwrap());
            let len = if img_size == 0 { 48 << 20 } else { (img_size as usize).clamp(4 << 20, 96 << 20) };
            found = Some((base, len));
            break;
        }
    }
    let (base, len) = found.ok_or_else(|| "ARM64 kernel Image not found in guest RAM".to_string())?;
    let mut buf = vec![0u8; len];
    if !vm.m.read_phys(base, &mut buf) {
        return Err("failed to read kernel Image from guest RAM".into());
    }
    let kernel = Kernel::load(Some(&buf), None, None)?;
    vm.memscan.kernel = Some(kernel);
    Ok(())
}

/// Returns 1 if the kernel profile (`kallsyms` + `BTF`) is already loaded, 0 otherwise.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn vetro_mem_has_kernel(vm: *const Vm) -> u32 {
    u32::from(unsafe { &*vm }.memscan.kernel.is_some())
}

/// Loads the kernel profile (`kallsyms` + `BTF`) from raw `boot.img` (Android GKI)
/// or uncompressed ARM64 `Image` bytes. Returns JSON in the result buffer.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn vetro_mem_load_kernel(vm: *mut Vm, ptr: *const u8, len: usize) -> usize {
    let vm = unsafe { &mut *vm };
    if ptr.is_null() || len == 0 {
        return vm.set_result(err_json("empty kernel image"));
    }
    let bytes = unsafe { core::slice::from_raw_parts(ptr, len) };
    match vetro_machine::analysis::kernel_profile(bytes, None, None) {
        Ok(kernel) => {
            let count = kernel.syms.len();
            vm.memscan.kernel = Some(kernel);
            vm.set_result(format!("{{\"ok\":true,\"symbols\":{count}}}").into_bytes())
        }
        Err(e) => vm.set_result(err_json(&e)),
    }
}

fn process_name(
    lx: &vetro_analysis::introspect::Linux<'_, vetro_machine::hooks::GuestView<'_>>,
    t: &vetro_analysis::introspect::Task,
) -> String {
    if let Some(raw) = lx.cmdline(t) {
        let end = raw.iter().position(|&b| b == 0).unwrap_or(raw.len());
        let s = String::from_utf8_lossy(&raw[..end]).trim().to_string();
        if !s.is_empty() {
            return s;
        }
    }
    t.comm.clone()
}

/// Lists all user-space processes in guest RAM (JSON in the result buffer).
#[unsafe(no_mangle)]
pub unsafe extern "C" fn vetro_mem_processes(vm: *mut Vm) -> usize {
    let vm = unsafe { &mut *vm };
    if let Err(e) = ensure_kernel(vm) {
        return vm.set_result(err_json(&e));
    }
    let kernel = vm.memscan.kernel.as_ref().unwrap();
    let mut procs: Vec<(i32, u32, String, String)> = vm.m.linux(kernel, |lx| {
        lx.processes()
            .into_iter()
            .filter(|t| t.mm != 0 && !t.is_kernel_thread() && t.exit_state == 0)
            .map(|t| {
                let name = process_name(lx, &t);
                (t.pid, t.uid, t.comm, name)
            })
            .collect()
    });
    // Android apps (UID >= 10000) first, then system processes, sorted by name.
    procs.sort_by(|a, b| {
        let app_a = a.1 >= 10000;
        let app_b = b.1 >= 10000;
        app_b.cmp(&app_a).then_with(|| a.3.to_lowercase().cmp(&b.3.to_lowercase())).then(a.0.cmp(&b.0))
    });
    let mut out = String::from("{\"ok\":true,\"processes\":[");
    for (i, (pid, uid, comm, name)) in procs.iter().enumerate() {
        if i > 0 {
            out.push(',');
        }
        let _ = write!(out, "{{\"pid\":{pid},\"uid\":{uid},\"comm\":");
        json_escape(&mut out, comm);
        out.push_str(",\"name\":");
        json_escape(&mut out, name);
        out.push('}');
    }
    out.push_str("]}");
    vm.set_result(out.into_bytes())
}

/// Scans or refines memory of `pid` (JSON summary + first 200 hits in the result buffer).
#[unsafe(no_mangle)]
pub unsafe extern "C" fn vetro_mem_scan(
    vm: *mut Vm,
    pid: i32,
    type_code: u32,
    mode_code: u32,
    writable_only: u32,
    val_ptr: *const u8,
    val_len: usize,
) -> usize {
    let vm = unsafe { &mut *vm };
    let Some(ty) = ValType::from_u32(type_code) else {
        return vm.set_result(err_json("unknown value type"));
    };
    let Some(mode) = ScanMode::from_u32(mode_code) else {
        return vm.set_result(err_json("unknown scan mode"));
    };
    let target = if val_len == 0 || val_ptr.is_null() {
        &[][..]
    } else {
        unsafe { core::slice::from_raw_parts(val_ptr, val_len) }
    };
    if matches!(mode, ScanMode::NewExact | ScanMode::RefineExact) {
        if target.is_empty() {
            return vm.set_result(err_json("value is empty"));
        }
        if let Some(sz) = ty.fixed_size()
            && target.len() != sz
        {
            return vm.set_result(err_json("value byte length mismatch"));
        }
    }
    if let Err(e) = ensure_kernel(vm) {
        return vm.set_result(err_json(&e));
    }

    let kernel = vm.memscan.kernel.as_ref().unwrap();
    let mut scanned_bytes: u64 = 0;
    let mut truncated = false;

    let targets: Vec<(ValType, Vec<u8>)> = if matches!(mode, ScanMode::NewExact | ScanMode::RefineExact) {
        if ty == ValType::Any {
            match any_targets(target) {
                Ok(t) => t,
                Err(e) => return vm.set_result(err_json(e)),
            }
        } else {
            vec![(ty, target.to_vec())]
        }
    } else {
        Vec::new()
    };

    if mode == ScanMode::NewExact {
        let scan_res: Result<(Vec<Hit>, u64, bool), String> = vm.m.linux(kernel, |lx| {
            let task = lx
                .processes()
                .into_iter()
                .find(|t| t.pid == pid && t.mm != 0)
                .ok_or_else(|| format!("process {pid} not found"))?;
            let space = lx.user_space(task.mm).ok_or_else(|| format!("process {pid} has no page table"))?;
            let vmas = lx.vmas(task.mm);
            let mut hits = Vec::new();
            let mut bytes_read = 0u64;
            let mut trunc = false;
            let mut page = [0u8; 4096];
            let max_needle = targets.iter().map(|(_, n)| n.len()).max().unwrap_or(0);
            let mut cross = vec![0u8; max_needle];

            'vma_loop: for v in vmas {
                if v.flags & VM_READ == 0 {
                    continue;
                }
                if writable_only != 0 && v.flags & VM_WRITE == 0 {
                    continue;
                }
                let size = v.end.saturating_sub(v.start);
                if size == 0 || size > MAX_VMA_BYTES {
                    continue;
                }
                let region = if v.name.is_empty() { "[anon]".to_string() } else { v.name };
                let mut va = v.start & !4095;
                while va < v.end {
                    let Some(pa) = space.translate(lx.mem, va) else {
                        va = va.saturating_add(4096);
                        continue;
                    };
                    if !lx.mem.read_phys(pa, &mut page) {
                        va = va.saturating_add(4096);
                        continue;
                    }
                    bytes_read += 4096;
                    let start_off = if va < v.start { (v.start - va) as usize } else { 0 };
                    let end_off = ((v.end - va) as usize).min(4096);
                    for (cty, needle) in &targets {
                        let step = cty.align();
                        let needle_len = needle.len();
                        let mut off = (start_off + step - 1) & !(step - 1);
                        while off + needle_len <= end_off {
                            let cand = &page[off..off + needle_len];
                            if matches_target(*cty, cand, needle) {
                                hits.push(Hit {
                                    va: va + off as u64,
                                    ty: *cty,
                                    prev: cand.to_vec(),
                                    cur: cand.to_vec(),
                                    region: region.clone(),
                                });
                                if hits.len() >= MAX_HITS {
                                    trunc = true;
                                    break 'vma_loop;
                                }
                            }
                            off += step;
                        }
                        // Handle multi-byte / string matches straddling the page boundary.
                        if needle_len > 1 && end_off == 4096 && va + 4096 < v.end {
                            let slice = &mut cross[..needle_len];
                            while off < 4096 {
                                let h_va = va + off as u64;
                                if h_va + needle_len as u64 <= v.end
                                    && space.read(lx.mem, h_va, slice)
                                    && matches_target(*cty, slice, needle)
                                {
                                    hits.push(Hit {
                                        va: h_va,
                                        ty: *cty,
                                        prev: slice.to_vec(),
                                        cur: slice.to_vec(),
                                        region: region.clone(),
                                    });
                                    if hits.len() >= MAX_HITS {
                                        trunc = true;
                                        break 'vma_loop;
                                    }
                                }
                                off += step;
                            }
                        }
                    }
                    va = va.saturating_add(4096);
                }
            }
            Ok((hits, bytes_read, trunc))
        });

        match scan_res {
            Ok((hits, bytes_read, trunc)) => {
                vm.memscan.pid = pid;
                vm.memscan.val_type = Some(ty);
                vm.memscan.hits = hits;
                scanned_bytes = bytes_read;
                truncated = trunc;
            }
            Err(e) => return vm.set_result(err_json(&e)),
        }
    } else {
        if vm.memscan.pid != pid || vm.memscan.val_type != Some(ty) {
            return vm.set_result(err_json("start a New Scan for this process and type first"));
        }
        let old_hits = core::mem::take(&mut vm.memscan.hits);
        let refine_res: Result<Vec<Hit>, String> = vm.m.linux(kernel, |lx| {
            let task = lx
                .processes()
                .into_iter()
                .find(|t| t.pid == pid && t.mm != 0)
                .ok_or_else(|| format!("process {pid} not found"))?;
            let space = lx.user_space(task.mm).ok_or_else(|| format!("process {pid} has no page table"))?;
            let mut next = Vec::new();
            let mut buf = Vec::new();
            for mut h in old_hits {
                buf.resize(h.cur.len(), 0);
                if !space.read(lx.mem, h.va, &mut buf) {
                    continue;
                }
                let keep = match mode {
                    ScanMode::RefineExact => targets
                        .iter()
                        .find(|(cty, _)| *cty == h.ty)
                        .is_some_and(|(_, needle)| matches_target(h.ty, &buf, needle)),
                    ScanMode::RefineChanged => buf != h.cur,
                    ScanMode::RefineUnchanged => buf == h.cur,
                    ScanMode::RefineIncreased => {
                        cmp_numeric(h.ty, &buf, &h.cur) == Some(std::cmp::Ordering::Greater)
                    }
                    ScanMode::RefineDecreased => {
                        cmp_numeric(h.ty, &buf, &h.cur) == Some(std::cmp::Ordering::Less)
                    }
                    ScanMode::Refresh => true,
                    ScanMode::NewExact => unreachable!(),
                };
                if keep {
                    h.prev = h.cur;
                    h.cur = buf.clone();
                    next.push(h);
                }
            }
            Ok(next)
        });
        match refine_res {
            Ok(hits) => vm.memscan.hits = hits,
            Err(e) => return vm.set_result(err_json(&e)),
        }
    }

    let total = vm.memscan.hits.len();
    let mut out = String::new();
    let _ = write!(
        out,
        "{{\"ok\":true,\"pid\":{},\"total\":{},\"truncated\":{},\"scannedBytes\":{},\"hits\":[",
        vm.memscan.pid, total, truncated, scanned_bytes
    );
    for (i, h) in vm.memscan.hits.iter().take(RETURN_HITS).enumerate() {
        if i > 0 {
            out.push(',');
        }
        let frozen = vm.memscan.freezes.iter().any(|f| f.pid == pid && f.va == h.va);
        let _ = write!(out, "{{\"va\":\"0x{:x}\",\"type\":\"{}\",\"prev\":", h.va, h.ty.as_str());
        json_escape(&mut out, &format_val(h.ty, &h.prev));
        out.push_str(",\"cur\":");
        json_escape(&mut out, &format_val(h.ty, &h.cur));
        out.push_str(",\"region\":");
        json_escape(&mut out, &h.region);
        let _ = write!(out, ",\"frozen\":{frozen}}}");
    }
    out.push_str("]}");
    vm.set_result(out.into_bytes())
}

/// Translates `va..va+len` in `pid`'s address space and writes `bytes` to guest RAM.
fn write_process_mem(vm: &Vm, pid: i32, va: u64, bytes: &[u8]) -> bool {
    if bytes.is_empty() {
        return true;
    }
    let Some(kernel) = vm.memscan.kernel.as_ref() else {
        return false;
    };
    let spans: Option<Vec<(u64, usize, usize)>> = vm.m.linux(kernel, |lx| {
        let task = lx.processes().into_iter().find(|t| t.pid == pid && t.mm != 0)?;
        let space = lx.user_space(task.mm)?;
        let mut out = Vec::new();
        let mut done = 0usize;
        while done < bytes.len() {
            let at = va.wrapping_add(done as u64);
            let n = (4096 - (at & 4095) as usize).min(bytes.len() - done);
            let pa = space.translate(lx.mem, at)?;
            out.push((pa, done, n));
            done += n;
        }
        Some(out)
    });
    let Some(spans) = spans else {
        return false;
    };
    let board = vm.m.board.borrow();
    for (pa, off, n) in spans {
        if !board.ram.write(pa, &bytes[off..off + n]) {
            return false;
        }
    }
    true
}

/// Writes `data` directly to virtual address `va` of process `pid` in guest RAM.
/// Returns 1 on success, 0 if unmapped or process not found.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn vetro_mem_write(
    vm: *mut Vm,
    pid: i32,
    va: u64,
    data_ptr: *const u8,
    data_len: usize,
) -> u32 {
    let vm = unsafe { &mut *vm };
    if data_len == 0 || data_ptr.is_null() {
        return 0;
    }
    if ensure_kernel(vm).is_err() {
        return 0;
    }
    let data = unsafe { core::slice::from_raw_parts(data_ptr, data_len) };
    if !write_process_mem(vm, pid, va, data) {
        return 0;
    }
    if vm.memscan.pid == pid {
        for h in &mut vm.memscan.hits {
            if h.va == va && h.cur.len() == data.len() {
                h.prev = h.cur.clone();
                h.cur = data.to_vec();
            }
        }
    }
    1
}

/// Reads up to 4096 bytes from `pid`'s virtual address `va` for the Hex viewer.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn vetro_mem_read(vm: *mut Vm, pid: i32, va: u64, len: usize) -> usize {
    let vm = unsafe { &mut *vm };
    let n = len.clamp(1, 4096);
    if let Err(e) = ensure_kernel(vm) {
        return vm.set_result(err_json(&e));
    }
    let kernel = vm.memscan.kernel.as_ref().unwrap();
    let res: Result<Vec<u8>, String> = vm.m.linux(kernel, |lx| {
        let task = lx
            .processes()
            .into_iter()
            .find(|t| t.pid == pid && t.mm != 0)
            .ok_or_else(|| format!("process {pid} not found"))?;
        let space = lx.user_space(task.mm).ok_or_else(|| format!("process {pid} has no page table"))?;
        let mut buf = vec![0u8; n];
        if !space.read(lx.mem, va, &mut buf) {
            return Err(format!("address 0x{va:x} is not readable"));
        }
        Ok(buf)
    });
    match res {
        Ok(buf) => {
            let mut hex = String::with_capacity(buf.len() * 2);
            for b in &buf {
                let _ = write!(hex, "{b:02x}");
            }
            vm.set_result(format!("{{\"ok\":true,\"va\":\"0x{va:x}\",\"hex\":\"{hex}\"}}").into_bytes())
        }
        Err(e) => vm.set_result(err_json(&e)),
    }
}

/// Pins or unpins a frozen value at `(pid, va)`. Returns count of active freezes.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn vetro_mem_freeze(
    vm: *mut Vm,
    pid: i32,
    va: u64,
    data_ptr: *const u8,
    data_len: usize,
    enable: u32,
) -> u32 {
    let vm = unsafe { &mut *vm };
    vm.memscan.freezes.retain(|f| !(f.pid == pid && f.va == va));
    if enable != 0 && data_len > 0 && !data_ptr.is_null() {
        let bytes = unsafe { core::slice::from_raw_parts(data_ptr, data_len) }.to_vec();
        vm.memscan.freezes.push(FrozenEntry { pid, va, bytes });
    }
    vm.memscan.freezes.len() as u32
}

/// Re-applies all frozen values to guest RAM; drops entries whose process exited.
/// Returns the number of active freezes remaining.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn vetro_mem_apply_freezes(vm: *mut Vm) -> u32 {
    let vm = unsafe { &mut *vm };
    if vm.memscan.freezes.is_empty() || vm.memscan.kernel.is_none() {
        return vm.memscan.freezes.len() as u32;
    }
    let entries = core::mem::take(&mut vm.memscan.freezes);
    let mut kept = Vec::with_capacity(entries.len());
    for f in entries {
        if write_process_mem(vm, f.pid, f.va, &f.bytes) {
            kept.push(f);
        }
    }
    vm.memscan.freezes = kept;
    vm.memscan.freezes.len() as u32
}

/// Clears stored scan hits (and freezes when `clear_freezes != 0`).
#[unsafe(no_mangle)]
pub unsafe extern "C" fn vetro_mem_clear(vm: *mut Vm, clear_freezes: u32) {
    let vm = unsafe { &mut *vm };
    if clear_freezes != 0 {
        vm.memscan.clear();
    } else {
        vm.memscan.clear_hits();
    }
}

/// Returns the number of currently active frozen values (O(1)).
#[unsafe(no_mangle)]
pub unsafe extern "C" fn vetro_mem_freeze_count(vm: *const Vm) -> u32 {
    unsafe { &*vm }.memscan.freezes.len() as u32
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn value_matching_and_ordering() {
        assert!(matches_target(ValType::I32, &42i32.to_le_bytes(), &42i32.to_le_bytes()));
        assert!(!matches_target(ValType::I32, &41i32.to_le_bytes(), &42i32.to_le_bytes()));
        assert!(matches_target(ValType::F32, &2.501f32.to_le_bytes(), &2.5f32.to_le_bytes()));
        assert_eq!(
            cmp_numeric(ValType::I32, &100i32.to_le_bytes(), &50i32.to_le_bytes()),
            Some(std::cmp::Ordering::Greater)
        );
        assert_eq!(
            cmp_numeric(ValType::I32, &(-5i32).to_le_bytes(), &10i32.to_le_bytes()),
            Some(std::cmp::Ordering::Less)
        );
        assert_eq!(format_val(ValType::I32, &(-1234i32).to_le_bytes()), "-1234");
        assert_eq!(format_val(ValType::Hex, &[0xde, 0xad, 0xbe, 0xef]), "de ad be ef");
        let any_int = any_targets(b"42").unwrap();
        assert_eq!(
            any_int.iter().map(|(t, _)| *t).collect::<Vec<_>>(),
            vec![ValType::I32, ValType::I64, ValType::I16, ValType::F32, ValType::F64]
        );
        let any_flt = any_targets(b"3.5").unwrap();
        assert_eq!(any_flt.iter().map(|(t, _)| *t).collect::<Vec<_>>(), vec![ValType::F32, ValType::F64]);
        let any_txt = any_targets(b"hello").unwrap();
        assert_eq!(any_txt, vec![(ValType::Utf8, b"hello".to_vec())]);
    }
}
