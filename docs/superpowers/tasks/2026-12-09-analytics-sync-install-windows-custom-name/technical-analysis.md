# Technical Research

**Task**: analytics sync scheduler task-name
**Generated**: 2026-12-09
**Research path**: filesystem

---

## 1. Original Context

State: I have another Windows scheduled task called "CodeMie Analytics Sync" it's my own and I want to have it.
there is an issue with the `codemie analytics sync install` when i installed the task for Windows with my custom name (not the default one), it deletes my task and install codemie task with custom name I provided. 
Check if't the bug and we need a fix

---

## 2. Codebase Findings

Paths are relative to `src/cli/commands/analytics/sync/`.

### Existing Implementations

**Purpose A: decide which scheduler jobs install may remove ("ownership").**
- `ownedNames(settings, platform)`, `scheduler/index.ts:56-58`: returns `[resolveSchedulerName(settings), defaultSchedulerName(platform)]`, de-duplicated. It **always includes the platform default** (`WINDOWS_TASK_NAME = 'CodeMie Analytics Sync'`, `scheduler/generators.ts:19`). Ownership is decided by **name only**. Nothing checks what the task runs. Its only consumer is `install.ts:250`.
- `resolveSchedulerName`, `scheduler/index.ts:45-47`: `settings.taskName ?? default`. Consumers: `install.ts:343` (new name), `uninstall.ts:48`, `status.ts:184`.
- `defaultSchedulerName`, `scheduler/index.ts:38-42`. Consumers: `ownedNames`, `install.ts` `withoutDefaultName` / `resolveTaskName` prompt default, and the tests (`install.test.ts:408`).
- `sameSchedulerName`, `scheduler/index.ts:51-53`: case-insensitive on darwin and win32, exact on linux. Used by `withoutDefaultName` and `confirmNameAvailable`.
- `previousTaskName(settingsRaw)`, `install.ts:238-245`: the saved `taskName` from `~/.codemie/analytics-sync.json`, or `undefined` when the file is missing or invalid.
- `snapshotPreviousInstall`, `install.ts:247-259`: runs `query()` on each owned name. It records **enabled** ones as `jobs` (to restore later), and **all** owned names as `names`.
- `replaceJob`, `install.ts:336-360`: calls `unregister()` on **every name in `previous.names`**, whatever its state, then `writeSettings`, then `register(newName)`. On a fresh Windows install with `--task-name X`: names = `[X, "CodeMie Analytics Sync"]`. Both are deleted (`schtasks /Delete /F /TN`, `scheduler/index.ts:403-406`), then X is created. **This reproduces the reported behaviour.**
- `restorePreviousInstall`, `install.ts:270-326`: on failure, it re-registers each previously enabled job **with the CodeMie job command** (`register(cmd, job.at)`). A user's own task named like the default would come back as a CodeMie task. Its original action would be lost.

**Purpose B: guard against overwriting a task the user owns.**
- `confirmNameAvailable`, `install.ts:410-457`: checks **only the chosen name**. It is skipped when the chosen name is the saved name (`:415-418`) or the default (`taskName` is dropped by `withoutDefaultName`, `:376-383`, so the early `name === undefined` return applies). The guard calls `exists()` (`existsWindows`, `scheduler/index.ts:355-371`, which parses `schtasks /Query /FO CSV /NH`). It warns, then requires `--force` or a TTY confirmation (`confirmOverwrite`). The default name, which `replaceJob` also deletes, is **never** checked.

**Purpose C: read what a job runs (could support ownership by action).**
- None found in the repo. No code reads a task's action back. Search covered `schtasks /Query … /XML`, plist reads and unit-file reads.
- The command CodeMie writes: `resolveJobCommand`, `scheduler/generators.ts:94-101`, gives `{ node: process.execPath, entry: realpath(argv[1]), args: ['analytics','sync','run','--scheduled'] }`. It shows up in:
  - Windows: `<Exec><Command>node</Command><Arguments>"entry" analytics sync run --scheduled</Arguments>`, plus the fixed `<Description>CodeMie analytics sync (daily)</Description>` (`generators.ts:236-279`)
  - launchd: `ProgramArguments` (`generators.ts:126,158`)
  - systemd: `ExecStart=` (`generators.ts:198-206`)
