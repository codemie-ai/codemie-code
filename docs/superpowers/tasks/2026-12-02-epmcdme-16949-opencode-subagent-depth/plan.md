# OpenCode subagent_depth >= 2 Implementation Plan (EPMCDME-16949)

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans. Steps use checkbox syntax.

**Goal:** Every launch of `codemie-opencode`, `opencode-acp` and `codemie-code` supplies `experimental.subagent_depth >= 2` inline, preserving the user's effective `experimental` options.

**Architecture:** One owner module in `src/agents/core/` resolves the user's effective `experimental` (layer list and replace/merge mode in one constants file set by Gate 0), merges user inline config, splits inline vs temp-file, and provides the reader `print-config.ts` uses. Both plugins call it, before their no-base-URL early returns.

**Tech Stack:** TypeScript ES modules, `jsonc-parser` (existing dep), Vitest.

**Spec:** `docs/superpowers/tasks/2026-12-02-epmcdme-16949-opencode-subagent-depth/spec.md`

Commit per task using the repository's existing convention (only when the user asks, per AGENTS.md). Conventions: `.js` import suffixes, `@/` alias, explicit return types, no `any`, `logger` for logs, `getCodemiePath`/`os.homedir()` for paths. Test patterns: `.ai-run/guides/testing/testing-patterns.md` (Vitest, dynamic-import mocking, tmp dirs for file fixtures).

## Global Constraints

- Valid depth = non-negative whole number; depth >= 2 kept; missing/invalid/< 2 becomes 2.
- Notices: stderr via `console.error` (logger only when silentMode); never stdout; path + error code + offset only, control chars stripped, no raw config values.
- Temp file mode `0o600`; `MAX_ENV_SIZE` = 32 KB threshold computed after merge.
- User config files are read only, never written; `{env:}`/`{file:}` placeholders not resolved (invalid depth).
- Config file reads: `stat` first, regular files only, 1 MB cap (oversized = absent + notice).

## Review Focus

- Nested launch (CodeMie-generated inline re-read as user config): hooks plugin once, identical second pass (Task 5).
- User inline secrets/override keys on the >32 KB path stay inline, never in the temp file (Task 5).
- FIFO / huge `opencode.json` must not hang or exhaust memory (Task 3).
- Depth `1.5`, `"two"`, `"{env:DEPTH}"`, `-1` all yield 2 (Task 4).
- `--dry-run` JSON stays valid and `opencode-acp` stdout stays empty when a notice fires (Tasks 6, 8).

---

### Task 1: Gate 0 — record OpenCode 2.2.5 layering and pin it in one constants file

**Files:**
- Create: `src/agents/core/opencode-layering.ts`
- Create: `docs/superpowers/tasks/2026-12-02-epmcdme-16949-opencode-subagent-depth/gate0-findings.md`
- Test: `src/agents/core/__tests__/opencode-layering.test.ts`

**Interfaces:**
- Produces: `export type ExperimentalMode = 'replace' | 'merge'`; `export const EXPERIMENTAL_MODE: ExperimentalMode`; `export type LayerId = 'global' | 'configDir' | 'envFile' | 'project' | 'dotOpencode' | 'inline'`; `export const LAYER_ORDER: readonly LayerId[]` (lowest to highest rank).

Test-first: yes — a test asserting `LAYER_ORDER` ends with `'inline'`, contains each `LayerId` exactly once, and `EXPERIMENTAL_MODE` is `'replace'` or `'merge'` (fails: module missing).

- [ ] Step 1: Try to obtain OpenCode 2.2.5 config source (check `node_modules/opencode-ai`, `npm view opencode-ai versions`, installed `opencode` binary via `opencode --version`; if a binary is present run two layered fixtures with different `experimental` options and print resolved config). Record layer order, `OPENCODE_CONFIG_DIR` vs `.opencode` placement, and replace-vs-merge in `gate0-findings.md`, marking each item "verified" or "ASSUMED".
- [ ] Step 2: If nothing can be verified, record the working assumption from the spec (global, configDir, envFile, project, dotOpencode, inline; mode `replace`) as ASSUMED and note in the file that AC 7/8 fixtures encode the assumption and flip with the one constant.
- [ ] Step 3: Write the failing test, then create `opencode-layering.ts` with the constants and a header comment pointing to `gate0-findings.md`.
- [ ] Step 4: Run `npx vitest run src/agents/core/__tests__/opencode-layering.test.ts` — expect PASS.

### Task 2: Temp file created with mode 0600

**Files:**
- Modify: `src/agents/core/temp-config.ts:46`
- Test: `src/agents/core/__tests__/temp-config.test.ts` (create or extend)

Test-first: yes — `writeConfigToTempFile('{}', 'x')` then `statSync(path).mode & 0o777` equals `0o600` (skip assertion on win32); fails with default mode.

- [ ] Step 1: Write failing test; run it, expect FAIL.
- [ ] Step 2: Pass `{ encoding: 'utf-8', mode: 0o600 }` to `writeFileSync`. Run, expect PASS.

### Task 3: User config discovery and safe JSONC reading

