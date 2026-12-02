# ADR 0065 — The network gateway without Cloudflare Workers

- Status: accepted (M7, 2026-12-02). Supersedes the Cloudflare Worker form
  of ADR 0048; the protocol, safeguards and HTTP surface of ADR 0048 stay.
  Follows ADR 0050 (Vetro Connect).

## Context
ADR 0048 gave the gateway two hosting forms over one shared core
(`relay/src`): a Cloudflare Worker (`relay/src/worker.mjs`, a Durable Object
per session, `relay/deploy.sh`, `relay/kill.sh`, `wrangler`) and a Node
server (`relay/src/node.mjs`). ADR 0050 then moved the default to the
user's own computer (Vetro Connect, Python), and the Worker stayed in the
repository undeployed: it was never deployed from the project's machines.

Since 2026-12-02 the Node gateway also ships as a locked-down Docker
container (`relay/Dockerfile`, `relay/compose.yaml`, CI job
`gateway-docker`), which covers the server case the Worker was for, on any
host with Docker. The Worker form had its own costs: the Workers Paid plan,
no sockets to Cloudflare-fronted sites (the `platform` refusals), five
connections per lane, a second runtime to test (`relay/test/workerd.mjs`,
the `wrangler` dev dependency and its ~1500-line lock tree) and a second
deploy and kill-switch path to keep working.

## Decision
The gateway has two forms only:
- **Vetro Connect** (`relay/py`, ADR 0050) on the user's own computer;
- **the Node gateway** (`relay/src/node.mjs`) on a server, directly or as
  the Docker container (`relay/compose.yaml`).

The Cloudflare Worker, its configuration, deploy and kill scripts, its
workerd test and the `wrangler` dependency are removed. The shared modules
lose only what was there for the Worker (comments, the match on
Cloudflare's socket error messages). Kept on purpose:
- refusal reason 5 (`platform`) in the protocol (`vetro_net::relay`,
  `relay/src/protocol.mjs`, the Python port, the vectors): the wire format
  does not change, so no snapshot, recording or client breaks; no current
  gateway sends it;
- the ledger's `state` option (resume from plain data): small and
  unit-tested;
- the kill switch `GATEWAY_ENABLED=0`, honoured by the Node gateway (read at
  start) and passed through by `relay/compose.yaml`.

Cloudflare R2 (images, snapshots) and Cloudflare Pages are not the gateway
and are unaffected.

## Consequences
- One server runtime to test (Node: `relay/test/*.mjs` and the
  `gateway-docker` CI job) plus Vetro Connect; `relay/package.json` has
  `ws` as its only dependency.
- A hosted gateway for visitors without Vetro Connect means running the
  container on a server behind HTTPS; the limits per lane and the reachable
  sites are those of Node, not of Cloudflare's sockets.
- Nothing to undeploy: no Worker was ever deployed.
- Bringing a Worker back would need a new ADR; the code is in git history
  (before this ADR's commit).
