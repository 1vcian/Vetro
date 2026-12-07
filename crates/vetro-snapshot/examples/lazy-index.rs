//! The side file of a snapshot for lazy restore (ADR 0078).
//!
//! ```sh
//! cargo run --release -p vetro-snapshot --example lazy-index -- <key>.snap <key>.lazy [order.txt]
//! cargo run --release -p vetro-snapshot --example lazy-index -- --check <key>.snap <key>.lazy
//! ```
//!
//! `order.txt`: pieces in the order of first use, one per line (made from a
//! traced session); without it the side file has no order (file order).
//! `VETRO_LAZY_PIECE=<bytes>`: another piece target than `PIECE_TARGET`.
//! Prints what the side file says about the snapshot.
//!
//! `--check`: the side file is this snapshot's and whole: its own SHA-256,
//! the snapshot's head it names, and every piece rebuilt from the snapshot's
//! bytes through the loader a restore uses (each piece's SHA-256, the pages
//! its entries write, their count). Exits 1 with the reason otherwise.

use vetro_snapshot::lazy::{Index, Loader, PIECE_TARGET, head_matches};

fn main() {
    let args: Vec<String> = std::env::args().collect();
    if args.get(1).map(String::as_str) == Some("--check") {
        if args.len() < 4 {
            eprintln!("usage: lazy-index --check <snap> <side.lazy>");
            std::process::exit(2);
        }
        check(&args[2], &args[3]);
        return;
    }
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

fn check(snap: &str, side: &str) {
    let fail = |why: String| -> ! {
        eprintln!("side file NOT OK: {side}: {why}");
        std::process::exit(1);
    };
    let file = std::fs::read(snap).unwrap_or_else(|e| fail(format!("{snap}: {e}")));
    let bytes = std::fs::read(side).unwrap_or_else(|e| fail(format!("{e}")));
    let ix = Index::decode(&bytes).unwrap_or_else(|e| fail(format!("{e}")));
    if ix.snap_len != file.len() as u64 {
        fail(format!("for a snapshot of {} bytes, this one has {}", ix.snap_len, file.len()));
    }
    if !head_matches(&ix, &file[..ix.head_len as usize]) {
        fail("its head is not this snapshot's".into());
    }
    let (pieces, order) = (ix.pieces.len(), ix.order.len());
    let ram = ix.data_len as usize;
    let mut loader = Loader::new(ix);
    let mut pages = 0usize;
    let all: Vec<u32> = loader.index.fetch_order();
    let mut fetch = |_: u32, p: &vetro_snapshot::lazy::Piece| {
        Ok(file[p.at as usize..(p.at + p.len as u64) as usize].to_vec())
    };
    for p in all {
        pages += loader
            .fill(p, &mut fetch, &mut |i, d| assert!(i * 4096 + d.len() <= ram))
            .unwrap_or_else(|e| fail(format!("piece {p}: {e}")));
    }
    if loader.left() != 0 {
        fail(format!("{} pieces not filled", loader.left()));
    }
    println!("side file OK: {side}: {pieces} pieces, {pages} pages, order of {order} pieces, for {snap}");
}
