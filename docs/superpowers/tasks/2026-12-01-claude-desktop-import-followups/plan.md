# Claude Desktop import follow-ups (EPMCDME-17807) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans. Steps use checkbox (`- [ ]`) syntax.

**Goal:** Close deferred review findings CR-011, 012, 013, 014, 015, 018, 020, 021, each with a failing test first.

**Architecture:** Three tasks, one commit each. Tests are real-temp-dir unit tests in each file's existing style (injectable `baseDir`, `vi.stubEnv('CODEMIE_HOME', ...)`, seams as `vi.fn`).

**Spec:** `docs/superpowers/tasks/2026-11-26-claude-desktop-gateway-import/spec.md` (also `story.md`, `code-review-final.json` there); research in `technical-analysis.md` beside this plan. `SRC` = `src/cli/commands/proxy`, `CON` = `SRC/connectors`, `TCD` = `src/telemetry/clients/claude-desktop`.

## Global Constraints

- Commit per task using the repository's existing convention (Conventional Commits, EPMCDME-17807 reference); never `--no-verify`.
- Stage only the task's files. Never stage the three `bin/*-acp.js` mode-only changes or `docs/superpowers/tasks/2026-11-26-claude-desktop-gateway-import/gate-run.json`.
- Commits and any integration run go through `unshare -rm` with an empty dir bind-mounted over `/etc/bash_completion.d`; raise `maxBuffer` for `git diff --staged` via a `NODE_OPTIONS` preload only if the staged diff is large.
- Run only the touched test files (`npx vitest run <file>`). `desktop-connect.ts` and `desktop-library.ts` must not grow.
- Do not touch CR-008/009/010/016/017/019/022 or the unconfirmed-keys block in `TCD/claude-desktop.profile.ts` (~:459-460).
- Imports use `.js` extensions and `@/` alias; user-facing text goes through `displayName`.

## Review Focus

- A server whose sealed value sits in a nested env/header field: skipped, not copied.
- Two nameless servers with different bodies both survive and both appear in `imported.mcp`.
- A non-array MCP list string in the source: reported, never read as "no servers".
- A corrupt unrelated profile file: must not block disconnect; a corrupt recorded or applied file still must.

## Acceptance criteria

- An MCP server holding `__sealed__:` is not written to the CodeMie profile and is named in `skipped` with a reason.
- Nameless servers do not collapse; every dropped or unreadable MCP entry is named in `skipped`.
- Without a source profile both plugin switches are written `true`, even over an existing `false`.
- Replaced or unrelated-record state is not unioned into `imported`; a failed apply leaves the managed-MCP marker as it was.
- Disconnect works with a corrupt unrelated library profile.
- `readDesktopAppliedState` returns `namesGateway: true` for `entry-unreadable`; route stays `skip-other-gateway`; `followTracked` stops following.
- `--from`/`--import` with no active Claude Desktop route prints a "has no effect" note.

---

### Task 1: Import compose and normaliser (CR-013, CR-014, CR-015)

**Files:**
- Modify: `CON/desktop-import.ts` (`importMcp` :101, `applyMcp` :177-183, `compose` :259-264), `TCD/claude-desktop.profile.ts` (`NormalizedProfile` :28-34, `readLists` :230-245, `emptyShape` :251)
- Test: `CON/__tests__/desktop-import.test.ts`, `TCD/__tests__/claude-desktop.profile.test.ts`

**Interfaces:**
- Produces: `NormalizedProfile.mcpUnreadable?: boolean` (true when the MCP list is present but `parseListValue` fails; mirrors `hostsUnreadable`) and `NormalizedProfile.mcpDropped?: string[]` (JSON text of each non-object entry; omitted when empty). `importMcp` returns them as `skipped` items.

