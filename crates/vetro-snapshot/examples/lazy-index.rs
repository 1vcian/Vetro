//! The side file of a snapshot for lazy restore (ADR 0078).
//!
//! ```sh
//! cargo run --release -p vetro-snapshot --example lazy-index -- <key>.snap <key>.lazy [order.txt]
//! ```
//!
//! `order.txt`: pieces in the order of first use, one per line (made from a
//! traced session); without it the side file has no order (file order).
//! `VETRO_LAZY_PIECE=<bytes>`: another piece target than `PIECE_TARGET`.
//! Prints what the side file says about the snapshot.

use vetro_snapshot::lazy::{Index, PIECE_TARGET};

fn main() {
    let args: Vec<String> = std::env::args().collect();
    if args.len() < 3 {
        eprintln!("usage: lazy-index <snap> <out.lazy> [order.txt]");
        std::process::exit(2);
    }
    let file = std::fs::read(&args[1]).expect("read the snapshot");
    let target = std::env::var("VETRO_LAZY_PIECE").ok().and_then(|v| v.parse().ok()).unwrap_or(PIECE_TARGET);
    let mut ix = Index::build(&file, target).unwrap_or_else(|e| {
        eprintln!("{}: {e}", args[1]);
        std::process::exit(1);
    });
    if let Some(o) = args.get(3) {
        let text = std::fs::read_to_string(o).expect("read the order");
        let order: Vec<u32> = text.lines().filter_map(|l| l.trim().parse().ok()).collect();
        ix.set_order(&order);
    }
    let out = ix.encode();
    std::fs::write(&args[2], &out).expect("write the side file");
    let mib = |b: u64| b as f64 / (1 << 20) as f64;
    let ram_section = ix.snap_len - ix.head_len;
    let nonzero = (0..ix.pages()).filter(|&p| ix.piece_of(p).is_some()).count();
    let lens: Vec<u32> = ix.pieces.iter().map(|p| p.len).collect();
    let max = lens.iter().copied().max().unwrap_or(0);
    println!("snapshot          {:.1} MiB", mib(ix.snap_len));
    println!("head (eager)      {:.1} MiB", mib(ix.head_len));
    println!("RAM section       {:.1} MiB", mib(ram_section));
    println!(
        "RAM               {:.0} MiB, {} pages, {} non-zero ({:.0} MiB)",
        mib(ix.data_len),
        ix.pages(),
        nonzero,
        mib(nonzero as u64 * 4096)
    );
    println!(
        "pieces            {} (mean {:.0} KiB, largest {} KiB)",
        ix.pieces.len(),
        mib(ram_section) * 1024.0 / ix.pieces.len().max(1) as f64,
        max / 1024
    );
    println!("order             {} pieces", ix.order.len());
    println!("side file         {} bytes", out.len());
}
