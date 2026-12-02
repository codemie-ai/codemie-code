# Gate 0 findings: OpenCode 2.2.5 config layering

Status: documented in the Jira EPMCDME-16949 attachment technical-analysis.md (section "Verified OpenCode 2
config behavior", OpenCode 2.2.5, branch dev). SECONDHAND, not verified against a build: the attachment says
"Not re-checked by the product owner; citations are the explore agent's." No 2.2.5 binary was run here
(local `opencode --version` is 1.19.6; no 2.x on npm).

| Item | Status | Value |
|---|---|---|
| Layer order (lowest to highest) | documented, secondhand | managed-policy copies, integration docs, well-known remote docs, global dir, OPENCODE_CONFIG, project opencode.json[c] (every ancestor of cwd to filesystem root, nearest last), .opencode dirs (cwd and ancestors), OPENCODE_CONFIG_CONTENT, system dir, macOS MDM plist (config.ts:369-379, discovery.ts:78-82) |
| Global dir | documented, secondhand | OPENCODE_CONFIG_DIR replaces it; otherwise XDG_CONFIG_HOME or ~/.config + opencode |
| `experimental` merge | documented, secondhand | no merge: last document with the key wins (config.ts:28-31); `experimental: {}` hides a lower depth (derived from code, untested). Arrays such as `plugin` concatenate. EXPERIMENTAL_MODE = 'replace' |
| File names | documented, secondhand | opencode.json and opencode.jsonc both read in one directory, .jsonc wins; JSONC with trailing commas everywhere incl. inline |
| Depth | documented, secondhand | only experimental.subagent_depth, default 1, non-negative int; bad value dropped with warning; top-level subagent_depth ignored |
| Not examined | | OpenCode 1.x history; whether well-known remote docs can carry `experimental` |

Code mapping: `src/agents/core/opencode-layering.ts` and `opencode-user-config.ts`. Change made after this
source: OPENCODE_CONFIG_DIR now replaces the global layer instead of adding one.

## Caveats

- Conflict: another section of the attachment (the sdlc-factory depth-gate.mjs assumption) says project files
  are read "from git root down to cwd". This contradicts the 2.2.5 check above (every ancestor up to the
  filesystem root). The code follows the 2.2.5 check.
- The system dir (macOS /Library/Application Support/opencode, Windows %ProgramData%\opencode, else
  /etc/opencode) and the macOS MDM plist outrank OPENCODE_CONFIG_CONTENT. They are out of scope per the spec,
  so a system-level `experimental` block can still replace the injected one.
- Project config can be disabled by OPENCODE_CONFIG_PROJECT_DISABLE / OPENCODE_DISABLE_PROJECT_CONFIG; not modelled.
