# --resume with banner CodeMie id and ses_* id (codemie-code, opencode) Implementation Plan

**Goal:** `--resume <banner uuid | ses_*>` resumes the OpenCode session in codemie-code and opencode. An unknown id exits 1 with a clear message. Spec: `spec.md` (D1-D14, AC1-AC6).

**Architecture:** Both plugins implement `resolveResumeOwnership` through one shared module in `src/agents/plugins/opencode/`. The module uses a matcher exported from `session-ownership.ts` and a read-only storage probe. `ResumeOwnershipResult` gets an optional failure field that `AgentCLI` turns into exit 1. codemie-code `enrichArgs` emits the final argv.

**Conventions:** Commit per task using the repository's existing convention (the caller owns git; do not run git). ES modules, `.js` import suffixes, `@/` alias, no `any`. Vitest, `@group unit`, logger mocked. Do not touch `.codemie/codemie-cli.config.json`.

**Order:** Task 0 blocks everything. Tasks 1-3 have no dependency on later tasks. Task 4 uses Tasks 1-3. Task 5 uses Task 4. Task 6 uses Task 0's outcome.

---

### Task 0: Native CLI smoke check (run by the user, before any implementation)

No code, no test. The user runs it in a real terminal (the TUI is interactive) from the repo root, after `npm run build` if `dist` is stale, and pastes the result. It blocks Task 1 onward.

```bash
BIN=$(node -e "import('./dist/agents/plugins/codemie-code-binary.js').then(m=>console.log(m.resolveCodemieOpenCodeBinary()))")
echo "$BIN"
export XDG_DATA_HOME="$HOME/.codemie/opencode-storage"   # codemie-code's private OpenCode data home
# pick a real ses_* id from that storage (newest first):
"$BIN" session list 2>&1 | head -5     # if this subcommand is not available, run: strings "$HOME/.codemie/opencode-storage/opencode/opencode.db" | grep -o 'ses_[A-Za-z0-9]*' | sort -u | head
SES=ses_<paste one id>
"$BIN" -s "$SES"            # smoke 1: expect the TUI to open on that session; quit with Ctrl+C
"$BIN" --session "$SES"     # smoke 2: same expectation
"$BIN" -s ses_doesnotexist  # smoke 3: record what an unknown id does at top level (error text, exit code)
echo "exit=$?"
```

The TUI may need the wrapper environment. If the binary exits for missing auth, rerun after exporting the same env that `node ./bin/agent-executor.js --profile <profile>` sets. If the TUI printed the session and exited before auth, that still counts as accepting the flag.

Record for each smoke: accepted or rejected, and the exact first error line. Then record one outcome:
- (a) top-level `-s <ses_id>` resumes the TUI: keep D9 as written.
- (b) only `--session <ses_id>` resumes: Task 6 emits `['--session', id, ...rest]` for the no-message form (final argv, not via `run`).
- (c) neither works: stop and return the question to the caller. Do not implement.

### Task 1: Export the ranked record matcher

**Files:**
- Modify: `src/agents/core/session/session-ownership.ts:58-171`
- Test: `src/agents/core/__tests__/session-ownership.test.ts`

Export `loadRecords` and a new `matchCodemieRecords(records, resumeId)`. It filters by `sessionId` or displayed id, then picks the best with `isBetterMatch`: exact displayed id, then usable id, then newest mtime. It returns the best record plus `owned` (not external-resume). `resolveResumeSession` (`:155-170`) calls it. Export the `SessionRecordFile` type, widened with optional `sync?.conversations?: {conversationId?, historyIndexByConversation?}`.

Test-first: yes - a test that imports `matchCodemieRecords` and gets the exact-id record over a newer one fails until it is exported. The existing claude and agy tests stay green unchanged.

- [ ] Write the failing test, export and refactor, run `session-ownership.test.ts` and the claude and agy ownership tests.

### Task 2: Read-only OpenCode storage probe

**Files:**
- Create: `src/agents/plugins/opencode/opencode.resume-storage.ts`
- Modify: `src/agents/plugins/opencode/opencode.sqlite-reader.ts:76-147`
- Test: `src/agents/plugins/opencode/__tests__/opencode.resume-storage.test.ts`

