#!/usr/bin/env bash
# Run real OpenCode 2.2.5 in a sandbox. Usage: oc.sh <cwd> <sandbox-root> [VAR=val ...] -- <opencode args...>
# HOME and XDG_* live under <sandbox-root>, so no real user config or data is read or written.
cwd="$1"; B="$2"; shift 2
extra=()
while [ "$1" != "--" ] && [ $# -gt 0 ]; do extra+=("$1"); shift; done
shift
cd "$cwd" || exit 1
exec env -u OPENCODE_CONFIG -u OPENCODE_CONFIG_CONTENT -u OPENCODE_CONFIG_DIR \
  HOME="$B/home" XDG_CONFIG_HOME="$B/xdg" XDG_DATA_HOME="$B/d" XDG_STATE_HOME="$B/s" XDG_CACHE_HOME="$B/c" \
  "${extra[@]}" timeout 90 /tmp/opencode-2.2.5/bin/opencode "$@"
