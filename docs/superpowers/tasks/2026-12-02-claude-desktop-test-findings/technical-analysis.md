# Technical Research

**Task**: claude-desktop plugin-marketplaces import-report prompts connect-orchestrator
**Generated**: 2026-12-02
**Research path**: filesystem

---

## 1. Original Context

Fix the findings of a real-Desktop test of the Claude Desktop gateway import (Jira EPMCDME-17807, branch EPMCDME-17807_claude-desktop-gateway-import, HEAD e8a85c10), each with a failing test first. The test report, from the user's Windows host against a real Claude Desktop, is /mnt/c/Users/OleksandrTsyganok/Downloads/codemie-desktop-import-test-report.md: READ IT FULLY; section 4 has each finding with exact console output and section 5 has case-by-case outputs. Requirements: docs/superpowers/tasks/2026-11-26-claude-desktop-gateway-import/story.md and spec.md.

Findings to research (facts only, no design):
F2: the profile stores plugin marketplaces under the flat key `allowedPluginMarketplaces` (a list of {source:'github', repo:'<owner>/<name>'}); the code maps `pluginMarketplaces` (UNCONFIRMED_KEYS.flat.marketplaces in src/telemetry/clients/claude-desktop/claude-desktop.profile.ts around :105-113). Establish: every place the marketplace key and the two 'switch' keys (flat userMarketplaces 'allowUserMarketplaces', userPlugins 'allowUserPlugins'; v2 'plugins.allowUserMarketplaces', 'plugins.allowUserPlugins') are read, written, listed, prompted and reported (prompts/desktop-import.ts:17 'plugin marketplaces and plugin switches', connectors/desktop-report.ts:10 PLUGIN_SWITCHES_ITEM, desktop-import.ts applyPlugins and the no-source branch ~:288 `work.switches = {userMarketplaces:true,userPlugins:true}`); the v2 fixtures in src/telemetry/clients/claude-desktop/__tests__/fixtures (what the v2 marketplace path is, `plugins.marketplaces`, and whether anything real used the flat `pluginMarketplaces` name). CRITICAL QUESTION: what is ACTUALLY WRITTEN to a CodeMie profile on disk today for plugins and switches in (a) a connect with a source profile that accepts plugins, (b) a connect with no source profile (story AC10: both switches on), (c) --import none; the report found no plugin-switch key in any real profile, so state precisely which keys land on disk and where tests pin them.
F3: the plugin-loss warning (markerLossLine in connectors/desktop-connect.ts ~:394, printed ~:489) is computed by noteLostMarketplaces in connectors/desktop-import.ts (~:225) only in the `else` of `if (accepted.has('plugins'))` (~:287). Establish all the cases where the source's marketplaces or unrecognised plugin settings will not be in the written profile (declined; accepted but key unrecognised; accepted but skipped e.g. sealed; layout mismatch; reconnect that keeps older content) and which of them warn today; where the warning text lives and what tests pin it.
F4: how the summary, `Name collision:` lines and the disconnect summary are built (connectors/desktop-report.ts, desktop-connect.ts report lines, desktop-library.ts restore result, disconnect-orchestrator.ts), and which tests pin the current lines.
F5: why a connect error prints twice: `Could not configure Claude Desktop: <msg>` (runClaudeDesktop in cli/commands/proxy/connect-orchestrator.ts) and `✗ Claude Desktop — <msg>` (printFailures); who calls each; tests pinning both lines.
F6: the source-picker question (pickSource in desktop-connect.ts, prompts/desktop-import.ts): its wording 'none is applied', the choices offered, how a cancel/Ctrl-C vs a choice is returned, what an explicit 'Import nothing' would map onto (the existing --import none path), and tests.
Also report sizes: desktop-connect.ts (513 lines, over the 500 cap) and desktop-library.ts (470) must not grow, so list what could move out. Test conventions: .ai-run/guides/testing/testing-patterns.md; test helpers in src/cli/commands/proxy/connectors/__tests__/desktop-connect.harness.ts.

(Paths below are relative to `src/cli/commands/proxy/` unless prefixed: `CON/` = `connectors/`, `TCD/` = `src/telemetry/clients/claude-desktop/`.)

---

## 2. Codebase Findings

### Existing Implementations

