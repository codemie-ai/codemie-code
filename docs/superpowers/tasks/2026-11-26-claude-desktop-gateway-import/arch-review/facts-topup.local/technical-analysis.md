# Technical Research (facts top-up)

**Task**: inferenceGatewayBaseUrl inferenceGatewayApiKey schemaVersion claude_desktop_config.json mcpServers
**Generated**: 2026-11-26
**Research path**: filesystem

---

## 1. Original Context

Top-up research for EPMCDME-17807 ("Claude Desktop: detect an existing gateway setup and let the user import it on connect"). Record facts only, for the names the spec relies on that `technical-analysis.md` does not cover: `inferenceGatewayBaseUrl`, `inferenceGatewayApiKey`, `schemaVersion`, `claude_desktop_config.json`, `mcpServers`. For each: where it is defined, what it does today on the path this task changes, who consumes it. Notes from the caller: `schemaVersion` has no handling in the repo's Desktop code; `claude_desktop_config.json` and `mcpServers` are referenced in claude-client-config-state.ts comments and the mcp-auth reset (`config.json`/`custom3pMcpOAuth`). Facts only; no design.

---

## 2. Codebase Findings

### Existing Implementations

All paths below are under `/home/leksandrsyganok/codemie-dev/codemie-code/src/`. "Applied entry" = `<Claude-3p>/configLibrary/<appliedId>.json`, where `appliedId` comes from `configLibrary/_meta.json`.

**`inferenceGatewayBaseUrl`** (flat-layout key of the applied entry; v2 equivalent in the sample is `inference.baseUrl`)
- Defined as a literal key, not a constant: member of `INFERENCE_KEYS` (`cli/commands/proxy/connectors/desktop.ts:40-45`), field of `DesktopGatewayConfig` (`desktop.ts:648-655`), produced by `buildGatewayConfig(proxyUrl, gatewayKey)` (`desktop.ts:667-675`).
- Written: `writeDesktopConfig` (`desktop.ts:734-907`) first deletes every `INFERENCE_KEYS`, `GATEWAY_SIGN_IN_KEYS` and any `inferenceBedrock*` key from the existing applied entry (`desktop.ts:859-868`), then spreads `buildGatewayConfig(proxyUrl, desktopKey)` over it (`desktop.ts:870-877`). The old value is overwritten with the loopback proxy URL; it is not recorded anywhere.
- Read: `isLoopbackGatewayUrl(config.inferenceGatewayBaseUrl)` in `isCodeMieGatewayConfig` (`telemetry/clients/claude-desktop/claude-desktop.gateway.ts:41-54`): a config is "CodeMie's" iff `inferenceProvider === 'gateway'` and the URL host is `127.0.0.1`, `localhost` or `[::1]`. `desktopGatewayOfEntry` (`claude-desktop.gateway.ts:60-67`) parses the URL port from it (null if no positive port). Flat layout only; no v2 path is read.
- Removed: `removeDesktopConfig` (`desktop.ts:989-1099`) deletes `INFERENCE_KEYS` after the loopback + local-key check (`desktop.ts:1021-1030`).
- Other mentions are log fields only: `fetchClaudeModels` (`desktop.ts:110-195`), `tenant-catalog.ts:105,118,135`, `connect-orchestrator.ts` (key name in a log object at `:808`).
- Consumers of the parsed gateway (found by name): `readDesktopGatewayState` / `readDesktopGatewayConfig` (`claude-desktop.gateway.ts:84-106`) <- `decideDesktopRoute` (`cli/commands/proxy/claude-client-config-state.ts:190-201`, the `--claude-otlp` Desktop route), `readDesktopGateway` (`desktop.ts:970-975`) <- `connect-orchestrator.ts:286` (`requestedDaemonPort`), `analytics-clients.ts:305`, `analytics-delivery-lines.ts:31`, `analytics-connectors.ts:114`, `analytics-targets.ts:231`; `analytics-clients.ts:362-372`; `client-targets.ts:111` (`readDesktopConfigured`); `telemetry/runtime/DesktopConnection.ts:35` (`isDesktopConnectedTo`); `moveDesktopToNamedKey` (`desktop.ts:918-950`).

