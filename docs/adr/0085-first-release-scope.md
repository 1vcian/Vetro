# ADR 0085 — The first release: the emulator on three targets, analysis second

- Status: the scope is accepted (M4, 2026-12-05: the owner's decision);
  every target in the exit criteria's tables in docs/PLAN.md is a proposal
  that the owner read on 2026-12-05 and found fine; a target can still be
  adjusted once its first measurement on the reference computer (the
  owner's M2 Pro Mac) exists.

## Context

The plan (docs/PLAN.md) leads from the emulator (M0-M6) to the analysis
tools (M7-M10) and to 1.0, whose criteria are mostly about analysis
(network requests in clear text, Binder, exports, 30 apps). Meanwhile the
phone already runs in three places: in a desktop Chrome or Edge tab, on a
Raspberry Pi 4 through Vetro Connect with KVM (confirmed by the owner on
2026-12-03), and on a computer through Connect with QEMU. None of these has
a release that says "this works, and this is how fast"; the speed of the
phone through Connect has not been measured at all, and the browser's
numbers come from the build VM and GitHub's hosted runners, not from an
ordinary desktop computer.

## Decision

The owner decided on 2026-12-05:

1. **The first release is solid, well-optimised emulation on three
   targets**: (1) live in the browser, (2) a Raspberry Pi, (3) hosted on a
   computer with Vetro Connect.
2. **The analysis work (M7-M10) is step two.** It stays in the plan and in
   the product exactly as it is: nothing that exists is removed (features,
   panels, docs, and the README line "Real apps in a browser tab, watched
   from the outside, where they can't tell.").
3. **Releases stay 0.x.** There is no 1.0 until there are no known bugs,
   nothing is left to improve, and the owner says so. The first release is
   a 0.x release.
4. **Gradually**: one criterion after another, each closed by a
   measurement or a test, as CLAUDE.md's golden rule asks.

The exit criteria per target, with today's values, their sources and the
proposed targets, live in docs/PLAN.md, section "First release". They are
kept there, not here, because they change as values are measured; this
record keeps the decision.

## Consequences

- docs/PLAN.md gains a "First release" section placed before the status
  table and the milestones; the "1.0 success criteria" stay as they are,
  with one sentence saying the first release is a 0.x release that comes
  before them. No milestone is renumbered or removed; M7-M10 keep their
  state.
- The product track's launch (phase B5, "after M8") is a later, separate
  step; the first release does not wait for it.
- Work is prioritised by the first release's criteria: the browser's speed
  and stability on an ordinary computer, Connect's numbers and a stable
  Connect 0.1.x, the Raspberry Pi guide, and the release mechanics
  (version numbers, Downloads page, image bucket, published numbers, user
  docs).
- Numbers that are not measured are written as "not measured yet", never
  estimated (CLAUDE.md: "Performance is measured, not estimated").
- The reference computer for the browser targets is the owner's M2 Pro
  Mac; until its numbers exist, the build VM and the hosted runners stand
  in, and their numbers say so.
- Version numbers in plans, docs and examples are 0.x. A release named 1.0
  is not planned work.
