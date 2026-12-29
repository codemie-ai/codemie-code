# Fix pack — 2026-12-09-profile-prompt-delta

Snapshot at reviewed_head: re-read each file before editing. Ids and scope come from
code-review-final.json; this file never overrides it.

## CR-001 · code · minor — Duplicate sanitized global names resolve to the first match
Location: `src/agents/core/global-profile-offer.ts:93`
Recommendation: Map the picked row's index to `globalNames[index]` instead of matching by sanitized name.
Window read (`src/agents/core/global-profile-offer.ts` lines 80-94):
```ts
  const rows: ProfileInfo[] = [
    { name: shownLocalName, active: true, profile: localProfile, source: 'local' },
    ...globalNames.map((name) => ({
      name: sanitizeDisplayText(name),
      active: false,
      profile: globalProfiles[name],
      source: 'global' as const,
    })),
  ];
  const message = chalk.yellow(`⚠ This repository's .codemie config selects the local profile "${shownLocalName}".`)
    + '\n' + chalk.dim('Choose the profile for this run (nothing is saved):');
  const picked = await (deps.prompt ?? promptWithProfileList)(message, rows);
  if (picked.source === 'local') return undefined;
  return globalNames.find((name) => sanitizeDisplayText(name) === picked.name);
```
Also checked: `src/agents/core/global-profile-offer.ts:82-87` — rows are built from the same `globalNames`, so index mapping is available.
Tests: not located in this round

## CR-002 · code · minor — Profile wrapper keeps only the name, so same-named picks resolve to the first match
Location: `src/cli/commands/profile/selection.ts:58`
Recommendation: Return the picked `ProfileInfo` (or its index) to the switch caller instead of flattening to `.name`, so the chosen source is kept.
Window read (`src/cli/commands/profile/selection.ts` lines 57-59):
```ts
export async function promptProfileSelectionCustom(message: string, profiles: ProfileInfo[]): Promise<string> {
  return (await promptProfileRow(message, profiles)).name;
}
```
Also checked: `src/cli/commands/profile/index.ts:238-244` — the switch caller passes both sources and then resolves by name; `activeProfile` is name-keyed, so the config cannot express the distinction today.
Tests: not located in this round