**`inferenceGatewayApiKey`** (flat-layout key; v2 equivalent in the sample is `inference.credential.apiKey` beside `credential.kind`)
- Defined and written the same way as the base URL: `INFERENCE_KEYS` (`desktop.ts:43`), `DesktopGatewayConfig`, `buildGatewayConfig`. Connect writes the named key `<gatewayKey>.claude-desktop` (`desktop.ts:746`, `:872`; `CLAUDE_DESKTOP` from `providers/plugins/sso/proxy/proxy-clients.ts`). The model-catalog fetch (`fetchClaudeModels`) uses the shared `gatewayKey` as `Authorization: Bearer`, not the named key (`desktop.ts:126-128`).
- Read: `desktopGatewayOfEntry` returns `{port}` when not a string, `{port, sealed: true}` when it starts with `__sealed__:` (after `trimStart`), else `{port, apiKey}` (`claude-desktop.gateway.ts:25-29,64-66`). `isDesktopPointedAtLocalProxy` maps a readable key through `clientOfGatewayKey("Bearer <key>", localKey)`: pointed at CodeMie iff the key is the local gateway key alone or with `.claude-desktop`; a sealed key counts as pointed (`claude-desktop.gateway.ts:112-118`). Local key = `readState()?.gatewayKey ?? DEFAULT_GATEWAY_KEY` (`daemon-manager.js`).
- Rewritten alone by `moveDesktopToNamedKey` (`desktop.ts:943`: `entry.inferenceGatewayApiKey = desktopKey`, atomic write), called from `client-targets.ts:168`.
- A user's own gateway entry (non-loopback URL, or loopback with another key) is classified as "another gateway" by these readers; nothing reads or stores the user's key. `decideDesktopRoute` returns `skip-other-gateway` for it (`claude-client-config-state.ts:195-197`); `removeDesktopConfig` returns "no CodeMie gateway configured" / "its local gateway is not CodeMie's" without touching it (`desktop.ts:1021-1030`).
- Logging: always passed through `sanitizeLogArgs` (`desktop.ts:117-125,838-857,878-887,945-948`).

**`schemaVersion`** (flat-layout name; the sample uses `$schemaVersion: 2`)
- Not defined or read anywhere in Desktop code: `grep -rniE "schema_?version" src` returns only the telemetry payload field `schema_version` (`providers/plugins/sso/session/processors/metrics/metrics-types.ts:40,93`, `metrics-aggregator.ts:286`, `metrics-api-client.ts:491,591`, `agents/core/OtlpAgentAdapter.ts:58,306`, `telemetry/runtime/cowork/cowork-events.ts:325`): a metrics-upload version, unrelated to Desktop profiles.
- Today every Desktop reader/writer assumes the flat layout: `writeDesktopConfig` parses the applied entry into `existing` and merges flat keys; an unknown key such as `$schemaVersion` or `inference` is not in any delete list, so it stays in `existing` and is spread into `merged` unchanged (`desktop.ts:859-877`). `removeDesktopConfig` likewise leaves unmapped keys. No code branches on it.
- The only record of the v2 layout in the repo is the sample `docs/superpowers/tasks/2026-11-26-claude-desktop-gateway-import/desktop-profile-v2-sample.json` (`$schemaVersion: 2`, `inference.{provider,baseUrl,credential.{kind,apiKey}}`, `models.discoveryEnabled`, `mcp.managedServers[]`, `workspace.allowedEgressHosts[]`); its `_note` says it is a profile after `connect`. The repo's own flat output (`desktop.ts:870-877`) has `managedMcpServers` and `coworkEgressAllowedHosts` as JSON strings.

**`claude_desktop_config.json`**
- One reference in source: a doc comment on `decideDesktopRoute` (`claude-client-config-state.ts:187-188`): "`deploymentMode` in `Claude-3p/claude_desktop_config.json` is not read: Desktop writes it while it runs on a gateway and keeps it after the user goes back to their own account." No code opens the file. The path is not built by any helper (`claude-desktop.paths.ts` has `getClaudeDesktopBaseDir()` = `Claude-3p`, `getClaudeDesktopFirstPartyDir()` = `Claude`, sessions roots, managed-settings path; none names this file).
- Only other occurrence: a test fixture writing `{ deploymentMode: '3p' }` to `desktop3pDir/claude_desktop_config.json` to prove it is ignored (`cli/commands/proxy/__tests__/claude-client-config-state.test.ts:232`).
- Consumers: none.

