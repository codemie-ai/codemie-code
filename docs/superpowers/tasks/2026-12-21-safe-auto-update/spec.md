# Safe CodeMie update — Spec

**Ticket**: EPMCDME-19526 · **Story**: `story.md` · **Size**: L (25/36)

## Problem

Today an update runs `npm install -g --force` over the running global package (`src/utils/cli-updater.ts:287-299`, `src/utils/processes.ts:337`). It runs in the foreground, has a 60 s limit, and a timeout kills the whole process tree (`src/utils/exec.ts:187-207`). Every hook writer pins paths inside that package (`src/cli/commands/proxy/connectors/hook-runtime.ts:14`, `copilot-cli-otlp.ts:68`, `copilot-chat-otlp.ts:269`, `claude-code-otlp.ts:258`). Hooks therefore fail while the install runs, and if the install is killed CodeMie is gone. The check time is saved before the install starts (`cli-updater.ts:404`), so a failed install is not retried for 24 h.

## Approach

CodeMie no longer replaces the global package when it updates. Each update installs into its own folder, `~/.codemie/versions/<version>`. The global package becomes the **stable entry point**: hooks, `codemie`, `codemie-<agent>` and the proxy daemon all start there, and it hands off to the active version.

- **Active-version pointer**: an atomically written file under `~/.codemie/versions/` that records the active version and the global install it was written over, plus the install order. The only data shape this design adds:
  ```ts
  interface ActiveVersion { schema: 1; version: string; globalDir: string; installedOver: string; previous?: string }
  ```
  `globalDir` is the realpath of the global package. A pointer with an unknown `schema` counts as no pointer. The folder is always derived as `<versionsRoot>/<version>`, where `version` must be a valid semver segment.
- **Hand-off**: one `node:`-only `bin/handoff.js` holds all the frozen code. Each global `bin` entry calls it with its own name before it loads anything from `dist/`. Static `dist` imports in the stubs (`bin/codemie.js:9-11`) become dynamic imports made after the hand-off decision. The hand-off imports `<folder>/bin/<name>.js` in the same process only when every one of these holds:
  - `globalDir` equals its own package dir
  - its own package has no Connect marker
  - the process is not elevated
  - the folder is complete and owned by the effective user
  - `installedOver` equals the global package version

  Otherwise it runs the global copy. A name the active version does not ship runs the active `codemie` with that name, and that prints the replacement.
- **Install identity**: a single module (e.g. `src/utils/install-identity.ts`: `stableEntry()`, `codeRoot()`, `activeVersion()`) answers "which CodeMie is this". The hand-off sets its value in-process before `import()`, never through an env var that hooks and agents would inherit. An entry that finds the value already set skips the pointer (re-entry guard). An entry run directly falls back to its own file. These callers move to it:
  - `cliEntryScript` (`hook-runtime.ts:14-16`)
  - `ownInstallDir` (`analytics-delivery-lines.ts:132-149`)
  - `getCurrentCliVersion` and `isCodemieConnectInstall` (`cli-updater.ts:47-76`)
  - `findOlderCliOnPath` and `verifyActiveCli`, which now compare against the active version (`connect-orchestrator.ts:747-752`, `active-cli.ts`)
  - `daemonEntry`, which now starts the daemon through the stable entry (`daemon-process.ts:20-22`)
  - Orca `PACKAGE_ROOT` (`orca-plugin/bundled.ts:6`)
  - `hook-command.ts:90-102` and `generators.ts:97-104`, which stop relying on `argv[1]`
