#!/usr/bin/env bash
# EPMCDME-16981 reproduction, variant for current main (after #967, OpenCode is installed and
# removed as @opencode/cli): `codemie uninstall opencode` reports success while a legacy
# OpenCode V1 (`opencode-ai`) stays installed and `opencode` stays on PATH.
#
# Safe to run: it uses a throwaway npm prefix, npm cache and HOME. Your real npm packages and
# ~/.codemie are not touched. V1 is stood in for by a local fake package `opencode-ai` with the
# bin `opencode` (no registry access needed).
#
# Usage (from the repo root, after `npm run build`):
#   bash <this dir>/repro-v1.sh          full run, writes repro-v1-run.txt (sanitized) + repro-v1-run.local.txt
#   bash <this dir>/repro-v1.sh --live   interactive run (colors, spinner), for a demo or a screenshot
set -u
unset CODEMIE_OPENCODE_BIN
export NO_COLOR=1 FORCE_COLOR=0

REPO="$(git rev-parse --show-toplevel)"
REAL_HOME="$HOME"
EVID="$(cd "$(dirname "$0")" && pwd)"
RAW="$EVID/repro-v1-run.local.txt"   # git-ignored (*.local.*), keeps real paths
OUT="$EVID/repro-v1-run.txt"         # sanitized transcript, safe to commit
[ -f "$REPO/dist/utils/logger.js" ] || { echo "dist/ not found: run 'npm run build' first"; exit 1; }

SANDBOX="$(mktemp -d)"
export HOME="$SANDBOX/home"; mkdir -p "$HOME"
export npm_config_prefix="$SANDBOX/prefix"
export npm_config_cache="$SANDBOX/npm-cache"
export PATH="$npm_config_prefix/bin:$PATH"
CLI=(node "$REPO/bin/codemie.js")

run() { echo; echo "\$ $*"; "$@"; echo "[exit code: $?]"; }

install_fake() {
  mkdir -p "$SANDBOX/fake/bin"
  cat > "$SANDBOX/fake/package.json" <<'JSON'
{"name":"opencode-ai","version":"1.0.0-repro","bin":{"opencode":"bin/opencode.js"}}
JSON
  printf '#!/usr/bin/env node\nconsole.log("opencode v1 (fake stand-in, EPMCDME-16981 repro)")\n' > "$SANDBOX/fake/bin/opencode.js"
  chmod +x "$SANDBOX/fake/bin/opencode.js"
  ( cd "$SANDBOX/fake" && npm pack --silent --pack-destination "$SANDBOX" >/dev/null )
  npm install -g "$SANDBOX"/opencode-ai-1.0.0-repro.tgz --silent
  # first run of a fresh HOME prints config migrations: absorb them before the shown commands
  "${CLI[@]}" list >/dev/null 2>&1
}

state() {
  echo; echo "\$ command -v opencode"; command -v opencode || echo "(not found in PATH)"
  run npm ls -g --depth=0
  echo; echo "\$ codemie list   (OpenCode CLI entry)"
  "${CLI[@]}" list 2>&1 | grep -i -A3 "OpenCode CLI"
}

if [ "${1:-}" = "--live" ]; then
  unset NO_COLOR FORCE_COLOR
  install_fake >/dev/null 2>&1
  clear 2>/dev/null || true
  echo "\$ codemie uninstall opencode"
  "${CLI[@]}" uninstall opencode; echo "[exit code: $?]"
  echo; echo "\$ command -v opencode"; command -v opencode || echo "(not found in PATH)"
  echo; echo "\$ npm ls -g --depth=0"; npm ls -g --depth=0
  echo; echo "\$ codemie list"; "${CLI[@]}" list 2>&1 | grep -i -A3 "OpenCode CLI"
  echo; [ -t 0 ] && read -r -p "[press Enter to finish] "
  exit 0
fi

{
echo "== 0. Environment =="
echo "date (UTC): $(date -u +%FT%TZ)"
echo "os: $(uname -srm)"
echo "node: $(node -v)   npm: $(npm -v)"
echo "repo: $(git -C "$REPO" branch --show-current) @ $(git -C "$REPO" rev-parse --short HEAD)"
echo "codemie package version: $(node -p "require('$REPO/package.json').version")"
echo "sandbox npm prefix: $npm_config_prefix"

echo; echo "== 1. Install OpenCode V1 stand-in (opencode-ai, bin opencode) =="
install_fake
echo "(installed)"

echo; echo "== 2. State BEFORE uninstall =="
state

echo; echo "== 3. codemie uninstall opencode =="
run "${CLI[@]}" uninstall opencode

echo; echo "== 4. State AFTER uninstall =="
state

echo; echo "== 5. Expected vs actual =="
echo "Expected: uninstall fails (or removes opencode-ai); it must not report success while opencode stays on PATH."
echo "main (bug): step 3 prints \"uninstalled successfully\", exit code 0, step 4 still shows opencode-ai and the shim."
echo "fix:        step 3 fails with exit code 1, names the leftover path and suggests: npm uninstall -g opencode-ai."
} 2>&1 | tee "$RAW" >/dev/null

sed -e "s|/private$SANDBOX|<SANDBOX>|g" -e "s|$SANDBOX|<SANDBOX>|g" -e "s|$REPO|<REPO>|g" -e "s|$REAL_HOME|<HOME>|g" -e "s|$(id -un)|<user>|g" "$RAW" > "$OUT"
cat "$OUT"
echo; echo "Saved: $OUT (commit) and $RAW (local only). Sandbox: $SANDBOX (safe to delete)."
