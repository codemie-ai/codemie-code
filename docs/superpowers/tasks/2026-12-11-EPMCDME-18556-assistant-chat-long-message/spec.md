# Spec: long messages for `codemie assistants chat` (EPMCDME-18556)

## Problem

`codemie assistants chat "<id>" "<message>"` accepts the message only as a positional argument (`src/cli/commands/assistants/chat/index.ts:39`). On machines where endpoint security kills a process launched with a single argument of about 960 characters or more, the command dies silently (exit 137). The kill happens at exec, before any CLI code runs, so the CLI cannot detect or warn about it. Callers (skills, agents) have no way to pass a long message without the command line. The fix is to offer a non-argv channel and steer callers to it. A shell tool call that carries a heredoc may itself put the long text in one argument (unverified), so a file written with a file tool is the safest channel.

## Behavior

1. `--message-file <path>`: the message text is read from the file (UTF-8). It is the first-choice channel for skills and agents (write the file with a file tool, then pass the path).
2. Message argument `-`: the message text is read from stdin (UTF-8), meant for output piped from another program.
3. Either source feeds the existing single-message path (`chat/index.ts:119`); output and conversation handling are unchanged. `-f/--file` stays an attachment upload and is unchanged. Help text says so: `-f` uploads an attachment, `--message-file` supplies the message text.
4. Order: the source is read and validated in the command action before `chatWithAssistant` runs (before config load and auth, `chat/index.ts:72-119`), so every error below needs no network. Errors go to stderr with exit 1 through the existing `formatErrorForUser` path (`chat/index.ts:58-62`):
   - the file is missing, unreadable or not a regular file;
   - the text is empty or whitespace-only;
   - `--message-file` is combined with a literal message argument (a `-` counts as a literal);
   - a message source (`--message-file` or `-`) is given without an assistant id, including `-` bound to the id slot, with a hint showing the full form;
   - stdin is a TTY when `-` is given: fail at once with a hint to pipe input or use `--message-file`;
   - the file or stdin exceeds the cap of 1 MiB, counted in bytes while reading (the read aborts at cap+1; the error names the cap);
   - stdin delivers no data for 30 seconds (idle timeout), with a hint naming `--message-file`.
   Re-authentication with piped stdin needs no new code: the existing non-interactive handling applies (`src/providers/core/auth-validation.ts:34`, `src/utils/interactive.ts:13`, `src/utils/auth.ts:110`).
5. Without a message source, behavior is unchanged: assistant-id alone still falls to the interactive picker.
6. Reader code: a capped, TTY-aware stdin reader and a file-text reader live in a neutral module, `src/utils/message-input.ts`, with cap and TTY handling as parameters. The 1 MiB cap is a named constant in `assistants/constants.ts`. `hook.ts` and the sdk command are not touched.
7. Caller guidance: in the four generators (`assistants/setup/generators/claude-skill-generator.ts`, `claude-agent-generator.ts`, `assistant-skill-dir-generator.ts`, `codex-skill-generator.ts`) the rule becomes "put the full final payload in a single call (no draft-then-confirm turns); use `--message-file` (first choice) or stdin (`-`) for any message longer than about 800 characters, and always for multi-line or generated text such as ticket bodies; use `--file` for attachments". The existing "Do not split the work into a draft turn followed by a confirm and apply turn" sentence stays in all four. The generated guidance adds: a silent exit 137 or an empty reply from `assistants chat` with a message over about 800 characters means the message was too long for argv; use `--message-file`. The three checked-in skills (`.claude/skills/codemie-jira-assistant`, `codemie-onboarding`, `sonarqube-mcp-analyzer` `SKILL.md`) document the new options with the same 800-character threshold. `README.md:449` and `src/utils/tips.json:797-818` use the same wording.

## Acceptance criteria

- AC1: `codemie assistants chat <id> --message-file <path>` sends the file's text as the message in single-message mode.
- AC2: `codemie assistants chat <id> -` with piped stdin sends the stdin text.
- AC3: `-` with a TTY stdin exits 1 immediately with a hint; it never waits for input, and an open pipe with no data ends after the idle timeout.
- AC4: an empty or whitespace-only source, a missing or unreadable file, an over-cap source, `--message-file` plus a literal message, and a message source without an assistant id each exit 1 with a clear message, before any network call.
- AC5: existing usage (`<id> "<message>"`, `-f`, interactive mode) behaves as before; the one accepted change is that a literal `-` message is now read as stdin.
- AC6: the four generators keep the no-draft-turn sentence, name the new options (`--message-file` first) with the 800-character threshold and the exit-137 hint; the three checked-in skills, README and tips use the same threshold.

