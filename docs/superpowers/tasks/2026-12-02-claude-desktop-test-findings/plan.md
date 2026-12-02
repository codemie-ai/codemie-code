# Claude Desktop real-Desktop test findings (EPMCDME-17807) Implementation Plan

**Goal:** fix findings F2-F6 of the Windows test report on the Claude Desktop gateway import, each with a failing test first.

**Header notes**
- 7 tasks (more than 6, accepted); task 3 is a behaviour-free move that makes room in `desktop-connect.ts` (513 lines, cap 500).
- Commit per task using the repository's existing convention: `fix(proxy): ...` (`refactor(proxy)` for task 3), ticket only as `Refs: EPMCDME-17807` in the body. Never stage `docs/superpowers/tasks/` or the three `bin/*-acp.js` mode changes; never `--no-verify`. Integration tests and `git commit` run under `unshare -rm` with an empty dir bind-mounted over `/etc/bash_completion.d`.
- Paths: `CON/` = `src/cli/commands/proxy/connectors/`, `TCD/` = `src/telemetry/clients/claude-desktop/`, `ORCH/` = `src/cli/commands/proxy/`.
- Out of scope: CR-002/003, v2 switch paths and `inference.credential.scheme` (stay in `UNCONFIRMED_KEYS.v2`), `requiredEgressHosts`, other writers' double print, `desktop-library.ts` (untouched, 470).

## Acceptance criteria
- A flat `allowedPluginMarketplaces` is listed and, when plugins are accepted, copied verbatim (every field) and written under that key in a flat CodeMie profile whatever the source layout; `pluginMarketplaces` is gone.
- With no source profile the CodeMie profile holds `userPluginMarketplacesEnabled: true` and `userPluginUploadsEnabled: true`; a source value (even `false`) is carried unchanged.
- Whenever the source's marketplaces or unrecognised plugin settings are not in the written profile, one warning prints before the profile is applied.
- Accepted MCP with none imported prints "MCP servers: 0 imported, N already present"; collisions fold into one line; disconnect says MCP none.
- A Desktop connect error prints once (`✗ Claude Desktop — <msg>`).
- The picker says "none of your own profiles is applied", offers "Import nothing" (= `--import none`); Ctrl-C still cancels with nothing written.

### Task 1: Recognise and copy `allowedPluginMarketplaces` (F2)
**Files:** `TCD/claude-desktop.profile.ts`, `docs/COMMANDS.md:122`, tests in `TCD/__tests__/claude-desktop.profile.test.ts`, `CON/__tests__/desktop-connect.test.ts`.
**Test-first:** yes — `normalizeProfile` of a flat raw with `allowedPluginMarketplaces` (entries with `ref`, `manifestSha256`, `installationPreference`) gives `shape.marketplaces` deep-equal to the raw list and empty `unrecognisedPlugin`; fails today (key lands in `unrecognisedPlugin`).
- Move `marketplaces: 'allowedPluginMarketplaces'` from `UNCONFIRMED_KEYS.flat` (`:105-116`) into `FLAT_KEYS` (`:68-79`); drop the `pluginMarketplaces` alias; `normalizeFlat` (`:306-311`) and `writeProfile` (`:482`) use it. Entries are never rebuilt. Update the UNCONFIRMED comment (`:96-104`).
- More tests: flat `writeProfile` emits the list verbatim; connect from a flat source accepting plugins writes it verbatim (near `desktop-connect.test.ts:403-428`); a v2 `plugins.marketplaces` source into an existing flat CodeMie profile writes `allowedPluginMarketplaces` and no `pluginMarketplaces`; literals at `desktop-connect.test.ts:405,424` move to the real key with object entries.
- `applyPlugins` (`CON/desktop-import.ts:215-222`) needs no change: the real key closes the layout-mismatch case.

### Task 2: Real switch names `userPluginMarketplacesEnabled` / `userPluginUploadsEnabled` (F2)
**Files:** `TCD/claude-desktop.profile.ts:105-116,309-311,483-484`, `docs/COMMANDS.md:122,136`, tests.
**Test-first:** yes — connect with no user profile writes `userPluginMarketplacesEnabled === true` and `userPluginUploadsEnabled === true` and neither `allowUserMarketplaces` nor `allowUserPlugins`; fails today.
- Rename the two flat entries and move them to `FLAT_KEYS`; `UNCONFIRMED_KEYS.v2` untouched; the no-source branch (`CON/desktop-import.ts:289-291`) keeps `true`.
- Update literals `desktop-connect.test.ts:330,331,646` and flat constants `claude-desktop.profile.test.ts:169-171` (v2 `:178-179` stay). Add: a source with `userPluginUploadsEnabled: false` and plugins accepted carries `false`; an existing `false` is still overridden with no source (`desktop-import.test.ts:339-366`). Prompt wording (`prompts/desktop-import.ts:17`) stays.

