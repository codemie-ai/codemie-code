# Reduce the automatic per-session report Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task.

**Goal:** The session-exit report is reduced when prompt reduction is on (EPMCDME-19195).

**Architecture:** `generateSessionReport` calls the existing `redactPayloadPerSession` between `buildPayload` and the write, like the other report routes.

**Tech Stack:** TypeScript ES modules (`.js` import extensions), Vitest.

**Spec:** `spec.md` in this directory.

## Global Constraints

- No `--unreduced` flag, env var or setting for the exit file.
- Do not rewrite or delete exit files already on disk.
- Do not change the reduction rules, keep-list, `buildPayload`, `generateReportJson`, other report routes, write timing or failure handling.
- The checkout has no `node_modules`: run `npm install` first.
- Commit per task using the repository's existing convention.

## Review Focus

- The current directory has reduction on but the session's project does not (nothing else on): the file stays raw. Pinned by test case 3.

---

### Task 1: Reduce the exit report

**Files:**
- Modify: `src/cli/commands/analytics/report/session-report.ts:57-73`
- Create: `src/cli/commands/analytics/report/__tests__/session-report-reduction.test.ts`
- Modify: `docs/ANALYTICS-REPORT.md:306-312`
- Modify: `CHANGELOG.md:5`

Test-first: yes — with reduction on, the written exit file still holds the raw title, full project path, raw branch and `agentSessionFile`.

- [ ] **Step 1: Write the failing test**

Use a new file, because `session-report.test.ts` mocks the payload build. Run the real `SessionsSource`, cost enricher, aggregator, `buildPayload`, reduction and writer; mock only `loadNativeSessions` (partial mock, returns `[]`).

Seed temp `CODEMIE_HOME` and `COPILOT_HOME` with the `nativeSession` / `record` fixture shapes from `analytics/__tests__/copilot-managed-report.test.ts:26-57` (agent `copilot-cli`, with tokens, so the session is not dropped). Changes to the fixture:
- `workingDirectory`: a temp `<root>/acme-bank-payroll` containing `.git`
- metrics row: `gitBranch: 'feature/EPMCDME-1234-acme'`, `userPrompts: [{ text: '/commit EPMCDME-1234 push the Acme Bank payroll export' }]`

Each case calls `generateSessionReport({ sessionId, outputPath })` and reads `sessions[0]` from the file. The flag is `{"analytics":{"promptReduction":true}}` in `codemie-cli.config.json`. Restore env and cwd after each case.

1. Flag in `CODEMIE_HOME`: `title` matches `/^\/commit EPMCDME-1234 · /` and has no `Acme`; `branch === 'EPMCDME-1234'`; `project === 'acme-bank-payroll'`; `agentSessionFile` is undefined.
2. Flag only in `<project>/.codemie/`, cwd elsewhere: same assertions.
3. Flag only in another directory's `.codemie/`, cwd mocked to it: raw prompt, full project path, raw branch, `agentSessionFile` equal to the seeded events file.

In cases 1 and 2, also run `runAnalytics({ session: sessionId, export: 'json', output }, new SessionsSource())` from `../../index.js`, with `process.stdout.isTTY` false so it cannot prompt for an email. Assert that `title`, `project`, `branch` and `agentSessionFile` equal the exit file's (spec criterion 4).

- [ ] **Step 2: Run it and see it fail**

Run: `npx vitest run src/cli/commands/analytics/report/__tests__/session-report-reduction.test.ts`
Expected: cases 1 and 2 FAIL on raw values; case 3 passes.

- [ ] **Step 3: Implement**

In `session-report.ts`, import `redactPayloadPerSession` from `./redact.js`, pass the `buildPayload` result through `await redactPayloadPerSession(built, {})`, and write and count the returned payload. Do not catch its errors.

- [ ] **Step 4: Update the docs**

- `docs/ANALYTICS-REPORT.md`, "Automatic Per-Session Report on Exit": add a bullet saying the file is reduced when prompt reduction is on and has no unreduced opt-in.
- `CHANGELOG.md`, under `[Unreleased]`, add `### Fixed`: the exit report is now reduced.
- In both (review finding AR-1): exit files written before this fix are not rewritten and may hold the raw prompt, path and branch. Delete them, or, while the session's records still exist, re-export with `codemie analytics --session <id> --export json`.

- [ ] **Step 5: Run the tests**

Run: `npx vitest run src/cli/commands/analytics/report/__tests__/session-report-reduction.test.ts src/cli/commands/analytics/report/__tests__/session-report.test.ts`
Expected: PASS
