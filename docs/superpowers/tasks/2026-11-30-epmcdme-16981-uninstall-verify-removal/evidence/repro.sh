#!/usr/bin/env bash
# EPMCDME-16981 reproduction: `codemie uninstall opencode` reports success while
# OpenCode V2 (@opencode/cli) stays installed.
#
# Safe to run: it uses a throwaway npm prefix, npm cache and HOME. Your real npm
# packages and ~/.codemie are not touched. V2 is stood in for by a local fake package
# `@opencode/cli` with bins `opencode` and `opencode2` (no registry access needed).
#
# Usage (from the repo root, after `npm run build`):
#   bash <this dir>/repro.sh          full run, writes repro-run.txt (sanitized) + repro-run.local.txt
#   bash <this dir>/repro.sh --live   interactive run (colors, spinner) for a screenshot
set -u
unset CODEMIE_OPENCODE_BIN
export NO_COLOR=1 FORCE_COLOR=0

REPO="$(git rev-parse --show-toplevel)"
REAL_HOME="$HOME"
EVID="$(cd "$(dirname "$0")" && pwd)"
RAW="$EVID/repro-run.local.txt"   # git-ignored (*.local.*), keeps real paths
OUT="$EVID/repro-run.txt"         # sanitized transcript, safe to commit
[ -f "$REPO/dist/utils/logger.js" ] || { echo "dist/ not found: run 'npm run build' first"; exit 1; }

SANDBOX="$(mktemp -d)"
export HOME="$SANDBOX/home"; mkdir -p "$HOME"
export npm_config_prefix="$SANDBOX/prefix"
export npm_config_cache="$SANDBOX/npm-cache"
export PATH="$npm_config_prefix/bin:$PATH"
CLI=(node "$REPO/bin/codemie.js")

install_fake() {
  mkdir -p "$SANDBOX/fake/bin"
  cat > "$SANDBOX/fake/package.json" <<'JSON'
{"name":"@opencode/cli","version":"2.0.0-repro","bin":{"opencode":"bin/opencode.js","opencode2":"bin/opencode.js"}}
JSON
  printf '#!/usr/bin/env node\nconsole.log("opencode v2 (fake stand-in, EPMCDME-16981 repro)")\n' > "$SANDBOX/fake/bin/opencode.js"
  chmod +x "$SANDBOX/fake/bin/opencode.js"
  ( cd "$SANDBOX/fake" && npm pack --silent --pack-destination "$SANDBOX" >/dev/null )
  run npm install -g "$SANDBOX"/opencode-cli-2.0.0-repro.tgz --silent
}

run() { echo; echo "\$ $*"; "$@"; echo "[exit code: $?]"; }
state() {
  run npm ls -g --depth=0
  echo; echo "\$ command -v opencode"; command -v opencode || echo "(not found in PATH)"
  echo; echo "\$ ls \$PREFIX/bin"; ls "$npm_config_prefix/bin"
  run npm ls -g --depth=0 opencode-ai
  run npm ls -g --depth=0 @opencode/cli
  echo; echo "\$ codemie list   (OpenCode entry)"
  "${CLI[@]}" list 2>&1 | grep -i -B1 -A3 "opencode"
}

if [ "${1:-}" = "--live" ]; then
  unset NO_COLOR FORCE_COLOR
  install_fake >/dev/null 2>&1
  clear 2>/dev/null || true
  echo "\$ codemie uninstall opencode"
  "${CLI[@]}" uninstall opencode; echo "[exit code: $?]"
  echo; echo "\$ command -v opencode"; command -v opencode
  echo; echo "\$ npm ls -g --depth=0"; npm ls -g --depth=0
  echo; echo "\$ codemie list"; "${CLI[@]}" list 2>&1 | grep -i -A3 "OpenCode CLI"
  echo; [ -t 0 ] && read -r -p "[take the screenshot now, then press Enter] "
  exit 0
fi

{
echo "== 0. Environment =="
echo "date (UTC): $(date -u +%FT%TZ)"
echo "os: $(uname -srm)"; command -v sw_vers >/dev/null && sw_vers
echo "node: $(node -v)   npm: $(npm -v)"
echo "repo: $(git -C "$REPO" branch --show-current) @ $(git -C "$REPO" rev-parse --short HEAD)"
echo "codemie package version: $(node -p "require('$REPO/package.json').version")"
echo "sandbox npm prefix: $npm_config_prefix"

echo; echo "== 1. Install OpenCode V2 stand-in (@opencode/cli, bins opencode + opencode2) =="
install_fake

echo; echo "== 2. State BEFORE uninstall =="
state

echo; echo "== 3. codemie uninstall opencode =="
run "${CLI[@]}" uninstall opencode

echo; echo "== 4. State AFTER uninstall =="
state

echo; echo "== 5. Expected vs actual =="
echo "Expected: uninstall fails or removes @opencode/cli; opencode is gone from PATH and from 'codemie list'."
echo "Actual:   see step 3 (reports success) vs step 4 (@opencode/cli and the opencode/opencode2 shims still present)."
} 2>&1 | tee "$RAW" >/dev/null

sed -e "s|$SANDBOX|<SANDBOX>|g" -e "s|$REPO|<REPO>|g" -e "s|$REAL_HOME|<HOME>|g" -e "s|$(id -un)|<user>|g" "$RAW" > "$OUT"
cat "$OUT"
echo; echo "Saved: $OUT (commit) and $RAW (local only). Sandbox: $SANDBOX (safe to delete)."
