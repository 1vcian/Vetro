//! JIT engine on wasmtime (ADR 0012): runs outside the browser the
//! same modules that JavaScript's `WebAssembly` runs in the browser.
//!
//! A single `Store` with one linear memory (`env.mem`, where
//! `JitState` lives) and the functions `env.ld`/`env.st`, which call the [`Host`]
//! passed to [`Engine::run`]. Every compiled module becomes an instance in the
//! same store; wasmtime does not free instances before the store and
//! allows at most 10000: when `compile` fails the driver calls
//! [`Engine::reset`], which starts again with a new store.

use std::cell::Cell;
use std::collections::HashMap;
use std::ptr::NonNull;
use std::sync::{Mutex, OnceLock};

use vetro_jit::engine::TABLE_SIZE;
use vetro_jit::state::off;
use vetro_jit::{Engine, FAULT, Host, STOP};
use wasmtime::{
    Caller, Instance, Linker, Memory, MemoryType, Ref, RefType, Store, Table, TableType, TypedFunc,
};

/// Store data: the `Host` of the current run (only during `run`).
struct Ctx {
    host: Option<NonNull<dyn Host + 'static>>,
}

pub struct NativeEngine {
    store: Store<Ctx>,
    memory: Memory,
    table: Table,
    linker: Linker<Ctx>,
    /// The runtime module (`rt.*`), to re-instantiate after `reset`.
    runtime: Option<wasmtime::Module>,
    /// [`Engine::shared_table`] (ADR 0049): true unless a test turns it off.
    shared_table: bool,
    /// The precompiled module (ADR 0077) and its instance in this store,
    /// made at the first [`Engine::aot_part`] after a reset.
    aot: Option<wasmtime::Module>,
    aot_instance: Option<(Instance, Vec<TypedFunc<i32, i32>>)>,
}

/// Compiled and instantiated module: one function per block.
pub struct NativeModule {
    _instance: Instance,
    funcs: Vec<TypedFunc<i32, i32>>,
    module: wasmtime::Module,
    /// The id it is published under (ADR 0068), withdrawn when it is dropped.
    published: Cell<Option<u32>>,
}

/// One wasmtime engine for the process: a module compiled by one core's
/// engine can be instantiated in another core's store (ADR 0068).
fn wasmtime_engine() -> &'static wasmtime::Engine {
    static ENGINE: OnceLock<wasmtime::Engine> = OnceLock::new();
    ENGINE.get_or_init(|| {
        let mut config = wasmtime::Config::new();
        config.cranelift_opt_level(wasmtime::OptLevel::Speed);
        // Atomics and fences in the regions of cores in parallel (ADR 0042).
        config.wasm_threads(true);
        wasmtime::Engine::new(&config).expect("wasmtime configuration")
    })
}

/// The modules published to the other cores' engines (ADR 0068), by id.
fn published() -> std::sync::MutexGuard<'static, HashMap<u32, wasmtime::Module>> {
    static PUBLISHED: OnceLock<Mutex<HashMap<u32, wasmtime::Module>>> = OnceLock::new();
    PUBLISHED.get_or_init(Default::default).lock().unwrap_or_else(|e| e.into_inner())
}

impl Drop for NativeModule {
    fn drop(&mut self) {
        if let Some(id) = self.published.get() {
            published().remove(&id);
        }
    }
}

/// The `Host` of the current run.
///
/// # Safety
/// Must be called only inside `NativeEngine::run`, which sets the pointer to
/// a `&mut dyn Host` alive for the whole call and clears it at the end.
unsafe fn host<'a>(caller: &Caller<'_, Ctx>) -> &'a mut dyn Host {
    let p = caller.data().host.expect("ld/st outside a run");
    // SAFETY: see above; no other reference to the Host is live while
    // the WASM block runs.
    unsafe { &mut *p.as_ptr() }
}

fn set_detail(memory: Memory, caller: &mut Caller<'_, Ctx>, state: i32, code: u32) {
    let o = state as u32 as usize + off::EXIT_DETAIL as usize;
    memory.data_mut(caller)[o..o + 4].copy_from_slice(&code.to_le_bytes());
}

impl NativeEngine {
    pub fn new() -> Self {
        let (store, memory, table, linker) = Self::store(wasmtime_engine());
        NativeEngine {
            store,
            memory,
            table,
            linker,
            runtime: None,
            shared_table: true,
            aot: None,
            aot_instance: None,
        }
    }

