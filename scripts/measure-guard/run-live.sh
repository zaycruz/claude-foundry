#!/usr/bin/env bash
# Live guard measurement through the real Claude Code host (`$.model.complete`), no API key
# needed: the installed `claude` CLI's own login authenticates the call. Run it where
# `claude` is logged in. Usage: scripts/measure-guard/run-live.sh [reps] [variant ...] -> results/<label>-<variant>.jsonl
#   LABEL=before  (default "live")   names the output files.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
reps="${1:-3}"; shift || true
variants=("${@:-V0}")
label="${LABEL:-live}"
work="$(mktemp -d)"; trap 'rm -rf "$work"' EXIT
cp -r "$here/probe/." "$work/"
cp "$here/cases.ts" "$here/variants.ts" "$here/../../hooks/guard.ts" "$work/hooks/"
sed -i "s#'../../hooks/guard'#'./guard'#" "$work/hooks/variants.ts"
mkdir -p "$here/results"
for v in "${variants[@]}"; do
  out="$here/results/$label-$v.jsonl"
  raw="$work/$v.stream"
  ( cd "$work" && GUARD_PROBE_REPS="$reps" GUARD_PROBE_VARIANT="$v" timeout 600 claude -p "Call the guard_probe tool exactly once with variant \"$v\" and reps $reps. Then reply DONE." \
      --plugin-dir "$work" --output-format stream-json --verbose --dangerously-skip-permissions \
      --model haiku >"$raw" 2>"$work/$v.err" ) || echo "claude exited non-zero for $v" >&2
  node "$here/extract.mjs" "$raw" >"$out"
  echo "$v: $(wc -l <"$out") records -> ${out#$PWD/}"
done
