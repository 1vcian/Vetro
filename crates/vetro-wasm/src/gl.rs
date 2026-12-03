//! Accelerated guest graphics in the page (ADR 0037): the gfxstream decoder's
//! op batches go to the JS WebGL2 executor (`web/app/gl.mjs`) through the
//! import `vetro_host.gl_execute`; one call per batch, with pointers into
//! this module's memory (words, blob, and the buffer the read ops fill).

use vetro_machine::vetro_gfxstream::{Gfxstream, GlExecutor};
use vetro_platform::virtio::VirtioGpu;

#[cfg(target_arch = "wasm32")]
mod host {
    #[link(wasm_import_module = "vetro_host")]
    unsafe extern "C" {
        /// Runs one batch of ops: `words` u32 words, `blob` bytes, and the
        /// `out` bytes the read ops fill, in order.
        pub fn gl_execute(
            words: *const u32,
            nwords: usize,
            blob: *const u8,
            nblob: usize,
            out: *mut u8,
            nout: usize,
        );
    }
}

/// The batches' runner in JS (`vetro_host.gl_execute`).
#[derive(Default)]
pub struct JsExecutor;

impl GlExecutor for JsExecutor {
    #[cfg(target_arch = "wasm32")]
    fn execute(&mut self, words: &[u32], blob: &[u8], out: &mut [u8]) {
        // SAFETY: `vetro_host` import; it reads and writes the three buffers
        // only during the call.
        unsafe {
            host::gl_execute(
                words.as_ptr(),
                words.len(),
                blob.as_ptr(),
                blob.len(),
                out.as_mut_ptr(),
                out.len(),
            )
        }
    }

    #[cfg(not(target_arch = "wasm32"))]
    fn execute(&mut self, _words: &[u32], _blob: &[u8], _out: &mut [u8]) {}
}

std::thread_local! {
    /// This thread owns the WebGL context: the one that called [`enable`].
    static GL_THREAD: core::cell::Cell<bool> = const { core::cell::Cell::new(false) };
}

/// An executor bound to the thread that owns the WebGL context (ADR 0069).
/// With the cores in parallel the GPU is serviced on that thread (core 0's,
/// `Machine::set_gpu_on_host_thread`), but a device reset (Status = 0) runs
/// on the thread of whichever core wrote it, and destroys the renderer's
/// objects there: those batches, which read nothing back, wait here and run
/// on the owner thread before its next batch, in order. A batch with reads
/// on another thread cannot happen; it would read zeros (as in Node, where
/// there is no WebGL at all).
pub struct ThreadBound<E> {
    inner: E,
    deferred: Vec<(Vec<u32>, Vec<u8>)>,
    /// Batches deferred from another thread, in all.
    pub deferred_total: u64,
    /// Batches with reads that reached another thread (expected 0).
    pub stray_reads: u64,
}

impl<E: GlExecutor> ThreadBound<E> {
    pub fn new(inner: E) -> Self {
        ThreadBound { inner, deferred: Vec::new(), deferred_total: 0, stray_reads: 0 }
    }
}

/// The JS executor's batches from other threads: (deferred, with reads).
pub fn thread_stats(gl: &vetro_machine::vetro_gfxstream::gl::Gl) -> (u64, u64) {
    let e = gl.exec.borrow();
    let any: &dyn core::any::Any = &**e;
    any.downcast_ref::<ThreadBound<JsExecutor>>().map_or((0, 0), |t| (t.deferred_total, t.stray_reads))
}

impl<E: GlExecutor> GlExecutor for ThreadBound<E> {
    fn execute(&mut self, words: &[u32], blob: &[u8], out: &mut [u8]) {
        if !GL_THREAD.with(|t| t.get()) {
            if out.is_empty() {
                self.deferred.push((words.to_vec(), blob.to_vec()));
                self.deferred_total += 1;
            } else {
                out.fill(0);
                self.stray_reads += 1;
            }
            return;
        }
        for (w, b) in core::mem::take(&mut self.deferred) {
            self.inner.execute(&w, &b, &mut []);
        }
        self.inner.execute(words, blob, out);
    }
}

