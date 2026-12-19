//! Fuzz targets (ADR 0100): the parsers that read bytes someone else
//! controls, as plain functions of the input's bytes.
//!
//! - [`snapshot`]: a saved phone's snapshot, restored whole and pulled (a
//!   `vetro-phone` file imported by a visitor reaches it, ADR 0097);
//! - [`net`]: the network stack, fed frames by the guest and frames by the
//!   gateway (any app in the phone, and the gateway's WebSocket);
//! - [`virtio`]: the virtio devices driven by a guest driver (the guest
//!   kernel's to write: rings, registers, configuration);
//! - [`analysis`]: the network inspector's decoders over captured frames
//!   (HTTP, DNS, TLS, gzip, JSON: what apps send).
//!
//! A target returns normally for every input; a panic (in wasm, the end of
//! the visitor's machine), an allocation beyond the limits or a hang is a
//! finding. `fuzz/` runs them under libFuzzer; `tests/corpus.rs` replays
//! [`Target::seeds`] and the saved inputs under `fuzz/regressions/`.

pub mod analysis;
pub mod input;
pub mod net;
pub mod snapshot;
pub mod virtio;

/// One fuzz target.
pub struct Target {
    /// Its name: the libFuzzer binary and the `fuzz/regressions/<name>/` folder.
    pub name: &'static str,
    /// Runs one input.
    pub run: fn(&[u8]),
    /// The seed corpus, made by the code that writes the format (the tests'
    /// own fixtures and machines).
    pub seeds: fn() -> Vec<Vec<u8>>,
}

/// Every target.
pub const TARGETS: &[Target] = &[
    Target { name: "snapshot", run: snapshot::run, seeds: snapshot::seeds },
    Target { name: "net-stack", run: net::run, seeds: net::seeds },
    Target { name: "virtio", run: virtio::run, seeds: virtio::seeds },
    Target { name: "net-analysis", run: analysis::run, seeds: analysis::seeds },
];
