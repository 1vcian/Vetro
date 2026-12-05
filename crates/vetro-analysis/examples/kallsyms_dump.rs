//! Research (docs/research/no-emulated-kernel.md): prints the kallsyms of a
//! kernel `Image` as `addr T name` lines.
fn main() {
    let path = std::env::args().nth(1).expect("usage: kallsyms_dump IMAGE");
    let image = std::fs::read(path).expect("read the image");
    let syms = vetro_analysis::introspect::kallsyms::Symbols::from_image(&image).expect("kallsyms");
    for s in syms.iter() {
        println!("{:016x} T {}", s.addr, s.name);
    }
}
