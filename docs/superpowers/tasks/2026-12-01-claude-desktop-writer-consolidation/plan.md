# Claude Desktop Writer Consolidation Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** One managed-MCP compose-and-journal pipeline (`connectDesktop` -> `applyCodemieProfile`) and no second writer, with the old writer's two missing guarantees ported first and every old behaviour kept covered.

**Architecture:** Port two guarantees into the live path with failing tests first (A). Write a coverage map of all old tests before touching any (B). Re-point the tests the map says need porting at `connectDesktop` or the shared functions (C). Delete the dead writer, its now-unused symbols and the old tests (D).

**Tech Stack:** TypeScript (ESM, `.js` import suffixes, `@/` alias), Vitest. Research: `technical-analysis.md` (Section 4 = per-test table, Section 6 = the 24 pipeline differences).

**Spec:** none; requirements inline from the caller. User decisions are settled and not reopened here.

**7 tasks, more than the usual 6: the required order (A1, A2, map, port x2, delete x2) needs them.**

## Global Constraints

- Commit per task using the repository's existing convention (Conventional Commits, Jira key EPMCDME-17807 as in recent commits). Commits: A1 = Task 1, A2 = Task 2, C = Tasks 4+5 together, D = Tasks 6+7 together. Task 3 is not committed by the code commits.
- Never stage anything under `docs/superpowers/tasks/`; never stage the three `bin/*-acp.js` mode-only changes (stage files by explicit path); never `--no-verify`.
- Every `git commit` and every integration test runs under `unshare -rm` with an empty dir bind-mounted over `/etc/bash_completion.d`. If a staged diff exceeds ~1 MB (Task 6/7 may), tell the user and use the `NODE_OPTIONS` preload that raises maxBuffer for `git diff --staged`; never skip the secrets scan.
- `desktop-connect.ts` stays at or below 511 lines, `desktop-library.ts` at or below 470 (move code out or compress if a port needs lines).
- Do not touch the eight follow-up fixes or CR-002/003/004. Plugin marketplace/switch keys stay in their UNCONFIRMED block; `requiredEgressHosts` stays a placeholder. No user-visible connect/disconnect change beyond the two ported guarantees.
- The user asked for tests (AGENTS.md otherwise forbids them). Run only the files named per task; no whole-suite gate tasks.
- Test command: `npx vitest run <file>` (conventions: `.ai-run/guides/testing/testing-patterns.md`).

## Review Focus

- Failed fetch plus a stored list that is a JSON object, number or bad JSON: no defaults seeded, no throw (Task 1).
- Untied marker state plus a profile named "CodeMie Proxy" that CodeMie never wrote: its servers are not revoked (Task 2).
- `appliedId` of `'../outside'` or `''` in `_meta.json`: no write outside the library, fresh id (Task 5).
- A corrupt marker file: treated as empty history, connect succeeds (Task 5).
- A catalog entry that collides with a default by trailing-slash URL or by case-insensitive name (Task 4).

---

### Task 1: Guarantee 1 - failed fetch with an unreadable stored list seeds no defaults (commit A1)

**Files:**
- Modify: `src/cli/commands/proxy/connectors/desktop-connect.ts:262-264` (`composeProfile`)
- Test: `src/cli/commands/proxy/connectors/__tests__/desktop-connect.test.ts` (inside `describe('steps 4 and 6 ...')`, next to the failed-fetch test at :447)

**Interfaces:** Consumes `NormalizedProfile.mcpUnreadable` (`claude-desktop.profile.ts:30`, set by `readLists` when the stored list is not an array or a JSON string of one). Produces nothing new.

Test-first: yes - `a failed org fetch with an unreadable stored managed list seeds no bundled defaults`: today all 7 defaults are written.

