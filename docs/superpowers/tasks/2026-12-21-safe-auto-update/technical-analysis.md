# Technical Research

**Task**: auto-update self-update npm install -g timeout SessionStart hook claude-code-otlp copilot-cli-otlp hook command path otel spool
**Generated**: 2026-12-21
**Research path**: filesystem

---

## 1. Original Context

CodeMie auto-update breaks hooks and OTel metrics, and can remove CodeMie on a timeout. We're on 0.17.9, the latest release. What we see: An engineer starts a fresh Claude Code session in the morning. The SessionStart hook fires, and the auto-update runs right then if there's been a release since yesterday. For the next 25 to 40 seconds, every hook fails. Claude shows hook errors, and we collect no OTel metrics during that time. If the update takes longer than 60 seconds, CodeMie is gone until the engineer reinstalls it by hand. Why it breaks: The update is a plain npm install -g. npm first moves the old CodeMie into a temporary folder, then installs the new one. Until it's done, there's no codemie command. Our hooks point straight at those files, so any hook that fires during the install fails. Nothing retries a failed hook, so those metrics are lost for good. This hits every open Claude or Copilot window on the machine, not just the one that started the update. Why CodeMie can disappear: It gives npm 60 seconds. On Windows and VDI the install takes 20 to 50 seconds, and antivirus or a slow disk can push it over. When it goes over, it kills npm halfway through. The old version is stuck in the temporary folder and the new one isn't installed. codemie stops working, and every hook keeps failing until someone reinstalls it.

---

## 2. Codebase Findings

### Existing Implementations

**Purpose A — keep the CLI current without the engineer acting (startup auto-update)**
- `checkAndPromptForUpdate()` `src/utils/cli-updater.ts:389` — sole caller `bin/codemie.js:97`. Rules: skipped for Connect installs (`isCodemieConnectInstall`, :68); rate limit 24h via `~/.codemie/.last-update-check` (`shouldCheckForUpdate` :80, `CODEMIE_UPDATE_CHECK_INTERVAL`); **timestamp is recorded (:404) before the install runs**, so a failed/killed install is not re-attempted by auto-update for another interval; `CODEMIE_AUTO_UPDATE` (default true) = silent install, false = inquirer prompt then `process.exit(0)`; exclusive lock `~/.codemie/.update-lock` (`acquireUpdateLock` :117, stale after 10 min, `UPDATE_LOCK_STALE_MS` :42); re-reads package.json under the lock to skip a sibling's already-done install (:424); returns true → launcher relaunches.
- `updateCli()` `src/utils/cli-updater.ts:287` — calls `installGlobal(CLI_PACKAGE_NAME, { version, force: true, timeout: 60000 })` (:295-299). On error prints a manual `npm install -g …@ver [--prefix]` line even in silent mode, rethrows. Consumers: `checkAndPromptForUpdate` (:435, :466), `codemie self-update` `src/cli/commands/self-update.ts:62`.
- `installGlobal()` `src/utils/processes.ts:337` — `npm install -g [--prefix] [--force] pkg@ver` via `exec()`; default timeout 300000 (5 min) when caller gives none; Windows runs with `shell: true`. Other consumers: `src/cli/commands/update.ts:261` (built-in agent path updates the CLI package itself, `force: true`, **no timeout → 5 min**), `:273`, `BaseAgentAdapter.ts:221,257`, `codemie-code.plugin.ts:506`, `codegraph.plugin.ts:40`.
- `exec()` timeout `src/utils/exec.ts:187-207` — on timeout: Windows+shell → `taskkill /pid <pid> /T /F` (whole tree, forced); otherwise `child.kill()` (SIGTERM) unless `killGraceMs`; rejects "Command timed out after Nms". `updateCli` passes no `killGraceMs`.
- Relaunch after install: `bin/relaunch.js` (`RELAUNCH_MARKER = CODEMIE_UPDATE_RELAUNCHED`, imports only `node:` built-ins because `dist/` may be mid-replacement), called `bin/codemie.js:107`.
- Post-install PATH check: `reportUpdateResult` → `verifyActiveCli` `src/utils/active-cli.ts`.

