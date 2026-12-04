# Local-folder mode coexistence (slice 3a) Implementation Plan

> **For agentic workers:** implement task by task, in order. Commit per task using the repository's existing convention.

**Goal:** On a local-folder machine launches, `--task` and setup run, `sync install` accepts a profile, `proxy connect` asks and leaves the local mode cleanly, and a scheduled switch is announced once.

**Architecture:** Mode differences stay members of `AnalyticsCollection` (`ac/types.ts:77`); no `if (local)` at call sites. The folder's delivery becomes mode-independent; connect's question and leave become one collection member; one border reader carries two named rules.

**Tech stack:** TypeScript ES modules, Vitest (`vi.mock` + dynamic import, injected deps objects).

**Spec:** `docs/superpowers/tasks/2026-12-02-local-mode-coexistence/spec.md` (read with `technical-analysis.md`, section "Facts Added by Review").

Paths: `ac/` = `src/cli/commands/shared/analytics-collection/`, `px/` = `src/cli/commands/proxy/`, `an/` = `src/cli/commands/analytics/`, `spool/` = `src/providers/plugins/sso/proxy/plugins/otlp-spool/`.

## Global Constraints

- `proxy disconnect` and `proxy start|restart --profile` on a local machine keep today's text (`ac/local.ts:93`).
- No new reader of the connection record; no change to attribution headers, the sweep's interval and grace, file formats, delivery targets, or when the switch runs.
- Never throw from a launch seam, a hook or the scheduled run; settings writes keep every key the file holds (`storedKeys`, `ac/local-switch.ts:99,129`).
- Decisions taken here: (1) a backend machine with an old analytics folder delivers its sessions that fall in a run's window (spec's last decision, confirmed); (2) a failed per-launch settings write is tolerated for AC2: that OTel reaches the local spool only and never the folder, no code change; (3) a client whose connected check errors counts as connected for both border rules.

## Review Focus

- Connect fails after `local` was cleared on a path that calls `process.exit` (`printProxyError`): `restore()` must run first (Task 6 test).
- A hook fires between the settings write and the daemon swap: it must not respawn the local daemon (Task 6 order test).
- The scheduled run after a confirmed connect must not switch the machine back (Task 6 writes `localSwitchTried`).
- Sync settings carrying another program's keys survive the notice's clearing write (Task 7 test).
- A session with OTel but no hook event at the final move is dropped, as in a normal sweep (Task 6 test).

---

## Task 1: Launches and setup run on a local machine

Test-first: yes — `src/cli/__tests__/launch-agent.test.ts`: with `local: true`, and with unreadable settings plus a local trace, `launchAgent` reaches `AgentCLI` with no refusal; `ac/__tests__/local.test.ts`: `guardProxyCommand('disconnect')` and `daemon.start({profile})` still throw today's text.

- [ ] Write the failing tests; rewrite `launch-agent.test.ts:140-154` (it asserts `bin/` text this task removes).
- [ ] Narrow `guardProxyCommand`'s union (`ac/types.ts:100`) to `'disconnect'`; drop the `launch` variant of `refusal()` (`ac/local.ts:92-95`).
- [ ] Delete `ac/refuse.ts`, `ac/guard.ts` and their tests; remove the calls at `src/cli/commands/setup.ts:53`, `src/cli/launch-agent.ts:13-24` (keep the `beforeLaunch` seam, empty until Task 7), `bin/codemie-copilot.js:12,185`.
- [ ] Run the two test files; expect pass. Covers AC1, AC4, AC10, AC11 (launch half), AC14 (refusal half).

## Task 2: The Claude pre-spawn refresh goes through the collection's launcher

Test-first: yes — Claude plugin test: with a local collection resolved, a launch with no session proxy calls the collection's `launcher(this.metadata.name)` and never `ensureOtlpProxy` of `px/otlp-cold-start.ts`.

- [ ] Write the failing test.
- [ ] `src/agents/plugins/claude/claude.plugin.ts:716`: replace the direct `ensureOtlpProxy` with `(await resolveCollection()).launcher(this.metadata.name)` (lazy import); timeout and never-fail handling unchanged.
- [ ] Run; expect pass. Covers AC15, AC3.

