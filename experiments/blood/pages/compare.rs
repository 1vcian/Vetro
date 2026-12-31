//! Test-only adapter for Chrome. The host writes the input after allocation
//! and reads the result only once pages_run has returned.
#[allow(dead_code)]
#[path = "../../../crates/vetro-jit/src/wasm.rs"]
mod wasm;

use std::cell::RefCell;
use vetro_snapshot::{BLOCK, is_zero, lz};
use wasm::{Func, op};

thread_local! {
    static DATA: RefCell<[Vec<u8>; 2]> = RefCell::new([Vec::new(), Vec::new()]);
}

#[unsafe(no_mangle)]
pub extern "C" fn reserve(index: usize, len: usize) -> *mut u8 {
    DATA.with_borrow_mut(|buffers| {
        buffers[index].resize(len, 0);
        buffers[index].as_mut_ptr()
    })
}

fn append(dst: &mut [u8], bytes: &[u8]) -> usize {
    dst[..4].copy_from_slice(&(bytes.len() as u32).to_le_bytes());
    dst[4..4 + bytes.len()].copy_from_slice(bytes);
    4 + bytes.len()
}

// Emit a function body taking and returning an i64, with signed immediates.
fn emit(f: &mut Func, src: &[u8]) {
    f.code.clear();
    f.local_get(0);
    for pair in src.chunks_exact(2) {
        let v = i16::from_le_bytes([pair[0], pair[1]]);
        f.i64_const(v as i64).op(if v < 0 { op::I64_XOR } else { op::I64_ADD });
    }
    f.end();
}

#[unsafe(no_mangle)]
pub extern "C" fn pages_run(mode: u32, len: usize) -> usize {
    DATA.with_borrow_mut(|[input, dst]| {
        let src = &input[..len];
        let mut at = 0;
        match mode {
            0 => {
                for page in src.chunks_exact(BLOCK) {
                    dst[at] = is_zero(page) as u8;
                    at += 1;
                }
            }
            1 => {
                let mut table = lz::Table::new();
                let mut scratch = Vec::with_capacity(8192);
                for page in src.chunks_exact(BLOCK) {
                    scratch.clear();
                    lz::compress(page, &mut scratch, &mut table);
                    at += append(&mut dst[at..], &scratch);
                }
            }
            2 => {
                let mut f = Func { code: Vec::with_capacity(512), ..Default::default() };
                for block in src.chunks_exact(128) {
                    emit(&mut f, block);
                    at += append(&mut dst[at..], &f.code);
                }
            }
            3 => {
                for page in src.chunks_exact(BLOCK) {
                    if !is_zero(page) {
                        dst[at..at + BLOCK].copy_from_slice(page);
                        at += BLOCK;
                    }
                }
            }
            _ => unreachable!(),
        }
        at
    })
}
