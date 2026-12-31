# Blood and Rust in Chrome

Push a change under this directory to `blood-vetro-dev`. The branch runs
[the comparison](../../.github/workflows/blood.yml) separately from the site's
build. The job summary lists medians and file sizes. The artifact includes all five
Wasm modules and the raw samples in `results.json` and `pages.json`.

## ARM arithmetic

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
checks and module loading. These are CPU helper benchmarks. They exclude
the full decoder, guest execution and Android boot.

## Pages and generated code

The separate pair of modules in [pages/](pages/) uses the same pinned compiler
and Chrome runner. The Rust adapter links Vetro's snapshot library and imports
the JIT's Wasm encoder. Both modules include their allocation support. Input
and output buffers live in Wasm memory. The host fills the input before timing,
and compares all output bytes both before and after the timed rounds.

- **Zero scan** calls Vetro's `is_zero` or its Blood equivalent for 1,024 pages
  of 4 KiB. The fixture cycles through two zero pages, a final nonzero byte,
  repeated bytes, a short periodic pattern, sparse data, pseudorandom data and
  a pseudorandom prefix. JS checks every flag against the input.
- **Scan and copy** packs the nonempty pages in order. This measures a memory
  operation used here to exercise both scanning and bulk copying.
- **LZ compression** uses `vetro_snapshot::lz::compress` and a port of its greedy
  match search. The table and scratch vector are reused across a batch. All
  pages are compressed, including empty ones, to isolate this codec. Two
  additional corpora use repeating patterns (periods 1 to 128) and dense
  pseudorandom input. Each corpus is 4 MiB. A separate
  JS decoder verifies the complete round trip. The four-byte record lengths
  are test framing. Vetro's actual writer can skip zeros, deduplicate pages
  and select other encodings.
- **JIT emission** builds 4,096 function bodies with 64 signed immediates each,
  using `wasm::Func` and a matching Blood emitter. The timed operation includes
  signed LEB128 encoding and copying each generated body. Chrome also compiles
  every 32nd body and executes it for three inputs against a BigInt reference
  outside the timer. Translation of ARM instructions, JIT cache management and
  guest execution are outside this comparison.

Each fresh session alternates module order for four warmups and twenty measured
rounds. A sample is the mean time per batch over 32 scans, 16 scan-and-copy
passes, two compression passes (one for dense pseudorandom data) or four emission passes. The report gives the
median of the twenty samples. Checks and measurements run in three sessions.
The artifact's `pages.json` contains raw times in milliseconds, output lengths,
module sizes (raw, gzip, Brotli) and Wasm linear memory in bytes (Rust then
Blood, before buffers, after allocation and at the end). Linear memory is the
module's capacity. Browser resident memory and live heap usage are separate metrics.