- What each scheduler could expose: plist and unit files are plain files at known paths (`darwinPlistPath`, `linuxServicePath`, `scheduler/index.ts:112-122`). Windows `queryWindows` already runs `schtasks /Query /TN <name> /FO LIST /V`, `:297`, whose verbose list includes "Task To Run". Unverified in this repo: whether that field is locale-stable. `schtasks /Query /TN <name> /XML` returns the definition.
- The standalone collector's job runs `node collect.js`, not `analytics sync run` (`docs/superpowers/tasks/2026-10-29-analytics-sync-install/ticket-technical-analysis.md:176`, launchd `ProgramArguments [node, collect.js]`). A check that matches only the CLI's args would not recognise a collector job.

### Decisions Already in the Code
- **The default name is always owned, so install takes over the standalone collector's job.** `generators.ts:14-19` labels each constant "shared with the standalone collector so install replaces its job" / "collector-compatible". The original spec (`docs/superpowers/tasks/2026-10-29-analytics-sync-install/spec.md:24`) says "Same job identities as the collector, so install replaces either the collector's job or a previous CLI job". `install.ts:5-7` repeats this.
- **#879 (`5ed05a27`) extended the default takeover to custom names on purpose.** The spec (`docs/superpowers/tasks/2026-11-23-wizard-scheduler-name-override/spec.md:32`) says: "Install snapshots the job under the saved name and, if different, under the default name … It unregisters every owned job found, then registers the new name. This is the same default-name takeover install does today." AC6 (`:45`) restores both. That spec rested on a **prefix/suffix model**: "a custom job can never collide with a task the user owns", and "Install touches only jobs this tool owns: the default name or a name with the prefix" (`spec.md:9-22`). The shipped code dropped the prefix. Full names are used as-is (`docs/ANALYTICS-SYNC.md:184-185`, `analytics/index.ts:212`). The always-own-the-default rule stayed. No recorded reason was found for keeping it after the prefix was dropped. Assumption recorded at `spec.md:84`: "the standalone collector does not look up its job under the default name … unverified".
- **User docs present the default name as always the user's to replace.** `docs/ANALYTICS-SYNC.md:208-210`: "A task named like the previously installed job or the platform default is yours to replace and is replaced silently."
- **Ownership is by name, and it is case-insensitive on win32/darwin** (`sameSchedulerName`).
- **Collector detection already exists, independently of the scheduler.** `collectorDirExists()` (`install.ts:82`, real impl `:540` checks `~/.codemie/codemie-onboarding`) is only used to print the takeover message (`install.ts:122-128`). It does not gate the unregister.

