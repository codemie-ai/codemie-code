# Spec: Claude Desktop gateway import on connect (EPMCDME-17807)

Requirements are `story.md` (ACs, NGs, decisions D1-D16 settled). This spec says how connect/disconnect change, and what is assumed. Code refs are to `src/cli/commands/proxy/` unless noted; facts about today's code come from `technical-analysis.md` §2; profile-layout facts from `desktop-profile-v2-sample.json` and read-only inspection of the user's machine. Revision 6 applies the architecture review (AR-1..AR-13) and the user's story-versus-spec decisions (see "Confirmed by the user"). Revision 7 applies the PR review: a user server is compared with a bundled default by its exact name, with an org server ignoring case (story Context, AC5, AC5a). Where this spec and the story differ, the story wins. Spec criteria are numbered S-AC1..S-AC14 and cite the story id they carry.

## Approach

Connect stops writing into the applied profile. It reads the whole Desktop profile library once, finds the user's gateway profiles, asks what to import, builds one reused "CodeMie Proxy" profile, applies it, and records how to undo. Disconnect re-applies the user's profile and leaves the CodeMie profile in place, dormant.

Today (`connectors/desktop.ts:734-904`): `writeDesktopConfig` writes in place into the applied profile, drops `_meta.json` extras, falls back silently to `{}` on unreadable files, and creates a second profile when none is applied. `removeDesktopConfig` (`:989`) acts on the applied profile only, requires loopback shape plus the local key before deleting (`:1027-1033`), and restores nothing. "CodeMie's" is decided by shape in `gateway.ts:52`, with no record. `coworkEgressAllowedHosts` is written as `["*"]` (`DEFAULT_COWORK_EGRESS_ALLOWED_HOSTS`, `:94`).

### Evidence from the user's machine (Windows, `%LOCALAPPDATA%\Claude-3p\configLibrary`)

- Both profiles on disk store `managedMcpServers` and `coworkEgressAllowedHosts` as real JSON arrays; connect writes them as JSON strings (`desktop.ts:875-876`).
- `inferenceGatewayAuthScheme` is absent in one profile that otherwise points at CodeMie (`inferenceProvider: gateway`, loopback URL, sealed key, `inferenceCredentialKind: static`).
- The index lists "Foundry Proxy" and "not a CodeMie Proxy" (applied); both are loopback gateways with sealed keys and there is no CodeMie record.
- A saved profile holds both `Notion` (bundled) and `notion` (user): Desktop itself treats MCP server names as case-sensitive and blocks only identical names (verified by the user in Desktop). The import-time check therefore compares a user server with a bundled default by exact name, and with an org server ignoring case (see Composing).
- A user server's key order is `name,url,transport,oauth`; managed entries are `name,transport,url,oauth`.
- Neither profile has plugin marketplaces or switches.

### Profile module: the only reader and key table (AR-6, AR-1, AR-2, AR-3)