**Test-first: yes** - failing tests: `skips an MCP server with a sealed value and names it`; `keeps two nameless servers apart`; `names a dropped nameless server by its JSON text`; `names a non-object MCP entry and an unreadable MCP list as skipped`; `writes both switches true without a source even when the existing profile has false`; profile-test `reports non-object entries and an unparseable list`.

- [ ] **Step 1:** Write the tests above (pure `compose(...)` with the file's `shape(partial)` helper; profile test through `normalizeProfile` with a string list `'{nope'` and an array holding `7`). Run both files; confirm each new test fails.
- [ ] **Step 2 (CR-013):** In `importMcp`, after taking `kept`, move any server where `containsSealedValue(server)` into `skipped` as `{ item: displayName of name or JSON text, reason: 'sealed value Desktop encrypted for the source profile; it cannot be copied' }` (same reason text as `applySettings` :209) and exclude it from `servers`/`imported`.
- [ ] **Step 3 (CR-014):** In `applyMcp` key `mergeByKey` by `server.name` when a non-empty string, else `JSON.stringify(server)`. In `importMcp` replace the `(no name)` skipped item with the JSON text (via `displayName`) of each nameless source record that is not in `kept` (compare by JSON text); add `source.mcpDropped` entries and, when `source.mcpUnreadable`, one `{ item: 'MCP servers', reason: 'the source MCP list could not be read' }`. In `readLists` set both fields (non-record entries stringified with `JSON.stringify(x) ?? String(x)`). Update the existing nameless test (`desktop-import.test.ts:133`) if its `(no name)` expectation changes.
- [ ] **Step 4 (CR-015):** In the `source === null` branch of `compose` set `switches` to `{ userMarketplaces: true, userPlugins: true }`, dropping the `??` on the existing values.
- [ ] **Step 5:** Run both test files and `npx tsc --noEmit`; confirm they pass.

### Task 2: Marker journal and record union (CR-012, CR-011)

**Files:**
- Modify (only if a test fails): `CON/desktop-connect.ts` (`nextRecord` :317-342, call :507, `applyUnderLock` :357-396, pre-lock history :495-504)
- Test: `CON/__tests__/desktop-connect.test.ts` (new `describe('managed-MCP marker journal')`; reuse its `seed`, `readJson`, `seams()` and temp-dir setup)

**Interfaces:**
- Consumes: `connectDesktop(options, seams)`; marker at `getManagedMcpStatePath()`, record shape `configs[id].managedNames/fingerprints/pendingFingerprints` (see :607-722).

**Test-first: yes** - failing tests, in this order. RULE: write each test first; if it genuinely cannot fail on current code, change no code for that finding, keep it as a regression test and say so in the task report.
- `a source that changed during prepare leaves the marker file untouched` (hook order: `beforeWrite` after the abort checks; likely passes)
- `a failed _meta.json write restores the marker to its prior record` (wrap `@/utils/atomic-write.js` with a passthrough `vi.hoisted` mock that fails on `_meta.json`, as `desktop-library.test.ts` does; asserts marker equals the pre-connect record and the error names the written files; likely passes)
- `beforeWrite records the union, afterWrite the exact set` (marker read after a successful connect; names the three hooks)
- `history is read for the profile the apply writes` (CR-012 residual: a library where `firstOfKind(kinds,'codemie')` differs from the id the resolver picks, so the pre-lock `readManagedMcpState` at :495 and the applied id diverge; assert the prior managed names of the written id are used)
- `a record with a null codemieProfileId does not union its imported names into a profile found by name` (CR-011 residual: record `{codemieProfileId: null, imported: {mcp:['old']}}`, a CodeMie-named profile present, new import `['new']`; expect recorded `imported.mcp` equals `['new']`)

- [ ] **Step 1:** Write the five tests; run `npx vitest run CON/__tests__/desktop-connect.test.ts`; record which fail.
- [ ] **Step 2:** For a failing CR-011 test, make `reused` mean "the profile the record names": pass `existing !== undefined && record?.codemieProfileId === codemieId` at :507. For a failing CR-012 residual, fix so the history and reconcile use the id the apply chose (smallest change, e.g. read `history` for the applied id inside `beforeWrite`); keep net line count of the file level or lower.
- [ ] **Step 3:** Run the file; all pass. State in the report which tests were regression-only.

### Task 3: Restore read, unreadable entry, ignored flags (CR-018, CR-021, CR-020)

**Files:**
- Modify: `TCD/claude-desktop.library.ts` (`readLibrary` :70-96), `CON/desktop-library.ts` (`readLibraryForRestore` :388-398, `restoreUserProfile` :463), `TCD/claude-desktop.gateway.ts:101-102`, `SRC/connect-scope-preflight.ts` (new helper beside `warnIgnoredAnalyticsFlags` :23), `SRC/connect-orchestrator.ts` (call after `printClaudeRoutePlan` at :1319)
- Test: `CON/__tests__/desktop-library.test.ts`, `TCD/__tests__/claude-desktop.gateway.test.ts`, `SRC/__tests__/claude-client-config-state.test.ts`, `src/telemetry/runtime/__tests__/DesktopTelemetryRuntime.test.ts`, `SRC/__tests__/connect-orchestrator.test.ts`

**Interfaces:**
- Produces: `readLibrary(baseDir, localKey?, include?: (id: string, meta: ConfigMeta) => boolean): Promise<Library>`. Entries failing `include` are skipped (still validated as having a string id); included ones are read strictly as before. Absent predicate = today's behaviour.
- Produces: `warnIgnoredDesktopImportFlags(active: ConnectTargets, from?: string, importOption?: Category[] | 'all' | 'none'): void`, printing `chalk.yellow('Note: --from has no effect without an active Claude Desktop route.')` and the same for `--import` when `active.claudeDesktop` is false.

**Test-first: yes** - failing tests:
- `restoreUserProfile restores when an unrelated listed profile is corrupt` (seedConnected plus a third listed file holding `'{nope'`; expect outcome `restored`)
- `restoreUserProfile still throws when the recorded profile file is corrupt`
- gateway test line 155 changed to `namesGateway: true`; `decideDesktopRoute gives skip-other-gateway for a corrupt applied entry`; `followTracked does not follow tracked sessions when the applied entry is unreadable` (inject `readDesktopGateway: () => readDesktopGatewayState(tmpBaseDir)` over a corrupt entry)
- `--from has no effect` and `--import has no effect` for `--vscode` alone, for a Desktop skip (`decideDesktopRoute` mocked `skip-other-gateway` on an aggregate), and a declined analytics prompt; and `no note when the Desktop route is active` (follow the `it.each` at connect-orchestrator.test.ts:4223 with `arrangeFresh()` and `console_.log()`).

- [ ] **Step 1:** Write the tests; confirm they fail (the existing :556 "no record, library that cannot be read" test must keep its meaning; adjust only if it listed an unrelated file).
- [ ] **Step 2 (CR-018):** Add the optional `include` predicate to `readLibrary`; in `restoreUserProfile` read with `id === appliedConfigId(meta) || id === record?.codemieProfileId || id === record?.previousAppliedId`. `classifyAll`, `nameOf` and `restoreBy*` are per-profile and work on the partial set. Update the docstrings (:66-69, :444-457).
- [ ] **Step 3 (CR-021):** Return `namesGateway: true` for `entry-unreadable` at `claude-desktop.gateway.ts:102`; the doc comment at :64-68 already describes it, adjust only if it contradicts.
- [ ] **Step 4 (CR-020):** Add the helper; call it once after `if (!routePlanPrinted) printClaudeRoutePlan(routePlan)` at :1319, with `activeTargets`, so the Desktop skip, the missing-URL failure and a declined prompt are all already decided. Early returns before it need no note.
- [ ] **Step 5:** Run the five test files; confirm they pass, then `npx tsc --noEmit`.
