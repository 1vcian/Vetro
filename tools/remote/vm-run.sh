#!/bin/sh
# Run a job on the build VM through its queue (tools/remote/README.md).
#
#   tools/remote/vm-run.sh [--dir DIR] [--no-sync] [--no-artifacts] [--detach] [--max-wait MIN] \
#       [--weight K] functional|timing OWNER MINUTES -- COMMAND...
#   tools/remote/vm-run.sh status
#   tools/remote/vm-run.sh cancel OWNER|JOB-ID [--running]
#   tools/remote/vm-run.sh bump JOB-ID
#   tools/remote/vm-run.sh follow OWNER|JOB-ID
#   tools/remote/vm-run.sh mirror sync [--now] [mirror.mjs sync options]
#   tools/remote/vm-run.sh mirror status
#
# A job: the worktree (DIR, default the current directory) is synced to
# ~/vetro-test/<name> on the VM as tools/remote/test.sh does, then COMMAND is
# queued there (tools/remote/vm-queue.py) as OWNER's job of that class, with a
# hard limit of MINUTES once it starts. Its output streams back and the exit
# status is the job's (124: killed at the limit; 75: refused, e.g. OWNER
# already has a job waiting). The job lives on the VM, not in this ssh
# session: if this command is interrupted the job goes on; `follow` picks its
# output up again, `cancel OWNER --running` stops it. --detach queues and
# returns at once (prints the job id). --max-wait gives up after MIN minutes
# in the queue. --weight 2: a functional job that counts as two of the three
# slots (a phone with 2 or 4 cores online). --no-sync skips the sync (required while another job of the
# same worktree is queued or running: its files must not change under it).
# --no-artifacts syncs the sources only, not target/guest-kernel,
# target/guest-bins and target/aosp/out (1.6 GB): enough for phone runs that
# read the image from the mirror.
#
# Classes: `timing` runs alone (measurements: nothing else on the VM);
# `functional` runs beside up to two others (does it work: phone runs through
# the mirror, builds, tests). See the README for the job's environment
# (ports, temporary directory, the mirror's addresses).
#
# `mirror sync` updates the VM's mirror of the bucket (~/vetro-mirror) as a
# functional job of owner `mirror`, rate-limited at low priority; --now runs it
# at once outside the queue (still at low priority, --rate 20M unless given).
#
# Exits 3 if the VM is off (run the light checks locally, the heavy ones in CI).
set -eu

here=$(cd "$(dirname "$0")" && pwd)
. "$here/common.sh"
usage() {
  awk 'NR > 1 && /^# A job:/ { exit } NR > 1 { sub(/^# ?/, ""); print }' "$0" >&2
  exit 2
}

dir=$(pwd)
sync=1
detach=
maxwait=
weight=
while [ $# -gt 0 ]; do
  case $1 in
    --dir) dir=$2; shift 2 ;;
    --no-sync) sync=; shift ;;
    --no-artifacts) VM_SYNC_ARTIFACTS=0; shift ;;
    --detach) detach=--detach; shift ;;
    --max-wait) maxwait="--max-wait $2"; shift 2 ;;
    --weight) weight="--weight $2"; shift 2 ;;
    -h|--help) usage ;;
    *) break ;;
  esac
done
[ $# -gt 0 ] || usage
dir=$(cd "$dir" && pwd)
vm_connect "$dir"

# The queue's scripts, installed in ~/vm-run/bin (newer versions replace older ones).
q='python3 $HOME/vm-run/bin/vm-queue.py'
install_queue() {
  have=$($ssh_ "$host" "python3 \$HOME/vm-run/bin/vm-queue.py version 2>/dev/null || echo 0")
  mine=$(sed -n 's/^VERSION = \([0-9]*\)$/\1/p' "$here/vm-queue.py")
  if [ "$have" -lt "$mine" ]; then
    $ssh_ "$host" 'mkdir -p $HOME/vm-run/bin'
    rsync -a -e "$ssh_" "$here/vm-queue.py" "$here/mirror-serve.mjs" "$host:vm-run/bin/"
    echo "vm-run: installed the queue version $mine on the VM (was $have)" >&2
  fi
}
install_queue

case $1 in
  status) exec $ssh_ "$host" "$q status" ;;
  cancel) shift; vm_quote "$@"; exec $ssh_ "$host" "$q cancel $cmd" ;;
  bump) [ $# -eq 2 ] || usage; vm_quote "$2"; exec $ssh_ "$host" "$q bump $cmd" ;;
  follow) [ $# -eq 2 ] || usage; vm_quote "$2"; exec $ssh_ "$host" "$q follow $cmd" ;;
  mirror)
    shift
    [ $# -gt 0 ] || usage
    name=$(basename "$dir")
    remote=vetro-test/$name
    case $1 in
      status) exec $ssh_ "$host" "$q mirror-status" ;;
      sync)
        shift
        now=
        if [ "${1:-}" = --now ]; then now=1; shift; fi
        case " $* " in *" --rate"*) ;; *) set -- --rate 20M "$@" ;; esac
        [ -z "$sync" ] || VM_SYNC_ARTIFACTS=0 vm_sync "$dir" "$remote"
        vm_quote nice -n 19 ionice -c 3 node tools/remote/mirror.mjs sync "$@"
        if [ -n "$now" ]; then
          exec $ssh_ "$host" "cd $remote && $cmd && $q mirror-start"
        fi
        exec $ssh_ "$host" "cd $remote && $q submit --class functional --owner mirror --timeout 240 --cwd \$HOME/$remote $detach -- $cmd" ;;
      *) usage ;;
    esac ;;
  functional|timing) ;;
  *) usage ;;
esac

[ $# -ge 4 ] || usage
class=$1 owner=$2 minutes=$3
shift 3
[ "$1" = -- ] || usage
shift
[ $# -gt 0 ] || usage

name=$(basename "$dir")
remote=vetro-test/$name
vm_quote "$owner"
qowner=$cmd
if [ -n "$sync" ]; then
  # Refused before syncing: OWNER already waiting, or a job of this worktree queued or running.
  $ssh_ "$host" "$q precheck --owner $qowner --cwd \$HOME/$remote" || exit $?
  vm_sync "$dir" "$remote"
fi
vm_quote "$@"
exec $ssh_ "$host" "$q submit --class $class --owner $qowner --timeout $minutes $weight $maxwait $detach --cwd \$HOME/$remote -- $cmd"