- [ ] **Step 1: Write two tests.** Seed the CodeMie profile (id `cm`, named "CodeMie Proxy", loopback gateway, named key like `CODEMIE_MARKED` at :723) with `managedMcpServers: '{not json'` in one test and `managedMcpServers: JSON.stringify({ name: 'x' })` in the other; `fetchCatalog` resolves `null`; run `connectDesktop(options({ import: 'none' }), seams())`. Assert `servers(profile)` equals `[]` (old contracts: `desktop.test.ts:1299`, `:1316`) and that it does not throw.
- [ ] **Step 2: Run and see both fail** (7 names written instead of `[]`).
- [ ] **Step 3: In `composeProfile`, seed `[]` when `existingShape?.mcpUnreadable === true`,** else `selectDefaultsForFailedFetch(existingShape?.mcpServers ?? [])`. Keep the file's line count flat. The old function's own warn is not re-emitted here: compose already tells the user the stored list was unreadable (`desktop-import.ts:143`); say so in the commit body.
- [ ] **Step 4: Run `desktop-connect.test.ts` and `desktop-import.test.ts`; all pass.** Commit the two files by path.

### Task 2: Guarantee 2 - `targetOwned` only for a profile that is positively CodeMie's (commit A2)

**Files:**
- Modify: `src/cli/commands/proxy/connectors/desktop-connect.ts:489-491` (replace the literal `true`; extend the existing import from `./desktop.js` with `isCodeMieDesktopConfig`)
- Test: `src/cli/commands/proxy/connectors/__tests__/desktop-connect.test.ts`, `describe('managed-MCP marker journal')`

**Interfaces:** Consumes `isCodeMieDesktopConfig(meta: ConfigMeta, configId: string, entry: unknown, localKey: string): boolean` (`desktop.ts:1054`), `library.meta`, `existing.raw`, `record?.codemieProfileId`. `targetOwned = existing !== undefined && (record?.codemieProfileId === codemieId || isCodeMieDesktopConfig(library.meta, codemieId, existing.raw, state.gatewayKey))`.

Test-first: yes - `ignores an untied marker state when the existing profile is not CodeMie-written`: today the untied `oldserver` is adopted and revoked.

- [ ] **Step 1: Write two tests** mirroring `desktop.test.ts:2900` and `:2914`. Marker file holds `{ managedNames: ['oldserver'] }` (no `configs`); successful fetch (`fetchCatalog` resolves `[]`). (a) profile `b` named "CodeMie Proxy" holding a loopback gateway with key `${GATEWAY_KEY}.claude-desktop` and `managedMcpServers` containing `oldserver`: after connect `oldserver` is gone. (b) profile `b` holding only `{ someUserPreference: 'x', managedMcpServers: [oldserver] }`: `oldserver` is still in the written list.
- [ ] **Step 2: Run; (b) fails, (a) already passes** (regression guard).
- [ ] **Step 3: Implement the `targetOwned` expression above** in place of `true`. If the file grows past 511 lines, move `composeProfile`'s seed choice or the expression into a small helper in `desktop-import.ts`.
- [ ] **Step 4: Run `desktop-connect.test.ts`, `desktop-library.test.ts`; pass.** Commit by path.

### Task 3: Coverage map (B), not committed

**Files:**
- Create: `docs/superpowers/tasks/2026-12-01-claude-desktop-writer-consolidation/test-coverage-map.md`

Test-first: no - a document; it gates Tasks 4-7.

- [ ] **Single step:** re-read `desktop.test.ts` and write one row per item, using the table in `technical-analysis.md` Section 4 as the starting point but re-verifying each line number: the 54 `it` blocks of `describe('writeDesktopConfig')` (:630-1613); the 14 other call lines (:1777, 2746, 2846-2922, 2958-3006, 3178, with the tests around them: tied/untied marker :2839-2926, serialized writes :2951-3016, user-edited servers :3174-3420); the `writeDesktopConfig` aliases in `connect-orchestrator.test.ts`, `connect-orchestrator.bedrock-gate.test.ts`, `index.test.ts` (aliases of the mocked `connectDesktop`, nothing to port) and the `summarizeManagedOauthShapes` stubs at `connect-orchestrator.test.ts:76`, `bedrock-gate.test.ts:52`, `index.test.ts:104`; `desktop-library.test.ts:389-399` (title only). Each row ends in exactly one of: (a) the existing live test, by name; (b) the new test it becomes (file, title, which task writes it, `connectDesktop` or the shared function); (c) `removed: <reason>`, allowed only for behaviour the live path deliberately lacks. Pre-decided classes: removed - old return shape (`activated`), always-rewrite vs byte-identical `_meta.json` (:855), strict reads vs lenient (:727, applied entry with no file), legacy/unrecorded loopback profile left alone (:747, :1000), marker left pending after a failed write vs restore (:3338-3364, replaced by `desktop-connect.test.ts:652`), `buildGatewayConfig`/`summarizeManagedOauthShapes` direct tests (:142-152, :2361, deleted with their symbols), log-payload tests :1486-1583 and :1506 (decision: the live path keeps its count-only downgrade warn and no displaced-defaults or oauth-shape log; the data those logs carried, `oauthDowngrades` and `displacedDefaults`, is pinned by direct `mergeManagedMcpServers` tests in Task 4, and the written-count 7 by the seeding test); :1299/:1316 are covered by Task 1; :2900/:2914 by Task 2. End with counts (covered, ported, removed) and a one-line reason per removed test; the 54 + the extra tests must all appear. Flag any item the pre-decided classes do not fit rather than guessing.