**Files:**
- Create: `src/agents/core/opencode-user-config.ts`
- Test: `src/agents/core/__tests__/opencode-user-config.test.ts`

**Interfaces:**
- Consumes: `LAYER_ORDER`, `LayerId` (Task 1).
- Produces:
  - `export interface ConfigProblem { path: string; code: string; offset?: number; kind: 'malformed' | 'oversized' | 'unreadable' }`
  - `export interface LayerConfig { layer: LayerId; source: string; config: Record<string, unknown> }`
  - `export function readUserConfigLayers(env: NodeJS.ProcessEnv, cwd: string, homeDir?: string): { layers: LayerConfig[]; problems: ConfigProblem[] }` — layers ordered lowest to highest rank per `LAYER_ORDER`; absent/malformed/oversized files omitted (malformed is reported in `problems`).

Test-first: yes — fixtures in a tmp dir: JSONC with comments and trailing commas parses; malformed file yields a `malformed` problem with code/offset and no layer; file over 1 MB yields `oversized`; a FIFO (`mkfifo`, skip on win32) is skipped without blocking; project config found in launch dir and in an ancestor (nearer ranks higher); `OPENCODE_CONFIG_DIR` and `OPENCODE_CONFIG` env honored; inline `OPENCODE_CONFIG_CONTENT` parsed as the top layer, malformed inline reported.

- [ ] Step 1: Write failing tests; run, expect FAIL (module missing).
- [ ] Step 2: Implement with `jsonc-parser` `parse(text, errors, { allowTrailingComma: true })` (pattern: `src/agents/plugins/claude/cloud-provider-conflict/resolver.ts:10`); `stat` before `readFile`, regular files only, 1 MB cap. File names: `opencode.json`, `opencode.jsonc`; `.opencode/` directory configs per Gate 0 findings. Never write files.
- [ ] Step 3: Run the test file, expect PASS.

### Task 4: Depth normalization, effective experimental, notices

**Files:**
- Modify: `src/agents/core/opencode-user-config.ts`
- Create: `src/agents/core/opencode-notices.ts`
- Test: `src/agents/core/__tests__/opencode-experimental.test.ts`, `src/agents/core/__tests__/opencode-notices.test.ts`

**Interfaces:**
- Consumes: `LayerConfig[]`, `EXPERIMENTAL_MODE`.
- Produces:
  - `export function normalizeDepth(value: unknown): { depth: number; raisedFrom?: number }` (`raisedFrom` set only for a valid value < 2)
  - `export function resolveExperimental(layers: LayerConfig[]): { experimental: Record<string, unknown>; raisedFrom?: number }` — `replace`: highest-ranked layer containing `experimental` wins whole; `merge`: depth from the highest-ranked layer setting `subagent_depth`, other options from the highest-ranked block. Always returns `subagent_depth >= 2`.
  - `export function sanitizeForNotice(s: string): string` (strips control chars)
  - `export function emitNotices(problems: ConfigProblem[], raisedFrom: number | undefined, silent: boolean): void` — one stderr line per problem and one for the raise; `logger.warn` instead when `silent`.

Test-first: yes — table tests: absent, 0, 1 (raised, notice), 2, 5, `-1`, `"two"`, `1.5`, `"{env:DEPTH}"` -> 2; other options retained; AC 8 fixture (global depth 5, project `experimental` without depth) asserts the Gate 0 outcome for the pinned mode (2 under replace, 5 under merge); notices test spies on `console.error` and `process.stdout.write`: stderr gets one line, stdout none; silent mode writes nothing to stderr; control chars and raw values absent.

- [ ] Step 1: Write failing tests; run, expect FAIL.
- [ ] Step 2: Implement; run both files, expect PASS.

### Task 5: Owner module — channel merge, split, reader

**Files:**
- Create: `src/agents/core/opencode-session-config.ts`
- Test: `src/agents/core/__tests__/opencode-session-config.test.ts`

**Interfaces:**
- Consumes: Tasks 2-4 functions, `MAX_ENV_SIZE`, `writeConfigToTempFile`.
- Produces:
  - `export function applyOpenCodeSessionConfig(env: NodeJS.ProcessEnv, generated: Record<string, unknown> | undefined, opts: { agentTag: 'opencode' | 'codemie-code'; silent: boolean; cwd?: string }): void` — mutates `env`. `generated` undefined (no base URL) supplies only `experimental`.
  - `export function readEffectiveOpenCodeConfig(env: NodeJS.ProcessEnv): Record<string, unknown>` — JSONC-parses the `OPENCODE_CONFIG` file overlaid by inline `OPENCODE_CONFIG_CONTENT` (inline `experimental` replaces whole).

Behavior: user inline is the base; no temp file: generated keys merged over it (CodeMie wins; `plugin` arrays concatenated, deduplicated by exact string); temp file (serialized merged size > `MAX_ENV_SIZE`): file gets generated keys only, inline keeps user non-`experimental` keys plus the resolved `experimental`; user's inline wins conflicts; `OPENCODE_CONFIG` set to the temp file. Reads user config via Task 3 (before overwriting env), calls `emitNotices`.