/// Gives the machine's gfxstream renderer the JS executor, bound to this
/// thread. False if the GPU has no 3D renderer.
pub fn enable(gpu: &mut VirtioGpu) -> bool {
    match gpu.renderer_as_mut::<Gfxstream>() {
        Some(r) => {
            GL_THREAD.with(|t| t.set(true));
            r.gl.set_executor(Box::new(ThreadBound::new(JsExecutor)));
            true
        }
        None => false,
    }
}

/// The pixels of the ColorBuffer shown on `scanout`, as RGBA rows from the
/// top of the screen (the texture's row 0 is the top: Android's buffer
/// order, see `Gl::surface_flush`). A host read for the page (screenshots, home-screen detection):
/// never visible to the guest.
pub fn scanout_rgba(gpu: &mut VirtioGpu, scanout: u32) -> Option<(u32, u32, Vec<u8>)> {
    let (res, rect) = gpu.scanout_3d(scanout)?;
    let r = gpu.renderer_as_mut::<Gfxstream>()?;
    let tex = r.gl.cbs.get(&res)?.tex;
    let (w, h, mut px) = r.read_color_buffer(res)?;
    if tex.bpp != 4 {
        return None;
    }
    if tex.swizzle {
        // Guest byte order (BGRA) back to RGBA.
        vetro_machine::vetro_gfxstream::formats::swap_rb(&mut px);
    }
    let (rw, rh) = (rect.width.min(w), rect.height.min(h));
    let mut out = vec![0u8; (rw * rh * 4) as usize];
    for y in 0..rh {
        // Scanout row y (from the top) = texture row rect.y + y.
        let src_row = rect.y + y;
        let s = ((src_row * w + rect.x) * 4) as usize;
        let d = (y * rw * 4) as usize;
        out[d..d + (rw * 4) as usize].copy_from_slice(&px[s..s + (rw * 4) as usize]);
    }
    Some((rw, rh, out))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{Arc, Mutex};

    /// Records the batches it runs (their first word) and answers reads.
    struct Log(Arc<Mutex<Vec<u32>>>);

    impl GlExecutor for Log {
        fn execute(&mut self, words: &[u32], _blob: &[u8], out: &mut [u8]) {
            self.0.lock().unwrap().push(words[0]);
            out.fill(7);
        }
    }

    /// A write-only batch from another thread (a core Worker resetting the
    /// GPU, ADR 0069) runs on the owner thread before its next batch, in
    /// order; a read from another thread reads zeros and is counted. Red
    /// without `ThreadBound`: the core Worker's batches ran nowhere and the
    /// renderer's objects stayed alive in WebGL.
    #[test]
    fn batches_from_another_thread_run_on_the_owner_thread() {
        let log = Arc::new(Mutex::new(Vec::new()));
        let mut e = ThreadBound::new(Log(log.clone()));
        GL_THREAD.with(|t| t.set(true));
        e.execute(&[1], &[], &mut []);
        let mut e = std::thread::scope(|s| {
            s.spawn(move || {
                e.execute(&[2], &[], &mut []);
                e.execute(&[3], &[], &mut []);
                let mut out = [1u8; 4];
                e.execute(&[4], &[], &mut out);
                assert_eq!(out, [0; 4], "no reads off the owner thread");
                e
            })
            .join()
            .unwrap()
        });
        assert_eq!(*log.lock().unwrap(), [1], "nothing ran on the other thread");
        assert_eq!((e.deferred_total, e.stray_reads), (2, 1));
        let mut out = [0u8; 2];
        e.execute(&[5], &[], &mut out);
        assert_eq!(out, [7, 7]);
        assert_eq!(*log.lock().unwrap(), [1, 2, 3, 5], "deferred first, in order");
    }
}
