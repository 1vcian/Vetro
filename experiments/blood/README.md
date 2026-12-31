# Blood and Rust in Chrome

Push a change under this directory to `blood-vetro-dev`. The branch runs
[the comparison](../../.github/workflows/blood.yml) separately from the site's
build. The job summary lists medians and file sizes. The artifact includes all three
Wasm modules and the raw samples in `results.json`.

The modules target single-threaded wasm32. The compiler comes from
[tobilg/blood](https://github.com/tobilg/blood/tree/6dc152a7d30d0fd0b7f5de6492bdef6ebacb4c17).
Only the compiler itself uses a development build. All modules use release
optimization. Rust strips symbols and uses no standard library. Blood includes
its export runtime. Compare the sizes as shipped, including that overhead.

- **Masks** checks both masks and validity against Vetro for all 32,768 input
  combinations. Each timed sample decodes 4,194,304 inputs twice, once per mask.
- **Chain** checks AddWithCarry and all four NZCV flags for both widths and both
  carry inputs against a BigInt reference. Each timed sample chains 8,388,608
  additions with a rotate and XOR to mix the next operands. The carry feeds
  the next operation. The final checksum must agree in every round.

Each of three fresh Chrome sessions runs six warmups and 24 measured
rounds per workload, cycling through all six module orders. Baseline is the
first Blood implementation at `f65dfb55` with a common path for both widths.
The current version separates the 32-bit and 64-bit cases as Rust does. Times exclude compilation, JS reference
checks and module loading. These are CPU helper benchmarks. They do not measure
the full decoder, guest execution, JIT, snapshots, or an Android boot.
