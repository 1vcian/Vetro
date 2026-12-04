#!/bin/sh
# Runs a command with a hard time limit: a hung test fails within minutes,
# with a message naming it, instead of holding CI until the job's limit
# (tests/web/litmus.mjs hung for six hours on a hosted runner,
# docs/progress/M4.md 2026-12-04).
#
#   tools/with-limit.sh MINUTES COMMAND [ARGS...]
#
# The command runs in a process group of its own; past the limit the whole
# group (Chrome, servers, Workers' children) gets SIGTERM, then SIGKILL 20 s
# later, and the exit status is 124 (like GNU timeout). VETRO_LIMIT_SCALE
# multiplies every limit (e.g. 3 on a slow machine).
set -eu
[ $# -ge 2 ] || { echo "usage: tools/with-limit.sh MINUTES COMMAND [ARGS...]" >&2; exit 2; }
minutes=$1
shift
secs=$(awk -v m="$minutes" -v s="${VETRO_LIMIT_SCALE:-1}" 'BEGIN { printf "%d", m * s * 60 }')
rc=0
if command -v timeout >/dev/null 2>&1 && timeout --version >/dev/null 2>&1; then
  # GNU timeout: its own process group, signalled as a whole.
  timeout -k 20 "$secs" "$@" || rc=$?
else
  # macOS (no GNU timeout): the same with Perl.
  perl -MPOSIX=:sys_wait_h -e '
    my $secs = shift;
    my $pid = fork() // die "fork: $!";
    if ($pid == 0) { setpgrp(0, 0); exec { $ARGV[0] } @ARGV or die "exec $ARGV[0]: $!\n"; }
    $SIG{ALRM} = sub {
      kill "TERM", -$pid;
      for (1 .. 20) { last if waitpid($pid, WNOHANG) > 0; sleep 1; }
      kill "KILL", -$pid;
      waitpid($pid, 0);
      exit 124;
    };
    for my $s (qw(INT TERM HUP)) { $SIG{$s} = sub { kill $s, -$pid; }; }
    alarm $secs;
    waitpid($pid, 0);
    exit($? & 127 ? 128 + ($? & 127) : $? >> 8);
  ' "$secs" "$@" || rc=$?
fi
if [ "$rc" -eq 124 ]; then
  echo "ERROR: still running after $minutes min ($secs s), killed (tools/with-limit.sh): $*" >&2
fi
exit "$rc"
