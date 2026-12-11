> **Rebase note (2026-12-11):** written before main's `remedies` removal (`routedExtensionNote(flag)`, `analyticsClientHint(row, commands)` now take no remedies) and #905 (`installed` field, "VS Code not installed yet" hint). References to `remedies` below are historical; `plan.md` is current.

# Technical Research

**Task**: proxy clients vscode-claude-code insiders
**Generated**: 2026-12-02
**Research path**: filesystem

---

## 1. Original Context

Fix EPMCDME-17606 (Bug, Minor). In `codemie proxy clients`, src/cli/commands/proxy/analytics-clients.ts builds ONE "VS Code Claude Code extension" row for both stable VS Code and VS Code Insiders (~L370-380: `lookedUp: stableDir || insidersDir`, `routed: isExtensionRouted([stableRoute, insidersRoute], state)`, aggregateFlag adds `--insiders` only when Insiders present and stable absent). Consequences: (1) with only Insiders routed, the stable row shows "routed through the proxy — to use your Claude login: codemie proxy disconnect --vscode-claude-code", and running that prints "nothing to disconnect (settings.json not found)" while the Insiders route stays; (2) with only Insiders installed, the stable row shows routed with the `--insiders` hint though stable VS Code isn't installed. Expected: the stable "VS Code Claude Code extension" row describes stable VS Code only (not routed -> "analytics on ..."; `not found` if stable not installed); the Insiders state and its disconnect command (`codemie proxy disconnect --vscode-claude-code --insiders`) appear on a separate Insiders row. Any disconnect command a row names must change that row when run. Not checked in ticket: both variants routed then one disconnected; Windows/Linux. Tests the ticket asks for: unit (rows: both installed, only Insiders routed -> stable not routed, Insiders routed with `--vscode-claude-code --insiders`), unit (only Insiders installed+routed -> stable row `not found`), integration (connect --claude-otlp --insiders with both variants, run each row's named disconnect -> each row changes, both routes removed). Related: EPMCDME-17531 (PR #849), EPMCDME-17443 (aggregate disconnect --claude-otlp leaving Insiders route; separate). Also look at clients-command.ts, client-targets.ts (which may already render an Insiders row), doctor-compose, ANALYTICS_CLIENT_TARGET_IDS, and every exhaustive Record keyed by AnalyticsClientRow['client'].

---

## 2. Codebase Findings

### Existing Implementations

Purpose A: show the VS Code Claude Code extension's state per edition in `proxy clients`.
- `src/cli/commands/proxy/analytics-clients.ts:351-388` `collectAnalyticsClients(state)` returns 5 rows; reads both routes (`stableRoute`, `insidersRoute` L368-369) and both dirs (`stableDir`, `insidersDir` L356-359), then folds them into ONE `vscode-claude-code` row (L378-380): `lookedUp = stableDir || insidersDir`, `connected = hooks` (Claude Code hooks, edition-independent), `routed = isExtensionRouted([stable, insiders])` (L340, `.some`), `flag = insidersDir && !stableDir ? '--claude-otlp --insiders' : '--claude-otlp'`.
- `analytics-clients.ts:135-146` `AnalyticsClientRow`: `client` union of 5 literals; no edition field; `flag` doubles as the connect flag AND the carrier of `--insiders` for the disconnect hint.
- `analytics-clients.ts:403-407` `routedExtensionNote(flag, remedies)`: derives `--insiders` for the disconnect command by `flag.endsWith('--insiders')`. Thus the disconnect text is a function of the connect flag, which is only `--insiders` when stable is absent (explains symptom 1: both dirs present -> no `--insiders`, stable disconnect named).
- `analytics-clients.ts:415-418` `analyticsClientHint`: for `client === 'vscode-claude-code' && connected` returns routed note or `EXTENSION_ANALYTICS_ON`; otherwise `not connected` / `not found` + connect command.
- `analytics-clients.ts:391-397` `ANALYTICS_CLIENT_TARGET_IDS: Record<AnalyticsClientRow['client'], string>` maps rows to client-target ids; `'vscode-claude-code' -> 'vscode-claude-code'`. This is the only exhaustive Record keyed by the row's client in non-test code (searched `AnalyticsClientRow`, `['client']`).
- `src/cli/commands/proxy/clients-command.ts:63-86` `readAnalyticsClientInfo` maps rows to a `Map` keyed by target id via `ANALYTICS_CLIENT_TARGET_IDS`; special-cases `row.client === 'vscode-claude-code'` (L72) to use `hint` as not-connected hint and `note` for routed. L100-121 `collectClientRows` joins `info` by `state.target.id`.
- `src/cli/commands/proxy/client-targets.ts:190-221` ALREADY has two separate targets: `vscode-claude-code` (label "VS Code Claude Code extension", `getVsCodeClaudeCodeSettingsPath(false)`, `disconnectVsCodeClaudeCode(false)`, `gateway.read(..., false)`) and `vscode-claude-code-insiders` (flag `--vscode-claude-code --insiders`, label "VS Code Insiders Claude Code extension", `disconnectVsCodeClaudeCode(true)`, reads Insiders route). `isConnected` for each = its own edition's route read non-null. Both are `carriesAnalytics: false`. So `proxy clients` already prints an Insiders row; it just gets no analytics info (`info` undefined -> no `found`, no `hint`, no `note`); `client-targets.test.ts:313-316` asserts the Insiders row has no `hint`/`found`.
- Edition-aware member helpers already exist: `isMemberFound('vscodeClaudeCode', {insiders})` (L207), `isMemberConfigured` (L302), `findVsCodeDir(insiders)` (L188). `getVsCodeProductDir(insiders)` is the dir probe.
- Disconnect path: `disconnect-orchestrator.ts:94-114` `disconnectVsCodeClaudeCode(insiders)` prints `nothing to disconnect (reason)` when `removeVsCodeClaudeCodeConfig` returns `removed:false`; `:263-314` vendor-flag disconnect iterates editions `[false,true]` (or `[true]` with `--insiders`) over those two CLIENT_TARGETS ids; `:336-361` direct `--vscode-claude-code [--insiders]` calls the same function. Command `disconnect --vscode-claude-code --insiders` therefore exists and acts on Insiders only.
- `connect-orchestrator.ts:220` pushes `vscodeClaudeCode` to `routePlan.routed`; edition handled via `run.insiders` (connect `--insiders` is a global run flag, one edition per run).

### Decisions Already in the Code
- Analytics `connected` for the extension = Claude Code hooks (edition-independent, `hasClaudeCodeOtlpHooks`), kept separate from `routed` (comment `analytics-clients.ts:346-349`). `clients-command.ts:71` states the extension's analytics ride on hooks, apart from the route the table row is about.
- Row-to-target mapping is by `ANALYTICS_CLIENT_TARGET_IDS` (row client -> one target id); one analytics row feeds one target row. Alternative: none found. Reason: none recorded.
- `--insiders` for the extension is a single run flag (`connect-orchestrator` `run.insiders`); one connect run configures one edition. For the vendor flag disconnect, both editions are processed (`disconnect-orchestrator.ts:288`).
- Convention: `lookup` failure counts as found; `read` failure reads as not connected (`analytics-clients.ts:148-166`).
- Convention for Copilot Chat: `lookedUp: stableDir` only (stable only) (`analytics-clients.ts:383`).
- Data direction: `routed` is stored/read per edition (two `ConnectorGateway|null`), but the row needs the edition split; `isExtensionRouted` collapses to a boolean (`.some`).

### Task Statements Checked Against the Code
- "builds ONE row ... `lookedUp: stableDir || insidersDir`, `routed: isExtensionRouted([stableRoute, insidersRoute])`, aggregateFlag adds `--insiders` only when Insiders present and stable absent": holds (`analytics-clients.ts:372,379-380`).
- Symptom 1 (only Insiders routed -> stable row shows disconnect without `--insiders`): holds by code reading, flag has no `--insiders` when stable dir exists; stable disconnect then hits missing/unrouted settings (`disconnect-orchestrator.ts:100-103`). Not executed.
- Symptom 2 (only Insiders installed -> stable row shown routed with `--insiders` hint): holds (`found` from `stableDir || insidersDir`, flag L380).
- "client-targets.ts may already render an Insiders row": holds (`client-targets.ts:206-221`), but it carries no analytics hint/found/note (`client-targets.test.ts:313-316`).
- "Any disconnect command a row names must change that row when run": the Insiders command maps to `disconnectVsCodeClaudeCode(true)` which reads/removes the Insiders route (`client-targets.ts:211`); keeps `claude-code-otlp` hooks untouched (hooks are shared by both rows).
- "doctor-compose": no source use of `collectAnalyticsClients`/`AnalyticsClientRow` found in doctor code; `doctor-compose.test.ts` only references the stable `vscode-claude-code` client in fixtures (L22-24, 402, 899-900). Unverified whether doctor renders the Insiders route (not searched beyond these hits).
- EPMCDME-17443 (aggregate `disconnect --claude-otlp` leaving Insiders route) and EPMCDME-17531 (PR #849): unverified, outside the repo's reach (ticket system / PR); no code comments cite them (not searched exhaustively).
- "Not checked: both routed then one disconnected": Insiders and stable routes are independent settings files (`getVsCodeClaudeCodeSettingsPath(insiders)`), so each edition's route is read independently; no code couples them.

### Consumers of Changed Contracts
Contracts: `AnalyticsClientRow['client']` union, `collectAnalyticsClients` row list, `analyticsClientHint`/`routedExtensionNote` signature (flag-based `--insiders` detection), `ANALYTICS_CLIENT_TARGET_IDS`.
- `clients-command.ts:16-19,68-80` — sole non-test caller of `collectAnalyticsClients`/`analyticsClientHint`/`ANALYTICS_CLIENT_TARGET_IDS`; special-cases `'vscode-claude-code'` literal.
- Tests: `analytics-clients.test.ts` (rows, L181-286 pin the single merged row incl. `flag: '--claude-otlp --insiders'` for Insiders-only, L231-262 `routed` via Insiders route on the one row, L542 iterates `ANALYTICS_CLIENT_TARGET_IDS` values); `client-targets.test.ts:129 (ANALYTICS_ROWS fixture), 313-338`; `connect-orchestrator.test.ts` matches `collectAnalyticsClients|routed` pattern (not inspected in detail).
- `analyticsClientHint` also used only inside analytics-clients.ts/clients-command.ts. `isMemberFound`/`membersNotFound` (edition-aware, separate) are used by connect/disconnect orchestrators and are not affected by row shape.
- Other grep hits for `.routed` (`agents/core/evidence/*`, `copilot-cli-otlp.evidence.ts`, `connect-orchestrator.ts:220-258` `routePlan.routed`) are unrelated concepts.
- JSON output: `proxy clients --json` emits `ClientRow` (`clients-command.ts:28-49,156`); a new row id would appear in this machine-readable output; existing id `vscode-claude-code-insiders` already appears.

### Architecture and Layers Affected
CLI command layer only (`src/cli/commands/proxy/`): analytics-client collection (`analytics-clients.ts`), presentation (`clients-command.ts`), client-target table (`client-targets.ts`, already has Insiders target). No registry, plugin, provider or daemon changes found.

### Integration Points
- VS Code user-data dirs and `settings.json` via `connectors/vscode-claude-code.ts` (`readVsCodeClaudeCodeGateway(key, insiders)`, `getVsCodeClaudeCodeSettingsPath`).
- `hasClaudeCodeOtlpHooks` (Claude Code settings) for `connected`.
- `daemon-manager` `DaemonState` (port, gatewayKey) for route judgment.
- `resolveCollection().doctor.remedies` builds the printed connect/disconnect commands.

### Patterns and Conventions
- ESM with `.js` imports, `@/` alias, `row()` builder, `lookup`/`read` wrappers, remedies abstraction for command text (`remedies.connect|disconnect`).
- Client-target ids: Insiders variants are `<id>-insiders` (`vscode-claude-code-insiders`, `vscode-insiders`).

---

## 3. Documentation Findings

### Guides and Architecture Docs
`.ai-run/guides/` exists (architecture, development-practices, code-quality, testing-patterns, quality-gates, external-integrations, exposed-api, project-config). Not read in full; none found by name specific to `proxy clients`. `docs/ARCHITECTURE-PROXY.md` is referenced by AGENTS.md (not read).

### Architectural Decisions
None found specific to the extension row. Inline docs: `client-targets.ts:1-6` says the table is the one source `proxy clients`, doctor and `disconnect --all` read.

### Derived Conventions
Per-edition targets live in `CLIENT_TARGETS`; analytics info is overlaid by id in `clients-command.ts`.

---

## 4. Testing Landscape

### Existing Coverage
- `src/cli/commands/proxy/__tests__/analytics-clients.test.ts` — `collectAnalyticsClients` with temp-dir mocked `getVsCodeProductDir` (`Code`, `Code - Insiders`), helpers `insidersDir()`, `route(edition, port, key)`, `pick(rows, client)`.
- `__tests__/client-targets.test.ts` — `proxy clients` output/JSON with `collectAnalyticsClients` mocked (`ANALYTICS_ROWS` fixture L129), disconnect mapping per target id (L255-256).
- `__tests__/connectors/vscode-claude-code.test.ts`, `disconnect-orchestrator.test.ts`, `connect-orchestrator*.test.ts`, `doctor-compose.test.ts`.
- Integration (`tests/integration/`): `proxy-connect-claude-route-decision.test.ts` has no `insiders` mentions; no existing integration test for `connect --claude-otlp --insiders` with both editions found.

### Testing Framework and Patterns
Vitest; `vi.mock` of path helpers; dynamic imports after mocks; temp roots per test.

### Coverage Gaps
- No test for both editions present with one routed (stable row not routed).
- No integration test running each row's named disconnect.
- Insiders row has no analytics hint/found/note coverage (it currently has none).

---

## 5. Configuration and Environment

### Environment Variables
None specific found for this area beyond path resolution used by `getVsCodeProductDir`; `CODEMIE_COPILOT_BIN` is for Copilot CLI only.

### Configuration Files
VS Code `settings.json` key `claudeCode.environmentVariables` (`ANTHROPIC_BASE_URL`, `ANTHROPIC_AUTH_TOKEN`) per edition.

### Feature Flags and Deployment Concerns
None found.

---

## 6. Risk Indicators

- The `--insiders` text in disconnect hint is derived from the connect `flag` string (`routedExtensionNote`, `analytics-clients.ts:403-407`); the same string is used by `membersNotFound`/connect hints — one row's `flag` serving two commands.
- `clients-command.ts:72-78` literal `'vscode-claude-code'` special-casing and `ANALYTICS_CLIENT_TARGET_IDS` one-row-to-one-target mapping; `client-targets.test.ts:313-316` currently asserts the Insiders target has no hint/found.
- Existing tests in `analytics-clients.test.ts` L181-286 pin the merged-row behavior (Insiders-only -> `found: true`, `flag: '--claude-otlp --insiders'`) and will conflict with the target behavior.
- The extension's `connected` (hooks) is edition-independent: both editions share it, and disconnecting one route does not change hooks.
- Not found: any other exhaustive Record keyed by `AnalyticsClientRow['client']` besides `ANALYTICS_CLIENT_TARGET_IDS`; doctor does not appear to consume these rows (limited search).
- Speculative: any change to the `client` union touches `ANALYTICS_CLIENT_TARGET_IDS` and the `clients-command.ts` literal check; `--json` consumers of `proxy clients` would see changed per-row `found`/`hint` for the Insiders id.
- Cross-platform (Windows/Linux) dir paths not checked in ticket; `getVsCodeProductDir` handles platform (not read).

---

## 7. Summary for Complexity Assessment

The change sits in one layer, the `proxy` CLI command module: `analytics-clients.ts` (row collection and hint text), `clients-command.ts` (overlay by target id) and the unit tests that pin the merged row. `client-targets.ts` already has a separate `vscode-claude-code-insiders` target with its own edition-specific disconnect, so the Insiders row exists today but carries no analytics info. The merged row's `routed` and `flag` fold both editions into one value; that is the root of both symptoms. Expect roughly 2-3 source files and 2-3 test files.

Technical novelty is low: edition-aware helpers (`findVsCodeDir(insiders)`, `readVsCodeClaudeCodeGateway(key, insiders)`, `isMemberFound`) and per-edition client targets already exist. Test posture is good for the collection function (`analytics-clients.test.ts` has `insidersDir()`/`route()` helpers) and for `proxy clients` output (mocked collection); there is no integration test for the Insiders connect/disconnect round trip, which the ticket requests.

Key risks: existing tests pin the merged behavior, the `--insiders` text derives from the connect flag string, the `AnalyticsClientRow['client']` union is mirrored in one Record and one literal comparison, and `--json` output changes for the Insiders row.

---

## 8. External References

None named by the task (Jira tickets and PR #849 are mentioned but not reachable as files; unverified).
