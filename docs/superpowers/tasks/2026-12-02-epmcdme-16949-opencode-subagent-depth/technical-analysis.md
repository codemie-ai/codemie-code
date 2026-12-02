# Technical Research

**Task**: opencode config injection subagent_depth
**Generated**: 2026-12-02
**Research path**: filesystem

---

## 1. Original Context

Jira EPMCDME-16949 (verbatim):

Summary: Ensure CodeMie CLI launches OpenCode with `experimental.subagent_depth` of at least 2 while preserving the user's effective `experimental` settings.

Description: As a developer launching OpenCode 2 through CodeMie CLI with the SDLC Factory plugin, I want the CLI to ensure subagent depth is at least 2 so the plugin starts and its code-review fan-out runs without manual configuration. OpenCode 2 plugins cannot change runtime configuration. The CLI must set the depth before launch for `codemie-opencode`, `opencode-acp`, and the built-in `codemie-code` agent. It must retain the `experimental` block OpenCode would otherwise select, rather than combining settings from lower-priority blocks or replacing the user's other options. The setting must also be supplied when there is no `CODEMIE_BASE_URL` and when the rest of the generated config uses a temporary file. Related: EPMCDME-15657 (Add OpenCode v2 support to CodeMie CLI).

Preconditions: CLI launches one of the three named agents; for SDLC Factory outcome, OpenCode 2 + SDLC Factory plugin; user OpenCode config may be absent or supplied via global, env-selected, project, or .opencode sources.

Scenarios: 1) no depth configured -> CLI supplies 2. 2) no CODEMIE_BASE_URL -> still supplies 2 and merges a user-exported inline OpenCode config. 3) other `experimental` options or depth above 2 -> preserved. 4) depth below 2 -> raised to 2 for the session, one-line terminal notice before OpenCode starts, user files unchanged. 5) malformed config file -> reported before startup, treated as absent, depth 2 supplied. 6) generated config exceeds inline size threshold -> effective `experimental` block supplied inline even when the rest is passed as a file.

Affected areas: `OpenCodePlugin` launch preparation (inherited by `OpenCodeAcpPlugin`), built-in `CodeMieCodePlugin` launch preparation; reading/resolving user OpenCode JSON/JSONC config incl. precedence; `OPENCODE_CONFIG_CONTENT` / `OPENCODE_CONFIG` generation, terminal notices, tests, OpenCode integration docs.

Acceptance Criteria:
1. No configured depth -> session config supplies depth 2 for all three agents. For built-in `codemie-code` the config carries the setting even though its current whitelabel build ignores it.
2. No CODEMIE_BASE_URL -> depth 2 still supplied; a user-exported inline OpenCode config is merged, not replaced.
3. Other options in the user's effective `experimental` block remain effective.
4. Valid user depth above 2 retained. Valid depth below 2 -> session uses 2, one-line notice before startup, user config files unchanged.
5. Malformed OpenCode config file -> no crash; treated as absent; problem reported in terminal before startup; depth 2 supplied.
6. Generated config large enough for the temp-file channel (incl. when project config has its own `experimental` block) -> merged `experimental` block also passed inline; intended depth does not depend on the file channel.
7. Applicable settings in global config (incl. `OPENCODE_CONFIG_DIR`), `OPENCODE_CONFIG`, project config in launch dir or any ancestor, .opencode config, or user-provided `OPENCODE_CONFIG_CONTENT` -> CLI preserves the highest-ranked block containing `experimental`, following OpenCode 2.2.5 precedence. Does not union multiple blocks.
8. Global depth 5 but higher-ranked project `experimental` block has no depth -> session uses 2, not shadowed global 5.
9. Depth not a non-negative whole number (e.g. -1, "two") counts as unset -> 2.
10. Automated tests cover the three launch paths, no-base-URL behavior, precedence and JSONC handling, malformed files, terminal notices, inline/temp-file threshold.

Out of scope: OpenCode 1.x CLI changes; SDLC Factory plugin changes; editing user config files; system-level / macOS managed-preferences config; resolving OpenCode env or file placeholders; launches outside CodeMie CLI; clearing the built-in agent's separate config builder (follow-up).

