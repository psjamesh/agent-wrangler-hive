#!/usr/bin/env bash
# Report what a newer bd does to a store made by an older one, using Hive's
# store layout and environment. Diagnostic only: it records exit codes and
# output and always exits 0 unless the probe itself breaks.
# Usage: bd-upgrade-probe.sh <old-bd> <new-bd>
set -uo pipefail

old=${1:?old bd}
new=${2:?new bd}
root=$(mktemp -d)
out=$root/out
err=$root/err

bd_in() {
  local store=$1 exe=$2
  shift 2
  (cd "$store/ws" && env -i PATH="$PATH" HOME="$store/home" XDG_CONFIG_HOME="$store/home/.config" \
    BEADS_DIR="$store/ws/.beads" DO_NOT_TRACK=1 BD_NON_INTERACTIVE=1 BD_LAST_TOUCHED_FALLBACK=0 \
    BD_NO_DEP_TYPE_WARNING=1 NO_COLOR=1 "$exe" "$@")
}

step() {
  local label=$1 store=$2 exe=$3
  shift 3
  echo "::group::$label"
  echo "\$ $(basename "$(dirname "$exe")")/bd $*"
  bd_in "$store" "$exe" "$@" >"$out" 2>"$err"
  echo "exit=$?"
  echo "--- stdout"; head -c 6000 "$out"; echo
  echo "--- stderr"; head -c 3000 "$err"; echo
  echo "::endgroup::"
}

new_store() {
  mkdir -p "$1/ws" "$1/home"
  chmod 700 "$1/home"
}

keys() {
  bd_in "$1" "$2" --readonly export --all 2>/dev/null | head -1 | jq -c 'keys'
}

echo "old: $("$old" --version)"
echo "new: $("$new" --version)"
for exe in "$old" "$new"; do
  echo "schema_version of $("$exe" --version): $("$exe" schema | jq .schema_version)"
done

A=$root/a
new_store "$A"
step "old: init" "$A" "$old" init --non-interactive --skip-agents --skip-hooks --role maintainer --prefix hive --quiet
id=$(bd_in "$A" "$old" create "Probe" --description "Goal" --notes "first" --json | jq -r 'if type == "array" then .[0].id else .id end')
echo "created $id"
step "old: replace notes" "$A" "$old" update "$id" --notes "second" --json
step "old: clear notes with --notes \"\"" "$A" "$old" update "$id" --notes "" --json
bd_in "$A" "$old" update "$id" --notes "kept" --json >/dev/null 2>&1
old_keys=$(keys "$A" "$old")

B=$root/b
cp -a "$A" "$B"
step "new on unmigrated store: info" "$B" "$new" info --json
step "new on unmigrated store: export" "$B" "$new" --readonly export --all
step "new on unmigrated store: show" "$B" "$new" show "$id" --json
step "new: migrate schema (one-way)" "$B" "$new" migrate schema
step "new on migrated store: info" "$B" "$new" info --json
step "new on migrated store: export" "$B" "$new" --readonly export --all
new_keys=$(keys "$B" "$new")
echo "export keys old: $old_keys"
echo "export keys new: $new_keys"
step "new: replace different notes" "$B" "$new" update "$id" --notes "third" --json
step "new: replace notes with --force" "$B" "$new" update "$id" --notes "third" --force --json
step "new: replace with the same notes" "$B" "$new" update "$id" --notes "third" --json
step "new: --force with a failing --if-assignee guard" "$B" "$new" update "$id" --if-assignee "someone-else" --notes "guarded" --force --json
step "new: replace with --clear-notes --append-notes" "$B" "$new" update "$id" --clear-notes --append-notes "fourth" --json
step "new: show after replace" "$B" "$new" show "$id" --json
step "new: clear notes with --notes \"\"" "$B" "$new" update "$id" --notes "" --json
step "new: clear notes with --clear-notes" "$B" "$new" update "$id" --clear-notes --json
step "new: update --help" "$B" "$new" update --help
step "old on migrated store: info" "$B" "$old" info --json
step "old on migrated store: export" "$B" "$old" --readonly export --all
step "old on migrated store: update" "$B" "$old" update "$id" --title "Downgraded write" --json

C=$root/c
new_store "$C"
step "new: init fresh store" "$C" "$new" init --non-interactive --skip-agents --skip-hooks --role maintainer --prefix hive --quiet
step "old on store made by new: info" "$C" "$old" info --json

rm -rf "$root"
exit 0
