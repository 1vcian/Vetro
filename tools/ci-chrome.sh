#!/bin/sh
# Installs Google Chrome stable on a Debian/Ubuntu CI runner that has none
# (the arm64 runner of ci.yml's boot job, ADR 0094), from Google's own apt
# repository. apt checks every package against Google's Linux package
# signing key; the key itself is checked here against its published
# fingerprint before apt is told to trust it. Prints the installed version.
#
#   tools/ci-chrome.sh
#
# Does nothing if /usr/bin/google-chrome is already there (the x64 runners
# have it preinstalled).
set -eu

if [ -x /usr/bin/google-chrome ]; then
  /usr/bin/google-chrome --version
  exit 0
fi

# Google Inc. (Linux Packages Signing Authority), the primary key.
fpr=EB4C1BFD4F042F6DDDCCEC917721F63BD38B4796
arch=$(dpkg --print-architecture)
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

curl -fsSL --retry 3 https://dl.google.com/linux/linux_signing_key.pub -o "$tmp/key.asc"
gpg --batch --quiet --dearmor -o "$tmp/google-chrome.gpg" "$tmp/key.asc"
got=$(gpg --batch --with-colons --show-keys "$tmp/google-chrome.gpg" | awk -F: '$1 == "fpr" { print $10; exit }')
[ "$got" = "$fpr" ] || { echo "ERROR: Google's signing key has fingerprint $got, expected $fpr" >&2; exit 1; }

sudo install -m 0644 "$tmp/google-chrome.gpg" /usr/share/keyrings/google-chrome.gpg
echo "deb [arch=$arch signed-by=/usr/share/keyrings/google-chrome.gpg] https://dl.google.com/linux/chrome/deb/ stable main" \
  | sudo tee /etc/apt/sources.list.d/google-chrome.list >/dev/null
sudo apt-get update -o Dir::Etc::sourcelist=/etc/apt/sources.list.d/google-chrome.list -o Dir::Etc::sourceparts=- -o APT::Get::List-Cleanup=0
sudo apt-get install -y --no-install-recommends google-chrome-stable
/usr/bin/google-chrome --version
