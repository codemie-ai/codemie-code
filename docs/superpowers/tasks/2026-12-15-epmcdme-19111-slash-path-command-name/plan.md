# EPMCDME-19111 Slash-path command_name Implementation Plan

**Goal:** `/acme-bank is full` and `/tmp is full of acme files` reach the analytics as "Chatted with the agent" with an empty `command_name`; a real command (`/simplify hello`) keeps its name.

**Approach:** `UserPromptExpansion` fires only for a real command, before `UserPromptSubmit`, and both carry the same `prompt_id`. They are separate hook processes, so the expansion hook leaves a tiny marker file and the submit hook consumes it. No marker (or an unreadable one) means `command_name: ''`, stamped explicitly so `reducePrompt` does not re-derive it (`analytics-reduction.ts:114-116`, `commandName: ''` = "looked, found none").

Commit per task using the repository's existing convention. Follow AGENTS.md: ES modules, `.js` import extensions, `@/` alias, no `any`, explicit export return types, `logger.debug` only, `getCodemiePath()` for paths.

## Acceptance criteria

- `claude -p "/acme-bank is full"` and `"/tmp is full of acme files"` with reduction on: `agent.prompt.submit` has `command_name: ''` and `prompt_body` is `Chatted with the agent` (no folder name in either).
- `/simplify hello` (a real command, `UserPromptExpansion` fired first) keeps `command_name: 'simplify'` and the command phrase in `prompt_body`.
- A missing, expired or unreadable marker gives an empty `command_name` (fail closed).
- A marker holds no prompt text, is consumed on read, and expires after a short TTL.
- `resolveCommandFields` stays pure and sync; `agent.skill.dispatch` is unchanged.
- Docs and `CHANGELOG.md` `[Unreleased]` `### Fixed` describe the rule.

## Scope notes

- Out of scope: `cli/commands/analytics/report/redact.ts:65` (`reducePrompt(title)`, any agent, no command signal available there). A report title starting `/tmp ...` still reads as a command; recorded in the CHANGELOG-adjacent docs note (Task 3) and left as a follow-up.
- Namespaced `/plugin:cmd` follows the marker-only rule, no syntactic exception.
- Copilot CLI (`extractSlashCommand`), Copilot Chat and Cowork are untouched.

## Task 1: Command-expansion marker store

**Files:**
- Create: `src/agents/plugins/claude-code-otlp/command-marker.ts`
- Create: `src/agents/plugins/claude-code-otlp/__tests__/command-marker.test.ts`

**Test-first:** yes — `consumeCommandExpansion(session, prompt)` returns `false` before any `recordCommandExpansion`, `true` exactly once after it (second call `false`), `false` for an id outside `[A-Za-z0-9_-]{1,128}` or an `undefined` prompt id, `false` for a marker older than the TTL (backdate with `utimes`), and a record sweeps expired markers of other prompts. `CODEMIE_HOME` points at a temp dir per test, as in `transcript/__tests__/orchestrator.test.ts:154`.

- [ ] Add two exported async functions; both never throw (catch, `logger.debug` with `sanitizeLogArgs`, and consume returns `false`):

```ts
export const COMMAND_MARKER_TTL_MS = 10 * 60 * 1000;
export async function recordCommandExpansion(sessionId: string, promptId: string | undefined): Promise<void>;
export async function consumeCommandExpansion(sessionId: string, promptId: string | undefined): Promise<boolean>;
```

- [ ] Layout: one empty file `getCodemiePath('analytics', 'state', 'command-markers', `${sessionId}.${promptId}`)`. Validate both ids against the regex before building the path (path-traversal guard). The file holds nothing, so no prompt text and no command name is stored.
- [ ] `record`: `mkdir -p`, write the empty file, then best-effort remove files in the directory whose mtime is older than the TTL.
- [ ] `consume`: `stat` the file, `false` if missing or older than the TTL (and delete it); otherwise `unlink` and return `true` only if the unlink succeeded.

## Task 2: Wire the marker into the Claude hooks

