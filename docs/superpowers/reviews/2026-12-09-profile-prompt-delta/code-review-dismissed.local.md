# Dismissed by triage — 2026-12-09-profile-prompt-delta (2026-12-09)

- **Picked row matches no global name** — `src/agents/core/global-profile-offer.ts:93` — edge-case — false-positive: rows at global-profile-offer.ts:82-87 are built from the same sanitized names the lookup at :93 compares, so a match always exists.
- **ConfigLoader.listProfiles throws unguarded** — `src/agents/core/global-profile-offer.ts:77` — edge-case — already-handled: global-profile-offer.ts:54 and :68 parse the same local and global configs before listProfiles runs, so a malformed file fails there first.
- **Any prompt error exits 130** — `src/agents/core/global-profile-offer.ts:37` — edge-case — false-positive: src/cli/commands/profile/selection.ts:113 is the only reject path in promptProfileRow, and it is a cancel.
- **Empty profiles array, Enter pressed** — `src/cli/commands/profile/selection.ts:62` — edge-case — unreachable: global-profile-offer.ts:80-88 always passes at least two rows; src/cli/commands/profile/index.ts:233 rejects an empty list before the switch prompt.
- **Same-named active row lost** — `src/cli/commands/profile/selection.ts:63` — edge-case — false-positive: src/cli/commands/profile/index.ts:242 sets active by name, the same rule as before the extraction.
