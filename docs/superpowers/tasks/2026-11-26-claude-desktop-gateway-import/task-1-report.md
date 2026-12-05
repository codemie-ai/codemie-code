DONE_WITH_CONCERNS

Commit: 17026193 (feat(proxy): EPMCDME-17807 add Claude Desktop profile module and migrate its readers)

Changed paths:
- src/telemetry/clients/claude-desktop/claude-desktop.profile.ts (new)
- src/telemetry/clients/claude-desktop/__tests__/claude-desktop.profile.test.ts (new, 69 tests)
- src/telemetry/clients/claude-desktop/__tests__/fixtures/desktop-profile-v2-sample.json, desktop-profile-v2-full-fixture.json (new, copied, _note dropped)
- src/telemetry/clients/claude-desktop/claude-desktop.gateway.ts
- src/telemetry/clients/claude-desktop/__tests__/claude-desktop.gateway.test.ts (added readDesktopAppliedState and v2 cases)
- src/cli/commands/proxy/connectors/desktop.ts
- src/cli/commands/proxy/claude-client-config-state.ts

Test command (RED first: module missing; then GREEN):
npx vitest run src/telemetry/clients/claude-desktop src/cli/commands/proxy src/telemetry/runtime src/agents/plugins/claude/cloud-provider-conflict
Result: 73 files, 2479 passed, 6 skipped, EXIT=0. tsc and eslint (zero warnings) clean; pre-commit hook (lint-staged tests, typecheck, gitleaks) passed.

Concerns:
- UNCONFIRMED_KEYS (merge gate) holds: flat marketplaces key (pluginMarketplaces), both switch keys per layout (flat allowUserMarketplaces/allowUserPlugins, v2 plugins.allowUserMarketplaces/plugins.allowUserPlugins; value form unconfirmed), v2 auth-scheme path. Confirmed table: FLAT_KEYS and V2_KEYS (incl. plugins.marketplaces, workspace.*).
- removeDesktopConfig is NOT migrated (task named only four sites; the spec also lists it). Left for a later task.
- Added readDesktopAppliedState/DesktopAppliedKind to gateway.ts (distinct kinds: none/unreadable/loopback-gateway/foreign-gateway/other-provider). namesGateway is now false for an unparseable applied entry (was true); unreadable index / unsafe appliedId / unsupported platform still true.
- isCodeMieGatewayConfig/desktopGatewayOfEntry now read both layouts, so every connected reader accepts v2 profiles (signatures unchanged).
- buildGatewayConfig now delegates to writeProfile(flat) (same five keys). parseManagedServerList exported from desktop.ts, delegating to profile.parseListValue.
- v2 emit of the "static" credential kind and the flat bearer scheme are always written; writeProfile writes modelDiscovery only when the shape carries it.
- Bedrock duplicate pinned by test (BEDROCK.desktopKeyPrefix equals DESKTOP_BEDROCK_KEY_PREFIX; resolver reads 'inferenceProvider'). The profile module does not import the plugin layer.
- Worktree: the three mode-only bin/*.js files did not appear in git status at commit time; only the untracked task folder remains.
