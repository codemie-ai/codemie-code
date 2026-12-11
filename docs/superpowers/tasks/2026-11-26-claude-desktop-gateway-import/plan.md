# Claude Desktop gateway import on connect (EPMCDME-17807) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** `codemie proxy connect --claude-desktop` (and the implicit `--claude-otlp` Desktop route) detects the user's gateway profiles, imports chosen categories into one reused "CodeMie Proxy" profile, records state, and `disconnect` re-applies the user's profile.

**Architecture:** One read-only profile module (the only key table) feeds a pure list/compose module and an I/O library (strict read, lock, atomic apply/restore, state record). `connectDesktop(options, seams)` runs the seven connect steps; `runClaudeDesktop` only calls it and prints.

**Tech Stack:** TypeScript ES modules (`.js` import suffixes, `@/` alias), inquirer, Vitest.

**Spec:** `docs/superpowers/tasks/2026-11-26-claude-desktop-gateway-import/spec.md` (requirements: `story.md`; facts: `technical-analysis.md`). Where they differ, the story wins.

Commit per task using the repository's existing convention (Conventional Commits, ticket ref per `.ai-run/guides/standards/git-workflow.md`). Whole-suite lint/build/test and manual verification belong to the calling flow, not to a task. Tests are written only as each task's `Test-first` line states.

## Global Constraints

- Repo guides: `logger.debug` not `console.log`; names logged only via `sanitizeLogArgs`, never setting values; specific error classes (`ConfigurationError` names the file); `~/.codemie` paths via `getCodemiePath`.
- Every write of a profile, `_meta.json` or the state file goes through `writeJsonFileAtomic` (`src/utils/atomic-write.ts:83`). Never reuse the managed-MCP record's fixed `.tmp` name.
- Every profile id becomes a path only through `profilePath(libDir, id)` (one helper).
- Every profile-derived name shown or put in a prompt goes through one `displayName()` (strip control characters, cap length); `--from` is compared against the raw value.
- Marker only in `~/.codemie/proxy/desktop-profile-state.json`; nothing CodeMie-specific inside Desktop's files. No port check, no override for legacy profiles.
- `requiredEgressHosts()` returns the placeholder `['127.0.0.1']`, in exactly one function.
- Import-time collision check: case-insensitive against org names, exact against bundled names (spec revision 7, after the PR review); user servers among themselves are not deduplicated (`Foo` and `foo` both import); no URL rule and no name-validity filter for user servers.

## Merge gates (not tasks)

- **UNCONFIRMED plugin keys.** Marketplace key, both switch keys, switch value form, and the v2 paths for auth scheme, sign-in, Bedrock and model list are guesses, isolated in one `UNCONFIRMED_KEYS` block of `claude-desktop.profile.ts`. Do not merge until a real Desktop gateway profile with marketplaces and both switches, in each layout, is committed as a fixture and the block is confirmed against it. Until then the fail-visible rule (unmapped key/path containing `marketplace` or `plugin` is named and triggers the loss warning) is the only protection.
- **Placeholder hosts.** `requiredEgressHosts()` stays `['127.0.0.1']` until checked against Desktop's Egress page.

## Review Focus

- Source profile with a sealed key and a host list in v2 layout with real arrays: sealed value skipped and named, list form kept.
- `_meta.json` carrying unknown fields and a dangling entry: unknown fields survive; a missing listed file aborts connect naming it.
- Two CLI runs at once: the lock serialises them; a stale lock from a dead process does not block forever.
- User profile whose name is "CodeMie Proxy" but holds a non-loopback gateway: never rewritten.
- Cancelled prompt in an aggregate connect: no exit code 1, nothing written.

---

## File structure

