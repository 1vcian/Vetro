#!/bin/sh
# Run heavy tests on the build VM instead of the Mac (native QEMU, no Docker,
# no false oracle timeouts, the Mac stays cool).
#
#   tools/remote/test.sh [--dir DIR] -- <command...>
#   tools/remote/test.sh -- cargo test --release -p vetro-boot-tests
#   tools/remote/test.sh -- tools/web-test.sh
#
# Prefer tools/remote/vm-run.sh (tools/remote/README.md): the same sync and
# environment, through the VM's queue, with a hard timeout and cleanup. This
# script runs the command at once, outside the queue: never for phone runs in
# Chrome, and nothing CPU-heavy while a timing run holds.
#
# The working tree (default: the current directory, so it works from agent
# worktrees too) is synced with rsync to ~/vetro-test/<name> on the VM, without
# target/ except the guest artifacts the tests need (target/guest-kernel,
# target/guest-bins, target/aosp/out), then the command runs there with the
# oracle variables set for native QEMU. Output streams back; the exit code is
# the command's.
# Always go through this script: the VM's /usr/bin also has Ubuntu 22.04's
# QEMU 6.2, which a bare `ssh` would find first and which the harnesses refuse
# as the oracle (older than CI's 8.2, ADR 0058); ours is 10.0 in ~/qemu/bin.
#
# The VM address is in target/aosp/vm-host of the main repository (vetro@IP).
# The VM is started and stopped by the owner: if it's off, this script says so
# and exits with 3; run the light checks locally and leave the heavy ones to CI.
set -eu

dir=$(pwd)
while [ $# -gt 0 ]; do
  case $1 in
    --dir) dir=$2; shift 2 ;;
    --) shift; break ;;
    *) echo "usage: $0 [--dir DIR] -- <command...>" >&2; exit 2 ;;
  esac
done
[ $# -gt 0 ] || { echo "usage: $0 [--dir DIR] -- <command...>" >&2; exit 2; }

. "$(dirname "$0")/common.sh"
vm_connect "$dir"
name=$(basename "$dir")
remote=vetro-test/$name
vm_sync "$dir" "$remote"

vm_quote "$@"
exec $ssh_ "$host" "cd $remote && . \$HOME/.cargo/env 2>/dev/null; \
  export PATH=\$HOME/qemu/bin:\$PATH; export VETRO_QEMU_AARCH64=\$(command -v qemu-aarch64) VETRO_QEMU_SYSTEM_AARCH64=\$(command -v qemu-system-aarch64) \
  VETRO_CHROME=\$(command -v google-chrome); $cmd"
