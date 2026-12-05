#!/bin/sh
# Research (docs/research/no-emulated-kernel.md): the paths, then the cold
# boots, results in ~/nokernel-out/<job id> on the VM (outside the synced
# worktree, which the next submit's sync replaces).
export NK=$HOME/nokernel-out/${VETRO_RUN_ID:-run}
sh tools/research/nokernel-paths.sh
MIN=${MIN:-55} sh tools/research/nokernel-cold.sh
echo "results in $NK"
