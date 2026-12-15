#!/usr/bin/env bash
# Build this package's Lean proofs (verification/lean).
#
#   scripts/verify-lean.sh        build every proof
#   scripts/verify-lean.sh --ci   also fail if a generated .types.lean or
#                                 .def.lean is out of date with its .ts
#
# Needs node, git and elan (the Lean version comes from verification/lean/lean-toolchain).
# Uses the same pinned LemmaScript checkout as verify-proofs.sh, and Velvet 2
# at a pinned commit beside it. Mathlib comes prebuilt from its cache; set
# SKIP_MATHLIB_CACHE=1 where that host is unreachable and Mathlib is built already.
set -euo pipefail

VELVET_REPO=https://github.com/namin/velvet.git
VELVET_SHA=449872393731a9877eafbcfaa92bf5d4dd9f3371

root="$(cd "$(dirname "$0")/.." && pwd)"
ci=false
if [ "${1:-}" = "--ci" ]; then ci=true; shift; fi

# shellcheck source=scripts/lemmascript-checkout.sh
source "$root/scripts/lemmascript-checkout.sh"

# Velvet must sit beside LemmaScript: its lakefile requires "../velvet".
velvet_dir="$(dirname "$ls_dir")/velvet"
if [ "$(git -C "$velvet_dir" rev-parse HEAD 2>/dev/null)" != "$VELVET_SHA" ]; then
  if [ -L "$velvet_dir" ]; then
    echo "$velvet_dir is a link to a Velvet checkout not at $VELVET_SHA" >&2
    exit 1
  fi
  rm -rf "$velvet_dir"
  git clone --quiet "$VELVET_REPO" "$velvet_dir"
  git -C "$velvet_dir" -c advice.detachedHead=false checkout --quiet "$VELVET_SHA"
fi

cd "$root"
if $ci; then
  for proof in $(git ls-files 'src/**.proof.lean'); do
    lsc gen --backend=lean "${proof%.proof.lean}.ts" >/dev/null
  done
  stale="$(git diff --name-only -- 'src/**.lean'; git ls-files --others --exclude-standard -- 'src/**.lean')"
  if [ -n "$stale" ]; then
    echo "Generated Lean files are out of date; run lsc gen --backend=lean and commit:" >&2
    echo "$stale" >&2
    exit 1
  fi
fi

cd "$root/verification/lean"
export MATHLIB_NO_CACHE_ON_UPDATE=1
if [ -z "${SKIP_MATHLIB_CACHE:-}" ]; then lake exe cache get; fi
lake build
