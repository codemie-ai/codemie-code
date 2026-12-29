DONE_WITH_CONCERNS

Commit: 2be100a2 (feat(proxy): EPMCDME-17807 add Desktop disconnect restore flow)

Changed paths:
- src/cli/commands/proxy/connectors/desktop-library.ts (restoreUserProfile, RestoreResult, RestoreOutcome)
- src/cli/commands/proxy/connectors/desktop.ts (removeDesktopConfig: profilePath, writeJsonFileAtomic, v2 layout)
- src/cli/commands/proxy/disconnect-orchestrator.ts (disconnectClaudeDesktop)
- src/cli/commands/proxy/connectors/__tests__/desktop-library.test.ts (13 new), __tests__/disconnect-orchestrator.test.ts (7 new), connectors/__tests__/desktop.test.ts (2 new v2 no-record cases)

Test command: npx vitest run src/cli/commands/proxy src/telemetry/clients/claude-desktop
Result: 59 files, 2110 passed, 6 skipped, EXIT=0. tsc and eslint --max-warnings 0 clean; pre-commit hook passed.
RED seen first: restoreUserProfile not a function (13 failures); orchestrator tests failed on missing output/routing; v2 removeDesktopConfig tests failed on layout.

Decisions / concerns:
- Signature: restoreUserProfile(baseDir, localKey?) returns { applied: string|null (raw name), restored, outcome, imported, source }. Added outcome: 'restored' | 'cleared' | 'left-as-is' | 'record-dropped' | 'no-record' so the orchestrator can word the report. It takes the lock itself (withDesktopLock) and does not trust record.applied: it re-reads the library and compares _meta appliedId with the record's id (classify step 1).
- Writes: _meta.json first then the record; 'left-as-is' and 'record-dropped' write only the record (left-as-is only when it said applied:true). A restore target must classify as 'user' (so a previous profile that now holds CodeMie's gateway is not restored; cleared instead). Unsafe previous ids never reach a path (they are not in the library).
- Name-adopted "CodeMie Proxy" (no record, applied, classify codemie): _meta appliedId cleared, no record created (nothing known to restore or report); output says nothing to restore and "imported nothing".
- No record and any other applied profile, or an unreadable library with no record: outcome 'no-record'; the orchestrator then runs removeDesktopConfig under withDesktopLock (so the in-place path also takes the shared lock). With a record, an unreadable library throws (exit 1, names the file).
- removeDesktopConfig: appliedId -> profilePath(), _meta/profile writes through writeJsonFileAtomic (symlink written through; the symlink-empty-then-remove rule kept), and v2 profiles are now handled (inference/models subtrees, egress hosts, managed servers; user keys kept; deleted when only $schemaVersion remains). Existing delete-on-empty flat assertions still hold (no-record path), so desktop.test.ts only gained cases. Behavior change: unrelated flat keys are now rewritten with writeJsonFileAtomic (mode kept), output formatting identical (2-space JSON).
- Output (displayName on every profile-derived name): "Applied profile: X" / "none (nothing to restore)" / "X (left as it is)", "CodeMie had imported from \"S\": MCP servers ...; plugin marketplaces ...; settings ...", restart notice; record-dropped prints a yellow note that the recorded profile is no longer CodeMie's. Account MCP connectors are never mentioned. record.legacyProfiles are not printed on disconnect.
- Cleared case when CodeMie's was applied but previousAppliedId is null: Desktop then has no applied profile (as the spec says); user must pick one in Desktop.
- client-targets.ts needed no change.
