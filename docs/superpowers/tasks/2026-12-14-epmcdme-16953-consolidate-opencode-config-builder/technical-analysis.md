# Technical Research

**Task**: opencode config builder codemie-code plugin subagent-depth
**Generated**: 2026-12-14
**Research path**: filesystem

---

## 1. Original Context

Jira EPMCDME-16953 (Story, blocked by EPMCDME-16949 which has landed on this branch): "Consolidate CodeMie CLI's OpenCode config builders and verify OpenCode 1.x subagent depth".

Summary: Replace the separate OpenCode config builders used by OpenCodePlugin and CodeMieCodePlugin with one shared builder, while preserving each agent's output and verifying how supported OpenCode 1.x versions obtain subagent depth. Follows EPMCDME-16949 (shared depth helper, no-CODEMIE_BASE_URL behavior). Characterization tests must establish the baseline after 16949; consolidation must preserve it rather than silently standardize differences. Complexity M (18/36). Related: EPMCDME-15657 (OpenCode v2 CLI support for independently installed OpenCode), EPMCDME-13667 (native OpenCode in SDLC Factory plugin).

Preconditions: 16949 delivered; codemie-opencode, ACP and built-in codemie-code launch paths available for characterization tests; OpenCode 1.x source or real install >= 1.18.2 available.

Scenarios: (1) maintainer changes config generation once; all three launch paths use it, differences as per-agent options. (2) each agent launched with/without base URL or user hooks: output identical to its post-16949 baseline. (3) config over 32 KiB inline threshold: file-channel behavior unchanged. (4) check OpenCode 1.x depth behavior against source/real run; document whether CLI-sent experimental.subagent_depth is tolerated and whether it affects the SDLC Factory plugin's raise. (5) codemie-code private data dir and session discovery keep working.

Affected areas: OpenCodePlugin, ACP variant, CodeMieCodePlugin config preparation; shared model/config and temp-file utilities; hooks, providers, plugins, env-var contracts; built-in agent storage and session discovery; characterization, regression, documentation tests.

Acceptance Criteria:
1. All three launch paths use one shared config builder and the 16949 depth helper; none retains separate depth logic.
2. Each difference (provider, plugin, hook merge, data directory, early-return order, hook command, base URL) is an explicit per-agent option; each documented as intentional with known reason, or as unexplained difference preserved with a named follow-up.
3. Tests pin each agent's config against the post-16949 baseline; identical output with/without base URL, with/without user hooks, inline and over-32 KiB file channels; state which no-base-URL behavior each agent retains.
4. Existing generated-config tests pass, except changes required by 16949.
5. Investigation against OpenCode 1.x source or real run >= 1.18.2 records runtime depth key, config precedence, behavior for values below 2, treatment of CLI-sent experimental.subagent_depth, and whether it can defeat the SDLC Factory plugin's raise.
6. CLI adds no 1.x-specific depth setting: SDLC Factory plugin owns the top-level key for supported 1.x. If 1.x rejects the CLI-sent key or it defeats the plugin's raise, reopen the decision with the requester before approving implementation.
7. Docs record that the current whitelabel build based on OpenCode 1.2.10 has no depth key and is below the SDLC Factory plugin's supported version; CLI config cannot give it a working depth.
8. Short comment at the whitelabel dependency declaration names a move to an OpenCode 2 base as the trigger to recheck depth key, hooks-plugin API, reasoning sanitizer, storage paths; points to this Story and EPMCDME-15657. No automated migration tripwire.
9. Positive codemie-code session-discovery test added alongside the existing negative test; confirms shared builder does not change which sessions are found.

Out of scope: 1.x-specific CLI behavior or version detection; changing SDLC Factory; changing either agent's generated output; moving whitelabel to OpenCode 2; editing user config files; implementing the later whitelabel revisit.

