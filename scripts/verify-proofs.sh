#!/usr/bin/env bash
# Verify this package's LemmaScript proofs.
#
#   scripts/verify-proofs.sh            check every file in LemmaScript-files.txt
#   scripts/verify-proofs.sh src/x.ts   check one file
#   scripts/verify-proofs.sh --ci       also fail if a committed .dfy.gen is stale
#
# Needs node, git, and Dafny 4.11 with Z3 4.12.1 on PATH. LemmaScript is run
# from source at a pinned commit with verification/lemmascript.patch applied
# (fixes not yet upstream). Set LEMMASCRIPT_DIR to use your own checkout as-is.
set -euo pipefail

LS_REPO=https://github.com/midspiral/LemmaScript.git
LS_SHA=6410615f804cf9567193e3b2af06f2ad886e3c5f

root="$(cd "$(dirname "$0")/.." && pwd)"
ci=false
if [ "${1:-}" = "--ci" ]; then ci=true; shift; fi

if [ -n "${LEMMASCRIPT_DIR:-}" ]; then
  ls_dir="$LEMMASCRIPT_DIR"
else
  ls_dir="$root/.cache/lemmascript"
  stamp="$LS_SHA $(git hash-object "$root/verification/lemmascript.patch")"
  if [ "$(cat "$ls_dir/.solenoid-stamp" 2>/dev/null)" != "$stamp" ]; then
    rm -rf "$ls_dir"
    git clone --quiet "$LS_REPO" "$ls_dir"
    git -C "$ls_dir" -c advice.detachedHead=false checkout --quiet "$LS_SHA"
    git -C "$ls_dir" apply "$root/verification/lemmascript.patch"
    (cd "$ls_dir/tools" && npm ci --silent --no-audit --no-fund)
    echo "$stamp" > "$ls_dir/.solenoid-stamp"
  fi
fi

cd "$root"
lsc() { npx --prefix "$ls_dir/tools" tsx "$ls_dir/tools/src/lsc.ts" "$@"; }

if [ $# -gt 0 ]; then
  for f in "$@"; do lsc check --backend=dafny "$f"; done
else
  lsc check --backend=dafny
  # Models of code LemmaScript cannot translate, with no source file of their own.
  for m in verification/dafny/models/standalone/*.dfy; do
    [ -e "$m" ] || continue
    echo "Verifying model $m"
    dafny verify "$m"
  done
fi

if $ci && ! git diff --quiet -- verification; then
  echo "Generated proof files are out of date; run scripts/verify-proofs.sh and commit:" >&2
  git diff --stat -- verification >&2
  exit 1
fi
