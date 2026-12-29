# EPMCDME-19029 — connect respects the active profile over a stale record (Option A′) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** When `proxy connect` (background connector, no `--profile`) finds a recorded profile that differs from an SSO-backed active profile, ask in a terminal, otherwise keep the record and say so without `--verbose`.

**Architecture:** Only the record branch of `chooseConnectProfile` (`src/cli/commands/proxy/connect-destination.ts:277-284`) changes. A non-throwing active-profile helper decides whether the new logic applies. The choice carries an optional note, and one formatter renders it at both `Using profile` print sites.

**Tech Stack:** TypeScript (ES modules, `.js` imports, `@/` alias), inquirer, Vitest.

## Global Constraints

- Hard constraint: every no-record branch (`:285-309`), `--profile`, `activeSsoProxyConfig`/`explicitSsoProxyConfig` and their messages, `resolveConnectProfile(false, …)`, start/restart, the record and destination formats, and hook cold start stay byte-for-byte as they are.
- Existing tests keep their bodies unchanged. The only allowed edit is adding missing exports to a `vi.mock` factory.
- Authoritative decisions: `design-note.md` §"Decisions after the architecture review" and the user answers (A′; AC2 list kept; destination stored → print only, never prompt).
- Use `ConfigurationError` for failures, `sanitizeDisplayText` for profile names in output, and `logger.debug` (never `console`) for diagnostics.
- Commit each task using the repository's existing convention.

## Acceptance criteria

1. No `--profile`, a record ≠ the SSO-backed active profile, nothing stored, a terminal, no `--yes`: connect shows one list (active profile preselected; each choice names its role and its analytics project). Picking the active profile gives `profileSource: 'active'`. Picking the recorded one follows today's record branch and prints `codemie profile switch <recorded>`. Ctrl+C prints `No profile was chosen. Nothing was changed.`
2. Same case but with `--yes`, no TTY, or a stored destination: the recorded profile is used as today, with no prompt. A non-verbose line names the source, the active profile and `codemie proxy connect --profile <active>`. When a destination is stored, the line adds that analytics keep going to it.
3. A daemon alive on the active profile: the active profile is used with no question and no restart.
4. Active not SSO-backed, unresolvable, or equal to the record: outcome and output are identical to today.
5. `codemie setup`'s Claude OTLP reconnect never shows the new prompt.
6. All existing tests pass unchanged.

---

### Task 1: Non-throwing active-profile helper and labelled `promptForProfile`

**Files:** Modify `src/cli/commands/proxy/connect-destination.ts:151-226`; Test `src/cli/commands/proxy/__tests__/connect-destination.test.ts`

**Interfaces — Produces:**
```ts
/** The active profile by name and whether it is SSO-backed; null when unnamed or unloadable. Never throws. */
async function activeSsoProfile(): Promise<{ name: string; config: LoadedProfileConfig; isSso: boolean } | null>;
interface ProfilePromptOptions { message?: string; labels?: Record<string, string>; preselect?: string }
async function promptForProfile(names: string[], commandExample: string, options?: ProfilePromptOptions): Promise<string>;
```

- [ ] Test-first: yes — failing tests: `activeSsoProfile` returns `null` when `getActiveProfileName` resolves `null` or `ConfigLoader.load` rejects, and returns `isSso: false` for a litellm provider. Export it as `__testing` only if the file has no such pattern yet, otherwise reach it through Task 2's tests.
- [ ] Implement `activeSsoProfile` with the same by-name load `activeSsoProxyConfig` uses (`:152-161`) inside a try/catch. Do not touch `activeSsoProxyConfig` (AR plan note: its throws and messages stay).
- [ ] Add the optional third parameter to `promptForProfile` (`:200`). `message` replaces the default text, `labels[name]` becomes the choice `name` (the value stays the profile name), and `preselect` replaces the active lookup. With no options the behaviour is identical to today, including the non-TTY throw and the Ctrl+C mapping.
- [ ] Run `npx vitest run src/cli/commands/proxy/__tests__/connect-destination.test.ts`. Everything passes, old tests included.

### Task 2: Record-branch decision in `chooseConnectProfile`

**Files:** Modify `connect-destination.ts:79-99` (types), `:277-284` (record branch); Test `connect-destination.test.ts` (add `readState`/`isDaemonAlive` to the `../daemon-manager.js` mock factory at `:28` if missing, defaulting to no daemon)

**Interfaces — Consumes:** Task 1. **Produces:**
```ts
// ConnectDestinationOptions gains:
keepRecordedProfile?: boolean; // never prompt on the record branch (setup reconnect)
// ConnectProfileChoice gains:
recordNote?: RecordedProfileNote;
export interface RecordedProfileNote {
  active: string;            // the SSO-backed active profile that was not used
  destinationStored: boolean;
  keptAtPrompt: boolean;     // the user chose the recorded profile in the list
}
```