Comment (Arturs Zikovs, 2026-12-14): "Verified that now user's top-level depth config is ignored". With OPENCODE_CONFIG=/tmp/repro/user.json containing {"subagent_depth":5} and OPENCODE_CONFIG_CONTENT='{"experimental":{"subagent_depth":2}}', `opencode debug config | jq {subagent_depth}` prints {"subagent_depth": 2}; applyOpenCodeSessionConfig (dist) with env OPENCODE_CONFIG=/tmp/repro/user.json yields OPENCODE_CONFIG_CONTENT={"experimental":{"subagent_depth":2}}. CLI-sent experimental.subagent_depth overrides the user's top-level subagent_depth (relevant to AC5/AC6).

---

## 2. Codebase Findings

### Existing Implementations

**Purpose: depth/session config handed to the child (already shared).**
- `src/agents/core/opencode-session-config.ts` `applyOpenCodeSessionConfig(env, generated|undefined, {agentTag:'opencode'|'codemie-code', silent, cwd?})` (133 lines, new on this branch vs main). Reads user layers, resolves `experimental` (depth >= 2), emits notices, deep-merges `provider`, dedupes `plugin` (generated first), writes `OPENCODE_CONFIG_CONTENT`; when merged JSON > `MAX_ENV_SIZE` (32*1024, `temp-config.ts:9`) writes generated+user-file layers to a temp file via `writeConfigToTempFile`, sets `OPENCODE_CONFIG`, keeps only non-generated keys + `experimental` inline; throws `ConfigurationError` if inline remainder still > limit. `generated === undefined` always goes inline. Also `readEffectiveOpenCodeConfig` (dry-run/print-config). Helpers: `opencode-user-config.ts` (`readUserConfigLayers`, `resolveExperimental`, jsonc parsing, 1 MiB cap), `opencode-layering.ts` (OpenCode 2.x layering pinned from 2.2.5; `EXPERIMENTAL_MODE='replace'`), `opencode-notices.ts`. Consumers: both plugins, `print-config.ts`.
- Note: depth logic is already single-sourced; the two "builders" differ in the generated object, not in depth. The OpenCode 1.x top-level `subagent_depth` is not read or written anywhere in `src` (grep: only `experimental.subagent_depth` paths).

**Purpose: build the generated OpenCode config (two builders today).**
- Builder A: `buildOpenCodeConfig(params)` module function, `src/agents/plugins/codemie-code.plugin.ts:95-178`. Called at ~311 inside `CodeMieCodePlugin.lifecycle.beforeRun` (252-382). Differences vs B (observed):
  - `enabled_providers`: `['codemie-proxy','openai','ollama','amazon-bedrock','litellm']`.
  - Responses-API group keyed `openai` (built-in CUSTOM_LOADER, `whitelist`, no `npm`), `baseURL` = `responsesApiBaseUrl` (proxy URL or LiteLLM base); sets `env.OPENAI_API_KEY='proxy-handled'`.
  - Has `litellm` provider block (litellm base URL/key, `isLiteLLM`); B has none.
  - Ollama block uses its own `resolveOllamaBaseUrl` and `determineActiveProvider` helpers; `activeProvider` not Responses-aware; no `#variant`, no `small_model`, no `RUN_MODEL_ENV`.
  - Plugins pushed: hooks plugin `getHooksPluginFileUrl()` then `getReasoningSanitizerPluginUrl()`.
  - Hooks: `buildDefaultHooks(await resolveCodemieBinary())` (resolved binary command), profile hooks SPREAD over defaults (profile replaces same event), then plugin-system hooks (`resolvePlugins`/`mergeHooks`); `env.OPENCODE_HOOKS` set only after base-URL checks (inside the base-URL path).
  - Storage/config isolation: `env.XDG_DATA_HOME=getOpenCodeStorageBase()` (`~/.codemie/opencode-storage`) and `env.XDG_CONFIG_HOME=getOpenCodeConfigBase()` (set first, before early returns); original XDG_CONFIG_HOME captured in module-level `capturedUserXdgConfigHome` and restored in `enrichArgs`. XDG_DATA_HOME is set only on the base-URL path (not on the early returns).
  - Early-return order: ensureSessionFile -> XDG_CONFIG_HOME -> (no/invalid base URL -> `applyOpenCodeSessionConfig(env, undefined)`).
