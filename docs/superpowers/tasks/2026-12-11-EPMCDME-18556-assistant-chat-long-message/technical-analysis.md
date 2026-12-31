# Technical Research

**Task**: assistants chat message-file stdin skill
**Generated**: 2026-12-11
**Research path**: codegraph

---

## 1. Original Context

Jira EPMCDME-18556 (Bug), full text also at /tmp/EPMCDME-18556.txt:

Title: CLI: codemie assistants chat dies silently (exit 137) when the message is longer than ~960 characters.

Summary: On macOS machines with endpoint-security software (SentinelOne/Sophos), `codemie assistants chat "<assistant-id>" "<message>"` is killed at launch (SIGKILL, exit 137, nothing printed, no request reaches backend) when <message> is longer than ~960 chars. Any node/sh script launched with a single argument >= ~1KB is killed at exec; the same text split across two arguments (600+600) is not killed. CodeMie's only way to pass a message is a command-line argument. The codemie-jira-assistant skill (.claude/skills/codemie-jira-assistant/SKILL.md) tells callers to put the whole ticket in one message.

Impact: Creating Jira tickets through codemie-jira-assistant fails whenever ticket text > ~960 chars; silent failure makes callers think the assistant returned nothing; any other codemie command given one long argument fails the same way.

Workaround: put long text in a file and use `--file ./ticket.md` with a short message.

Proposed fix:
1. CLI: add a way to pass the message without the command line: a `--message-file <path>` option, or read from stdin when the message argument is a single hyphen (`-`).
2. Skill: change codemie-jira-assistant instructions to send long payloads via --message-file, stdin or --file (today says "put the full final payload in one message").
3. Optional: if the message argument is longer than ~900 chars, print a warning pointing to the new option.
4. Security policy: report false positive to security team (out of scope for code).

Comment: another engineer could not reproduce on EPAM M4 Pro with SentinelOne, node v26.15.0 (environment-dependent).

Notes from caller: repo is codemie-code (Node/TypeScript CLI). Find the `codemie assistants chat` command implementation, how it parses the message argument and --file, other commands/skills (skill generators emitting the `codemie assistants chat "<id>" "message"` template) that would need the same change, and existing tests.

---

## 2. Codebase Findings

### Existing Implementations

Purpose A: send one message to a registered assistant from a script/skill (single-message mode).
- `src/cli/commands/assistants/chat/index.ts:33` `createAssistantsChatCommand`: Commander command `chat` with `.argument('[assistant-id]')` (:38), `.argument('[message]')` (:39), options `-v/--verbose`, `--conversation-id <id>`, `--load-history` (default true), `-f/--file <path>` (repeatable, accumulates to string[], :43), `--jwt-token <token>`. Action passes `(assistantId, message, options)` to `chatWithAssistant` (:57); errors go through `createErrorContext`/`formatErrorForUser` then `process.exit(1)` (:58-62).
- `chat/index.ts:72` `chatWithAssistant`: loads config and registered assistants, authenticates, collects files (session detection via CODEMIE_AGENT / CODEMIE_SESSION_ID, then `--file` via `readFilesFromPaths`, :114). Mode switch at :119: `if (assistantId && message)` = single-message mode (`sendSingleMessage`, quiet); otherwise `promptAssistantSelection` + `interactiveChat`. Rules: the message is used as given, no trim, no file/stdin source, no length check. The only message validation is the interactive prompt (`MESSAGES.CHAT.VALIDATION_MESSAGE_EMPTY`, `constants.ts:48`).
- Consequence of :119 as it stands today: assistant-id given without a message falls to interactive mode (assistant-id is then ignored and an assistant picker is shown).
- `chat/types.ts:10` `ChatCommandOptions` has `verbose, conversationId, loadHistory, file, jwtToken`; no message-source field.
- `src/cli/commands/assistants/constants.ts:40-53` `MESSAGES.CHAT` holds option and argument description strings (`ARGUMENT_MESSAGE` at :43). The `--conversation-id`, `--load-history`, `--file` and `--jwt-token` descriptions are inline literals in `index.ts`, not in constants.
- `chat/claudeUploadsDetector.ts:250` `readFilesFromPaths`: resolves path, skips missing or non-file entries with a warning, enforces `MAX_FILE_SIZE_BYTES`, base64-encodes, detects mime type, returns `DetectedFile[]`. These go to the backend as uploads, not as message text. Rules: a missing file is skipped with a warning (`quiet: false`), not a failure.