`queryDb` returns `[]` on any error, so it cannot tell absent from unreadable. Add an exported sibling in `opencode.sqlite-reader.ts` (for example `queryDbStrict`) that reuses the read-only `queryDbViaNative` and the sqlite3 fallback but reports failure. Do not change `queryDb` or its callers.

New module exports `probeSessions(storagePath, ids)`. It returns `{ state: 'absent' }`, `{ state: 'unreadable', reason }` or `{ state: 'ok', updated: Map<id, ms> }`. It uses `opencode.db` next to the storage dir (`getOpenCodeDbPath(storagePath)`), selecting `id, time_updated` from the session table that `storageSchema` picks (v2 `session_v2`, else `session`). It also reads v1 JSON `<storage>/session/*/<id>.json` (`time.updated`). No db and no storage dir means `absent`. Existing but failing read (open, query, JSON parse, EACCES) means `unreadable`. A found id is `ok`.

Test-first: yes - temp-dir fixtures: a sqlite db with sessions gives times, a v1 JSON session gives a time, a missing dir gives `absent`, a corrupt db file gives `unreadable`.

- [ ] Write the failing tests, then the implementation.

### Task 3: Failure field and AgentCLI exit

**Files:**
- Modify: `src/agents/core/types.ts:763-773`
- Modify: `src/agents/core/AgentCLI.ts:565-570`
- Test: `src/agents/core/__tests__/AgentCLI-resume.test.ts`

Add `failure?: string` (doc: message to print before exiting 1) to `ResumeOwnershipResult`. After the resolver returns and before the `isExternal` prompt (`:565`), when `ownership?.failure` is set, print it with the existing console error style used in this file and `process.exit(1)`. No prompt, no origin env, no `adapter.run`.

Test-first: yes - a resolver mock returning `failure` makes `handleRun` exit 1 without prompting or running; today it prompts. Add a test that `--resume` with no value still says "--resume requires a session id" (AC5), using the existing `createAdapter` and `mockHandleRunDependencies` helpers.

- [ ] Write the failing tests, then the change.

### Task 4: Shared resolver module

**Files:**
- Create: `src/agents/plugins/opencode/opencode.resume-resolver.ts`
- Test: `src/agents/plugins/opencode/__tests__/opencode.resume-resolver.test.ts`

Uses `matchCodemieRecords` (Task 1), `probeSessions` (Task 2) and `ResumeOwnershipResult.failure` (Task 3).

Export `resolveOpenCodeResume({ resumeId, agentName, storagePath, sessionsDir? }): Promise<ResumeOwnershipResult>`. It never throws and loads records once for both id forms. Exact messages from AC3: (a) `No session found for id <id>`, (b) `Session <id> exists but has no recorded OpenCode session id (its conversation did not finish syncing), so it cannot be resumed by this id`, (c) `OpenCode storage at <path> cannot be read (<reason>), so id <id> cannot be checked`.

- ses_ form (`^ses_[A-Za-z0-9]+$` matches): a same-agent record whose candidates include the id gives `{supported:true, owned:!external, nativeResumeId:id}` with no storage read. Otherwise `probeSessions`: found gives `owned:false`, absent gives (a), unreadable gives (c).
- CodeMie form (including a non-matching typed id): `matchCodemieRecords` over records of `agentName`. Candidates are `sync.conversations.conversationId` plus the keys of `historyIndexByConversation`, each filtered by the regex. No record gives (a). A record without candidates gives (b). One candidate is used with no storage read. Several: `probeSessions` times, the greatest `time.updated` wins, a candidate with a time beats one without, ties prefer `conversationId` then the greater id string. No times (absent or unreadable storage) uses `conversationId`, else the greater id string. The result is `{supported:true, owned:!external, nativeResumeId}`.
- Failure results are `{supported:true, owned:false, failure:'<message>'}`.