Jira comments: (AI assistant) follow-up to EPMCDME-13667; plugin requires depth >= 2 and cannot set its own runtime config. (Aliaksandr Tarasevich) sdlc-factory opencode/config.mjs has `if (config.subagent_depth === undefined) config.subagent_depth = 2`; suggests also raising when < 2.

Repo notes: sdlc-standard run. Known locations: opencode.plugin.ts (~L400-486), codemie-code.plugin.ts (~L379-383), opencode-model-configs.ts, print-config.ts.

---

## 2. Codebase Findings

### Existing Implementations

**Purpose: the OpenCode session config reaches the process (env channels)**
- `src/agents/plugins/opencode/opencode.plugin.ts` `beforeRun(env, config)` (~L313-487). Registers `OPENCODE_HOOKS` (L341), then returns `env` early if `CODEMIE_BASE_URL` is missing (L346-348) or not http(s) (L350-353). Otherwise builds `openCodeConfig` (L407-453: `enabled_providers`, `share`, `provider`, `model`, optional `small_model`), pushes the hooks plugin URL (L459-460), sets `OPENCODE_DISABLE_SHARE`. It then serialises (L464). If `configJson.length > MAX_ENV_SIZE` it writes a temp file and sets only `env.OPENCODE_CONFIG` (L470-481), then returns. Otherwise it sets `env.OPENCODE_CONFIG_CONTENT` (L485). It never reads an existing `OPENCODE_CONFIG_CONTENT` or `OPENCODE_CONFIG` from env: both are overwritten. There is no `experimental` key today.
- `OpenCodeAcpPlugin` (`opencode-acp.plugin.ts:68`, `extends OpenCodePlugin`) inherits `beforeRun`. Its own comment (L51) says `beforeRun` is unchanged.
- `src/agents/plugins/codemie-code.plugin.ts` `beforeRun` (~L255-385). It has the same base-URL early returns (L~262-273). It builds config through `buildOpenCodeConfig({...})` (defined in `opencode-model-configs.ts`, ~L805 doc: "used directly in OPENCODE_CONFIG_CONTENT"). It pushes the hooks and reasoning-sanitizer plugins (L348-357) and sets `XDG_DATA_HOME` and `OPENCODE_DISABLE_SHARE`. It uses the same `MAX_ENV_SIZE` / temp-file split (L369-384). It also ignores any user env config. The two plugins duplicate this tail logic; there is no shared helper.
- `src/agents/core/temp-config.ts`: `MAX_ENV_SIZE = 32 * 1024` (L8), `writeConfigToTempFile(json, tag)` writes `os.tmpdir()/codemie-<tag>-config-<pid>-<ts>.json` and deletes it on process exit.
- `src/agents/core/print-config.ts:10-15`: reads `OPENCODE_CONFIG_CONTENT` first, else `OPENCODE_CONFIG` file, via `JSON.parse` (not JSONC). It is a consumer of both channels. If the file channel carries the config and inline carries only `experimental`, it would show only the inline content (inline wins). See contracts below.
- JSONC parsing: `jsonc-parser ^3.3.1` is already a dependency (`package.json:141`), used by `src/agents/plugins/claude/cloud-provider-conflict/resolver.ts:10` (`parse`, `ParseError`) and others (`src/cli/commands/proxy/connectors/*`).

**Purpose: resolving the user's effective OpenCode config (precedence, JSONC)**
- None found. Grep for `OPENCODE_CONFIG`, `OPENCODE_CONFIG_DIR`, ancestor/find-up logic and `experimental` across `src/` finds no code reading user OpenCode config files. The only OpenCode-related reads are the print-config helper above.
- The OpenCode 2.2.5 precedence itself is outside this repository. It is not in the task text beyond "following OpenCode 2.2.5 precedence". See the statements table.

**Purpose: terminal notices before launch**
- Plugins use `logger.warn/debug/error` (`@/utils/logger`) inside `beforeRun`. No user-facing notice in OpenCode plugins was found; I did not locate the sanctioned console-output helper for pre-launch notices (my grep for console/chalk in plugin files did not complete). Check `src/utils/` and `.ai-run/guides/development/development-practices.md` before writing the notice.

