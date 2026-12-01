# Contributing to Vetro

Thank you! Bug reports, test results and pull requests are all welcome.

## Reporting a bug

Open an issue with what you did, what you expected and what happened: the
browser and its version, the page's address (with its parameters), and
anything the page showed in red. A screenshot of the phone helps. For an app
that misbehaves, its name and where it comes from (F-Droid, APK site...).

## Pull requests

- **One change per pull request**, with the test that proves it: a bug fix
  comes with a test that fails without the fix; a new feature with a test of
  its criterion. Keep the existing tests green.
- **Everything in English**: code, comments, commit messages, docs, UI text.
- **Follow the project's rules** in [`CLAUDE.md`](CLAUDE.md): fidelity before
  speed, QEMU as the reference for CPU behaviour, determinism, the commands
  that run the checks (`tools/ci.sh` locally; heavy tests run in CI).
- Interfaces between crates live in [`docs/specs/`](docs/specs/); changing
  one, or making a decision others would reopen, needs an ADR in
  [`docs/adr/`](docs/adr/) first.
- Commits say what changed and why, and cite the milestone when there is
  one (for example `M10: ...`).

## Licence of contributions

Vetro is dual-licensed: AGPL-3.0-only or PolyForm Noncommercial 1.0.0, at the
user's choice (see [`LICENSE.md`](LICENSE.md)). The maintainer also offers
commercial licences, which fund the project.

So that your contribution can be part of all of these, contributions are
accepted under the **[Vetro Individual Contributor Licence Agreement
1.0](docs/legal/CLA.md)**: you keep the copyright in your work and give the
project a licence to distribute it under any terms, with the promise that
it always stays available as open source. To accept it, write in your pull
request's description or in a comment:

> I have read the Vetro Individual Contributor Licence Agreement 1.0 and I accept it.

Contributions on behalf of a company need a corporate agreement: open an
issue first.

## Security

Please do not open a public issue for a security problem that could harm
users; open an issue asking for a private contact instead, without details.