**Purpose A: recognise, copy and report the profile's plugin marketplaces and switches (F2)**
- Key table: `TCD/claude-desktop.profile.ts:105-116` `UNCONFIRMED_KEYS` (comment :102-104 "merge gate"): flat `marketplaces:'pluginMarketplaces'`, `userMarketplaces:'allowUserMarketplaces'`, `userPlugins:'allowUserPlugins'`; v2 `plugins.allowUserMarketplaces`, `plugins.allowUserPlugins`, `inference.credential.scheme`. v2 marketplace path is NOT in that table: `V2_KEYS.marketplaces = 'plugins.marketplaces'` (:91).
- Read flat: `TCD/…profile.ts:296-318` `normalizeFlat`. `raw.pluginMarketplaces` array -> `shape.marketplaces`; present non-array -> `unrecognisedPlugin`; the two switch keys -> `shape.switches.*` (value kept as is); all three added to `known`. Any other flat key whose name contains `marketplace`/`plugin` (`isPluginPath` :215) goes to `unrecognisedPlugin`, never `other` (`addSetting` :273). So the real `allowedPluginMarketplaces` lands in `unrecognisedPlugin` (report F2, case 1 output).
- Read v2: `normalizeV2` :321-364; `plugins.marketplaces` array -> `marketplaces`; `plugins.allowUserMarketplaces`/`allowUserPlugins` -> `switches`; other `plugins.*` leaves -> `unrecognisedPlugin`.
- Write: `writeProfile` :449-489. v2: `plugins.marketplaces` (only if length>0) and `plugins.allowUser*` (only if switch !== undefined). Flat: `pluginMarketplaces` (only if length>0), `allowUserMarketplaces`, `allowUserPlugins` (only if defined). Nothing else writes a plugin key.
- List: `CON/desktop-import.ts:84-91` `listSource` (`plugins` = `marketplaceName` per entry via keys repo/url/path/name/source; `unrecognisedPlugin`); `CON/desktop-report.ts:26-35` `categoryItems`: plugins item list = marketplaces + `'plugin switches'` (`PLUGIN_SWITCHES_ITEM` :10, only when either source switch is defined) + unrecognised paths; `describeFound` :37-45 prints `plugins (N): ...`.
- Prompt: `prompts/desktop-import.ts:15-19` `CATEGORY_LABELS.plugins = 'plugin marketplaces and plugin switches'`; `buildCategoryMessage` :52-54.
- Copy: `CON/desktop-import.ts:215-222` `applyPlugins`: `mergeByKey` marketplaces (by JSON), `switches = {...work.switches, ...source.switches}`, `imported.marketplaces` names, one `skipped` row per `unrecognisedPlugin` path ("plugin setting this tool does not recognise; not copied"). No sealed check and no layout check (unlike `applySettings` :235-254).
- No-source branch: `CON/desktop-import.ts:289-291` `work.switches = { userMarketplaces: true, userPlugins: true }` (replaced the old existing-profile merge; test pins override of existing `false`). Marketplaces stay those of the existing CodeMie profile.
- Report: `CON/desktop-report.ts:47-54` `importedLines` ("plugin marketplaces (N): ..."; switches never named); `:74` `ACCOUNT_PLUGINS_NOTE` only when `source === null`.
- Record/disconnect: `CON/desktop-library.ts:53,112,126,372` `DesktopState.imported.marketplaces` (string names); `CON/desktop-connect.ts:320-335` `nextRecord`; `disconnect-orchestrator.ts:78` prints `plugin marketplaces ...`.
- Docs: `docs/COMMANDS.md:122` (`plugins` = "marketplaces and the two plugin switches, carried together"), `:127` (loss warning), `:136` (no-profile switches on).
- Real fixtures: `TCD/__tests__/fixtures/desktop-profile-v2-full-fixture.json:14-23` has `plugins.marketplaces = [{source:'github',repo:'anthropics/claude-plugins-official'},{source:'github',repo:'anthropics/claude-for-legal'}]` and NO switch keys under `plugins`; `desktop-profile-v2-sample.json` has no plugins block (grep). Same value shape as the flat real list in the report (F2). A copy of the full fixture also sits in `docs/superpowers/tasks/2026-11-26-claude-desktop-gateway-import/`. No flat real-profile fixture exists in the repo.
- Use of the flat name `pluginMarketplaces` outside the code table: only tests (`CON/__tests__/desktop-connect.test.ts:405,424`, string entries `['github:acme/plugins']`) and task docs. Nothing real found.

**What is written to disk today (critical question; verified by reading `compose` + `writeProfile`, case 1/2 outputs of the report agree)**

