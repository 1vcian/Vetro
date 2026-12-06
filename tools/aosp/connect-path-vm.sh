#!/bin/sh
# The timed run through Vetro Connect on the build VM (tools/aosp/connect-path.mjs):
# builds Connect's helper, then runs the phone with --fresh (a first start of
# Android) and once more without it (a later start). The phone's directory
# is kept in $HOME/connect-machine (the image is downloaded there once, 1.7 GB),
# the results go to $HOME/connect-out/<date> (a submit's sync wipes out/).
#
#   tools/remote/vm-run.sh --weight 2 functional connect 120 -- tools/aosp/connect-path-vm.sh [--flowit]
#
# Extra arguments go to every run of connect-path.mjs.
set -eu
cd "$(dirname "$0")/../.."
out="$HOME/connect-out/$(date -u +%Y%m%d-%H%M%S)"
mkdir -p "$out" "$HOME/connect-machine"
cargo build --release -p vetro-connect-host
# The QEMU built for these runs (tools/aosp/connect-qemu-vm.sh): the VM's own
# has no crypto library for VNC's password.
if [ -x "$HOME/connect-qemu/bin/qemu-system-aarch64" ]; then PATH="$HOME/connect-qemu/bin:$PATH"; export PATH; fi
command -v qemu-system-aarch64 >/dev/null && command -v qemu-img >/dev/null || { echo "qemu-system-aarch64 and qemu-img must be on PATH" >&2; exit 1; }
{
  qemu-system-aarch64 --version | head -n 1
  python3 --version
  nproc
  free -m | sed -n 2p
} | tee "$out/host.txt"
status=0
node tools/aosp/connect-path.mjs --machine-dir "$HOME/connect-machine" --fresh --label fresh --out "$out" --port "${VETRO_RUN_PORT:-0}" "$@" || status=1
node tools/aosp/connect-path.mjs --machine-dir "$HOME/connect-machine" --label warm --out "$out" --port "${VETRO_RUN_PORT:-0}" "$@" || status=1
echo "results: $out"
exit $status
