//! libFuzzer entry of `vetro_fuzz::net` (ADR 0100).
#![no_main]

libfuzzer_sys::fuzz_target!(|data: &[u8]| vetro_fuzz::net::run(data));