**Purpose B — the update must not run inside an agent's hook**
- `bin/codemie.js:30,96` — update gate excludes `isHookProcess` (`getInvocationContext`, `src/utils/invocation-context.ts:34`: `hook = argv[2] === 'hook' || argv[2] === 'sound'`), scheduled sync runs, `--json`, `completion`, test env, relaunched child. `bin/codemie-claude.js`, `bin/proxy-daemon.js`, other `bin/codemie-<agent>.js` never call the updater (grep of `checkAndPromptForUpdate` across `src`/`bin`: only `bin/codemie.js`).

**Purpose C — hooks find a working codemie**
- Claude plugin hooks `src/agents/plugins/claude/plugin/hooks/hooks.json` — bare `codemie hook` (7), `codemie hook --agent claude-code-otlp --source plugin` (16), `codemie sound <Event>` (4); SessionStart timeouts 60 / 30 s.
- Claude settings OTLP hooks: `localizeCodemieHookCommands` `src/cli/commands/proxy/connectors/claude-code-otlp.ts:258` pins to absolute `codemie` shim or `"<node>" "<script>"` (`src/utils/hook-command.ts`); `healClaudeSettingsHooks` :271 repairs stale paths (called `claude.plugin.ts:754`); migrations `008-repair-hook-shell-and-stale-paths`, `011-localize-otlp-hook-commands`.
- Copilot CLI hooks: `resolveHookEntry` `src/cli/commands/proxy/connectors/copilot-cli-otlp.ts:68` — `exec: <node>`, `args: [<global>/@codemieai/code/bin/codemie.js, 'hook', …]`, `timeoutSec: 30` (`CLI_HOOK_TIMEOUT_SECONDS` :30).
- Copilot Chat hooks: `resolveAbsoluteHookCommand` `src/cli/commands/proxy/connectors/copilot-chat-otlp.ts:269` — `"<node>" "<cliEntryScript()>" hook --agent copilot-chat-otlp`.
- `cliEntryScript()` `src/cli/commands/proxy/connectors/hook-runtime.ts:14` — the running install's `bin/codemie.js`, i.e. a path inside the npm global package directory.

**Purpose D — metrics from a hook that did not run are not lost**
- Claude transcript cursor: `src/agents/plugins/claude-code-otlp/transcript/orchestrator.ts:1-30` — commit-after-send; cursor (`mainOffset`) advances only on accepted send, "the transcript itself is the retry log": usage/summary for lines appended while hooks failed are re-derived by the next `Stop`/`SessionEnd` etc. hook that does run. Per-event hooks (tool events, prompts) have no such catch-up (none found).
- Copilot daemon-side producer `src/providers/plugins/sso/proxy/plugins/otlp-spool/copilot-usage-enrichment.ts` — `recoverMissingSessionEnds`, deferred usage from Copilot's own files.

**Purpose E — recovery after a broken install**
- None found that restores a package npm left in its staging folder. Searched: `rollback`, `restore`, `.codemie-*`, staging, `reinstall` in `src/utils`, `src/cli/commands/doctor`. The proxy `version-gate.plugin.ts:73` tells the user to run `npm install -g @codemieai/code` / `codemie self-update`.