- Create `src/telemetry/clients/claude-desktop/claude-desktop.profile.ts` (read-only key table, layouts, classify, emit)
- Create `src/cli/commands/proxy/connectors/desktop-import.ts` (pure list and compose)
- Create `src/cli/commands/proxy/connectors/desktop-library.ts` (strict apply/restore, lock, state record)
- Create `src/cli/commands/proxy/connectors/desktop-connect.ts` (`connectDesktop`)
- Create `src/cli/commands/proxy/prompts/desktop-import.ts`
- Modify `connectors/desktop.ts`, `claude-desktop.gateway.ts`, `claude-client-config-state.ts`, `connect-orchestrator.ts`, `disconnect-orchestrator.ts`, `index.ts`, `docs/COMMANDS.md`

---

### Task 1: Profile module and migration of its readers

**Files:**
- Create: `src/telemetry/clients/claude-desktop/claude-desktop.profile.ts`
- Modify: `claude-desktop.gateway.ts:52-118` (`readDesktopGatewayState` gains a distinct "gateway profile, readable, not CodeMie's" value; `namesGateway` not true for an unreadable entry), `connectors/desktop.ts` (`buildGatewayConfig` `:667` becomes the flat emit; `moveDesktopToNamedKey` `:918`; export `parseManagedServerList` `:221` for reuse), `claude-client-config-state.ts:162` (`hasAppliedProviderConfig`)
- Test: `src/telemetry/clients/claude-desktop/__tests__/claude-desktop.profile.test.ts`

**Interfaces:**
- Produces:
```ts
export type ProfileLayout = 'flat' | 'v2';
export type ProfileKind = 'codemie' | 'legacy' | 'user' | 'other';
export interface NormalizedProfile { layout: ProfileLayout; provider?: string; gatewayUrl?: string;
  keyKind: 'sealed'|'local'|'plain'|'none'; mcpServers: Record<string,unknown>[]; hosts: string[]|null;
  marketplaces: unknown[]; switches: {userMarketplaces?: unknown; userPlugins?: unknown};
  other: {path: string; value: unknown}[]; skippedOwned: string[]; unrecognisedPlugin: string[];
  listForm: {mcp: 'string'|'array'; hosts: 'string'|'array'} }
export interface Library { baseDir: string; libDir: string; meta: ConfigMeta; profiles: Map<string,{name:string; raw:unknown; shape:NormalizedProfile; hash:string}> }
export function readLibrary(baseDir: string): Promise<Library>;       // strict: any unreadable/unparseable/missing file -> ConfigurationError naming it
export function profilePath(libDir: string, id: string): string;     // safe id, not `_meta`, resolved parent == libDir, symlink rule as removeDesktopConfig
export function normalizeProfile(raw: unknown): NormalizedProfile;
export function classify(shape: NormalizedProfile, id: string, name: string, record: {codemieProfileId: string|null}|null, localKey: string): ProfileKind;
export function writeProfile(shape: Partial<NormalizedProfile>, layout: ProfileLayout, existing?: unknown): Record<string, unknown>;
```

- [ ] **Step 1: Write failing tests** covering: flat and v2 (`desktop-profile-v2-sample.json`) normalize to the same shape; list keys read as string or array in both layouts; `inferenceGatewayAuthScheme` absent still classifies; ownership by prefix (extra `inferenceFoo` flat key and extra `inference.x` v2 leaf land in `skippedOwned`, never `other`); `classify` order (record id with loopback+local key -> `codemie`; no record + exact name "CodeMie Proxy" + loopback/absent provider -> `codemie`; loopback gateway else -> `legacy`; non-loopback gateway -> `user`; name "not a CodeMie Proxy" with loopback -> `legacy`); `profilePath` rejects `_meta`, `../x`, unsafe ids; `readLibrary` throws naming a missing listed file and an unparseable index; unmapped `marketplace`/`plugin` keys land in `unrecognisedPlugin`.
- [ ] **Step 2: Run** `npx vitest run src/telemetry/clients/claude-desktop/__tests__/claude-desktop.profile.test.ts`; expect FAIL (module missing).
- [ ] **Step 3: Implement the module** with the signatures above. Marketplace/switch keys live only in one `UNCONFIRMED_KEYS` block (one candidate per layout) with a `// UNCONFIRMED: merge gate` comment. `writeProfile` writes v2 lists as arrays, flat lists as JSON strings unless `existing` holds arrays; `$schemaVersion` travels with v2.
- [ ] **Step 4: Migrate the named readers** (`gateway.ts`, `hasAppliedProviderConfig`, `moveDesktopToNamedKey`, `buildGatewayConfig`) to the module without changing the nine "connected" readers' signatures. Add a test pinning the plugin-layer Bedrock resolver (`cloud-provider-conflict/resolver.ts`) as a documented duplicate. Run the existing `claude-desktop.gateway.test.ts` and `desktop.test.ts` `moveDesktopToNamedKey` cases; expect PASS.

