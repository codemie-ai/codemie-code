DONE

Commit: 01a9f44d (subject shortened to "analytics-sync-wcn T5" to fit the 100-char commitlint limit)

Changed paths:
- src/cli/commands/analytics/sync/install.ts
- src/cli/commands/analytics/sync/__tests__/install.test.ts

Test command: CI=1 npx vitest run src/cli/commands/analytics -> 58 files, 1267 passed, 2 skipped. Typecheck and eslint clean.

Behavior: confirmNameAvailable decides from snapshot.chosen (absent/cli proceed; foreign-readable/unreadable warn then --force/refuse); prompt allowed when source !== 'flag' and isTTY. replaceJob prints kept notices before unregistering. printSummary takes collectorReplaced (collectorDirExists && foreign confirmed && chosen is default).

Concerns: two existing tests were changed because their premise is superseded: "skips presence check for default name" now uses a CLI job; the collector-takeover test now uses a foreign collector default plus --force; the foreign-task refusal test uses a readable foreign job.

Symbols: confirmNameAvailable now returns `{ foreignConfirmed: boolean } | null` (was boolean); only call site is runInstall. printSummary param collectorPresent renamed collectorReplaced (one call site).
