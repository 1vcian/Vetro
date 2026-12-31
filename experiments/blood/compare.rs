#![no_std]
#[path = "../../crates/vetro-cpu/src/bits.rs"]
mod bits;
#[panic_handler]
fn panic(_: &core::panic::PanicInfo) -> ! {
    core::arch::wasm32::unreachable()
}
#[no_mangle]
pub extern "C" fn masks_run(start: u32, count: u32, part: u32) -> u64 {
    let mut h = 0u64;
    for i in start..start + count {
        let m = bits::decode_bit_masks(
            (i >> 12) & 1,
            (i >> 6) & 63,
            i & 63,
            i & 8192 != 0,
            if i & 16384 != 0 { 64 } else { 32 },
        );
        let v = match m {
            None => 0,
            Some((a, b)) => {
                if part == 0 {
                    a
                } else if part == 1 {
                    b
                } else {
                    1
                }
            }
        };
        h = h.wrapping_mul(31).wrapping_add(v);
    }
    h
}

// The workflow extracts the private helper from the exact Vetro revision under test.
include!(env!("VETRO_ADC"));

fn adc(x: u64, y: u64, mode: u32) -> (u64, u64) {
    let (r, (n, z, c, v)) = add_with_carry(x, y, mode & 1 != 0, mode & 2 != 0);
    (r, ((n as u64) << 3) | ((z as u64) << 2) | ((c as u64) << 1) | v as u64)
}

#[no_mangle]
pub extern "C" fn masks_adc(x: u64, y: u64, mode: u32, part: u32) -> u64 {
    let (r, f) = adc(x, y, mode);
    if part == 0 {
        r
    } else {
        f
    }
}

#[no_mangle]
pub extern "C" fn masks_chain(mut a: u64, mut b: u64, count: u32) -> u64 {
    let mut mode = 0;
    for i in 0..count {
        let (r, f) = adc(a, b, mode);
        a = r;
        b = ((b << 7) | (b >> 57)) ^ r ^ f;
        mode = (i & 2) | ((f >> 1) as u32 & 1);
    }
    a ^ b
}
