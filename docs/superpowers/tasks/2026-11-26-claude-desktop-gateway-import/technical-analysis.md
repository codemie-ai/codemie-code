# Technical Research

**Task**: claude-desktop proxy-connect gateway-profile managed-mcp (EPMCDME-17807)
**Generated**: 2026-11-26
**Research path**: filesystem

---

## 1. Original Context

Implement Jira story EPMCDME-17807 — "Claude Desktop: detect an existing gateway setup and let the user import it on connect". The full story (Context, Story, Background, Acceptance Criteria AC1-AC18 incl. AC5a/AC7a/AC10a/AC14a, Out of Scope NG1-NG5, Decisions D1-D16) is at docs/superpowers/tasks/2026-11-26-claude-desktop-gateway-import/story.md — read it first and treat it as the requirements. In short: change `codemie proxy connect --claude-desktop` (and the `--claude-otlp` Desktop route) so it detects a user's existing Claude Desktop gateway profile, lists what it found by category (MCP servers, plugin marketplaces/switches, other settings, projects as info only), asks per category what to import into a separate reused "CodeMie Proxy" profile (interactive; `--from <profile>` and non-interactive flags/behavior otherwise), leaves the user's profile untouched, keeps a record in CodeMie state next to the managed-MCP record, and restores the user's profile on `disconnect --claude-desktop`. Current behavior lives mainly in src/cli/commands/proxy/connectors/desktop.ts (writeDesktopConfig, removeDesktopConfig, reconcileManagedMcpServers, getManagedMcpStatePath), connect-orchestrator.ts (runClaudeDesktop, resolveClaudeRoutes), disconnect-orchestrator.ts, claude-client-config-state.ts (decideDesktopRoute), client-targets.ts, index.ts (CLI options), and src/telemetry/clients/claude-desktop/claude-desktop.gateway.ts / .paths.ts.

---

## 2. Codebase Findings

Paths below are under `/home/leksandrsyganok/codemie-dev/codemie-code/`; `proxy/` = `src/cli/commands/proxy/`, `desktop.ts` = `proxy/connectors/desktop.ts`, `gateway.ts` = `src/telemetry/clients/claude-desktop/claude-desktop.gateway.ts`.

### Existing Implementations

**Purpose A — write CodeMie's gateway into Desktop's config library**
- `desktop.ts:734 writeDesktopConfig(proxyUrl, gatewayKey, baseDir, orgMcpServers, managedStatePath, project)` — the only writer. Reads `configLibrary/_meta.json`; `configId = appliedConfigId(meta) ?? randomUUID()` (`:758`), i.e. writes **in place into the applied profile file**, whatever it is. Keeps unrelated keys of that file, deletes `INFERENCE_KEYS`, `GATEWAY_SIGN_IN_KEYS`, `inferenceBedrock*`, `inferenceModels`, `modelDiscoveryEnabled`, `coworkEgressAllowedHosts`, `managedMcpServers` (`:859-868`), then writes the gateway config (`buildGatewayConfig`, `:667`) with `modelDiscoveryEnabled: true`, `coworkEgressAllowedHosts: '["*"]'` (`DEFAULT_COWORK_EGRESS_ALLOWED_HOSTS`, `:94`) and `managedMcpServers` as a JSON **string**. Real file on this machine (`~/.config/Claude-3p/configLibrary/<uuid>.json`) confirms: `coworkEgressAllowedHosts` and `managedMcpServers` are JSON-encoded strings.
- Rewrites `_meta.json` as `{ appliedId, entries }` only (`:900-904`) — **other `_meta` fields are dropped**; entry name is the literal `'CodeMie Proxy'` (`:898`), added only when the applied id is not in `entries` (so no existing "CodeMie Proxy" lookup by name; a second profile is created when nothing is applied).
- An unparseable `_meta.json` or config file falls back to `{}` silently (`:752-756`, `:763-767`). `removeDesktopConfig` by contrast throws `ConfigurationError` "…unreadable… The file was not changed." (`:1003`, `:1021`).
- Calls `fetchClaudeModels` (`:110`, gateway `/v1/llm_models`) as a pre-check; throws when the project allows no Claude models.
- Caller: `proxy/connect-orchestrator.ts:769 runClaudeDesktop(state, verbose)` → `fetchManagedMcpServers('claude-desktop', state.syncCodeMieUrl)` → `mapCanonicalToDesktop` → `writeDesktopConfig`; prints `✓ Claude Desktop configured`, `routeBillingLine()`, managed-settings warning, "Restart Claude Desktop to apply changes." (`:806-821`). Takes no options, no prompt. Dispatched at `:1328`. A throw becomes `{ok:false}` (`:823`).