**`mcpServers`** (Desktop context)
- No Desktop code reads or writes a key named `mcpServers`. Desktop's MCP list in the applied entry is `managedMcpServers` (JSON-string array in flat layout). Where it is handled: `reconcileManagedMcpServers` (`desktop.ts:~563-611`) keeps existing entries that are not owned (name, case-insensitive, in previously-managed + current managed names, or URL equal to a managed URL), drops invalid names (`/^[a-zA-Z0-9_-]+$/`) and strips `source` (`DESKTOP_LOCAL_MCP_KEYS`); `writeDesktopConfig` feeds it `existing.managedMcpServers` of the applied entry and re-serialises with `JSON.stringify` (`desktop.ts:813-817,875`); `removeDesktopConfig` reconciles against bundled defaults + marker and keeps the remainder (`desktop.ts:1040-1055`). Sources of the managed set: bundled `desktop-managed-mcp-servers.json` (`DEFAULT_MANAGED_MCP_SERVERS`, `desktop.ts:96-97`) and the org catalog via `fetchManagedMcpServers('claude-desktop', state.syncCodeMieUrl)` -> `mapCanonicalToDesktop` (`connect-orchestrator.ts:~773-777`). Marker: `getManagedMcpStatePath()` = `~/.codemie/proxy/desktop-managed-mcp-state.json`, content `{ managedNames: string[] }`, atomic tmp+rename (`desktop.ts:617-646`); deleted by `removeDesktopConfig` (`desktop.ts:~1092`).
- A previous gateway profile's `managedMcpServers` is read by connect only when the applied entry is the one being rewritten (`existing` in `writeDesktopConfig`). A non-CodeMie applied entry is not read at all by the connect route when it is skipped (`decideDesktopRoute` -> `skip-other-gateway`, `connect-orchestrator.ts:224-236`); an explicit `--claude-desktop` writes into the applied entry whatever it is (`writeDesktopConfig` never calls `isCodeMieGatewayConfig`).
- Occurrences of the exact word `mcpServers` in src are all outside Desktop: other agents' config sources (`agents/plugins/claude/claude.plugin.ts:254-268` = `~/.claude.json` `projects.{cwd}.mcpServers` / `.mcp.json` / `~/.claude.json` `mcpServers`; `gemini.plugin.ts:82-92`; `copilot-cli.plugin.ts:230-234`; `pi.plugin.ts:251-255`; type `agents/core/types.ts:402-428`) read by `utils/mcp-config.ts` (`navigateJsonPath`, `extractServerNames`, lines 83-167, server names only), and the plugin loader (`plugins/loaders/mcp-loader.ts`, `plugins/core/types.ts`, `cli/commands/plugin.ts:74`) for CodeMie plugin manifests. None touches `Claude-3p`.
- Connect reads no MCP server from `claude_desktop_config.json`, `config.json`, or any file other than the applied entry (above) and the two managed sources.

**`config.json` / `custom3pMcpOAuth`** (the reset path the caller referenced)
- `cli/commands/proxy/connectors/desktop-mcp-auth.ts`: `MCP_OAUTH_KEY = 'custom3pMcpOAuth'` (`:13`), file `<Claude-3p>/config.json` (`:15`). `clearDesktopMcpSignIns(baseDir)` (`:51-78`) reads the file, removes only that key, writes the rest back with `writeJsonFileAtomic`; outcomes `cleared | nothing | missing | invalid-json | not-object | unreadable | write-failed`. Called only from `reset-mcp-auth-orchestrator.ts:121` with `getClaudeDesktopBaseDir()`; wired as `--claude-desktop` of the reset command (`cli/commands/proxy/index.ts:466`). Connect and disconnect do not call it.

### Decisions Already in the Code

