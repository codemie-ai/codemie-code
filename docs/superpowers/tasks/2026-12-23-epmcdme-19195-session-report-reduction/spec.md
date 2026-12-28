# EPMCDME-19195: reduce the automatic per-session report

## Why

With prompt reduction on, the report written when a managed session ends still holds the raw first prompt, the full project path (with the OS user name) and the raw branch. `codemie analytics --session <id> --export json` for the same session is reduced, so the developer believes the file is too (AC10, AC11 of EPMCDME-17748).

## What

`generateSessionReport` (`src/cli/commands/analytics/report/session-report.ts:57-72`) passes its payload through the existing `redactPayloadPerSession(payload, {})` (`report/redact.ts:79-111`) before writing, as export, `sync` and `view --input` already do. The reduction rules, the per-session decision and the file name do not change.

## Acceptance criteria

1. With `analytics.promptReduction: true` in the global config, the exit file's session record has a reduced `title` and `branch`, a folder name as `project`, and no `agentSessionFile`.
2. The same holds when only the session project's `.codemie/codemie-cli.config.json` turns reduction on, decided by the session's project directory and not the current one.
3. With reduction off, the exit file's content is as it is today (raw).
4. For one session and the same settings, these fields match what `--export json` without `--unreduced` produces.
5. Tests seed a session and assert the written file's content for criteria 1-3, running the real payload build and reduction. The existing `report/__tests__/session-report.test.ts` mocks the payload build and cannot prove this.
6. `docs/ANALYTICS-REPORT.md`, "Automatic Per-Session Report on Exit", states that the file is reduced when prompt reduction is on and has no unreduced opt-in. `CHANGELOG.md` notes the fix under Unreleased.

## Non-goals

- No `--unreduced` flag, env var or setting for the exit file.
- No rewriting or deleting exit files already on disk (stored data is not rewritten).
- No change to the reduction rules or keep-list, `buildPayload`, `generateReportJson`, or the other report routes.
- No change to when the report is written or how failures are handled (`BaseAgentAdapter` logs and swallows them, so a failed reduction leaves no new file).
- No reduction decision at session start. The setting is read when the session ends, so a project setting turned off during the session, or a removed project directory with no global or opted-in setting left, gives a raw file.

## Approaches

- **Reduce in `generateSessionReport` (chosen):** one call, same convention as the other routes.
- Reduce inside `buildPayload` or `generateReportJson`: covers future callers, but `buildPayload` is documented as pure and existing callers would reduce twice or lose `--unreduced`.
- Keep the file raw and document an exception: contradicts AC10 and AC11.

## Decisions

- Reducing the exit file over documenting it as an intended exception (the ticket allows stating one; AC11 and the docs give none).
- Calling the reduction step in `generateSessionReport` over moving it into `buildPayload` or `generateReportJson`.
- No unreduced opt-in for the exit file over adding one; full local data stays available through `codemie analytics --unreduced`.
- Leaving existing exit files untouched over rewriting them.
