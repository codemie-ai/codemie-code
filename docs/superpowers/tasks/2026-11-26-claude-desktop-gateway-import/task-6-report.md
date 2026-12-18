DONE

Commit: 6bee78a7

Changed paths:
- src/cli/commands/proxy/prompts/desktop-import.ts (new: parseImportOption, buildSourceMessage, buildCategoryMessage, pickSource, confirmCategory)
- src/cli/commands/proxy/prompts/__tests__/desktop-import.test.ts (new)
- src/cli/commands/proxy/index.ts (--from, --import with commander parser parseImportOption, UnifiedConnectOptions, passed to connectTargets)
- src/cli/commands/proxy/connect-orchestrator.ts (MINIMAL_DESKTOP_IMPORT_PROMPTS and askDesktopList/inquirer import removed; real prompts wired; bare-list example added)
- src/cli/commands/proxy/__tests__/index.test.ts (new describe for --from/--import)
- docs/COMMANDS.md (import section, examples, disconnect wording)

Test command: npx vitest run src/cli/commands/proxy src/telemetry/clients/claude-desktop -> 60 files, 2138 passed, 6 skipped (run before the final test-helper lint tweak; prompts dir re-run green afterwards). tsc and eslint clean. Pre-commit hook (lint-staged, related tests, typecheck, gitleaks) passed.

Concerns / decisions:
- TDD: RED seen (module missing; options unknown) before implementation; GREEN after.
- desktop-connect.ts unchanged. pickSource returns the entry of `names` exactly as given (choice value = raw label, display cleaned via displayName), which connectDesktop maps back by labels.indexOf.
- --import is parsed by commander's option parser (parseImportOption), so one parse covers --claude-desktop and the implicit --claude-otlp route; a bad value throws ConfigurationError (message lists mcp, plugins, settings, all, none; the echoed value goes through displayName). `all`/`none` must stand alone; empty values are rejected.
- Category message lists at most 12 names then "and N more".
- Extra: --claude-desktop option help and bare `proxy connect` examples mention the import. Existing target-lists tests still pass.
- Docs say nothing about plugin switch keys beyond spec (marketplaces and the two switches carried together; AC10 note), and do not mention requiredEgressHosts as a placeholder.
