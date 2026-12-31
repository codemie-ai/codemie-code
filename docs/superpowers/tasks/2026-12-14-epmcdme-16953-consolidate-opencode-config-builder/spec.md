# EPMCDME-16953: One shared OpenCode config builder

## Problem

`OpenCodePlugin` (inherited by the ACP variant) builds its generated OpenCode config in an inline literal (`opencode/opencode.plugin.ts:326-482`). `CodeMieCodePlugin` builds it in `buildOpenCodeConfig` (`codemie-code.plugin.ts:95-178`, called in `beforeRun`). The two differ in 10+ places. Depth logic is already single-sourced in `applyOpenCodeSessionConfig` (`core/opencode-session-config.ts`, from EPMCDME-16949), so AC1 depth holds today. Goal: one builder, per-agent options, output byte-identical to the post-16949 baseline.

## Scope

1. Characterization tests first, taken from the pre-refactor code (story AC3, AC4).
2. One shared builder in `src/agents/core/`, called by both plugins (3 launch paths: codemie-opencode, its ACP variant, built-in codemie-code), which keeps calling `applyOpenCodeSessionConfig` and holds no depth logic (story AC1).
3. Each divergence is an explicit per-agent option (story AC2). The divergence table below is the full list and is documented in `docs/AGENTS.md` (OpenCode section).
4. Investigation task for OpenCode 1.x depth behavior (story AC5), documentation (story AC7), a code comment (story AC8) and a positive session-discovery test (story AC9).

## Per-agent options (classification)

Intentional (reason from a code comment):
- Hook registration before the base-URL early return, opencode only: hooks are independent of the proxy and feed telemetry turn boundaries.
- Profile hooks appended per event (opencode) — comment in `opencode.plugin.ts` explains it.

Unexplained, preserved for now (one shared follow-up: "TBD, to be filed"):
- Provider set and ids: `enabled_providers`; Responses group `openai` (no `npm`) vs `RESPONSES_API_PROVIDER_ID` with `@ai-sdk/openai`; litellm block (codemie-code only), litellm routed via proxy (opencode).
- `OPENAI_API_KEY='proxy-handled'` (codemie-code only).
- `small_model`, `#variant`, Responses-aware `activeProvider`, `RUN_MODEL_ENV` (opencode only).
- Plugins: hooks file URL + reasoning sanitizer (codemie-code) vs hooks dir URL only (opencode).
- Hook command: resolved binary (codemie-code) vs literal `codemie hook` (opencode); hook timeouts.
- Profile-hook merge: replace per event (codemie-code) vs append (opencode — see above); plugin-system hook merge (codemie-code only).
- Data and config dirs: codemie-code sets `XDG_DATA_HOME`/`XDG_CONFIG_HOME` to `~/.codemie/opencode-*` (config before early returns, data only on the base-URL path) and restores the captured user XDG_CONFIG_HOME in `enrichArgs`; opencode redirects nothing. `CODEMIE_OPENCODE_TRANSCRIPT` (opencode only).
- Early-return order (see no-base-URL behavior below).

No-base-URL behavior retained: both agents call `applyOpenCodeSessionConfig(env, undefined)` (inline `experimental` only). opencode has already set `OPENCODE_HOOKS` and the transcript env; codemie-code sets neither hooks nor `XDG_DATA_HOME` (it does set `XDG_CONFIG_HOME`).

Module-level captured user XDG state (`capturedUserXdgConfigHome`, `USER_XDG_DATA_HOME`) must keep its capture order.

## Tests (story AC3, AC4, AC9)

