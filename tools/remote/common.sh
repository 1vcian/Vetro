# Shared by tools/remote/test.sh and tools/remote/vm-run.sh (sourced, POSIX sh):
# the build VM's address and key, and the worktree sync.
#
#   vm_connect DIR        sets $host and $ssh_ (exits 3 if the VM is off)
#   vm_sync DIR REMOTE    rsync DIR to ~/REMOTE on the VM, without target/
#                         except the guest artifacts the tests need (not
#                         with VM_SYNC_ARTIFACTS=0: target/aosp/out is 1.6 GB,
#                         and a page that reads the mirror does not need it)
#
# The VM address is in target/aosp/vm-host of the main repository (vetro@IP);
# the key is ~/.ssh/vetro_aosp. A changed host key is never accepted (ssh's
# default StrictHostKeyChecking for a known host).

vm_connect() {
  main=$(git -C "$1" rev-parse --path-format=absolute --git-common-dir | sed 's|/\.git$||')
  host=$(cat "$main/target/aosp/vm-host" 2>/dev/null || true)
  [ -n "$host" ] || { echo "no VM address in $main/target/aosp/vm-host" >&2; exit 3; }
  key=$HOME/.ssh/vetro_aosp
  ssh_="ssh -i $key -o ConnectTimeout=10 -o BatchMode=yes -o ServerAliveInterval=30"
  if ! $ssh_ "$host" true 2>/dev/null; then
    echo "build VM $host is not reachable (off?): run light checks locally, heavy ones in CI" >&2
    exit 3
  fi
}

vm_sync() {
  $ssh_ "$host" "mkdir -p $2"
  rsync -a --delete -e "$ssh_" \
    --exclude /target/ --exclude .git/ \
    "$1/" "$host:$2/"
  [ "${VM_SYNC_ARTIFACTS:-1}" = 1 ] || return 0
  for t in guest-kernel guest-bins aosp/out; do
    src=$1/target/$t
    [ -d "$src" ] || src=$main/target/$t
    [ -d "$src" ] || continue
    $ssh_ "$host" "mkdir -p $2/target/$t"
    rsync -a --delete -e "$ssh_" "$src/" "$host:$2/target/$t/"
  done
}

# Arguments quoted for the remote shell, into $cmd.
vm_quote() {
  cmd=
  for a in "$@"; do cmd="$cmd '$(printf %s "$a" | sed "s/'/'\\\\''/g")'"; done
}