- Flat layout assumed everywhere (no layout branch): `desktop.ts:40-45,859-877`, `claude-desktop.gateway.ts:52-67`. Recorded reason: none found.
- "CodeMie's gateway" is defined by a loopback URL, not by profile name or marker: `claude-desktop.gateway.ts:51-54` ("as opposed to a user's own gateway").
- Connect writes into the profile Desktop currently has applied (`appliedConfigId(meta) ?? randomUUID()`, `desktop.ts:758`) and names it "CodeMie Proxy" only when it adds a new `_meta.json` entry (`desktop.ts:896-899`); an existing entry's name is not changed. `_meta.json` is rewritten with `{ appliedId, entries }` (`desktop.ts:900-904`), so any other `_meta.json` field is dropped (the `ConfigMeta` type has only `appliedId`, `entries`).
- Connect/disconnect are courier-style for MCP: backend OAuth values forwarded verbatim except one issuer default (`desktop.ts:253-260`).
- `_meta.json` / entry writes in `writeDesktopConfig` and `removeDesktopConfig` use plain `writeFile`; `moveDesktopToNamedKey` and `desktop-mcp-auth.ts` use atomic helpers (`utils/atomic-write.ts`).
- Disconnect removal is driven by the managed marker + bundled defaults, not by a record of the pre-connect profile.

### Task Statements Checked Against the Code

- "`schemaVersion` has no handling in the repo's Desktop code" - holds (only unrelated telemetry `schema_version`).
- "`claude_desktop_config.json` ... referenced in claude-client-config-state.ts comments" - holds (one doc comment, `:187-188`; plus one test fixture).
- "mcp-auth reset (`config.json`/`custom3pMcpOAuth`)" - holds (`desktop-mcp-auth.ts:13-15`).
- "none of these files is read by connect for MCP servers" - holds: connect's MCP inputs are the applied entry's `managedMcpServers`, bundled defaults and the org catalog; `claude_desktop_config.json`, `config.json` and any `mcpServers` key of a Desktop file are not read.
- Spec says the repo's flat output is "what connect writes today": holds (`desktop.ts:870-877`; also `inferenceGatewayAuthScheme: 'bearer'`, `inferenceCredentialKind: 'static'` in `buildGatewayConfig`).
- Spec says the sample is a profile "AFTER connect" in v2 layout while connect writes flat: consistent with the code (connect never writes `$schemaVersion`); whether Desktop re-saves flat as v2 is unverified (no Desktop source in the repo; the only evidence is the sample file).

### Consumers of Changed Contracts

- Flat keys `inferenceProvider` / `inferenceGatewayBaseUrl` / `inferenceGatewayApiKey` of the applied entry are read by the readers listed under `inferenceGatewayBaseUrl` above (route decision, daemon-port selection, analytics connected/target/delivery lines, client-targets, `DesktopConnection`, named-key move, disconnect). Each uses `desktopGatewayOfEntry`/`isCodeMieGatewayConfig` on the parsed applied entry; a v2 entry (no `inferenceProvider`/`inferenceGatewayBaseUrl`) yields `gateway: null` and `namesGateway: false` from `readDesktopGatewayState` (`claude-desktop.gateway.ts:92`), i.e. "no gateway", which `decideDesktopRoute` then treats via `hasAppliedProviderConfig` (`claude-client-config-state.ts:162-179`): an applied entry that is a record with `inferenceProvider === undefined` returns false there (-> falls through to `skip-1p`/`route` by first-party dir presence).
- `managedMcpServers` flat key: read/written only by `writeDesktopConfig`, `removeDesktopConfig`, `selectDefaultsForFailedFetch` (`desktop.ts`) and `reconcileManagedMcpServers`.
- Marker `desktop-managed-mcp-state.json`: read/written by `readManagedMcpState`/`writeManagedMcpState`, deleted by `removeDesktopConfig`; no other module touches it (grep of `managedStatePath`/`getManagedMcpStatePath` in non-test src).

### Architecture and Layers Affected

Not part of this top-up (covered by the main analysis). Layers where these names live: CLI connectors (`cli/commands/proxy/connectors/desktop.ts`, `desktop-mcp-auth.ts`), CLI orchestrators (`connect-orchestrator.ts`, `disconnect-orchestrator.ts`, `claude-client-config-state.ts`, `client-targets.ts`, `analytics-*.ts`), telemetry readers (`telemetry/clients/claude-desktop/claude-desktop.gateway.ts`, `telemetry/runtime/DesktopConnection.ts`).

### Integration Points

Gateway reader lives in `telemetry/` and is imported by the CLI layer (`desktop.ts:9-15`, `claude-client-config-state.ts:11-15`, `client-targets.ts:11`); the CLI connector does not reach into `agents/plugins` (comment `desktop.ts:33-37`).

### Patterns and Conventions

