# Technical Research

**Task**: claude-desktop managed-mcp writer marker connectDesktop applyCodemieProfile
**Generated**: 2026-12-01
**Research path**: filesystem

---

## 1. Original Context

Consolidate the two Claude Desktop profile writers in the proxy connector (Jira EPMCDME-17807, branch EPMCDME-17807_claude-desktop-gateway-import, HEAD a04b0c77). `writeDesktopConfig` (and `writeDesktopConfigLocked`) in src/cli/commands/proxy/connectors/desktop.ts came from upstream PR #886 and, by the user's earlier finding, has no production caller any more: connect-orchestrator.ts calls `connectDesktop` (connectors/desktop-connect.ts), which calls `applyCodemieProfile` (connectors/desktop-library.ts). Both run the same managed-MCP pipeline: take the lock, resolve CodeMie's profile, merge bundled defaults with the org catalog (mergeManagedMcpServers, selectDefaultsForFailedFetch on a failed fetch), reconcile against the profile's existing managedMcpServers with the per-config sha256 fingerprint marker (reconcileManagedMcpServers, readManagedMcpState, writeManagedMcpRecord: journal union before the write, exact set after, restore on failure), write the profile atomically, activate it in _meta.json and report switchedFrom. Goal: ONE implementation of that compose-and-journal pipeline used by connectDesktop, and no second writer; behaviour unchanged; every test's behaviour kept on the surviving path. Requirements context: docs/superpowers/tasks/2026-11-26-claude-desktop-gateway-import/story.md and spec.md.

Facts to establish and VERIFY (do not assume; the earlier claims came from a grep):
1. Every production and test reference to writeDesktopConfig, writeDesktopConfigLocked, WriteDesktopConfigResult, withDesktopConfigLock, configIdOfPath, NO_MANAGED_MCP_HISTORY, readConfigMeta: where defined, who uses each, and which are used ONLY by the dead writer (so deletable).
2. A side-by-side of the two pipelines, step by step: where upstream's writeDesktopConfigLocked and my connectDesktop/applyCodemieProfile/composeProfile do the same thing, and every place they DIFFER in behaviour (ordering of the marker journal, handling of a failed org fetch, strict vs lenient reads, pin/'configuration changed while connecting' check, project-model check and network I/O before the lock, what is returned, what _meta.json gets, hosts written as JSON string vs array, the case-insensitive collision rule, the `dropped` reporting). A difference is a place where deleting the old writer silently changes behaviour or loses a guarantee, so list each with file:line on both sides.
3. The tests: list every `it(` under describe('writeDesktopConfig') in src/cli/commands/proxy/connectors/__tests__/desktop.test.ts (about lines 630-1615) with its line number and a one-line behaviour summary, plus the writeDesktopConfig references in connect-orchestrator.test.ts, connect-orchestrator.bedrock-gate.test.ts, index.test.ts and desktop-library.test.ts (mostly mocks), and for each desktop.test.ts test say whether an existing test in desktop-connect.test.ts, desktop-library.test.ts or desktop-import.test.ts already covers the same behaviour on the connectDesktop path (name it) or not. This is the raw material for a coverage map, so be complete rather than summarising.
4. How the fetch of Claude models (fetchClaudeModels) and the 'project allows no Claude models' check are reached from connectDesktop vs writeDesktopConfig today.
Facts only; no design. Keep file sizes in view: desktop-connect.ts (~520 lines) and desktop-library.ts (~470) must not grow. Test conventions: .ai-run/guides/testing/testing-patterns.md.

(feature_area: claude-desktop managed-mcp writer marker connectDesktop applyCodemieProfile; run_dir: docs/superpowers/tasks/2026-12-01-claude-desktop-writer-consolidation)

---

## 2. Codebase Findings

Abbreviations: **D** = `src/cli/commands/proxy/connectors/desktop.ts` (1657 lines); **C** = `.../connectors/desktop-connect.ts` (511 lines); **L** = `.../connectors/desktop-library.ts` (470 lines); **I** = `.../connectors/desktop-import.ts` (298); **P** = `src/telemetry/clients/claude-desktop/claude-desktop.profile.ts`; **R** = `.../claude-desktop.library.ts`; **T** = `.../connectors/__tests__/desktop.test.ts` (3433 lines). Directory `docs/.../2026-12-01-...` held only `state.local.json` before this file.

### Existing Implementations

**Purpose A: write CodeMie's Claude Desktop profile and keep the managed-MCP set in sync (the two writers)**

Dead writer (upstream, in D):
- `writeDesktopConfig` D:1192-1219 (model check, then lock) and `writeDesktopConfigLocked` D:1221-1405 (module-private). Result type `WriteDesktopConfigResult` D:1165-1172 (`configPath`, `switchedFrom?`, `activated`). Only callers: tests (see Section 4). No non-test file imports it. `.activated` has no reader in `src` outside D:1171.
- Verified: `connect-orchestrator.ts:800` is the only production caller of `connectDesktop`; `connect-orchestrator.ts:812` wires `fetchModels: fetchClaudeModels`, `:811` `fetchCatalog: fetchManagedMcpServers`.

Live writer (C + L):
- `connectDesktop` C:452-511 steps: strict `readLibrary` (:466) -> `readDesktopState` (:467) -> `classifyLibrary` (:469) -> `pickSource` (:472) -> `checkModels` (:477) -> `fetchOrg` (:478) -> `resolveCodemieId` (:479) -> `listAndChoose` (:481) -> `composeProfile` (:485) -> `readManagedMcpState` (:489-491) -> `reconcileManagedMcpServers` (:492) -> `withoutDroppedImports` (:499) -> `buildProfile` (:500) -> `nextRecord` (:501) -> `applyUnderLock` (:502) -> report (:505-509).
- `composeProfile` C:255-281 (merge + failed-fetch narrowing + `compose`), `applyUnderLock` C:351-390 (`withDesktopLock` + `applyCodemieProfile` with `beforeWrite`/`afterWrite`/`onFailure` hooks journaling the marker), `checkModels` C:205-215, `fetchOrg` C:200-203.
- `applyCodemieProfile` L:305-349: re-reads library strictly under the caller's lock (:312), `assertSourceUnchanged` (:313, L:249), `classifyAll` (:314), `resolveCodemieId` (:316, L:199-232), `beforeWrite` (:333), `writeInOrder` profile -> state record -> `_meta.json` (:335-338, L:275), `onFailure` (:340), `afterWrite` (:343), `switchedFrom` (:344-348). `withDesktopLock` L:156-158 = `withDesktopConfigLock(getManagedMcpStatePath(), fn)`.

