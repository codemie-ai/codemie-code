# Assistants chat long message (EPMCDME-18556) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let `codemie assistants chat` take its message from `--message-file <path>` or stdin (`-`), steer callers to them, and lock the existing command behavior with regression tests.

**Architecture:** A neutral reader module (`src/utils/message-input.ts`) is called from the Commander action, before `chatWithAssistant`, and passes the resolved text on as the `message` argument. The generators, checked-in skills, README and tips get the new guidance.

**Tech Stack:** TypeScript (ESM, `.js` import suffix, `@/` alias), Commander, Node streams, Vitest.

**Spec:** `docs/superpowers/tasks/2026-12-11-EPMCDME-18556-assistant-chat-long-message/spec.md`

Commit per task using the repository's existing convention (Conventional Commits, enforced by commitlint). Only commit if the user asks (AGENTS.md).

## Global Constraints

- Cap: 1 MiB, counted in bytes while reading (abort at cap+1); named constant in `src/cli/commands/assistants/constants.ts`.
- Stdin idle timeout: 30 seconds with no data.
- Guidance threshold: "about 800 characters" everywhere (generators, skills, README, tips).
- Errors: project error class, stderr, exit 1 via the existing `formatErrorForUser` path (`chat/index.ts:58-62`). No network before they fire.
- Do not touch `hook.ts`, `codemie sdk assistants chat`, `-f/--file` semantics, the interactive picker, or add a long-argument warning.
- Tests are explicitly requested by the user for this task (overrides the AGENTS.md default). Follow `.ai-run/guides/testing/testing-patterns.md`: Vitest, `vi.mock` plus dynamic `await import(...)` after setup, `.js` suffixes, `@/` alias. Place tests beside the code in `__tests__/` (the repo convention for `src/cli/commands/assistants/**` and `src/utils/`). Run only the touched test files while working; the whole-suite gates belong to the calling flow.

## Review Focus

- `-` with a TTY stdin: exit 1 at once, never waits.
- Open pipe with no data: ends after 30 s with a `--message-file` hint.
- Multi-byte UTF-8 text near the cap: bytes, not characters, are counted.
- `--message-file` given a directory or a missing path: clear error, not a skip.
- `chat --message-file x.md` with no id, and `chat -`: error, not the picker.
- The regression suite (Task 1) passes unchanged after Tasks 3-4.

### Task 1: Regression suite for the existing `assistants chat` behavior

**Files:**
- Create: `src/cli/commands/assistants/chat/__tests__/chat-behavior.test.ts`
- Read for shape only: `src/cli/commands/assistants/__tests__/chat.test.ts`, `tests/unit/cli/commands/assistants/chat/index.test.ts` (structure-only today; leave them as they are)

**Interfaces:**
- Consumes: `createAssistantsChatCommand` from `chat/index.ts:33`; runs the real Commander action via `parseAsync(['node', 'chat', ...args])`. `chatWithAssistant`, `sendSingleMessage` and the interactive loop are not exported, so they are exercised only through the action.
- Mocks (`vi.mock`, imported dynamically after setup): `@/utils/config.js` (`ConfigLoader.load`, `loadAssistantsByScope`), `@/utils/auth.js` (`getAuthenticatedClient`, `promptReauthentication`), `./historyLoader.js`, `./historyPersister.js` (`appendConversationTurn`), `./claudeUploadsDetector.js` (`detectFileUploadsFromSession`, `readFilesFromPaths`), `./codexUploadsDetector.js`, `inquirer`, `ora`. The fake client exposes the assistants chat call the code uses (read `sendMessageWithHistory` in `chat/index.ts` below `:340` for the exact method and payload keys). Spy on `console.log`/`console.error` and stub `process.exit` to throw a sentinel; snapshot and restore `process.env.CODEMIE_SESSION_ID`, `CODEMIE_JWT_TOKEN`, `CODEMIE_AGENT` per test.