Test-first: yes — `classify` returns `legacy` for a loopback gateway profile named "not a CodeMie Proxy" with no record, and `readLibrary` throws a `ConfigurationError` naming a listed-but-missing profile file.

### Task 2: Pure list/compose module and MCP reconcile changes

**Files:**
- Create: `connectors/desktop-import.ts`
- Modify: `connectors/desktop.ts:573-611` (`reconcileManagedMcpServers`: remove the URL drop `:603` and the name-validity filter `:601`; the owned-name test `:580,:602` matches the bundled defaults' names (`exactNames`) exactly and the rest ignoring case; return `{servers, dropped: {name, reason}[]}`; update callers `:813`, `:1047`), `desktop.ts:94` (egress default stays only as the "no limit" value)
- Test: `connectors/__tests__/desktop-import.test.ts`; update `connectors/__tests__/desktop.test.ts` (`reconcileManagedMcpServers` describe ~1715 and `writeDesktopConfig` MCP cases ~1031-1090: space/dot/managed-URL servers now kept)

**Interfaces:**
- Consumes: `NormalizedProfile` (Task 1).
- Produces:
```ts
export type Category = 'mcp' | 'plugins' | 'settings';
export function listSource(shape: NormalizedProfile): { mcp: string[]; plugins: string[]; unrecognisedPlugin: string[]; settings: string[] }; // names via displayName()
export function displayName(raw: string): string;
export function requiredEgressHosts(): string[]; // ['127.0.0.1'] placeholder
export interface ComposeResult { shape: Partial<NormalizedProfile>; imported: {mcp: string[]; marketplaces: string[]; settings: string[]};
  skipped: {item: string; reason: string}[]; collisions: {name: string; with: 'org'|'bundled'}[]; addedHosts: string[]; markerLossWarning: string[] }
export function compose(source: NormalizedProfile | null, accepted: Set<Category>, managed: {org: Record<string,unknown>[]; bundled: Record<string,unknown>[]}, existingCodemie?: NormalizedProfile): ComposeResult;
```

- [ ] **Step 1: Write failing tests** for `compose`: verbatim server objects keep their key order (`name,url,transport,oauth`); names with space/dot import; user `Notion` vs bundled `Notion` and `Heroes` vs org `heroes` are skipped and named in `collisions`, user `notion` vs bundled `Notion` imports; `Foo` and `foo` both import; no URL rule; sealed key values skipped with reason; hosts: source `["github.com","*.corp.example"]` all accepted -> list plus `127.0.0.1` named in `addedHosts`; everything declined with a limited source -> `["127.0.0.1"]`; no source limit or no source -> `["*"]`; no user gateway profile -> both switches on; plugins declined with marketplaces (or `unrecognisedPlugin`) -> `markerLossWarning` names them; reconnect: accepted category replaces same-named entries, declined leaves existing content.
- [ ] **Step 2: Run** `npx vitest run src/cli/commands/proxy/connectors/__tests__/desktop-import.test.ts`; expect FAIL.
- [ ] **Step 3: Implement** `desktop-import.ts` and the `reconcileManagedMcpServers` change (it is the only home of the user-vs-managed collision rule; composer and report read `dropped`, also on reconnect). Connection-critical settings are never taken from the source.
- [ ] **Step 4: Update** the `desktop.test.ts` cases named above and run it; expect PASS.

Test-first: yes — `compose` with user servers `notion` and `Foo`/`foo` against bundled `Notion` imports `notion`, `Foo` and `foo` in source key order; a user `Notion` is skipped and named.

### Task 3: Library I/O: lock, state record, apply

**Files:**
- Create: `connectors/desktop-library.ts`
- Modify: `connectors/desktop.ts:~960` (`getDesktopConfigPath` returns the CodeMie profile's path from the record when it exists, else a fresh one)
- Test: `connectors/__tests__/desktop-library.test.ts`

**Interfaces:**
- Consumes: `Library`, `profilePath`, `writeProfile` (Task 1).
- Produces:
```ts
export interface DesktopState { version: 1; baseDir: string; codemieProfileId: string|null; applied: boolean; previousAppliedId: string|null;
  sourceProfile: {kind: 'profile'; id: string; name: string} | null;
  imported: {mcp: string[]; marketplaces: string[]; settings: string[]};
  legacyProfiles: {id: string; name: string; gateway: string; keyKind: 'sealed'|'local'|'plain'; seenAt: string}[] }
export function getDesktopStatePath(): string;               // getCodemiePath('proxy/desktop-profile-state.json'); names/ids/host:port only
export function readDesktopState(): Promise<DesktopState | null>; // absent or unreadable -> null, logged
export function withDesktopLock<T>(fn: () => Promise<T>): Promise<T>; // exclusive lock file under ~/.codemie/proxy/, shared by connect and disconnect, stale lock from a dead pid reclaimed
export function applyCodemieProfile(args: { baseDir: string; profileId: string|null; profile: Record<string,unknown>; sourceHash: {id: string; hash: string}|null; state: Omit<DesktopState,'applied'|'previousAppliedId'> }): Promise<{profileId: string; previousAppliedId: string|null}>;
```

- [ ] **Step 1: Write failing tests**: `applyCodemieProfile` re-reads `_meta.json` strictly, recomputes `appliedId`/`previousAppliedId` from that copy (kept only when CodeMie's profile is itself applied), aborts with nothing written when the source hash changed, writes profile then record then `_meta.json` last, preserves unknown `_meta` fields and other entries, names already-written files if the `_meta.json` write fails; a legacy profile is added to `legacyProfiles` once (no duplicate by id); `previousAppliedId` is null when the applied profile is legacy; a second lock holder waits or fails cleanly.
- [ ] **Step 2: Run** `npx vitest run src/cli/commands/proxy/connectors/__tests__/desktop-library.test.ts`; expect FAIL.
- [ ] **Step 3: Implement** all writes through `writeJsonFileAtomic`; an existing "CodeMie Proxy" entry is reused (found by record id, else the name fallback only when no record), never duplicated.

Test-first: yes — apply with a changed source hash writes no file, and apply keeps an unknown `_meta.json` field and every other entry.

### Task 4: Connect flow and route decision

**Files:**
- Create: `connectors/desktop-connect.ts`
- Modify: `connect-orchestrator.ts:769-823` (`runClaudeDesktop` calls `connectDesktop` and prints; cancel returns `{ok:false, skipped:true}` with a "cancelled, nothing changed" line, as `TargetResult.skipped` `:754` already supports), `connect-orchestrator.ts:201-238` (`resolveClaudeRoutes`), `claude-client-config-state.ts:190` (`decideDesktopRoute` returns `route` for a user or legacy gateway; other providers and `hasAppliedProviderConfig` still skip; drop `DESKTOP_SWITCH_HINT` use `:188`), `connectors/desktop.ts` (retire `writeDesktopConfig` in-place use on this path; `moveDesktopToNamedKey` stays)
- Test: `connectors/__tests__/desktop-connect.test.ts`; update `proxy/__tests__/claude-client-config-state.test.ts:132`, `connect-orchestrator.test.ts`

**Interfaces:**
- Consumes: Tasks 1-3.
- Produces:
```ts
export interface DesktopConnectOptions { from?: string; import?: Category[] | 'all' | 'none'; interactive: boolean; state: DaemonState; verbose?: boolean }
export interface DesktopConnectSeams { prompts: { pickSource(names: string[]): Promise<string|null>; confirmCategory(c: Category, names: string[]): Promise<boolean|null> }; // null = cancelled
  fetchCatalog: typeof fetchManagedMcpServers; fetchModels: typeof fetchClaudeModels; baseDir?: string }
export interface DesktopConnectResult { status: 'applied'|'cancelled'; profileId?: string; report: string[]; warnings: string[] }
export function connectDesktop(options: DesktopConnectOptions, seams: DesktopConnectSeams): Promise<DesktopConnectResult>;
```

- [ ] **Step 1: Write failing tests** against fakes: strict read aborts with no write and names the file (AC12); one candidate or the applied user profile is the source; several candidates, none applied: prompt or `--from <name|id>` (raw comparison), and with no terminal and no `--from` writes nothing and lists names; `--from` naming CodeMie's or a legacy profile errors with no change; legacy profile never offered, message says re-enter earlier values; no terminal and no `--import` imports nothing, prints found items and the exact option, loss warning first, then applies (same for the implicit `--claude-otlp` route, never skipped); `--import mcp,plugins,settings|all|none` answers without asking; projects statement printed with no counts; cancel returns `cancelled` and writes nothing; model/org-catalog fetch failure changes nothing; report names applied profile, imported items with source, skips, collisions, added hosts, restart notice.
- [ ] **Step 2: Run** `npx vitest run src/cli/commands/proxy/connectors/__tests__/desktop-connect.test.ts`; expect FAIL.
- [ ] **Step 3: Implement** `connectDesktop` in the spec's seven steps (read, classify, pick source, fetch and list, choose with gate `canPromptForProject()` from `@/utils/interactive.js`, warn then apply under `withDesktopLock`, report). Update `decideDesktopRoute` and `resolveClaudeRoutes`, then the changed route and orchestrator tests.

Test-first: yes — non-interactive `connectDesktop` with a user gateway profile and no `--import` leaves the user profile file byte-identical, applies the CodeMie profile, and returns the found-items line.

### Task 5: Disconnect

**Files:**
- Modify: `disconnect-orchestrator.ts:71` (`disconnectClaudeDesktop`), `connectors/desktop.ts:989` (`removeDesktopConfig` through the profile module for the no-record path, symlink rule kept), `client-targets.ts:160` (unchanged call)
- Modify: `connectors/desktop-library.ts` (add `restoreUserProfile`)
- Test: `connectors/__tests__/desktop-library.test.ts`, `proxy/__tests__/disconnect-orchestrator.test.ts`; update `desktop.test.ts` `removeDesktopConfig` (~1414) where it asserts delete-on-empty for the no-record path only

**Interfaces:**
- Consumes: `DesktopState`, `withDesktopLock`, `classify` (Tasks 1, 3).
- Produces:
```ts
export function restoreUserProfile(baseDir: string): Promise<{ applied: string|null; restored: boolean; imported: DesktopState['imported']; source: DesktopState['sourceProfile'] }>;
```

- [ ] **Step 1: Write failing tests**: with a record whose id passes `classify` step 1 and CodeMie's profile applied -> `_meta.json` `appliedId` re-points to `previousAppliedId` when readable, else cleared with "nothing to restore"; the CodeMie profile file, its entry and every other `_meta` field unchanged; record rewritten with `applied: false` and kept, managed-MCP state kept; a different applied profile stays applied (AC18) and only `applied: false` is written; a record id that now fails the loopback/local-key check is dropped from the record, file unchanged, message says so; `_meta.json` write fails -> record not written; no record -> in-place `removeDesktopConfig` for legacy profiles as today; name-adopted "CodeMie Proxy" takes the record path; output reads `imported` and `sourceProfile` from the record.
- [ ] **Step 2: Run** `npx vitest run src/cli/commands/proxy/connectors/__tests__/desktop-library.test.ts src/cli/commands/proxy/__tests__/disconnect-orchestrator.test.ts`; expect FAIL.
- [ ] **Step 3: Implement** `restoreUserProfile` under `withDesktopLock` (`_meta.json` first, record second) and wire `disconnectClaudeDesktop` to print applied profile, what CodeMie had imported and from which profile, and the restart notice; failures set `process.exitCode = 1` as today.

Test-first: yes — disconnect with a record and CodeMie's profile applied re-points `appliedId` to `previousAppliedId`, leaves the CodeMie profile file and unknown `_meta.json` fields unchanged, and writes `applied: false`.

### Task 6: Prompts, CLI options, help and docs

**Files:**
- Create: `src/cli/commands/proxy/prompts/desktop-import.ts` (pattern of `prompts/analytics-confirmation.ts`: pure message builders plus inquirer `list`; `ExitPromptError`/`AbortPromptError` -> `null`; all names through `displayName()`)
- Modify: `index.ts:336-402` (add `--from <profile>` and `--import <mcp,plugins,settings|all|none>` to the shared connect command, add to `UnifiedConnectOptions`), `connect-orchestrator.ts:126` (`ConnectOptions.from`, `.import`; pass to `runClaudeDesktop`; help text `:541-557`), `docs/COMMANDS.md:94-123`
- Test: `prompts/__tests__/desktop-import.test.ts`; update `proxy/__tests__/index.test.ts`

**Interfaces:**
- Consumes: `DesktopConnectSeams.prompts` (Task 4).
- Produces: `pickSource(names): Promise<string|null>`, `confirmCategory(category, names): Promise<boolean|null>`, plus the pure builders `buildSourceMessage(names)` and `buildCategoryMessage(category, names)`.

- [ ] **Step 1: Write failing tests**: message builders strip control characters and cap length of a hostile name; `--import` parsing rejects an unknown category with a `ConfigurationError` that lists the valid values; `index.test.ts` shows both options are parsed on `connect`.
- [ ] **Step 2: Run** `npx vitest run src/cli/commands/proxy/prompts/__tests__/desktop-import.test.ts src/cli/commands/proxy/__tests__/index.test.ts`; expect FAIL.
- [ ] **Step 3: Implement** the prompt module, option parsing (shared by `--claude-desktop` and the implicit `--claude-otlp` route), `runClaudeDesktop` wiring of real prompts into the seams, help text, and the `docs/COMMANDS.md` section (import categories, `--from`, `--import`, non-interactive behaviour, disconnect restore, legacy profiles, dormant "CodeMie Proxy" profile). `--yes` does not imply an import.

Test-first: yes — `buildCategoryMessage('mcp', ['Evil\u001b[2J name'])` contains no control character and `--import bogus` throws `ConfigurationError`.

---

## Self-review

- Spec coverage: S-AC1..S-AC14 map to Tasks 4 (1, 3, 4, 8, 10 route, 12, 14), 2 (5, 7, 13), 3 (8, 9), 5 (11, 14), 1 (12, ownership, layouts), 6 (2, 4 options). Plan notes: lock (Task 3), `writeJsonFileAtomic` for the record (Task 3), cancel as skipped (Task 4), `profilePath` (Task 1), `displayName` (Task 2), module cut with `connectDesktop(options, seams)` (Tasks 3-4).
- negative-constraints: honoured. Account MCP connectors are not mentioned in any output (Task 4 report); no CodeMie marker inside Desktop's files (Task 3 writes only the state file); no hosts of imported MCP servers added (Task 2); no URL rule or case dedupe among user servers (Task 2); no layout conversion (Task 1 `writeProfile`); other clients' connectors untouched (only `desktop.ts`, `gateway.ts` readers change; `isLoopbackGatewayUrl` keeps its signature); org "never revoke on failed fetch" and org-vs-bundled merge rules unchanged (Task 2 keeps them).
- Task count is 6, at the stated ceiling.