Test-first: yes — tests: no generated config -> inline is `{experimental:{subagent_depth:2}}`; user inline merged not replaced; large generated config -> file contains no user inline keys (assert secret string absent), inline contains `experimental` and user keys, file mode 0600; threshold computed post-merge (just under/over 32 KB); project `experimental` present + large config still inline `experimental`; applying twice on the same env yields identical JSON and one hooks-plugin URL; reader returns file overlaid by inline and tolerates JSONC.

- [ ] Step 1: Write failing tests; run, expect FAIL.
- [ ] Step 2: Implement; run the file, expect PASS.

### Task 6: Wire `OpenCodePlugin.beforeRun` (covers `opencode-acp`)

**Files:**
- Modify: `src/agents/plugins/opencode/opencode.plugin.ts:341-353` (call before the no-base-URL/invalid-URL early returns, with `generated` undefined there) and `:464-485` (replace the tail split with `applyOpenCodeSessionConfig(env, openCodeConfig, ...)`; pass `silent` from the plugin's `silentMode`).
- Test: `src/agents/plugins/opencode/__tests__/opencode-session-depth.test.ts` (new)

Test-first: yes — drive `beforeRun` for `opencode` and `opencode-acp` metadata: (a) with base URL -> inline `experimental.subagent_depth === 2`; (b) without `CODEMIE_BASE_URL` -> still 2 and user-exported inline merged; (c) oversized generated config -> `OPENCODE_CONFIG` file set and inline still carries `experimental`; (d) depth 1 for ACP -> nothing written to stdout; (e) hooks plugin listed once on a second `beforeRun`.

- [ ] Step 1: Write failing tests; run, expect FAIL.
- [ ] Step 2: Edit the plugin; remove its now-unused `MAX_ENV_SIZE`/`writeConfigToTempFile` imports. Run new test plus `opencode-acp.plugin.test.ts` and `src/agents/core/__tests__/BaseAgentAdapter.test.ts`, expect PASS.

### Task 7: Wire `CodeMieCodePlugin.beforeRun`

**Files:**
- Modify: `src/agents/plugins/codemie-code.plugin.ts:262-273` (call before the base-URL early returns) and `:369-384` (replace the tail split). `buildOpenCodeConfig` stays untouched.
- Test: `src/agents/plugins/__tests__/codemie-code-session-depth.test.ts` (new)

Test-first: yes — built-in agent: depth 2 inline with base URL; without base URL still 2 plus merged user inline; large config -> temp file and inline `experimental`; user `experimental` with depth 4 retained; malformed project `opencode.json` -> no throw, stderr notice, depth 2. Existing `codemie-code-plugin.test.ts` and `codemie-code-reasoning.test.ts` keep passing.

- [ ] Step 1: Write failing tests; run, expect FAIL.
- [ ] Step 2: Edit the plugin; run new and existing codemie-code tests, expect PASS.

### Task 8: `print-config.ts` uses the reader; dry-run checks

**Files:**
- Modify: `src/agents/core/print-config.ts:9-19`
- Test: `src/agents/core/__tests__/print-config.test.ts` (extend)

Behavior: still throws the existing no-base-URL error when `CODEMIE_BASE_URL` is missing/invalid (check the URL, not channel presence); otherwise returns `readEffectiveOpenCodeConfig(env)`. Verify dry-run redaction in `src/agents/core/BaseAgentAdapter.ts` (~L814-817) covers arbitrary user inline keys; extend redaction if not.

Test-first: yes — no base URL with only inline `experimental` present still throws; file + inline both set -> combined view with inline `experimental` replacing whole; JSONC user inline parses; dry-run output with a notice is valid JSON on stdout and the notice is on stderr (AC 11); a user-supplied secret-like key is redacted in dry-run output.

- [ ] Step 1: Write failing tests; run, expect FAIL.
- [ ] Step 2: Implement; run `print-config.test.ts` and `BaseAgentAdapter.test.ts` (L811-877 temp-file assertions may need updating for the new inline `experimental` alongside the file), expect PASS.

### Task 9: Docs

**Files:**
- Modify: `.ai-run/guides/integration/external-integrations.md:130-138`, `docs/AGENTS.md` (~L416, ~L449)

Test-first: no — documentation only; no failing test applies.

- [ ] Step 1: Replace the stale `opencode.plugin.ts:215-260` references with the owner module, document the always-inline `experimental`, the temp-file split, layer order/mode as recorded in `gate0-findings.md`, stderr notices, and the follow-up to unify `buildOpenCodeConfig`.

---

## Self-review notes

- negative-constraints: honored — no file writes to user config (Task 3 read-only); no placeholder resolution (Task 4 treats as invalid); no union of blocks (Task 4 `replace` mode; `merge` is a Gate 0-driven alternative, not a violation); notices never stdout (Task 4/6/8); `buildOpenCodeConfig` not restructured (Task 7); no OpenCode 1.x, system-level config, or SDLC plugin changes; user inline secrets kept out of the temp file (Task 5).
- Spec plan_notes: file-read guards (Task 3), placeholder test (Task 4), follow-up owner noted in docs (Task 9).