Shared pieces both writers call (live today, in D): `mergeManagedMcpServers` D:414, `selectDefaultsForFailedFetch` D:476, `reconcileManagedMcpServers` D:751 (+ `partitionManagedMcpServers` D:637, the one place of the case-insensitive collision rule D:693-726), `readManagedMcpState` D:886, `writeManagedMcpRecord` D:908 (own tmp+rename, D:930-932), `resolveCodeMieDesktopConfig` D:1076, `isCodeMieDesktopConfig` D:1054, `writeProfile` P:449.

**Reference table for the symbols named in Fact 1 (definitions, users, deletable?)**

| Symbol | Defined | Production users | Test users | Used only by dead writer? |
|---|---|---|---|---|
| `writeDesktopConfig` | D:1192 | none | T (67 lines `await writeDesktopConfig(` across T; import T:73; describe T:630); `desktop-library.test.ts:389,399` strings only | yes |
| `writeDesktopConfigLocked` | D:1221 (private) | D:1217 only | none | yes |
| `WriteDesktopConfigResult` | D:1165 | D:1200, D:1229 only | none | yes |
| `withDesktopConfigLock` | D:936 | D:1216 (dead writer), D:1538 (`removeDesktopConfig`, live), L:30,157 (`withDesktopLock`, live) | `desktop-library.test.ts:35,396` | no |
| `configIdOfPath` | D:1131 | D:1239 (dead writer), L:27,215 (`resolveCodemieId`, live) | none direct | no |
| `NO_MANAGED_MCP_HISTORY` | D:828 | D:893 (`readManagedMcpState`), D:1292 (dead), C:28,491 (live) | none | no |
| `readConfigMeta` | D:1139 | D:1159 (`getCodeMieDesktopConfigPath`, called `connect-orchestrator.ts:1285`), D:1237 (dead), D:1504 (`readCodeMieDesktopGateway`) | none direct | no |