- Builder B: inline object literal in `OpenCodePlugin.lifecycle.beforeRun` `src/agents/plugins/opencode/opencode.plugin.ts:326-482` (ACP `opencode-acp.plugin.ts` extends OpenCodePlugin and inherits beforeRun unchanged, line 51/65). Differences:
  - `enabled_providers`: `[CHAT_PROVIDER_ID, RESPONSES_API_PROVIDER_ID,'ollama','amazon-bedrock']`; Responses group keyed `RESPONSES_API_PROVIDER_ID` with `npm:'@ai-sdk/openai'`, baseURL = proxyBaseUrl; no litellm block; `proxyBaseUrl = provider !== 'ollama' && !isBedrock ? baseUrl` (litellm goes via proxy).
  - `activeProvider` Responses-aware (`startsOnResponsesApiModel`), `reasoningVariant()` -> `model: provider/model#variant`, `RUN_MODEL_ENV` for `enrichArgs`, `small_model` from `CODEMIE_HAIKU_MODEL` (`proxyProviderOf`).
  - Plugin: only `getHooksPluginDirUrl()` (dir plugin; `cleanupHooksPluginDir` exists); no reasoning sanitizer.
  - Hooks: module `DEFAULT_HOOKS` using literal command `'codemie hook'` (UserPromptSubmit timeout 5, Stop timeout 10 async); profile hooks APPENDED per event (`buildMergedHooks`, 117-150); no plugin-system hook merge; `env.OPENCODE_HOOKS` set BEFORE the base-URL early returns (so no-base-URL runs still register hooks); sets `CODEMIE_OPENCODE_TRANSCRIPT`.
  - No XDG redirect: runs use the user's data dir/config.
  - Early-return order: ensureSessionFile -> transcript env -> OPENCODE_HOOKS -> base-URL checks.
- Both set `OPENCODE_DISABLE_SHARE='true'` only on the generated path; both compute `sessionOpts.silent` from `this.metadata.silentMode` falling back to the plugin metadata.
- Shared inputs already common: `opencode-model-configs.ts` (`getModelConfig`, `getChatCompletionsModelConfigs`, `getResponsesApiModelConfigs`), `opencode-dynamic-models.ts` (`fetchDynamicModelConfigs`), `temp-config.ts`, `toBedrockModelId`, `ensureSessionFile`.

**Purpose: codemie-code private data dir / session discovery.**
- `opencode.paths.ts`: `getOpenCodeStorageBase()` (`~/.codemie/opencode-storage`), `getOpenCodeConfigBase()` (`~/.codemie/opencode-config`), `getAgentOpenCodeStoragePath(agentName)` (`codemie-code` -> `<storageBase>/opencode/storage`; others -> captured user XDG_DATA_HOME or platform default). Readers: `opencode.storage-utils.ts`, `opencode.run-session.ts`, `opencode.sqlite-reader.ts`.
- Existing session-discovery tests: `src/agents/plugins/opencode/__tests__/opencode.locate-transcript.test.ts` (test 1, line 74: codemie-code record located from a claude wrapper process; line 86: opencode record in user XDG_DATA_HOME; line 100: file storage names own session only), plus `opencode.run-session.test.ts`. No test file has "negative" in its name; the existing negative codemie-code case should be confirmed in `locate-transcript` line 86-100 area / `run-session.test.ts` before adding the positive one.

**Other touched code**: `codemie-code-hooks/` (`getHooksPluginFileUrl`, `getHooksPluginDirUrl`, `buildDefaultHooks`, `inject-hooks.ts`), `reasoning-sanitizer/`, `src/agents/core/print-config.ts`, `codemie-code-binary.ts`.