Purpose B: read a long or non-argv payload from outside the command line.
- `src/cli/commands/hook.ts:155-163` reads all of stdin as UTF-8 via `process.stdin` events (`data` / `end` / `error`), used at :1697 for hook JSON. This is the only stdin reader found under `src/cli`.
- `src/cli/commands/shared/headless.ts:29` has a non-TTY stdin check (headless detection) for setup commands. It is a boolean, not a reader.
- `src/cli/commands/sdk/assistant-builder/commands.ts:91` `codemie sdk assistants chat <id> "<message>" --history <file>`: a sibling chat command whose message is also argv-only; only history comes from a file. Its docs: `src/agents/plugins/claude/plugin/skills/codemie-sdk/SKILL.md:120`, `.../examples/assistants.md:263-267`.
- No `--message-file` option or `-` stdin convention exists anywhere found (searched: `message-file`, `stdin`, `isTTY` in `src/cli`).

Purpose C: tell callers (skills, agents) how to invoke `assistants chat`. Text emitted or stored:
- Generators (each emits the command template; `"message"` is a quoted argv): `src/cli/commands/assistants/setup/generators/claude-skill-generator.ts:58,67-85`; `claude-agent-generator.ts:56,65-83`; `assistant-skill-dir-generator.ts:63,70-76`; `codex-skill-generator.ts:48,55-61`. All four carry the rule "For state-changing operations (create / update / delete) put the full final payload in one message" (`:48/:56/:58/:63`, a numbered instruction 3).
- Checked-in skill files (static copies of the template): `.claude/skills/codemie-jira-assistant/SKILL.md:22-41`, `.claude/skills/codemie-onboarding/SKILL.md:24-43`, `.claude/skills/sonarqube-mcp-analyzer/SKILL.md:22-41`.
- User-facing text: `README.md:449`; `src/utils/tips.json:797-818` (three tips showing `assistants chat` with a quoted message and `-f`).
- Other docs mentioning the command: `docs/superpowers/tasks/2026-06-18-assistant-skill-generators-conversation-id/` (earlier change to these four generators), `.ai-run/guides/project.md`.

Other touched code: `src/cli/commands/assistants/index.ts` registers `createAssistantsChatCommand` (4 callers per index). `src/cli/commands/assistants/chat/historyPersister.ts:5` mentions the command in a comment and `appendConversationTurn` stores the message text.

### Decisions Already in the Code

- Message is a positional `[message]` argument, interactive mode is the fallback when it is absent (`chat/index.ts:39,119`). Alternative: none found; reason: none found.
- Large content already has a non-argv channel: `--file` uploads, treated as attachments with a size cap (`claudeUploadsDetector.ts:292`) rather than as message text. This is the workaround in the ticket.
- Convention for stdin: the one existing reader is hand-rolled with `process.stdin` events (`hook.ts:155`). No shared helper in `src/utils` surfaced.
- Convention for option text: `MESSAGES` constants in `assistants/constants.ts` for arguments and shared strings; options in `chat/index.ts` mostly inline.
- Convention for errors: throw project errors, the action catches and calls `process.exit(1)` (`index.ts:58-62`); `findAssistant` exits directly (`:148,:159`). AGENTS.md lists "specific project error classes", `logger.debug`, `.js` import extensions, `@/` alias.
- Generated skills and checked-in skills are separate copies; the generators do not write `.claude/skills/` in this repo (those three SKILL.md files lack the "full final payload" sentence and the `--conversation-id` flag the generators emit, so they come from an older template).

### Task Statements Checked Against the Code