### Task 3: Move source picking out of `desktop-connect.ts`
**Files:** create `CON/desktop-source.ts`; modify `CON/desktop-connect.ts:97-176`.
**Test-first:** no — behaviour-free move; the four `desktop-connect*.test.ts` suites guard it.
- Move `Candidate`, `names`, `chooseCandidate`, `pickSource` into `desktop-source.ts` (exports `Candidate`, `pickSource`); `DesktopConnectOptions`/`Seams` stay exported from `desktop-connect.ts`, imported by the new file with `import type`.

### Task 4: Warn whenever plugin content will not be in the written profile (F3)
**Files:** `CON/desktop-import.ts:19-27,224-229,284-291`, `CON/desktop-report.ts`, `CON/desktop-connect.ts:394-396,487-489`, `CON/desktop-source.ts`, `docs/COMMANDS.md:127`.
**Test-first:** yes — (a) `desktop-import.test.ts`: `lostPlugins(shape with an unrecognised plugin key, [])` returns that name; today nothing warns when plugins are accepted. (b) `desktop-connect.test.ts`: `--import none`, several user profiles none remembered, a legacy profile applied that holds marketplaces: the warning prints before the CodeMie profile exists. (c) accepted-but-unrecognised key prints the warning exactly once.
- Replace `noteLostMarketplaces` and `ComposeResult.markerLossWarning` with exported pure `lostPlugins(subject: NormalizedProfile | null, written: unknown[]): string[]` (subject marketplaces whose JSON is not in `written`, plus all `unrecognisedPlugin` names; `[]` for null). Rewrite the assertions at `desktop-import.test.ts:339-386` against it.
- Subject: the picked source, else (source null) the shape of the profile Desktop has applied when it is not CodeMie's own — `appliedProfileShape(library, kinds): NormalizedProfile | null` in `desktop-source.ts`. A reconnect whose applied profile is CodeMie's stays silent.
- Move `markerLossLine` to `desktop-report.ts` as `pluginLossLine(lost: string[]): string`; call it at the existing site (`:489`) with `lostPlugins(subject, first.shape.marketplaces ?? [])`, before `applyUnderLock`. Text: Desktop uninstalls the plugins of a marketplace the applied profile lacks on its next sync; disconnect restores the marketplace list but a manually installed plugin is not reinstalled unless the entry says `auto_install`. A test pins its key phrases.

### Task 5: Zero imported MCP and one collision line (F4)
**Files:** `CON/desktop-report.ts:47-70`, `CON/desktop-connect.ts:398-404` (`logApplied`, same line count), `ORCH/disconnect-orchestrator.ts:73-83`.
**Test-first:** yes — `reportLines` with `imported.mcp = []` and 3 collisions contains `MCP servers: 0 imported, 3 already present` and exactly one `Name collision:` line naming all three; a disconnect with only marketplaces imported prints `MCP servers none`. Both fail today.
- Collision line lists at most 12 names then `and K more`, every name through `displayName`; full list goes to the `logApplied` debug payload. `describeImported`: MCP empty with another category present starts with `MCP servers none`; the all-empty line is unchanged.

### Task 6: Print a Claude Desktop connect error once (F5)
**Files:** `ORCH/connect-orchestrator.ts:852-857`.
**Test-first:** yes — near `connect-orchestrator.test.ts:1296-1310` (connectDesktop rejects `disk full`): the message appears exactly once and `Could not configure Claude Desktop` does not; fails today. Existing `✗ Claude Desktop` assertions (`:1309,2466`) stay.
- In the `runClaudeDesktop` catch drop only the yellow `console.log`; keep `logger.warn` and the `{ok:false, error}` result so `printFailures` prints the single line.

### Task 7: Picker wording and "Import nothing" (F6)
**Files:** `CON/desktop-import.ts` (add `IMPORT_NOTHING`), `prompts/desktop-import.ts:46-49,71-73`, `CON/desktop-source.ts`, `CON/desktop-connect.ts:71`, harness default, `docs/COMMANDS.md`.
**Test-first:** yes — `prompts/__tests__/desktop-import.test.ts`: `buildSourceMessage` contains `none of your own profiles is applied`; `pickSource` offers a last `Import nothing` choice with value `IMPORT_NOTHING`. `desktop-connect.test.ts`: a seam answering `IMPORT_NOTHING` returns `applied` with a profile equal to the `--import none` run on the same library; `null` still returns `cancelled`, library unchanged.
- `export const IMPORT_NOTHING = Symbol('import-nothing')`; seam `pickSource(names): Promise<string | typeof IMPORT_NOTHING | null>`. In `desktop-source.ts` it returns `{source: null, cancelled: false}` (the existing null-source `--import none` path, with task 4's warning). Reword the non-interactive `ConfigurationError` the same way and name `--import none`.

## Negative-constraint pass
Honoured: no rebase/merge, no `docs/superpowers/tasks/` or `bin/*-acp.js` staging, no `--no-verify` (header); other writers untouched (task 6 edits only `runClaudeDesktop`); CR-002/003, v2 paths, `requiredEgressHosts` untouched (header, tasks 1-2 move flat keys only); `desktop-connect.ts` shrinks in task 3 and gains no net lines after; `desktop-library.ts` untouched; no gate, manual-verification or commit tasks.
