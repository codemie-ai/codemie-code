# Gate 0 findings: OpenCode 2.2.5 config layering

Status: VERIFIED against a real OpenCode 2.2.5 build (official GitHub release `sst/opencode` v2.2.5,
`opencode-darwin-arm64.zip`, SHA256 checked). It was run in a sandbox with HOME and XDG_* under /tmp, so no
real user config or data was read. The ticket attachment (technical-analysis.md, "Verified OpenCode 2 config
behavior") was the starting point; items below say whether each one was observed or is still only documented.

## How it was observed

- **Layer rank:** `opencode debug config --standalone` lists every loaded source in rank order with its
  contents. Fixtures were built per scenario and the order read from that output.
- **Effective depth:** a scripted fake OpenAI-compatible model (no real LLM) drives OpenCode to call its
  `subagent` tool at every level, through an agent that allows nesting. The deepest level reached, and the
  `Subagent depth limit reached` error, show the depth OpenCode really applies. Calibrated first:
  no depth -> level 1 (default 1), depth 1 -> 1, depth 2 -> 2, depth 3 -> 3.

## Results

| Item | Status | Observed |
|---|---|---|
| `experimental` is replaced, not merged | **observed** | global depth 5 + project `experimental: {}` -> deepest level 1 (not 5). Controls: global 5 alone -> 5; global 5 + project depth 3 -> 3. EXPERIMENTAL_MODE = 'replace' is correct |
| `.jsonc` vs `.json` in one directory | observed | both read, `.jsonc` ranks above |
| Project walk | observed | a block in an ancestor of cwd is found |
| OPENCODE_CONFIG_DIR | observed | replaces the global dir |
| OPENCODE_CONFIG file | observed | ranks below project files |
| OPENCODE_CONFIG_CONTENT | observed | ranks above project files; JSONC with comments and trailing commas parses |
| `.opencode` dirs | observed | rank above the project file |
| Malformed file | observed | skipped, the lower layers still load |
| CLI output accepted | observed | the config `codemie-opencode` generates loads in 2.2.5 (old keys such as `provider` and `plugin` are migrated), and arrives with `experimental.subagent_depth` = 2 |
| End to end, shadowing setup | observed | global 5 + project `experimental: {}`: without the fix deepest level 1; with the CLI's injected block deepest level 2 |
| Default depth | observed | 1 |
| Layer order below the project (managed policy, integration docs, well-known remote docs) | documented only | not exercised |
| System dir and macOS MDM plist outrank inline | documented only | not exercised; out of scope |
| Project config disable env vars | documented only | OPENCODE_CONFIG_PROJECT_DISABLE / OPENCODE_DISABLE_PROJECT_CONFIG; not modelled |

Our resolver (`src/agents/core/opencode-user-config.ts`) was run on the same fixtures and agrees with the
observed rank on every scenario above.

## Built-in `codemie-code` agent

`@codemieai/codemie-opencode` 0.0.47 (OpenCode 1.x line) does not implement `subagent_depth`: the string does
not occur in the binary and there is no depth-limit message. Given a config with the key it loads without
error and drops it (`experimental` comes out empty). So the setting is carried and ignored, as the ticket says,
and the injection does not break that agent.

## Caveats

- Conflict: another section of the attachment (the sdlc-factory depth-gate.mjs assumption) says project files
  are read "from git root down to cwd". Observation matches the 2.2.5 check (every ancestor up to the
  filesystem root), which the code follows.
- The system dir (macOS /Library/Application Support/opencode, Windows %ProgramData%\opencode, else
  /etc/opencode) and the macOS MDM plist outrank OPENCODE_CONFIG_CONTENT per the attachment. They are out of
  scope, so a system-level `experimental` block can still replace the injected one.
- Tested on macOS arm64 only.
