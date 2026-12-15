# Sourced by verify-proofs.sh and verify-lean.sh: sets ls_dir to a LemmaScript
# checkout at the pinned commit with verification/lemmascript.patch applied,
# making it in .cache/ when needed. Set LEMMASCRIPT_DIR to use your own as-is.
LS_REPO=https://github.com/midspiral/LemmaScript.git
LS_SHA=6410615f804cf9567193e3b2af06f2ad886e3c5f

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

lsc() { npx --prefix "$ls_dir/tools" tsx "$ls_dir/tools/src/lsc.ts" "$@"; }