**Other touched code**
- Tests that exercise these paths: `src/agents/plugins/opencode/__tests__/opencode-acp.plugin.test.ts`, `src/agents/plugins/__tests__/codemie-code-plugin.test.ts`, `codemie-code-reasoning.test.ts`, `opencode-gpt55-routing.test.ts`, `src/agents/core/__tests__/BaseAgentAdapter.test.ts` (L811-877 `OPENCODE_CONFIG_CONTENT` / temp-file reads), `src/agents/core/__tests__/print-config.test.ts`, `tests/integration/agent-opencode.test.ts`.
- Docs: `.ai-run/guides/integration/external-integrations.md:130-138` ("Config Injection", cites stale `opencode.plugin.ts:215-260`), `docs/AGENTS.md:416, 449`.

### Decisions Already in the Code
- Inline `OPENCODE_CONFIG_CONTENT` is primary; the temp file `OPENCODE_CONFIG` is the fallback above 32 KB (comment cites "ADR-002"; no ADR file located). Both are set exclusively, never together.
- Hook registration is deliberately placed before the base-URL early return (comment L336-341) because it does not depend on proxy config. The same reasoning applies to a depth setting that must not depend on `CODEMIE_BASE_URL`.
- User env/config is overwritten, not merged, today. The reason is "none found".
- Stored as one merged JSON object; the task needs the `experimental` block derived from an ordered set of sources, picking one winning block, not a deep merge.

### Task Statements Checked Against the Code
- "Observed baseline: codemie-opencode injects OPENCODE_CONFIG_CONTENT with no `experimental` key" — holds (opencode.plugin.ts L407-453).
- "early return for no base URL before ~L455" — holds (the return is at L346-353, before L455).
- "`OpenCodeAcpPlugin` inherits launch preparation" — holds.
- "built-in agent has a separate config builder" (out of scope to clear) — holds: `buildOpenCodeConfig` in `opencode-model-configs.ts` plus the tail in `codemie-code.plugin.ts`.
- "OpenCode 2.2.5 precedence", "whitelabel build ignores the setting", and "OPENCODE_CONFIG_DIR / project ancestors / .opencode semantics" — unverified: outside this repo, and no OpenCode source or sample was found in reach. Confirming needs the OpenCode 2.2.5 `config` source or docs.
- "user-exported inline OpenCode config is merged, not replaced" — contradicts current behavior: the code assigns `env.OPENCODE_CONFIG_CONTENT` unconditionally (L485; codemie-code L383).

### Consumers of Changed Contracts
- Contract: `env.OPENCODE_CONFIG_CONTENT` and `env.OPENCODE_CONFIG` as set by `beforeRun`.
- `src/agents/core/print-config.ts:10-15` reads inline first, then file. If the temp-file case also sets inline (AC 6), print-config would show only the inline fragment (`experimental`), not the full config, and would not fall through to the file. Other consumers: `BaseAgentAdapter.test.ts:811-877` (inline-absent -> file fallback assertions); `tests/integration/agent-opencode.test.ts`.
- The user's own `OPENCODE_CONFIG` env var is currently overwritten when the temp file is used. A user value would also be ignored in precedence logic.
- Other code reading `OPENCODE_CONFIG*` outside these files: none found in `src/`.

### Architecture and Layers Affected
Agent plugin layer (`src/agents/plugins/opencode/`, `codemie-code.plugin.ts`) via the `beforeRun` lifecycle; agent core utilities (`src/agents/core/temp-config.ts`, `print-config.ts`); shared utils (logger, paths). The CLI -> Registry -> Plugin rule (AGENTS.md) is unaffected.

### Integration Points
OpenCode binary reads env channels at startup. `jsonc-parser` for config files. Filesystem walk from `process.cwd()` to root (project config). `getCodemiePath()` / `os.homedir()` for the global config location (global location choices are in OpenCode, not here).

### Patterns and Conventions
ES modules with `.js` import suffixes, `@/` alias, `logger` not console, `sanitizeLogArgs` for secrets, specific error classes, async/await (AGENTS.md "Common Pitfalls"). Plugins are objects of `AgentMetadata` with `lifecycle.beforeRun`. Existing JSONC reading pattern: `parse(text, errors)` with `ParseError[]` (resolver.ts).

---

## 3. Documentation Findings