- **Installer** (one module shared by every path):
  1. Take the update lock. Sweep staging folders whose owner is dead. Run with cwd `~/.codemie/versions`, so a project `.npmrc` cannot affect the install.
  2. Run `npm install --prefix <unique staging folder inside ~/.codemie/versions>` with lifecycle scripts enabled and an env flag under which `scripts/postinstall.mjs` skips its PATH and Orca steps. On Windows, both the detached installer and npm run with `windowsHide`.
  3. Check the staging tree: the version matches, the entry points exist, `keytar` loads, and the `@codemieai/codemie-opencode` platform binary resolves.
  4. Rename the staging folder to `versions/<version>`, retrying with backoff for up to 60 s (antivirus locks). If the target already exists, reuse it when it is complete and at the target version; otherwise move it aside and remove it when nothing holds it.
  5. Write the pointer, then run the Orca sync from `versions/<v>`. An Orca failure does not roll back the install.
  6. Prune, best effort: a failure is only logged. Pruning goes by install order, never by semver, and never touches the active folder, the previous folder, or any folder held by a live process. Every process started through the hand-off leaves a lease (`versions/<v>/.leases/<pid>`) and pruning checks that the PID is alive. It also checks the version in the daemon state.

  Any failure before step 5 deletes the staging folder and leaves the pointer alone, so a kill at any step changes nothing that is in use. The install limit goes up to 15 min.
- **Automatic path** (`bin/codemie.js:96-108`): when a check is due and finds a newer version, the command starts a detached installer process and goes on immediately on the current version. The wait-and-relaunch step is removed. `consumeRelaunchMarker` stays for one release, because the update into this release still relaunches.
- **Manual paths**: `codemie self-update`, the "update available" prompt and `codemie update` for the built-in agent (`src/cli/commands/update.ts:261`) run the same installer in the foreground with progress.
- **Lock**: one lock for all installs (the existing `.update-lock`). It records an owner token and PID, and its mtime is refreshed on a heartbeat. It counts as stale only when the holder's PID is dead or the heartbeat is several intervals old, never after a fixed age, and only the owner's token releases it. An automatic start that finds the lock held is skipped silently. A manual command prints that an install is in progress, waits while polling the holder's liveness, and then reports its own result.
- **Failure state**: a state file records the target version, the attempt count, when the attempt started, the last reason and the version the notice was last shown for. The installer records `{target, attempts+1, startedAt}` before it starts, so an attempt with no live holder counts as failed. While a target with attempts left is pending, or the lock is held, commands skip the registry check and start the installer from the state once the lock is free. The check time is saved only after a success or after 3 failed retries.
- **Hand-installed wins**: the global-install branch of `scripts/postinstall.mjs` deletes the pointer. The installer's `--prefix` run is not global, so it never triggers this. The `installedOver` check stays as a backstop.
- **Installs CodeMie does not own**: the installer starts only when the user could write the global package folder, which is today's precondition for an update. Admin-owned and Connect installs therefore stay on their own version.
- **Hook paths**: hook writers and the doctor/status readers always use `stableEntry()`, never a version folder. Hook files that earlier versions wrote are left as they are.
- **Doctor**: shows the failed update (AC7), and lists any active-version command that has no PATH shim, with the hint `npm install -g @codemieai/code`.

## Acceptance Criteria

- AC1: When a newer release exists and the 24 h check is due, any `codemie <command>` that checks for updates starts at once on the installed version, and the update installs in the background. (story AC1)
- AC2: After a background update finishes, the next CodeMie command runs on the new version. (story AC2)
- AC3: While an update installs, automatic or manual, Claude Code, Copilot CLI and Copilot Chat hooks in every window complete without errors, and their events reach analytics. (story AC3)
- AC4: During an install, `codemie doctor` and `codemie proxy status` do not report CodeMie or its hooks as missing or broken because of the install. (story AC4)
- AC5: After a failed or interrupted update (timeout, kill, antivirus, sleep or shutdown, npm error), CodeMie and every hook work on the previous version. No reinstall is needed. (story AC5)
- AC6: A failed update is retried on later commands without waiting 24 h, up to 3 retries, and then the 24 h check returns. One short notice, with a hint to run `codemie doctor`, is shown once per target version. (story AC6)
- AC7: `codemie doctor` shows the failed update, the target version and the reason. (story AC7)
- AC8: An install that runs past 60 s and is still making progress is not killed in a way that removes CodeMie. It either completes or leaves the previous version usable. (story AC8)
- AC9: `codemie self-update`, `codemie update` for the built-in agent and the accepted prompt install in the foreground with progress, with AC3 and AC5 holding. (story AC9)
- AC10: Only one install runs at a time. A second automatic start is skipped without delaying its command. A manual command says an install is in progress, waits for it, and then reports its result. (story AC10)
- AC11: A machine broken by an earlier interrupted update follows AC1–AC10 after one manual reinstall. (story AC11)
- AC12: Hooks that earlier versions registered keep working through this release and every later update, without re-running setup or connect. (story AC12)
- AC13: Running commands and the proxy daemon stay on the version they started with and lose no events. No command waits for an install and reruns itself. (story AC13)
- AC14: When every attempt fails, no install starts after 3 failed retries until the next 24 h check. Commands keep working, and the notice is not shown again for that target version. (story AC14)
- AC15: After the engineer runs `npm install -g @codemieai/code@<v>` by hand, including a reinstall of the version already installed globally, commands and hooks run on `<v>`, and later automatic updates start from `<v>`.