### Task 4: Port the managed-list composition tests (commit C, part 1)

**Files:**
- Create: `src/cli/commands/proxy/connectors/__tests__/desktop-connect.managed-mcp.test.ts` (own small seed/harness; do not edit the 837-line `desktop-connect.test.ts` harness)
- Test only; production code must not change

**Interfaces:** Consumes `connectDesktop(options, seams)` with `fetchCatalog` / `fetchModels` stubs and `CODEMIE_HOME` stubbed to a temp dir (as in `desktop-connect.test.ts:135-153`), and `mergeManagedMcpServers(defaults, org)` returning `{ managed, oauthDowngrades, displacedDefaults }`.

Test-first: yes - each ported test is written first against the live path as the map (b) rows say; any that fails on the first run exposes a real live-path gap: stop and report it to the caller instead of changing production code.

- [ ] **Step 1: Write the tests the map assigns here** (old line in each title): no-library first connect writes `<uuid>.json` and `_meta.json` with the CodeMie entry (:654); failed fetch seeds all 7 defaults in bundled order (:1268); org entry shadowing a default by name and by URL survives a failed fetch (:1234, :1253); org echo of a public default is not duplicated (:1151); backend replaces a default by name and by URL (:1207, :1221); non-colliding defaults precede org entries (:1601); structured oauth object, legacy `auth: 'oauth'` and omitted `oauth` (:1161-1189); `oauth:false` and no-auth colliding entries forwarded verbatim (:1330, :1359, :1372); trailing-slash URL variant drops the default, no downgrade (:1392); previously managed internal server kept when reported without auth (:1424); user servers with spaces/dots/managed URL kept and one named like a default dropped (:1276); vertex-only catalog succeeds (:952).
- [ ] **Step 2: Add direct `mergeManagedMcpServers` tests** for the old log contracts: `displacedDefaults` is `['Notion']` for a name collision, holds the default for a trailing-slash variant, is `[]` with no collision (:1528, :1557, :1583); `oauthDowngrades` names and URLs match the old downgrade payload and are empty on name-only reuse (:1448, :1464, :1486).
- [ ] **Step 3: Run the file; all pass.** Do not commit yet (commit C is made after Task 5).

### Task 5: Port the profile, marker and lock tests (commit C, part 2)

**Files:**
- Modify: `src/cli/commands/proxy/connectors/__tests__/desktop-connect.managed-mcp.test.ts` (or a second new file `desktop-connect.profile.test.ts` if it passes ~600 lines)
- Test only

Test-first: yes - same rule as Task 4 (a failure means a live-path gap: report, do not patch production).