Insert the decision at the top of `if (record?.profile)`, before `recordedProfileDir`:
1. `active = await activeSsoProfile()`. If `!active?.isSso` or `active.name === record.profile`, run today's branch unchanged with no note.
2. Read the running daemon with `readState()` + `isDaemonAlive(state)`, ignoring `mode === 'local'`. If it runs on `active.name`, return `{ config: active.config, profileSource: 'active', stored }` without asking.
3. If `stored || opts.yes || opts.keepRecordedProfile || isNonInteractiveEnvironment()`, run today's branch and attach `recordNote: { active: active.name, destinationStored: Boolean(stored), keptAtPrompt: false }`. The deprecation call is not added here, so it stays where it is.
4. Otherwise call `promptForProfile([active.name, other], example, { message: 'Which profile should connect use?', preselect: active.name, labels })`. `other` is the running daemon's profile when one is alive, else `record.profile`. Labels read `<name> — active profile, reports to <project>` and `<name> — running proxy | last connect, reports to <project>`; when no project is set, leave out ", reports to …". Take each project the way `destinationOfProfile` does (`:346`: `ConfigLoader.analyticsProjectOf(name)`, else the loaded config's `codeMieProject`); a label lookup that fails only drops the ", reports to …" part.
   - Active picked: `{ config: active.config, profileSource: 'active', stored }`.
   - `other === record.profile` picked: today's branch plus `recordNote` with `keptAtPrompt: true`.
   - A third (running) profile picked: `resolveSsoProxyConfig(other, …)` with `profileSource: 'chosen'`, plus the same note.

- [ ] Test-first: yes — failing tests with `arrange({ profiles: ['work','prod'], active: 'work', record: 'prod' })`:
  - Terminal, pick active → source `active`. Pick recorded → source `record` with note `keptAtPrompt: true`. Ctrl+C → `No profile was chosen. Nothing was changed.`
  - `--yes`, no TTY, and destination stored → source `record`, note present, `inquirer.prompt` not called.
  - `keepRecordedProfile` → no prompt.
  - Non-SSO active (provider mock by name) → today's record result and no note.
  - Record == active → no note.
  - `getActiveProfileName` → null with an env-made SSO config → today's result.
  - Daemon alive on `work` → `active` with no prompt. Daemon alive on a third profile → the list offers it labelled `running proxy`.
- [ ] Implement. Run the test file. Everything passes, including `:194`, `:221`, `:234`, `:534`, `:560`, `:761` unchanged.
- [ ] Run `npx vitest run src/cli/commands/proxy` to confirm `connect-orchestrator.test.ts` still passes. If its `daemon-manager` mock lacks `readState`/`isDaemonAlive`, add them to the factory only.

### Task 3: One profile-source line at both print sites, plus the setup reconnect

**Files:** Modify `connect-destination.ts` (next to `PROFILE_SOURCE_LABELS`, `:57-64`), `connect-orchestrator.ts:144-150` (`ConnectOptions.keepRecordedProfile?`), `:1265` (pass it through), `:1287-1307` (print), `prompts/analytics-confirmation.ts:121-125`, `src/cli/commands/setup.ts:457`; Tests `connect-orchestrator.test.ts` (near `:1994-2068`), the analytics-confirmation test file, and `connect-destination.test.ts`

**Interfaces — Produces:**
```ts
/** The non-verbose reason text for a kept recorded profile; '' when there is no note. */
export function recordedProfileHint(profile: string, note: RecordedProfileNote | undefined): string;
// AnalyticsConfirmationOptions gains: profileHint?: string
```
Text when there is a note: `(from the existing proxy connection; the active profile is "<A>". To use it: codemie proxy connect --profile <A>)`. With `destinationStored`, append `Background analytics still go to the saved destination.`. With `keptAtPrompt`, append `To stop this question: codemie profile switch <B>`. Pass every name through `sanitizeDisplayText`.

- [ ] Test-first: yes — failing tests:
  - `recordedProfileHint` returns `''` with no note, and the exact strings above for each flag.
  - The orchestrator prints `Using profile: prod (from the existing proxy connection…` without verbose when the choice carries a note. With no note, the existing `Using profile` assertions stay byte-identical.
  - `buildAnalyticsConfirmationMessage` appends `profileHint` to the header line.
  - `reconnectClaudeOtlp` calls `connectTargets` with `keepRecordedProfile: true`.
- [ ] Implement:
  - `printProfileLine` appends the hint in both the verbose and non-verbose forms, after the existing text.
  - `otlpDisplay` carries `profileHint` into the confirmation options.
  - `setup.ts:457` passes `keepRecordedProfile: true`.
- [ ] Run `npx vitest run src/cli/commands/proxy src/cli/commands/__tests__`. Everything passes.

### Task 4: Docs for the record branch only

**Files:** Modify `docs/PROXY-AND-ANALYTICS.md:86-94` and `docs/superpowers/tasks/2026-12-02-background-destination-consent/spec.md:19`, `:52` (AC18), `:78`

- [ ] Test-first: no — documentation only. Rewrite only the sentences about the recorded profile so they describe acceptance criteria 1–3. In the spec, record the AC18 / `:78` narrowing (the prompt happens only in a terminal with nothing stored) as a user decision dated 2026-12-15. Leave AC2, AC3 and AC12 untouched.

---

## Negative-constraint pass

- "Existing profile logic must not break or change" / "no-record branches stay exactly": Task 2 only edits inside `if (record?.profile)`. Tests `:194`/`:234`/`:761` are unchanged.
- "`activeSsoProxyConfig`/`explicitSsoProxyConfig` messages unchanged": Task 1 adds a separate helper and does not touch them.
- "Record and stored-destination formats unchanged": no new record field. The note lives only in memory (Task 2).
- "Destination stored → never prompt" (AC12): Task 2 step 3.
- "`--yes`/no terminal keep the recorded profile": Task 2 step 3. The deprecation is not moved.
- "AC2 list unchanged": the no-record list branch is untouched. Task 4 leaves AC2 as written.
- "No second prompt": Task 1 extends `promptForProfile`.
- "Print without `--verbose`": Task 3.
- "No `--profile <A>` hint for a non-SSO active profile": a note is created only when `isSso` (Task 2 step 1).
- "Connect without a background connector, start/restart, hook cold start unchanged": `resolveConnectProfile(false, …)` and the record readers are not touched.