    /// New store with its memory and the `env.*` imports.
    fn store(engine: &wasmtime::Engine) -> (Store<Ctx>, Memory, Table, Linker<Ctx>) {
        let mut store = Store::new(engine, Ctx { host: None });
        let memory = Memory::new(&mut store, MemoryType::new(1, None)).expect("JIT memory");
        let table =
            Table::new(&mut store, TableType::new(RefType::FUNCREF, TABLE_SIZE, None), Ref::Func(None))
                .expect("JIT table");
        let mut linker = Linker::new(engine);
        linker.define(&store, "env", "mem", memory).expect("env.mem");
        linker.define(&store, "env", "tbl", table).expect("env.tbl");
        linker
            .func_wrap(
                "env",
                "ld",
                move |mut caller: Caller<'_, Ctx>, state: i32, va: i64, size: i32| -> i64 {
                    // SAFETY: called only from a block executed by `run`.
                    let h = unsafe { host(&caller) };
                    match h.ld(memory.data_mut(&mut caller), va as u64, size as u32) {
                        Ok(v) => v as i64,
                        Err(()) => {
                            set_detail(memory, &mut caller, state, FAULT);
                            0
                        }
                    }
                },
            )
            .expect("env.ld");
        linker
            .func_wrap(
                "env",
                "st",
                move |mut caller: Caller<'_, Ctx>, state: i32, va: i64, size: i32, value: i64| -> i32 {
                    // SAFETY: called only from a block executed by `run`.
                    let h = unsafe { host(&caller) };
                    match h.st(memory.data_mut(&mut caller), va as u64, size as u32, value as u64) {
                        Ok(false) => 0,
                        Ok(true) => {
                            set_detail(memory, &mut caller, state, STOP);
                            1
                        }
                        Err(()) => {
                            set_detail(memory, &mut caller, state, FAULT);
                            1
                        }
                    }
                },
            )
            .expect("env.st");
        linker
            .func_wrap("env", "vsync", move |mut caller: Caller<'_, Ctx>, state: i32| {
                // SAFETY: called only from a block executed by `run`.
                let h = unsafe { host(&caller) };
                h.vsync(memory.data_mut(&mut caller), state as u32)
            })
            .expect("env.vsync");
        linker
            .func_wrap(
                "env",
                "simd",
                move |mut caller: Caller<'_, Ctx>, state: i32, word: i32, x: i64, nzcv: i32| -> i64 {
                    let mem = memory.data_mut(&mut caller);
                    vetro_jit::helper::exec(mem, state as u32 as usize, word as u32, x as u64, nzcv as u32)
                        as i64
                },
            )
            .expect("env.simd");
        linker
            .func_wrap("env", "resolve", move |mut caller: Caller<'_, Ctx>, _state: i32| -> i32 {
                // SAFETY: called only from the dispatcher executed by `run`.
                let h = unsafe { host(&caller) };
                h.resolve(memory.data_mut(&mut caller)) as i32
            })
            .expect("env.resolve");
        (store, memory, table, linker)
    }
}

/// The system-mode JIT on wasmtime, for `Machine::set_jit`
/// (default configuration, threshold `hot_threshold`; with
/// `VETRO_JIT_PROFILE=1` it counts the interpreter's instructions by class).
pub fn system_jit(hot_threshold: u32) -> Box<dyn vetro_jit::SysJitDyn> {
    let profile = std::env::var("VETRO_JIT_PROFILE").is_ok_and(|v| v == "1");
    let cfg = vetro_jit::SysJitConfig { hot_threshold, profile, ..vetro_jit::SysJitConfig::default() };
    Box::new(vetro_jit::SysJit::new(NativeEngine::new(), cfg))
}

impl Default for NativeEngine {
    fn default() -> Self {
        Self::new()
    }
}

impl NativeEngine {
    /// Chaining as with an engine whose instances may not import the table
    /// (`false`: within the module and through the dispatcher, ADR 0049), for
    /// the tests of both kinds. Before the first module.
    pub fn set_shared_table(&mut self, on: bool) {
        self.shared_table = on;
    }

    /// The precompiled module (ADR 0077): its parts are taken with
    /// [`Engine::aot_part`].
    pub fn set_aot(&mut self, wasm: &[u8]) -> Result<(), String> {
        self.aot = Some(wasmtime::Module::new(self.store.engine(), wasm).map_err(|e| format!("{e:#}"))?);
        self.aot_instance = None;
        Ok(())
    }

    /// Instantiates a compiled module in the store.
    fn instantiate(&mut self, module: wasmtime::Module) -> Result<NativeModule, String> {
        let instance = self.linker.instantiate(&mut self.store, &module).map_err(|e| format!("{e:#}"))?;
        let mut funcs = Vec::new();
        while let Ok(f) = instance.get_typed_func::<i32, i32>(&mut self.store, &format!("b{}", funcs.len())) {
            funcs.push(f);
        }
        Ok(NativeModule { _instance: instance, funcs, module, published: Cell::new(None) })
    }

