// TEMPORARY (trial): what the copy-on-write layer costs per request.
use std::hint::black_box;
use std::time::Instant;
use vetro_platform::virtio::{BlockBackend, BlockError, CowBackend};
struct Base(Vec<u8>);
const SIZE: u64 = 16177430528;
impl BlockBackend for Base {
    fn size(&self) -> u64 { SIZE }
    fn read_sectors(&mut self, s: u64, b: &mut [u8]) -> Result<(), BlockError> {
        let at = (s as usize * 512) % (self.0.len() - b.len());
        b.copy_from_slice(&self.0[at..at + b.len()]);
        Ok(())
    }
    fn write_sectors(&mut self, _: u64, _: &[u8]) -> Result<(), BlockError> { Err(BlockError::ReadOnly) }
    fn flush(&mut self) -> Result<(), BlockError> { Ok(()) }
}
fn main() {
    let n: u64 = 24000; // the clusters of a ready-made phone, then a large one
    for (what, n) in [("ready-made phone", n), ("large phone", 280_000)] {
        let start = 803_584u64;
        let mut w = vetro_snapshot::Writer::new();
        w.u64(SIZE);
        let ks: Vec<u64> = (0..n).map(|i| (start + i) % (1 << 20)).collect();
        let mut ks2 = ks.clone(); ks2.sort();
        w.seq(ks2, |w, c| { w.u64(c); let mut d = vec![0u8; 4096]; for (i, x) in d.iter_mut().enumerate() { *x = (c as usize * 31 + i / 7) as u8; } vetro_snapshot::compress(w, &d); });
        let file = w.into_bytes();
        let mut cow = CowBackend::new(Base(vec![7u8; 8 << 20]));
        let t = Instant::now();
        cow.restore_state(&mut vetro_snapshot::Reader::new(&file)).unwrap();
        let restore = t.elapsed().as_secs_f64() * 1e3;
        let hi = if std::env::args().nth(1).as_deref() == Some("cut") { 1u64 << 20 } else { 0 };
        let mut buf = vec![0u8; 65536];
        let mut time = |name: &str, at: &dyn Fn(u64) -> u64| {
            let mut best = f64::MAX;
            for _ in 0..7 {
                let t = Instant::now();
                for i in 0..4096u64 { cow.read_sectors(at(i) * 8, &mut buf).unwrap(); black_box(&buf); }
                best = best.min(t.elapsed().as_secs_f64());
            }
            print!(" {name} {:.0} ns/4KiB", best * 1e9 / (4096.0 * 16.0));
        };
        print!("COST {what}: restore {restore:.0} ms;");
        time("written", &|i| start + hi + (i * 16 * 7) % (n.min((1 << 20) - start) - 16));
        time("base", &|i| 20_000 + i * 16 * 5);
        let mut best = f64::MAX;
        for _ in 0..5 { let t = Instant::now(); let mut w = vetro_snapshot::Writer::new(); cow.save_state(&mut w); best = best.min(t.elapsed().as_secs_f64()); black_box(w.into_bytes().len()); }
        println!(" save {:.0} ms", best * 1e3);
    }
}