- [ ] **Step 1: Write the cases** (each asserts current behavior only):
  - `<id> "<message>"`: the client receives the text as both `text` and `content_raw`; the response is printed once, quiet (no `Name:` header); an empty response prints `MESSAGES.CHAT.FALLBACK_NO_RESPONSE`.
  - assistant id alone, and no arguments: `inquirer.prompt` is called with the assistant list; the single-message path is not taken.
  - unknown assistant id: stderr names it, exit 1; no registered assistants: hint printed, exit 1 (both single-message and picker paths).
  - `--file a --file b`: `readFilesFromPaths` gets both paths and the files reach the upload call.
  - `--conversation-id X`: history loaded with X and `appendConversationTurn` called after a non-empty response; `CODEMIE_SESSION_ID` alone (no flag): the id is used for history but `appendConversationTurn` is not called.
  - `--jwt-token T` and `CODEMIE_JWT_TOKEN=T`: the config passed to `getAuthenticatedClient` carries `AuthMethod.JWT`, `ProviderName.BEARER_AUTH` and the token; the flag wins over the env.
  - send failure with a 401 and with a 403: `promptReauthentication` is called, the error is rethrown, `formatErrorForUser` output goes to stderr and exit code is 1; a non-auth error skips re-auth but still exits 1.
- [ ] **Step 2: Run the file against the unmodified production code; it must pass.** If a case fails, the test is wrong (it describes behavior the code does not have): fix the test, never the production code.

Test-first: yes (regression, written green-first) — no failing step exists by design: each case is written and run against current code before any production change, and must pass; this is the safety net for Tasks 3-4.

### Task 2: Message-input reader, cap constant, and its tests

**Files:**
- Create: `src/utils/message-input.ts`, `src/utils/__tests__/message-input.test.ts`
- Modify: `src/cli/commands/assistants/constants.ts:40-53` (add `MESSAGE_INPUT_MAX_BYTES = 1024 * 1024` and description strings for `--message-file`)

**Interfaces:**
- Produces:
  - `readMessageFile(path: string, maxBytes: number): Promise<string>`
  - `readMessageStdin(opts: { maxBytes: number; idleTimeoutMs: number; isTTY: boolean; stream?: NodeJS.ReadableStream }): Promise<string>` (the optional `stream` defaults to `process.stdin`; it exists so tests inject a `PassThrough`)
  - Both return UTF-8 text and throw a project error (reuse the class already used in `src/cli/commands/assistants`; check `src/utils/errors.ts`) with an actionable message for: missing, unreadable or non-regular file; over cap (message names the cap); TTY stdin (hint: pipe input or use `--message-file`); idle timeout (hint names `--message-file`). Neither trims or rejects empty text; the caller does.

- [ ] **Step 1: Write the failing tests** in `message-input.test.ts` (real temp files under `os.tmpdir()`, `PassThrough` for stdin, `vi.useFakeTimers()` for the timeout):
  - file: reads UTF-8 text; missing path rejects; a directory rejects as not a regular file; empty file resolves `''` and whitespace-only resolves unchanged (caller decides); a file of exactly `maxBytes` resolves and `maxBytes + 1` rejects naming the cap; a multibyte file whose character count is under the cap but byte count is over it rejects.
  - stdin: text from several chunks resolves; `isTTY: true` rejects at once with the pipe/`--message-file` hint and never touches the stream; end with no data resolves `''`; writing `maxBytes + 1` bytes rejects as soon as the total passes the cap (stream not read further, listeners removed); an open pipe with no data rejects after `idleTimeoutMs` (advance fake timers) with the `--message-file` hint; each chunk resets the idle timer; a 3-byte UTF-8 character split across two chunks decodes intact.
- [ ] **Step 2: Implement `readMessageFile`.** `stat` first (must be a regular file, reject if `size > maxBytes`), then read bounded (re-check bytes actually read); map ENOENT/EACCES to the errors above.
- [ ] **Step 3: Implement `readMessageStdin`.** Fail immediately when `isTTY`. Otherwise collect chunks as Buffers, summing `byteLength`, abort with the cap error once total exceeds `maxBytes`, reset a timer on each chunk and reject on `idleTimeoutMs` with no data, decode once at the end (so split multibyte characters survive), clean up listeners and the timer on every exit path. Use `logger.debug`, never `console.log`.
- [ ] **Step 4: Add the constant and the help-description strings** to `MESSAGES.CHAT` (e.g. `OPTION_MESSAGE_FILE`). Run `message-input.test.ts` until green.

