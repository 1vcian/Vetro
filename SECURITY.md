# Security policy

## Supported versions

Vetro is 0.x. Security fixes go only into the current versions:

- the site at <https://1vcian.me/Vetro/> (the web app and the emulator it serves);
- the latest published phone image;
- the latest Vetro Connect release.

Older images, older Connect releases and older commits get no fixes.

## Reporting a vulnerability

Report it privately through GitHub: on the repository's **Security** tab,
choose **Report a vulnerability**
(<https://github.com/1vcian/Vetro/security/advisories/new>). Only the
owner sees the report. Do not describe the problem in a public issue.

In the report, please include:

- what an attacker can do, and from where (a web page, an app in the phone,
  the network, a downloaded file);
- the steps to reproduce it, and the smallest test case you have;
- the versions involved: the page's address with its parameters, the image
  version, the Connect release, and the browser and OS.

## Scope

In scope: the emulator and its page (`crates/`, `web/`), Vetro Connect and
the network gateway (`relay/`), and the published phone images and catalog
files.

Out of scope: bugs in AOSP, microG or the apps themselves, unless Vetro's
changes cause them; bugs in the browser; attackers who already control the
visitor's browser or computer.

How the parts trust each other, and the known gaps, are in the
[threat model](docs/threat-model.md).
