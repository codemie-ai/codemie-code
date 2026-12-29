# Technical Research

**Task**: prompt-grammar slash command analytics claude-code-otlp
**Generated**: 2026-12-15
**Research path**: filesystem

---

## 1. Original Context

task_context (verbatim ticket EPMCDME-19111, Bug, repo codemie-code):

Summary: [CLI Analytics][prompt reduction] With claude -p, a prompt that starts with a one-part path is read as a command, so the folder name is sent

Precondition: codemie-code main cabe67b2 (0.17.8, includes PR #898); Claude Code 2.1.345 with the CodeMie hooks connected, against a stub model; prompt reduction on for the project. Found while testing EPMCDME-17748 (case R-07, AC16).

Description: For Claude Code, any first word of the form /word counts as a command, without a check that such a command exists. When the prompt really starts with a folder at the root, the folder name is kept in prompt_body and command_name. Folder names can name a client or a project.

Steps to reproduce: 1. In a project with reduction on, run `claude -p "/acme-bank is full"`. 2. Look at the agent.prompt.submit event that is sent.

Actual result:
| Prompt | prompt_body | command_name |
| `/acme-bank is full` | `/acme-bank · Put acme-bank on the job` | `acme-bank` |
| `/tmp is full of acme files` | `/tmp · Let tmp run the show` | `tmp` |
Paths with more than one part are handled correctly: `/etc/hosts broken` and `/Users/acme/bank is empty` are sent as "Chatted with the agent".

Expected result: AC16: "A prompt that does not start with a command keeps no command name." Both prompts are sent as "Chatted with the agent", with an empty command_name.

Cause: resolveCommandFields (src/agents/core/prompt-grammar.ts:68) accepts any token that looks like a command name; its comment says it does not check that the command exists. The Copilot CLI code already covers this: extractSlashCommand in the same file treats an unknown typed token as a path (known built-ins list, namespaced with ':', or rewritten by Copilot). The unit test for `/tmp is full` passes an empty command name, so it does not cover the Claude Code path.

Impact: Low. Only the first word leaves, only in non-interactive runs (claude -p). Interactive Claude Code answers "Unknown command" and does not submit.

Research focus: (1) every caller of resolveCommandFields (claude-code-otlp.plugin.ts:790 onUserPromptSubmit, analytics-reduction.ts:116 reducePromptUnsafe, anything else incl. other agents/plugins/transcript readers); (2) what signal exists at hook time to tell a real Claude Code command/skill from a path: builtin command list, user/project commands and skills on disk (~/.claude/commands, .claude/commands, .claude/skills, plugin skills), agent.skill.dispatch events, anything in the UserPromptSubmit hook payload; (3) whether existing tests/fixtures pin the current behaviour (command-fields.test.ts, reduction tests, claude-code-otlp tests); (4) how a one-part path like /tmp could be distinguished (e.g. existence at filesystem root) and the privacy trade-off of false negatives vs false positives; (5) docs mentioning the behaviour (docs/, ARCHITECTURE-OTLP-PLUGIN.md, CHANGELOG-like places).

---

## 2. Codebase Findings

### Existing Implementations

**Purpose A: decide whether the first `/word` of a Claude Code prompt is a command (`command_name`).**
- `src/agents/core/prompt-grammar.ts:58-75` `COMMAND_TOKEN_RE` + `resolveCommandFields(prompt)`: prompt must start (after `trimStart`) with `/`; token = text up to first whitespace; kept when it matches `^[A-Za-z0-9][A-Za-z0-9_.:-]*$`. Rules: no existence check; `/usr/bin/node` yields '' only because the token contains `/`; `/v1.2`, `/1`, `/tmp`, `/acme-bank` all pass. Doc comment (`:60-67`) states "Syntactic heuristic only" and that built-ins "never reach `UserPromptSubmit`". Daemon-safe leaf: header says "no imports, no I/O".
- `src/agents/plugins/claude-code-otlp/event-fields/command-fields.ts:1` re-export only.
- Callers of `resolveCommandFields` (complete grep of `src tests docs bin scripts`):
  - `claude-code-otlp.plugin.ts:790` `onUserPromptSubmit`: runs on `typed = stripInjectedContext(prompt)`; stamps `command_name` on the forwarded UserPromptSubmit payload (`agent.prompt.submit`). The stamped value overrides a same-named key in the hook payload (test `:1818`).
  - `analytics-reduction.ts:116` `reducePromptUnsafe`: only when `opts.commandName === undefined`.
  - Nothing else (no transcript reader, no other plugin) calls it directly.
- Callers of `reducePrompt` and what they pass for `commandName` (decides whether `resolveCommandFields` is re-run):
  - `claude-code-otlp.plugin.ts:374-386` `reducePromptBody`: passes the stamped `command_name` when it is a string (it always is on a UserPromptSubmit), `undefined` otherwise. So the reduced `prompt_body` follows `command_name`; fixing the stamp fixes both fields.
  - `OtlpAgentAdapter.ts:613-621` base default: `''` when absent. `copilot-chat-otlp.plugin.ts:133` and `telemetry/runtime/cowork/cowork-events.ts:415`: always `''` (no command read).
  - `cli/commands/analytics/report/redact.ts:65` `reduceSession`: `reducePrompt(title, { sessionId })` with NO `commandName`, so it re-parses with `resolveCommandFields`. `title` is the session title in the local report/sync (any agent). A title starting `/tmp ...` gets the same `/tmp · Let tmp run the show` treatment. Test `redact.test.ts:8,18` pins `/review-pr !456 check auth`.
- Command phrase generation: `analytics-reduction.ts:63-101` (`CHATTED_PHRASE`, `COMMAND_PHRASES`, `promptPhrase`) keyed off the command string; empty command gives `Chatted with the agent`.
- `command_name` on the wire: `hook-event-keep-list.ts:41` keeps it as-is (raw, unreduced; reduction does not mask it). With reduction off, the same value is sent and so is the whole prompt (up to 200 chars).

**Purpose B: the product's other way of telling a real command from a path.**
- Copilot CLI: `prompt-grammar.ts:100-143` `extractSlashCommand` + `KNOWN_SLASH_COMMANDS` (`:106`, 31 built-ins, case-insensitive): a typed token counts only if Copilot rewrote the message (`SLASH_INSTRUCTION_RE`, `FLEET_*`), is namespaced (`:`), or is on the list. Tests `copilot-cli/__tests__/copilot-cli.slash-command.test.ts:26-27`, `copilot-cli-otlp.tool-metrics.test.ts:203-205`. Copilot's own `typed` regex `TYPED_SLASH_RE` (`:104`) is stricter (letter-led, `[:.]` segments) than `COMMAND_TOKEN_RE`.
- Kimi: private `kimi.metrics-processor.ts:422` `extractSlashCommand` (own logic, not shared; not read).

**Purpose C: signals that exist at hook time for "this was a real Claude Code command".**
- `UserPromptExpansion` hook (`claude-code-otlp.plugin.ts:97,409,621-638`; connector subscribes at `cli/commands/proxy/connectors/claude-code-otlp.ts:177`): Claude Code fires it only when a typed command expands. Payload type (`claude-agent-sdk-hooks.d.ts:693-700`): `expansion_type: 'slash_command'|'mcp_prompt'`, `command_name`, `command_args`, `command_source?` (test fixture value `'plugin'`), `prompt`. Forwarded as `agent.skill.dispatch` (`command_name`, `skill_name`, `prompt_id`, `command_source`; `mcp_prompt` dropped). Documented `ARCHITECTURE-OTLP-PLUGIN.md:275`. Real emission confirmed for Desktop in `docs/superpowers/tasks/2026-10-29-epmcdme-16352-16391/evidence.md:34` (`/forkme`, same `prompt_id` as the native fork start).
- `prompt_id` is on `BaseHookInput` (`d.ts:148`, optional, "absent until the first user input"), so a UserPromptExpansion and a UserPromptSubmit of one prompt can share it. Nothing in the repo correlates the two events today; `onUserPromptSubmit` does not read `prompt_id`. Whether Expansion fires before or after Submit for the same prompt, and whether it fires under `-p`: not established in the repo (see Section 4 of Task Statements).
- `UserPromptSubmitHookInput` (`d.ts:711-718`): `prompt`, `source?: 'user'|'sdk'|'system'|...` (`sdk` = `-p`/Agent SDK per its doc comment), `session_title?`. The plugin does not read `source` or `session_title` on this event (the only `hookInput.source` uses are SessionStart, `:498,671`). No field says whether the typed command exists.
- On-disk scans of what exists (all outside the hook path, none checks a prompt): `utils/extensions-scan.ts:110-166` (`getExtensionsScanSummary`: names of `commands/`, `skills/` per project and global scope, per agent config, used for session metrics `command_names`, `metrics-api-client.ts:521`); `session-env-fields.ts:107-115` reads `~/.claude/plugins/installed_plugins.json` (plugin keys + versions only); `plugins/loaders/skills-loader.ts` (CodeMie plugin loader, not Claude's). Names of Claude built-ins: no list exists for Claude (only Copilot's `KNOWN_SLASH_COMMANDS`).
- Filesystem-root check: nothing in the repo tests a prompt token against `/`. `docs/.../2026-11-24-epmcdme-17748-prompt-reduction/technical-analysis.md:45` records that the `/usr/bin/node` rejection is an accident of the regex.

**Other touched code**: `src/agents/core/OtlpAgentAdapter.ts:613-629` (`buildEvent` calls `reducePromptBody` only when `ctx.reduced`).

### Decisions Already in the Code

- Claude command detection is syntactic and existence-blind: `prompt-grammar.ts:60-67` (alternative used for Copilot: allow-list + namespace + rewrite signal; reason recorded for Copilot at `docs/superpowers/plans/2026-10-28-epmcdme-16457-copilot-cli-session-analytics-plan.md:354` "a typed path (e.g. `/tmp is full`) could be mislabeled"; reason for Claude's looser rule: none found beyond "built-ins never reach the hook").
- "Adapter reports `''` = no command; absent = parse it yourself": `analytics-reduction.ts:114-116`, documented `ARCHITECTURE-OTLP-PLUGIN.md:433`. Unit test pins it (`analytics-reduction.test.ts:250-253`). The Claude adapter is the one adapter whose value comes from the same parser.
- `agent.skill.dispatch` (UserPromptExpansion) is declared the authoritative signal for skill-backed commands (`prompt-grammar.ts:66`, `ARCHITECTURE-OTLP-PLUGIN.md:225`), while `command_name` on `agent.prompt.submit` is the heuristic.
- `resolveCommandFields` is a pure, synchronous, import-free function in a "daemon-safe leaf" file, and `command-fields.ts` is documented as "Pure, no I/O, never mocked in tests" (`ARCHITECTURE-OTLP-PLUGIN.md:225`). `onUserPromptSubmit` (async, hook process) already does I/O elsewhere (`markReopenedActive`, auth gate).
- Hooks run as separate processes per event; per-session state shared between hook calls lives in the spool/status files (`openSessionEnvCheckPass`, `markReopenedActive`). No per-prompt state exists for correlating Expansion with Submit.
- Wire contract: `command_name` is `''` (string) when there is none, never absent, on `agent.prompt.submit` (tests `claude-code-otlp.plugin.test.ts:1805,1815,1827`).

### Task Statements Checked Against the Code

- "resolveCommandFields (prompt-grammar.ts:68) accepts any token that looks like a command name; comment says it does not check existence": holds (`prompt-grammar.ts:58-75`).
- "`/tmp is full of acme files` -> `/tmp · Let tmp run the show`, command_name `tmp`": holds by code path (`:790` stamp, then `:382-385` reduce with that command, `analytics-reduction.ts:117,139-141`); phrase wording matches `COMMAND_PHRASES[2]`. Not run end to end.
- "`/etc/hosts broken`, `/Users/acme/bank is empty` are handled correctly": holds, via the `/` in the token failing `COMMAND_TOKEN_RE`; test `command-fields.test.ts:18` pins `/Users/foo/bar`. This is a regex side effect, not a path check.
- "The Copilot CLI code already covers this ... known built-ins list, namespaced with ':', or rewritten by Copilot": holds (`prompt-grammar.ts:119-141`).
- "The unit test for `/tmp is full` passes an empty command name, so it does not cover the Claude Code path": holds (`analytics-reduction.test.ts:251`). No Claude plugin test sends a one-part path (closest: `/Users/foo/bar` at `claude-code-otlp.plugin.test.ts:1802`, and the `/sdlc-factory:...` case inside a paste block at `:1865`).
- "Interactive Claude Code answers 'Unknown command' and does not submit": unverified (outside the repo; nothing in `d.ts` or docs confirms it; the d.ts doc comment for `source` describes `sdk` as the `-p` path).
- "Only the first word leaves": holds for the reduced `prompt_body`; `command_name` is also kept raw on the wire (`hook-event-keep-list.ts:41`).
- "Impact: only in non-interactive runs": partly contradicted. `command_name` stamping is not gated on `-p`, and a second path exists: `reduceSession` title (`redact.ts:65`) re-parses a title with the same function, for any agent whose session title starts with `/word`. Also holds for any interactive prompt that reaches the hook as `/word ...` (the repo does not show whether Claude Code suppresses it).
- Expected "AC16: a prompt that does not start with a command keeps no command name": spec at `docs/superpowers/tasks/2026-11-24-epmcdme-17748-prompt-reduction/spec.md:63`; its AC16 evidence in that analysis only covered `/usr/bin/node` mid-sentence.
- "Real command" fixtures in tests (`/simplify`, `/Review`, `/sdlc-factory:sdlc-standard`, `/review-pr`, `/superpowers:brainstorming`) keep a command name: any approach that changes which one-part tokens count must keep these or change these tests.

### Consumers of Changed Contracts

Contract: the value of `command_name` on `agent.prompt.submit` and the command read by `reducePrompt` (and, if changed, the signature/purity of `resolveCommandFields`).
- `claude-code-otlp.plugin.ts:790` (stamp) and `:381-385` (reduced body from the stamp).
- `analytics-reduction.ts:116` fallback; callers that rely on it: `redact.ts:65` (title), `analytics-reduction.test.ts:255` (`/review-pr !456 secret` without option), `redact.test.ts:8-18`.
- Wire consumers: `hook-event-keep-list.ts:41` (kept raw), `otlp-reader.ts:49` (native OTLP attribute `command_name`, separate source), `OtlpAgentAdapter.test.ts:1543`, `otlp-json-reduction.test.ts:52`. The backend's use of `agent.prompt.submit.command_name` is outside this repository (unverified).
- `skill_name`/`command_name` on `agent.skill.dispatch` (`claude-code-otlp.plugin.ts:633-635`) come from Claude's own expansion payload, not from `resolveCommandFields`; unaffected by a change to the parser.
- Copilot paths use `extractSlashCommand`, not `resolveCommandFields`; Copilot Chat and Cowork pass `''`. Unaffected.
- Existing tests that pin current behaviour: `command-fields.test.ts` (4 positive cases, 8 negative incl. `/Users/foo/bar`; none is a one-part path), `claude-code-otlp.plugin.test.ts:1760-1771,1801-1808,1923-1931` (command names `sdlc-factory:sdlc-standard`, `simplify`; no one-part-path case), `analytics-reduction.test.ts:121,251-256,289`, `redact.test.ts:18`, `docs/PROXY-AND-ANALYTICS.md:147` examples.

### Architecture and Layers Affected

- Shared grammar leaf (`src/agents/core/prompt-grammar.ts`), reduction core (`analytics-reduction.ts`), Claude hook adapter (`claude-code-otlp.plugin.ts` `evaluate` -> `onUserPromptSubmit` and `reducePromptBody`), local report redaction (`cli/commands/analytics/report/redact.ts`).

### Integration Points

- Hook process -> spool -> proxy daemon forwarder -> analytics API. The reduced `prompt_body` and `command_name` are built in the hook process (`OtlpAgentAdapter.buildEvent`); the daemon does not re-derive them.
- Claude Code hook payloads (`UserPromptSubmit`, `UserPromptExpansion`) via `claude-agent-sdk-hooks.d.ts` (vendored typings).

### Patterns and Conventions

- One `ForwardDecision` handler per event (`ARCHITECTURE-OTLP-PLUGIN.md` OTel section of AGENTS.md); agent-owned fields are resolved at hook time inside `processOtlpEvent`/`evaluate()`, never via a daemon callback.
- Pure resolvers under `event-fields/`, tested without mocks; shared grammar goes in `prompt-grammar.ts` with the old module re-exporting (`plan.md:55` of the 17748 task).
- Imports use `@/` alias and `.js` extension; no `any`.

---

## 3. Documentation Findings

### Guides and Architecture Docs
- `.ai-run/guides/` exists (architecture, development, standards, testing, security, integration, usage); not read in detail: this task's facts are in source and `docs/`. Relevant docs: `docs/ARCHITECTURE-OTLP-PLUGIN.md:225` (command-fields description: "syntactic heuristic, built-ins never reach the hook; `agent.skill.dispatch` stays authoritative"), `:275` (UserPromptExpansion), `:433` (reducePrompt contract incl. the `commandName: ''` rule), `docs/PROXY-AND-ANALYTICS.md:143-160` (user-facing reduction table: "A prompt starting with a command", "Look-alikes are not kept: `/usr/bin/node` ... are not read as a command", i.e. asserts the behaviour the ticket says fails for one-part paths).
- `docs/ANALYTICS-REPORT.md:403` (report title reduction).

### Architectural Decisions
- 17748 task artifacts: `docs/superpowers/tasks/2026-11-24-epmcdme-17748-prompt-reduction/{story,spec,technical-analysis,plan}.md` (AC16 at `story.md:58`, `spec.md:63`).
- Copilot precedent: `docs/superpowers/plans/2026-10-28-epmcdme-16457-copilot-cli-session-analytics-plan.md:354`.
- `CHANGELOG.md` has an `[Unreleased]` section (`### Changed`, `### Fixed`); the 17748 feature is not described there by that name (grep for `17748`/"prompt reduction" returned nothing).

### Derived Conventions
- Bug fixes in this repo add a CHANGELOG `### Fixed` line under `[Unreleased]`, and update the matching `docs/` paragraph when a documented rule changes.

---

## 4. Testing Landscape

### Existing Coverage
- `claude-code-otlp/__tests__/command-fields.test.ts`: unit grammar (see Consumers).
- `claude-code-otlp/__tests__/claude-code-otlp.plugin.test.ts`: `describe` at `:1740+` (`UserPromptSubmit` stamping, pasted-content, injected context), `:1367+` (UserPromptExpansion -> `agent.skill.dispatch`), `:2061+` (reduction on, `prompt_body`; `:2098` only asserts `prompt_body: ''`).
- `core/__tests__/analytics-reduction.test.ts:248-262` (commandName option), `reduction-decision.test.ts`, `OtlpAgentAdapter.test.ts`.
- `cli/commands/analytics/report/__tests__/redact.test.ts` (title).
- Copilot: `copilot-cli.slash-command.test.ts`, `copilot-cli-otlp.tool-metrics.test.ts:193-205`.

### Testing Framework and Patterns
- Vitest; hook tests build a JSON string and call `plugin.processOtlpEvent(raw, { policy, ensureOtlpProxy, forwardOtlpEventsToSpool })`, reading `forwardedEvents()` (`:1740-1750`); module mocks via `vi.mock`; grammar tests are table-driven `it.each`.

### Coverage Gaps
- No test sends a one-part path (`/tmp`, `/acme-bank`) through `onUserPromptSubmit` or through reduction on the Claude path.
- No test correlates `UserPromptExpansion` with `UserPromptSubmit`; no test of `source: 'sdk'` handling.
- No `redact.ts` test for a title beginning with a path.
- AGENTS.md: tests only on explicit user request.

---

## 5. Configuration and Environment

### Environment Variables
- `CLAUDE_CODE_ENTRYPOINT` is stamped as `entrypoint` (`claude-code-otlp.plugin.ts:368`); not used for command logic. `CLAUDE_PROJECT_DIR` is used by `decideReduction()` only.

### Configuration Files
- Reduction on/off: global setting and project `.codemie` config (`decideReduction`, `analytics-reduction-setting.ts`); `command_name` itself has no config.
- Claude hook subscription list: `cli/commands/proxy/connectors/claude-code-otlp.ts:177` (includes `UserPromptExpansion`; users connected earlier may not have it subscribed, unverified).

### Feature Flags and Deployment Concerns
- None for this behaviour. Hook payload shape follows Claude Code; vendored typings at `claude-agent-sdk-hooks.d.ts`.

---

## 6. Risk Indicators

- `command_name` and `prompt_body` leak the first path word of a root-level folder: `prompt-grammar.ts:68-75` -> `claude-code-otlp.plugin.ts:790` -> `:381-385` -> `analytics-reduction.ts:116-141`. `command_name` is kept raw on the wire (`hook-event-keep-list.ts:41`) in addition to the reduced body.
- A second path with the same parse exists outside the ticket's scope: report/sync `title` (`redact.ts:65`, no `commandName`), for every agent.
- Existing mechanism kept in place by the ticket's framing: the Claude-side syntactic heuristic and its documented rule ("built-ins never reach the hook; `agent.skill.dispatch` authoritative") with consumers listed under Consumers of Changed Contracts; the ticket cites Copilot's allow-list as the precedent, whose list is Copilot-specific (31 names) and has no Claude equivalent in the repo.
- No signal in the `UserPromptSubmit` payload says a command exists; the only existence signals are `UserPromptExpansion` (separate hook invocation, correlation by `prompt_id` unproven in repo, ordering and `-p` behaviour unverified) and on-disk command/skill/plugin directories (sources vary: user, project, plugin cache, MCP prompts, CodeMie-synced skills in `.claude/skills/`).
- `resolveCommandFields` is pure/sync and documented "no I/O, never mocked"; `command-fields.ts` re-export and the `OtlpAgentAdapter`/daemon-safety header rule apply. Speculative: an approach that reads the filesystem or hook state changes that contract and needs async or injected inputs, and a changed signature touches both callers plus `redact.ts`.
- Speculative: false negatives (a real one-part command not recognized) drop `command_name` for e.g. `/simplify`, `/review`, plugin commands without `:`, and change Chatted-phrase vs command phrase in the reduced body; false positives (a folder name kept) leak a client/project name. The two failure directions have different data-quality and privacy consequences; test fixtures `/simplify`, `/Review` and `/review-pr` fail if the recognizer is allow-list only.
- Speculative: a `/` existence check is machine-dependent (the hook runs on the user's machine; `/tmp`, `/etc`, `/usr` exist on most hosts, `/acme-bank` usually does not exist at root, so a check at root would not catch it, and the ticket's first example is exactly this case); Windows and containers differ.
- Docs claim look-alikes are not kept (`PROXY-AND-ANALYTICS.md:~160`); the docs would need to track whatever rule results.
- Test coverage: Claude path has no one-part-path test; the only guard is the Copilot test and a reducePrompt test that bypasses the Claude path.

---

## 7. Summary for Complexity Assessment

The defect sits in one pure function (`resolveCommandFields`, `prompt-grammar.ts:68`) with exactly two call sites in code: the Claude hook stamp (`claude-code-otlp.plugin.ts:790`) and the reduction fallback (`analytics-reduction.ts:116`, reached from the Claude path only through the stamp, and from `redact.ts:65` for report titles with no command value). Layers touched: shared grammar leaf, Claude hook adapter, report redaction; file surface for a fix inside the grammar is 1-3 source files plus tests/docs/CHANGELOG.

The hard part is the signal, not the code. The `UserPromptSubmit` payload carries no command-existence information. The repository has one comparable mechanism (Copilot allow-list/namespace/rewrite in the same file) with no Claude counterpart, one product signal for real commands (`UserPromptExpansion` -> `agent.skill.dispatch`, which carries `prompt_id` and `command_source` but is a separate hook invocation never correlated with Submit today), and name scans of commands/skills directories used for session metrics only. Ordering and `-p` behaviour of `UserPromptExpansion` are not documented in the repo and are unverified. The current function is pure, sync and documented I/O-free, so the option space (list, namespace rule, event correlation, disk check) differs in whether it changes that contract.

Test posture: grammar and reduction have table-driven unit tests and plugin tests with a stable harness; none covers a one-part path on the Claude path, so new cases are additive, but several existing positive fixtures (`/simplify`, `/Review`, `/review-pr`) constrain the rule. Key risks: privacy (folder names), false negatives on real commands, a second leak via report titles, and doc/CHANGELOG claims.

---

## 8. External References

None named by the task. (Claude Code 2.1.345 behaviour for `claude -p` and "Unknown command" in interactive mode is stated in the ticket and is not confirmable from the repository; Claude Code's hook-ordering documentation was not in reach.)
