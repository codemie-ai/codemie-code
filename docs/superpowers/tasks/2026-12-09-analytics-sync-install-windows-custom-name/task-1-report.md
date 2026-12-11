DONE

Commit: 7aee34674a04bd09f49f02547adfa9223f2712ab
Changed paths:
- src/cli/commands/analytics/sync/scheduler/generators.ts
- src/cli/commands/analytics/sync/scheduler/index.ts
- src/cli/commands/analytics/sync/scheduler/__tests__/generators.test.ts
Test command: npx vitest run src/cli/commands/analytics/sync/scheduler -> EXIT=0, 121 passed (RED seen first). Typecheck and eslint clean; pre-commit hooks passed.
Concerns: commit header shortened to fit the 100-char commitlint limit (task id moved to the body). Earlier typecheck blocker was a stale codemie-sdk, fixed by npm ci.