Test-first: yes — `readMessageStdin` with `maxBytes + 1` bytes must reject with the cap error and `readMessageFile` on a directory must reject; both fail before the module exists.

### Task 3: Wire `--message-file` and `-` into the chat command, with tests

**Files:**
- Modify: `src/cli/commands/assistants/chat/index.ts:33-62` (option and action), `src/cli/commands/assistants/chat/types.ts:10` (add `messageFile?: string` to `ChatCommandOptions`)
- Create: `src/cli/commands/assistants/chat/__tests__/chat-message-source.test.ts` (same mocking setup as Task 1; additionally mock `@/utils/message-input.js`)
- Modify: `src/cli/commands/assistants/__tests__/chat.test.ts` (add the option-registered assertion beside the existing option checks)

**Interfaces:**
- Consumes: `readMessageFile`, `readMessageStdin`, `MESSAGE_INPUT_MAX_BYTES` from Task 2.

- [ ] **Step 1: Write the failing tests** in `chat-message-source.test.ts`:
  - `chat <id> --message-file p`: `readMessageFile` called with `p` and the cap; the client receives the file text as `text`/`content_raw`; response printed.
  - `chat <id> -`: `readMessageStdin` called with `maxBytes`, `idleTimeoutMs: 30_000` and `isTTY` from `process.stdin.isTTY`; the stdin text is sent.
  - error cases each exit 1 with a stderr message and assert `ConfigLoader.load` and `getAuthenticatedClient` were NOT called: `--message-file` plus a literal message; `--message-file` plus `-`; `--message-file` with no id; `chat -` alone (the `-` bound to the id slot); reader rejection (missing file, TTY, over cap, timeout) passes through; empty and whitespace-only text.
  - text is passed untrimmed; `-f/--file` still reaches `readFilesFromPaths` and is not treated as the message source; the `--message-file` option is registered with help text containing `--message-file` and mentioning attachment contrast with `-f`.
  - Task 1's file still passes.
- [ ] **Step 2: Add the option** `--message-file <path>` with help "supplies the message text; `-f/--file` uploads an attachment". Amend the `-f` help to say it uploads an attachment, and the `[message]` argument help to mention `-` for stdin.
- [ ] **Step 3: Add a `resolveMessage(assistantId, message, options)` step in the action, before `chatWithAssistant`** (inside the existing try so errors reach `formatErrorForUser` and `process.exit(1)`). Rules in order:
  - `--message-file` plus any literal message (including `-`): error.
  - Message source (`--message-file`, or `message === '-'`, or `assistantId === '-'`) with no assistant id: error with the full-form hint `codemie assistants chat <assistant-id> --message-file <path>`.
  - Read via `readMessageFile` or `readMessageStdin({ isTTY: Boolean(process.stdin.isTTY), idleTimeoutMs: 30_000, maxBytes })`.
  - Empty or whitespace-only text: error.
  - Pass the text (untrimmed) as `message` into `chatWithAssistant`; the `assistantId && message` switch at `:119` is unchanged.
- [ ] **Step 4: Check how Commander binds a lone `-`** (spec open assumption) with a throwaway parse in the test (`parseAsync(['node','chat','-'])` and `['node','chat','id','-']`); handle `assistantId === '-'` if it binds to the id slot, and keep that case as a permanent test.
- [ ] **Step 5: Run `chat-message-source.test.ts`, `chat-behavior.test.ts`, `__tests__/chat.test.ts` and `tests/unit/cli/commands/assistants/chat/index.test.ts` until green.**

Test-first: yes — `chat <id> --message-file p` must send the file text and `chat --message-file p` (no id) must exit 1 before `ConfigLoader.load`; both fail while the option does not exist.