Other symbols whose only production user is the dead writer (found by searching each name):
- `summarizeManagedOauthShapes` D:525 (only call D:1327). Direct test T:2361-2375; stubbed in `connect-orchestrator.test.ts:76`, `connect-orchestrator.bedrock-gate.test.ts:52`, `index.test.ts:104` (the stubs are `vi.fn()` entries in `vi.mock('../connectors/desktop.js')` factories).
- `buildGatewayConfig` D:972 and interface `DesktopGatewayConfig` D:947 (only call D:1362). Direct test T:142-152; `claude-desktop.profile.test.ts:472` names it in a title only.
- Module-private `DESKTOP_BEDROCK_KEY_PREFIX` D:53 (only use D:1353); exported duplicate at P:65 (pinned against the plugin's `BEDROCK.desktopKeyPrefix` by `claude-desktop.profile.test.ts:531`).
- Still used elsewhere (not dead-only): `INFERENCE_KEYS` D:55 / `GATEWAY_SIGN_IN_KEYS` D:73 (also D:1602, `removeDesktopConfigLocked`); `DEFAULT_COWORK_EGRESS_ALLOWED_HOSTS` D:110 (also D:1037); `CODEMIE_DESKTOP_CONFIG_NAME` D:957 (also D:1044, D:1085; duplicate of `CODEMIE_PROFILE_NAME` L:33); `writeFileAtomic` import (D:1437, D:1622); `mkdir` (D:924); `buildProxyLlmModelsUrl` (D:129).
- Comments naming the dead writer: L:154 (doc of `withDesktopLock`), D:1518 (doc of `removeDesktopConfig`, `{@link writeDesktopConfig}`), `managed-mcp-remote.ts:177`, `desktop-library.test.ts:373-399`.
- Mock/alias occurrences: in `connect-orchestrator.test.ts` (65 hits), `connect-orchestrator.bedrock-gate.test.ts` (9), `index.test.ts` (8) every `writeDesktopConfig` is a local alias of the mocked `connectDesktop` (`const { connectDesktop: writeDesktopConfig } = await import('../connectors/desktop-connect.js')`; `w.writeDesktopConfig` at connect-orchestrator.test.ts:1900 is the same alias in a returned bag). None of their `desktop.js` mock factories lists `writeDesktopConfig`.
- Circular import today: D:35 imports `readDesktopState` from L; L:26-31 imports from D.

**Side-by-side of the two pipelines (Fact 2).** Left = dead `writeDesktopConfigLocked` (D); right = live path (C / L). "Same" rows share the exact function.

| # | Step | Dead writer (D) | Live path | Same / DIFFERS |
|---|---|---|---|---|
| 1 | Network I/O vs lock | `fetchClaudeModels` D:1207 before lock; lock taken D:1216; org list is a caller-supplied argument (null = failed) | `checkModels` C:477 and `fetchOrg` C:478 before the lock; lock taken only around `applyCodemieProfile` (C:359) | same (no network under lock; asserted `desktop-connect.test.ts:744`). DIFFERS: live path also reads library, prompts, composes and reads the marker before the lock (rows 2, 9) |
| 2 | What is computed inside the lock | everything: meta read D:1237, pin check D:1239-1248, config read D:1253-1259, `targetOwned` D:1260, marker history D:1291, reconcile D:1293 | only `applyCodemieProfile`: library re-read L:312, source hash L:313, classify L:314, id resolve L:316, hooks. The profile bytes (`profile`), `reconciled`, `history`, `existing` come from the pre-lock snapshot (C:466, C:479-500) | DIFFERS: reconcile input (existing servers) and `history` are read outside the lock; only the source profile is hash-checked (L:249-258), the CodeMie profile's own file is not |
| 3 | Reads | lenient: missing/corrupt `_meta.json` -> `{}` (D:1139-1147); corrupt config file -> `{}` and overwritten (D:1255-1258); `entries` not an array -> `[]` (D:1386) | strict `readLibrary` R:71-111, C:466 and L:312: unreadable/not-object/not-JSON `_meta.json` or ANY listed profile, `entries` not a list, entry without id -> `ConfigurationError`, nothing written (R:50-60,83,89). Applies to unrelated listed profiles too | DIFFERS. Tests: T:727 (applied entry with no file succeeds) vs `desktop-connect.test.ts:190` (missing listed file aborts) |
| 4 | Target id | `resolveCodeMieDesktopConfig(libDir, meta, gatewayKey, pinnedId)` D:1240 -> any entry named "CodeMie Proxy", else applied entry that is positively CodeMie's, else UUID; pinned id replaces the rules | `resolveCodemieId` L:199-232: explicit id; else pin check L:215-221; then **record's profile id if still `codemie` kind (L:223)**; else resolver with pin (L:227); **a resolved id whose profile exists but is not `codemie` kind gets a new `randomUUID()` (L:230)** | DIFFERS: the record outranks the pin; a user's profile named "CodeMie Proxy" is never rewritten live, while the dead writer rewrites it |
| 5 | Pin / "configuration changed while connecting" | `configIdOfPath` D:1239 + second resolve D:1242-1247, throws `'Claude Desktop configuration changed while connecting; run the command again.'` | same logic L:215-221, message + ` No file was changed.` (L:219). Runs twice live: C:479 (outside lock) and L:316 (inside lock) | same rule; message differs by suffix; tests match on `/changed while connecting; run the command again/` (T:2981) vs `'configuration changed while connecting'` (`desktop-connect.test.ts:812`) |
| 6 | Models check | D:1207-1215, raw `project` in message | `checkModels` C:205-215, `displayName(project)` in message; runs after library read, classify and source prompt (C:466-477) | same condition (`models !== null && length 0`); message text differs only by `displayName`; ordering differs (a source prompt can precede a model failure) |
| 7 | Failed org fetch: default seeding | `selectDefaultsForFailedFetch(existing.managedMcpServers)` D:1277 gets the RAW stored value; unparseable or non-array stored list -> seeds nothing (D:480-490) | `selectDefaultsForFailedFetch(existingShape?.mcpServers ?? [])` C:264 gets the already-normalised list; `readLists` P:234-263 turns an unreadable list into `[]` (+`mcpUnreadable`) and drops non-object entries (`mcpDroppedCount`) | **DIFFERS**: an unreadable stored list seeds all 7 defaults live (and `compose` starts from `[]`, C:274-279, so the unreadable list is overwritten silently); dead writer seeds none. Tests T:1299, T:1316 |
| 8 | Failed org fetch: marker | no history read (D:1290-1292), no journal (D:1313, D:1382); marker file untouched | same: `history` NO_HISTORY (C:489-491), hooks return early (C:372, 380, 384) | same |
| 9 | Marker history read | `readManagedMcpState(path, configId, targetOwned)` D:1291 with `targetOwned = isCodeMieDesktopConfig(meta, configId, existing, gatewayKey)` D:1260 (untied pre-config-id state adopted only when the file is CodeMie-written) | `readManagedMcpState(marker, codemieId, true)` C:489-491 only when `existing !== undefined`; `codemieId` from C:479 (pre-lock), may differ from the id `applyCodemieProfile` picks under the lock (L:316) | **DIFFERS**: `targetOwned` is hard-coded `true`, so the untied state is adopted whenever the profile exists (T:2914 has no live counterpart); a brand-new profile never reads history; history keyed by pre-lock id but journaled under the apply's id (C:373) |
| 10 | Merge + reconcile input | `existing.managedMcpServers` (raw, string or array) into `reconcileManagedMcpServers` D:1293 | `first.shape.mcpServers` C:493 = existing CodeMie servers merged with the imported ones by name (`mergeByKey`, I:150, I:171-174) | same function; DIFFERS in input (live input includes imports, excludes non-object entries) |
| 11 | Collision rule (case-insensitive name, `previouslyManaged`) | inside `partitionManagedMcpServers` D:693-726 | same function, called three times live: `compose`->`importMcp` I:117 (history `[]`), C:492 (with history), plus `withoutDroppedImports` C:289-304 | same rule; live path adds the second pass |
| 12 | `dropped` reporting | `dropped` not read (D:1293 destructures four fields) | `reconciled.dropped` feeds `withoutDroppedImports` (C:499): lost imports move to `skipped` with the reason, out of `imported` | DIFFERS (live only) |
| 13 | Marker journal order | write-ahead union D:1313-1320 -> config file D:1367 -> narrow to exact set D:1382-1384 -> `_meta.json` D:1394 | `beforeWrite` union L:333/C:371-378 -> profile file -> state record -> `_meta.json` (L:335-338) -> `afterWrite` narrow L:343/C:379-382 | DIFFERS: narrowing happens after `_meta.json` live, before it in D |
| 14 | Failure handling of the marker | none: a failed config write leaves the write-ahead record (union + pending) in place | `onFailure` L:340/C:383-387 restores the record `history` held (`tied` -> names+fingerprints without pending; else record removed) when `writeInOrder` fails; an `afterWrite` failure is outside the try (L:343) and leaves the journal | DIFFERS. Tests: T:3325-3364 (leave pending) vs `desktop-connect.test.ts:652` (restore) |
| 15 | Marker records written | same payloads: union names, `priorFingerprints`, `pendingFingerprints` = `fingerprints`; narrow = `{managedNames, fingerprints}` (D:1315-1319, 1383) | C:373-377, 381 | same |
| 16 | Profile content: owned keys | deletes `INFERENCE_KEYS`, `GATEWAY_SIGN_IN_KEYS`, every `inferenceBedrock*`, `inferenceModels`, `modelDiscoveryEnabled`, `coworkEgressAllowedHosts`, `managedMcpServers` from the existing file, keeps every other key (D:1349-1358), then `buildGatewayConfig` + three fixed keys (D:1360-1366) | `writeProfile` P:449-491 over the composed shape: connection always CodeMie's; every key starting `inference` is owned and never carried (`isOwnedFlatKey` P:439); other keys come through `shape.other`; unknown `inference*` keys dropped | DIFFERS for an unknown `inferenceXxx` key (kept by D, dropped live); same for the listed keys |
| 17 | Hosts / lists form | `coworkEgressAllowedHosts` always `JSON.stringify(['*'])` (D:1364), any existing host list is discarded; `managedMcpServers` always a JSON string (D:1365) | hosts from `composeHosts` I:164-175 (kept list + `127.0.0.1`, or `*`); list written as JSON string unless layout is v2 or the existing file held an array (`listValue` P:451-453, `existingRaw` C:500); layout may be v2 (`composeLayout` I:177-180) | DIFFERS (hosts value; array vs string; v2). Tests: T:834 (string `*`) vs `desktop-connect.test.ts:542-559` |
| 18 | `_meta.json` | rewritten only when entry appended or not yet applied (D:1386-1395); otherwise bytes untouched; adds `{id, name: 'CodeMie Proxy'}` | always rewritten, plus the state record `desktop-profile-state.json`, via `writeJsonFileAtomic` (L:335-338, `withCodemieEntry` L:288); keeps unknown fields, other entries | DIFFERS. Tests: T:855 (byte-identical) has no live counterpart; the live path adds the record that classify/disconnect use |
| 19 | Returned | `{configPath, activated, switchedFrom?}` D:1404 | `applyCodemieProfile` -> `{profileId, previousAppliedId, switchedFrom?}` L:348; `connectDesktop` -> `{status, profileId, configPath, switchedFrom?, listing, report, warnings}` C:505-510 | DIFFERS (`activated` gone; consumers read `profileId` and `switchedFrom` only, connect-orchestrator.ts:820-839) |
| 20 | `switchedFrom` | `activated ? target.previousAppliedName` D:1403; name only when it is a string (D:1104) | applied-before id differs from profile id -> that entry's `name` (L:344-347), unchecked type | same semantics |
| 21 | Lock | `withDesktopConfigLock(managedStatePath, ...)` with an injectable path | `withDesktopLock` L:156 always `getManagedMcpStatePath()` (`CODEMIE_HOME`-relative) | same lock file and error text (D:940-943); live path cannot take a custom state path |
| 22 | Atomic writes | `writeFileAtomic` D:1367, 1394 | `writeJsonFileAtomic` -> `writeFileAtomic` (L:279); marker keeps its own tmp+rename (D:930-932) | same mechanism; the connect tests intercept `writeJsonFileAtomic` (`desktop-connect.test.ts:13-23`), the dead writer's writes are not intercepted by it |
| 23 | Logging | `'[proxy] Preparing Claude Desktop config payload'` with `displacedDefaults`, `displacedDefaultCount`, oauth shape counts from `summarizeManagedOauthShapes` (D:1327-1347); downgrade warn with `sourceBundledDefaults`, `downgradedBackendEntries`, `downgradedUrls` (D:1281-1288); `'Claude Desktop config file updated'`, `'Activated ...'` | downgrade warn with `oauthDowngradeCount` only (C:267-270); `'Claude Desktop CodeMie profile applied'` (C:396-401); no displaced-defaults or oauth-shape log | DIFFERS. Tests T:1330-1604 assert the old payloads |
| 24 | Models list in the file | `inferenceModels` never written; result only logged (D:1335-1336) | not written | same |

### Decisions Already in the Code

- Narrowing the marker after the profile write vs after `_meta.json`: D narrows after the config file (D:1382); L narrows after all three files (L:343). Recorded reason: C:345-350 comment ("upstream's journal around it"); none found for the move.
- Strict reads for connect, lenient for the gate and disconnect-by-name: `readLibrary` doc R:66-70; `getCodeMieDesktopConfigPath` still lenient (`readConfigMeta`, T:2146); `restoreUserProfile` opens only applied/recorded/previous profiles (L:387-398).
- A profile CodeMie did not write is never rewritten ("story AC9", L:228-230); a loopback profile with the shape connect writes but no record is `legacy` and left alone (AC17, L:234-239, P:`classify`).
- One lock for all Desktop-config writers: "upstream's lock next to the managed-MCP marker, not a second one" (`desktop-library.test.ts:373`, L:152-157).
- Failed org fetch never revokes and leaves the marker untouched (D:1262-1266 comment; C:199 comment; `managed-mcp-remote.ts:174-179` returns `null` for "non-empty payload where nothing survived").
- Courier rule: backend entries are written as published; downgrade is logged, never corrected (D:404-413, D:1279-1289).
- Marker data is stored per config id with an untied legacy form; the usual reader keys by id and needs a `targetOwned` flag for the untied form (D:886-900).
- Conventions: ES modules with `.js` import suffix, `@/` alias, `ConfigurationError`, `sanitizeLogArgs` for logs (AGENTS.md "Common Pitfalls"); file-size budget stated by the task (C 511, L 470 lines now).

### Task Statements Checked Against the Code

- "`writeDesktopConfig` ... has no production caller any more": **holds** (grep over `src`: only D itself and tests; orchestrator calls `connectDesktop` at connect-orchestrator.ts:800).
- "`connectDesktop` calls `applyCodemieProfile`": **holds** (C:363).
- "Both run the same managed-MCP pipeline" (lock, resolve, merge, reconcile, journal, atomic write, activate, `switchedFrom`): **holds in outline; contradicted in detail** for rows 3, 4, 7, 9, 13, 14, 16, 17, 18 of the table above.
- "restore on failure" as part of the shared pipeline: **contradicted for the dead writer** (no restore, D:1313-1384); holds for the live path (C:383-387).
- "journal union before the write, exact set after": **holds for both**; the "after" is after `_meta.json` live, after the config file in D.
- "take the lock, resolve CodeMie's profile ... reconcile" in that order: **contradicted for the live path**: resolve, merge and reconcile run before the lock (C:479-500), then the lock is taken (C:359).
- "behaviour unchanged; every test's behaviour kept on the surviving path": **keeps in place** existing mechanisms with consumers: the 54 `it` blocks of T:630-1613 plus 14 more `writeDesktopConfig(` call lines outside that block (T:1777, 2746, 2846, 2860, 2876, 2894, 2908, 2922, 2958, 2959, 2980, 2992, 3006, 3178), listed in Section 4.
- "story.md and spec.md" at `docs/superpowers/tasks/2026-11-26-claude-desktop-gateway-import/`: both exist in that directory (listing taken); contents not re-read here.

### Consumers of Changed Contracts

Contracts a deletion of the dead writer or a merge of the pipelines touches, with every dependent found by name:
- `writeDesktopConfig` / `WriteDesktopConfigResult` / `writeDesktopConfigLocked`: T only (Section 4), plus comment mentions (L:154, D:1518, `managed-mcp-remote.ts:177`, `desktop-library.test.ts:389,396,399`).
- `withDesktopConfigLock`, `configIdOfPath`, `readConfigMeta`, `NO_MANAGED_MCP_HISTORY`: have live consumers (table above); they are not removable with the writer.
- `summarizeManagedOauthShapes`, `buildGatewayConfig`, `DesktopGatewayConfig`, private `DESKTOP_BEDROCK_KEY_PREFIX` (D:53): production user is the dead writer only; test users listed above; three orchestrator-level test mocks list `summarizeManagedOauthShapes` as a stub key (`connect-orchestrator.test.ts:76`, `.bedrock-gate.test.ts:52`, `index.test.ts:104`).
- Marker file `desktop-managed-mcp-state.json`: written by `writeManagedMcpRecord` (D:908) from D:1315/1383 (dead), D:1644 (`removeDesktopConfigLocked`, live), C:373/381/386 (live); read by `readManagedMcpState` at D:1291 (dead), D:1587 (disconnect), C:490 (live).
- `_meta.json` / profile files / `desktop-profile-state.json`: also written by `restoreUserProfile` (L:458-469), `moveDesktopToNamedKey` (D:1416-1443), `removeDesktopConfigLocked` (D:1541+).
- `fetchClaudeModels` D:126: consumers C:75 (type), `connect-orchestrator.ts:40,812`, D:1207 (dead), mock stubs in `connect-orchestrator.bedrock-gate.test.ts:46`.

### Architecture and Layers Affected

CLI orchestration (`connect-orchestrator.ts`) -> connector layer (`connectors/desktop-connect.ts` flow, `desktop-library.ts` library apply/lock/state record, `desktop-import.ts` composer, `desktop-report.ts`) -> connector helpers in `desktop.ts` (managed-MCP merge/reconcile/marker, resolver, remove/restore helpers) -> `src/telemetry/clients/claude-desktop/` (strict library reader R, profile normaliser/emitter P, gateway reader). Utilities: `@/utils/atomic-write.js`, `@/utils/pid-lock.js`.

### Integration Points

- Orchestrator -> `connectDesktop` (connect-orchestrator.ts:800-815) and `getCodeMieDesktopConfigPath` for the pin (:1285); disconnect -> `removeDesktopConfig` (disconnect-orchestrator.ts:17) and `restoreUserProfile` (:19).
- `desktop.ts` <-> `desktop-library.ts` circular import (D:35, L:26-31).
- `managed-mcp-remote.ts` `fetchManagedMcpServers` (catalog; `null` on failure) and `tenant-catalog.ts` `buildProxyLlmModelsUrl` (`/v1/models?project_id=`).

### Patterns and Conventions

Hooks on `ApplyArgs` (`beforeWrite`/`afterWrite`/`onFailure`, L:72-77) carry the marker journal; seams object `DesktopConnectSeams` injects prompts, catalog fetch, models fetch, `baseDir`, `print` (C:68-79); state in `~/.codemie/proxy/` via `getCodemiePath` (`CODEMIE_HOME`); `ConfigurationError` messages end "No file was changed." on the live path.

**Fact 4: model fetch and "project allows no Claude models"**
- `connectDesktop`: `checkModels(state, seams)` C:205 called at C:477 after `readLibrary`, `classifyLibrary`, `pickSource` (and its cancel return) and before `fetchOrg`; calls `seams.fetchModels(state.url, state.gatewayKey, state.project)` (C:206), seam bound to `fetchClaudeModels` at connect-orchestrator.ts:812. `null` (upstream 5xx, D:140-152) skips the check; `[]` throws (C:207-214) with `displayName(state.project)` or the "Local proxy did not expose any Claude models from <url>" text. Not under the lock (`desktop-connect.test.ts:744`). The result is used only for the emptiness check.
- `writeDesktopConfig`: direct call `fetchClaudeModels(proxyUrl, gatewayKey, project)` D:1207 with the caller's positional `project`; same two outcomes (D:1208-1215, raw `project`); before the lock; the list is also passed to the locked function but only logged (D:1335-1336).
- Both use the shared gateway key (not the named `.claude-desktop` key) for the catalog call (`Authorization: Bearer <gatewayKey>`, D:140-142; T:993-994).

---

## 3. Documentation Findings

### Guides and Architecture Docs
- `.ai-run/guides/testing/testing-patterns.md` (Vitest; module mocking, dynamic imports after setup, `src/**/__tests__/*.test.ts`); AGENTS.md rules (tests only on explicit request; no git ops unless asked). `docs/ARCHITECTURE-PROXY.md` exists (not read; not specific to Desktop writers). No guide covers the Desktop writer.
- Historical task docs name the old writer (`docs/stories/2026-11-18-claude-desktop-mcp-oauth-reset/technical-analysis.md:31`, `docs/superpowers/tasks/2026-11-17-fix-claude-bedrock-settings-conflict/{spec,technical-analysis}.md`, `.../2026-08-11-epmcdme-14072-.../{spec,plan,technical-analysis}.md`, `.../2026-11-19-epmcdme-17531-.../technical-analysis.md`, `docs/stories/2026-08-12-unified-proxy-connect.md:12`); none under `.ai-run/guides` or `openwiki/`.

### Architectural Decisions
- Story AC9 and AC17 referenced in L:228, L:238 (never rewrite a user's "CodeMie Proxy" profile; legacy loopback profiles untouched). `docs/superpowers/tasks/2026-11-26-claude-desktop-gateway-import/{story,spec,technical-analysis,plan}.md` exist.

### Derived Conventions
- Comments in C, L and D use "upstream" for PR #886 code and record merge decisions inline (C:345-350, L:152-157, L:194-198).

---

## 4. Testing Landscape

### Existing Coverage

**Test files touching the writers**
- T (`desktop.test.ts`, 3433 lines): imports `writeDesktopConfig` at T:73; 78 lines mention it; 67 `await writeDesktopConfig(` calls. Helpers it depends on: `useDesktopLibrary` T:2653, `readManagedRecords`/`readOnlyManagedRecord` T:89-98, `renameFault` fs-rename mock T:14-26, `lstatRemoves`, `MODEL_LIST_RESPONSE` T:105, `LOOPBACK_GATEWAY_CONFIG` T:76.
- `desktop-connect.test.ts` (837 lines): `connectDesktop` with stubbed `fetchModels`/`fetchCatalog`, `CODEMIE_HOME` stubbed to a temp dir (:140), `writeJsonFileAtomic` wrapper with `failOn`/`onWrite` (:11-23).
- `desktop-library.test.ts` (658): `applyCodemieProfile` 137-370, `withDesktopLock` 372-412, `restoreUserProfile` 414-623.
- `desktop-import.test.ts` (497): `compose`, `displayName`, `listSource` (pure functions).
- Orchestrator-level files only mock `connectDesktop` (see Fact 1).

**`describe('writeDesktopConfig')`, T:630-1613: all 54 `it(` with coverage on the connectDesktop path**
Legend: COV = covered by the named live test; PART = partly (what is missing); NO = no live test; DIFF = live behaviour differs from the old writer (so the old test cannot be moved as is).
Short names: DC = `desktop-connect.test.ts`; DL = `desktop-library.test.ts`; DI = `desktop-import.test.ts`.

| T line | Behaviour | Live coverage |
|---|---|---|
| 654 | no library: creates `<uuid>.json` + `_meta.json` `{appliedId, entries:[CodeMie Proxy]}`, gateway keys, bearer | PART: DL:182 (meta shape from `applyCodemieProfile`, no profile bytes); DC:517 (provider, baseUrl, named key, modelDiscovery); authScheme `bearer`/credentialKind asserted only at `claude-desktop.profile.test.ts:457`; no `connectDesktop` run with no library |
| 673 | project passed as `project_id`; `inferenceModels` absent; discovery true | NO for project forwarding (DC never sets `state.project`, `fetchModels` args unasserted); discovery true in DC:517 |
| 691 | project with no Claude models: message names the project | PART: DC:439 (throws `ConfigurationError`, nothing changes; message and project not asserted) |
| 702 | project whose Claude models match no curated set connects | PART: any DC test (stub returns one model); the selection itself is `fetchClaudeModels`/`selectDesktopClaudeModels`, tested directly at T:266-436, 438-628 |
| 714 | upstream catalog 500: still writes | PART: DC:744 (`fetchModels` returns `null` once; run succeeds, written content not asserted); 5xx -> null at T (fetchClaudeModels block) |
| 727 | applied entry has no file: appends+activates CodeMie entry, `switchedFrom 'Default'` | DIFF: live path aborts (DC:190, R:50-60) |
| 747 | applied renamed entry already pointing at local proxy: keeps its name, `activated:false` | DIFF: live classifies it `legacy` and leaves it (DL:231; DC:312) |
| 763 | writes the entry the gate resolved (pinned path not in library), meta gets it, other file untouched | PART: DC:791 (pin to an existing CodeMie entry), DC:802 (pin stale); pinned-new-path write not covered |
| 786 describe / 816 | another config applied: writes CodeMie entry, activates, applied file byte-identical, OIDC/Bedrock keys removed, user key kept, `_meta.json` extra field kept | PART: DC:155 (user profile byte-identical, meta.keep, apply), DC:771 (`switchedFrom`), DL:159 (unknown meta field and entries kept); removal of OIDC/Bedrock keys from an existing CodeMie profile not run through `connectDesktop` (P-level: `claude-desktop.profile.test.ts:138-148, 472`) |
| 846 | user MCP server in the CodeMie entry is kept, defaults present | NO (DC:467 is an imported server; existing-profile user servers go through reconcile #2 untested on connect) |
| 855 | already applied: `_meta.json` bytes untouched | DIFF (live always rewrites `_meta.json`; no byte-identity test) |
| 866 | `appliedId` `'../outside'`: fresh UUID, outside file untouched | NO |
| 880 | `appliedId` empty: fresh UUID, no `.json` file | NO |
| 892 | stale non-gateway applied entry left alone, CodeMie entry appended | PART: DL:159, DL:231 (other entries kept; kinds); non-gateway applied entry not exercised |
| 912 | non-inference keys kept in CodeMie file, gateway URL overwritten | PART: DI:415, DI:430 (`compose` on reconnect keeps/replaces existing `other`); not end to end through `connectDesktop` |
| 927 | stale `inferenceModels`/`modelDiscoveryEnabled:false` removed | PART: `claude-desktop.profile.test.ts:138` (owned keys skipped on read), `:472`; DC:517 asserts discovery true; not end to end |
| 942 | discovery returns `[]`: throws "did not expose any Claude models" | PART: DC:439 (no message assertion; no project-less case) |
| 952 | vertex-only catalog succeeds | NO on connect path (filter lives in `fetchClaudeModels`, T:273) |
| 969 | four inference keys overwritten (provider bedrock -> gateway, new URL, `new-key.claude-desktop`, bearer) | PART: DC:517 (gateway, URL, named key); existing-bedrock-provider CodeMie file and `bearer` not run through connect |
| 988 | named key written; catalog read with shared key; reads back via `readDesktopGatewayConfig`/`isDesktopPointedAtLocalProxy` | PART: DC:517 (named key); shared key to `fetchModels` and read-back not asserted |
| 1000 | file holding shared key rewritten to named key, also on second connect | DIFF (live: legacy/unrecorded loopback profile is left, DC:312, DC:609) |
| 1012 | `removeDesktopConfig` after connect removes named key | NO (no test chains `connectDesktop` into `removeDesktopConfig` or `restoreUserProfile`; DL:414-623 seeds records by hand) |
| 1020 | every `inferenceBedrock*` removed, ends on gateway, user key kept | PART: as 927 |
| 1040 | sign-in mode keys (OIDC, IdP, credential helper, `interactive`, scheme `sso`) removed, static pinned | PART: as 927; `credentialKind: static` always written (P:`writeProfile`) |
| 1086 | org servers written, marker has names incl. a default | COV: DC:447, DC:730 (record per config, names, sha256) |
| 1102 | org server dropped on next successful run is revoked, marker follows | COV: DC:458 (profile); marker names PART via DC:667-685 |
| 1116 | `getManagedMcpStatePath()` ends `desktop-managed-mcp-state.json` | COV: DC:730/744/746 use the literal file name |
| 1120 | corrupt marker treated as empty, run succeeds, valid state written | NO |
| 1135 | failed fetch: org entry survives, marker bytes unchanged | PART: DC:447 (entry survives; marker bytes not compared) |
| 1151 | org echo of a public default is not duplicated | NO on connect path (no direct `mergeManagedMcpServers` test either; only clone check T:2334) |
| 1161 | structured oauth object forwarded intact | NO (DC stubs only `oauth: true`; `mapCanonicalToDesktop` direct at T:1915) |
| 1178 | legacy `auth: 'oauth'` -> `oauth: true` | NO |
| 1189 | entry with `oauth` omitted stays omitted | NO |
| 1207 | backend replaces bundled default by name | NO |
| 1221 | backend replaces bundled default by URL | NO |
| 1234 | failed fetch keeps org entry that shadowed a default by name | NO (`selectDefaultsForFailedFetch` has no direct test anywhere) |
| 1253 | same, by URL | NO |
| 1268 | first run with failed fetch seeds all 7 defaults in order | NO |
| 1276 | user servers with spaces/dots/managed URL kept, one named like a default dropped | PART: DI:68, DI:103, DI:116 (imports through `compose`); existing CodeMie-profile servers via reconcile #2 untested |
| 1299 | failed fetch + unparseable stored list: seeds nothing, `[]` written | DIFF (live seeds defaults, table row 7) |
| 1316 | failed fetch + non-array stored list: seeds nothing | DIFF (same) |
| 1330 | no-auth backend entry colliding by URL forwarded verbatim; downgrade warned | NO (live log has count only) |
| 1359 | `oauth:false` forwarded verbatim | NO |
| 1372 | every colliding backend entry written verbatim | NO |
| 1392 | trailing-slash name collision: default dropped, no downgrade warn | NO |
| 1424 | previously managed internal server kept when backend reports it without auth | NO (DC:467 is a different case) |
| 1448 | downgrade warn fires | NO |
| 1464 | no downgrade warn on name-only reuse | NO |
| 1486 | downgrade log payload: count, source defaults, backend names, URLs | DIFF (live payload is `oauthDowngradeCount` only, C:267-270) |
| 1506 | "Preparing ... payload" log: written count 7, oauth shape counts sum | DIFF (live logs no such record) |
| 1528 | displaced default `['Notion']` logged for name collision | DIFF (live does not log displaced defaults) |
| 1557 | displaced default logged for trailing-slash variant | DIFF |
| 1583 | no displaced defaults when nothing collides | DIFF |
| 1601 | non-colliding defaults ordered before org entries (7 then `onehub_core`) | NO |

**`writeDesktopConfig` call sites in T outside that describe (same dependency)**
- T:1777: inside `removeDesktopConfig` test 'empties the target of a linked applied entry ... the next connect writes a new file' (T:1755): writer after a disconnect over a symlink; live: NO.
- T:2746: 'connect creates a new CodeMie Proxy entry and leaves the foreign applied config byte-identical' (T:2741, foreign sealed gateway, `activated`+`switchedFrom 'Third Party'`): live PART: DC:155 (byte-identical user profile), DC:771; sealed foreign shape not run through connect; classify at DL:231.
- 'managed MCP state tied to a config' (T:2839): T:2843 record keyed by config id with fingerprints, no pending (DC:730 COV); T:2857 top-level `managedNames` mirror (NO; function is shared, `writeManagedMcpRecord` D:921); T:2868 other config's record kept and user server kept (PART: DC:687, DC:637); T:2886 revokes in same config (PART: DC:458, DC:687); T:2900 adopts untied state when target is CodeMie-written (NO); T:2914 ignores untied state when target is not CodeMie-written (DIFF, row 9); T:2928 disconnect (not the writer).
- 'serialized Desktop config writes' (T:2951): T:2954 two concurrent connects register one entry (NO on live; DL:389 shows a second holder waits); T:2970 stale pin rejected, nothing written incl. marker (PART: DC:802 snapshots library, not marker); T:2989 pin accepted when no owned entry (NO); T:2999 foreign lock holder gives retry message (NO; DL:402 only checks the second use waits); T:3016 disconnect lock (not the writer).
- 'user-edited managed MCP servers' / `describe('through writeDesktopConfig and removeDesktopConfig')` T:3174 (`connect()` helper wraps the writer, T:3176-3179): T:3189, 3200, 3210, 3239, 3268, 3280, 3292, 3304 fingerprint edit semantics across reconnects (live PART: DC:467 only); T:3219, 3251 disconnect with edits (not the writer, but they start from a writer run); T:3325 journals pending next to previous (PART: DC:667-685); T:3338, 3352, 3364 interrupted run recovery using `renameFault` on the marker (NO; live restores on failure instead, DC:652); T:3377 earlier CLI state refreshed once (NO); T:3405 baseline per config while other connected (PART: DC:687); T:3420 other config's record kept on disconnect (not the writer).
- Reconcile-level tests that call `reconcileManagedMcpServers` directly (T:2216-2338, T:3029-3170) are independent of the writer.

**Other files named in the task (Fact 3)**
- `connect-orchestrator.test.ts`: 65 hits, all the local alias of mocked `connectDesktop` (e.g. :842-857 checks `state.url` passed; :1174-1498, :1893-2682, :2827, :2889, :3196, :4317, :4529 mock results/rejections); stubs `summarizeManagedOauthShapes` at :76.
- `connect-orchestrator.bedrock-gate.test.ts`: 9 hits at :167-170, :360-369, :426-432, :454-455, all alias of mocked `connectDesktop`; `fetchClaudeModels: vi.fn()` at :46.
- `index.test.ts`: 8 hits at :535-689, alias of mocked `connectDesktop`; `summarizeManagedOauthShapes` stub at :104.
- `desktop-library.test.ts`: `withDesktopConfigLock` imported at :35, used :396; test title :389 'is the lock writeDesktopConfig takes: a second holder waits, whichever writer it is' (order assertion strings 'connect' / 'writeDesktopConfig' :393-399). The test uses `withDesktopConfigLock`, not the writer.

### Testing Framework and Patterns
Vitest; per-file temp dirs; `vi.stubEnv('CODEMIE_HOME', ...)` (DC:140); `vi.mock('@/utils/atomic-write.js')` wrapper counting/failing `writeJsonFileAtomic` (DC:13-23); T mocks `node:fs/promises.rename` to fault the marker write (T:14-26); seam injection (`DesktopConnectSeams`) instead of fetch mocking in DC; T uses `globalThis.fetch` stubs.

### Coverage Gaps
Counted from the table (54 tests): COV 3 (1086, 1102, 1116); PART 16; NO 24; DIFF 11 (727, 747, 855, 1000, 1299, 1316, 1486, 1506, 1528, 1557, 1583). `selectDefaultsForFailedFetch` has no direct test; `mergeManagedMcpServers` only a clone test (T:2334); `summarizeManagedOauthShapes` direct test T:2361.

---

## 5. Configuration and Environment

### Environment Variables
- `CODEMIE_HOME` (via `getCodemiePath`): relocates the marker (`proxy/desktop-managed-mcp-state.json`, `.lock`) and the state record (`proxy/desktop-profile-state.json`, L:80,94). Used by tests (DC:140).
- `CODEMIE_DEBUG`: unrelated to the writers.

### Configuration Files
- `~/.codemie/proxy/desktop-managed-mcp-state.json` (marker; `{configs:{<id>:{managedNames,fingerprints,pendingFingerprints?}}, managedNames?}`), `desktop-profile-state.json` (record, `version: 1`), `desktop-managed-mcp-state.json.lock` (pid lock). `connectors/desktop-managed-mcp-servers.json` (bundled defaults, 7 entries: Notion, Linear, Box, Canva, Vercel, Netlify, Miro per T:1273). Claude Desktop base dir via `getDesktopBaseDir()` (D:982).

### Feature Flags and Deployment Concerns
None found for these writers (searched `process.env`/flags in D, C, L).

---

## 6. Risk Indicators

- Deleting the dead writer removes the only tests that exercise `mergeManagedMcpServers` collisions, `selectDefaultsForFailedFetch` and the log payloads end to end (T:1151-1612, 25 tests); 24 of the 54 have no live-path test and 11 describe behaviour the live path does not have (Section 4).
- Failed-fetch default seeding differs on an unreadable stored list (table row 7; T:1299, T:1316 vs `compose` start `[]`, C:274-279, P:234-263): behaviour of the live path is not what the old tests pin.
- `targetOwned` hard-coded `true` at C:490 (row 9): untied pre-config-id marker is adopted for any existing profile (T:2914 not applicable).
- Reconcile and history are computed outside the lock from a snapshot (rows 2, 9); the live apply re-resolves the id under the lock (L:316) and journals under that id (C:373) while history was read for the pre-lock id (C:490).
- Failure semantics differ: live `onFailure` restores the marker (C:383), old writer leaves the journal (T:3325-3364 pin the old behaviour).
- `_meta.json` and the state record are always rewritten live (row 18); T:855 byte-identity cannot hold on the live path.
- Logging contracts asserted in T:1330-1604 (downgrade payload names/URLs, displaced defaults, oauth-shape counts) are not emitted by the live path (row 23); `summarizeManagedOauthShapes` and `buildGatewayConfig` become production-unused with the writer, and three orchestrator test files stub `summarizeManagedOauthShapes`.
- Strict-vs-lenient read (row 3): T:727 and corrupt-file tests presume lenient behaviour the live path rejects.
- File budgets: C is 511 lines and L is 470 lines now (task states ~520 / ~470); D is 1657 lines and holds the shared helpers; the D <-> L circular import (D:35 / L:26-31) already exists.
- Speculative: any move of the shared helpers or hooks between D, C and L touches the three connector files and T (3433 lines, 78 writer references), so the test relocation is larger than the production change.
- Speculative: hosts and list form (row 17) mean a profile written by the old writer (always flat, `*`, string lists) and one written live (composed hosts, layout may be v2) coexist in user libraries; `inference*` unknown keys (row 16) are kept by one and dropped by the other.

---

## 7. Summary for Complexity Assessment

Layers: CLI orchestration -> connector flow (C), library apply/lock/state (L), composer (I), shared managed-MCP helpers (D) -> telemetry-client profile reader/emitter (P, R). The dead writer is confined to D:1165-1405 (about 240 lines) with one result type; its only dependents are tests (T: 78 references, 54 `it` blocks in its own describe, plus 14 more call lines in other describes (T:1777, 2746, 2846-2922, 2958-3006, 3178)) and four comments. Symbols `withDesktopConfigLock`, `configIdOfPath`, `readConfigMeta`, `NO_MANAGED_MCP_HISTORY` have live users; `summarizeManagedOauthShapes`, `buildGatewayConfig`/`DesktopGatewayConfig` and a private bedrock prefix constant lose their only production caller with the writer.

The two pipelines share the merge, reconcile, marker and collision functions but differ in 24 enumerated places; the substantive ones are strict vs lenient reads, record-over-pin id resolution and never rewriting a user's "CodeMie Proxy" profile, failed-fetch seeding on an unreadable list, hard-coded `targetOwned`, pre-lock compute vs in-lock compute, marker narrowing order and restore-on-failure, always-rewritten `_meta.json` plus state record, composed hosts / list form / v2 layout, and the dropped log payloads. Model checking is reached from `connectDesktop` through an injected `fetchModels` seam after the source prompt, and from the old writer by a direct call before the lock.

Test posture: 3 of the 54 writer tests have a direct live equivalent, 16 a partial one, 24 none, 11 describe behaviour the live path does not have. `selectDefaultsForFailedFetch` has no direct test; `mergeManagedMcpServers` only a clone test. Live tests stub `fetchModels`/`fetchCatalog`, so project forwarding, shared-key use and oauth shape forwarding are unasserted on the connect path. Risk factors: loss of end-to-end coverage with the writer, behaviour differences listed above, and file-size budgets on C and L.

---

## 8. External References

None named by the task as an external path or URL. In-repo requirement documents named: `docs/superpowers/tasks/2026-11-26-claude-desktop-gateway-import/story.md` and `spec.md` (both present in that directory; not re-read for this analysis, only referenced as the origin of story AC9/AC17 notes quoted in L:228 and L:238). `.ai-run/guides/testing/testing-patterns.md` exists (headings only read).
