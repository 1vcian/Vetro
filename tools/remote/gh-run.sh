#!/bin/sh
# Functional Android checks on GitHub's hosted runners, without the build VM
# (tools/remote/README.md): nightly.yml runs its Android jobs (`android`,
# `android-online`, `live-path`) for every push of a branch named
# android-run/<name>; their results come back as annotations, readable with
# the gh CLI. The runners have no GPU and 4 threads; each job builds the wasm
# itself and uses the real bucket (on port 8080), about 15 minutes.
#
#   tools/remote/gh-run.sh start NAME [COMMIT]   push COMMIT (default HEAD) as android-run/NAME
#   tools/remote/gh-run.sh wait NAME|RUN-ID       wait for the run to finish, then `read`
#   tools/remote/gh-run.sh read NAME|RUN-ID       each job's result and its annotations
#   tools/remote/gh-run.sh clean NAME             delete the branch android-run/NAME
#
# NAME: letters, digits, dashes; use your owner name as its prefix
# (e.g. web-agent-install). The commit must be pushed as a branch of its own:
# never push android-run/ branches from main's history with extra commits you
# do not want to keep, and always `clean` afterwards. Exit status of `read`
# and `wait`: 0 if every job succeeded, 1 otherwise.
set -eu

usage() {
  awk 'NR > 1 && /^set -eu/ { exit } NR > 1 { sub(/^# ?/, ""); print }' "$0" >&2
  exit 2
}
[ $# -ge 2 ] || usage
what=$1 ref=$2

run_id() {
  case $1 in
    *[!0-9]*)
      gh run list --workflow nightly.yml --branch "android-run/$1" -L 1 --json databaseId --jq '.[0].databaseId // empty' ;;
    *) echo "$1" ;;
  esac
}

read_run() {
  id=$(run_id "$1")
  [ -n "$id" ] || { echo "no run for android-run/$1 (yet?)" >&2; exit 1; }
  repo=$(gh repo view --json nameWithOwner --jq .nameWithOwner)
  gh run view "$id" --json status,conclusion,headBranch,headSha,url \
    --jq '"run \(.url)\n  branch \(.headBranch) at \(.headSha[0:7]): \(.status) \(.conclusion // "")"'
  bad=0
  for job in $(gh run view "$id" --json jobs --jq '.jobs[] | "\(.databaseId)"'); do
    gh api "repos/$repo/actions/jobs/$job" --jq '"\n== \(.name): \(.conclusion // .status)"'
    c=$(gh api "repos/$repo/actions/jobs/$job" --jq '.conclusion // "pending"')
    [ "$c" = success ] || [ "$c" = skipped ] || bad=1
    # Annotations carry the results (notices) and failures (errors); %0A is a newline.
    gh api "repos/$repo/check-runs/$job/annotations" \
      --jq '.[] | "-- \(.annotation_level) \(.title // ""):\n\(.message)"' 2>/dev/null || true
  done
  return $bad
}

case $what in
  start)
    case $ref in *[!A-Za-z0-9-]*|'') echo "NAME: letters, digits and dashes" >&2; exit 2 ;; esac
    commit=${3:-HEAD}
    git push origin "$(git rev-parse "$commit"):refs/heads/android-run/$ref"
    echo "pushed $(git rev-parse --short "$commit") as android-run/$ref; then: $0 wait $ref" ;;
  wait)
    id=
    for _ in $(seq 1 60); do
      id=$(run_id "$ref")
      [ -n "$id" ] && break
      sleep 5
    done
    [ -n "$id" ] || { echo "no run for $ref after 5 minutes" >&2; exit 1; }
    gh run watch "$id" --interval 60 > /dev/null 2>&1 || true
    read_run "$id" ;;
  read) read_run "$ref" ;;
  clean) git push origin --delete "refs/heads/android-run/$ref" ;;
  *) usage ;;
esac