- "CodeMie's only way to pass a message is a command-line argument": holds. `chat/index.ts:39` is the sole source; no file or stdin path (searched as above).
- "the codemie-jira-assistant skill tells callers to put the whole ticket in one message": contradicted for the checked-in file. `.claude/skills/codemie-jira-assistant/SKILL.md` has no such sentence (lines 10-42). Holds for the generators, which emit "put the full final payload in one message" in four files (Purpose C), so a skill regenerated by `codemie setup assistants` for the Jira assistant would carry it.
- "Workaround: `--file ./ticket.md` with a short message": holds as a mechanism (`readFilesFromPaths` uploads the file as an attachment, `chat/index.ts:114`). The file is sent as an upload, not as message text; whether the assistant treats the attachment as the ticket body is unverified (backend behaviour).
- "Proposed fix 1 and 2" keep the positional-argument mechanism in place (`[message]`, used by all four generators, three checked-in skills, README, three tips, and the tests listed in Section 4).
- "Killed at ~960 chars by SentinelOne/Sophos, exit 137": unverified. It is OS/endpoint-security behaviour outside the repo; the ticket's own comment says it was not reproduced on another machine. Nothing in the code bears on it.
- "Any other codemie command given one long argument fails the same way": unverified (environmental). Other long-argument commands are not enumerated here; `codemie sdk assistants chat` (`sdk/assistant-builder/commands.ts:91`) takes its message as argv the same way.
- Proposed fix 3 (warn above ~900 chars): no existing length check on the message exists anywhere in the chat path.

### Consumers of Changed Contracts

The shared contracts are the `chat` command's `[message]` argument and its option set.
- `createAssistantsChatCommand` registered in `src/cli/commands/assistants/index.ts`; `ChatCommandOptions` used only by `chat/index.ts` (2 refs).
- Any caller that passes `assistant-id` with no message currently gets the interactive picker (`:119`); stdin-or-file handling would change what that case means.
- Emitters of the command template: the four generators, three checked-in SKILL.md files, README.md:449, tips.json (see Purpose C).
- Text assertions on the template: `generators/__tests__/claude-skill-generator.test.ts:118,658`; `claude-agent-generator.test.ts:180,188,284`; `assistant-skill-dir-generator.test.ts:91`. No test file found for `codex-skill-generator.ts`.
- Tests that enumerate the option list: `chat.test.ts:77,116` (check the full option set, "should have all options defined") and `tests/unit/.../chat/index.test.ts:69`.
- Integration: `tests/integration/agent-assistant.test.ts` mentions `assistants chat` (not read in detail).

### Architecture and Layers Affected

CLI layer (Commander command `src/cli/commands/assistants/chat/`), command constants (`assistants/constants.ts`), skill/agent template generators (`assistants/setup/generators/`), and static docs/skill files. No registry, provider or plugin layer is touched by the chat path itself (CLI to SDK client via `getAuthenticatedClient`, `sendMessageWithHistory`).

### Integration Points

`chatWithAssistant` calls `ConfigLoader.load`/`loadAssistantsByScope` (`src/utils/config.ts:222,1460`), `getAuthenticatedClient`, the SDK `codemie-sdk` client, `loadConversationHistory`, `appendConversationTurn`, `handleChatError`. The message string flows into `sendMessageWithHistory` and is persisted by `appendConversationTurn` when an explicit conversation id is used.

### Patterns and Conventions

Commander `.argument`/`.option` chains; async/await; `@/` alias and `.js` import suffix; description strings in `MESSAGES`; logging via `logger.debug`; errors via project error classes and `formatErrorForUser`. Skill templates are template-literal markdown strings inside the generators (tab-indented in `claude-skill-generator.ts`, space-indented elsewhere).

---

## 3. Documentation Findings

### Guides and Architecture Docs
Guides exist in `.ai-run/guides/` (architecture, development-practices, code-quality, testing-patterns, project-config, exposed-api). `exposed-api.md` covers the CLI surface and is the guide to check for option documentation; not read in this pass. `docs/superpowers/tasks/2026-06-18-assistant-skill-generators-conversation-id/` records the previous edit to the same four generators.

### Architectural Decisions
None found for the message-input channel.

### Derived Conventions
See Decisions in Section 2.

---

## 4. Testing Landscape

### Existing Coverage
- `src/cli/commands/assistants/__tests__/chat.test.ts`: command shape only (name, description, arguments optional, verbose/conversation-id/file options, multiple `--file`, "all options defined", has action handler).
- `tests/unit/cli/commands/assistants/chat/index.test.ts`: command configuration, options, mode descriptions.
- Generator template assertions listed under Consumers; `src/utils/__tests__/sdk-client.test.ts` and `tests/integration/agent-assistant.test.ts` reference the command.

### Testing Framework and Patterns
Vitest, with dynamic-import mocking per `.ai-run/guides/testing/testing-patterns.md`. Existing chat tests inspect the Commander object; they do not run `chatWithAssistant`. AGENTS.md: write or run tests only on explicit user request.

