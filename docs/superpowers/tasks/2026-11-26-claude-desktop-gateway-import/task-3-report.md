DONE

Commit: 5e930af71c3eec4195f8de8388771f7cfa3908e3

Changed paths:
- src/cli/commands/proxy/connectors/desktop-library.ts (new)
- src/cli/commands/proxy/connectors/__tests__/desktop-library.test.ts (new)
- src/cli/commands/proxy/connectors/desktop.ts (getDesktopConfigPath)

Test command: npx vitest run src/cli/commands/proxy src/telemetry/clients/claude-desktop
Result: 58 files, 2050 passed, 6 skipped, EXIT=0. desktop-library.test.ts: 27 passed. tsc and eslint (--max-warnings 0) clean; pre-commit hook (lint-staged, typecheck, gitleaks) passed.
RED seen first: suite failed because desktop-library.js did not exist; GREEN after implementation.

Controller clarifications applied:
1. previousAppliedId: the id of the freshly read applied profile when it is classified `user` and is not CodeMie's. When CodeMie's own profile is applied, the old recorded previousAppliedId is kept (only if that profile is still a user profile in the fresh library); legacy applied -> null.
2. legacyProfiles are discovered in apply from the fresh library (classify == legacy, not yet listed by id, keyKind != none), appended with ISO seenAt and host:port only; merged by id with the caller's list and the stored record's.
3. Lock: `desktop-profile.lock` under ~/.codemie/proxy/, created with flag wx holding the pid; ESRCH pid -> reclaimed; a live holder -> exponential backoff (25..200ms) up to waitMs (default 10s), then ConfigurationError naming the lock file. A lock with unreadable pid is stale after 30s by mtime. Release removes the file only if it still holds our pid.
4. getDesktopConfigPath: returns profilePath(libDir, record.codemieProfileId) when the record's baseDir equals the baseDir argument and that file exists; else the old behaviour. Signature unchanged; existing desktop.test.ts cases pass.

Concerns / decisions to review:
- applyCodemieProfile gained an optional `localKey?: string` arg (default: daemon state gatewayKey, else DEFAULT_GATEWAY_KEY) so tests and callers can pass the key classify needs. Interface otherwise as planned. withDesktopLock gained an optional second arg `{ waitMs }`.
- A record whose baseDir differs from args.baseDir is ignored by apply (and by getDesktopConfigPath) rather than trusted.
- A readable state record is validated strictly (version 1, field types); anything else reads as null and is logged at debug.
- The state file is written before `_meta.json`, so a failure of the `_meta.json` write leaves a record with applied: true while Desktop's applied profile is unchanged. The error names the files already written. Disconnect (Task 5) and the next connect recompute from the library, so this is self-healing, but Task 4/5 should not trust `applied` alone.
- When args.profileId is given for an id already in the library whose kind is not `codemie`, apply throws and writes nothing (never rewrite a user profile). When no record exists and profileId is null, the name fallback adopts only an entry named exactly "CodeMie Proxy" (via classify); with a record naming a missing id a new UUID profile is made.
- desktop.ts now imports readDesktopState from desktop-library.js and desktop-library.ts imports from ../daemon-manager.js only (no cycle with desktop.ts).
