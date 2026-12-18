# Claude profile switch: PR #1040 review fixes (round 2)

## Goal

Close five review findings in the profile-switch launcher (`bin/claude-profile-*.js`) with the smallest change for each.

## Acceptance criteria

**Ownership before stopping (stream-JSON and terminal)**

- AC1. A switch checks the chat's current native session id with `resolveClaudeResumeSession` while the child is still running. For stream-JSON this is the post-fork id, not the original one (`bin/claude-profile-stream.js:116`); for terminal it is the id the hook reports.
- AC2. If ownership is not confirmed (not owned, or the check throws), the switch is rejected and the running child is neither stopped nor restarted. The next message continues the same chat. The reason reaches the caller the way other refusals do: slash-command result, `switch-profile` error, or terminal block reason.
- AC3. A recorded session switches as before.

**State directory (stream-JSON)**

- AC4. Before the launcher reads the saved selection or listens, the switch state directory is a real directory (not a symlink), owned by the current user, with owner-only permissions.
- AC5. An existing directory owned by the current user that group or others can read or traverse, but not write, is set to `0700` and kept, with its saved selection, as `src/mcp/auth/token-store.ts:184-185` does.
- AC6. If the directory belongs to another user, is a symlink, is writable by group or others, or cannot be restricted, the stream chat does not start: no child, no socket, and an error naming the directory.

**Signals (stream relay)**

The relay's child is the `codemie-claude` wrapper, which already runs `installPosixSignalHandlers` (`src/agents/core/signal-handlers.ts:154-244`) on Claude. The relay does not duplicate that policy.

- AC7. The relay passes each signal it receives to the current child exactly once; SIGINT stays SIGINT. The child is spawned detached, so a process-group signal does not also reach it directly. This holds after a switch has replaced the child.
- AC8. The wrapper's handlers decide between interrupt and shutdown: a first SIGINT leaves the session running. The relay's own forced kill is only a backstop for a shutdown, set clearly above the wrapper's 10 s fallback plus its grace period and session end.
- AC9. The relay keeps one signal state for the whole session and checks it before every spawn. A first SIGINT is not forwarded to a child that is starting, switching, restarting or shutting down, and does not end the session. After a shutdown request nothing new is spawned. Every way the relay can exit stops the detached child.

**`switch-profile` subcommand**

- AC10. When `switch-profile` comes with any flag, the whole argument list goes to the normal pass-through (for example `codemie-claude switch-profile --print`).
- AC11. Without flags, or with a lone `--help`/`-h`, it stays the subcommand. Bare `switch-profile` and a wrong argument count still show the switch usage.

**`--switchable`**

- AC12. The launcher no longer strips `--switchable` or raises its own error for it; the argument passes through like any other. Terminal auto-detection and plain pass-through are unchanged.

**Tests and docs**

- AC13. Each of the five findings has a regression test under `tests/integration/claude-profile-switch/`; finding 2 includes an existing permissive directory.
- AC14. Tests never read or write the real `~/.codemie` or `~/.claude`: each sets `CODEMIE_HOME` and, where Claude config is touched, `CLAUDE_CONFIG_DIR` to temporary directories.
- AC15. `docs/COMMANDS.md` states that a chat CodeMie has no record of cannot be switched. This includes chats on providers without session hooks (LiteLLM, Bedrock, Ollama, Moonshot-subscription) and confirmed external resumes. A switch into such a provider cannot be switched back.

## Non-goals

- Creating session records for providers without session hooks, or recording fork lineage.
- Changing `AgentCLI`'s external-resume check or `resolveClaudeResumeSession`.
- Authenticating switch-socket callers, or checking parent directories and files already inside the state directory.
- Changing the terminal launcher's signal handling.
- Changing Windows behavior.

## Constraints

- `bin/` imports `src/` behavior lazily from `dist/`, so build before running launcher tests.
- Existing successful-switch tests seed no session records; their fixtures need records, including for forks that are switched again.

## Decisions

- An untrusted state directory (other owner, symlink, or permissions that cannot be restricted) stops the stream chat with an error naming it, over starting the chat without switching. Answers: what happens to the chat then? — user
- Flags or their absence decide whether `switch-profile` is the subcommand, over requiring a session UUID as the next argument. Answers: which invocations are the switch command? Chosen by an automated stand-in.
- A lone `--help`/`-h` stays the subcommand's help, as an exception to "any flag passes through", over sending it to Claude: it asks for the subcommand's usage and carries no prompt run. Answers: does the flag rule cover help?
- An existing directory owned by the current user that others can only read is tightened to `0700`, over refusing it. Answers: what does "enforce" mean for such a directory?
- A directory that group or others can write to is refused, over tightening and trusting what is already in it. Answers: can its contents be trusted after `chmod`? From the spec gate's review.
- A symlinked state directory is refused, over following it. Answers: does a symlink count as owned by the user?
- A throwing ownership check rejects the switch, over proceeding as `AgentCLI` does. Answers: what counts as unconfirmed?
- The relay is a single-delivery pass-through to a detached child, over a second signal supervisor in the relay. Answers: where does the interrupt policy live? From the spec gate's review.

## Risks

- A chat CodeMie has no record of cannot be switched: chats on providers without session hooks (LiteLLM, Bedrock, Ollama, Moonshot-subscription) and confirmed external resumes. A switch into such a provider yields an unrecorded fork and cannot be switched back. No follow-up is planned or ticketed.
- The terminal launcher still treats a first SIGINT as a stop (`bin/claude-profile-terminal.js:107-120`).
