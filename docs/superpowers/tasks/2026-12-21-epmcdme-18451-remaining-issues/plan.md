# EPMCDME-18451: Name the Owner of Held Analytics Sessions (Implementation Plan)

> **For agentic workers:** Use superpowers:subagent-driven-development or superpowers:executing-plans. Steps use `- [ ]`.

**Goal:** Every surface that reports a held background session names the account the data belongs to and gives a fix that works: the current destination's owner (item 1), and the earlier owner after `proxy connect` changed it (item 2).

**Architecture:** Item 1 has the data already. `StoredDestination.owner` is in scope in `storedFindings()` and `lineOf()`, so it only needs passing on. For item 2, the hook records the destination owner on each held entry as an optional `owner` field when it holds the entry. The reporting layer reads it back. `session-state.ts` owns all wording, so every surface prints the same text.

**Tech Stack:** TypeScript (ES modules, `.js` imports, `@/` alias, no `any`), Vitest.

## Acceptance criteria

1. Held for the current destination (signed in as u2, owner u1): restart, status, the doctor finding and its hint, the doctor session line and `proxy analytics status --json` all name `u1@example.test` and carry `codemie profile login --url <E>`. They also say the data is dropped `<retention>` after it was held. `<retention>` is `OTLP_HELD_RETENTION_MINUTES`, default 24h, the same window `sweepPending` applies to every owner-pending entry.
2. The `--json` session entry has an `owner` field whenever the owner is known.
3. After the owner changes to u2, u1's held session reads `Held for u1@example.test: sign in as u1@example.test and run codemie proxy connect --claude-otlp --profile p1, or it is deleted 24h after it was held`. The connect flag comes from the entry's `agentName` and `--profile` from `fields.profile`. Either is left out when unknown.
4. When the owner is unknown, the current generic text is unchanged. That covers a stored destination with a blank owner and an entry written before the upgrade.
5. No email appears in any folder or file name.

## Global Constraints