## Non-goals

- `codemie sdk assistants chat` is not changed. It is a separate command and code path in the sdk module (`src/cli/commands/sdk/assistant-builder/commands.ts:84-122`): `chat <id> <message>`, stateless single-message (no local registration, no saved history; options `--history <file>`, `--assistant-version`, `--timeout`, `--json`), documented in the codemie-sdk skill (`SKILL.md:120`). Its message is a required positional argument, so it is exposed to the same endpoint-security kill. It is out of scope because the ticket names only `codemie assistants chat`, and its documented examples use short messages (`examples/assistants.md:263-267`). The follow-up would reuse `src/utils/message-input.ts` and make it `chat <id> [message]` with `--message-file` and `-`. Its owner and ticket are unassigned and left to the requester.
- No change to `--file` upload semantics or its size cap.
- No change to the interactive picker or to `hook.ts`.
- No warning for long argument messages (see Decisions).
- Reporting the false positive to the security team is out of code scope.
- This spec does not mandate writing tests (repo rule: tests only on explicit request).
- No fix for other commands that take a long argument.

## Decisions

- Both `--message-file` and `-` for stdin over only one of them — user
- Stdin read is capped in size and fails fast with a hint on a TTY over unbounded blocking reads — user
- `codemie sdk assistants chat` left out as a non-goal and follow-up over including it — user
- No warning for long argument messages over a stderr warning above 900 characters — user (the kill happens at exec, about 9 ms, before any script line runs, so no CLI code can warn above about 960 characters; a warning would cover only a narrow 900-960 band and be noise on unaffected machines; the silent failure is addressed by `--message-file`, `-` and the exit-137 hint in caller guidance)
- Caller guidance uses a threshold of about 800 characters over the unquantified "long payloads" — user (the kill was observed from about 966-973 characters and the exact limit shifts slightly with the rest of the command line, so 800 leaves margin; multi-line or generated text always uses a file or stdin)
- Existing non-interactive auth handling covers piped stdin over new re-auth code
- Empty or whitespace-only file or stdin is an error (exit 1) over sending it or falling to interactive mode
- `--message-file` with a literal message is an error over one silently winning
- Missing or unreadable file or stdin is an error over the skip-with-warning behavior of `--file`
- Cap set at 1 MiB over matching the `--file` cap (`MAX_FILE_SIZE_BYTES`), since this is message text and not an upload
- Reader placed in neutral `src/utils/message-input.ts` over a helper local to the chat command, so the sdk follow-up can reuse it
- Reader written new over reusing the hook stdin reader (`hook.ts:155`), which has no cap or TTY check
- Source read and validated before config load and auth over reading it inside `chatWithAssistant`, so errors need no network
- A message source without an assistant id is an error over falling to the interactive picker
- Stdin idle timeout of 30 seconds over waiting indefinitely on an open pipe
- `--message-file` named first choice and `-` for piped output over presenting them as equals, since a heredoc in a shell call may carry the same long argument
- Generators' rule keeps the no-draft-turn sentence and adds the channel advice over replacing it
- Checked-in jira, onboarding and sonarqube SKILL.md, README and tips.json get the new option over leaving them for regeneration

## Open assumptions and risks

- Whether a heredoc piped to `-` from the Claude Code and Codex shell tools avoids the kill on an affected machine is unverified; check before the guidance is final.
- Whether Commander binds a lone `-` to `[assistant-id]` was not checked; AC4 and AC5 assume it does.
- Whether assistants treat a `--file` attachment as the ticket body is unverified (backend), so `--message-file` is the primary route.
- The backend request-size limit and history replay cost at 1 MiB are unmeasured; lower the cap if the backend limit is lower.
- The kill cannot be validated in CI.
- The owner and ticket for the `codemie sdk assistants chat` follow-up are unassigned.
