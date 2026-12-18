//! The GPU snapshot test's two phases (`tests/web/gl.mjs`, ADR 0037): the
//! read-back contents of a snapshot come from a real WebGL2 context, so the
//! browser runs phase A and hands its readback bytes to phase B.
//!
//!   cargo run -p vetro-gfxstream --example snapshot -- save DIR
//!     DIR/snap-a.bin: the scene, then the snapshot's readback batches, one
//!     per item (ADR 0088 step 2); DIR/snap-a-save.json: `{"from": N}`, the
//!     index of the first of those batches in snap-a.bin.
//!     Every mode runs `scene_churn` after the scene: objects created and
//!     deleted again, whose records a restore must not replay.
//!   cargo run -p vetro-gfxstream --example snapshot -- restore DIR OUTS
//!     the scene again, the snapshot saved with OUTS (what the browser read
//!     back in phase A's readback batches, concatenated in order), restored
//!     into a new renderer, then the guest redraws: DIR/snap-b.bin (to replay
//!     on a fresh WebGL2 context) and DIR/snap-expected.rgba (the window
//!     after the redraw).
//!   cargo run -p vetro-gfxstream --example snapshot -- capture DIR OUTS
//!     a graphics capture (ADR 0071): the scene again, a capture keyframe
//!     taken with OUTS as its readbacks, then the same renderer goes on and
//!     the guest redraws; DIR/capture.bin is the keyframe followed by the
//!     redraw's batches, which on a fresh WebGL2 context must give
//!     DIR/snap-expected.rgba; DIR/capture-key.bin the keyframe alone.

use vetro_gfxstream::guest::{Guest, scene, scene_churn, scene_redraw, scene_redraw_expected};
use vetro_gfxstream::{GlExecutor, NullExecutor, Recorder};
use vetro_platform::virtio::gpu::Renderer3d;

/// Answers the batches it runs, in order, with consecutive slices of the
/// given bytes: each batch takes as many as its read ops fill. A save reads
/// back one item per batch (ADR 0088 step 2); answering only the first batch
/// with all the bytes, as this did when a save was one batch, gave the first
/// item the browser's last item and every other item zeros (ADR 0096).
struct Scripted {
    bytes: Vec<u8>,
    at: usize,
}

impl Scripted {
    fn new(bytes: Vec<u8>) -> Self {
        Scripted { bytes, at: 0 }
    }
}

impl GlExecutor for Scripted {
    fn execute(&mut self, _words: &[u32], _blob: &[u8], out: &mut [u8]) {
        let end = self.at + out.len();
        assert!(
            end <= self.bytes.len(),
            "the readbacks ask for {end} bytes, phase A read back {}",
            self.bytes.len()
        );
        out.copy_from_slice(&self.bytes[self.at..end]);
        self.at = end;
    }
}

/// Phase A's bytes were all used: as many as the readbacks asked for.
fn all_used(gu: &mut Guest) {
    let exec = gu.gfx.gl.set_executor(Box::new(NullExecutor::default()));
    let any: Box<dyn std::any::Any> = exec;
    let s = any.downcast::<Scripted>().expect("the scripted executor");
    assert_eq!(s.at, s.bytes.len(), "phase A read back {} bytes, the readbacks used {}", s.bytes.len(), s.at);
}

/// Batches in a recording (`Recorder::log`).
fn batches(log: &[u8]) -> usize {
    let u = |p: usize| u32::from_le_bytes(log[p..p + 4].try_into().unwrap()) as usize;
    let (mut p, mut n) = (0, 0);
    while p + 12 <= log.len() {
        p += 12 + u(p) * 4 + u(p + 4) + u(p + 8);
        n += 1;
    }
    n
}

fn take_recording(gu: &mut Guest) -> Vec<u8> {
    let exec = gu.gfx.gl.set_executor(Box::new(NullExecutor::default()));
    let any: Box<dyn std::any::Any> = exec;
    any.downcast::<Recorder<NullExecutor>>().expect("the recorder").log
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    let dir = args.get(2).cloned().unwrap_or_else(|| ".".into());
    std::fs::create_dir_all(&dir).unwrap();
    match args.get(1).map(String::as_str) {
        Some("save") => {
            let mut gu = Guest::new(Box::new(Recorder::new(NullExecutor::default())));
            scene(&mut gu);
            scene_churn(&mut gu);
            gu.gfx.flush_ops();
            let mut log = take_recording(&mut gu);
            let from = batches(&log);
            gu.gfx.gl.set_executor(Box::new(Recorder::new(NullExecutor::default())));
            let mut w = vetro_snapshot::Writer::new();
            gu.gfx.save_state(&mut w);
            let save = take_recording(&mut gu);
            let n = batches(&save);
            log.extend(save);
            std::fs::write(format!("{dir}/snap-a.bin"), &log).unwrap();
            std::fs::write(format!("{dir}/snap-a-save.json"), format!("{{\"from\": {from}}}\n")).unwrap();
            println!(
                "{dir}/snap-a.bin: {} bytes, the save's {n} readback batches from batch {from}",
                log.len()
            );
        }
        Some("restore") => {
            let outs = std::fs::read(&args[3]).unwrap();
            let mut gu = Guest::new(Box::new(NullExecutor::default()));
            scene(&mut gu);
            scene_churn(&mut gu);
            gu.gfx.flush_ops();
            gu.gfx.gl.set_executor(Box::new(Scripted::new(outs)));
            let mut w = vetro_snapshot::Writer::new();
            gu.gfx.save_state(&mut w);
            all_used(&mut gu);
            let bytes = w.into_bytes();
            let mut other = Guest::new(Box::new(Recorder::new(NullExecutor::default())));
            other.gfx.restore_state(&mut vetro_snapshot::Reader::new(&bytes)).unwrap();
            scene_redraw(&mut other);
            other.gfx.flush_ops();
            let log = take_recording(&mut other);
            std::fs::write(format!("{dir}/snap-b.bin"), &log).unwrap();
            std::fs::write(format!("{dir}/snap-expected.rgba"), scene_redraw_expected()).unwrap();
            println!("{dir}/snap-b.bin: {} bytes, snapshot {} bytes", log.len(), bytes.len());
        }
        Some("capture") => {
            let outs = std::fs::read(&args[3]).unwrap();
            let mut gu = Guest::new(Box::new(NullExecutor::default()));
            scene(&mut gu);
            scene_churn(&mut gu);
            gu.gfx.flush_ops();
            gu.gfx.gl.set_executor(Box::new(Scripted::new(outs)));
            let mut log = gu.gfx.capture_keyframe(usize::MAX).expect("the keyframe");
            all_used(&mut gu);
            let key = log.len();
            gu.gfx.gl.set_executor(Box::new(Recorder::new(NullExecutor::default())));
            scene_redraw(&mut gu);
            gu.gfx.flush_ops();
            log.extend(take_recording(&mut gu));
            std::fs::write(format!("{dir}/capture.bin"), &log).unwrap();
            std::fs::write(format!("{dir}/capture-key.bin"), &log[..key]).unwrap();
            std::fs::write(format!("{dir}/snap-expected.rgba"), scene_redraw_expected()).unwrap();
            println!("{dir}/capture.bin: {} bytes, keyframe {key} bytes", log.len());
        }
        _ => {
            eprintln!("usage: snapshot save DIR | snapshot restore DIR OUTS | snapshot capture DIR OUTS");
            std::process::exit(2);
        }
    }
}