    /// Instantiates the runtime in the store and offers its exports as `rt.*`.
    fn link_runtime(&mut self) -> Result<(), String> {
        let Some(m) = &self.runtime else { return Ok(()) };
        let inst = self.linker.instantiate(&mut self.store, m).map_err(|e| format!("{e:#}"))?;
        self.linker.instance(&mut self.store, "rt", inst).map_err(|e| format!("{e:#}"))?;
        Ok(())
    }
}

impl Engine for NativeEngine {
    type Module = NativeModule;

    fn runtime(&mut self, wasm: &[u8]) -> Result<(), String> {
        self.runtime = Some(wasmtime::Module::new(self.store.engine(), wasm).map_err(|e| format!("{e:#}"))?);
        self.link_runtime()
    }

    fn compile(&mut self, wasm: &[u8]) -> Result<NativeModule, String> {
        let module = wasmtime::Module::new(self.store.engine(), wasm).map_err(|e| format!("{e:#}"))?;
        self.instantiate(module)
    }

    /// Every engine of the process shares one wasmtime engine: the module is
    /// offered as it is (ADR 0068).
    fn share(&mut self, m: &NativeModule, id: u32) -> bool {
        published().insert(id, m.module.clone());
        m.published.set(Some(id));
        true
    }

    fn adopt(&mut self, id: u32, _regions: u32) -> Option<NativeModule> {
        let module = published().get(&id)?.clone();
        self.instantiate(module).ok()
    }

    /// One instance of the precompiled module per store; a part is a view
    /// of its functions.
    fn aot_part(&mut self, first: u32, count: u32) -> Option<NativeModule> {
        let module = self.aot.clone()?;
        if self.aot_instance.is_none() {
            let m = self.instantiate(module.clone()).ok()?;
            self.aot_instance = Some((m._instance, m.funcs.clone()));
        }
        let (instance, funcs) = self.aot_instance.as_ref()?;
        let funcs = funcs.get(first as usize..(first + count) as usize)?.to_vec();
        Some(NativeModule { _instance: *instance, funcs, module, published: Cell::new(None) })
    }

    fn run(&mut self, m: &NativeModule, index: u32, state: u32, host: &mut dyn Host) -> u32 {
        let p: NonNull<dyn Host + '_> = NonNull::from(host);
        // SAFETY: only the lifetime is erased; the pointer stays valid for
        // the whole call and is cleared before returning.
        let p: NonNull<dyn Host + 'static> = unsafe { std::mem::transmute(p) };
        self.store.data_mut().host = Some(p);
        let r = m.funcs[index as usize].call(&mut self.store, state as i32);
        self.store.data_mut().host = None;
        match r {
            Ok(code) => code as u32,
            // The translator's modules have no traps (no divisions by
            // zero, no out-of-memory accesses): a trap is a bug.
            Err(e) => panic!("trap in a JIT block: {e:#}"),
        }
    }

    fn memory(&mut self) -> &mut [u8] {
        self.memory.data_mut(&mut self.store)
    }

    fn place(&mut self, m: &NativeModule, count: u32, base: u32) {
        for i in 0..count {
            let f = *m.funcs[i as usize].func();
            self.table.set(&mut self.store, (base + i) as u64, Ref::Func(Some(f))).expect("table entry");
        }
    }

    fn reserve(&mut self, bytes: usize) {
        let have = self.memory.data_size(&self.store);
        if have < bytes {
            let pages = (bytes - have).div_ceil(65536) as u64;
            self.memory.grow(&mut self.store, pages).expect("JIT memory");
        }
    }

    /// Blocks reach only the store's memory: this holds for the host's
    /// bytes that live in it (the tests use it as guest RAM).
    fn host_address(&mut self, p: *const u8, len: usize) -> Option<u32> {
        let base = self.memory.data_ptr(&self.store) as usize;
        let size = self.memory.data_size(&self.store);
        let off = (p as usize).checked_sub(base)?;
        (off.checked_add(len)? <= size && off + len <= u32::MAX as usize).then_some(off as u32)
    }

    /// wasmtime's instances refer to the imported table (ADR 0049), unless the
    /// tests ask for the chaining of engines without (`set_shared_table`).
    fn shared_table(&mut self) -> bool {
        self.shared_table
    }

    /// New store: the old instances (and the memory) are freed with it.
    fn reset(&mut self) {
        let (store, memory, table, linker) = Self::store(self.store.engine());
        self.store = store;
        self.memory = memory;
        self.table = table;
        self.linker = linker;
        self.aot_instance = None;
        self.link_runtime().expect("JIT runtime");
    }
}