**Purpose B — MCP server handling (user vs managed)**
- `desktop.ts:573 reconcileManagedMcpServers(existing, managed, previouslyManagedNames)` — keeps a pre-existing server only if `isValidMcpServerName(name)` (`/^[a-zA-Z0-9_-]+$/`, `:247`), name (case-insensitive) is not owned, URL not a managed URL. **Rules that drop user servers**: names with space/dot (`:601`), any name equal case-insensitively to a managed/previous name (`:602`; so `notion` is swapped for bundled `Notion`), any URL equal to a managed URL (`:603`). Nothing is logged for dropped ones. Strips `source` key (`DESKTOP_LOCAL_MCP_KEYS`, `:550`) — Desktop rejects it inside `managedMcpServers`. Output: managed first, then user entries.
- `desktop.ts:416 mergeManagedMcpServers(defaults, org)` — bundled defaults (7 public servers in `proxy/connectors/desktop-managed-mcp-servers.json`: Notion, Linear, Box, Canva, Vercel, Netlify, Miro) vs org catalog; org wins on name (case-insens.) or exact URL.
- `desktop.ts:478 selectDefaultsForFailedFetch`; `proxy/connectors/managed-mcp-remote.ts` (`fetchManagedMcpServers`, `isValidOAuthConfig`, `VALID_NAME`) — org catalog fetch; `null` means fetch failed (no revocation).
- Managed record: `desktop.ts:618 getManagedMcpStatePath()` = `~/.codemie/proxy/desktop-managed-mcp-state.json`, content `{ managedNames: string[] }` (`:613`), written write-ahead (union) then narrowed (`:827-830`, `:892-894`), tmp+rename (`:643`), read-failure → `[]` (`:629`). Deleted by `removeDesktopConfig` (`:1083`).
- Consumers of the record: only `desktop.ts` (`readManagedMcpState` at `:812`, `:1046`). Nothing else reads it.

