#!/bin/sh
# Runs every probe at the same time. Arguments replace the default probe list.
cd "$(dirname "$0")" || exit 1
out=$(mktemp -d); status=0; pids=
[ $# -gt 0 ] || set -- approve refuse noguard search question roundtrip late
for p in "$@"; do node run.mjs "$p" > "$out/$p" 2>&1 & pids="$pids $!"; done
for pid in $pids; do wait "$pid" || status=1; done
for p in "$@"; do cat "$out/$p"; echo; done
exit $status