- [ ] **Step 1: Write the tests the map assigns here:** project forwarded to `fetchModels` and no `inferenceModels` written (:673); project with no Claude models names the project in the error (:691, :942); catalog 5xx still writes (:714); shared key used for the catalog call, named key written (:988); existing CodeMie profile with a bedrock provider, stale `inferenceModels`, OIDC and `inferenceBedrock*` keys is ended on gateway keys, user key kept (:927, :969, :1020, :1040); non-inference keys kept and URL overwritten (:912); user MCP server in the CodeMie profile kept (:846); `appliedId` `'../outside'` and `''` give a fresh id and touch nothing outside the library (:866, :880); stale non-gateway applied entry left alone (:892); pinned path not yet in the library writes that entry (:763); corrupt marker treated as empty (:1120); failed fetch leaves marker bytes unchanged (:1135); top-level `managedNames` mirror (:2857); tied/untied marker, other config's record kept (:2868, :2886); concurrent connects register one entry (:2954); pin accepted when no owned entry (:2989); foreign lock holder gives the retry message (:2999); fingerprint edit semantics across reconnects (:3189-3304), pending next to previous (:3325), earlier-CLI state refreshed once (:3377), baseline per config (:3405); connect then `removeDesktopConfig` removes the named key (:1012, :1777).
- [ ] **Step 2: Run the new file(s), `desktop-connect.test.ts`, `desktop-library.test.ts`; pass.** Update the map's (b) rows to the final test titles. Commit C: stage only the test files by path.

### Task 6: Delete the old tests (commit D, part 1)

**Files:**
- Modify: `src/cli/commands/proxy/connectors/__tests__/desktop.test.ts` (remove `describe('writeDesktopConfig')` :630-1613, the other call sites, the import at :73, helpers left unused)
- Modify: `src/cli/commands/proxy/__tests__/connect-orchestrator.test.ts:76`, `connect-orchestrator.bedrock-gate.test.ts:52`, `index.test.ts:104` (drop the `summarizeManagedOauthShapes` stub keys)
- Modify: `desktop-library.test.ts:389-399` (reword the title/strings that name the dead writer; keep the lock-order assertion)

Test-first: no - deletion only, one step. Precondition: every map row is (a), (b) with a passing test, or (c); stop if any is open. Also delete the direct tests of the symbols Task 7 removes (`buildGatewayConfig` :142-152, `summarizeManagedOauthShapes` :2361-2375) and list every removed test with its reason from the map in the final report.

- [ ] **Single step:** make the deletions, then run `desktop.test.ts`, the three orchestrator files, `desktop-library.test.ts` (pass), and `npx tsc --noEmit` (still compiles; the production writer still exists).

### Task 7: Delete the dead writer and its orphan symbols (commit D, part 2)

**Files:**
- Modify: `src/cli/commands/proxy/connectors/desktop.ts` (`WriteDesktopConfigResult` :1165-1172, `writeDesktopConfig` :1192-1219, `writeDesktopConfigLocked` :1221-1405, and, after re-checking, `summarizeManagedOauthShapes` :525, `buildGatewayConfig` :972, `DesktopGatewayConfig` :947, `DESKTOP_BEDROCK_KEY_PREFIX` :53, plus imports left unused)
- Modify: comments naming the writer at `desktop-library.ts:154`, `desktop.ts:1518`, `managed-mcp-remote.ts:177`

Test-first: yes - the check is `grep -rn "writeDesktopConfig\|WriteDesktopConfigResult" src` returning zero hits and `npx tsc --noEmit` plus `npm run lint` passing; before the deletion the grep returns hits.

- [ ] **Single step:** for each orphan candidate run `grep -rn <name> src`; delete it only if nothing outside `desktop.ts` and already-deleted tests references it (the exported `DESKTOP_BEDROCK_KEY_PREFIX` in `claude-desktop.profile.ts:65` and its pin test stay). Keep `withDesktopConfigLock`, `configIdOfPath`, `readConfigMeta`, `NO_MANAGED_MCP_HISTORY`, `isCodeMieDesktopConfig`. Run `desktop.test.ts`, `desktop-connect*.test.ts`, `desktop-library.test.ts`, the three orchestrator files, `claude-desktop.profile.test.ts`, then commit D (Tasks 6+7) with the size-check rule from Global Constraints.

## Self-review notes

- Negative constraints: honoured - no task edits the eight follow-ups, CR-002/003/004, the UNCONFIRMED plugin keys or `requiredEgressHosts`; no task changes connect/disconnect behaviour beyond Tasks 1-2; Tasks 4-5 are test-only and stop on a gap rather than patching; no gate or manual-verification task; no `--no-verify`, no staging of the task dir or `bin/*-acp.js`.
- Behaviour count: every one of the 54 plus the extra call-site tests lands in the map as covered, ported or removed-with-reason; removed tests are listed in the final report.
