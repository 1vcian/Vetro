//! libFuzzer entry of `vetro_fuzz::analysis` (ADR 0100).
#![no_main]

libfuzzer_sys::fuzz_target!(|data: &[u8]| vetro_fuzz::analysis::run(data));