## Task 3: One border reader; `sync install` and uninstall follow a live connection

Test-first: yes — `ac/__tests__/resolve.test.ts` (replace the case at `:216`): profile and no connector gives the local install collection plus `profileLine`; a connected client on a non-local machine gives the backend collection plus `note`; `previous.local` never reads connectors and never throws; uninstall follows the same rule.

```ts
// ac/border.ts (new)
export interface BorderFacts { local: boolean; profiles: string[]; connectors: string[] } // labels; errored checks included
export function readBorderFacts(previous: SyncSettings | null): Promise<BorderFacts>; // connectors [] when local
export function installKeepsProject(f: BorderFacts): boolean; // !f.local && f.connectors.length > 0
export function switchMayTry(f: BorderFacts): boolean;        // !f.local && no profiles && no connectors
```

- [ ] Write the failing tests.
- [ ] Create `ac/border.ts`; connectors come from `readClientTargetStates()` (`px/client-targets.ts`, lazy import: it imports the orchestrator). `assertGlobalConfigParses` moves with the profile read.
- [ ] Rewrite `resolveInstallCollection` (`ac/resolve.ts:148-186`) over it, returning `{collection, note?, profileLine?}`; delete `backendBorder` and all four delete-the-profile texts. `note`: "Local analytics mode not turned on: this machine is connected to a CodeMie project (<clients>). To turn it on, run `codemie proxy disconnect`, then this command again." `profileLine` (set when profiles exist and `previous.local !== true`): "Local analytics mode turned on: sessions are now gathered into the local folder; earlier versions installed the report job only on a machine with a CodeMie CLI profile. To go back, run `codemie analytics sync uninstall`."
- [ ] `an/index.ts:229-238`: print `profileLine` after `runInstall` only when the saved settings hold `local: true`. `resolveUninstallCollection` (`ac/resolve.ts:207-218`) uses `installKeepsProject`.
- [ ] Run; expect pass. Covers AC5, AC6, AC18, AC14.

## Task 4: The switch owns its no-profile rule

Test-first: yes — `ac/__tests__/local-switch.test.ts`: an older install with a CLI profile and no connection returns `null` and `writeSettings` is never called.

- [ ] Write the failing test.
- [ ] `ac/local-switch.ts:57,87-88`: replace the `resolveInstall` dep with `readBorder` and stop on `!switchMayTry(facts)`; the email, connection-record and daemon-state conditions stay.
- [ ] Run; expect pass. Covers AC16.

## Task 5: The daily job delivers the folder whatever the mode

Test-first: yes — `ac/__tests__/backend.test.ts`: `backendCollection().exportSource()` yields the folder's OTLP files before the report, and the report alone (or `null`) for an absent folder.

- [ ] Write the failing test.
- [ ] Move `LocalExportSource` (`ac/local.ts:154-204`) unchanged to `ac/export-source.ts` as `FolderReportSource`; `ac/local.ts:219` and `ac/backend.ts:25` both return it; move its tests.
- [ ] Run; expect pass. Covers AC8 (delivery half).

## Task 6: `proxy connect` asks, then leaves the local mode

Test-first: yes — `ac/__tests__/local.test.ts`: Decline returns `null` with no write, stop or removal; `--yes` prints one line; non-interactive without `--yes` throws `ConfigurationError`; call order is stop local daemon, `sweepToFolder({ignoreGrace: true})`, spool and marks removed, settings written without `local`; `restore()` writes `local: true` back; `finish()` removes only local-install clients outside the form's targets. `spool/__tests__/analytics-folder.test.ts`: `ignoreGrace` moves a fresh session with hook events and drops one with none. `px/__tests__/index.test.ts`: a failing connect calls `restore()` before exiting; unreadable settings stop connect naming the file.

```ts
// ac/types.ts — new member of AnalyticsCollection
beforeConnect(request: { targets: readonly string[]; yes: boolean }): Promise<ConnectLeave | null>; // null = declined
export interface ConnectLeave { finish(): Promise<void>; restore(): Promise<void> }
```

