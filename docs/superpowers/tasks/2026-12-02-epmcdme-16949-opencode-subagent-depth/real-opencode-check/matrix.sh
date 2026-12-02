#!/usr/bin/env bash
# Real OpenCode 2.2.5 vs. our resolver. Fully sandboxed: HOME/XDG_* under /tmp, no real config read.
# For each scenario prints the `experimental` blocks OpenCode loads, in its rank order (last wins).
O=/tmp/opencode-2.2.5/bin/opencode
B=/tmp/oc-matrix/run
EXP='.[] | select(.type=="document" or .type=="inline" or .type=="content") | {type, path:(.path//null), exp:(.info.experimental//null)}'

mk() { rm -rf "$B"; mkdir -p "$B/home" "$B/xdg/opencode" "$B/proj/sub/deep" "$B/cfgdir"; }
oc() { # run real opencode in $1 (cwd) with env from remaining args
  local cwd="$1"; shift
  ( cd "$cwd" && env -u OPENCODE_CONFIG -u OPENCODE_CONFIG_CONTENT -u OPENCODE_CONFIG_DIR \
      HOME="$B/home" XDG_CONFIG_HOME="$B/xdg" XDG_DATA_HOME="$B/xdg-data" XDG_STATE_HOME="$B/xdg-state" XDG_CACHE_HOME="$B/xdg-cache" \
      "$@" timeout 60 "$O" debug config --standalone 2>&1 )
}
show() { jq -c "$EXP" 2>/dev/null || cat; }
j() { echo "$2" > "$1"; }
hdr() { echo; echo "=== $1"; }

mk; hdr "S1 global depth 5 + project block WITHOUT depth (AC 8)"
j $B/xdg/opencode/opencode.json '{"experimental":{"subagent_depth":5}}'
j $B/proj/opencode.json '{"experimental":{"foo":true}}'
oc $B/proj/sub env | show

mk; hdr "S2 .json AND .jsonc in the same dir"
j $B/proj/opencode.json '{"experimental":{"subagent_depth":3}}'
j $B/proj/opencode.jsonc '{"experimental":{"subagent_depth":4}}'
oc $B/proj env | show

mk; hdr "S3 ancestor walk: depth set only in an ancestor of cwd"
j $B/proj/opencode.json '{"experimental":{"subagent_depth":6}}'
oc $B/proj/sub/deep env | show

mk; hdr "S4 OPENCODE_CONFIG_DIR replaces the global dir"
j $B/xdg/opencode/opencode.json '{"experimental":{"subagent_depth":5}}'
j $B/cfgdir/opencode.json '{"experimental":{"subagent_depth":7}}'
oc $B/proj env OPENCODE_CONFIG_DIR=$B/cfgdir | show

mk; hdr "S5 OPENCODE_CONFIG file ranks below project"
j $B/cfg.json '{"experimental":{"subagent_depth":8}}'
j $B/proj/opencode.json '{"experimental":{"subagent_depth":3}}'
oc $B/proj env OPENCODE_CONFIG=$B/cfg.json | show

mk; hdr "S6 inline OPENCODE_CONFIG_CONTENT ranks above project"
j $B/proj/opencode.json '{"experimental":{"subagent_depth":3}}'
oc $B/proj env 'OPENCODE_CONFIG_CONTENT={"experimental":{"subagent_depth":9}}' | show

mk; hdr "S7 .opencode dir ranks above project file"
mkdir -p $B/proj/.opencode
j $B/proj/opencode.json '{"experimental":{"subagent_depth":3}}'
j $B/proj/.opencode/opencode.json '{"experimental":{"subagent_depth":4}}'
oc $B/proj env | show

mk; hdr "S8 malformed project file"
echo '{ not json' > $B/proj/opencode.json
j $B/xdg/opencode/opencode.json '{"experimental":{"subagent_depth":5}}'
oc $B/proj env | show

mk; hdr "S9 invalid depth values (-1, \"two\", 1.5) in project file"
j $B/proj/opencode.json '{"experimental":{"subagent_depth":-1}}'
oc $B/proj env | show
j $B/proj/opencode.json '{"experimental":{"subagent_depth":"two"}}'
oc $B/proj env | show
j $B/proj/opencode.json '{"experimental":{"subagent_depth":1.5}}'
oc $B/proj env | show

mk; hdr "S10 inline JSONC (comments + trailing comma)"
oc $B/proj env 'OPENCODE_CONFIG_CONTENT={"experimental":{"subagent_depth":4,},/* c */}' | show

mk; hdr "S11 plugin arrays: global + inline"
j $B/xdg/opencode/opencode.json '{"plugin":["a"]}'
oc $B/proj env 'OPENCODE_CONFIG_CONTENT={"plugin":["b"]}' | jq -c '.[] | {type, plugin:(.info.plugin//null)}' 2>/dev/null
