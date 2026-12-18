# EPMCDME-18450 + EPMCDME-18451 Implementation Plan

**Goal:** Keep the bedrock-gate connect test off the developer's real home (18450). Show one fix for the owner-mismatch hold on every surface, and stop sending earlier-destination holds to `proxy connect` (18451).

**Architecture:** 18450 changes the test file (it copies the HOME-family stubs and writer mocks from `connect-orchestrator.test.ts`) and, after review, the unit project's setup, as the ticket's recommended tests ask: every home-family variable of a unit worker (`HOME`, `USERPROFILE`, `APPDATA`, `LOCALAPPDATA`, `XDG_CONFIG_HOME`, `COPILOT_HOME`, `CLAUDE_CONFIG_DIR`, `CODEX_HOME`) points at a temporary folder (`tests/setup/unit-client-home.ts`, `vitest.config.ts`), and a `globalSetup` guard (`tests/setup/real-home-guard.ts`) fails the run when a real Copilot CLI hook file, Claude Code, VS Code or Codex settings file gains a path in the temporary folder or the working copy. The per-test real-home snapshot is dropped: inside a worker the home is already the temporary one. 18451 changes the CLI reporting layer: `session-state.ts`, `session-lines.ts`, `analytics-project-report.ts` and a one-line predicate in `destination.ts`. One addition outside it (review CR-002): the daemon writes the held-retention window it enforces into its state (`DaemonState.heldRetentionMs`, `src/bin/proxy-daemon.ts`), because the daemon deletes held batches by its own start env, not by the env of the shell that runs `status` or `doctor`. The daemon replay code is not touched.

**Tech stack:** TypeScript ES modules (`.js` imports, `@/` alias, no `any`, `logger` not `console.log`), Vitest (`vi.resetModules` + dynamic import, `vi.stubEnv`/`vi.unstubAllEnvs`).

Commit per task using the repository's existing convention.

## Acceptance criteria