### Coverage Gaps
`chatWithAssistant` and `sendSingleMessage` have no behavioural tests found; no tests of the single-message-versus-interactive branch, of message validation, or of stdin handling. `codex-skill-generator.ts` has no test file found.

---

## 5. Configuration and Environment

### Environment Variables
`CODEMIE_SESSION_ID` (conversation id fallback and Claude session file detection, `chat/index.ts:93,107`), `CODEMIE_AGENT` (`codex` selects Codex file detection, :103), `CODEMIE_JWT_TOKEN` (:85), `CODEMIE_DEBUG`.

### Configuration Files
`ConfigLoader` profiles; registered assistants stored at the top-level `codemieAssistants` (`config.ts:1468`); `WorkspaceConfig.assistants.maxHistoryMessages` (`src/env/types.ts:159`). Nothing governs message length or source.

### Feature Flags and Deployment Concerns
None found. `src/utils/tips.json` ships in the package and is user-visible.

---

## 6. Risk Indicators

- Ticket's premise on the skill is contradicted for the checked-in file: `.claude/skills/codemie-jira-assistant/SKILL.md` has no "one message" sentence; the sentence lives in four generators (Section 2, Purpose C). The same text is in `claude-agent-generator.ts`, `claude-skill-generator.ts`, `assistant-skill-dir-generator.ts`, `codex-skill-generator.ts`.
- Existing mechanism kept in place by proposed fix 1 and 2: positional `[message]` stays in the command (`chat/index.ts:39`) with consumers in four generators, three skills, README, tips (Consumers of Changed Contracts).
- The `[message]` absent branch (`chat/index.ts:119`) currently routes to interactive mode, so the meaning of "assistant-id without message" is touched by any file/stdin source.
- Speculative: stdin reading in a non-interactive or hook-launched process could block if no stdin is attached; `hook.ts:155` is the only existing reader.
- Speculative: five-plus files carry the template text (4 generators, 3 skills, README, tips) and 4 test files assert on it, so a template edit has a wide text-assertion surface.
- Failure is environmental (SIGKILL at exec, before any CodeMie code runs); not reproducible by another engineer per the ticket. A code change cannot be validated in this repo's CI.
- `--file` workaround sends an attachment, size-capped (`MAX_FILE_SIZE_BYTES`); behaviour of assistants on attachments versus message text is unverified.
- No behavioural tests for `chatWithAssistant`; gaps for the single-message branch.
- Sibling `codemie sdk assistants chat` (`sdk/assistant-builder/commands.ts:91`) has the same argv-only message.
- `codex-skill-generator.ts` has no test file found.

---

## 7. Summary for Complexity Assessment

The bug is reached through one Commander command: `src/cli/commands/assistants/chat/index.ts`, where `[message]` is the only message input and the single-message branch is `assistantId && message` (:119). The command, its options type (`chat/types.ts`) and its description constants (`assistants/constants.ts`) are small and self-contained. The one existing stdin reader is in `hook.ts:155`; no `--message-file` or `-` convention exists in the CLI. Layers: CLI command, constants, and skill/agent template generators.

The text of the command template is the wider surface: four generators emit it (each also carrying the "full final payload in one message" rule), three checked-in skill files and README and three tips repeat it, and four test files assert on template strings. The checked-in Jira skill does not contain the sentence the ticket quotes; the generators do. The sibling `codemie sdk assistants chat` has the same argv-only message.

Test posture: existing chat tests only check Commander structure; there are no behavioural tests for the single-message path, and no test file for the codex generator. The failure is environmental (endpoint-security SIGKILL), not reproducible by a second engineer, so verification in this repo is limited to the new input paths and template text. Main risk factors are the breadth of text consumers and the meaning of the "assistant-id without message" case.

---

## 8. External References

None named by the task as a source of truth beyond the in-repo skill path `.claude/skills/codemie-jira-assistant/SKILL.md` (resolved, read; content: frontmatter, "Instructions" 1-3, "ARGUMENTS: message", command format `codemie assistants chat "289d2751-afd9-4c77-a272-90df7cd71702" "message"`, three examples with `--file`; no "one message" sentence). `/tmp/EPMCDME-18556.txt` is named as a copy of the ticket text; its content is already given verbatim in Section 1 and was not re-read.
