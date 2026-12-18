//! HTTPS in clear from outside (ADR 0092) in the browser: the machine's
//! socket tap on every core, the [`TlsSecretTracer`] fed between two quanta
//! (`vetro_run`), its memory searches advanced by the page in pieces
//! ([`vetro_tls_pump`]), the decrypted exchanges merged into the network
//! inspector and the key log for Wireshark.
//!
//! Off unless the visitor turns it on ([`vetro_tls_set`]): off, the machine
//! runs exactly as without this module. The kernel profile is the Memory
//! Scanner's (kallsyms and BTF read from the kernel in guest RAM). Nothing
//! of it goes into snapshots; the key log stays in the page's memory until
//! the visitor exports it.

use std::fmt::Write as _;

use vetro_analysis::net::har::base64;
use vetro_analysis::net::json::quote;
use vetro_analysis::net::pcapng::{self, PcapngOptions};
use vetro_machine::tls_secrets::{TlsSecretTracer, plaintext};

use crate::Vm;
use crate::analysis::vm_ref;

/// The tracer and what the inspector last saw of it.
#[derive(Default)]
pub struct TlsState {
    pub tracer: TlsSecretTracer,
}

impl Vm {
    /// Takes the tap's events into the tracer (after every quantum).
    pub(crate) fn tls_feed(&mut self) {
        let (Some(t), Some(kernel)) = (self.tls.as_mut(), self.memscan.kernel.as_ref()) else { return };
        let (events, dropped) = self.m.socket_tap_take();
        if events.is_empty() && dropped == t.tracer.dropped {
            return;
        }
        let tracer = &mut t.tracer;
        self.m.linux_unlocked(kernel, |lx| tracer.feed(events, dropped, lx));
    }

    /// A number that changes whenever the decrypted data may have changed
    /// (for the inspector's cache).
    pub(crate) fn tls_generation(&self) -> u64 {
        self.tls.as_ref().map_or(0, |t| {
            t.tracer.connections().map(|c| c.session.counts().0 as u64 + 1).sum::<u64>()
                + t.tracer.totals.found
        })
    }

    /// The decrypted conversations.
    pub(crate) fn tls_conversations(&self) -> Vec<vetro_analysis::net::TlsConversation> {
        self.tls.as_ref().map(|t| t.tracer.conversations()).unwrap_or_default()
    }
}

/// Turns the decryption on (1) or off (0). On: loads the kernel profile
/// from guest RAM if needed and turns the socket tap on. Off: the tap off,
/// the connections and their secrets forgotten. JSON in the result buffer:
/// `{"ok":true}` or `{"error":"..."}`.
///
/// # Safety
/// `vm` comes from `vetro_machine_new*`.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn vetro_tls_set(vm: *mut Vm, on: u32) -> usize {
    let vm = unsafe { vm_ref(vm) };
    if on == 0 {
        vm.m.set_socket_tap(false);
        vm.tls = None;
        vm.analysis = None;
        return vm.set_result(b"{\"ok\":true}".to_vec());
    }
    if let Err(e) = crate::memscan::ensure_kernel(vm) {
        return vm
            .set_result(format!("{{\"error\":{}}}", quote(&format!("kernel profile: {e}"))).into_bytes());
    }
    if vm.tls.is_none() {
        vm.tls = Some(TlsState::default());
    }
    vm.m.set_socket_tap(true);
    vm.set_result(b"{\"ok\":true}".to_vec())
}

/// Advances the memory search by about `budget` bytes of guest memory.
/// 1 if a search remains, 0 if none.
///
/// # Safety
/// `vm` comes from `vetro_machine_new*`.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn vetro_tls_pump(vm: *mut Vm, budget: u64) -> u32 {
    let vm = unsafe { vm_ref(vm) };
    vm.tls_feed();
    let (Some(t), Some(kernel)) = (vm.tls.as_mut(), vm.memscan.kernel.as_ref()) else { return 0 };
    let tracer = &mut t.tracer;
    u32::from(vm.m.linux_unlocked(kernel, |lx| tracer.work(lx, budget)))
}

