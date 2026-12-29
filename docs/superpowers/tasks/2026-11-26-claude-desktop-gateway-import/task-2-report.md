DONE

Commit: 7c8a7d471d9915aaca6bc2e27339071d093eef19 (first attempt rejected by commitlint header-max-length; re-committed with a shorter header, no hook skipped)

Changed paths:
- src/cli/commands/proxy/connectors/desktop-import.ts (new)
- src/cli/commands/proxy/connectors/desktop.ts
- src/cli/commands/proxy/connectors/__tests__/desktop-import.test.ts (new)
- src/cli/commands/proxy/connectors/__tests__/desktop.test.ts

Test command: npx vitest run src/cli/commands/proxy src/telemetry/clients/claude-desktop
Result: 57 files, 2023 passed, 6 skipped, EXIT=0. desktop-import.test.ts: 34 passed. tsc and eslint (--max-warnings 0) clean.
RED seen first: desktop-import.test.ts failed on the missing module; 5 desktop.test.ts cases failed on the old drop behaviour and the missing `dropped`.

Concerns / decisions to review:
- reconcileManagedMcpServers now returns `dropped: {name, reason}[]`. Callers at the two desktop.ts sites destructure only the fields they use, so they needed no change. `isValidMcpServerName` is still used for backend entries.
- Nameless entries pointing at a managed URL are still dropped (existing rule, kept); they appear in `dropped` with name ''. compose reports them as skipped "(no name)".
- `compose` calls `reconcileManagedMcpServers` for the collision rule; collisions are tagged 'org' when the name matches an org entry, else 'bundled'.
- compose returns a shape without the connection fields (provider/URL/key/modelDiscovery), so connect must supply them.
- Layout: `shape.layout` is the existing CodeMie profile's layout, else the source's when v2 and any category accepted, else flat. Task 4 can override.
- Reconnect merge: accepted category replaces same-named entries in place and appends new ones (marketplaces keyed by JSON identity, settings by path); declined leaves existing content. With no source, existing hosts are kept (else `["*"]`).
- Unrecognised plugin settings are never copied; with plugins accepted they appear as skipped, with plugins declined they appear in markerLossWarning.
- Sealed values (`__sealed__:` anywhere in a setting's value) are skipped with a reason. Owned/skippedOwned paths are listed as skipped "gateway setting, CodeMie's" only when settings is accepted.
- displayName also strips bidi override characters and caps at 80 characters with an ellipsis.
- The desktop.ts:94 egress constant is kept as the "no limit" value (comment added); desktop-import.ts uses its own '*' literal, so `requiredEgressHosts()` is the single place with 127.0.0.1. The existing connect write path still writes `["*"]`; switching it to compose output is Task 4's work.
