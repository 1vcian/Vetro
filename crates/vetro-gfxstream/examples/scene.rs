//! Writes the op stream of the synthetic scene (`vetro_gfxstream::guest::scene`)
//! and the image it must produce, for the browser rendering test
//! (`tests/web/gl.mjs`, ADR 0037):
//!
//!   cargo run -p vetro-gfxstream --example scene -- OUT_DIR
//!
//! OUT_DIR/scene.bin is a `Recorder` log (replayed with `replayRecording` of
//! web/app/gl.mjs); OUT_DIR/scene-expected.rgba the expected pixels of the
//! window's ColorBuffer (texture row 0 first, RGBA, 64x64). The same for the
//! OpenGL ES 1 frame (`scene_es1`): OUT_DIR/scene-es1.bin and
//! OUT_DIR/scene-es1-expected.rgba, and its lit frame (`scene_es1_lit`):
//! OUT_DIR/scene-es1-lit.bin and OUT_DIR/scene-es1-lit-expected.rgba; the
//! same for `scene_es1_combine` (scene-es1-combine.*).

use vetro_gfxstream::guest::{
    Guest, scene, scene_es1, scene_es1_combine, scene_es1_combine_expected, scene_es1_expected,
    scene_es1_lit, scene_es1_lit_expected, scene_expected,
};
use vetro_gfxstream::{GlExecutor, NullExecutor, Recorder};

fn main() {
    let dir = std::env::args().nth(1).unwrap_or_else(|| ".".into());
    record(&dir, "scene", scene, &scene_expected());
    record(&dir, "scene-es1", scene_es1, &scene_es1_expected());
    record(&dir, "scene-es1-lit", scene_es1_lit, &scene_es1_lit_expected());
    record(&dir, "scene-es1-combine", scene_es1_combine, &scene_es1_combine_expected());
}

fn record(dir: &str, name: &str, draw: fn(&mut Guest) -> Vec<u8>, expected: &[u8]) {
    let mut gu = Guest::new(Box::new(Recorder::new(NullExecutor::default())));
    draw(&mut gu);
    gu.gfx.flush_ops();
    let exec = gu.gfx.gl.set_executor(Box::new(NullExecutor::default()));
    let any: Box<dyn std::any::Any> = exec;
    let rec = any.downcast::<Recorder<NullExecutor>>().expect("the recorder");
    let _: &dyn GlExecutor = &*rec;
    std::fs::create_dir_all(dir).unwrap();
    std::fs::write(format!("{dir}/{name}.bin"), &rec.log).unwrap();
    std::fs::write(format!("{dir}/{name}-expected.rgba"), expected).unwrap();
    println!("{dir}/{name}.bin: {} bytes", rec.log.len());
}