### Decisions Already in the Code
- In-place global npm install of the running package (`updateCli`), alternative (side-by-side install, versioned dir, detached updater) — reason none found.
- 60 s update timeout (`cli-updater.ts:298`); comment at :41 calls the 10-min lock "generous vs. the 60s update install timeout". Reason for 60 s none found. `codemie update` path uses the 5-min default.
- `--force` on update "to handle directory conflicts" (`cli-updater.ts:294`, `update.ts:271` "avoid ENOTEMPTY").
- Update runs synchronously in the foreground before the command (not backgrounded), then relaunch (#941, `f083737a`).
- Hooks pinned to absolute paths inside the install (EPMCDME-14035, -15907, -17164) to survive missing PATH — so every hook depends on files at the global package location.
- Check timestamp recorded before install (`:404`) — a failed install is not retried until the next interval.

### Task Statements Checked Against the Code
- "The SessionStart hook fires, and the auto-update runs right then" — **contradicted** for the hook process: `bin/codemie.js:96` skips the update when `argv[2]` is `hook`/`sound`. The update runs in the first non-hook, non-`--json`, non-scheduled `codemie <cmd>` invocation after the interval. Which process the engineer's machine runs at session start is not visible in the repo (a user-side SessionStart command not of the form `codemie hook …`, or a root option before `hook`, would not be detected as a hook).
- "The update is a plain npm install -g" — **holds** (`processes.ts:355-361`, plus `--force` and optional `--prefix`).
- "npm first moves the old CodeMie into a temporary folder…" — **unverified** (npm reify behaviour; no npm source in reach). Would be settled by npm's `@npmcli/arborist` reify / a recorded install trace.
- "Our hooks point straight at those files" — **holds** (`cliEntryScript()`, copilot connectors, localized Claude hooks; bare `codemie` resolves via npm's bin shim to the same package).
- "Nothing retries a failed hook, so those metrics are lost for good" — **partly contradicted**: Claude transcript-derived usage/summary is re-derived by a later successful hook (orchestrator commit-after-send); Copilot CLI usage is recovered daemon-side. Holds for per-event hook data with no file source.
- "Every open Claude or Copilot window" — **holds** (one shared global install; all connectors write to user-level hook files).
- "It gives npm 60 seconds" — **holds** (`cli-updater.ts:298`). "It kills npm halfway" — **holds** (`exec.ts:187-207`; Windows `taskkill /T /F`). Resulting on-disk state — unverified.
- "We're on 0.17.9" — holds (`package.json:3`).

### Consumers of Changed Contracts
- `updateCli` / `installGlobal` signature & timeout: `self-update.ts:62`, `cli-updater.ts:435,466`, `update.ts:261` (bypasses `updateCli`, same install), tests `src/utils/__tests__/cli-updater.test.ts`, `src/cli/commands/__tests__/self-update.test.ts`.
- `checkAndPromptForUpdate` boolean return → `bin/codemie.js:97-108` relaunch; tests `tests/integration/cli-startup-update-relaunch.test.ts`, `codemie-bin-relaunch-contract.test.ts`, `relaunch.test.ts`, helper `tests/helpers/fake-npm-update.ts`.
- Install location of `bin/codemie.js`: Copilot CLI/Chat hook files, Claude settings hooks, scheduled sync job (`analytics/sync/scheduler/generators.ts:113`), proxy daemon entry `daemon-process.ts:21`, doctor/status readers `readClaudeCodeHookInstall`, `readCopilotCliHookInstall`, `readCopilotChatHookInstall`, `analytics-delivery-lines.ts:118`, `local-lines.ts:168`.
- `.update-lock` / `.last-update-check`: only `cli-updater.ts`.

### Architecture and Layers Affected
- Launcher (`bin/codemie.js`, `bin/relaunch.js`); Utils (`cli-updater.ts`, `processes.ts`, `exec.ts`, `active-cli.ts`, `invocation-context.ts`); CLI (`self-update.ts`, `update.ts`); Connectors (hook command writers); OTLP plugins/spool (metrics recovery).

### Integration Points
- npm CLI (`npm view`, `npm install -g`), npm global prefix (`npm-prefix.ts`), Claude Code / Copilot CLI / VS Code hook runners, proxy daemon spool.

### Patterns and Conventions
- `exec()` from `src/utils/exec.ts` for child processes; `getCodemiePath()` for state files; atomic writes (`writeAtomically`); `logger.debug` in silent paths; nothing under `dist/` imported by `bin/relaunch.js`.

---

## 3. Documentation Findings

### Guides and Architecture Docs
- `.ai-run/guides/development/development-practices.md` (process/async patterns). No guide covers self-update.
- `docs/COMMANDS.md:1759-1807`, `docs/CONFIGURATION.md:215-216` document `CODEMIE_AUTO_UPDATE` and `CODEMIE_UPDATE_CHECK_INTERVAL`; COMMANDS.md:1794 says "Silently auto-update in background" (code runs it in the foreground).

### Architectural Decisions
- Prior task folders: `docs/superpowers/tasks/2026-09-30-no-self-update-in-connect/`, `2026-10-29-proxy-restart-and-update-notes-version/`; commits #941 (relaunch), #918, #775, #721 (hook stdout).

### Derived Conventions
- Hooks are suppressed for start-up side effects via `getInvocationContext`; repairs of installed hook paths ship as migrations.

---

## 4. Testing Landscape

### Existing Coverage
- `src/utils/__tests__/cli-updater.test.ts` (manual fallback message, Connect detection), `self-update.test.ts`, `exec-timeout.test.ts`, `invocation-context.test.ts`, `processes.test.ts`, integration relaunch tests with fake npm.

### Testing Framework and Patterns
- Vitest; dynamic-import mocking; integration uses a copied built package plus fake `npm` (`tests/helpers/fake-npm-update.ts`, needs `npm run build`).

### Coverage Gaps
- No test of an install timeout/kill mid-install, of hooks firing during an install, of lock/timestamp behaviour after a failed install.

---

## 5. Configuration and Environment

### Environment Variables
- `CODEMIE_AUTO_UPDATE`, `CODEMIE_UPDATE_CHECK_INTERVAL`, `CODEMIE_UPDATE_RELAUNCHED` (internal), `NODE_ENV`/`VITEST` (skip).

### Configuration Files
- `~/.codemie/.last-update-check`, `~/.codemie/.update-lock`; `codemie-connect.json` marker; `package.json` `postinstall: node scripts/postinstall.mjs`.

### Feature Flags and Deployment Concerns
- No flag beyond `CODEMIE_AUTO_UPDATE`. Windows: npm via shell, `.cmd` shims, `taskkill /T /F` on timeout.

---

## 6. Risk Indicators

- Task's trigger statement is contradicted by `bin/codemie.js:96`; the actual triggering invocation on affected machines is unknown (Task Statements).
- 60 s timeout + forced tree-kill on Windows (`cli-updater.ts:298`, `exec.ts:193`); `codemie update` uses 5 min for the same install.
- `.last-update-check` written before install: a broken install is not re-attempted by auto-update for 24h.
- All hook writers pin paths inside the npm package dir (`hook-runtime.ts:14`, copilot connectors, Claude localization) — any change to install layout reaches every hook file and doctor/status reader (Consumers).
- No recovery mechanism for a half-installed package (Purpose E: none found).
- npm staging/move behaviour is unverified in-repo.
- Speculative: any change to update timing must keep the relaunch contract (`bin/relaunch.js`, integration tests).
- Existing transcript catch-up (Purpose D) already recovers Claude usage after failed hooks; a statement that all metrics are lost keeps this mechanism unacknowledged.

---

## 7. Summary for Complexity Assessment

The self-update path is concentrated in `src/utils/cli-updater.ts` (`checkAndPromptForUpdate`, `updateCli` with a 60 s `installGlobal`), the launcher `bin/codemie.js` and relaunch relay `bin/relaunch.js`, with `src/utils/processes.ts`/`exec.ts` doing the npm run and kill (SIGTERM, or `taskkill /T /F` on Windows). `codemie self-update` and `codemie update` (5 min default timeout) run the same in-place `npm install -g --force`. Hook writers for Claude settings, Copilot CLI and Copilot Chat pin absolute paths into the global package's `bin/codemie.js`, so every hook on the machine depends on that directory existing.

The code does not run the update inside a hook process (`argv[2]` `hook`/`sound` is excluded), so the task's "SessionStart hook runs the update" is contradicted in-repo; the update runs in the first ordinary `codemie` command after 24h, in the foreground. The check timestamp is written before the install, and nothing restores a half-installed package. Claude transcript-derived usage already has a commit-after-send cursor that re-sends after missed hooks; per-event hook data has none.

Tests cover update messaging, Connect detection, exec timeouts and the relaunch path (integration, fake npm); none cover a killed install, hooks during install, or recovery. Novelty: install strategy on Windows/VDI and npm internals (unverified here).

---

## 8. External References

None named by the task.
