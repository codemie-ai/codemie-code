DONE

Commit: 0df3401e
Changed paths (src/cli/commands/analytics/sync/): scheduler/index.ts, scheduler/__tests__/scheduler.test.ts, __tests__/install.test.ts, __tests__/status.test.ts, __tests__/uninstall.test.ts
Test command: CI=1 npx vitest run src/cli/commands/analytics  (58 files pass, 1252 passed, 2 skipped); typecheck and eslint clean. Red run seen first (7 new tests failed).
Concerns: commit subject shortened to "feat(analytics): read scheduler job args per platform (analytics-sync-windows-custom-name T3)" because the requested header was 101 chars (limit 100). Without CI=1, 2 cost-enricher transcript tests fail (known local blocker, unrelated).
