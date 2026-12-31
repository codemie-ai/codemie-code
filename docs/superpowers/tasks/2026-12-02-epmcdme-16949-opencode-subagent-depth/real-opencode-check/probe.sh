#!/usr/bin/env bash
# probe.sh <name> <global-json|-> <project-experimental-json|-> [extra VAR=val]
# Runs real OpenCode 2.2.5 against the fake model and prints, per nesting level, whether `subagent` was offered.
name="$1"; G="$2"; P="$3"; shift 3
B=/tmp/oc-depth/run; rm -rf $B; mkdir -p $B/home $B/xdg/opencode $B/proj
AG='"agent":{"nest":{"mode":"subagent","description":"nesting agent","permission":{"subagent":"allow"}}}'
PROV='"provider":{"fake":{"npm":"@ai-sdk/openai-compatible","name":"Fake","options":{"baseURL":"http://127.0.0.1:18080/v1","apiKey":"x"},"models":{"m":{"name":"m","tool_call":true,"limit":{"context":100000,"output":4000}}}}},"model":"fake/m"'
[ "$G" != "-" ] && echo "{\"experimental\":$G}" > $B/xdg/opencode/opencode.json
if [ "$P" != "-" ]; then echo "{\"experimental\":$P,$PROV,$AG}" > $B/proj/opencode.json; else echo "{$PROV,$AG}" > $B/proj/opencode.json; fi
: > /tmp/oc-depth/fake.log
/tmp/oc-matrix/oc.sh $B/proj $B "$@" -- run --standalone --auto --format json "LEVEL 0: start" < /dev/null > /tmp/oc-depth/probe.out 2>&1
reached=$(jq -rs '[.[]|.level]|max' /tmp/oc-depth/fake.log)
refused=$(grep -c "Subagent depth limit reached" /tmp/oc-depth/probe.out /tmp/oc-depth/fake.log | awk -F: '{s+=$2} END{print s}')
printf '%-52s deepest subagent level reached: %s   depth-limit errors: %s\n' "$name" "$reached" "$refused"