Test-first: yes - one test per row of the spec Behaviour 5 table. Also: a record with two ses_ ids where the older id is `conversationId` and last in the map, and storage times make the other newer (proves recency, not key or sync order); the no-time fallback; the equal-time tie-break; an own-record ses_ hit with unreadable storage still resolves; an external-resume record gives `owned:false`; a leading-dash typed id is not treated as ses_; the codemie-code and opencode storage paths are each passed through (`getAgentOpenCodeStoragePath`).

- [ ] Write the failing tests, then the module.

### Task 5: Wire codemie-code, opencode, opencode-acp resolvers

**Files:**
- Modify: `src/agents/plugins/codemie-code.plugin.ts:484-554`
- Modify: `src/agents/plugins/opencode/opencode.plugin.ts:594-675`
- Modify: `src/agents/plugins/opencode/opencode-acp.plugin.ts:70-76`
- Test: `src/agents/plugins/__tests__/codemie-code-plugin.test.ts`
- Test: `src/agents/plugins/__tests__/opencode-session-flag.test.ts`

Add `resolveResumeOwnership(input)` to `CodeMieCodePlugin` and `OpenCodePlugin`. Each calls `resolveOpenCodeResume` (Task 4) with `this.metadata.name` and `getAgentOpenCodeStoragePath(this.metadata.name)`. `OpenCodeAcpPlugin` overrides it to return `{supported:false}`. The `--resume` to `-s` mapping at `opencode.plugin.ts:245-250` stays.

Test-first: yes - `new CodeMieCodePlugin().resolveResumeOwnership` is undefined today. Cover both id forms and the unknown id for each plugin (mock the resolver module, assert the agent name and storage path). The opencode-acp override returns `{supported:false}`. Add an AgentCLI-level case showing a CodeMie id is rewritten to the `ses_*` id for `options.resume`.

- [ ] Write the failing tests, then the methods.

### Task 6: codemie-code launch argv for --resume

**Files:**
- Modify: `src/agents/plugins/codemie-code.plugin.ts:408-430`
- Test: `src/agents/plugins/__tests__/codemie-code-plugin.test.ts`

Independent of Tasks 1-5 except for the Task 0 outcome. In `enrichArgs`, after the owned-subcommand early return and before the generic `run` wrap, handle `--resume <id>`. Drop `--resume <id>` from the args. With `--task <t>`, or a bare positional message, emit `['run', '--session', id, ...rest, message]`. With neither, emit the form Task 0 recorded: outcome (a) `['-s', id, ...rest]`, outcome (b) `['--session', id, ...rest]`. Both are final argv: `enrichArgs` runs before `transformFlags` and codemie-code has no `flagMappings`, so `-s` does not meet the wrapper's `--silent`. An owned subcommand keeps its branch. A plain `--session` without `--resume` is unchanged (NG6).

Test-first: yes - `enrichArgs(['--resume','ses_abc'])` returns the Task 0 form (`['-s','ses_abc']` for outcome (a)), not `['run','--resume','ses_abc']`. Also cover `--resume` with `--task`, with a bare message, and with `run`/`chat` subcommands.

- [ ] Write the failing tests, then the change.

---

## Self-review

- Coverage: AC1/AC2 Tasks 4, 5, 6. AC3 Tasks 3, 4. AC4 tests in every task. AC5 Task 3. AC6 Tasks 1, 5 (ACP override, unchanged claude and agy tests).
- plan_notes: ses_ regex and dash guard in Task 4, one record load in Task 4. The `ResumeOwnershipResult` citation is `core/types.ts:763` (Task 3). `loadRecords` timing is not a task: measure only if slow, per the note.
- Spec risk 1 (top-level `-s`) is Task 0, run by the user, not an implementation step.
- negative-constraints: opencode-acp unchanged, Task 5 override, ACP regression test. Banner unchanged NG1, no task touches `profile.ts`. No storage search NG4, Task 4 reads only ids named by the record. No new record data NG5, no hook or writer file is listed. Plain `--session` unchanged NG6, Task 6. No throw as the failure signal, Task 3 uses the field. No `--resume` forwarded to OpenCode, Task 6.
