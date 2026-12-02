# Real OpenCode 2.2.5 check (manual, not run in CI)

Needs a downloaded OpenCode 2.2.5 binary (GitHub release `sst/opencode` v2.2.5, `opencode-darwin-arm64.zip`,
verify against `SHA256SUMS`) at `/tmp/opencode-2.2.5/bin/opencode`. Everything runs in a sandbox: HOME and
XDG_* are redirected to `/tmp`, so no real user config is read.

- `matrix.sh`: prints the config sources OpenCode loads, in rank order, for 11 layering scenarios.
- `fake-llm.mjs`: scripted OpenAI-compatible server (no real model) that makes OpenCode nest subagents.
- `probe.sh <name> <global-experimental-json|-> <project-experimental-json|->`: runs OpenCode against the fake
  model and prints the deepest subagent level reached, which is the effective `subagent_depth`.
- `oc.sh`: sandbox wrapper used by the others.

Start the fake model first (`node fake-llm.mjs &`, port 18080), run with stdin closed. Paths inside the scripts
point at `/tmp/oc-depth` and `/tmp/oc-matrix`; adjust if you move them.
Results are in `../gate0-findings.md`.
