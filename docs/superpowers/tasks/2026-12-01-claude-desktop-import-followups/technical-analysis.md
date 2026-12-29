# Technical Research

**Task**: claude-desktop proxy-connect gateway-profile managed-mcp import
**Generated**: 2026-12-01
**Research path**: filesystem

---

## 1. Original Context

Address 8 deferred code-review follow-ups of Jira EPMCDME-17807 (Claude Desktop gateway import), each with a failing test. The review record with every finding's problem, impact and recommended fix is docs/superpowers/tasks/2026-11-26-claude-desktop-gateway-import/code-review-final.json (ids CR-011, CR-012, CR-013, CR-014, CR-015, CR-018, CR-020, CR-021); the approved design is spec.md and the requirements are story.md in the same folder. IMPORTANT: the record's file:line numbers predate the merge of origin/main into this branch (HEAD 17230456), so re-locate each finding in the merged code and say whether it still applies as written.

The eight findings, grouped as the user agreed:
1. src/cli/commands/proxy/connectors/desktop-import.ts: CR-013 (an MCP server holding a `__sealed__:` value is copied unchecked; it must be skipped and named in `skipped` with the reason), CR-014 (nameless MCP servers collapse under key 'undefined'; key them by JSON text, and name dropped or unreadable entries in `skipped`), CR-015 (with no source profile both plugin switches must be written true, S-AC10; today an existing false is kept; the unconfirmed-keys block stays as is).
2. src/cli/commands/proxy/connectors/desktop-connect.ts: CR-012 (the managed-MCP names list is grown before applyCodemieProfile can throw; read previouslyManaged under the lock and narrow the marker back on failure so 'No file was changed' is true; the merge replaced the old marker with upstream's per-config marker with sha256 fingerprints, so say how the journal in beforeWrite/afterWrite/onFailure behaves now and whether CR-012 still exists), CR-011 (nextState unions record.imported even when the recorded CodeMie profile was replaced; union only when the reused profile is present).
3. CR-018 (src/cli/commands/proxy/connectors/desktop-library.ts: restoreUserProfile reads the whole library strictly, so one corrupt unrelated profile blocks disconnect; read only _meta.json plus the recorded and previous profile files), CR-021 (src/telemetry/clients/claude-desktop/claude-desktop.gateway.ts readDesktopAppliedState returns namesGateway:false for entry-unreadable against its own comment; make it true; only two consumers read namesGateway: decideDesktopRoute in src/cli/commands/proxy/claude-client-config-state.ts and followTracked via DesktopConnection in src/telemetry/runtime; confirm that list and what changes for each), CR-020 (--from and --import are accepted on every proxy connect and silently ignored when the Claude Desktop route is not active, e.g. --vscode alone or a Desktop skip; find where the route is decided and where the warning belongs).

Do not research CR-008/009/010/016/017/019/022. Facts only: where each thing lives now, who calls it, what tests exist and how they are written (real temp dirs, injectable baseDir), and the repo test conventions in .ai-run/guides/testing/testing-patterns.md. Note the platform quirk: tests/integration/completion/documented-setup.test.ts fails on this machine only because /etc/bash_completion.d sets a default loader; unit tests are unaffected.

---

## 2. Codebase Findings

All paths below are under `/home/leksandrsyganok/codemie-dev/codemie-code/`. `CP` = `src/cli/commands/proxy`, `CON` = `src/cli/commands/proxy/connectors`, `TCD` = `src/telemetry/clients/claude-desktop`. Review record: `ts` field `reviewed_head` = de69de83; all eight are `status: wont-fix`, disposition `fix-later`. The last merge (17230456) changed desktop-connect.ts, desktop-library.ts, connect-orchestrator.ts, index.ts; it did NOT change desktop-import.ts, claude-desktop.gateway.ts or claude-client-config-state.ts since 025ab497.

### Existing Implementations

**P1. What an MCP server import keeps and skips (CR-013, CR-014)**
- `CON/desktop-import.ts:101` `importMcp` (record said :101, still :101). Builds managed entries from `managed.org`/`bundled` (`toManagedEntries` :87, drops entries without a non-empty string name), calls `reconcileManagedMcpServers(source.mcpServers, managedEntries, [])` (`CON/desktop.ts:751`), takes `servers.slice(managedEntries.length).filter(isRecord)` as kept (:108). `dropped` names become `collisions` (named) or `skipped` item `(no name)` (name `''`, reason "no name and the address of a managed server", `desktop.ts:710`).
- `containsSealedValue` (:70, prefix `__sealed__:` after `trimStart`) is called only in `applySettings` (:208), reason text `'sealed value Desktop encrypted for the source profile; it cannot be copied'`. Not called for MCP servers or marketplaces. CR-013 applies as written.
- `applyMcp` :177-183: `mergeByKey(work.mcpServers, outcome.servers, (server) => String(server.name))` at :179 (record said :174). `mergeByKey` (:120) is also used for `work.mcpServers` seeded from the existing CodeMie profile (:247), so existing nameless servers share the key `'undefined'` too. `serverName` (:54) shows nameless as `(no name)`; `imported.mcp` therefore may list `(no name)` several times. CR-014 key problem applies as written.
- Dropped/unreadable entries never reach desktop-import: `TCD/claude-desktop.profile.ts:234-244` `readLists` sets `mcpServers: mcp.parsed ? mcp.servers.filter(isRecord) : []` (non-object entries and an unparseable list vanish at normalisation). `NormalizedProfile` has `hostsUnreadable?: boolean` (:32) for hosts only; no equivalent flag for the MCP list. `parseListValue` is `profile.ts:168`. So the shape handed to `compose` carries no trace of either.
- `skipped` consumers: `CON/desktop-report.ts` (`reportLines`, "Not imported: item — reason."), and `withoutDroppedImports` in `CON/desktop-connect.ts:295` which appends to `skipped` and removes lost names from `imported.mcp` by exact name.

**P2. Plugin switches with no source (CR-015)**
- `CON/desktop-import.ts:259-264` (record :210): `source === null` branch sets `work.switches = { userMarketplaces: work.switches.userMarketplaces ?? true, userPlugins: work.switches.userPlugins ?? true }`. `work.switches` starts from `existingCodemie?.switches` (:249), so an existing `false` is kept. Applies as written. With a source and plugins accepted, `applyPlugins` (:185) spreads `source.switches`; with a source and plugins declined, switches stay as the existing profile has them.
- Switch keys: `TCD/claude-desktop.profile.ts:104-109` (`allowUserMarketplaces`, `allowUserPlugins`, v2 `plugins.allow*`); writes at :459-460 (v2 uses `UNCONFIRMED_KEYS.v2`) and :476-477. That block is not part of the task.
- `source` is null when the library has no user gateway profile, or several with none known (`pickSource`, `CON/desktop-connect.ts:135-174`), so it is also reached on a reconnect.

**P3. Managed-MCP marker journal around the profile write (CR-012)**
- `CON/desktop-connect.ts:357-396` `applyUnderLock` runs `applyCodemieProfile` (`CON/desktop-library.ts:305`) under `withDesktopLock` (:156 -> `withDesktopConfigLock(getManagedMcpStatePath(), fn)`, `desktop.ts:936`). Hooks (`ApplyArgs`, library.ts:73-77):
  - `beforeWrite(profileId)` (connect.ts:377): if `orgFetchSucceeded`, `writeManagedMcpRecord(marker, profileId, { managedNames: union(history.managedNames, reconciled.managedNames), fingerprints: reconciled.priorFingerprints, pendingFingerprints: reconciled.fingerprints })`.
  - `afterWrite` (:385): record with exact `reconciled.managedNames` / `reconciled.fingerprints`.
  - `onFailure` (:389): puts back `{managedNames, fingerprints}` of `history` when `history.tied`, else `null` (drops the record), `.catch(() => undefined)`.
- Where the hooks run inside `applyCodemieProfile` (library.ts:305-349): `readLibrary`, `assertSourceUnchanged` (throws "changed while CodeMie was preparing ... No file was changed"), `classifyAll`, `resolveCodemieId` (pin check throws "configuration changed while connecting ... No file was changed") all run BEFORE `await args.beforeWrite?.(profileId)` (:333). `onFailure` is called only when `writeInOrder` (profile file, state file, `_meta.json`) throws (:339-341). `beforeWrite` and `afterWrite` throwing are outside that try: no `onFailure` for them.
- Old shape for comparison (025ab497 `applyUnderLock`): `readManagedMcpState` and `writeManagedMcpState(union)` ran inside the lock BEFORE the `try`, so a source-changed/pin throw left the grown list. Now the marker is not written until the target is chosen and checked, so the two abort checks named in CR-012 no longer grow state. What remains of the record's wording:
  - `history` is read by `readManagedMcpState(marker, codemieId, true)` at connect.ts:495-497, outside the lock, keyed by `codemieId` from the pre-lock read (`firstOfKind(kinds,'codemie')`, :485). The profile id apply finally writes (`profileId` passed to hooks) can differ (a new UUID when no CodeMie profile exists, resolver result under the pin). `reconcileManagedMcpServers` (:498) is also computed pre-lock from that history.
  - A write failure restores the marker to `history` as read pre-lock; the failure error text from `writeInOrder` (library.ts:283) says which files were written and that Desktop's applied profile is unchanged unless `_meta.json` was written; it does not say "No file was changed".
- Marker store: `desktop.ts:802-933` (`configs` map per config id, `ManagedMcpHistory.tied`, `NO_MANAGED_MCP_HISTORY` :828, `readManagedMcpState` :886, `writeManagedMcpRecord` :908, atomic tmp+rename, file removed when no record is left).
- `beforeWrite`/`afterWrite`/`onFailure` are not named in any test file (grep across `src/` and `tests/`). The marker is covered only through `connectDesktop` in `CON/__tests__/desktop-connect.test.ts` (describe "merged with the upstream writer", :607-722, e.g. :615 reads the marker JSON `configs[id].managedNames/fingerprints`).

**P4. The import record `imported`/`sourceProfile` kept across connects (CR-011)**
- `CON/desktop-connect.ts:317-342` `nextRecord(baseDir, source, composed, record, reused)`; call at :507 `nextRecord(baseDir, source, composed, record, existing !== undefined)`. `existing` = `library.profiles.get(firstOfKind(kinds,'codemie'))` (:485-486). The unions use `reused ? earlier.x : []` (:335-337); `earlier`/`keptSource` also empty when not reused (:326-327).
- In the record's reviewed head (6bee78a7) the union was unconditional (`record?.imported.mcp`); de69de83 (the reviewed-head) and HEAD already carry `reused`. As written, "unions record.imported even when the recorded CodeMie profile was replaced" does not hold at HEAD for the replaced-recorded-profile case traced: `classify` (`TCD/claude-desktop.profile.ts:399-416`) returns `'codemie'` for the recorded id only while it is a loopback gateway with local/sealed key, and the name rule applies only when the record is null or `codemieProfileId === null`. A record naming an edited-away/missing id therefore yields no `'codemie'` profile, `existing` is undefined, `reused` false, nothing unioned. NOT verified by running code. Residual: `reused` means "some profile is CodeMie's", not "the profile the record names"; with `codemieProfileId: null` in the record (set by `restoreByRecord` :419 `record-dropped`) and a profile found by name, `record.imported` is still unioned (record kept by design, `RestoreResult.imported`).
- Existing coverage: `desktop-connect.test.ts:477` (union across reconnects), :511 (records the state), :592 (recorded profile edited into a user gateway; asserts only the warning text and that the file is unchanged).

**P5. Strict library read on disconnect (CR-018)**
- `CON/desktop-library.ts:458` `restoreUserProfile(baseDir, localKey?)` (record said :407, restore path now :388-470). Under `withDesktopLock`: `readDesktopState`, then `readLibraryForRestore` (:388) which calls `readLibrary` (`TCD/claude-desktop.library.ts:70`) and, when it throws, returns null (-> `NO_RECORD`, left to the in-place remover) only if there is no record or `record.codemieProfileId === null`; otherwise rethrows.
- `readLibrary` (:70-96) reads `_meta.json` then every `entries[]` profile file via `readJsonObject`; any missing/unreadable/non-JSON/non-object file or an entry without a string `id` throws `ConfigurationError` naming the path, "No file was changed.".
- What the restore code then uses from `Library`: `library.meta` (appliedId, entries, written back with every unknown field), `classifyAll(library, record, key)` over all profiles (:241), `kinds.get(appliedId)`, `kinds.get(codemieId)`, `kinds.get(previous)`, and `nameOf(library, id)` = `library.profiles.get(id)?.name` (:375; the name originates from the meta entry, `library.ts:89`). `restoreByName` (:401) needs only the applied profile's kind. A lenient single-file read exists for the applied entry only: `readAppliedProfile` (`library.ts:118`, never throws, tells 6 failure kinds). No existing function reads an arbitrary subset of listed profiles.
- Single caller: `CP/disconnect-orchestrator.ts:106` `disconnectClaudeDesktop` (catches, prints "✗ Claude Desktop — message", sets `process.exitCode = 1`). Existing tests of restore: `CON/__tests__/desktop-library.test.ts:414-600` (describe "restoreUserProfile"; `seedConnected()` :432, `writeRecord()` :421; line 556 "no record, library that cannot be read is left to the in-place remover" uses a listed-but-missing file). No test with a corrupt unrelated sibling on disconnect.

**P6. What "Desktop's applied entry names a gateway" is, and who reads it (CR-021)**
- `TCD/claude-desktop.gateway.ts:83-112` `readDesktopAppliedState`; case `'entry-unreadable'` at :101-102 returns `{ gateway: null, namesGateway: false, applied: 'unreadable' }` (record said :101, still :101). The doc comment of `namesGateway` (:62-70) says an unreadable entry "is told apart by readDesktopAppliedState" and the in-function comment at :99 says "What cannot be read is not taken for 'no gateway'". Pre-branch main returned `namesGateway: true` for any non-ENOENT failure (including a corrupt entry file). `entry-unreadable` covers a file that fails to read for a reason other than ENOENT, invalid JSON, and valid JSON that is not an object (`library.ts:132-138`).
- Readers of `namesGateway` (grep of `src/`): confirmed exactly two production consumers plus a default:
  1. `CP/claude-client-config-state.ts:188-200` `decideDesktopRoute`: `state.gateway` -> refresh/route; `applied` `loopback-gateway`/`foreign-gateway` -> `'route'`; then `if (state.namesGateway || (await hasAppliedProviderConfig(desktop3pDir))) return 'skip-other-gateway'`. `hasAppliedProviderConfig` (:162-176) returns true for `entry-unreadable`, `entry-missing`, `unsafe-id`. So for `entry-unreadable` today the result is `'skip-other-gateway'` through the second operand; with `namesGateway: true` it would be the same result through the first. For `entry-missing` (`applied:'none'`, namesGateway false) the second operand also says true (unchanged).
  2. `src/telemetry/runtime/DesktopConnection.ts:13,33-36` field `namesGateway` (default true; set true before each poll's read, replaced with the read's value; stays true when the reader throws). Read in `src/telemetry/runtime/DesktopTelemetryRuntime.ts:227` `followTracked`: `if (this.trackedSessions.size === 0 || this.connection.namesGateway) return;` (comment :224-226: another gateway serves the session, so it is not followed). With `entry-unreadable` today: false -> tracked sessions keep being followed in a not-connected poll; with true -> they are not followed.
  - Via `readDesktopGatewayState` (:115): its only production caller is `DesktopConnection` (default reader, `readDesktopGateway?` seam in `src/telemetry/runtime/types.ts:33`). `readDesktopGatewayConfig` (:125) drops `namesGateway`; callers: `CP/analytics-clients.ts:364`, `CP/client-targets.ts:111`, `CON/desktop.ts:1489` (`readDesktopGateway`) and through it analytics-connectors.ts:115, analytics-clients.ts:307, analytics-targets.ts:237, analytics-delivery-lines.ts:32, connect-orchestrator.ts:289. These read `gateway` only and are unaffected by the flag.
- Existing tests: `TCD/__tests__/claude-desktop.gateway.test.ts` (temp `baseDir`, `writeLibrary(meta, applied?)` helper :35-39): `readDesktopAppliedState` :140-163; line 155 asserts `{ gateway:null, namesGateway:false, applied:'unreadable' }` for a corrupt applied entry (`'{nope'`) — the assertion that encodes the current behaviour; `readDesktopGatewayState` table :102-137. Route decision: `CP/__tests__/claude-client-config-state.test.ts:132-243` (`applyConfig`, `desktop3pDir`/`desktop1pDir` injectable via seams; :228-235 cover `[]` entry -> `skip-other-gateway`). Follow-tracked: `src/telemetry/runtime/__tests__/DesktopTelemetryRuntime.test.ts` (readers inject `{gateway, namesGateway}` at :125, :2537, :2558; no test passes a real corrupt entry); also `...start.test.ts:88`, `cowork/__tests__/DesktopTelemetryRuntime.cowork.test.ts:34,110`.

**P7. Where `--from`/`--import` are accepted, carried and used (CR-020)**
- Options declared on `connect`: `CP/index.ts:348-353` (`--from <profile>`, `--import ...` with `parseImportOption`, help text says "With --claude-desktop (or --claude-otlp)"). Passed unconditionally at :405-406 into `connectTargets`. `UnifiedConnectOptions` has `from`/`import` (:178-179). `--claude-otlp` implies `claudeDesktop` (source `implied`); `explicitRoutes.claudeDesktop` is `getOptionValueSource('claudeDesktop') === 'cli'` (:410-413).
- Orchestrator: `CP/connect-orchestrator.ts` `ConnectOptions.from/import` :163-165; used only at :1366 `runClaudeDesktop(state, verbose, desktopConfigFile, { from: opts.from, import: opts.import })` (:792), gated by `if (activeTargets.claudeDesktop)` (:1365). `ConnectOptions` is also built by tests directly (`connectTargets({ targets: {...}, from, import })`).
- Where `activeTargets.claudeDesktop` becomes false after being requested: (a) `resolveClaudeRoutes` :205-244, Desktop block :226-241 — `decideDesktopRoute()` `skip-1p`/`skip-other-gateway` -> `activeTargets.claudeDesktop = false` + "– Claude Desktop: skipped — ..." line (only for the implied/aggregate case: `members.has('claudeDesktop') && !explicitRoutes?.claudeDesktop`); called at :1193; (b) `failDesktopWithoutCodeMieUrl` (`CP/analytics-clients.ts:257-270`, called :1242) for an aggregate under a profile with no CodeMie URL; (c) `dropDeclinedClaudeRoutes` (:251-265) after a declined analytics confirmation; (d) never set when Desktop was not requested at all (`--vscode` alone: `targets.claudeDesktop` false from the start).
- Existing "has no effect" notes for ignored flags, all at the top of `connectTargets` before any async work: `CP/connect-orchestrator.ts:1177-1187` (`--insiders` :1177-1180, `--model` :1183-1185, then `warnIgnoredAnalyticsFlags(targets, opts.scope, yes, includePersonalSubscriptions)` :1187, implemented in `CP/connect-scope-preflight.ts:23-40`, text `Note: --scope has no effect without an analytics connector target (...)`). Style: `console.log(chalk.yellow('Note: ... has no effect ...'))`. Those checks read `targets` (what was typed/implied), not the post-decision `activeTargets`; the Desktop skip is only known after :1193 and later steps. Route skip lines are printed by `printClaudeRoutePlan` (:267, called :1308 or :1319).
- Existing tests: `CP/__tests__/index.test.ts:3213-3290` (describe "proxy connect: --from and --import": mocks `connectTargets`, checks the parsed options reach it); `CP/__tests__/connect-orchestrator.test.ts:1200` (passes `from`/`import` to the mocked `connectDesktop`), `:4223-4243` (it.each over `--scope`/`--yes`: `arrangeFresh()` :4174, `console_.log()` spy, expects `stringContaining(`${flag} has no effect`)`), route decision tests :1974-2112 with `decisions(vscode, desktop)` helper and `decideDesktopRoute` mocked default `'route'` (:107).

### Decisions Already in the Code
- Sealed values: skipped with a reason and named, never copied (spec.md "Other settings: ... sealed values skipped with reason"; `desktop-import.ts:208-209`). Convention for a skipped item: `result.skipped.push({ item: displayName(name), reason })`.
- Display: every profile-derived string passes through `displayName` (control chars removed, 80-char cap) before report/prompt; the server object itself is kept verbatim (test `desktop-import.test.ts:125`).
- Name collision rule lives only in `reconcileManagedMcpServers`/`partitionManagedMcpServers` (`desktop.ts:637-722`; header comment says "The only home of the user-vs-managed collision rule"); desktop-import asks it rather than re-implementing; nameless entries are kept unless they point at a managed URL.
- Fail closed on unreadable: `hostsUnreadable` (profile.ts:32, `desktop-import.ts:150-160`), `readAppliedProfile` ("never throws") and the stated intent of `namesGateway` ("what cannot be read is not taken for no gateway"). Pre-branch main answered `namesGateway: true` for everything not ENOENT.
- Strict read before any write for connect (`desktop-connect.ts:470-475`, test "step 1: strict read" :159); the restore path relaxes it only when no record names a profile (`readLibraryForRestore`).
- The marker is keyed by the config id the apply writes (comment `desktop-connect.ts:355-356`); journal order is union -> write -> exact set; `onFailure` restores `history`.
- Atomic JSON writes through `writeJsonFileAtomic` (`@/utils/atomic-write.js`); profile ids become paths only through `profilePath` (`profile.ts`).
- Data in a form it is not stored in: the MCP list is parsed to records at `readLists` (profile.ts:234-244), so non-object entries/unparseable lists are not retrievable from `NormalizedProfile`; `listForm` records only whether a list was a string or array.

### Task Statements Checked Against the Code
- CR-013 "MCP server holding `__sealed__:` is copied unchecked": holds (`importMcp` has no check; `containsSealedValue` only :208).
- CR-014 "nameless servers collapse under 'undefined'": holds (`desktop-import.ts:179`). "Non-object entries dropped silently, unparseable list read as empty": holds, but the dropping happens in `profile.ts:240`, outside the file the finding names.
- CR-015 "an existing false is kept": holds (:259-264 with `work.switches` seeded from `existingCodemie`). "Unconfirmed-keys block stays": the keys are `UNCONFIRMED_KEYS.v2` (profile.ts:459-460) and flat names at :104-105; no change needed there.
- CR-012 "names list is grown before applyCodemieProfile can throw / previouslyManaged read before the lock": partly contradicted. The grow now happens in `beforeWrite` after `assertSourceUnchanged` and the pin check; only a write failure restores. "History read before the lock": holds (connect.ts:495-497 and :498 reconcile are before `applyUnderLock`). The state is a per-config record with fingerprints, not a names list; `onFailure` restores `history` as read pre-lock.
- CR-011 "nextState unions record.imported even when the recorded profile was replaced": contradicted at HEAD for the replaced/edited case (`reused` guard, `desktop-connect.ts:326-337`); residual cases listed under P4. Not run.
- CR-018 "restoreUserProfile uses the strict full-library readLibrary and rethrows when a record exists": holds (library.ts:388-398, :463).
- CR-021 "entry-unreadable returns namesGateway false": holds. "other readers of readDesktopGatewayState get the opposite answer": holds, the only such reader is `DesktopConnection`. "Only two consumers read namesGateway: decideDesktopRoute and followTracked via DesktopConnection": holds (grep of `namesGateway`/`readDesktopAppliedState`/`readDesktopGatewayState` in `src/`; tests excluded). For `decideDesktopRoute` the route result for `entry-unreadable` is the same either way (`hasAppliedProviderConfig` also true); for `followTracked` it flips (follow -> not follow).
- CR-020 "accepted on every connect and ignored when Desktop route not active": holds (index.ts:405-406 unconditional; used only :1366 behind `activeTargets.claudeDesktop`).
- Keeps an existing mechanism: the "has no effect" notes at connect-orchestrator.ts:1177-1187 / connect-scope-preflight.ts:23-40 are the existing mechanism for ignored flags; they use `targets`, so they cannot see a Desktop skip decided later.

### Consumers of Changed Contracts
- `compose()` / `ComposeResult.skipped, imported.mcp, shape.mcpServers, shape.switches`: caller `CON/desktop-connect.ts:280` (`composeProfile`); results used by `withoutDroppedImports` :295, `nextRecord` :317, `buildProfile` :436, `reportLines` (`desktop-report.ts`), `logApplied`. Tests: `desktop-import.test.ts` (pure, no I/O), `desktop-connect.test.ts` (end to end).
- `NormalizedProfile.mcpServers`/`switches`: also written by `writeProfile` (`profile.ts:456,474-477`), read by `selectDefaultsForFailedFetch(existingShape?.mcpServers)` (`desktop-connect.ts:270`).
- `readDesktopAppliedState.namesGateway`: the two consumers above plus the type `DesktopGatewayState` in `src/telemetry/runtime/types.ts:33`.
- `restoreUserProfile` / `RestoreResult`: sole caller `disconnect-orchestrator.ts:106`; `reportRestore` there reads `outcome`, `applied`, `restored`, `imported`, `source`.
- `ApplyArgs` hooks `beforeWrite/afterWrite/onFailure`: sole supplier `desktop-connect.ts:377-393`; sole invoker `applyCodemieProfile`.
- `ConnectOptions.from/import`: set at index.ts:405-406; read at connect-orchestrator.ts:1366 only.

### Architecture and Layers Affected
CLI command layer (`CP/index.ts`, `connect-orchestrator.ts`), connector layer (`CON/desktop-import.ts` pure compose, `desktop-connect.ts` orchestrating flow, `desktop-library.ts` library I/O, `desktop.ts` marker), telemetry client layer (`TCD/claude-desktop.gateway.ts`, `.library.ts`, `.profile.ts`), telemetry runtime (`DesktopConnection`, `DesktopTelemetryRuntime`).

### Integration Points
`desktop-connect` -> `desktop-import` (pure), `desktop-library` (apply/restore), `desktop` (marker, reconcile), `TCD/library` (strict read), `TCD/profile` (normalise/classify/write). `disconnect-orchestrator` -> `restoreUserProfile`. `claude-client-config-state` and `DesktopConnection` -> `TCD/gateway`. Marker file `<CODEMIE_HOME>/proxy/desktop-managed-mcp-state.json`; lock `<marker>.lock`; state record `<CODEMIE_HOME>/proxy/desktop-profile-state.json`.

### Patterns and Conventions
ES modules with `.js` import extensions and `@/` alias; explicit return types on exports; `ConfigurationError` for user-facing aborts with "No file was changed."; logging via `logger` + `sanitizeLogArgs`, never `console.log` for debug; user notes via `console.log(chalk.yellow(...))` in the orchestrator.

---

## 3. Documentation Findings

### Guides and Architecture Docs
`.ai-run/guides/testing/testing-patterns.md` (read): Vitest, nested `describe`, one concept per `it`, Arrange-Act-Assert, descriptive names; module mocks via `vi.mock()` / `vi.doMock`; `vi.spyOn` + `vi.restoreAllMocks()` in `afterEach`; dynamic `await import()` after spies are set; `await expect(...).rejects.toThrow(Class)`; cross-platform paths via `path.join`; integration tests use real dependencies. Unit tests are co-located `src/**/__tests__/*.test.ts`. Task-folder docs: `docs/superpowers/tasks/2026-11-26-claude-desktop-gateway-import/{spec.md,story.md,code-review-final.json}`; spec states "The `__sealed__:` value skip stays", S-AC10 (no user profile: both switches on), AC17 (legacy), AC9.

### Architectural Decisions
spec.md; `docs/ARCHITECTURE-PROXY.md` (not read; not needed for these findings).

### Derived Conventions
Unit tests of this feature use real temp dirs, not fs mocks (below).

---

## 4. Testing Landscape

### Existing Coverage
- `CON/__tests__/desktop-import.test.ts` (438 lines): pure `compose`/`listSource`; helpers `shape(partial)` (:23), `managed`/`none` fixtures (:42-45), `ALL` categories; no filesystem. Sealed test only for settings (:153). Switch test: `'turns both switches on when there is no user gateway profile'` (:302, `compose(null, new Set(), none)`, no existing profile). Nameless test :133.
- `CON/__tests__/desktop-connect.test.ts` (722 lines): `connectDesktop(options(), seams())` end to end. Setup: `mkdtemp(tmpdir()/desktop-connect-)`, `baseDir = root/Claude-3p` passed as `seams.baseDir`, `vi.stubEnv('CODEMIE_HOME', root/.codemie)` (so state record and marker land in the temp dir), helpers `seed(meta, profiles)`, `readJson`, `codemieProfile()`, `servers()`, `snapshotLibrary()`, `userProfile(extra)`, `daemonState()`, prompts and network as `vi.fn` seams (`fetchCatalog`, `fetchModels`, `pickSource`, `confirmCategory`), `print` collects lines. Cleanup `rm(root)` in `afterEach`.
- `CON/__tests__/desktop-library.test.ts` (636 lines): same temp-dir setup; mocks `@/utils/atomic-write.js` via `vi.hoisted` to record write order and fail on a chosen path (`writes.failOn`); `seedLibrary`, `writeRecord`, `seedConnected`; calls `applyCodemieProfile`/`restoreUserProfile(baseDir, LOCAL_KEY)` directly.
- `TCD/__tests__/claude-desktop.gateway.test.ts`: temp `baseDir` per test, `writeLibrary`. `CP/__tests__/claude-client-config-state.test.ts`: temp dirs with `desktop3pDir`/`desktop1pDir` seams.
- `CP/__tests__/index.test.ts`, `connect-orchestrator.test.ts`: heavy module mocking (`connectDesktop`, `decideDesktopRoute`, `readState`, daemon spawn), `console_` spy helper, `arrangeFresh()`/`withFreshDaemon()`.
- `DesktopTelemetryRuntime*.test.ts`: reader injected through `config.readDesktopGateway`.

### Testing Framework and Patterns
Vitest (`vitest.config.ts`, project `unit` includes `src/**/*.test.ts`, 30 s timeouts, setup `tests/setup/clean-env.ts`, `CODEMIE_HOME` set per process). `@group unit` docblock at the file head.

### Coverage Gaps
- No test for `__sealed__:` inside an MCP entry; none for two nameless servers; none for a non-object entry or unparseable list producing a skip.
- No test of an existing CodeMie profile with `userMarketplaces/userPlugins: false` and no source.
- No test names `beforeWrite/afterWrite/onFailure`; no test of marker content after a failed `_meta.json` write via `connectDesktop`; no test where the CodeMie profile is replaced and `record.imported` is checked.
- No disconnect test with a corrupt or missing unrelated listed profile.
- No test feeds a corrupt applied entry to `DesktopConnection`/`followTracked`.
- No test of `--from`/`--import` with a non-Desktop target or a Desktop skip.

---

## 5. Configuration and Environment

### Environment Variables
`CODEMIE_HOME` (via `getCodemiePath`, `@/utils/paths.js`): redirects `proxy/desktop-profile-state.json` and `proxy/desktop-managed-mcp-state.json`(+`.lock`); tests stub it per temp dir. Desktop base dir: `getDesktopBaseDir()` (`CON/desktop.ts`) / `getClaudeDesktopBaseDir()` (`TCD/claude-desktop.paths.js`), overridable by the `baseDir` seams.

### Configuration Files
`configLibrary/_meta.json` plus `<id>.json` profiles under the Desktop base dir; the CodeMie state record and the managed-MCP marker above.

### Feature Flags and Deployment Concerns
None found. Platform quirk (from the task): `tests/integration/completion/documented-setup.test.ts` fails on this machine because `/etc/bash_completion.d` sets a default loader; unit tests unaffected. Repo policy (AGENTS.md): tests and git operations only on explicit request.

---

## 6. Risk Indicators

- `NormalizedProfile` cannot represent dropped/unreadable MCP entries today (`profile.ts:240`); Speculative: reporting them in `skipped` (CR-014) needs information from the normaliser, a file outside the one the finding names, shared with `claude-desktop.profile.test.ts` and the disconnect/inspect paths (`inspect-desktop.ts` imports are listed in grep hits).
- CR-012 as written no longer reproduces for the source-changed and pin aborts (hooks run after those checks); Speculative: a failing test for it would have to target the write-failure path or the pre-lock `history` read (`desktop-connect.ts:495-498`) rather than the abort checks.
- CR-011 as written does not reproduce at HEAD on the traced replaced-profile case (`reused` guard); a failing test may not be constructible without the residual `codemieProfileId: null` case (P4). Not verified by execution.
- CR-021 flips `followTracked` behaviour for a corrupt applied entry (follow -> not follow); `decideDesktopRoute` result is unchanged. Existing assertions to update: `claude-desktop.gateway.test.ts:155`.
- CR-018: `nameOf` and `classifyAll` take a full `Library`; Speculative: a partial read must still give them every profile they query (applied, recorded, previous), and `restoreByName` (no record) reads the applied profile's kind.
- CR-020: the decision point for Desktop skips is after the existing note block; Speculative: a warning based on `targets` alone cannot see (a)-(c) of P7.
- Marker keyed by config id; `history` pre-lock read keyed by `codemieId` that may differ from the applied `profileId` (connect.ts:485 vs library.ts:316).
- `__sealed__:` check inside MCP entries applies to all string leaves (`containsSealedValue` recurses), including URL/headers/env fields.
- `desktop-connect.ts` (517 lines) and `desktop-library.ts` (470) sit near the size where the earlier review split functions.

---

## 7. Summary for Complexity Assessment

Eight small, independently locatable changes across four connector/telemetry files plus one orchestrator note: `desktop-import.ts` (CR-013/014/015, pure compose, the tests are pure unit tests with no I/O), `desktop-connect.ts` (CR-011/012), `desktop-library.ts` (CR-018), `claude-desktop.gateway.ts` (CR-021, one return value) and `connect-orchestrator.ts`/`index.ts` (CR-020). The line numbers of the record all moved only for files the merge touched; all eight symbols still exist where described. Two findings read differently at HEAD: CR-012's abort checks now run before the marker is written (hooks inside `applyCodemieProfile` after `assertSourceUnchanged` and the pin check; only a failed write restores `history`), and CR-011's replaced-profile case is guarded by `reused` (`existing !== undefined`) already.

Technical novelty is low: every change sits in an established pattern (`skipped.push({item, reason})`, `mergeByKey`, "has no effect" notes, `Library`-based restore). The one structural point is CR-014's report of dropped/unreadable list entries, whose data is discarded in the profile normaliser. CR-018 needs a partial library read that the library module does not provide today.

Test posture is good for the feature: pure `compose` tests, real temp-dir tests for connect, library, gateway and route decisions with injectable `baseDir`/seams and `CODEMIE_HOME` stubbed; gaps are the exact cases listed in Section 4. The orchestrator tests rely on heavy module mocking.

---

## 8. External References

None named by the task beyond the in-repo task folder (`docs/superpowers/tasks/2026-11-26-claude-desktop-gateway-import/`: `code-review-final.json` read for the eight findings; `spec.md`/`story.md` grepped for S-AC10, AC9, AC17 and the sealed-value rule, not read in full) and `.ai-run/guides/testing/testing-patterns.md` (read in full; conventions in Section 3).