- Running `connect-orchestrator.bedrock-gate.test.ts` writes nothing under the real home: no `~/.copilot/hooks/*`, no change to VS Code `User/settings.json`, no `~/.codex/config.toml`. A guard assertion in the test checks this. Production code is unchanged for 18450.
- The `it.each` covers `copilotChatOtlp`, `copilotCliOtlp`, `omp`, `vscode (BYOK)` and `codexDesktop`, all isolated.
- The owner-mismatch finding (`Background sessions are held … signed in as the destination's owner`) has the fix `codemie profile login --url <stored.loginUrl>`. Because every surface uses that one finding, proxy start, restart, connect, status, proxy doctor, codemie doctor and proxy analytics status all show it. `proxy connect --profile` no longer appears anywhere for this hold.
- Per-session lines: a stored-segment hold still shows `codemie profile login --url <loginUrl>`. A hold bound to a different destination segment while a destination is stored no longer shows `proxy connect`. When the session's destination record names that segment (a session proxy holds under its recorded destination and sends it once signed in as its owner; review CR-003), it shows `Not sent yet` with `codemie profile login --url <that environment's login address>`, and `doctor` adds the retention window. Otherwise it says the session belongs to an earlier account or destination, that the current destination cannot send it, and that it is deleted after the held-retention window (`OTLP_HELD_RETENTION_MINUTES`, default 24h) unless that account's destination is restored.
- Holds bound to a login fingerprint (owner unresolved, still releasable) and no-destination holds keep their current line: `waiting_login`, `codemie proxy connect`.
- `docs/COMMANDS.md` and the exact-string tests match the new text.

**Negative constraints honored:** no production change for 18450 (Task 1 is test-only). No cleanup of existing pollution (that goes in the PR body only: `codemie proxy disconnect --copilot-otlp`). Fingerprint holds are never reclassified (Task 2's predicate matches only the `dest-` segment form). Earlier-destination lines carry no `proxy connect` (Task 2).

---

### Task 1: Isolate bedrock-gate test from the real home (18450)

**Files:** Modify `src/cli/commands/proxy/__tests__/connect-orchestrator.bedrock-gate.test.ts` (mocks near `:62-73`, `beforeEach`/`afterEach` `:207-224`, `it.each` `:238-253`).

Test-first: yes — the `it.each` guard "writes nothing under the real home" fails today on a machine where `~/.copilot/hooks` or VS Code settings are writable (copilotCliOtlp/copilotChatOtlp reach the real writers).

- [ ] At module top, before any stub, capture `REAL_HOME = os.homedir()` and the guarded paths: `<REAL_HOME>/.copilot/hooks`, the VS Code user `settings.json` (darwin `Library/Application Support/Code/User`, win32 `%APPDATA%/Code/User`, linux `$XDG_CONFIG_HOME or ~/.config/Code/User`, worked out from the real env at load time) and `<REAL_HOME>/.codex/config.toml`. Add a `snapshot()` helper that returns `{ path, exists, mtimeMs, size }` per path (a missing path is `exists: false`).
- [ ] In the `it.each`, take `snapshot()` before `connectTargets` and `expect(snapshot()).toEqual(before)` after it. Run it and confirm it fails, or note that it passes only because nothing is installed locally.
- [ ] In `beforeEach`, make a mkdtemp `clientHome` and stub `HOME`, `USERPROFILE`, `APPDATA`, `LOCALAPPDATA`, `XDG_CONFIG_HOME`, `COPILOT_HOME` and `CODEX_HOME` to paths inside it, the way `connect-orchestrator.test.ts:237-253` does. Remove it in `afterEach` after the logger closes.
- [ ] Add partial mocks (`importOriginal`) with fixed results for `writeCopilotChatOtlpConfig` and `writeCopilotCliOtlpConfig`, shaped like `connect-orchestrator.test.ts:124-133`, and for `writeCodexDesktopConfig` (`connectors/codex-desktop.js:297`), so none of the three writers runs for real. Run the file and confirm it passes.

### Task 2: Classify earlier-destination holds in session lines (18451)

**Files:** Modify `src/cli/commands/shared/analytics-collection/destination.ts:129-132`, `src/cli/commands/proxy/session-state.ts:13,20-42,121-127`, `src/cli/commands/proxy/session-lines.ts:77-81,127-148,218-223`, `docs/COMMANDS.md:316-317`. Tests: `src/cli/commands/proxy/__tests__/session-state.test.ts`, `session-lines.test.ts`.

**Interfaces produced:**
```ts
// destination.ts — the segment form spoolSegment() produces; login fingerprints are hex and never match
export function isSpoolSegmentBinding(binding: string): boolean; // binding.startsWith('dest-')
// session-state.ts
pending?: { binding: 'no_destination' | 'stored_segment' | 'earlier_destination' | 'other' };
heldRetentionMs?: number;      // new SessionFacts field
action?: string;               // new on SessionVerdict and SessionLine (prose remedy when no command fixes it)
```

Test-first: yes. In `session-state.test.ts`, `earlier_destination` with `heldRetentionMs: 86_400_000` gives `{ state: 'not_sent', reason: 'earlier_destination', action: <text containing "earlier account or destination", "24h", "restored"> }` and no `command`. `other` keeps `codemie proxy connect`. In `session-lines.test.ts`, a pending entry bound to `fpDirName(spoolSegment({environmentUrl, owner: 'a@x'}))` while the stored destination's owner is `b@x` renders without `run: codemie proxy connect`. A hex-fingerprint entry still renders `Waiting for login — run: codemie proxy connect`. With no stored destination, a `dest-` entry stays `other`.

- [ ] Write the failing tests above and run them to see them fail.
- [ ] Add `isSpoolSegmentBinding` next to `spoolSegment`. In `bindingOf`, after the existing two checks, a `dest-` binding while a destination is stored is `'other_destination'` when the session's destination record names that segment (`fpDirName(spoolSegment(record)) === binding`), else `'earlier_destination'`; anything else is `'other'`. A session with entries under several bindings reports the best-ranked one: `stored_segment`, `no_destination`, `other`, `other_destination`, `earlier_destination` (review: an earlier hold must not hide the sign-in that releases newer data). Without a readable stored destination nothing is reclassified, so an unreadable destination cannot mislabel its own segment.
- [ ] In `sessionState`, add the `earlier_destination` row before the fallback: `state: 'not_sent'`, `reason: 'earlier_destination'`, `action: "held for an earlier account or destination: the current destination cannot send it; deleted ${retention} after it was held unless that account's destination is restored"`. `retention` is whole hours as `Nh`, otherwise minutes as `Nm`. The state is `not_sent` so the owner-mismatch finding's `waiting_login` count only includes sessions that a login can release.
- [ ] In `lineOf`, pass `heldRetentionMs`: the window the running daemon reports in its state (`DaemonState.heldRetentionMs`), else this shell's `heldRetentionMs()` from `@/providers/plugins/sso/proxy/plugins/otlp-spool/spool-config.js` (review CR-002) and copy `verdict.action` onto the line. In `stateText`, when there is no command and an action exists, render `renderHint({ reason: text, action: sanitizeDisplayText(line.action) })`.
- [ ] Update `docs/COMMANDS.md:316-317`. The second `Waiting for login` row becomes "held with no background destination saved, or for a login whose owner is not resolved yet → `codemie proxy connect`". Add a `Not sent yet` row: "held for an earlier account or destination → cannot be sent from the current destination; deleted after `OTLP_HELD_RETENTION_MINUTES` (default 24h) unless that destination is restored". Mention the new `sessions[].action` JSON field next to `command`. Run the tests and confirm they pass.

### Task 3: One owner-mismatch fix in the analytics findings (18451)

**Files:** Modify `src/cli/commands/proxy/analytics-project-report.ts:31,89,127-163`. Tests: `src/cli/commands/proxy/__tests__/analytics-project-report.test.ts:230-272`, `doctor-compose.test.ts:293`.

Test-first: yes. With a stored destination and `resolveHookCredentials()` returning null, the held finding's `fix.command` is `codemie profile login --url <stored.loginUrl>` and its reason is `sign in as the destination's owner`. A test fails today because the command is `codemie proxy connect --profile …`.

- [ ] Change `analytics-project-report.test.ts:236` to the new command and replace the `connectableProfile` parameterized cases (`:240-272`) with one case that has a loginUrl containing a control character and checks that the URL is sanitized. In `doctor-compose.test.ts:293`, change the expected hint to `codemie profile login --url`. Run them and confirm they fail.
- [ ] In `storedFindings`, set `fix: { reason: "sign in as the destination's owner", command: \`codemie profile login --url ${sanitizeDisplayText(stored.loginUrl)}\` }` (`sanitizeDisplayText` from `@/utils/project-binding.js`, because `renderFinding` `:208` does not sanitize). Delete `connectableProfile`, the now-unused `profile` parameter of `storedFindings` (and its argument at `:89`), and the `listSsoProfileNames` import. `CONNECT_COMMAND` stays `'codemie proxy connect'` in both modules. Run the tests and confirm they pass.