### Decisions Already in the Code
- Depth: inline `OPENCODE_CONFIG_CONTENT` always carries `experimental` (replace mode); `generated` keys win over user inline for provider (deep-merge) / plugin (generated first). Recorded in `opencode-layering.ts` header and `gate0-findings.md` (16949), verified against OpenCode 2.2.5 only.
- No-base-URL: both agents call `applyOpenCodeSessionConfig(env, undefined)` (inline experimental only). Difference retained: opencode registers OPENCODE_HOOKS before returning; codemie-code does not set hooks or XDG_DATA_HOME. Reason: comment in opencode.plugin.ts (hook registration independent of proxy; telemetry turn boundaries); none found for codemie-code.
- Profile hooks: opencode appends (comment documents why); codemie-code replaces per event (no reason found).
- `CODEMIE_CODE_SUPPORTED_VERSION = '0.0.47'` (`codemie-code.plugin.ts:39`) matches `package.json:130` `"@codemieai/codemie-opencode": "0.0.47"` (exact pin, no comment there). No `1.2.10` string appears in src, docs/*.md, .ai-run or package.json.
- Conventions: `@/` alias, `.js` extensions, logger not console, tests only on explicit request (AGENTS.md; this Story explicitly requests tests).

### Task Statements Checked Against the Code
- "Two builders ... all three launch paths": holds; opencode and opencode-acp share one beforeRun (ACP inherits), so two code paths, three launch paths.
- "Both use the 16949 depth helper": holds for both already (`applyOpenCodeSessionConfig`); AC1 "none retains separate depth logic" holds today.
- "Differences in providers, plugins, hooks, storage, launch preparation": holds (see Builder A/B lists). Also differing and not listed in the task: litellm block, small_model/variant, `OPENAI_API_KEY` env, Responses provider id/npm, XDG_CONFIG_HOME isolation, `CODEMIE_OPENCODE_TRANSCRIPT`, sanitizer plugin, hook timeouts, profile-hook merge semantics, plugin-system hooks.
- "Whitelabel based on OpenCode 1.2.10 has no depth key": unverified in repo (no mention); package version 0.0.47 only. Would need whitelabel source/binary.
- Comment: CLI-sent `experimental.subagent_depth` overrides user's top-level `subagent_depth` on a 1.x-style runtime: consistent with the code (`resolveExperimental` only handles `experimental`; output for the repro env is `{"experimental":{"subagent_depth":2}}`). Reading is unverifiable here (needs real OpenCode >= 1.18.2). Bears on AC5/AC6: the reported result suggests the CLI-sent value DOES override a top-level key, which is the AC6 "reopen decision" condition. No verdict.
- "No 1.x-specific CLI behavior": holds; `opencode-layering.ts` is 2.x only.

### Consumers of Changed Contracts
- `applyOpenCodeSessionConfig`: opencode.plugin.ts:360,366,481; codemie-code.plugin.ts:269,275,380; `print-config.ts` (`readEffectiveOpenCodeConfig`); tests `opencode-session-config.test.ts`, `BaseAgentAdapter.test.ts`, `print-config.test.ts`, `opencode-experimental.test.ts`, `opencode-user-config.test.ts`.
- `buildOpenCodeConfig` (module-private, codemie-code.plugin.ts): single caller.
- Generated config consumers (env contract): `OPENCODE_CONFIG_CONTENT`, `OPENCODE_CONFIG`, `OPENCODE_HOOKS` (read by hooks plugin in `codemie-code-hooks/`), `OPENCODE_DISABLE_SHARE`, `CODEMIE_OPENCODE_TRANSCRIPT`, `OPENAI_API_KEY`, `XDG_DATA_HOME`, `XDG_CONFIG_HOME`; `tests/integration/agent-opencode.test.ts`, `codemie-code-global-config-isolation.test.ts`, `proxy-normalizer-body-contract.test.ts`; `opencode-gpt55-routing.test.ts`, `codemie-code-reasoning.test.ts`, `codemie-code.hooks.test.ts`.

### Architecture and Layers Affected
Agent plugin layer (`src/agents/plugins/opencode/`, `codemie-code.plugin.ts`), agent core (`src/agents/core/opencode-*`, `temp-config.ts`), lifecycle `beforeRun`/`enrichArgs` hooks, storage path utils (`opencode.paths.ts`), injected runtime plugins (`codemie-code-hooks/`, `reasoning-sanitizer/`), docs, package.json.

### Integration Points
Dynamic model catalogue API (`fetchDynamicModelConfigs`), plugin system (`src/plugins/core`, `hooks-loader.mergeHooks`) for codemie-code only, proxy URL from `CODEMIE_BASE_URL`, `codemie hook` command / resolved binary, whitelabel binary `@codemieai/codemie-opencode`.

### Patterns and Conventions
`AgentMetadata.lifecycle.beforeRun(env, config)`; ACP plugin extends OpenCodePlugin via metadata spread; module-level capture of user env (`capturedUserXdgConfigHome`, `USER_XDG_DATA_HOME`); `sessionOpts` computed identically in both plugins.

---

## 3. Documentation Findings

### Guides and Architecture Docs
`.ai-run/guides/integration/external-integrations.md` (mentions subagent_depth), `docs/AGENTS.md` lines ~496-615 (OpenCode and OpenCode ACP sections; lines 548 and 581 already state the depth guarantee), `docs/ARCHITECTURE-PROXY.md`. No `docs` page covers codemie-code builder differences or the 1.2.10 note; AGENTS.md says Pi/codemie-code docs live under `docs/superpowers/specs/`.

### Architectural Decisions
`docs/superpowers/tasks/2026-12-02-epmcdme-16949-opencode-subagent-depth/` (`spec.md`, `gate0-findings.md`, `technical-analysis.md`, `real-opencode-check/` incl. `matrix.sh`, `probe.sh`-style scripts; README says it ran OpenCode 2.2.5 only). 16949 spec lists "OpenCode 1.x CLI changes" as out of scope (spec.md:73).

### Derived Conventions
Per-agent differences documented by inline comments in plugin files; none consolidated.

---

## 4. Testing Landscape

### Existing Coverage
- Depth: `src/agents/plugins/opencode/__tests__/opencode-session-depth.test.ts` (describe.each over opencode and acp), `src/agents/plugins/__tests__/codemie-code-session-depth.test.ts`.
- Config isolation: `codemie-code.config-isolation.test.ts`, `opencode.config-isolation.test.ts`.
- Core: `src/agents/core/__tests__/opencode-session-config.test.ts` and siblings.
- Other generated-config tests: `codemie-code-plugin.test.ts`, `codemie-code.hooks.test.ts`, `opencode-acp.plugin.test.ts`, `opencode-gpt55-routing.test.ts`, `opencode-dynamic-models.test.ts`, `opencode-session-lifecycle.test.ts`.
- Session discovery: `opencode.locate-transcript.test.ts`, `opencode.run-session.test.ts`.

### Testing Framework and Patterns
Vitest; mocks of fetchDynamicModelConfigs/hooks resolution and dynamic imports after setup (testing-patterns guide); tmp HOME dirs.

### Coverage Gaps
Not found by grep: a full-output snapshot/characterization of each agent's generated config (existing tests assert depth and selected keys); a test spanning with/without user hooks x base URL x inline/file channel per agent; codemie-code storage-path discovery positive test beyond locate-transcript line 74 (to verify).

---

## 5. Configuration and Environment

### Environment Variables
`CODEMIE_BASE_URL`, `CODEMIE_PROVIDER`, `CODEMIE_MODEL`, `CODEMIE_TIMEOUT`, `CODEMIE_PROFILE_CONFIG`, `CODEMIE_HAIKU_MODEL`, `CODEMIE_API_KEY`, `AWS_REGION`/`CODEMIE_AWS_REGION`, `CODEMIE_SESSION_ID`; written: `OPENCODE_CONFIG_CONTENT`, `OPENCODE_CONFIG`, `OPENCODE_HOOKS`, `OPENCODE_DISABLE_SHARE`, `XDG_DATA_HOME`, `XDG_CONFIG_HOME`, `OPENAI_API_KEY`, `CODEMIE_OPENCODE_TRANSCRIPT`.

### Configuration Files
`package.json:130` dependency `"@codemieai/codemie-opencode": "0.0.47"` (JSON, so a comment there needs another form: JSON has no comments; the declaration is in `dependencies` block). `tsconfig`/ESLint zero-warning policy.

### Feature Flags and Deployment Concerns
None. Temp config files cleaned on exit/signals (`temp-config.ts`).

---

## 6. Risk Indicators

- Two builders differ in many more places than the task lists (see Section 2); each must be pinned by tests before refactor; output must not change (out of scope to change).
- Speculative: package.json is strict JSON, so AC8's "short comment at the dependency declaration" cannot be an inline comment there; placement (e.g. adjacent `//`-style key, or the `CODEMIE_CODE_SUPPORTED_VERSION` constant at `codemie-code.plugin.ts:39`) is a spec decision.
- Comment evidence suggests CLI-sent `experimental.subagent_depth` overrides a user's top-level `subagent_depth`; AC6 says to reopen the decision with the requester if it defeats the plugin's raise. Needs a real 1.x run (>= 1.18.2); none is in the repo.
- No-base-URL behavior differs (opencode registers hooks; codemie-code sets neither hooks nor XDG_DATA_HOME) - an early-return-order option is required to preserve it.
- `capturedUserXdgConfigHome` / `USER_XDG_DATA_HOME` module-level state is order-sensitive; moving code can change it.
- Profile-hook merge semantics differ (replace vs append): behavior-visible.
- Existing tests assert depth, not full output; characterization tests must mock `fetchDynamicModelConfigs`, binary resolution and plugin resolution to be deterministic.
- 1.2.10 whitelabel claim has no in-repo source; documentation of it rests on the ticket.
- Existing "negative" session-discovery test location unconfirmed by name.

---

## 7. Summary for Complexity Assessment

Layers: agent plugin lifecycle (`opencode.plugin.ts` ~667 lines, `codemie-code.plugin.ts` ~550 lines; ACP inherits), agent core (`opencode-session-config.ts` already the single depth owner), storage path utils, docs and package.json comment. Depth consolidation (AC1) is largely already true; the real work is merging two ~90-line generated-config constructions with 10+ divergences into one builder with per-agent options, with output byte-identical.

Novelty is moderate (refactor under characterization), but the baseline tests do not yet exist: current tests check depth and key subsets, not full config output across base URL, hooks and channel dimensions. Session-discovery tests exist in `opencode.locate-transcript.test.ts` and `opencode.run-session.test.ts`.

Key risks: preserving unexplained differences, module-level XDG state, determinism of characterization tests, AC8 comment placement in JSON, and an AC5/AC6 investigation needing a real OpenCode >= 1.18.2 that the comment evidence says may overturn the "no CLI depth for 1.x" decision.

---

## 8. External References

None named by the task as a path/URL. Named but not in the repository: OpenCode 1.x source or install >= 1.18.2 (not available here; unverified), whitelabel build 1.2.10 (no in-repo source), Jira EPMCDME-15657 and -13667 (not read). The 16949 artifacts in `docs/superpowers/tasks/2026-12-02-epmcdme-16949-opencode-subagent-depth/` are the in-repo baseline reference.