- Every file-derived string goes through `sanitizeDisplayText`, and commands are quoted with `shellArg` (`@/utils/hint.js`).
- Held entries keep the existing 0600 tmp+rename write. No new files.
- Out of scope: the `unknown` environment of an earlier hold (#977's decision at `session-lines.ts:190` stays), restart and status lines for earlier-owner holds, doctor "healthy / Unsent: none", and hook PATH wiring.
- Commit per task using the repository's existing convention.

---

### Task 1: Record the destination owner on held entries

**Files:**
- Modify: `src/agents/core/evidence/owner-pending.ts:20-38`
- Modify: `src/agents/core/evidence/stamp.ts:121-151`
- Modify: `src/agents/core/OtlpAgentAdapter.ts:443-463`
- Test: `src/agents/core/evidence/__tests__/stamp.test.ts`
- Test: `src/agents/core/evidence/__tests__/owner-pending.test.ts`

**Interfaces:** Produces `PendingOwnerEntry.owner?: string`, and `pending.owner?: string` on the `stampEvidence` not-ok result.

Test-first: yes. The stamp test at `stamp.test.ts:167` (stored destination, no usable login) asserts `pending.owner === 'u1@example.test'`. An owner-pending hook test asserts that the written entry JSON has `owner` and that the folder name is still `fpDirName(spoolSegment(...))`. A `NO_DESTINATION_HOLD` hold has no `owner`.

- [ ] In `owner-pending.ts`, add an optional `owner?: string` to `PendingOwnerEntry`. Document it as "the destination owner the batch was held for (display only; absent on entries written before it existed)".
- [ ] In `stamp.ts`, `holdBinding` returns `owner: d.owner` from `bound()`. The `NO_DESTINATION_HOLD` branch returns no owner. `pendingForDestination` adds `owner` to `pending` when present. Widen the pending return types at :101 and :126 to `{ fp; fields; owner?: string }`.
- [ ] In `OtlpAgentAdapter.ts`, `holdForOwner` passes `...(pending.owner && { owner: pending.owner })` to `enqueuePendingOwner`. Leave `ownerPendingBatch` and `holdUndelivered` unchanged. Session-proxy holds keep their session record, and undelivered batches are login-bound.
- [ ] Run the two test files, then commit.

### Task 2: Owner-naming verdicts in `sessionState`

**Files:**
- Modify: `src/cli/commands/proxy/session-state.ts:16-54,171-205`
- Test: `src/cli/commands/proxy/__tests__/session-state.test.ts`

**Interfaces:** Produces:
- the `SessionFacts` fields `storedOwner?: string`, `heldOwner?: string`, `heldProfile?: string` and `heldAgentName?: string`
- `SessionLine.owner?: string` and `SessionVerdict.owner?: string`
- `export function ownerHoldMessage(owner: string, retentionMs?: number): string`, which returns `they belong to ${owner} and are dropped ${retention} after they were held`
- `export function ownerSignInReason(owner: string): string`, which returns `sign in as ${owner}`

Test-first: yes. Cases:
- (a) `stored_segment` with `storedOwner` returns `waiting_login`, `command: codemie profile login --url E`, an `action` that names the owner and the retention, and `owner`.
- (b) `earlier_destination` with `heldOwner`, `heldAgentName: 'claude-code-otlp'` and `heldProfile: 'p1'` returns `not_sent`, reason `earlier_destination`, `command: codemie proxy connect --claude-otlp --profile p1`, `action: held for u1@example.test: sign in as u1@example.test and run the command, or it is deleted 24h after it was held`, and `owner`.
- (b2) A Copilot agent name gives `--copilot-otlp`. An unknown agent gives no flag, and no profile gives no `--profile`.
- (c) Without an owner, the existing generic texts stay byte-identical.

- [ ] In the `stored_segment` branch, when `storedOwner` is set, merge `loginRemedy` with `action: \`held for ${owner}: ${ownerSignInReason(owner)}; dropped ${retention} after it was held otherwise\`` and `owner`. In the prose-only remedy case, join the two actions with `; `.
- [ ] In the `earlier_destination` branch, when `heldOwner` is set, build the connect command. Map the flag from `CLAUDE_CODE_OTLP_AGENT_NAME` to `CLAUDE_OTLP_FLAG`, and from `COPILOT_CLI_OTLP_AGENT_NAME` and `COPILOT_CHAT_OTLP_AGENT_NAME` to `COPILOT_OTLP_FLAG`, importing from `./flag-list.js` and the plugin constants. Add `--profile ${shellArg(profile)}` only when `shellArg` returns a value. Return the verdict above.
- [ ] Add `owner` to `SessionVerdict` and `SessionLine`.
- [ ] Run the test file, then commit.

### Task 3: Feed owners into the session lines and `--json`

**Files:**
- Modify: `src/cli/commands/proxy/session-lines.ts:204-228`
- Test: `src/cli/commands/proxy/__tests__/session-lines.test.ts`

**Interfaces:** Consumes the Task 1 `entry.owner` and the Task 2 `SessionFacts` and `SessionVerdict.owner`.

Test-first: yes. This follows the `session-lines.test.ts:160-182` setup.
- Stored owner u1 with an entry under its segment: the rendered doctor line contains `Waiting for login — run: codemie profile login --url … (held for u1@example.test: …)`, and `line.owner === 'u1@example.test'`.
- The stored destination is rewritten to owner u2 and the entry has `owner: u1`, `agentName: 'claude-code-otlp'` and `fields.profile: 'p1'`. The line contains `codemie proxy connect --claude-otlp --profile p1`, names u1 and keeps `environment: null`.
- An entry without `owner` keeps the old text. Update the existing assertions that pin the old wording.

- [ ] In `lineOf`, pass `storedOwner: named(stored.owner)` (sanitized). For `earlier_destination`, also pass `heldOwner` from `named(hold.entry.owner)`, `heldProfile` from `named(hold.entry.fields.profile)` and `heldAgentName` from `hold.entry.agentName`. Spread `verdict.owner` into `line`.
- [ ] Run the test file, then commit.

### Task 4: Owner-naming finding for restart, status and doctor, plus docs

**Files:**
- Modify: `src/cli/commands/proxy/analytics-project-report.ts:118-133`
- Modify: `docs/COMMANDS.md:323-332`
- Modify: `docs/PROXY-AND-ANALYTICS.md:98`
- Test: `src/cli/commands/proxy/__tests__/analytics-project-report.test.ts`

**Interfaces:** Consumes `ownerHoldMessage` and `ownerSignInReason` from Task 2, and `heldRetentionMs()` from `@/providers/plugins/sso/proxy/plugins/otlp-spool/spool-config.js`.

Test-first: yes. Cases:
- With owner u1 and no usable login, the finding message is `Background sessions are held (1 session(s) held): they belong to u1@example.test and are dropped 24h after they were held`, with fix `{ reason: 'sign in as u1@example.test', command: 'codemie profile login --url E' }`.
- With a blank owner, the old text stays.
- Update the assertions at :229, :242 and :257, and any `doctor-compose.test.ts` assertion that pins the old wording.

- [ ] In `storedFindings`, when `named(stored.owner)` is set, use the message `…held${heldCount}: ${ownerHoldMessage(sanitizeDisplayText(owner), heldRetentionMs())}` and the fix reason `ownerSignInReason(owner)`. Keep the current text otherwise. The `loginRemedy` prose branch appends its action the same way it does today.
- [ ] In the docs, replace the quoted wording with the new texts, both the current-owner hold and the earlier-owner `Not sent yet` row. Add `owner` to the `sessions[]` field list at `COMMANDS.md:332`.
- [ ] Run the test files, then commit.