### Task Statements Checked Against the Code
- "installing with a custom name deletes my own 'CodeMie Analytics Sync' task": **holds**. `ownedNames` always includes the default (`scheduler/index.ts:57`), and `replaceJob` unregisters all owned names (`install.ts:346-348`). No `exists`/foreign check runs for the default name. Tests assert this exact behaviour (see Section 4).
- "it's my own and I want to have it": **keeps a mechanism in place**. The default-name takeover (`ownedNames`) exists for collector migration and for moving off an earlier default install. Consumers: `snapshotPreviousInstall` / `replaceJob` / `restorePreviousInstall` (`install.ts`), the docs at `docs/ANALYTICS-SYNC.md:208-210,482-489`, and the tests at `install.test.ts:610-698`.
- "Is it a bug": the behaviour is specified and tested (spec #879 item 7, AC6). The spec's own premise (prefixed names can't collide with user tasks) no longer holds for the shipped full-name model. No verdict.

### Consumers of Changed Contracts
- `ownedNames`: only `install.ts:250` (`grep ownedNames src`).
- `previous.names` / `previous.jobs`: `replaceJob` `install.ts:346`, `restorePreviousInstall` `:299-307`.
- `uninstall.ts:48` and `status.ts:184` use `resolveSchedulerName` only (a single name). They **never** touch the default name when a custom name is saved, so they do not share the `ownedNames` logic.
- `install-command.ts:34,103` (bootstrap's printed command) emits `--task-name`. Developers who run it hit the same path.
- `config-store.ts:299,392-397` validates `taskName` (unchanged by ownership).

### Architecture and Layers Affected
- CLI command layer: `install.ts` (`snapshotPreviousInstall`, `replaceJob`, `restorePreviousInstall`, `confirmNameAvailable`)
- OS-scheduler adapter: `scheduler/index.ts` (`ownedNames`, `query`, `exists`, `unregister`) and `scheduler/generators.ts`
- User docs: `docs/ANALYTICS-SYNC.md`, `docs/COMMANDS.md`

### Integration Points
- OS: `schtasks` (`/Query /FO CSV /NH`, `/Query /TN … /FO LIST /V`, `/Delete /F`, `/Create /XML`), `launchctl print|bootout|bootstrap`, `systemctl --user`. All go through the injected `SchedulerDeps.exec`.
- External: the standalone collector (`codemie-onboarding`, not in this repo) registers jobs under the same default names.

### Patterns and Conventions
- Every side effect is injected (`InstallDeps.schedulerFor(name)`, `SchedulerDeps.exec/fs`). Pure generators are kept separate from the wiring.
- `Scheduler` is bound to one name per `createScheduler(deps, name)`. Methods: `preflight/register/unregister/query/exists`.
- `runInstall` never throws. It prints through `deps.print` and returns an exit code. Errors use `SyncConfigError` / `SyncSchedulerRegisterError`.

---

## 3. Documentation Findings

### Guides and Architecture Docs
- `.ai-run/guides/` exists (architecture, development, testing, …). None covers the sync scheduler specifically.
- `docs/ANALYTICS-SYNC.md:182-221` ("Name the scheduled job", "Existing tasks") and `:482-492` ("Moving from the standalone collector").

### Architectural Decisions
- `docs/superpowers/tasks/2026-10-29-analytics-sync-install/spec.md:24`: collector job identities.
- `docs/superpowers/tasks/2026-11-23-wizard-scheduler-name-override/spec.md:9-22,32,45,84`: the prefix model and default takeover. `decisions.jsonl` records the approvals only.

### Derived Conventions
- Docs are updated in the same change as behaviour (`5ed05a27` touched `docs/ANALYTICS-SYNC.md`, `docs/COMMANDS.md`, `docs/ANALYTICS-REPORT.md`).

---

## 4. Testing Landscape

### Existing Coverage
- `__tests__/install.test.ts`:
  - `:420-562` overwrite guard for `--task-name` (foreign task, unknown presence, `--force`, prompt confirm, saved-name skip)
  - `:564-600` default name not saved
  - `:602-698` "replacing and restoring jobs under saved names". `:610` **asserts** `[unregister:OLD, unregister:DEFAULT, register:CUSTOM]`. `:636` asserts the default job is re-registered on failure. `:678` asserts that with an invalid saved name, names touched = `[CUSTOM, DEFAULT]`.
  - `:279` collector takeover message
- `scheduler/__tests__/scheduler.test.ts`: per-platform register/unregister/query with a custom name (`:405-470`). `exists` parsing, including CSV quoting and same-prefix names (`:497-560`).
- `__tests__/uninstall.test.ts`, `__tests__/status.test.ts`: single resolved name.

### Testing Framework and Patterns
- Vitest. Fakes via `makeScheduler` / `makeNamedSchedulers(configure)` (`install.test.ts:16,390`) and `makeDeps` (`:40`). The constants `CUSTOM_NAME`, `OLD_CUSTOM_NAME` and `DEFAULT_NAME = defaultSchedulerName(process.platform)` (`:406-408`) make the tests run on the host platform's default.

### Coverage Gaps
- No test for a fresh install (no settings file) with a custom name while a foreign task holds the default name.
- No test covers what `restorePreviousInstall` does to a non-CodeMie task under the default name (it would re-register it with the CodeMie command).
- No test or code reads a job's action.

---

## 5. Configuration and Environment

### Environment Variables
None for scheduler naming.

### Configuration Files
- `~/.codemie/analytics-sync.json`: `taskName` (only when custom), `at`, and targets. Read raw by `readSyncSettingsRaw` for the snapshot.
- `~/.codemie/codemie-onboarding/`: presence signals the collector (`collectorDirExists`).

### Feature Flags and Deployment Concerns
- CLI flags: `--task-name`, `--force` (`analytics/index.ts:212`). No feature flags.

---

## 6. Risk Indicators

- Default-name takeover (`ownedNames`, `scheduler/index.ts:56`) is specified behaviour (#879 spec item 7, AC6) and is asserted by `install.test.ts:610,636,678`. Changing it changes collector migration for users who install with a custom name. See Decisions Already in the Code.
- Speculative: if the default is no longer always owned, collector users who install with `--task-name` would keep the collector's job running beside the CLI job (double delivery). `collectorDirExists` is the only collector signal today.
- Speculative: ownership by action must accept both the CLI command (`analytics sync run --scheduled`) and the collector's (`node collect.js`). The Windows `/FO LIST` "Task To Run" text may be localized. `/XML` output is structured but has not been verified in this repo.
- `restorePreviousInstall` (`install.ts:299-307`) re-registers any enabled default-named job with the CodeMie command. A user task would be silently converted, even on rollback.
- The same name-only takeover applies on macOS and Linux (`com.epam.codemie.analytics-sync`, `codemie-analytics-sync`), not just Windows.
- The user docs (`docs/ANALYTICS-SYNC.md:208-210`) state the current rule and would need to match any change.
- The tests use the host-platform default, so Windows-specific behaviour is not exercised on CI hosts that run macOS or Linux.

---

## 7. Summary for Complexity Assessment

The reported behaviour reproduces from the code. On every install, `ownedNames` (`scheduler/index.ts:56-58`) returns the saved/new name plus the platform default. `replaceJob` (`install.ts:336-360`) deletes all of them before registering the chosen name. A user's own task named "CodeMie Analytics Sync" is therefore deleted when installing with `--task-name X`, without any `exists`/foreign check: `confirmNameAvailable` checks only the chosen name. The rule is deliberate. It exists so install takes over the standalone collector's job, which uses the same default names (`generators.ts:14-19`, `2026-10-29` spec). #879 extended it to custom names under a prefix model in which custom names could not collide with user tasks. The shipped code switched to full names as-is but kept the always-own-the-default rule, and `docs/ANALYTICS-SYNC.md:208-210` documents it.

Surface: the CLI command layer (`install.ts`: snapshot, replace, restore, name guard) and the scheduler adapter (`scheduler/index.ts`). Uninstall and status use one resolved name and do not share the logic. No code reads a job's action back today. Plist and unit files are readable at known paths, and Windows offers `schtasks /Query /TN … /XML` or `/V`. The collector's job runs `node collect.js`, unlike the CLI's `analytics sync run --scheduled`.

Tests: Vitest with injected fake schedulers, and good install coverage. However, three existing tests (`install.test.ts:610,636,678`) assert the current takeover. No test covers a foreign task under the default name. Key risks: collector migration, restore converting a user task, a cross-platform rule (not Windows-only), and docs that must stay aligned.

---

## 8. External References

None named by the task.

## Facts Added by Review

Researched for the names the spec relies on, after the analysis above was written. Read like the facts layer; where a line here contradicts one above, this one was read later.

- `Scheduler` interface, `scheduler/index.ts:97-104`. It has five methods: `preflight()`, `register(cmd, at)`, `unregister()`, `query()`, `exists()`. None returns a job's definition. Built only by `createScheduler(deps, name)`, `:423-431`, which binds one name.
- `darwinPlistPath(deps, name)`, `:112-114`, gives `~/Library/LaunchAgents/<name>.plist`. Used by `registerDarwin` (`:197`, write), `existsDarwin` (`:331`, existence) and `unregisterDarwin` (`:388`, rm). The plist is written by `launchdPlist(cmd, at, logPath, label)`, `generators.ts:158`. It holds `<key>ProgramArguments</key>` with one `<string>` per argument (`programArguments(cmd)`, `generators.ts:126`; xml-escaped `<string>`, `:123`).
- `linuxServicePath(deps, name)`, `:120-122`, gives `~/.config/systemd/user/<name>.service`. Used by `registerLinux` (`:233`), `existsLinux` (`:339`) and `unregisterLinux` (`:395`). The content comes from `systemdUnits(cmd, at)`, `generators.ts:198`. Its `ExecStart=` line is `programArguments(cmd)` mapped through `systemdQuote` and joined by spaces (`generators.ts:199,206`).
- Windows: no file on disk. `registerWindows`, `:251-267`, writes the XML from `taskSchedulerXml(cmd, at)` (`generators.ts:236`) to a fixed temp path, `windowsTaskXmlPath()` = `<tmpdir>/codemie-analytics-sync-task.xml` (`:134-136`). That path is the same for every name. The XML is UTF-16LE with a BOM. `<Command>` is the node path. `<Arguments>` holds the Windows-quoted entry plus args (`windowsQuote`, `generators.ts:144`). Today no code runs `schtasks /Query /TN <name> /XML`.
- The CLI job's args are `['analytics','sync','run','--scheduled']`, from `resolveJobCommand`, `generators.ts:94-101`. It is re-exported by `index.ts:30`.
- `query()`: `queryWindows`, `:295-305`, runs `schtasks /Query /TN <name> /FO LIST /V`. A non-zero exit or a throw gives `'disabled'`. Otherwise the result is `'disabled'` only when the output matches `/Status:\s*Disabled/i`, an English label, and `'enabled'` in every other case. darwin: `launchctl print gui/<uid>/<name>` exit 0 means enabled (`:282-284`). linux: `systemctl --user is-enabled <name>.timer` prints `enabled` (`:286-293`). Install calls it in `snapshotPreviousInstall`, `install.ts:253`, so that only enabled jobs go into `previous.jobs`.
- `exists()`: `existsWindows`, `:355-371`, lists every task with `schtasks /Query /FO CSV /NH`. It matches the first CSV field against `\<name>` without regard to case. The comment at `:358` says it is locale-independent. darwin checks `launchctl print`, then the plist file (`:326-335`). linux checks the unit files, then `is-enabled` plus `SYSTEMD_KNOWN_STATES` (`:337-351`). Install calls it only in `confirmNameAvailable`, `install.ts:420`.
- `unregister()`: `unregisterWindows`, `:403-406`, runs `schtasks /Delete /F /TN <name>` and returns whether it exited 0. darwin runs bootout and removes the plist. linux runs disable --now, removes both units, then daemon-reload. Install calls it at `install.ts:283` (rollback: the new name) and `:347` (every name in `previous.names`). Uninstall calls it at `uninstall.ts:49`.
- `register()`: `registerWindows` first runs `schtasks /Delete /F /TN <name>` and ignores any failure (`:258`). It then runs `/Create /XML <tmp> /TN <name> /F` (`:260`). `registerDarwin` runs bootout before bootstrap (`:205`). So register itself replaces any existing job under the name. Install calls it at `install.ts:309` (rollback, once per `previous.jobs` entry, with the CLI's `cmd`) and `:350` (the new name).
- `preflight()`: `:171-191`. Install calls it with the **default** name (`install.ts:173`).
- The scheduler adapter is bound to one name per instance (`createScheduler(deps, name)`). Install fans out by name through `InstallDeps.schedulerFor(name)`, `install.ts:61`, wired at `:491`.
- A check that fails returns a soft value: `query` gives `'disabled'` and `exists` gives `'unknown'`. Neither throws. Install also adds `.catch(() => 'disabled')` (`install.ts:253`) and `.catch(() => 'unknown')` (`:420`).
- Spec: "macOS: the plist at `darwinPlistPath`, `ProgramArguments`". `darwinPlistPath` exists (`:112`) but is private. The plist has `ProgramArguments` (`generators.ts:31` of the template). **Holds.** Nothing reads the plist today, and `SchedulerFs` has no read method.
- Spec: "Linux: the unit file at `linuxServicePath`, `ExecStart`". **Holds** on the same terms (`:120`, `generators.ts:206`).
- `install.ts:41-52` uses `createRealSchedulerDeps, createScheduler, defaultSchedulerName, ownedNames, resolveJobCommand, resolveSchedulerName, sameSchedulerName, assertNameSupportedOnPlatform, validateSchedulerName` and the types `JobCommand, RegisterResult, Scheduler`.
- `uninstall.ts:19-20,49,78` uses `createRealSchedulerDeps, createScheduler, resolveSchedulerName` and `Scheduler`.
- `status.ts:31-32,185,234` uses the same three, plus `JobState` and `Scheduler`.
- `bootstrap/state-store.ts:28` uses `validateSchedulerName`.
- `config-store.ts:20` and `bootstrap/guided-late-steps.ts:18` import `validateSchedulerName` from `generators.js` directly.
- `__tests__/install.test.ts:16-25`, `makeScheduler` (a vi.fn per method), and `makeNamedSchedulers`, `:390-404`
- `__tests__/status.test.ts:30-37`, `schedulerStub`
- `__tests__/uninstall.test.ts:8-15`, and `:37`