**Files:**
- Modify: `src/agents/plugins/claude-code-otlp/claude-code-otlp.plugin.ts:621` (`onUserPromptExpansion`), `:770-798` (`onUserPromptSubmit`), import at `:79`
- Modify: `src/agents/plugins/claude-code-otlp/__tests__/claude-code-otlp.plugin.test.ts` (describes at `:1367`, `:1740+`, `:2061+`)

**Test-first:** yes — through `plugin.processOtlpEvent`: (a) `UserPromptSubmit` `/acme-bank is full` and `/tmp is full of acme files` with no marker forward `command_name: ''`, and with reduction on `prompt_body` is `Chatted with the agent`; (b) a `UserPromptExpansion` (`slash_command`, `prompt_id: p1`) followed by a `UserPromptSubmit` `/simplify hello` with `prompt_id: p1` forwards `command_name: 'simplify'`; (c) the same Submit replayed finds the marker consumed and gives `''`; (d) a Submit whose `prompt_id` differs, or has none, gives `''`; (e) an `mcp_prompt` expansion records no marker.

- [ ] `onUserPromptExpansion`: for `expansion_type === 'slash_command'` only, `await recordCommandExpansion(hookInput.session_id, hookInput.prompt_id)` before building the unchanged `agent.skill.dispatch` payload (the early return for other types stays as is).
- [ ] `onUserPromptSubmit`: in the `authResult.ok` branch compute `const isCommand = await consumeCommandExpansion(hookInput.session_id, hookInput.prompt_id);` and replace `...resolveCommandFields(typed)` at `:790` with `command_name: isCommand ? resolveCommandFields(typed).command_name : ''`. Always a string, so `reducePromptBody` (`:381-385`) passes it on and never falls back to the syntactic parse.
- [ ] Existing tests that expect a command name from the typed text alone (`:1760-1771` `sdlc-factory:sdlc-standard`, `:1923-1931` `simplify`, the reduction case near `:2083`) must first record a marker for their `prompt_id`; the module is not mocked in this file, so use a temp `CODEMIE_HOME`.

## Task 3: Docs, grammar comment, CHANGELOG

**Files:**
- Modify: `src/agents/core/prompt-grammar.ts:60-67` (comment only: the function stays syntactic; a command counts only once the Claude hook has seen `UserPromptExpansion`, and the leaf does no I/O)
- Modify: `docs/PROXY-AND-ANALYTICS.md:~147-160` (a prompt counts as starting with a command only when Claude Code expanded it as one; `/tmp` or `/acme-bank` as a first word is sent as "Chatted with the agent"; add that report titles are not covered)
- Modify: `docs/ARCHITECTURE-OTLP-PLUGIN.md:~225` (command-fields rule: heuristic plus marker handoff via `command-marker.ts`, fail closed, `agent.skill.dispatch` still authoritative) and `:~433` (Claude adapter now reports `''` unless confirmed)
- Modify: `CHANGELOG.md` under `[Unreleased]` `### Fixed`: one line, "Claude Code prompts that start with a one-part path such as `/tmp` or `/acme-bank` are no longer sent with the folder name as `command_name` or in the reduced prompt; they are sent as 'Chatted with the agent', and a command counts only when Claude Code expanded it".

**Test-first:** no — comment, docs and changelog only; covered by Tasks 1 and 2.

## Negative-constraint pass

- "`resolveCommandFields` must stay pure/sync, no I/O in the grammar leaf": Task 1 holds the I/O in a separate Claude-plugin module; Task 2 only calls the function; Task 3 touches its comment.
- "Markers must not store prompt text; consume on read; expire": Task 1 (empty file, unlink on read, 10 min TTL, sweep on record).
- "Fail closed on missing or unreadable marker": Task 1 returns `false` on every error; Task 2 stamps `''`.
- "No hardcoded `~/.codemie`": Task 1 uses `getCodemiePath`.
- "Do not let reduction re-derive from the first word": Task 2 always stamps a string.
- "`redact.ts:65` out of scope": no task touches it; noted under Scope notes and in Task 3 docs.
- "Do not use `console.log`, `any`, placeholders": Task 1 uses `logger.debug`; stated in the header.