`isRecord` guards and never-throw readers returning null (`claude-desktop.gateway.ts:31-33,84-97`); `sanitizeLogArgs` on every log carrying a key; atomic writes via `writeFileAtomic`/`writeJsonFileAtomic`.

---

## 3. Documentation Findings

Prior analyses mention these names: `docs/stories/2026-11-18-claude-desktop-mcp-oauth-reset/technical-analysis.md`, `docs/superpowers/tasks/2026-11-18-epmcdme-17434-reset-claude-desktop-mcp-sign-ins/technical-analysis.md`, `docs/superpowers/tasks/2026-08-11-epmcdme-14072-extend-the-codemie-cli-s-managed-mcp/technical-analysis.md` (not re-read here). No guide in `.ai-run/guides/` was consulted for these facts.

---

## 4. Testing Landscape

- `src/telemetry/clients/claude-desktop/__tests__/claude-desktop.gateway.test.ts` (gateway reader), `src/cli/commands/proxy/connectors/__tests__/desktop.test.ts` (writer/remove/reconcile/named key), `src/cli/commands/proxy/__tests__/claude-client-config-state.test.ts` (route decision; fixture at `:232` for `claude_desktop_config.json`), `src/telemetry/runtime/__tests__/DesktopTelemetryRuntime.test.ts`, `src/cli/commands/proxy/__tests__/{connect-orchestrator,analytics-connectors,index}.test.ts` reference the gateway keys.
- No test fixture with `$schemaVersion`/v2 keys found in src.

---

## 5. Configuration and Environment

- Paths: `getClaudeDesktopBaseDir()` (`Claude-3p`: win32 `%LOCALAPPDATA%\Claude-3p`; darwin `~/Library/Application Support/Claude-3p`; linux `$XDG_CONFIG_HOME` if absolute else `~/.config`, + `Claude-3p`; other platforms throw `ConfigurationError`), `getClaudeDesktopFirstPartyDir()` (`Claude`, win32 `%APPDATA%\Claude`) in `telemetry/clients/claude-desktop/claude-desktop.paths.ts:5-60`. Managed-MCP marker: `getCodemiePath('proxy','desktop-managed-mcp-state.json')`.
- `describeManagedSettingsOverride()` (`desktop.ts:695-703`) warns when a managed-settings file exists (Desktop then ignores local config).

---

## 6. Risk Indicators

- Speculative: any v2 applied entry is invisible to `readDesktopGatewayState` (`claude-desktop.gateway.ts:92` reads flat keys only), so every consumer listed above sees "no gateway" for it.
- `writeDesktopConfig` merges flat keys over an applied entry of any layout and does not check `isCodeMieGatewayConfig`; the previous gateway's URL/key are overwritten and not recorded (`desktop.ts:859-877`).
- `_meta.json` is rewritten with only `appliedId` and `entries` (`desktop.ts:900-904`), dropping other fields it may hold.
- Layout behaviour of Desktop itself (flat vs v2, `$schemaVersion` marker on a flat file) is unverified: only the sample file exists in the repo.

---

## 7. Summary for Complexity Assessment

The five names sit in two places. `inferenceGatewayBaseUrl` and `inferenceGatewayApiKey` are flat-layout keys of the applied configLibrary entry; they are written by `buildGatewayConfig` through `writeDesktopConfig`, and read (never created) by the loopback-based readers in `claude-desktop.gateway.ts`, which feed route decision, port selection, analytics connected state, `DesktopConnection`, named-key move and disconnect. A user's own gateway is recognised only as "not CodeMie's" and its URL and key are neither kept nor reported.

`schemaVersion`, `claude_desktop_config.json` and a Desktop-side `mcpServers` have no handling: no code branches on `schemaVersion` (the other `schema_version` hits are telemetry payloads), `claude_desktop_config.json` appears only in one doc comment and one test fixture, and `mcpServers` occurs only in other agents' config sources and plugin manifests. Connect's MCP inputs are the applied entry's `managedMcpServers`, the bundled defaults and the org catalog, with the `{managedNames}` marker beside them. `config.json` is touched only by the separate reset command (`custom3pMcpOAuth`).

---

## 8. External References

None named by the task (the story/spec files are in-repo and were not re-read for this top-up beyond grepping `spec.md` for these names; the v2 sample was read).