- Full-output snapshots of generated config plus the env contract (`OPENCODE_CONFIG_CONTENT`, `OPENCODE_CONFIG`, `OPENCODE_HOOKS`, `OPENCODE_DISABLE_SHARE`, `XDG_*`, `OPENAI_API_KEY`, `CODEMIE_OPENCODE_TRANSCRIPT`), for opencode, ACP, codemie-code x base URL on/off x user hooks on/off x inline vs over-32 KiB file channel. Model catalogue, binary resolution and plugin resolution are mocked. Snapshots are committed from the unmodified code before any refactor; they must not change in the refactor commit.
- Existing generated-config tests pass unchanged apart from edits 16949 already required.
- Positive codemie-code session-discovery test added in `opencode/__tests__/opencode.locate-transcript.test.ts`, next to the existing negative case (the exact negative case is confirmed at implementation: candidates are lines 74-100), showing the same sessions are found with the shared builder in use.
- The story explicitly requests tests, which overrides the repo's "tests only on request" rule.

## Depth investigation (story AC5, AC6, AC7)

A documented investigation task run during implementation against a real OpenCode >= 1.18.2 install or its source. Until run, every answer is **unverified**. It records: runtime depth key; config precedence; behavior for values below 2; treatment of the CLI-sent `experimental.subagent_depth`; whether the SDLC Factory plugin's raise is defeated, or only the user's value is overridden. It also records which OpenCode version the assignee's repro used (unverified).

Docs also state that the current whitelabel build (reported as OpenCode 1.2.10, per the ticket, with no in-repo source) has no depth key, is below the SDLC Factory plugin's supported version, and that CLI config cannot give it a working depth.

### Open finding awaiting the requester (blocks plan approval, not this spec)

Assignee repro (2026-12-14): `OPENCODE_CONFIG` with top-level `subagent_depth: 5` plus CLI-sent `experimental.subagent_depth: 2` gives effective depth 2; `applyOpenCodeSessionConfig` writes 2 despite the user's 5. This is the story AC6 "reopen with requester" condition. The refactor preserves current output and proceeds regardless. To verify first: if the helper is meant to be a minimum, writing 2 over a higher user value is a possible 16949 defect. Requester options: (1) keep current behavior and document it; (2) CLI skips `experimental.subagent_depth` when the user already set a depth (changes output, separate story); (3) fix the 16949 helper so it never lowers a higher user value (follow-up to 16949). Draft comment: `ac6-requester-comment.md`. The decision must be answered before the plan is approved.

## Comment at the whitelabel pin (story AC8)

A short code comment above `CODEMIE_CODE_SUPPORTED_VERSION` (`codemie-code.plugin.ts:39`): a move to an OpenCode 2 base is the trigger to recheck the depth key, the hooks-plugin API, the reasoning sanitizer and storage paths; see EPMCDME-16953 and EPMCDME-15657. No `"//"` key in `package.json`, no automated tripwire.

## Decisions

- Keep the story's "CLI adds no 1.x-specific depth setting" and run the refactor regardless of the override finding, over blocking the refactor on the requester's answer — user
- Record the override as an open finding with three requester options, over choosing one in the spec — user
- Run the AC5 investigation as an implementation-time task with answers "unverified" until then, over requiring evidence before the spec — user
- Put the AC8 comment above `CODEMIE_CODE_SUPPORTED_VERSION`, over a `"//"` key in `package.json` — user
- Make every divergence an explicit per-agent option, with one shared "TBD, to be filed" follow-up for the unexplained ones, over making only the seven AC2 items options — user
- Full-output snapshots across the whole matrix, taken before the refactor, over key-subset assertions — user
- Treat the story's explicit test request as overriding the "tests only on request" repo rule — user
- Put the shared builder in `src/agents/core/` next to `opencode-session-config.ts`, over a plugin-local module — proposed here, not asked

## Non-goals

- OpenCode 1.x-specific CLI behavior or version detection (story NG1).
- Changing the SDLC Factory plugin (story NG2).
- Changing either agent's generated output, including standardizing divergences (story NG3).
- Moving the whitelabel build to OpenCode 2 (story NG4).
- Editing user config files (story NG5).
- The later whitelabel revisit (story NG6).
- Any 1.x-specific depth setting in the CLI (story AC6).
- An automated migration tripwire (story AC8).
- Resolving the AC6 override finding (separate decision or story).