**Purpose C — recognise "this is CodeMie's gateway, not the user's"**
- `gateway.ts:52 isCodeMieGatewayConfig` = `inferenceProvider === 'gateway'` and loopback base URL; `gateway.ts:60 desktopGatewayOfEntry`; `:112 isDesktopPointedAtLocalProxy` (sealed key counts as CodeMie's); `:84 readDesktopGatewayState` reads **only the applied** profile. `isSealedKey` (`__sealed__:` prefix, `:25`) is the only handling of Desktop's Keychain-sealed keys. No code lists all profiles, and no code identifies a CodeMie profile by anything but loopback URL + key shape. No record of "which profile is CodeMie's" exists.
- A profile written by an older connect that now sits under a user's profile name is indistinguishable by content from a CodeMie profile (loopback gateway) — this is the AC17 case.

**Purpose D — undo on disconnect**
- `desktop.ts:989 removeDesktopConfig(baseDir, managedStatePath)` — acts only on the **applied** profile and only if `isCodeMieGatewayConfig` + `isDesktopPointedAtLocalProxy` (`:1027-1033`). Deletes gateway keys and CodeMie-owned keys, removes managed MCP servers (defaults + recorded names), keeps user servers; if the file ends empty it deletes the file, drops the entry from `_meta.entries` and `delete updatedMeta.appliedId` (`:1073-1078`; keeps `...meta`). Symlinked config: target emptied to `{}` then link removed (`:1062`). No re-apply of any earlier profile, no backup. Note: for a CodeMie profile holding imported user content, it would delete the imported user servers only if they match managed names; otherwise they stay.
- Caller: `proxy/disconnect-orchestrator.ts:71 disconnectClaudeDesktop()` (prints `✓ Claude Desktop disconnected (path)`, "Kept settings in the config that CodeMie did not write.", restart notice; on throw sets `process.exitCode = 1`). Also reached through `proxy/client-targets.ts:160` (`disconnect: () => disconnectClaudeDesktop()`) and `proxy/disconnect-all.ts` / `disconnectTargets` (`disconnect-orchestrator.ts:351`).

**Purpose E — decide whether `--claude-otlp` routes Desktop**
- `proxy/claude-client-config-state.ts:190 decideDesktopRoute` → `route | refresh | skip-other-gateway | skip-1p`. A gateway that is not CodeMie's (applied) → `skip-other-gateway`; `namesGateway` or `hasAppliedProviderConfig` → `skip-other-gateway`; first-party dir exists → `skip-1p`.
- Consumer `proxy/connect-orchestrator.ts:201 resolveClaudeRoutes` (`:222-238`): skipped → `activeTargets.claudeDesktop = false` and a `– Claude Desktop: skipped — …` line with `DESKTOP_SWITCH_HINT` (`:188`). Only runs for Desktop set by an aggregate and not typed (`explicitRoutes.claudeDesktop` from `connect.getOptionValueSource('claudeDesktop') === 'cli'`, `index.ts:392`). `refresh` adds `disconnectToLoginHint('--claude-desktop')`. Existing tests: `proxy/__tests__/claude-client-config-state.test.ts:132`; connect-orchestrator tests mock this module wholesale (`connect-orchestrator.test.ts:102`).

**Purpose F — ask the user / non-interactive handling**
- `src/utils/interactive.ts` — `isNonInteractiveEnvironment()` (stdin not TTY) and `canPromptForProject()` (stdin+stdout TTY, `CODEMIE_NO_PROMPTS=1` off).
- `proxy/prompts/analytics-confirmation.ts` — only inquirer (`inquirer ^9.2.12`) usage in `proxy/`: `list` Confirm/Decline (`askConfirm`, `:95`); `ExitPromptError`/`AbortPromptError` → cancel. Pattern: pure message builders + prompt function; "callers must gate on an interactive terminal".
- `connect-orchestrator.ts:1198` non-TTY without `--yes` for Claude Code analytics → `ConfigurationError` with `renderHint`. `--yes` / `--silent` is `opts.yes` (`index.ts:355-359, 388`); described as "required when non-interactive; applies to --claude-otlp…". There is no Desktop-specific option today (`--from`, import-category flags absent). Help text lists in `connect-orchestrator.ts:541-557`, `index.ts:336`.

**Purpose G — profile fields beyond gateway/MCP (plugins, switches, hosts)**
- No code in `src/` names a plugin-marketplace key, a user-added-marketplace switch or a user-added-plugin switch (grep for `marketplace|pluginSwitch|userAdded` found nothing in the proxy/telemetry/desktop code). `coworkEgressAllowedHosts` appears only in `desktop.ts`. The profile field names for AC6/AC10 are therefore not in the repo (see Task Statements: unverified).
- Projects/sessions: Desktop telemetry reads `<Claude-3p>/local-agent-mode-sessions` and `claude-code-sessions` (`claude-desktop.paths.ts:85-91`) — unrelated to profiles; no project listing exists.

**Purpose H — MCP sign-ins**
- `proxy/connectors/desktop-mcp-auth.ts clearDesktopMcpSignIns` (key `custom3pMcpOAuth` in `<Claude-3p>/config.json`), `proxy/reset-mcp-auth-orchestrator.ts`. Sign-ins live outside the profiles; connect/disconnect never touch them.

**Other touched code (not named above)**
- `proxy/connect-orchestrator.ts:495 claudeConnectTargets` / `:504` — passes `getDesktopConfigPath()` (applied-profile path, or a fresh UUID path) to `checkClaudeProviderSettings`, which reads it as the `desktop-applied` Bedrock-conflict layer (`src/agents/plugins/claude/cloud-provider-conflict/resolver.ts:91, 339, 386`; adapter `adapter-check.ts:39`). `resolver.ts:264` comment: "the connect writer replaces an unparseable Desktop applied config with the gateway (falls back to `{}`)".
- `proxy/analytics-clients.ts:256 failDesktopWithoutCodeMieUrl` (Desktop needs `config.codeMieUrl`).
- `proxy/daemon-manager.ts:59 ProxyConnectionRecord` / `proxy-connection.json` (profile, port, no secrets) — a different record, written after wiring (`connect-orchestrator.ts:1379`).
- `src/utils/atomic-write.ts` — `writeFileAtomic` (symlink-aware), `writeJsonFileAtomic`; used by `moveDesktopToNamedKey` (`desktop.ts:944`). `writeDesktopConfig` itself uses plain `writeFile` for the config and `_meta.json`.

### Decisions Already in the Code
- Writes into the **applied** profile in place — `desktop.ts:758`; alternative: separate profile (what the story asks); reason: none found.
- A config is "CodeMie's" by shape (loopback gateway), not by record — `gateway.ts:52`; no stored marker; reason: none found. Consequence for AC17 and D10: a record does not exist today.
- Managed MCP state is names only, stored next to nothing else: `~/.codemie/proxy/desktop-managed-mcp-state.json` (`desktop.ts:618`); the story (D10) wants the new record "next to" it.
- Org-catalog fetch failure must change nothing / never revoke (`desktop.ts:784-790`, `selectDefaultsForFailedFetch` docstring `:465-477`) — convention for the new flow's failure paths.
- Backend/org entry wins collisions on name (case-insensitive) or URL (`desktop.ts:416-463`) — matches D11/AC5a direction; the reconcile test (`:602`) is case-insensitive.
- "Courier rule": backend oauth values are forwarded verbatim except the default `authorizationServer` fill (`desktop.ts:268-318`).
- Desktop key is named: `<gatewayKey>.claude-desktop` (`desktop.ts:746`); `moveDesktopToNamedKey` (`:918`) rewrites **only the applied** entry's key. `client-targets.ts:168` wires it as the migration for the shared key.
- Device-code/sign-in keys are always dropped by connect (`GATEWAY_SIGN_IN_KEYS`, `:58`) — "gateway connection settings CodeMie owns" for AC7 today = `INFERENCE_KEYS` + `GATEWAY_SIGN_IN_KEYS` + `inferenceBedrock*` + `inferenceModels` + `modelDiscoveryEnabled` + `coworkEgressAllowedHosts` + `managedMcpServers`.
- Stored form: Desktop's list-valued settings are JSON strings inside the profile (`managedMcpServers`, `coworkEgressAllowedHosts`); `parseManagedServerList` (`desktop.ts:221`) also accepts a real array.
- File access pattern: baseDir is injectable on every function (`baseDir = getDesktopBaseDir()`), tests use tmp dirs; platform dir via `getClaudeDesktopBaseDir()` throws `ConfigurationError` on unsupported OS (`claude-desktop.paths.ts:33`).
- Data direction: profile files are read only by id from `_meta.entries`/`appliedId`; nothing enumerates `entries` to inspect other profiles. The story needs per-profile read, a name→id lookup and `--from <profile>` by name. `appliedConfigId` accepts only ids passing `isSafeSessionId` (`gateway.ts:36`).
- Prompt convention: inquirer `list` with pure message builders, gated on `isNonInteractiveEnvironment()` (see Purpose F). Hint rendering through `renderHint` (`@/utils/hint.js`).

### Task Statements Checked Against the Code
- "connect writes CodeMie's gateway into the currently applied profile in place; allowed hosts become all hosts" — **holds** (`desktop.ts:758, 874`).
- "custom-gateway guard only protects the implicit `--claude-otlp` route and that route skips such a Desktop" — **holds** (`claude-client-config-state.ts:195-197`, `connect-orchestrator.ts:230-233`). Keeps `decideDesktopRoute`/`resolveClaudeRoutes` skip mechanism in place for AC10a; consumers: `connect-orchestrator.ts:222`, tests `claude-client-config-state.test.ts:132`, `connect-orchestrator.test.ts:102` (mocked).
- "Connect keeps only user MCP servers whose names it recognises; space/dot names dropped; lowercase `notion` swapped" — **holds** (`desktop.ts:601-603`); mechanism = `reconcileManagedMcpServers`, whose other consumer is `removeDesktopConfig` (`:1047`, which relies on the same filter to keep user servers) and tests (`desktop.test.ts:1715`).
- "Extra fields in Desktop's profile index are lost on connect" — **holds** (`desktop.ts:900-904`); `removeDesktopConfig` keeps `...meta` (`:1074`).
- "When no profile applied, connect creates a second CodeMie Proxy profile next to an existing one" — **holds** (`desktop.ts:758` fresh UUID when no `appliedId`; entries not searched by name).
- "Disconnect cannot restore; profile left with no gateway" — **holds** (`desktop.ts:1035-1081`).
- "Users who connected with today's version already have CodeMie's gateway stored under their own profile name" — **holds** (follows from in-place write, name not changed at `:897`).
- AC12 "unreadable profile/index → change nothing, name the file" — **contradicted by current writer** (silent `{}` fallbacks, `desktop.ts:752-767`); the disconnect path already follows the "name the file" convention (`:1003-1024`).
- D10 "record in CodeMie state next to the managed-MCP record" — nothing exists; closest is `getManagedMcpStatePath()` (`~/.codemie/proxy/`). **Keeps in place** that record and its single consumer pair (`desktop.ts:812, 1046`, deleted at `:1083`).
- Context/D13 live-behaviour claims (marketplace deletion on profile switch, MCP sign-ins per server name, keychain sealing, one local account, claude.ai plugins not loaded) — **unverified** (Desktop internals; no Desktop install or recorded sample in the repo; `~/.config/Claude-3p` here holds only a CodeMie-written profile). Sealed-key prefix `__sealed__:` is confirmed in code (`gateway.ts:25`).
- Names of the profile fields for plugin marketplaces, user-added marketplace switch and user-added plugin switch — **unverified**: not in repo or in the one local profile. Needs a real user profile or Desktop's config schema.
- AC7a "profile limits which hosts Cowork may reach" — field `coworkEgressAllowedHosts` exists (JSON string array, `desktop.ts:874`); the semantics of `*` as "all hosts" is the connect default (`:94`); the list of hosts the CodeMie gateway needs is not defined anywhere in the code (today `['*']`).
- NG4 "other clients' connectors unchanged" — holds structurally: `desktop.ts` functions are Claude-Desktop-only, but `isLoopbackGatewayUrl` in `gateway.ts:41` is imported by `vscode.ts:6` and `vscode-claude-code.ts:13`.

### Consumers of Changed Contracts
- `writeDesktopConfig` signature/behaviour: `connect-orchestrator.ts:789` (sole caller); tests `connectors/__tests__/desktop.test.ts` (describe at `:594`–`:1414`, ~820 lines); `connect-orchestrator.test.ts:69` mocks it. Reference in comment `managed-mcp-remote.ts:177`.
- `removeDesktopConfig`: `disconnect-orchestrator.ts:73`; tests `desktop.test.ts:1414`; `disconnect-orchestrator.test.ts:264` mocks it.
- `getDesktopConfigPath` (applied-or-new-UUID path): `connect-orchestrator.ts:504` (Bedrock-conflict check); test `desktop.test.ts:1681`. Changes in which file connect writes would make this path diverge from the file actually written.
- `readDesktopGateway` / `readDesktopGatewayConfig` / `readDesktopGatewayState` (applied profile only; "connected" = applied profile is a CodeMie loopback gateway): `connect-orchestrator.ts:285` (port to request), `client-targets.ts:111`, `analytics-connectors.ts:114`, `analytics-targets.ts:228`, `analytics-clients.ts:305, 362`, `analytics-delivery-lines.ts:31`, `src/telemetry/runtime/DesktopConnection.ts:35` (telemetry runtime takes sessions only while applied config points at the daemon), `claude-client-config-state.ts:192`, `moveDesktopToNamedKey` (`desktop.ts:918`). All keyed on the applied profile; making the CodeMie profile the applied one keeps them satisfied. After a connect that leaves the user's profile applied-then-restored on disconnect, they read "not connected" as today.
- `getManagedMcpStatePath` / managed state file: `desktop.ts` only (plus tests `desktop.test.ts` importing it).
- `_meta.json` shape (`appliedId`, `entries[{id,name}]`): `desktop.ts` (`ConfigMeta`, `:662`), `gateway.ts:36, 84`, `claude-client-config-state.ts:162-179`, `desktop.ts getDesktopConfigPath`. Readers accept unknown extra fields; `ConfigMeta` type declares only the two.
- `reconcileManagedMcpServers`: `desktop.ts:813, 1047`; test `desktop.test.ts:1715`.
- `decideDesktopRoute` / `resolveClaudeRoutes`: see Purpose E.
- `connect --claude-desktop` / `disconnect --claude-desktop` help and docs: `index.ts:336, 402`; `connect-orchestrator.ts:541-557`; `disconnect-orchestrator.ts:57`; `docs/COMMANDS.md:94-123`; `docs/ARCHITECTURE-PROXY.md` §6.12.3; `docs/PROXY-AND-ANALYTICS.md`.
- `disconnect --all` and `proxy clients` use `client-targets.ts:156-170` (`disconnect`, `isConnected`).

### Architecture and Layers Affected
- CLI layer: `proxy/index.ts` (commander options, `UnifiedConnectOptions`, `connect.getOptionValueSource`), `proxy/connect-orchestrator.ts` (`ConnectOptions`, `runClaudeDesktop`, `resolveClaudeRoutes`), `proxy/disconnect-orchestrator.ts`, `proxy/client-targets.ts`.
- Connector layer: `proxy/connectors/desktop.ts` (config writer/remover, MCP reconcile).
- Read-only telemetry helpers shared with CLI: `src/telemetry/clients/claude-desktop/claude-desktop.gateway.ts`, `.paths.ts`.
- Prompts: `proxy/prompts/`. Per AGENTS.md architecture rule `CLI -> Registry -> Plugin`; the Desktop connector is a CLI-layer module (comment in `desktop.ts:34-37`: "the CLI does not reach into plugins").

### Integration Points
- Daemon state (`readState`, `DEFAULT_GATEWAY_KEY`, `state.syncCodeMieUrl`, `state.project`) → `runClaudeDesktop`.
- Org MCP catalog over HTTP (`managed-mcp-remote.ts`); gateway `/v1/llm_models`.
- Filesystem: `<Claude-3p>/configLibrary/_meta.json` and `<uuid>.json`; `~/.codemie/proxy/desktop-managed-mcp-state.json`; `<Claude-3p>/config.json` (sign-ins, not touched today).
- Provider-settings (Bedrock conflict) check before connect reads the applied Desktop file.

### Patterns and Conventions
- ES modules, `.js` import suffixes, `@/` alias, `logger` + `sanitizeLogArgs`, `ConfigurationError` for user-facing failures, `chalk` output with `✓`/`⚠` markers, `renderHint` for "reason + command".
- Injectable `baseDir` / state-path / seams for tests; pure helpers exported for tests.
- Atomic write helper exists (`atomic-write.ts`); `desktop.ts` mixes plain `writeFile` and tmp+rename.
- Per-target failures in connect do not abort other targets (`runClient`, `connect-orchestrator.ts:1316`).

---

## 3. Documentation Findings

### Guides and Architecture Docs
- `.ai-run/guides/` exists (architecture, development, integration, security, standards, testing, usage, `project.md`, `quality-gates.md`); AGENTS.md routes `cli`/`config`/`security` keywords to architecture, development-practices, project-config, security-practices. Not read in depth: the code answered the questions.
- `docs/COMMANDS.md:94-123` (Desktop connect/disconnect/reset-mcp-auth behaviour), `docs/ARCHITECTURE-PROXY.md` §6.12.3 (Desktop telemetry runtime, connection = applied config points at daemon), `src/telemetry/clients/claude-desktop/README.md`.
- Prior stories for the same area: `docs/stories/2026-11-18-claude-desktop-mcp-oauth-reset/` (story, technical-analysis), `docs/stories/2026-08-12-unified-proxy-connect.md`.

### Architectural Decisions
- Inline docstrings record the key decisions: courier rule and no-revocation-on-failed-fetch (`desktop.ts:268, 465, 784`), Desktop owns sign-in (`:47-57`), custom-gateway guard rationale (`claude-client-config-state.ts:1-6, 181-189`).

### Derived Conventions
- See Section 2 Patterns. Tests-on-request-only is a repo policy (AGENTS.md); the story's ACs imply tests but writing them needs an explicit request.

---

## 4. Testing Landscape

### Existing Coverage
- `proxy/connectors/__tests__/desktop.test.ts` (2095 lines): `writeDesktopConfig` (`:594`), `removeDesktopConfig` (`:1414`), `reconcileManagedMcpServers` (`:1715`), `getDesktopConfigPath`, `readDesktopGateway`, `moveDesktopToNamedKey`, merge/map/oauth helpers.
- `proxy/__tests__/claude-client-config-state.test.ts` (`decideDesktopRoute` at `:132`), `connect-orchestrator.test.ts`, `connect-orchestrator.bedrock-gate.test.ts`, `disconnect-orchestrator.test.ts`, `client-targets.test.ts`, `disconnect-all.test.ts`, `index.test.ts`, `connect-wiring.test.ts`, `target-lists.test.ts`.
- `src/telemetry/clients/claude-desktop/__tests__/claude-desktop.gateway.test.ts`, `claude-desktop.paths.test.ts`.
- Prompt tests: `proxy/prompts/__tests__/analytics-confirmation.test.ts`.

### Testing Framework and Patterns
- Vitest `^4.1.5`; tmp-dir based filesystem tests with injected `baseDir`; `vi.mock('node:fs/promises')` wrapper in `desktop.test.ts:10-23`; connect-orchestrator tests mock `../connectors/desktop.js` (`writeDesktopConfig: vi.fn()`) and `../claude-client-config-state.js`, `daemon-manager.js`, `managed-mcp-remote.js`.

### Coverage Gaps
- No test or code for multiple-profile enumeration, profile import, restore, `--from`, or an interactive Desktop prompt. No test of the orchestrator's TTY branching for Desktop (the only TTY branch covered is Claude Code analytics). Existing tests assert in-place behaviour of `writeDesktopConfig`/`removeDesktopConfig`, which this task changes.

---

## 5. Configuration and Environment

### Environment Variables
- `XDG_CONFIG_HOME` (Linux base dir, `claude-desktop.paths.ts:27`), `LOCALAPPDATA` (Windows), `CODEMIE_NO_PROMPTS=1` (`interactive.ts`), `CODEMIE_DEBUG`.

### Configuration Files
- Desktop: `<Claude-3p>/configLibrary/_meta.json`, `<id>.json`; `<Claude-3p>/config.json`; managed settings `/etc/claude-desktop/managed-settings.json` on Linux only (`getClaudeDesktopManagedSettingsPath`; warning at `connect-orchestrator.ts:808`).
- CodeMie: `~/.codemie/proxy/desktop-managed-mcp-state.json` (via `getCodemiePath`), `~/.codemie/proxy-connection.json`, `proxy-daemon.json`; `desktop-managed-mcp-servers.json` bundled defaults.

### Feature Flags and Deployment Concerns
- No flag guards the Desktop connector. Supported platforms: macOS, Windows, Linux; other platforms throw. Keychain sealing is macOS-specific per the story (unverified here); `isSealedKey` is platform-agnostic.

---

## 6. Risk Indicators

- Speculative: the plugin-marketplace / switch field names in a Desktop profile are not in the repo or any local sample; AC6/AC10/AC14a rest on them (Section 2 Purpose G, Task Statements).
- Speculative: the profile and index writers have silent fallbacks (`desktop.ts:752-767`) that conflict with AC12; any new flow reading the user's profiles must not reuse them as-is.
- Existing mechanism kept in place by a task statement: `decideDesktopRoute`/`resolveClaudeRoutes` skip logic (AC10a changes what "skip-other-gateway" does) — consumers listed in Consumers of Changed Contracts; tests mock it.
- Sealed API keys (`__sealed__:` prefix): a key copied between profiles cannot be a plain value; `gateway.ts` only detects it, never copies it.
- Every "connected" reader (`readDesktopGateway*`, 9 call sites) reads the applied profile only; behaviour while the user's profile is applied (before connect / after disconnect) stays "not connected".
- `getDesktopConfigPath()` feeds the Bedrock-conflict check with the applied-profile path; it will not name the profile connect writes if those differ.
- `_meta.json` is written without atomic helper and with only two known fields; Desktop rewrites files while running (story D7 notes file dates move).
- Symlinked profile files are handled specially in remove (`desktop.ts:1062`) and in `moveDesktopToNamedKey` (write-through); a new profile writer/restore touches the same hazard.
- Existing `desktop.test.ts` (~2.1k lines) encodes in-place and delete-on-empty behaviour; large test churn surface.
- No per-category prompt, `--from`, or Desktop-specific non-TTY rule exists; `--yes` semantics today are about analytics confirmation (`index.ts:355`).
- `desktop.ts` is already 1091 lines; `connect-orchestrator.ts` 1397 lines.

---

## 7. Summary for Complexity Assessment

The change sits mainly in `proxy/connectors/desktop.ts` (writer, remover, MCP reconcile, `_meta.json` handling) and the CLI layer: `connect-orchestrator.ts` (`runClaudeDesktop`, `resolveClaudeRoutes`), `disconnect-orchestrator.ts`, `index.ts` options/help, plus the read helpers in `claude-desktop.gateway.ts` and `claude-client-config-state.ts`. Nothing today enumerates Desktop's profiles, records which profile is CodeMie's, writes a separate profile, preserves `_meta.json` extras, or restores anything on disconnect; the only existing "ours vs user's" test is shape-based (loopback gateway). A connect-time prompt pattern (inquirer list, TTY gating via `isNonInteractiveEnvironment`) and an injectable-baseDir/tmp-dir test style are established, and a state-file pattern (`desktop-managed-mcp-state.json`) sits next to where the new record would go.

Technical novelty: the profile field names for plugin marketplaces and the two user-added switches are not in the repo or in the only local profile; Desktop's runtime behaviours cited in the story (plugin deletion on profile switch, sealed keys, MCP sign-ins per name) are unverifiable from this repo. Readers of "Desktop connected" (about nine call sites plus the telemetry runtime) all key on the applied profile.

Test posture: `desktop.test.ts` (2095 lines) and orchestrator/route tests cover the current in-place behaviour thoroughly and would need to change; there is no coverage for multi-profile enumeration, restore, `--from`, or Desktop prompts. Key risks: AC12 versus the writer's silent fallbacks, `getDesktopConfigPath()` feeding the Bedrock check, symlinked profile files, and Desktop rewriting files while running.

---

## 8. External References

None named by the task beyond the story file, which was read in full: `/home/leksandrsyganok/codemie-dev/codemie-code/docs/superpowers/tasks/2026-11-26-claude-desktop-gateway-import/story.md` (resolved). It cites a Jira ticket (https://jiraeu.epam.com/browse/EPMCDME-17807) that was not fetched; the story file is described as a verbatim-in-substance copy. The "live reproduction 2026-11-23" is not in the repo.

## Facts Added by Review

Researched for the names the spec relies on, after the analysis above was written. Read like the facts layer; where a line here contradicts one above, this one was read later.

- Defined as a literal key, not a constant: member of `INFERENCE_KEYS` (`cli/commands/proxy/connectors/desktop.ts:40-45`), field of `DesktopGatewayConfig` (`desktop.ts:648-655`), produced by `buildGatewayConfig(proxyUrl, gatewayKey)` (`desktop.ts:667-675`).
- Written: `writeDesktopConfig` (`desktop.ts:734-907`) first deletes every `INFERENCE_KEYS`, `GATEWAY_SIGN_IN_KEYS` and any `inferenceBedrock*` key from the existing applied entry (`desktop.ts:859-868`), then spreads `buildGatewayConfig(proxyUrl, desktopKey)` over it (`desktop.ts:870-877`). The old value is overwritten with the loopback proxy URL; it is not recorded anywhere.
- Read: `isLoopbackGatewayUrl(config.inferenceGatewayBaseUrl)` in `isCodeMieGatewayConfig` (`telemetry/clients/claude-desktop/claude-desktop.gateway.ts:41-54`): a config is "CodeMie's" iff `inferenceProvider === 'gateway'` and the URL host is `127.0.0.1`, `localhost` or `[::1]`. `desktopGatewayOfEntry` (`claude-desktop.gateway.ts:60-67`) parses the URL port from it (null if no positive port). Flat layout only; no v2 path is read.
- Removed: `removeDesktopConfig` (`desktop.ts:989-1099`) deletes `INFERENCE_KEYS` after the loopback + local-key check (`desktop.ts:1021-1030`).
- Other mentions are log fields only: `fetchClaudeModels` (`desktop.ts:110-195`), `tenant-catalog.ts:105,118,135`, `connect-orchestrator.ts` (key name in a log object at `:808`).
- Consumers of the parsed gateway (found by name): `readDesktopGatewayState` / `readDesktopGatewayConfig` (`claude-desktop.gateway.ts:84-106`) <- `decideDesktopRoute` (`cli/commands/proxy/claude-client-config-state.ts:190-201`, the `--claude-otlp` Desktop route), `readDesktopGateway` (`desktop.ts:970-975`) <- `connect-orchestrator.ts:286` (`requestedDaemonPort`), `analytics-clients.ts:305`, `analytics-delivery-lines.ts:31`, `analytics-connectors.ts:114`, `analytics-targets.ts:231`; `analytics-clients.ts:362-372`; `client-targets.ts:111` (`readDesktopConfigured`); `telemetry/runtime/DesktopConnection.ts:35` (`isDesktopConnectedTo`); `moveDesktopToNamedKey` (`desktop.ts:918-950`).
- Defined and written the same way as the base URL: `INFERENCE_KEYS` (`desktop.ts:43`), `DesktopGatewayConfig`, `buildGatewayConfig`. Connect writes the named key `<gatewayKey>.claude-desktop` (`desktop.ts:746`, `:872`; `CLAUDE_DESKTOP` from `providers/plugins/sso/proxy/proxy-clients.ts`). The model-catalog fetch (`fetchClaudeModels`) uses the shared `gatewayKey` as `Authorization: Bearer`, not the named key (`desktop.ts:126-128`).
- Read: `desktopGatewayOfEntry` returns `{port}` when not a string, `{port, sealed: true}` when it starts with `__sealed__:` (after `trimStart`), else `{port, apiKey}` (`claude-desktop.gateway.ts:25-29,64-66`). `isDesktopPointedAtLocalProxy` maps a readable key through `clientOfGatewayKey("Bearer <key>", localKey)`: pointed at CodeMie iff the key is the local gateway key alone or with `.claude-desktop`; a sealed key counts as pointed (`claude-desktop.gateway.ts:112-118`). Local key = `readState()?.gatewayKey ?? DEFAULT_GATEWAY_KEY` (`daemon-manager.js`).
- Rewritten alone by `moveDesktopToNamedKey` (`desktop.ts:943`: `entry.inferenceGatewayApiKey = desktopKey`, atomic write), called from `client-targets.ts:168`.
- A user's own gateway entry (non-loopback URL, or loopback with another key) is classified as "another gateway" by these readers; nothing reads or stores the user's key. `decideDesktopRoute` returns `skip-other-gateway` for it (`claude-client-config-state.ts:195-197`); `removeDesktopConfig` returns "no CodeMie gateway configured" / "its local gateway is not CodeMie's" without touching it (`desktop.ts:1021-1030`).
- Logging: always passed through `sanitizeLogArgs` (`desktop.ts:117-125,838-857,878-887,945-948`).
- Not defined or read anywhere in Desktop code: `grep -rniE "schema_?version" src` returns only the telemetry payload field `schema_version` (`providers/plugins/sso/session/processors/metrics/metrics-types.ts:40,93`, `metrics-aggregator.ts:286`, `metrics-api-client.ts:491,591`, `agents/core/OtlpAgentAdapter.ts:58,306`, `telemetry/runtime/cowork/cowork-events.ts:325`): a metrics-upload version, unrelated to Desktop profiles.
- Today every Desktop reader/writer assumes the flat layout: `writeDesktopConfig` parses the applied entry into `existing` and merges flat keys; an unknown key such as `$schemaVersion` or `inference` is not in any delete list, so it stays in `existing` and is spread into `merged` unchanged (`desktop.ts:859-877`). `removeDesktopConfig` likewise leaves unmapped keys. No code branches on it.
- The only record of the v2 layout in the repo is the sample `docs/superpowers/tasks/2026-11-26-claude-desktop-gateway-import/desktop-profile-v2-sample.json` (`$schemaVersion: 2`, `inference.{provider,baseUrl,credential.{kind,apiKey}}`, `models.discoveryEnabled`, `mcp.managedServers[]`, `workspace.allowedEgressHosts[]`); its `_note` says it is a profile after `connect`. The repo's own flat output (`desktop.ts:870-877`) has `managedMcpServers` and `coworkEgressAllowedHosts` as JSON strings.
- One reference in source: a doc comment on `decideDesktopRoute` (`claude-client-config-state.ts:187-188`): "`deploymentMode` in `Claude-3p/claude_desktop_config.json` is not read: Desktop writes it while it runs on a gateway and keeps it after the user goes back to their own account." No code opens the file. The path is not built by any helper (`claude-desktop.paths.ts` has `getClaudeDesktopBaseDir()` = `Claude-3p`, `getClaudeDesktopFirstPartyDir()` = `Claude`, sessions roots, managed-settings path; none names this file).
- Only other occurrence: a test fixture writing `{ deploymentMode: '3p' }` to `desktop3pDir/claude_desktop_config.json` to prove it is ignored (`cli/commands/proxy/__tests__/claude-client-config-state.test.ts:232`).
- No Desktop code reads or writes a key named `mcpServers`. Desktop's MCP list in the applied entry is `managedMcpServers` (JSON-string array in flat layout). Where it is handled: `reconcileManagedMcpServers` (`desktop.ts:~563-611`) keeps existing entries that are not owned (name, case-insensitive, in previously-managed + current managed names, or URL equal to a managed URL), drops invalid names (`/^[a-zA-Z0-9_-]+$/`) and strips `source` (`DESKTOP_LOCAL_MCP_KEYS`); `writeDesktopConfig` feeds it `existing.managedMcpServers` of the applied entry and re-serialises with `JSON.stringify` (`desktop.ts:813-817,875`); `removeDesktopConfig` reconciles against bundled defaults + marker and keeps the remainder (`desktop.ts:1040-1055`). Sources of the managed set: bundled `desktop-managed-mcp-servers.json` (`DEFAULT_MANAGED_MCP_SERVERS`, `desktop.ts:96-97`) and the org catalog via `fetchManagedMcpServers('claude-desktop', state.syncCodeMieUrl)` -> `mapCanonicalToDesktop` (`connect-orchestrator.ts:~773-777`). Marker: `getManagedMcpStatePath()` = `~/.codemie/proxy/desktop-managed-mcp-state.json`, content `{ managedNames: string[] }`, atomic tmp+rename (`desktop.ts:617-646`); deleted by `removeDesktopConfig` (`desktop.ts:~1092`).
- A previous gateway profile's `managedMcpServers` is read by connect only when the applied entry is the one being rewritten (`existing` in `writeDesktopConfig`). A non-CodeMie applied entry is not read at all by the connect route when it is skipped (`decideDesktopRoute` -> `skip-other-gateway`, `connect-orchestrator.ts:224-236`); an explicit `--claude-desktop` writes into the applied entry whatever it is (`writeDesktopConfig` never calls `isCodeMieGatewayConfig`).
- Occurrences of the exact word `mcpServers` in src are all outside Desktop: other agents' config sources (`agents/plugins/claude/claude.plugin.ts:254-268` = `~/.claude.json` `projects.{cwd}.mcpServers` / `.mcp.json` / `~/.claude.json` `mcpServers`; `gemini.plugin.ts:82-92`; `copilot-cli.plugin.ts:230-234`; `pi.plugin.ts:251-255`; type `agents/core/types.ts:402-428`) read by `utils/mcp-config.ts` (`navigateJsonPath`, `extractServerNames`, lines 83-167, server names only), and the plugin loader (`plugins/loaders/mcp-loader.ts`, `plugins/core/types.ts`, `cli/commands/plugin.ts:74`) for CodeMie plugin manifests. None touches `Claude-3p`.
- `cli/commands/proxy/connectors/desktop-mcp-auth.ts`: `MCP_OAUTH_KEY = 'custom3pMcpOAuth'` (`:13`), file `<Claude-3p>/config.json` (`:15`). `clearDesktopMcpSignIns(baseDir)` (`:51-78`) reads the file, removes only that key, writes the rest back with `writeJsonFileAtomic`; outcomes `cleared | nothing | missing | invalid-json | not-object | unreadable | write-failed`. Called only from `reset-mcp-auth-orchestrator.ts:121` with `getClaudeDesktopBaseDir()`; wired as `--claude-desktop` of the reset command (`cli/commands/proxy/index.ts:466`). Connect and disconnect do not call it.
- Flat layout assumed everywhere (no layout branch): `desktop.ts:40-45,859-877`, `claude-desktop.gateway.ts:52-67`. Recorded reason: none found.
- "CodeMie's gateway" is defined by a loopback URL, not by profile name or marker: `claude-desktop.gateway.ts:51-54` ("as opposed to a user's own gateway").
- Connect writes into the profile Desktop currently has applied (`appliedConfigId(meta) ?? randomUUID()`, `desktop.ts:758`) and names it "CodeMie Proxy" only when it adds a new `_meta.json` entry (`desktop.ts:896-899`); an existing entry's name is not changed. `_meta.json` is rewritten with `{ appliedId, entries }` (`desktop.ts:900-904`), so any other `_meta.json` field is dropped (the `ConfigMeta` type has only `appliedId`, `entries`).
- Connect/disconnect are courier-style for MCP: backend OAuth values forwarded verbatim except one issuer default (`desktop.ts:253-260`).
- "mcp-auth reset (`config.json`/`custom3pMcpOAuth`)" - holds (`desktop-mcp-auth.ts:13-15`).
- Spec says the repo's flat output is "what connect writes today": holds (`desktop.ts:870-877`; also `inferenceGatewayAuthScheme: 'bearer'`, `inferenceCredentialKind: 'static'` in `buildGatewayConfig`).
- Flat keys `inferenceProvider` / `inferenceGatewayBaseUrl` / `inferenceGatewayApiKey` of the applied entry are read by the readers listed under `inferenceGatewayBaseUrl` above (route decision, daemon-port selection, analytics connected/target/delivery lines, client-targets, `DesktopConnection`, named-key move, disconnect). Each uses `desktopGatewayOfEntry`/`isCodeMieGatewayConfig` on the parsed applied entry; a v2 entry (no `inferenceProvider`/`inferenceGatewayBaseUrl`) yields `gateway: null` and `namesGateway: false` from `readDesktopGatewayState` (`claude-desktop.gateway.ts:92`), i.e. "no gateway", which `decideDesktopRoute` then treats via `hasAppliedProviderConfig` (`claude-client-config-state.ts:162-179`): an applied entry that is a record with `inferenceProvider === undefined` returns false there (-> falls through to `skip-1p`/`route` by first-party dir presence).