### Guides and Architecture Docs
`.ai-run/guides/integration/external-integrations.md` (Config Injection section L133-138; line references stale), `docs/AGENTS.md` L416/449, `docs/ARCHITECTURE-OTLP-PLUGIN.md` (not relevant). Guides exist; none documents `experimental` or precedence. Prior task docs under `docs/superpowers/tasks/2026-07-31-opencode-print-config/` cover the print-config reader.

### Architectural Decisions
"ADR-002" referenced in a code comment only; no file found.

### Derived Conventions
Duplicate config tails in both plugins; tests mock via dynamic imports (testing-patterns guide).

---

## 4. Testing Landscape

### Existing Coverage
See "Other touched code". `opencode-acp.plugin.test.ts` covers metadata/identity. Whether any test drives `beforeRun` for the no-base-URL or oversized (>32 KB) paths was not verified.

### Testing Framework and Patterns
Vitest; dynamic-import mocking; tests co-located in `__tests__` plus `tests/integration`, `tests/unit`.

### Coverage Gaps
No tests (and no code) for user OpenCode config discovery, JSONC, precedence or notices.

---

## 5. Configuration and Environment

### Environment Variables
Written by CodeMie: `OPENCODE_CONFIG_CONTENT`, `OPENCODE_CONFIG`, `OPENCODE_HOOKS`, `OPENCODE_DISABLE_SHARE`, `XDG_DATA_HOME` (codemie-code). Read: `CODEMIE_BASE_URL`, `CODEMIE_PROVIDER`, `CODEMIE_MODEL`, `CODEMIE_TIMEOUT`, `CODEMIE_PROFILE_CONFIG`. Not read today: `OPENCODE_CONFIG_DIR`.

### Configuration Files
User OpenCode config files (global, project, `.opencode`) are not read by the repo today.

### Feature Flags and Deployment Concerns
None found. Temp file is written to `os.tmpdir()` and removed on process exit.

---

## 6. Risk Indicators

- Existing mechanism kept: `print-config.ts` precedence (inline over file) interacts with AC 6 (inline `experimental` plus file); see Consumers.
- Both plugins overwrite user `OPENCODE_CONFIG_CONTENT`/`OPENCODE_CONFIG` today; AC 2/7 contradict this (see Statements).
- Duplicated tail logic in `opencode.plugin.ts` and `codemie-code.plugin.ts`; three launch paths, two code sites.
- OpenCode 2.2.5 precedence and `OPENCODE_CONFIG_DIR` semantics are unverified in-repo.
- Speculative: the no-base-URL early returns exist in both plugins, so depth supply must happen on those paths too.
- Speculative: no pre-launch terminal notice helper was identified, which may add a new output convention.
- Stale line references in the integration guide; docs update needed per task.
- Jira comment suggests `< 2` raising; AC 4 and 9 define validity (non-negative whole number).

---

## 7. Summary for Complexity Assessment

Two plugin sites are involved: `opencode.plugin.ts` (also serving `opencode-acp`) and `codemie-code.plugin.ts`. Both are in the agent-plugin layer, with small touches to `src/agents/core` (`temp-config.ts` and `print-config.ts` as consumers) and docs. The repo has no code that reads user OpenCode config. A resolver of global, env, project-ancestor, `.opencode` and inline sources is new, though `jsonc-parser` is already a dependency with a usable pattern.

The technical novelty is the precedence semantics of OpenCode 2.2.5 (external, unverified here) and the dual-channel behavior when the config exceeds 32 KB. Both plugins currently overwrite user env config, and `print-config.ts` reads the channels in an order that interacts with the inline-plus-file case.

Test posture: unit tests exist around both plugins and the config readers, but none cover the new areas. The AC 10 test matrix is large (three launch paths, no-base-URL, precedence, JSONC, malformed files, notices, threshold). The main risks are unverified external precedence rules and the missing notice helper.

---

## 8. External References

None named by the task as a path or URL. OpenCode 2.2.5 precedence and the sdlc-factory `opencode/config.mjs` snippet are mentioned but unresolved in reach: the snippet is quoted in a Jira comment (`if (config.subagent_depth === undefined) config.subagent_depth = 2`), and no OpenCode 2.2.5 source was read.
