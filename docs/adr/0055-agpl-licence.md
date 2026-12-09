# ADR 0055 — AGPL-3.0-only

- Status: accepted (2026-12-01; updated 2026-12-08 to drop the CLA and keep the project purely open source). Replaces ADR 0004 and supersedes ADR 0034.

## Context

The goal is broad adoption: Vetro should be easy to study, fork, contribute to, and embed on other sites. A non-OSI licence keeps a project out of standard open-source ecosystems and makes contributors hesitate. At the same time, because the emulator runs in every visitor's browser, AGPL-3.0-only ensures that anyone distributing Vetro or hosting a modified copy over a network shares their modifications under the same licence.

## Decision

1. **Vetro's code is licensed under AGPL-3.0-only** (`LICENSE`, SPDX `AGPL-3.0-only` in `Cargo.toml` and `relay/package.json`, and guest helper files).
2. **Contributions** are accepted directly under AGPL-3.0-only (standard inbound = outbound; no separate CLA is required).
3. The private/public open-core split explored in ADR 0034 is **not** used: the entire project lives in this public repository under AGPL-3.0-only.

## Consequences

- The README, user guide, site, and `CONTRIBUTING.md` describe Vetro as open source under AGPL-3.0-only.
- Third-party components keep their own licences (Linux kernel GPL-2.0 with published sources; AOSP, microG, gfxstream specs Apache-2.0; noVNC and the vendored service worker as noted in `NOTICE`); all are compatible with distributing Vetro under AGPL-3.0-only.