- [ ] Write the failing tests.
- [ ] `spool/analytics-folder.ts:258,322`: `sweepToFolder(options?: { ignoreGrace?: boolean })` skips only the `isPastGrace` test.
- [ ] Export `confirmReplace(message: string)` from `px/connect-destination.ts:298-317`; `confirmConnectDestination` keeps its behaviour.
- [ ] `ac/local.ts`: split `teardown`'s lock-held part (`:132-150`) into one function with `spool: 'move' | 'remove'`; implement `beforeConnect`: print that the project replaces the local folder, that sessions already gathered are still delivered by the daily job, and the clients whose entries will be removed; ask "Replace the local analytics folder?" (`--yes`: one line "Local analytics folder replaced by the project connection."; non-interactive: stop). Then under `withDaemonLock`: stop the local daemon, final move, remove spool and marks, write the settings without `local` and with `localSwitchTried: true`, every other key kept. `restore()` rewrites the settings text read before the leave.
- [ ] `ac/backend.ts`: `beforeConnect` returns no-op `finish`/`restore`; `unreadableSettingsCollection` (`ac/resolve.ts:83`) throws its file-naming error.
- [ ] `px/index.ts:370-378`: call `beforeConnect` in place of the connect guard; `null` ends as the existing decline does (`px/connect-orchestrator.ts:1219`); `finish()` after a successful `connectTargets`; `restore()` on every failing path before `printProxyError`.
- [ ] Run; expect pass. Covers AC7, AC8, AC11, AC17, AC19.

## Task 7: The one-time switch notice

Test-first: yes — `ac/__tests__/switch-notice.test.ts`: prints once and clears the field keeping foreign keys; no field means one read, no write; a failed write is silent; silent and uncleared for `hook`, `sync run --scheduled` and `--json`. `local-switch.test.ts`: a run that turned the mode on sets the field, a stood-down run does not.

- [ ] Write the failing tests.
- [ ] Add `localSwitchNotice?: true` to `SyncSettings` (`an/sync/types.ts:57`) and its loader (`an/sync/config-store.ts:417`).
- [ ] `ac/local-switch.ts:148-153`: after a run with `!run.stoodDown`, re-read the raw settings and write them with the field; a failure is logged at debug.
- [ ] Create `ac/switch-notice.ts`: `printSwitchNoticeOnce(context: { command: string; json: boolean }): Promise<void>`, never throws. Text: "Local analytics mode was turned on by a scheduled run of `codemie analytics sync`: Claude Code and Copilot sessions on this machine are gathered into the local folder and delivered by the daily job. `codemie analytics sync status` shows it; `codemie analytics sync uninstall` turns it off."
- [ ] Call it from the root command's `preAction` (`src/cli/index.ts`) and from `beforeLaunch` (`src/cli/launch-agent.ts:13-24`).
- [ ] Run; expect pass. Covers AC9.

## Task 8: Real-session verification (AC13)

Test-first: no — evidence from real sessions, not a unit test.

- [ ] In fresh temp homes (own `HOME`, `CLAUDE_CONFIG_DIR`, `CODEMIE_HOME`, a free non-default proxy port), running `node <repo>/bin/codemie.js`, record commands and observed output in `<task_dir>/ac13-real-sessions.local.md` for: AC2 (SSO `codemie-claude` and SSO `codemie-copilot` on a local machine: nothing in `analytics/sessions/` or the spool); AC3 (non-SSO launch reaches the folder); AC7 and a session open across a confirmed connect (cut at the connect, delivered by the next run); AC15 (connect, disconnect, `sync install`, non-SSO `codemie-claude`: daemon pid and `mode` before launch, after the pre-spawn step, after the first hook); AC17. Never touch the real `~/.claude` or `~/.codemie`, never stop a daemon outside the temp home, no global install. Any step needing the user's login is written down as a question, not skipped silently.

## Negative constraints

- No project and folder at once for the background proxy: Task 6 clears `local` before the swap; Task 2 keeps launches off the backend daemon.
- No mode check at call sites: Tasks 1, 6 (collection members only).
- No new connection-record reader: Task 3's border reads profiles and connectors; Task 4 keeps the switch's existing read.
- Attribution source, sweep interval and grace, formats, targets, switch timing unchanged: Task 6 adds a one-off `ignoreGrace` call only; AC12 needs no task.
- No prompt at `sync install`: Task 3 prints lines only.
- Real home untouched, no push or PR: Task 8.
