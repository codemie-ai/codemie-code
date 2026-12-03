# Follow-ups — slice 3c (cleanup, review triage, docs, verification)

## Carry into the pull request checklist

- **Copilot own-login question** — open. The proposal's question of whether a Copilot session should be attributed to the
  Copilot user's own login is not answered on this branch; behaviour is kept as today.
- **Folder-root refusal dropped** — `src/cli/commands/proxy/consent-project.ts` was removed (no product caller), and with
  it its private `assertConnectableFolder`, the only place that refused to connect a filesystem root, the home directory
  or one of its parents ("Refusing to connect a filesystem root, …"). That refusal had no live call site before the
  removal, so behaviour is unchanged; if a folder-scoped connect is added again, it needs re-homing at that call site.
- **Connection record (`proxy-connection.json`) reads kept** — no record read is removed in this slice. By class (line
  numbers as of `a6675b169`, as the spec lists them; slice 3c's removal moved `identity-fields.ts:208` to :198):
  - Serve only a home upgraded from v0.17.5 (record, no stored destination); removable after the next release:
    `destination.ts:88-89`, `stamp.ts:149`, `hook-credentials.ts:113-121` (the `recordedProfile` option and its two
    callers), `analytics-project-report.ts:167`.
  - Also serve a home that never stores a destination; re-check at that removal, not removed with the rest:
    `identity-fields.ts:208`, `daemon-analytics.ts:51`.
  - Not fallbacks; stay: the hook cold start (`startTargetOf` → `afterState`), the port / clientType / telemetryMode
    readers, `analytics-project-report.ts:82`, `connect-destination.ts:219`, `restart.ts:40`, `launch-daemon.ts:42`,
    `local-switch.ts:93`.
- **Deprecation tables** — the tips validator (`checkDeprecationTables`, `src/utils/tips-validator.ts`) accepts the union
  of the two marked deprecation tables (`CHANGELOG.md` and `docs/PROXY-AND-ANALYTICS.md`) as one set: a registry entry
  needs a row in at least one of them, so either table alone may be incomplete without the check failing.