/// The state as JSON: on, the search in progress, the totals and one entry
/// per connection with its status line.
///
/// # Safety
/// `vm` comes from `vetro_machine_new*`.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn vetro_tls_state(vm: *mut Vm) -> usize {
    let vm = unsafe { vm_ref(vm) };
    let Some(t) = vm.tls.as_ref() else {
        return vm.set_result(b"{\"on\":false,\"connections\":[]}".to_vec());
    };
    let tr = &t.tracer;
    let x = tr.totals;
    let mut out = format!(
        "{{\"on\":true,\"dropped\":{},\"busy\":{},\"totals\":{{\"searches\":{},\"gaveUp\":{},\"bytes\":{},\"candidates\":{},\"found\":{}}},\"searching\":",
        tr.dropped,
        tr.busy(),
        x.searches,
        x.gave_up,
        x.bytes,
        x.candidates,
        x.found
    );
    match tr.searching() {
        Some((c, s, read, total)) => {
            let _ =
                write!(out, "{{\"client\":\"{c}\",\"server\":\"{s}\",\"read\":{read},\"total\":{total}}}");
        }
        None => out.push_str("null"),
    }
    out.push_str(",\"connections\":[");
    for (i, c) in tr.connections().enumerate() {
        if i > 0 {
            out.push(',');
        }
        let (opened, total) = c.session.counts();
        let _ = write!(
            out,
            "{{\"client\":\"{}\",\"server\":\"{}\",\"pid\":{},\"process\":{},\"package\":{},\"host\":{},\"suite\":{},\"records\":[{opened},{total}],\"bytes\":[{},{}],\"searches\":{},\"candidates\":{},\"searchedBytes\":{},\"searching\":{},\"secrets\":{},\"status\":{}}}",
            c.client,
            c.server,
            c.party.pid,
            quote(&c.party.process),
            c.party.package.as_deref().map_or("null".into(), quote),
            c.session.server_name().as_deref().map_or("null".into(), quote),
            c.session.suite.map_or("null".into(), |s| quote(s.name())),
            c.bytes.0,
            c.bytes.1,
            c.searches,
            c.searched.0,
            c.searched.1,
            c.searching(),
            c.session.labels().len(),
            quote(&c.status())
        );
    }
    out.push_str("]}");
    vm.set_result(out.into_bytes())
}

/// The key log (NSS `SSLKEYLOGFILE` text) of every connection.
///
/// # Safety
/// `vm` comes from `vetro_machine_new*`.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn vetro_tls_keylog(vm: *mut Vm) -> usize {
    let vm = unsafe { vm_ref(vm) };
    let log = vm.tls.as_ref().map(|t| t.tracer.keylog()).unwrap_or_default();
    vm.set_result(log.into_bytes())
}

/// The pcapng of the capture with the key log in a Decryption Secrets Block
/// (`epoch_us` as for `vetro_inspect_pcapng`): Wireshark decrypts it alone.
///
/// # Safety
/// `vm` comes from `vetro_machine_new*`.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn vetro_inspect_pcapng_keys(vm: *mut Vm, epoch_us: u64) -> usize {
    let vm = unsafe { vm_ref(vm) };
    vm.collect_capture();
    let log = vm.tls.as_ref().map(|t| t.tracer.keylog()).unwrap_or_default();
    let p = pcapng::write_with_secrets(
        vm.capture.frames(),
        &PcapngOptions { epoch_us, ..PcapngOptions::default() },
        &log,
    );
    vm.set_result(p)
}

/// The decrypted bytes of every connection, both directions, in base64:
/// `[{"client","server","process","toServer","fromServer"}]` (the tests
/// compare them byte for byte with what the server sent and received).
///
/// # Safety
/// `vm` comes from `vetro_machine_new*`.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn vetro_tls_streams(vm: *mut Vm) -> usize {
    let vm = unsafe { vm_ref(vm) };
    let mut out = String::from("[");
    if let Some(t) = vm.tls.as_ref() {
        for (i, c) in t.tracer.connections().enumerate() {
            let conv = c.conversation();
            if i > 0 {
                out.push(',');
            }
            let _ = write!(
                out,
                "{{\"client\":\"{}\",\"server\":\"{}\",\"process\":{},\"toServer\":{},\"fromServer\":{}}}",
                c.client,
                c.server,
                quote(&c.party.process),
                quote(&base64(&plaintext(&conv, true))),
                quote(&base64(&plaintext(&conv, false)))
            );
        }
    }
    out.push(']');
    vm.set_result(out.into_bytes())
}
