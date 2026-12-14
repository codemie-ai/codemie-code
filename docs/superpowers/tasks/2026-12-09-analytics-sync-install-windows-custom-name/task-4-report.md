DONE

Commit: aad2c89b
Changed paths:
- src/cli/commands/analytics/sync/install.ts
- src/cli/commands/analytics/sync/scheduler/index.ts
- src/cli/commands/analytics/sync/__tests__/install.test.ts

Test command: CI=1 npx vitest run src/cli/commands/analytics (58 files passed, 1259 tests passed, 2 skipped). Typecheck and eslint on changed files are clean.

Concerns:
- Tests use `exists()` presence of 'present' to build CLI jobs, since absent candidates are never removed (so fewer unregister calls than before for absent jobs).
- confirmNameAvailable still calls exists() itself (T5 will use the snapshot); it now takes the snapshot and reads settingsRaw from it. Guard tests adapted: snapshot also calls exists(), so "exists not called" assertions were dropped/loosened.
- First commit attempt failed commitlint (header 107 chars); subject shortened.

Renamed/removed symbols:
- `ownedNames` (scheduler/index.ts) -> `candidateNames(chosen, saved, platform)`; only consumer install.ts.
- `PreviousInstall.names` removed; added `chosen`, `remove`, `kept`. `snapshotPreviousInstall(deps, chosenName)` is now called from `runInstall` (not `replaceJob`); `replaceJob(deps, settings, previous)` and `confirmNameAvailable(opts, resolved, previous, deps)` take the snapshot.
- New in install.ts: `recordedCliName`, `classifyJob`, `JobClass`, `KeptJob`.
