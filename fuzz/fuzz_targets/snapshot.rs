//! libFuzzer entry of `vetro_fuzz::snapshot` (ADR 0100).
#![no_main]

libfuzzer_sys::fuzz_target!(|data: &[u8]| vetro_fuzz::snapshot::run(data));
