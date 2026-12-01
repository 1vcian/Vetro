# ADR 0055 — Dual licence: AGPL-3.0-only or PolyForm Noncommercial

- Status: accepted (owner's decision, 2026-12-01). Changes ADR 0004 (the
  PolyForm-only licence) and takes the licence part of ADR 0034, not its
  private/public split.

## Context
The owner's goal is reach: Vetro should spread as widely as possible
(articles, forks, contributions, embeds on other sites). PolyForm
Noncommercial is not an open source licence under the OSI definition, which
keeps it out of the places where projects spread and makes companies and
contributors hesitate. On the other hand the owner wants to keep the
possibility of commercial licences, should they ever be worth something.
ADR 0034 had already compared AGPL-3.0 and Apache-2.0 for this situation
(the emulator is distributed to every visitor's browser; the risk is a
company running a closed hosted copy) and proposed AGPL-3.0-only with a CLA.

## Decision
1. **Vetro is dual-licensed**: every recipient may choose AGPL-3.0-only
   (`LICENSE-AGPL-3.0.txt`) or PolyForm Noncommercial 1.0.0 (`LICENSE.md`,
   which also explains the choice). SPDX:
   `AGPL-3.0-only OR PolyForm-Noncommercial-1.0.0` (`Cargo.toml`). AGPL makes
   Vetro open source for everyone; PolyForm stays for those who prefer its
   terms (no source obligations, noncommercial only). The `NOTICE` and the
   guest files' `LICENSE` notes say so.
2. **Contributions from 2026-12-01** are accepted under the Vetro Individual
   CLA 1.0 (`docs/legal/CLA.md`, from ADR 0034's draft; `CONTRIBUTING.md`
   says how to accept it): contributors keep their copyright and grant a
   licence under any terms, with the promise that accepted contributions stay
   available under an OSI licence.
3. **Commercial licences** remain possible for those who cannot accept the
   AGPL (closed products, hosted closed copies).
4. The private/public split of ADR 0034 (Pro analysis in a private
   repository) is **not** done: everything in this repository is under the
   dual licence. Pro code, if it ever exists, would be new code kept
   elsewhere.

## Contributions before the CLA
ArchiveBox's pull requests #1–#5 (2026-11-30/12-01, by their author) were
contributed under PolyForm Noncommercial (GitHub's terms: a contribution
takes the repository's licence) before the CLA existed. ADR 0004 asked for a
CLA before the first external contribution; it was not in place in time. The
owner chose not to rewrite that code and not to ask its author for now, and
to ask for a confirmation under the CLA when there is a reason to (for
example a commercial licence that includes those files). Until then, those
contributions are, strictly, licensed to the project under PolyForm
Noncommercial only; the owner accepts that risk.

## Consequences
- The README, the user guide (FAQ, embedding), the site and `CLAUDE.md`
  describe Vetro as dual-licensed and open source under the AGPL.
- Commercial use is allowed under the AGPL's conditions (source offered to
  users of modified versions, including over a network); closed commercial
  use needs a commercial licence.
- Third-party components keep their own licences (Linux kernel GPL-2.0 with
  published sources; AOSP, microG, gfxstream specs Apache-2.0; noVNC and the
  vendored service worker as noted in `NOTICE`); all are compatible with
  distributing Vetro under either licence.