Desktop has two layouts. **Flat** (what connect writes today and what is on the user's disk): `inferenceProvider`, `inferenceGatewayBaseUrl`, `inferenceGatewayApiKey`, `modelDiscoveryEnabled`, `coworkEgressAllowedHosts` and `managedMcpServers`. **v2** (`desktop-profile-v2-sample.json`): `$schemaVersion: 2`, `inference.{provider,baseUrl,credential.{kind,apiKey}}`, `models.discoveryEnabled`, `mcp.managedServers[]`, `workspace.allowedEgressHosts[]`. The repo has no `schemaVersion` handling.

`src/telemetry/clients/claude-desktop/claude-desktop.profile.ts` (read-only shared helpers beside `gateway.ts`; the CLI layer imports it, the telemetry layer never imports the CLI) is the only code that knows profile key names and layouts:

- `readLibrary(baseDir)` reads `_meta.json` and every listed profile once: meta, id -> normalized profile, per-file read errors. `profilePath(libDir, id)` is the only way an id becomes a path (safe id as in `gateway.ts:36`, not `_meta`, resolved parent equals the library, symlink rule as today's remove; an unsafe id is a `ConfigurationError` naming the file).
- `normalizeProfile(raw)` reads either layout into one shape: provider, gateway URL and key, MCP servers (array), host list, marketplaces/switches, owned settings, other settings (every unmapped key or path, with its layout path). **Both list keys (`managedMcpServers`, `coworkEgressAllowedHosts`, and the v2 `mcp.managedServers`, `workspace.allowedEgressHosts`) are read as a JSON string or a real array**, in both layouts, through one parser (`parseManagedServerList`, `desktop.ts:221`, exported from the module's one place and reused for hosts).
- `inferenceGatewayAuthScheme` (and its v2 counterpart) is **optional everywhere**: `classify`, the owned set and the loopback/local-key checks never require it.
- `writeProfile(shape, layout)` is the only emitter. `buildGatewayConfig` (`desktop.ts:667`) becomes the flat emit of it.
- `classify(normalized, record, localKey)` returns `codemie | legacy | user | other`; used by connect, restore and the no-record disconnect (see Identity).
- Migrating onto the module (named so none is missed): `gateway.ts` (`readDesktopGatewayState` gains a distinct "gateway profile, readable, not CodeMie's" value; `namesGateway` no longer true for an unreadable entry by accident), `hasAppliedProviderConfig` (`claude-client-config-state.ts:162`), `moveDesktopToNamedKey`, `removeDesktopConfig`, `buildGatewayConfig`. The nine "connected" readers keep their signatures. The plugin-layer Bedrock check (`cloud-provider-conflict/resolver.ts`, `provider.ts`) stays a documented duplicate pinned by a test.

**Writer layout (AR-2).** A CodeMie profile that already exists keeps its layout. A new one takes the **source's layout when importing from a v2 source**, and is flat otherwise (flat source, or nothing imported); `$schemaVersion` travels with v2. Chosen over "always flat" because flat would drop the nested items of the likely v2 source, and over conversion because converting needs paths nobody has seen. The v2 paths for CodeMie-owned parts beyond the sample's four (auth scheme, sign-in, Bedrock, model list) and for marketplaces/switches are UNCONFIRMED (Open risks). An item the written layout does not read counts as skipped and is named (story AC14).

**Writer value form for the two list keys.** v2 writes real arrays (as the sample shows). Flat: a CodeMie profile that already exists keeps the form each key already has; a new flat profile writes JSON strings, as connect does today. Chosen because strings are the form connect wrote and Desktop loaded (`desktop.ts:875-876`), arrays are the form Desktop shows on disk, both load, and preserving the form avoids a rewrite Desktop did not ask for. Whether Desktop rewrites strings to arrays on save is unverified. Imported settings are copied in whatever form the source holds.

**Ownership fails closed (AR-3).** CodeMie-owned = flat: every key starting `inference`, plus `modelDiscoveryEnabled`, `coworkEgressAllowedHosts`, `managedMcpServers`; v2: the whole `inference` and `models` objects, `mcp.managedServers`, `workspace.allowedEgressHosts`. This covers every sign-in, credential-helper and OIDC key (`GATEWAY_SIGN_IN_KEYS`, `desktop.ts:58`) in both layouts, whether or not the auth-scheme key is present. **Connection-critical settings (gateway URL, key, provider, credential kind, auth scheme) are always CodeMie's and never taken from the source.** A user key under an owned subtree that is not mapped is listed as skipped ("gateway setting, CodeMie's") and never copied. The same function drives the no-record disconnect. The `__sealed__:` value skip stays.

### Identity and state record: which profile is CodeMie's (AR-5, story AC17, D10)

**Record first, content second, never name alone.** CodeMie's profile is identified by `codemieProfileId` in the record (below). `classify` order:

1. The id in the record → `codemie`, provided the profile still passes the same loopback and local-key checks as today's remove (`desktop.ts:1027-1033`). If it fails (the user edited it into their own gateway), the record's `codemieProfileId` is dropped, the file is left unchanged, the message says so, and the profile is then classified by steps 3-4.
2. **Only when no record exists** (absent or unreadable): the entry named exactly `CodeMie Proxy` whose provider is a loopback gateway or absent → `codemie` (adopted by name; a fallback). With a record, names are not consulted.
3. **Legacy**: a profile written by an earlier connect version that holds CodeMie's gateway with no record: provider `gateway` and a loopback base URL, any other profile. It may be a user profile that old connect overwrote in place, or one old connect created. The key kind (`sealed`, `local` or `plain`) is recorded, not tested; there is no port check and no "this one is mine" override. A legacy profile is never a source or restore target; connect leaves it unchanged and tells the user to re-enter their earlier gateway values in Desktop (story AC17).
4. A gateway on a non-loopback URL → `user` (a source candidate). Anything else → `other`.

`classify` never consults the auth-scheme key.

**State file (own file, Desktop's files untouched).** `~/.codemie/proxy/desktop-profile-state.json`, beside `desktop-managed-mcp-state.json` (`desktop.ts:618`), written with `writeJsonFileAtomic` (not the managed record's fixed `.tmp` name). Names, ids and host:port only; no keys, no secrets:

```
{ version: 1, baseDir, codemieProfileId, applied: boolean, previousAppliedId: string|null,
  sourceProfile: {kind: 'profile', id, name} | null,
  imported: { mcp: string[], marketplaces: string[], settings: string[] },
  legacyProfiles: [{ id, name, gateway: 'host:port', keyKind: 'sealed'|'local'|'plain', seenAt }] }
```

`legacyProfiles` gets an entry the first time connect sees a legacy profile (no duplicate by id), in the same write as the rest. `applied` is true after connect, false after disconnect. `previousAppliedId` is set on every connect when the freshly read applied profile is a user profile (a legacy profile is not one) and kept only when CodeMie's profile is itself applied (AR-9). Reconnect and the disconnect report read `imported` instead of inferring ownership. An unreadable record is treated as absent and logged.

**Why no marker inside Desktop's files.** The CodeMie marker lives only in this state file, never in a profile or `_meta.json`: Desktop may drop an unknown field when it rewrites a profile, an old CLI rewrites `_meta.json` without extras (`desktop.ts:900-904`), and a copied profile would carry the marker and be mistaken for CodeMie's.

**Worked example (this machine).** "Foundry Proxy" and "not a CodeMie Proxy" (applied) are loopback gateways with sealed keys and no record, so both are `legacy` whatever their names, and both are written to `legacyProfiles` with `keyKind: 'sealed'`. Connect finds no user gateway profile, so it takes the story AC10 path: leaves both unchanged, creates or reuses "CodeMie Proxy", turns on both switches, applies it, prints the account-plugins note and the legacy message. It offers no import source. Disconnect has `previousAppliedId = null` (a legacy profile is not a restore target), clears `appliedId` and says there is nothing to restore. Testing import end to end needs a profile whose gateway is not CodeMie's loopback proxy (non-loopback). A profile NAMED "not a CodeMie Proxy" holding CodeMie's loopback gateway is classified by content, never by name.

### Connect flow (`runClaudeDesktop`, `connect-orchestrator.ts:769`)

The seven steps live in `connectDesktop(options, seams)`; `runClaudeDesktop` only calls it and prints. `--claude-desktop` and the implicit Desktop route of `--claude-otlp` run the same flow.

1. **Read, strictly** via `readLibrary`. Any profile or the index that cannot be read or parsed, a listed file that is missing included, aborts before any write: nothing changes, no profile is applied, and the message names the file (story AC12). This replaces the `{}` fallbacks at `desktop.ts:752-767` on the connect path.
2. **Classify** (above); record new legacy profiles; find the user gateway profiles.
3. **Pick the source.** One candidate, or the applied user profile: use it. Several, none applied: ask, or take `--from <name|id>` (story D7; compared against the raw value). Several, none applied, no terminal, no `--from`: list the candidate names and the option, write nothing (the one case where an unattended run does not apply; see Open risks). `--from` naming CodeMie's or a legacy profile is an error with no change.
4. **Fetch** models and the org catalog as today (failure changes nothing), then **list** the source by category with counts and names: MCP servers, plugins (marketplaces + the two switches), other settings. A source key or path whose name contains `marketplace` or `plugin` that is not mapped is listed by name under "unrecognised plugin settings" and counts as plugin content for step 6's warning (AR-1). Print the projects statement (story AC13): projects from an earlier gateway profile stay available in gateway mode, and projects from the Claude login do not appear in gateway mode. No counts, no project import.
5. **Choose.** The prompt gate is `canPromptForProject()` (stdin and stdout TTY, `CODEMIE_NO_PROMPTS` off), not `isNonInteractiveEnvironment`. With a terminal: one confirm per category (`prompts/desktop-import.ts`, inquirer, pattern of `prompts/analytics-confirmation.ts`); Ctrl-C aborts and changes nothing, and returns a skipped result ("cancelled, nothing changed") so a deliberate No does not set exit code 1. `--import <mcp,plugins,settings|all|none>` answers without asking, with or without a terminal. **No terminal and no `--import`** (story AC4, D15, same for both entry points): import nothing, print what was found and the exact option, print the step-6 marketplace-loss warning, then apply the CodeMie profile. `--yes` does not imply an import.
6. **Warn, then apply.** Before any write, if the source lists marketplaces (or unrecognised plugin settings) and plugins are not imported, name them and warn that Desktop will remove their installed plugins (story AC14a). Then take the exclusive lock (`~/.codemie/proxy/` lock file, shared with disconnect), **re-read `_meta.json` strictly**, recompute entries, `appliedId` and `previousAppliedId` from that copy, and compare a content hash of the source profile with the one taken at listing; changed means abort with nothing written (AR-7). Write order: profile file, record, `_meta.json` last, all through `writeJsonFileAtomic`. `_meta.json` keeps every unknown field and every other entry. If the `_meta.json` write fails, name the files already written.
7. **Report** (story AC16): applied profile; what was imported and from which profile; skipped items with reasons; collisions; added hosts; legacy message; warnings; restart notice.

`--claude-otlp`: `decideDesktopRoute` (`claude-client-config-state.ts:190`) returns `route` instead of `skip-other-gateway` when the applied gateway is a user gateway profile or a legacy one; other providers (`namesGateway` for a non-gateway provider, `hasAppliedProviderConfig`) still skip. `resolveClaudeRoutes` runs the same flow (story AC10a, D15). No skip rule or `DESKTOP_SWITCH_HINT` applies to a user gateway Desktop.

### Composing the CodeMie profile

- **MCP** (story AC5, AC5a, D11): user servers are copied verbatim - the entry object as the source holds it, with its own key order and values, not normalised to the managed key order - names with spaces, dots and any case included. **The collision check at import is case-insensitive against org names and exact against bundled names.** AC5a ("apart from letter case or not") covers organisation servers: a user server whose name equals an org-catalog name, ignoring case, is not added, the org entry wins, and connect names the collision. A bundled default supersedes only a user server of its exact name, as Desktop does (a saved profile on the user's machine holds `Notion` and `notion`), so the lowercase `notion` the story lists as swapped for the bundled `Notion` (Context, AC5) now imports. Examples: user `Heroes` vs org `heroes` is skipped and named; user `notion` vs bundled `Notion` imports and both stay; user `Notion` vs bundled `Notion` is skipped and named. Between the user's own servers there is no case-insensitive dedupe: `Foo` and `foo` from the source both import when neither collides with a managed name. No URL rule against user servers.

  *What changes in `connectors/desktop.ts`:* the org-vs-bundled comparison stays as it is today and case-insensitive: `sameManagedName` (`:374`, `mergeManagedMcpServers` `:416`) and the taken-name set in `selectDefaultsForFailedFetch` (`:499`, `:507`). The owned-name test in `reconcileManagedMcpServers` / `partitionManagedMcpServers` (formerly the `ownedLower` set, `:580`, `:602`), which also reads the managed-name state file, takes `exactNames`, the bundled defaults' names: a name in it, current or recorded from an earlier run, matches only its exact spelling; every other managed name matches ignoring case. `connectDesktop` passes the bundled defaults written this run to both reconciles (`importMcp` and the second one against the earlier managed set). *Removed:* the URL-equals-managed-URL drop for user servers (`:603`) and the name-validity filter for user entries (`:601`), so names with spaces or dots import. *Added:* `reconcileManagedMcpServers` (callers `:813`, `:1047`) returns `dropped: {name, reason}[]`, which the composer and report read, on reconnect too; it is the only home of the user-vs-managed collision rule. *Unchanged:* the shared-endpoint (URL) collision between an org entry and a bundled default (`sameManagedEndpoint` `:368`, `:501`, `:507`), and `isValidMcpServerName` on backend entries (`:329`).

  *Managed-name state file and the no-record disconnect:* `desktop-managed-mcp-state.json` stores names; the ownership test ignores case except for the bundled defaults' names, which match exactly. The same reconcile runs in the no-record in-place disconnect (`:1047`) with the bundled defaults' names as `exactNames`, so a user `notion` beside the bundled `Notion` stays. A user server named, apart from letter case, like an org name CodeMie wrote, or like a name CodeMie once shipped, can still be removed there as if managed; see Open risks.

  *Tests touched:* the case-insensitive behaviour is kept for org names, so the tests that assert it mostly stay valid; those that assert a user `notion` is dropped against the bundled `Notion` now assert it is kept, on import, on reconnect and on the no-record disconnect. What changes in `src/cli/commands/proxy/connectors/__tests__/desktop.test.ts`: assertions that space or dot names, or a user server with a managed URL, are dropped (the `reconcileManagedMcpServers` describe at ~1715 and the `writeDesktopConfig` MCP cases around lines 1031-1090); the case-insensitive cases (`name.toLowerCase() === 'notion'` at ~1037, 1068, 1201) stay. New cases: the collision list (`dropped`), `Foo` and `foo` both imported. The plan re-greps `connectors/__tests__/managed-mcp-remote.test.ts` and the orchestrator tests that mock the catalog.
- **Plugins**: the marketplace list and both switches are carried together. With no user gateway profile (legacy profiles do not count), both switches are written on, with the AC10 note, which says only what the story says: claude.ai account plugins do not carry over into gateway mode, and how to add them back (story AC10). It says nothing about account MCP connectors.
- **Other settings**: every non-owned key, unchanged; sealed values skipped with reason.
- **Egress hosts** (story AC7a, D12): **today** connect writes `coworkEgressAllowedHosts = ["*"]` (`DEFAULT_COWORK_EGRESS_ALLOWED_HOSTS`, `desktop.ts:94`) into whatever profile it touches. Under this spec the key follows one rule. The source has no limit (absent or `*`), or there is no source: `["*"]` as today. The source has a list: the user's list is kept whenever any category is accepted, or when only "other settings" is declined, plus the hosts the gateway needs, from one function `requiredEgressHosts()` that returns `['127.0.0.1']`, added now as a placeholder and each added host named in the output; never `*`. Every category declined (story AC15): the profile holds only CodeMie's settings, so the host list is `requiredEgressHosts()` only, never `*`. No hosts of imported MCP servers are added. Examples: source `["github.com","*.corp.example"]`, everything accepted → `["github.com","*.corp.example","127.0.0.1"]`, `127.0.0.1` named as added; everything declined → `["127.0.0.1"]`. The list is read from string or array and written in the Writer value form above. The real CodeMie hosts are an open item (Open risks); no story change depends on it.
- **Reconnect** (AR-9): an accepted category replaces same-named entries with the source's, then reconciles against org names; a declined category leaves existing content alone; the CodeMie profile found by the record is reused (story AC9), including after a disconnect left it dormant.
- Everything chosen but not carried is listed with the reason (story AC14). Declining everything gives CodeMie settings only, user profile untouched (story AC15).

### Disconnect (`disconnectClaudeDesktop`, `disconnect-orchestrator.ts:71`; AR-8)

Disconnect **does not delete the CodeMie profile.**

- With a record whose `codemieProfileId` passes `classify` step 1: take the lock. If CodeMie's profile is the applied one, write `_meta.json`: re-point `appliedId` to `previousAppliedId` when that entry is readable, otherwise clear `appliedId` and say nothing is restorable. The CodeMie profile file, its `_meta.json` entry and every other field stay unchanged. Then write the record with `applied: false`; keep the record and the managed-MCP state file so a reconnect reuses the profile (story AC9). If a different profile is applied, Desktop is left as is (story AC18, D10) and only `applied: false` is written. Failed `_meta.json` write: nothing else is written; the record is written second, never first.
- Without a record: the in-place `removeDesktopConfig` through the profile module, for legacy profiles, as today (applied profile only, loopback and local-key checks, user servers kept except those named like managed ones, see above). A `CodeMie Proxy` entry adopted by the name fallback takes the with-record path above.
- Output (story AC16): which profile is now applied; what CodeMie had imported and from which profile (read from the record's `imported` and `sourceProfile`); and that Desktop must be restarted.
- `getDesktopConfigPath()` (feeds the Bedrock check at `connect-orchestrator.ts:504`) returns the CodeMie profile's path when it exists, else a fresh one.
- Cost: a dormant "CodeMie Proxy" entry stays in Desktop's profile list after disconnect.

### Placement and plan constraints

New: `claude-desktop.profile.ts` (above); `connectors/desktop-library.ts` (I/O shared by connect and disconnect: strict read, lock, apply, restore); `connectors/desktop-import.ts` (pure list/compose); `connectors/desktop-connect.ts` (`connectDesktop`); `prompts/desktop-import.ts`. Options `--from`, `--import` in `index.ts`, help at `connect-orchestrator.ts:541-557`, `docs/COMMANDS.md:94-123`. Plan constraints: one display function for any profile-derived name shown or put in a prompt (strip control characters, cap length); log names only via `sanitizeLogArgs`, never setting values; `desktop.ts` keeps MCP, fetch and gateway helpers.

## Acceptance criteria

The story is the test source; each names what it carries. Changed since revision 4: S-AC1, S-AC4, S-AC5, S-AC7, S-AC9, S-AC10, S-AC11, S-AC12, S-AC13, S-AC14.

- S-AC1: connect lists MCP servers, plugin marketplaces/switches (and unrecognised plugin settings by name) and other settings with counts and names from applied or unapplied user gateway profiles in either layout, list values read as string or array, and states that projects from an earlier gateway profile stay available and projects from the Claude login do not appear in gateway mode, with no counts and no project import (story AC1, AC13) [changed]
- S-AC2: with a terminal, one prompt per category; only accepted ones import; cancel changes nothing and is not a failure (story AC2)
- S-AC3: several candidates and none applied: prompt or `--from`, never file date; with no terminal and no `--from`, names listed and nothing written (story AC3)
- S-AC4: no terminal and no `--import`, for `--claude-desktop` and the implicit `--claude-otlp` route alike: nothing imported, found items and the option printed, the marketplace-loss warning first, then the CodeMie profile applied; the route is never skipped for a user gateway Desktop (story AC4, AC10a, D15) [changed]
- S-AC5: accepted MCP servers arrive verbatim with their own key order, names with spaces, dots or any case included; a user server whose name equals an org-catalog name ignoring case, or a bundled-default name exactly, is not added, the org or bundled entry wins and the collision is named, on connect and reconnect (`Heroes` vs `heroes` and `Notion` vs `Notion` are skipped and named; `notion` vs bundled `Notion` imports); the user's own servers are not deduplicated against each other (`Foo` and `foo` both import); no URL rule against user servers (story AC5, AC5a) [changed]
- S-AC6: marketplaces and both switches arrive together from either layout; keys and the switch value form come from real-profile fixtures before merge, never merged unconfirmed (story AC6)
- S-AC7: other settings arrive unchanged except CodeMie-owned ones (all `inference*`, sign-in and credential keys, both layouts, with or without the auth-scheme key; connection-critical settings never taken from the source); a host list is kept and the hosts the gateway needs (`requiredEgressHosts()`, placeholder `127.0.0.1`, added now) added and named, never `*` when the user had a list, those hosts only when every category is declined, `["*"]` when the source has no limit; no imported-server hosts added; list form preserved; items the written layout cannot hold are skipped and named (story AC7, AC7a, AC15) [changed]
- S-AC8: a user profile file is unchanged; other `_meta.json` fields and entries unchanged; the CodeMie profile is applied (story AC8)
- S-AC9: the CodeMie profile is found by the record's id and reused on every connect, including after a disconnect, with no duplicate; without a record only a profile named exactly "CodeMie Proxy" with a loopback or absent provider is adopted; any other profile of that name is never rewritten (story AC9) [changed]
- S-AC10: no user gateway profile (legacy ones do not count): both switches on and a note saying only that claude.ai account plugins do not carry over into gateway mode and how to add them back; `--claude-otlp` runs the same flow as `--claude-desktop` (story AC10, AC10a) [changed]
- S-AC11: disconnect re-points the applied profile to the user's previous one, unchanged, when CodeMie's was applied; the CodeMie profile, its index entry and every other index field stay; the record gets `applied: false` and is kept; a different applied profile is left alone; legacy profiles (loopback gateway, no record, any name) are never a source or restore target, are written to `legacyProfiles`, and connect tells the user to re-enter earlier values (story AC11, AC17, AC18) [changed]
- S-AC12: any profile or the index that cannot be read or parsed, a missing listed file included, aborts connect: nothing changes, no profile is applied, the file is named (story AC12) [changed]
- S-AC13: skipped items are named with reasons; the marketplace-loss warning (naming them, unrecognised plugin settings included) comes before apply; declining everything leaves CodeMie settings only, with the hosts the gateway needs as the only allowed hosts when the source limited hosts (story AC14, AC14a, AC15) [changed]
- S-AC14: connect reports the applied profile, what was imported and from which profile, and the restart notice; disconnect reports the profile now applied, what CodeMie had imported and from which profile (from the record), and the restart notice (story AC16) [changed]

## Non-goals

- A CodeMie-provided plugin marketplace (story NG1).
- Bringing claude.ai account plugins into gateway mode (story NG2).
- Switching Desktop between login and gateway modes (story NG3).
- Changing other clients' connectors (story NG4).
- Cleaning orphaned macOS Keychain sealed keys (story NG5).
- Importing or counting projects/sessions; copying sealed keys.
- Touching MCP sign-ins (`custom3pMcpOAuth`); they stay keyed by server name.
- Converting a profile between layouts; importing from files outside a profile (`claude_desktop_config.json`, account connectors); the record's `sourceProfile.kind` leaves room for it.
- Making connect run from WSL reach a Windows Claude Desktop (the CLI resolves Claude-3p to `~/.config/Claude-3p`); the record's `baseDir` makes a later fix cheap.
- Saying anything about claude.ai account MCP connectors in connect's output.
- Writing any CodeMie marker into Desktop's profile or `_meta.json` files; a port check or a "this one is mine" override for legacy profiles.
- Adding hosts of imported MCP servers to the host list.
- Deduplicating the user's own servers against each other.
- Changing the org-catalog "never revoke on failed fetch" rule, the case-insensitive org-vs-bundled merge, the org-vs-bundled shared-endpoint rule, or the Bedrock conflict check's own logic.

## Decisions

- D2: user profile stays untouched; one reused "CodeMie Proxy" profile is applied; disconnect re-applies the user's — user
- D7: ask or take `--from` when several profiles exist and none is applied; never pick by file date — user
- D10: record the CodeMie profile, source and previously applied profile beside the managed-MCP record; non-record CodeMie-gateway profiles are never source or restore target — user
- D11: org MCP entry wins a name collision, apart from letter case or not, and connect names it — user
- D12: keep the user's host limit, add only the hosts the gateway needs, never `*` when the user had a list — user
- D15: `--claude-otlp` runs the same flow, never skipped, including with no terminal and no `--import` — user
- D16: recording of marketplaces CodeMie added is deferred to NG1 — user
- The import-time collision check is case-insensitive against org names (story AC5a) and exact against bundled names (story Context, AC5; PR review), while the user's own servers are not deduplicated against each other; `sameManagedName`, `mergeManagedMcpServers` and `selectDefaultsForFailedFetch` stay case-insensitive as today; the reconcile's ownership test, the state-file one included, matches the bundled defaults' names exactly and the rest ignoring case; the URL rule and the name-validity filter for user servers are removed — user, answers AR-11, revised after the PR review
- No hosts of imported MCP servers are added; every category declined gives the hosts the gateway needs only; `requiredEgressHosts()` is one function returning the placeholder `['127.0.0.1']`, added now — user, answers AR-12
- The AC10 note covers account plugins only; the connectors line is dropped — user
- Plugin keys stay behind a merge gate on a real profile, with a fail-visible warning for unrecognised plugin-like keys meanwhile — user, answers AR-1
- Unattended runs: story AC4 and AC10a apply to both entry points; the AC14a warning prints first, then the profile is applied, over skipping the implicit route — user, answers AR-4
- Legacy = a profile with CodeMie's loopback gateway and no record, written to `legacyProfiles` in the state file, with no port check, no override and no marker in Desktop's files — user
- CodeMie's profile is identified by the record's id; name adoption is a fallback only when no record exists — user, answers AR-5
- Disconnect leaves the CodeMie profile and its index entry in place and sets `applied: false`, over deleting it — user
- A missing listed profile file aborts connect, over a warning (story AC12) — user; supersedes the AR-8 dangling-entry exception
- Profile module as only reader and key table, migrating five named sites, over a normalizer beside flat literals (AR-6).
- New CodeMie profile takes the source's layout for a v2 source, flat otherwise, over always flat or conversion (AR-2).
- List keys read as string or array in both layouts; a new flat profile writes strings, an existing one keeps each key's form.
- The auth-scheme key is optional in classify, ownership and the loopback checks, over required.
- Ownership by prefix and subtree over an enumerated key list (AR-3); connection-critical settings never come from the source.
- Imported servers are copied as the source holds them, with their own key order.
- Prompt gate is `canPromptForProject` over `isNonInteractiveEnvironment` (AR-4).
- Re-read `_meta.json`, hash the source and take a lock file before writing, over writing from the step-1 snapshot (AR-7).
- Disconnect writes `_meta.json` first, then the record (AR-8).
- `previousAppliedId` follows the freshly read applied user profile on every connect, over keeping the earliest (AR-9).
- The state file gains `applied`, `imported`, `baseDir`, `sourceProfile.kind` and `legacyProfiles` (AR-10).
- The user-vs-managed collision rule has one home, `reconcileManagedMcpServers`, returning `dropped` (AR-11).
- Fail-visible plugin rule: unmapped keys containing `marketplace` or `plugin` are named and trigger the warning (AR-1).
- The projects statement has two sentences and no counts or names (story AC13) (AR-13).
- Cancelled prompt returns a skipped result over a failed target.
- `--import <list>` plus `--from` over one flag per category.
- Separate state file over extending `desktop-managed-mcp-state.json`.
- `decideDesktopRoute` returns `route` for a user or legacy gateway over a new decision value.

## Confirmed by the user

The user answered the architecture review's questions, then compared the spec with the story and decided each deviation. Each also appears in Decisions with `— user`. Superseded items are marked.

- Q1 unattended run: **superseded.** The earlier answer (implicit `--claude-otlp` leaves a user gateway Desktop alone and reports the import command) is replaced by story D15 / AC10a: both entry points run the same flow; with no terminal and no `--import`, nothing is imported, found items and the option are printed, the marketplace-loss warning comes first, then the profile is applied. The `DESKTOP_SWITCH_HINT` skip rule is removed.
- Q2 name collisions: **follows the story (AC5a / D11).** Desktop treats MCP names as case-sensitive (a saved profile holds `Notion` and `notion`), and the import-time collision check is case-insensitive against org names only: a user server whose name equals an org-catalog name, ignoring case, or a bundled-default name exactly, is not added and is named. The org-vs-bundled merge keeps its case-insensitive code; the URL rule and the name-validity filter for user servers are removed; the user's own servers are not deduplicated against each other. This supersedes an earlier answer that made every comparison exact, and, after the PR review, the answer that made the bundled comparison case-insensitive too.
- Q3 hosts: **changed.** The rule to add imported servers' hosts is dropped. Story AC7a / AC15: the user's list is kept, the hosts the gateway needs are added and named, never `*` when the user had a list; every category declined leaves those hosts only. Today's behaviour is `["*"]` (`desktop.ts:94`). `requiredEgressHosts()` returns the placeholder `127.0.0.1`, added now; the real hosts are checked later against Desktop's Egress page.
- Q4 connectors line: confirmed as plugins only; the connectors point is an open risk, not behaviour.
- Q5 plugin keys: confirmed merge gate plus fail-visible warning. The user has supplied no plugin profile.
- Story AC13, AC12, AC16: followed as written (projects statement with two sentences, strict reads including a missing file, disconnect output from the record).
- Legacy and identification: a state-file `legacyProfiles` list and `applied` field; the record's id identifies CodeMie's profile; name adoption only without a record; no port check, no override, no marker in Desktop's files.
- Disconnect: **supersedes the delete rule.** The CodeMie profile is left in place and the record gets `applied: false`.

## Open risks

- **Unattended runs apply the profile.** A scripted `--claude-otlp` run on a machine whose applied profile is the user's own gateway switches the applied profile to CodeMie's (after printing the warning); after a restart Desktop may delete installed plugins whose marketplaces were not imported (story D13, unverified). Accepted under D15. One case still writes nothing: several candidates, none applied, no terminal, no `--from`; to confirm.
- **Misclassification of a user's own loopback gateway.** With no port check, a user's own sealed or plain loopback gateway (a local LiteLLM on another port, say) is called legacy, is not offered as a source, and the user is told to re-enter values. Possible follow-up: compare the profile's port with the daemon's.
- **Unconfirmed profile keys (AR-1, AR-2).** The marketplace key, both switch keys and the switch value form are in neither the repo, either local profile, nor the v2 sample. They are set only in `claude-desktop.profile.ts`, marked UNCONFIRMED, one candidate per layout; no v2 name is known. Merge gate in S-AC6, S-AC10 and S-AC13: a real Desktop gateway profile with marketplaces and both switches, in each layout, becomes the fixture. Also unconfirmed: v2 paths for auth scheme, sign-in, Bedrock and model list. Until then S-AC6, S-AC10 and S-AC13 are unverified; the fail-visible rule limits the damage to a warning.
- **`requiredEgressHosts()` holds a placeholder (open item).** It returns `['127.0.0.1']`, in one function, added now and named in the output when the user had a list. The real hosts the CodeMie profile needs are to be checked later against Desktop's Egress page (its Gateway base URL section) and may change. No story change depends on it. Today connect writes `["*"]`.
- **Layout and value-form behaviour.** Whether Desktop rewrites flat to v2 on save, accepts a flat file carrying `$schemaVersion`, or rewrites JSON-string lists to arrays is unverified.
- **The import path cannot be tested on the reporting machine.** Both profiles there are legacy by content. End-to-end testing needs a profile on a non-loopback gateway.
- **The "lost MCP servers" report is not reproduced.** `_meta.json` there lists one entry at first inspection and later two legacy ones; neither `claude_desktop_config.json` has `mcpServers`; `Claude-3p/config.json` holds only `custom3pMcpOAuth`. Those servers were probably claude.ai account connectors, which neither the spec nor connect's output claims; that account connectors do not load in gateway mode is unverified. Story AC5 may not fix that user's case. Not explored: `Claude-3p/plugin-mcp-auth/`, `Claude-3p/cowork-enabled-cli-ops.json`.
- **The case-insensitive org check skips servers Desktop would accept.** Desktop accepts `heroes` beside `Heroes`; import does not carry a user `Heroes` against org `heroes` (story AC5a). It is named in the output, so nothing is lost silently. Bundled names are compared exactly, so a user `notion` imports beside `Notion`.
- **Case-insensitive ownership can remove a user server on the no-record disconnect.** The managed-name state file holds names only and the ownership test ignores case for names other than the bundled defaults', so the in-place disconnect (and a reconnect's earlier-managed set) can remove a user server named, apart from letter case, like an org name CodeMie wrote, or like a name CodeMie once shipped and no longer ships. Today's behaviour, kept.
- **Dormant profile after disconnect.** A "CodeMie Proxy" entry, holding the gateway with a port that may be stale, stays in Desktop's profile list until the next connect; the user can delete it in Desktop.
- **A dangling index entry blocks connect.** With strict reads including a missing listed file (story AC12), an entry Desktop leaves without a file stops every connect until the user fixes it in Desktop. This version's disconnect no longer deletes files, so it does not create one.
- **WSL vs Windows.** Connect run from WSL does not touch a Windows Desktop. Not fixed here.
- **Story live-behaviour claims** (plugin deletion on switch, sign-ins per name, sealing, one local account) are unverified here. Not verified either: whether Desktop rewrites `_meta.json` while connect waits (sizes the re-read window), and whether it holds the file open on Windows.
- **Test churn**: `desktop.test.ts` asserts space/dot-name drops, URL drops, in-place and delete-on-empty behaviour; its case-insensitive cases mostly stay valid. Route, orchestrator and `gateway.ts` tests change (v2 cases, string and array lists, no auth scheme, an extra `inference.*` leaf fixture, a pinned Bedrock duplicate). Tests are written only when requested (AGENTS.md).
- Desktop rewrites profile files while running; the strict read can abort a connect that lands mid-write. The user retries.
