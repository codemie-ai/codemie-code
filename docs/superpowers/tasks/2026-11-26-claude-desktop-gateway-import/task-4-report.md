DONE_WITH_CONCERNS

Commit: fc10a4d719464248ad2c2ba8d4f4af5fa445f357 (feat(proxy): EPMCDME-17807 add Desktop connect flow and route decision)

Changed paths:
- src/cli/commands/proxy/connectors/desktop-connect.ts (new)
- src/cli/commands/proxy/connectors/__tests__/desktop-connect.test.ts (new, 34 tests)
- src/cli/commands/proxy/connectors/desktop.ts (readManagedMcpState / writeManagedMcpState exported)
- src/cli/commands/proxy/connect-orchestrator.ts (runClaudeDesktop calls connectDesktop; ConnectOptions.from/import; minimal inline inquirer prompts; DESKTOP_SWITCH_HINT removed)
- src/cli/commands/proxy/claude-client-config-state.ts (decideDesktopRoute)
- src/cli/commands/proxy/__tests__/claude-client-config-state.test.ts, connect-orchestrator.test.ts, connect-orchestrator.bedrock-gate.test.ts, index.test.ts (mock connectDesktop instead of writeDesktopConfig; route and hint assertions updated; 3 new orchestrator tests)

Test command: npx vitest run src/cli/commands/proxy src/telemetry/clients/claude-desktop
Result: 59 files, 2088 passed, 6 skipped, EXIT=0. tsc and eslint --max-warnings 0 clean; pre-commit hook (lint-staged, typecheck, gitleaks) passed.
RED seen first: desktop-connect.test.ts failed on the missing module; 3 new route cases failed with skip-other-gateway before decideDesktopRoute changed.

Decisions / concerns:
- DesktopConnectSeams gained an optional `print(line, level)` and DesktopConnectResult gained `listing: string[]` (the "Found in ..." line, projects statement, and the exact `--import` option). `report` holds the step-7 lines. `print` lets the orchestrator show the listing and the marketplace-loss warning live, before the write. Task 6 can keep both.
- Several candidates, none applied, no terminal, no `--from`: throws ConfigurationError (names the candidates and `--from`), so the target is reported as failed (exit 1), nothing written. `--from` naming CodeMie's, a legacy profile or an unknown name also throws with no change.
- Source selection: one candidate, or the applied user profile among several, else prompt/--from. `--from` matches the raw profile id first, then the raw name.
- decideDesktopRoute: a loopback gateway that is not the daemon's key (legacy) and a foreign gateway now return `route`; non-gateway providers, unreadable applied entries and 1p still skip. `skip-other-gateway` skip line no longer carries the switch hint.
- Orchestrator prompts are `MINIMAL_DESKTOP_IMPORT_PROMPTS` in connect-orchestrator.ts (inquirer list, ExitPromptError/AbortPromptError -> null). Task 6 swaps in `prompts/desktop-import.ts`, parses `--import`, and registers the CLI flags; `ConnectOptions.import` is already typed `Category[] | 'all' | 'none'`.
- writeDesktopConfig is no longer used by connect; it and moveDesktopToNamedKey stay exported (desktop.test.ts still covers writeDesktopConfig).
- The managed-MCP name state file is written write-ahead (union) then narrowed, under the lock, same as the old path; a failed org fetch leaves it untouched and seeds only non-conflicting bundled defaults from the CodeMie profile's existing servers.
- A recorded CodeMie profile edited into a user gateway produces a warning and a new CodeMie profile is made (apply's resolveCodemieId); the edited file is untouched.
- Not covered by tests (not requested): the real inquirer prompts.
