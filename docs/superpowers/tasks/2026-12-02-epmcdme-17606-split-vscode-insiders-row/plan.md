# EPMCDME-17606 Split the VS Code Insiders row — Implementation Plan

**Goal:** `codemie proxy clients` shows the stable extension row for stable VS Code only, and the Insiders state and its `--insiders` disconnect command on the Insiders row.

**Architecture:** CLI command layer only (`src/cli/commands/proxy/`). `analytics-clients.ts` emits one analytics row per edition; `clients-command.ts` overlays each onto its existing client target (`vscode-claude-code`, `vscode-claude-code-insiders` in `client-targets.ts:190-221`). No change to `client-targets.ts`, connectors or orchestrators.

**Conventions:** ES modules, `.js` import extensions, `@/` alias, no `any`. Commit per task using the repository's existing convention. The caller has said not to commit, so skip commits and leave `.codemie/codemie-cli.config.json` untouched. Tests use Vitest (existing helpers `insidersDir()`, `route()`, `pick()` in `analytics-clients.test.ts`).

negative-constraints: the requirements name three: do not commit, do not touch `.codemie/codemie-cli.config.json`, and no placeholders or `any`. No task involves git or that file. Hooks (`connected`) stay edition-independent and are not changed.

## Acceptance criteria

- The stable "VS Code Claude Code extension" row describes stable VS Code only: not routed shows "analytics on ...", and it shows `not found` when stable VS Code is absent.
- Insiders state and its `codemie proxy disconnect --vscode-claude-code --insiders` command appear on the Insiders row.
- Any disconnect command a row names changes that row when run.
- With both editions installed and only Insiders routed, the stable row is not routed.
- With only Insiders installed and routed, the stable row is `not found`.
- The merged-row test assertions are updated, and the ticket's unit tests (plus the round trip, where feasible) are added.

## Task 1: One analytics row per VS Code edition

**Files:** `src/cli/commands/proxy/analytics-clients.ts`

- [ ] Test-first: yes — a unit test where both editions are installed and only Insiders is routed fails today, because the stable row reports `routed: true`. Another with only Insiders installed and routed fails today, because the stable row reports `found: true`.

Steps:
1. `analytics-clients.ts:136`: add `'vscode-claude-code-insiders'` to the `AnalyticsClientRow['client']` union.
2. `analytics-clients.ts:372-380`: drop the shared `vscode` value. Stable row: `lookedUp: stableDir`, `routed: isExtensionRouted([stableRoute], state)`, `aggregateFlag: claude`. Add a row `vscode-claude-code-insiders` after it, labelled `VS Code Insiders Claude Code extension`, with `lookedUp: insidersDir`, `routed: isExtensionRouted([insidersRoute], state)` and `aggregateFlag: \`${claude} --insiders\``. Both rows keep `connected: hooks`. Update the doc comment on `collectAnalyticsClients` ("five" becomes "six" rows, one per edition).
3. `analytics-clients.ts:391-397`: map `'vscode-claude-code-insiders'` to `'vscode-claude-code-insiders'` in `ANALYTICS_CLIENT_TARGET_IDS`.
4. `analytics-clients.ts:415-418` `analyticsClientHint`: use `row.client.startsWith('vscode-claude-code')` in place of the equality check, so the routed or analytics-on branch covers both editions. `routedExtensionNote` already adds `--insiders` from the flag suffix, so the Insiders row names `--vscode-claude-code --insiders` and the stable row names `--vscode-claude-code`.

## Task 2: Overlay the Insiders row in `proxy clients`

**Files:** `src/cli/commands/proxy/clients-command.ts`

- [ ] Test-first: yes — a `client-targets.test.ts` case where the Insiders target now carries `found`, `hint` and `note` from its own analytics row fails today.

Steps:
1. `clients-command.ts:72`: change `row.client === 'vscode-claude-code'` to `row.client.startsWith('vscode-claude-code')`, and adjust the comment to say each edition's extension row is judged on its own route. The rest of the mapping is already keyed by `ANALYTICS_CLIENT_TARGET_IDS[row.client]`.

## Task 3: Update the pinned tests and add the ticket's cases

**Files:** `src/cli/commands/proxy/__tests__/analytics-clients.test.ts`, `src/cli/commands/proxy/__tests__/client-targets.test.ts`

- [ ] Test-first: no — these tests exist to pin the Task 1 and 2 behavior.

Steps:
1. `analytics-clients.test.ts:181-286`: rewrite the merged-row assertions so each edition has its own row. The Insiders-only case now gives the stable row `found: false`, `routed: false`, `flag: '--claude-otlp'`, and the Insiders row `found: true`, `flag: '--claude-otlp --insiders'`. The L231-262 route cases assert `routed` on the row of the edition that holds the route. Fix the row-count and order expectations, and check the L542 loop over `ANALYTICS_CLIENT_TARGET_IDS` still passes.
2. Add the ticket cases. Both editions installed with only Insiders routed: stable `routed: false`, `analyticsClientHint` returns `EXTENSION_ANALYTICS_ON`, Insiders `routed: true`, and its hint contains `--vscode-claude-code --insiders`. Only Insiders installed and routed: the stable hint is `not found` plus the connect command.
3. `client-targets.test.ts`: add the Insiders row to the `ANALYTICS_ROWS` fixture (L129). Replace the L313-316 assertion that the Insiders target has no `hint` or `found` with assertions for the Insiders `found`, `hint` and `note`, and check the stable row is unaffected.
4. Round trip (the ticket's integration test): in `client-targets.test.ts`, or a new `src/cli/commands/proxy/__tests__/vscode-edition-rows.test.ts` if the former mocks too much, use real temp VS Code dirs for both editions. This test uses the existing `getVsCodeProductDir` mock pattern from `analytics-clients.test.ts`. It writes both routes with the real connector, runs `disconnectVsCodeClaudeCode(false)` then `(true)` as the commands named on each row, and asserts each row's route is removed. If the harness cannot reach the real connectors without heavy mocking, note this in the final digest and cover the Insiders disconnect through the existing `disconnect-orchestrator.test.ts` cases.
