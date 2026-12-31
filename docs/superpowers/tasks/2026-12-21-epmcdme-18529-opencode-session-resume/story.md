# codemie-code: resume a session by the id shown in the startup banner — Story

**Date**: 2026-12-18
**Status**: Approved
**Architecture review**: intent, 2026-12-18, 4b2f2e4d79f0
**Ticket**: EPMCDME-18529 (reuse; GitHub codemie-ai/codemie-code#724)

---

## Context

- The startup banner row "Session" prints the CodeMie session id (the analytics UUID), not an OpenCode id (`src/utils/profile.ts:100-101`).
- `--resume <id>` is a shared option of every agent shortcut. For other agents the CLI first asks the agent adapter which native session the id belongs to (the resume ownership check in `AgentCLI.ts`, block 516-601) and swaps the id for the native one. Only claude and agy implement that check. codemie-code and opencode do not, so the id is passed on as typed.
- codemie-code has no mapping for `--resume`; its argument step wraps any other arguments as `run ...args`, so the agent receives `run --resume <uuid>`. OpenCode `run` has no such flag and prints its help. The opencode agent already maps `--resume` to its own session flag, but only an OpenCode `ses_*` id works there.
- Both agents already read a native id given as `--session` (and `-s` for opencode); `--resume <ses_*>` is described in code comments as travelling separately, but nothing handles it for codemie-code.
- The stored session records (`~/.codemie/sessions`) link a CodeMie id to the agent's own id. What that field holds for OpenCode runs (a real `ses_*` id, or the CodeMie id as a placeholder) is not confirmed and a run may span several `ses_*` ids; the developer verifies it on a real record first (D3).
- Line numbers in the ticket have drifted (claude check is at `claude.plugin.ts:842`, not 813); the root cause is unchanged on main (f083737). The #809 commit named in the ticket is not in the 50-commit clone, so it was not verified. Wiki: `cli-agents-and-providers` (BR-CLIP-18: for opencode `-s` is a session flag, for codemie-code `-s` is `--silent`).

---

## Complexity

**Size**: M (16/36) · **Recommended flow**: sdlc-standard

Single repository (codemie-code), 2-3 days; the main risk is the unchecked link between the CodeMie id and the OpenCode `ses_*` id (D3), and the shared resume code path used by every agent.

---

## Story

**As a** developer using `codemie-code` or `codemie-opencode`, **I want** `--resume` to accept the session id shown in the startup banner as well as a native OpenCode `ses_*` id **so that** I can continue the session I just left.

---

## Background

The banner is the only place the CLI shows a session id, and it is the CodeMie id. Typing it into `--resume` prints the OpenCode `run` help and resumes nothing, which looks like a broken feature. Users cannot find the `ses_*` ids without opening OpenCode's own database.

---

## Acceptance Criteria

- [ ] AC1: Given a finished codemie-code session whose banner showed a CodeMie session id, when the user runs `codemie-code --resume <that id>`, then the matching OpenCode session is resumed and no OpenCode help text is printed. When the run used several OpenCode sessions, the most recent one is resumed. When the stored record holds no usable OpenCode `ses_*` id, AC4's error is shown.
- [ ] AC2: Given a native OpenCode session id (`ses_*`), when the user runs `codemie-code --resume <ses_*>`, then that session is resumed; `--resume` is not passed on as an unknown option of the `run` command.
- [ ] AC3: Given the same two id forms, when the user runs `codemie-opencode --resume <id>` with either of them, then the matching session is resumed.
- [ ] AC4: Given an id that matches no known session, when the user runs `--resume <id>` with codemie-code or opencode, then the command stops with a clear message that names the id and says no session was found, exits with a non-zero code, and does not print the OpenCode help text. A CodeMie id is known when a stored session record of that agent has it; a `ses_*` id is known when OpenCode's own session storage or a stored record has it (so sessions started outside the wrapper still resume). This error applies only to codemie-code and opencode and differs from the external-session prompt of claude and agy.
- [ ] AC5: Given `--resume` with no value, when the user runs the command, then the existing "--resume requires a session id" error is shown (unchanged).
- [ ] AC6: Given the other agents (claude, agy, codex, gemini and so on), when the user runs `--resume <id>`, then their behaviour is unchanged.
- [ ] AC7: Given the change is delivered, then unit tests cover both id forms and the unknown-id case for codemie-code and for opencode.

---

## Out of Scope

- NG1: Changing what the startup banner prints (the banner keeps showing the CodeMie id; the ticket asks for the id to be accepted, not replaced).
- NG2: Resuming sessions of agents other than codemie-code and opencode (opencode-acp inherits the opencode helpers and is covered only by regression tests).
- NG3: Listing or browsing resumable sessions.

---

## Decisions

- D1: Scope: codemie-code only, or also opencode → codemie-code and opencode — user
- D2: Unknown id → clear error, non-zero exit, no help text, no fall-through to a new session; scoped to codemie-code and opencode only — proposed by PO: ticket AC3 asks for a clear error; a silent new session would hide the failure
- D3: Link from the CodeMie id to an OpenCode `ses_*` id → precondition for the developer: first check a real codemie-code session record (the stored native-id field may only hold the CodeMie id as a placeholder; then OpenCode's own storage must be searched, which is a bigger change and must be re-estimated). Several `ses_*` ids in one run → the most recent one; no usable id → AC4 error — proposed by PO: architecture review (AR-1)
- D4: The lookup goes through the existing resume-ownership hook of the adapters (the shared matcher already exists); how `--resume` then reaches OpenCode, and how the `-s` clash with `--silent` is avoided (use `--session`), stays with the developer — proposed by PO: architecture review (AR-3)
- D6: Test plan must also cover `--resume` with `--task` and with an owned subcommand, an opencode-acp regression, and missing or locked OpenCode storage giving the AC4 error — proposed by PO: architecture review
- D5: Banner stays unchanged → proposed by PO: ticket expected result is that the banner id resumes, not that the banner changes

---

## Open Questions

- None