## Non-goals

- `CODEMIE_AUTO_UPDATE` and the 24 h interval keep their current meaning. (story NG1)
- Repairing machines that an earlier interrupted update already broke without a manual reinstall. (story NG2)
- Changing how release notes ("What's new") are shown. (story NG3)
- Updating third-party agents; CodeMie's own package via `codemie update` stays in scope. (story NG4)
- Re-sending hook events lost before this change ships. (story NG5)
- Update triggers other than the `codemie` launcher. (story NG6)
- Rewriting or migrating hook files that earlier versions registered: they keep pointing at the global entry.
- Changing the hand-off code through an automatic update: it changes only when the global package is reinstalled through npm.
- Creating PATH shims for commands that a newer active version adds: doctor points to the npm reinstall instead.

## Decisions

- D3: The command starts on the current version, the update installs in the background, and the next command uses it. (story D3)
- D10: One install at a time; a manual command waits for the running one. (story D10)
- D13: Up to 3 retries, then back to the 24 h check, with the notice once per target version. (story D13)
- Per-version folders under `~/.codemie/versions` behind a stable global entry point over replacing the global package in place or swapping in a staged copy — where an update installs — user
- A hand-installed global package wins over the managed version, and the pointer is dropped, over the newest version winning — which version runs after a manual `npm install -g` — user
- One install-identity module fed in-process by the hand-off over patching each caller with its own rule — which code answers "which CodeMie is this" — user, answers AR-1
- Hand-off in the same process by dynamic import over spawning a second node process — what a hook costs at startup
- A detached installer process over installing inside the command's own process — how the background install outlives the command
- Prune by install order, skipping the active and previous folders and any leased folder, over pruning by semver age — what may be deleted while processes run
- A 15 min install limit over the current 60 s — what an interrupted install now costs (nothing that is in use)
- The check time is saved after success or after the last retry, over saving it before the install — how retries are counted
- Attempts counted when they start over counting them when they fail — how a killed install counts toward the 3 retries
- Hook writers pin the stable global entry over the running version folder — what keeps hook paths valid after pruning
- A global postinstall deletes the pointer over comparing version strings alone — how a same-version reinstall is detected
- The pointer is bound to its global install (dir, no Connect marker, not elevated, owned folder) over trusting any pointer in the home folder — whose install the hand-off may override
- A heartbeat-and-PID lock over a fixed 10 min staleness — when a running install's lock may be reclaimed
- A command the active version lacks runs the active `codemie` with that name, and doctor reports missing shims, over shipping new shims through the update — how the frozen command set is handled

## Assumptions and risks

- The hand-off code (`bin/handoff.js`) is fixed at whatever version was last installed with npm. It has to stay minimal and backward compatible.
- The update into this release still uses the old in-place install (story D8).
- Unverified: `keytar` and the `@codemieai/codemie-opencode` platform binary work from a folder installed with `npm install --prefix` and then renamed, on Windows, macOS and Linux. To settle it: install, rename, load keytar and run the binary on each OS. Installer step 3 keeps it settled.
- Unverified: whether npm exports the staging prefix to postinstall, whether `sudo` keeps HOME on the target hosts, hook cold-start time before and after the hand-off, and the size of one version folder.