| Case | Marketplace key on disk | Switch keys on disk |
|---|---|---|
| (a) source accepts plugins, source = real flat profile (`allowedPluginMarketplaces`, no switch keys) | none: key unrecognised, `marketplaces=[]`, one `Not imported: allowedPluginMarketplaces` row (report case 1: "`allowedPluginMarketplaces`: absent") | none: `source.switches` is `{}` |
| (a2) source = v2 profile with `plugins.marketplaces`, CodeMie profile new or v2 | `plugins.marketplaces` (v2) | `plugins.allowUser*` only if the source had them |
| (a3) same v2 source, existing CodeMie profile is flat (layout kept by `composeLayout` :192-195) | flat `pluginMarketplaces` (the unconfirmed name; no layout check in `applyPlugins`); reported as imported | as source |
| (a4) flat source that literally has the guessed keys | `pluginMarketplaces`, `allowUserMarketplaces`, `allowUserPlugins` (flat) | same |
| (b) no source profile (AC10) | none new (existing CodeMie profile's marketplaces are kept) | flat: `allowUserMarketplaces: true`, `allowUserPlugins: true`; v2 existing: `plugins.allowUserMarketplaces/allowUserPlugins: true`. Guessed names; never observed on a real profile or by Desktop |
| (c) `--import none`, source present | none (first connect); an existing CodeMie profile's recognised ones are carried | none on first connect; an existing profile's recognised ones are carried |
| (c2) `--import none`, resolved source is null (several user profiles, none applied/remembered, `pickSource` :157) | none new | both switches `true` (no-source branch), plus the account-plugins note |

- A reconnect rebuilds the file from scratch (`writeProfile`); plugin-like keys an existing CodeMie profile holds under unrecognised names (`unrecognisedPlugin` of the existing shape) are not carried (`compose` reads only `existingCodemie.marketplaces/switches/other`).
- Where tests pin keys: `CON/__tests__/desktop-connect.test.ts:330-331` (`profile.allowUserMarketplaces/allowUserPlugins === true`, other-provider path, no source), `:646` (`allowUserMarketplaces === true`, no user profile), `CON/__tests__/desktop-import.test.ts:339-366` (switch compose cases incl. override of existing `false`), `:418-445` (reconnect marketplaces), `:488-495` (v2 full fixture, 2 marketplaces imported), `TCD/__tests__/claude-desktop.profile.test.ts:158-184` (flat/v2 switch read via `UNCONFIRMED_KEYS` constants; :178-183 splits the v2 dotted names), `:487-520` (`writeProfile` and round trip, `plugins.marketplaces` v2). Tests that use the `UNCONFIRMED_KEYS.flat.*` constants follow a rename; those with literals (`pluginMarketplaces` at desktop-connect.test.ts:405,424; `allowUser*` at :330,331,646) do not.

**Purpose B: warn when the source's marketplaces will not be in the written profile (F3)**
- Computation: `CON/desktop-import.ts:224-229` `noteLostMarketplaces`, called only in the `else` of `accepted.has('plugins')` (:286-287) and only with `source !== null`. `lost` = source marketplaces whose JSON is not in `work.marketplaces` (so ones the existing CodeMie profile already holds are excluded); result = `lost` names + ALL `source.unrecognisedPlugin` names (not filtered by what the profile holds). Result field `ComposeResult.markerLossWarning` (:26).
- Text and print: `CON/desktop-connect.ts:394-396` `markerLossLine`; `:489` `if (first.markerLossWarning.length > 0) warn(...)`, after choosing and before `applyUnderLock` (no state file at that moment; test :403-419 pins this). `warn` pushes to `result.warnings` and calls `seams.print(line,'warn')` -> `printDesktopLine` (`connect-orchestrator.ts:785-787`) prints `⚠ <line>`.
- Which cases warn today:
  - plugins declined (`--import none`, `--import mcp`, no terminal, a "Skip"): warns when a source marketplace is not already in the CodeMie profile, or the source has any unrecognised plugin path. Observed in report cases 2 and 3.
  - plugins accepted, key unrecognised (real `allowedPluginMarketplaces`): NO warning; only `Not imported: ... not copied.` (report F3, cases 1, 4, bonus).
  - plugins accepted, a marketplace list present (recognised): none lost, no warning.
  - plugins accepted but layout mismatch (a3): no warning, listed as imported, written under the flat guessed key.
  - plugins accepted but sealed: not a case in code; `applyPlugins` has no sealed check.
  - reconnect that keeps older content: warning excludes marketplaces already held by the existing profile; unrecognised ones warn every run, accepted or not only when declined.
  - no source (`source === null`): no warning.
  - a declined connect where the source has no plugin content: no warning.
- Tests pinning: `CON/__tests__/desktop-import.test.ts:339-386` (`markerLossWarning` data: carry -> `[]`; declined -> `['acme/plugins','acme/more','plugins.extraRegistry']`; unrecognised alone -> `['pluginX']`; accepted + unrecognised -> `[]` plus a `skipped` row), `CON/__tests__/desktop-connect.test.ts:403-428` (text contains the name and "remove", printed before the state file exists, applied after; no terminal case), docs `docs/COMMANDS.md:127`, spec S-AC13 / story AC14a. No test pins the full text of `markerLossLine`.

**Purpose C: the connect summary, collision lines and disconnect summary (F4)**
- Connect: `CON/desktop-report.ts:47-54` `importedLines`: parts for mcp, marketplaces, settings only when non-empty; none -> `Imported nothing from "<label>".`; MCP with 0 imported is simply absent (report F4). Skipped rows `Not imported: item — reason.` (:64). Collisions: `:65-70` one `Name collision: "<name>" is also published by your organisation | a CodeMie default; that entry is kept and yours was not added.` per entry, uncapped. Built in `CON/desktop-import.ts:122-128` (case-insensitive via `reconcileManagedMcpServers`, `with` = org if the lowercase name is an org name else bundled), carried unchanged through `withoutDroppedImports` (`CON/desktop-connect.ts:291-306`, which only touches mcp/skipped). `reportLines` is called at `desktop-connect.ts:510`; the orchestrator prints every report line (`connect-orchestrator.ts:845`, `Restart ` line yellow). `verbose` does not filter them.
- Disconnect: `disconnect-orchestrator.ts:73-83` `describeImported(RestoreResult)` -> one dim line `CodeMie had imported[ from "<src>"]: MCP servers ...; plugin marketplaces ...; settings ...` or `CodeMie had imported nothing from your profiles.`; empty categories omitted. Data from `restoreUserProfile` (`CON/desktop-library.ts:351-370` `RestoreResult`, `:372-373` `NOTHING_IMPORTED`, `:409-455` `restoreByRecord`) which copies `record.imported`/`record.sourceProfile`. Record written by `nextRecord` (`desktop-connect.ts:313-338`): only names actually imported; unions with earlier runs on a reused profile.
- Tests: `CON/__tests__/desktop-connect.test.ts:605-628` (substring checks only: profile name, server, skipped name, `Heroes`, `organisation`, `127.0.0.1`, `Restart Claude Desktop`); `__tests__/disconnect-orchestrator.test.ts` ~:580-595 (`Applied profile: Mine`, `notes`, `someSetting`, `from "Mine"`), `:622` (`(left as it is)`); `CON/__tests__/desktop-library.test.ts:343-349,416,592` (RestoreResult data). No test pins `Imported nothing`, `CodeMie had imported nothing`, or the exact `Name collision:` / `Not imported:` text. Collision data is pinned in `desktop-import.test.ts:79,89,122,449-454,492`.

**Purpose D: print a connect error once (F5)**
- `connect-orchestrator.ts:852-857` `runClaudeDesktop` catch: logger.warn, `console.log(chalk.yellow('  Could not configure Claude Desktop: <msg>'))`, returns `{label, ok:false, error: message}`. `printFailures` (:772-778) prints `✗ <label> — <error ?? 'failed'>` for each result `!ok && !skipped`. `printFailures` callers: end of dispatch `:1424`, `failBeforeDispatch` `:1204-1207`, `verifySsoCredentials` `beforeExit` `:1278`, catch of the startup try `:1346`. Same double-print pattern exists for the other writers: `:919` VS Code, `:945` VS Code Claude Code, `:1041`, `:1067` Copilot, `claude-code-otlp-flow.ts:57`. A cancel returns `{ok:false, skipped:true}` (:816-819), which `printFailures` skips.
- Tests: `__tests__/connect-orchestrator.test.ts:1296-1310` (connectDesktop rejects 'disk full'; expects a log containing `✗ Claude Desktop`, exit 1), `:2466,2482` (`✗ Claude Desktop — Selected profile is missing CodeMie URL...`, this error comes from the analytics path `analytics-clients.ts:264`, not `runClaudeDesktop`), `:1186-1196` (cancelled prints `cancelled, nothing changed`, exit 0). `Could not configure Claude Desktop` is pinned by no test (only a negative check for the VS Code Claude Code extension, :1944). Neighbouring pins of `✗ <label> — ...`: :2256, :2308 (VS Code Claude Code), :1779.

**Purpose E: the source picker (F6)**
- Prompt: `prompts/desktop-import.ts:46-49` `buildSourceMessage`: `Claude Desktop has N gateway profiles and none is applied. Import from which one? (<names, max 12 then "and K more">)`; `:57-65` `askList` (inquirer `list`, no extra choices; returns `null` when the error name is `ExitPromptError`/`AbortPromptError`, other errors rethrown); `:71-73` `pickSource(names)`: choices = `names.map(name => ({name: displayName(name), value: name}))`; returns the chosen raw name or `null`.
- Caller: `CON/desktop-connect.ts:137-176`. Reaches the prompt only when: no `--from`, more than one user candidate, none of them applied, applied profile is not CodeMie's, `import !== 'none'`, and `interactive` (else a `ConfigurationError` at :163-168, which also says "none is applied"). Labels are `labelOf(name,id)`, disambiguated with `[id]` on duplicates (:169-172). `null` or an unmatched label -> `{source:null, cancelled:true}` -> `connectDesktop` returns `status:'cancelled'` before any read of models/org or any write (:476) -> orchestrator prints `Claude Desktop: cancelled, nothing changed` (:816-819). "Applied" test is `appliedConfigId(library.meta)` among user candidates, so a legacy or other-kind applied profile reads as "none is applied" (report case 8: Legacy applied).
- The existing decline path: `--import none` (`parseImportOption` `prompts/desktop-import.ts:25-38`, `index.ts:350-352`, `connect-orchestrator.ts:166`) -> `chooseCategories` :185 `accepted = {}`. When several candidates and none applied, `pickSource` :157 returns `record.sourceProfile.id`, then `previousAppliedId`, else `null` (no question). With `source = null` the run takes the no-source branch: both switches on, `ACCOUNT_PLUGINS_NOTE`, no `Imported ... from`, and no marketplace-loss warning (see table (c2)). With a source and `--import none` (applied or single profile): source kept, accepted empty, loss warning, `Imported nothing from "<label>"` (report case 2).
- Tests: `CON/__tests__/desktop-connect.test.ts:230-236` (pickSource called with `['Alpha','Beta']`), `:380-390` (null -> cancelled, library unchanged), `:260-270` (not asked cases); `prompts/__tests__/desktop-import.test.ts:31-34,62-90` (message control chars, value = raw name, `null` on both close errors); harness default `pickSource` returns `names[0]` (`desktop-connect.harness.ts:97`). The wording `none is applied` is pinned by no test.

**Other touched code (not named above)**
- `index.ts:341-352` (option text for `--from`/`--import`); `connect-orchestrator.ts:164-166,789-815` (options passed through, `DESKTOP_IMPORT_PROMPTS` :783).

### Decisions Already in the Code
- Plugin keys held behind an UNCONFIRMED merge gate, with fail-visible naming of any unmapped plugin-like key: `TCD/…profile.ts:102-104`, `:273-276`; recorded in spec (AR-1, Q5, "Unconfirmed profile keys") and S-AC6; alternative: none; reason: no real profile at spec time. The fail-visible rule is why F2 shows `plugins (1): allowedPluginMarketplaces` and a skip row instead of silent loss.
- Marketplaces and switches carried together under one category (`plugins`): `docs/COMMANDS.md:122`, `applyPlugins` :215-218; recorded in story D3/spec; alternative: separate categories (none found).
- Layout rule: existing CodeMie profile keeps its layout; new takes v2 only when importing from a v2 source with something accepted (`composeLayout` :192-195, spec AR-2). `applySettings` honours it by skipping mismatched settings; `applyPlugins` does not.
- No-source: switches forced true, existing switches ignored (`desktop-import.ts:289-291`, follow-ups CR-015, `docs/superpowers/tasks/2026-12-01-claude-desktop-import-followups/plan.md:53`).
- The loss warning is computed in the pure `compose` and printed from `connectDesktop` before apply (spec step 6, story AC14a). Chosen so it precedes any write; no recorded alternative.
- `null` from a prompt means closed; `false` means Skip (`prompts/desktop-import.ts:56,75`), and a closed prompt aborts with nothing written (spec step 5).
- Errors: writers return `TargetResult` and `printFailures` is the single end-of-run list (spec §3.4, `connect-orchestrator.ts:751-778`); each writer also prints its own `Could not configure ...` line (convention in 5 writers).
- Display convention: every profile-derived name goes through `displayName` (`desktop-import.ts:44`); pinned by tests (`desktop-connect.test.ts:~625-650`, prompts tests).
- Data stored vs needed: `DesktopState.imported` holds names only (no per-category counts of offered/collided items), so disconnect can only restate what was imported (`desktop-library.ts:46-55`).

### Task Statements Checked Against the Code
- "profile stores marketplaces under flat `allowedPluginMarketplaces`, list of {source:'github',repo}" -> unverified in the repo (no flat real fixture); the report's key list (Full, line 57) and F2 output confirm it, and the v2 fixture's `plugins.marketplaces` has the same entry shape.
- "the code maps `pluginMarketplaces`" -> holds (`profile.ts:107`, read :306, written :482).
- "the report found no plugin-switch key in any real profile" -> consistent with the repo: neither v2 fixture holds `plugins.allowUser*`; flat switch names remain guesses.
- "the no-source branch writes both switches" -> holds (`desktop-import.ts:289-291`; tests `desktop-connect.test.ts:330,646`), under the guessed names.
- "the warning is computed only in the else of accepted.has('plugins')" -> holds (:286-287); also only when `source !== null`.
- "desktop-connect.ts 513, desktop-library.ts 470" -> holds (`wc -l`). The 500 cap is a guide rule (`.ai-run/guides/standards/code-quality.md:97`); no `max-lines` rule found in `eslint.config.mjs`.
- Story D13 / AC6 ("installed plugins stay when the CodeMie profile lists the same marketplaces", "come back afterwards") -> contradicted for the return path by report F1 (live Desktop); story AC6 relies on the marketplace key being carried, which today it is not for the real key (keeps `unrecognisedPlugin` skip in place: consumers `desktop-report.ts:29`, `desktop-import.ts:219-221,228`).
- Spec Q5/"Unconfirmed profile keys" ("no v2 name is known") -> contradicted for the marketplace list (`plugins.marketplaces` confirmed in the v2 fixture and already in `V2_KEYS`); still open for the v2/flat switch names.
- `--import none` "maps onto Import nothing" -> the path exists, but it yields different outcomes depending on whether a source resolves (see table (c)/(c2)).

### Consumers of Changed Contracts
Contract: marketplace key name / `UNCONFIRMED_KEYS.flat`, `NormalizedProfile.marketplaces|switches|unrecognisedPlugin`.
- Readers: `profile.ts:306-311` (flat), `:334-345` (v2); `listSource` (`desktop-import.ts:84`); `categoryItems` (`desktop-report.ts:28-29`); `compose` (`:216-228,284-291`); `writeProfile` (`profile.ts:465-467,482-484`).
- Tests with literals (not following a constant): `desktop-connect.test.ts:330,331,405,424,646`; with constants: `claude-desktop.profile.test.ts:169-171,178-179`.
- Docs: `docs/COMMANDS.md:122,127,136`; spec/story text (S-AC6, S-AC10, S-AC13).
Contract: category label `plugin marketplaces and plugin switches` -> `prompts/desktop-import.ts:17`; test `prompts/__tests__/desktop-import.test.ts:50` only checks substring `plugin marketplaces`.
Contract: `ComposeResult.markerLossWarning` -> producer `desktop-import.ts:228`; consumer `desktop-connect.ts:489`; tests `desktop-import.test.ts:350,372,379,385`.
Contract: `ComposeResult.imported` / `DesktopState.imported` shape -> `desktop-report.ts:48`, `desktop-connect.ts:320-335`, `desktop-library.ts:53,112,126,372`, `disconnect-orchestrator.ts:75-82`; tests `desktop-library.test.ts:73,343,349,416,592`, `desktop-connect.test.ts:782`, `disconnect-orchestrator.test.ts:549`.
Contract: `TargetResult.error` + `Could not configure ...` lines -> `printFailures` (5 callers above), `connect-orchestrator.test.ts:1309,2466,2256,2308`.
Contract: `DesktopConnectSeams.prompts.pickSource(names): Promise<string|null>` -> `desktop-connect.ts:71,173`, `connect-orchestrator.ts:783`, harness :97, `desktop-connect.test.ts:81,100,143`. Its return maps label back via `labels.indexOf`.

### Architecture and Layers Affected
- CLI/orchestration: `connect-orchestrator.ts`, `disconnect-orchestrator.ts`, `index.ts`.
- Prompts: `prompts/desktop-import.ts` (inquirer, seam-injected).
- Connector: `connectors/desktop-connect.ts` (flow), `desktop-import.ts` (pure compose), `desktop-report.ts` (pure text), `desktop-library.ts` (state, lock, apply, restore).
- Telemetry/profile layer: `TCD/claude-desktop.profile.ts` (key table, normalise, emitter).

### Integration Points
- Desktop's own files under `configLibrary` (profile JSON, `_meta.json`) and `~/.codemie/proxy/desktop-profile-state.json`; the managed-MCP marker. Plugin installs live outside the profile (report F1): not read or written by CodeMie anywhere (grep of `cowork_plugins`: none in src).

### Patterns and Conventions
- ES modules, `.js` import suffix, `@/` alias, `displayName` on shown names, pure compose/report modules, seams for prompts, errors as `ConfigurationError` with "No file was changed."
- File size: guide cap 500 lines (`code-quality.md:97`). Sizes: `desktop-connect.ts` 513, `desktop-library.ts` 470, `desktop-import.ts` 298, `desktop-report.ts` 77, `prompts/desktop-import.ts` 81, `profile.ts` 489, `connect-orchestrator.ts` 1436, `disconnect-orchestrator.ts` 425. Tests: `desktop-connect.test.ts` 906, `.managed-mcp` 360, `.marker` 437, `.profile` 328, harness 122.
- Self-contained blocks of `desktop-connect.ts` (all file-private, used only inside it unless noted): source pick `names`/`chooseCandidate`/`pickSource` :99-176 (~78 lines; uses `labelOf`, `displayName`, `Library`, `ProfileKind`); `classifyLibrary` :226-247 (~22); `withoutDroppedImports` + `emptyImported` + `nextRecord` :285-338 (~54; first is pure on `ComposeResult`); `markerLossLine` :394-396; `logApplied` :398-404; `buildProfile` :432-446; `chooseCategories` :178-198. `DesktopConnectResult`/`Options`/`Seams` are exported types (:56-95) imported by the orchestrator and tests.
- Blocks of `desktop-library.ts`: restore (`RestoreOutcome`, `RestoreResult`, `restoreByName`, `restoreByRecord`, `restoreUserProfile`) :351-470 (~120 lines; consumer `disconnect-orchestrator.ts:19,106`, tests `desktop-library.test.ts`); legacy discovery :98-130,170-190; state parse :98-155.
- `desktop-report.ts` already holds report text and `PROJECTS_STATEMENT`; `desktop-import.ts` holds `displayName` and the pure compose.

---

## 3. Documentation Findings

### Guides and Architecture Docs
- `.ai-run/guides/testing/testing-patterns.md` (Vitest; co-located `__tests__/*.test.ts`; nested `describe`, one concept per `it`, `vi.mock` at module level, `vi.spyOn` + restore); `.ai-run/guides/standards/code-quality.md:97` (500-line cap). `docs/COMMANDS.md:118-140` (import categories, warning, picker, non-interactive behaviour, disconnect report).
- Story/spec: `docs/superpowers/tasks/2026-11-26-claude-desktop-gateway-import/{story,spec}.md` (AC1, AC4, AC6, AC10, AC14a, AC15, S-AC6/10/13; spec "Unconfirmed profile keys" risk); follow-ups: `docs/superpowers/tasks/2026-12-01-claude-desktop-import-followups/`.

### Architectural Decisions
- Spec AR-1 (merge gate + fail-visible warning), AR-2 (layout), D3, D10, D13, D15, D16 (see Section 2).

### Derived Conventions
- Output lines from pure helpers; connect prints live via `seams.print`; orchestrator owns exit code and the failure list.

---

## 4. Testing Landscape

### Existing Coverage
- Listed per purpose in Section 2. Suites: `connectors/__tests__/desktop-connect*.test.ts` (4 files), `desktop-import.test.ts`, `desktop-library.test.ts`, `prompts/__tests__/desktop-import.test.ts`, `__tests__/connect-orchestrator.test.ts`, `__tests__/disconnect-orchestrator.test.ts`, `TCD/__tests__/claude-desktop.profile.test.ts`.

### Testing Framework and Patterns
- Vitest. Harness `desktop-connect.harness.ts` (`useConnectHarness()`): temp base dir, `CODEMIE_HOME` stubbed, `seed(meta, profiles)`, `seams()`, `options()`, `connect()` (default `--import none`), `codemieProfile()`, `servers()`, `records()`, `snapshotLibrary()`, `daemonState()`. `desktop-connect.test.ts` keeps its own setup (own `pickSource`/`confirmCategory` `vi.fn`, `userProfile()` :38-48 flat profile with `someSetting`) and does not use the harness; the other three desktop-connect files do. `desktop-import.test.ts` builds shapes with a local `shape()` helper and loads fixtures from the fixtures dir. Orchestrator tests mock `connectDesktop` and read `console_.log()` / `printed()`.
- Project policy (AGENTS.md): tests only on explicit request; this task explicitly asks for failing tests first.

### Coverage Gaps
- No test with a real flat profile holding `allowedPluginMarketplaces`; no test pins the flat real key, the layout-mismatch plugin write (a3), `--import none` with source null (c2), the exact loss-warning text, the accepted-but-unrecognised warning, `Could not configure Claude Desktop`, the `none is applied` wording, or a disconnect/connect summary line for MCP with zero imported.

---

## 5. Configuration and Environment

### Environment Variables
- `CODEMIE_HOME` (stubbed in the harness), `CODEMIE_AUTO_UPDATE=false` (report 2.1: testers should set it; not code in scope), `CODEMIE_NO_PROMPTS` (part of `canPromptForProject()`, spec step 5).

### Configuration Files
- `configLibrary/*.json`, `_meta.json`, `~/.codemie/proxy/desktop-profile-state.json`, `desktop-managed-mcp-state.json`. CLI options `--from`, `--import` at `index.ts:348-352`.

### Feature Flags and Deployment Concerns
- None found for this area.

---

## 6. Risk Indicators

- Speculative: the flat switch names `allowUserMarketplaces`/`allowUserPlugins` and the v2 switch names are still guesses; the report found no switch key on any real profile, so case (b) writes keys no real profile has shown (`desktop-import.ts:289-291`, `profile.ts:109,112-113`).
- Existing mechanism for the same purpose kept in place by the task statement "recognise `allowedPluginMarketplaces` (and keep `pluginMarketplaces` as alias)" would leave the guessed flat name in `UNCONFIRMED_KEYS`, consumed by the literal-key tests (`desktop-connect.test.ts:330,331,405,424,646`); see Section 2 "Consumers".
- Layout mismatch (a3) writes marketplaces under the flat guessed key with no warning and no skip row (`applyPlugins` has no layout check); reported as imported.
- `--import none` resolves differently with and without a source (table (c)/(c2)): without a source it turns both switches on and gives no loss warning for the unlisted user profiles.
- Plugin-like keys on an existing CodeMie profile that are unrecognised are dropped on every reconnect (`writeProfile` builds anew); F7 shows Desktop rewrites that file.
- Size: `desktop-connect.ts` (513) and `desktop-library.ts` (470) have no headroom; `desktop-connect.test.ts` is 906 lines.
- `Could not configure ...` double print is shared by 5 other writers (`connect-orchestrator.ts:919,945,1041,1067`, `claude-code-otlp-flow.ts:57`); a change confined to Desktop leaves the others; `printFailures` is also reached from pre-dispatch failures where no earlier line was printed.
- `printFailures` text `✗ Claude Desktop — ...` is pinned (`connect-orchestrator.test.ts:1309,2466`); the yellow line is not.
- F1 (plugins deleted by Desktop, not restored) depends on live Desktop behaviour that the repo cannot confirm; the report asks for a re-test after F2.

---

## 7. Summary for Complexity Assessment

The findings touch five layers: the profile key table and emitter (`claude-desktop.profile.ts`), the pure compose/report modules (`desktop-import.ts`, `desktop-report.ts`), the connect flow (`desktop-connect.ts`), the prompts (`prompts/desktop-import.ts`) and the two orchestrators. F2 and F3 are tied: the real flat key falls through the fail-visible path into `unrecognisedPlugin`, which is skipped when plugins are accepted, and the loss warning is computed only when plugins are declined. On disk today a real flat profile yields no marketplace and no switch key in any of cases (a) and (c); only the no-source path writes the two guessed switch keys; a v2 source into an existing flat CodeMie profile writes the guessed flat marketplace name.

Novelty is low (existing patterns, pure functions, seams). The surface is roughly 8 source files and 6-7 test files, but `desktop-connect.ts` (513) and `desktop-library.ts` (470) are at or over the 500-line guide cap, so anything added there needs a block moved out first; self-contained candidates are listed in Section 2. Test coverage is strong for the current behaviour but pins the guessed key names with literals and does not pin most of the output text, so the failing-test-first pattern needs new cases rather than edits for F3 to F6.

The main risks are the unconfirmed switch names (nothing real to test against), the three places plugin copy can silently diverge (unrecognised key, layout mismatch, no source), the two different outcomes of `--import none`, and the shared `Could not configure ...` convention across writers.

---

## 8. External References

- `/mnt/c/Users/OleksandrTsyganok/Downloads/codemie-desktop-import-test-report.md`: resolved, read fully. Facts used: Full profile top-level keys include `allowedPluginMarketplaces` (value: list of repos `anthropics/claude-plugins-official`, `anthropics/claude-for-legal`; report line 57, 91); no plugin-switch key in any real profile (report line 76); F2 console output (`plugins (1): allowedPluginMarketplaces`, `Not imported: allowedPluginMarketplaces — plugin setting this tool does not recognise; not copied.`); F3 (`⚠ Not importing plugin marketplaces: allowedPluginMarketplaces. Desktop will remove the plugins installed from them when it restarts.` only on decline); F4 (summary omits MCP when 0 imported; 43 collision lines, 36 org + 7 bundled, `notion` vs `Notion`); F5 (`  Could not configure Claude Desktop: <msg>` then `✗ Claude Desktop — <msg>`); F6 (`Claude Desktop has 2 gateway profiles and none is applied. Import from which one? (Foundry Proxy, Full profile with all settings)`, Legacy was applied, Ctrl+C is the only decline); F1 (plugin store outside the profile; Desktop deleted installs when CodeMie Proxy was applied).
- `docs/superpowers/tasks/2026-11-26-claude-desktop-gateway-import/story.md` and `spec.md`: resolved, read for AC4, AC6, AC10, AC14a, AC15, D13, S-AC6/10/13, "Unconfirmed profile keys".