### Task 4: Generator guidance (four copies)

**Files:**
- Modify: `src/cli/commands/assistants/setup/generators/claude-skill-generator.ts:58,67-85`, `claude-agent-generator.ts:56,65-83`, `assistant-skill-dir-generator.ts:63,70-76`, `codex-skill-generator.ts:48,55-61`
- Modify (existing tests): `generators/__tests__/claude-skill-generator.test.ts`, `claude-agent-generator.test.ts`, `assistant-skill-dir-generator.test.ts`. Update any existing assertion the text change breaks (known candidates: `claude-skill-generator.test.ts:118,658`, `claude-agent-generator.test.ts:180,188,284`, `assistant-skill-dir-generator.test.ts:91`). Do not create a test for `codex-skill-generator.ts`; it has none today.

- [ ] **Step 1: Rewrite the state-changing rule identically in all four generators** to: "put the full final payload in a single call (no draft-then-confirm turns); use `--message-file` (first choice, write the file with a file tool) or stdin (`-`, for output piped from another program) for any message longer than about 800 characters, and always for multi-line or generated text such as ticket bodies; use `--file` for attachments". Keep the "Do not split the work into a draft turn followed by a confirm and apply turn" sentence verbatim.
- [ ] **Step 2: Add the hint** to each: a silent exit 137 or an empty reply with a message over about 800 characters means the message was too long for argv; use `--message-file`. Add a `--message-file` usage line to each command template. Keep each file's indentation style (tabs in `claude-skill-generator.ts`). A shared constant for the rule text is optional.
- [ ] **Step 3: Minimal test coverage, matching the existing pattern** (those tests assert only the example command line, never rule prose): add one `expect(content).toContain('--message-file')` to the existing generation test of each of `claude-skill-generator.test.ts`, `claude-agent-generator.test.ts` and `assistant-skill-dir-generator.test.ts`. Do not assert the 800-character threshold, the exit-137 hint or the draft-turn sentence.
- [ ] **Step 4: Run the three generator test files until green.**

Test-first: no — template text only; a minimal `--message-file` assertion is added to the three existing generator tests (the codex generator has none), and the rule prose is deliberately not tested.

### Task 5: Checked-in skills, README, tips

**Files:**
- Modify: `.claude/skills/codemie-jira-assistant/SKILL.md:22-41`, `.claude/skills/codemie-onboarding/SKILL.md:24-43`, `.claude/skills/sonarqube-mcp-analyzer/SKILL.md:22-41`, `README.md:449`, `src/utils/tips.json:797-818`

- [ ] **Step 1: In each SKILL.md** add an example using `--message-file` and a short note with the same 800-character threshold and wording as Task 4 (`-f` stays attachments). Do not add the draft-turn sentence (these files never had it).
- [ ] **Step 2: Update `README.md:449` and the three tips** with the `--message-file` / `-` option and the 800-character threshold; keep `tips.json` valid JSON. Run the existing `src/utils/__tests__/tips-validator.test.ts` and `tips-coverage.test.ts` to confirm the tips still validate.

Test-first: no — documentation and tips text only; the existing tips validator tests are the check and no new behavior is introduced.

## Self-review notes

- negative-constraints: honored — no `hook.ts` or sdk change (Tasks 2-3 scope), `-f` unchanged and asserted (Task 3), no long-argument warning added (no task), interactive picker unchanged and covered by Task 1, "Do not split" sentence kept verbatim (Task 4), no re-auth code added (Task 3 reads before auth; re-auth behavior locked by Task 1), no whole-suite gate, manual or browser verification task (calling flow owns them).
- Plan notes from arch-review: four-generator identical edits (Task 4), byte cap while reading (Task 2 Step 3), help contrast line (Task 3 Step 2). The 1 MiB backend-limit measurement is not an implementation task; flagged as an open risk in the spec.
- Ordering: Task 1 is green against current code before any production edit; Tasks 2-5 then keep it green.
