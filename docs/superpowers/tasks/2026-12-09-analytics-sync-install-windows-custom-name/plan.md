# Plan: install keeps scheduler jobs it did not write

**Goal:** `codemie analytics sync install` classifies every candidate job (chosen, saved, default) once, as absent, CLI or foreign, from what the job runs. It removes only CLI jobs, sends a foreign chosen name through the overwrite guard, and keeps other foreign jobs with a notice. See `spec.md`.

**Architecture:** pure per-platform definition parsers sit next to the generators they invert (`scheduler/generators.ts`). One new `Scheduler.readJobArgs()` method is the only reader. `install.ts` classifies in `snapshotPreviousInstall`. After that, the guard, the unregister loop, rollback and the summary only read the snapshot and never re-check ownership.

**Paths** are relative to `src/cli/commands/analytics/sync/` unless they start with `src/` or `docs/`. Commit per task using the repository's existing convention.

---

### T1: scheduled-run constant, definition parsers and matcher

Test-first: yes. In `scheduler/__tests__/generators.test.ts` (or the existing generators test file), the output of `launchdPlist`, `systemdUnits(...).service` and `taskSchedulerXml` for a `JobCommand` whose node and entry paths contain spaces, quotes, `%`, `$`, `\` and `&` parses back to exactly `[node, entry, ...SCHEDULED_RUN_ARGS]`. `runsScheduledSync` is true for that list and false for `[node, 'collect.js']`. `decodeSchedulerOutput` returns the same XML from a UTF-8 buffer, from a UTF-16LE buffer with a BOM, and from one without a BOM. None of these exist yet, so the tests fail.

- Export `SCHEDULED_RUN_ARGS = ['analytics','sync','run','--scheduled'] as const`. Add a comment saying installed jobs are matched against it, so changing it orphans older jobs. `resolveJobCommand` (`generators.ts:94-101`) uses it.
- Add the pure exports `parsePlistProgramArguments(xml)`, `parseSystemdExecStart(unitText)` and `parseTaskXmlArguments(xml)`. Each returns `string[] | null`, and `null` means unparseable.
  - plist: read the `<string>`s of the `ProgramArguments` array and decode the XML entities.
  - systemd: take the `ExecStart=` value and split it by systemd's rules (double quotes, `\\`, `\"`, `%%`, `$$`). This inverts `systemdQuote` (`:132-139`).
  - Task XML: take `<Command>` plus `<Arguments>`, XML-decode both, then split `<Arguments>` by MSVCRT rules. This inverts `windowsQuote` (`:144-150`).
- Add `runsScheduledSync(args)`: true when the last four tokens equal `SCHEDULED_RUN_ARGS`. It never compares node or entry.
- Add `decodeSchedulerOutput(bytes: Buffer): string`. A `FF FE` BOM, or NULs at odd byte offsets, decodes as UTF-16LE. Anything else decodes as UTF-8. Strip a leading BOM.
- Re-export the new symbols from `scheduler/index.ts:30`.

### T2: raw stdout bytes from `exec`

Test-first: yes. In `src/utils/__tests__/exec.test.ts`, `exec(process.execPath, ['-e', 'process.stdout.write(Buffer.from([0xff,0xfe,0x41,0x00]))'], { rawStdout: true })` returns a `stdoutBytes` equal to those four bytes. Without the option, `stdoutBytes` is `undefined`.

- `src/utils/exec.ts:11-29`: add `rawStdout?: boolean` to `ExecOptions`.
- `src/utils/exec.ts:55-60`: add an optional `stdoutBytes?: Buffer` to `ExecResult`.
- `src/utils/exec.ts:143-145`: when `rawStdout` is set, also collect the chunks as Buffers and `Buffer.concat` them into the result. The string `stdout` is unchanged, and no other caller is affected.

### T3: `Scheduler.readJobArgs()`

Test-first: yes. In `scheduler/__tests__/scheduler.test.ts`, with fake deps on each platform, `createScheduler(deps, name).readJobArgs()` returns `[node, entry, ...SCHEDULED_RUN_ARGS]` from the following, each produced by the real generators:
- darwin: a plist that `fs.readFile` returns at `darwinPlistPath`;
- linux: a service file that `fs.readFile` returns at `linuxServicePath`;
- win32: the output of `exec('schtasks', ['/Query','/TN',name,'/XML'], {rawStdout:true})`, as UTF-16LE bytes.

It returns `null` when the read throws, the exec exits non-zero, or the content does not parse. The method does not exist yet, so the tests fail.

- `scheduler/index.ts:63-69`: add `readFile(path: string): Promise<string>` (UTF-8) to `SchedulerFs`, and wire it in `createRealSchedulerDeps` (`:448+`).
- `scheduler/index.ts:97-104`: add `readJobArgs(): Promise<string[] | null>`, documented as never throwing.
  - darwin and linux: read the file and parse it with the T1 parsers.
  - win32: run `/Query /TN <name> /XML` with `rawStdout`, pass the bytes through `decodeSchedulerOutput`, then `parseTaskXmlArguments`. This never uses the `/V` list.
  - Wire it in `createScheduler` (`:423-431`).
- Add `manualRemoveCommand(name, platform): string`, the per-platform command for removing a task by hand:
  - win32: `schtasks /Delete /TN "<name>" /F`
  - darwin: `launchctl bootout gui/$(id -u)/<name>`, plus removing the plist
  - linux: `systemctl --user disable --now <name>.timer`, plus removing both unit files
- Add `readJobArgs: vi.fn(async () => null)` to the scheduler fakes so they still typecheck: `__tests__/install.test.ts:16-25`, `__tests__/status.test.ts:30-37` and `__tests__/uninstall.test.ts:8-15`. `uninstall` and `status` code is not touched.

### T4: classify candidates once in the snapshot; replace and roll back from it

Test-first: yes. Update `__tests__/install.test.ts` and add these cases. Each fails against the name-only code:
- `:610`: a CLI-classified old name and default unregister, then the custom name registers.
- `:636`: rollback re-registers only the CLI jobs that were unregistered.
- `:678`: with an invalid saved name, the candidates are `[CUSTOM, DEFAULT]`, but DEFAULT is kept because it is foreign.
- New: a flag-name install over a foreign default (readable, `[node,'other.exe']`). It produces no `unregister:DEFAULT` and exits 0. The same holds for a name typed at the prompt.
- New: a collector default (`[node,'collect.js']`) is kept.
- New: an unreadable default with a no-`taskName` settings record is unregistered. Without the record it is kept.
- New: a readable non-CLI job under the saved name is not classified CLI.
- New: rollback after a register failure, with a foreign default kept, never calls `register` on DEFAULT.

Steps:
- `scheduler/index.ts:55-58`: replace `ownedNames` with `candidateNames(chosen, saved, platform)`. It returns `[chosen, saved?, default]`, de-duplicated with `sameSchedulerName`. Its only consumer is `install.ts:250`.
- `install.ts`, beside `previousTaskName` (`:238-245`): add `recordedCliName(settingsRaw, platform)`. It returns the saved `taskName`. When the file is a JSON object with a `webhookUrl` or `git.repoUrl` and no `taskName`, it returns the default name. Otherwise it returns `undefined`.
- Add a pure `classifyJob(presence, args, hasRecord)` that returns one of:
  - `'absent'`, when presence is `absent`;
  - `'cli'`, when `args` is non-null and `runsScheduledSync(args)` is true;
  - `'cli'`, when `args` is null and `hasRecord` is true;
  - `'foreign-readable'`, when `args` is non-null and does not run the scheduled sync;
  - `'foreign-unreadable'`, when `args` is null and there is no record.

  A readable non-CLI `args` never becomes `'cli'`, whatever the record says.
- `install.ts:228-259`: `snapshotPreviousInstall(deps, chosenName)` classifies each candidate once, using `exists()` → `readJobArgs()` with soft catches. It returns:
  - `settingsRaw`;
  - `chosen` (the classification);
  - `remove`: the CLI candidates, chosen included;
  - `jobs`: the `remove` entries whose `query()` is `enabled`;
  - `kept`: the non-chosen foreign candidates, each with its readable flag.

  Drop the `names` field. Rename the `PreviousInstall` doc comments from "owned" to "candidates".
- `runInstall` (`:448-484`): take the snapshot right after `resolveTaskName`, and pass it to `confirmNameAvailable` (T5) and `replaceJob`. `replaceJob` (`:333-356`) stops calling `snapshotPreviousInstall` itself, and its loop unregisters `previous.remove` only. `restorePreviousInstall` (`:277-324`) is unchanged apart from reading `previous.jobs`. Update its doc comment.

### T5: guard from the classification; kept-job notices; collector message

Test-first: yes. New `install.test.ts` cases, each failing before this task:
- A plain non-TTY install over a foreign default prints the warning and "Re-run with --force". It exits 1 with no unregister or register.
- With `--force` it registers DEFAULT.
- At a TTY with Enter at the prompt, `confirmOverwrite` is called, and `false` cancels.
- A kept readable foreign default prints exactly `Kept existing task "<DEFAULT>": it is not a CodeMie CLI job.`
- A kept unreadable foreign default prints the could-not-read line with `manualRemoveCommand`.
- The collector takeover text (`:279` test) is printed only after a confirmed replace of a foreign default while `collectorDirExists` is true. It is not printed when the default was kept or was CLI.

Steps:
- `confirmNameAvailable` (`install.ts:405-446`) decides from `snapshot.chosen`, not from `name === undefined`, the saved-name skip or `exists()`.
  - `absent` or `cli`: proceed silently.
  - `foreign-readable`: show the existing "already exists" warning.
  - `foreign-unreadable`: show the existing "could not check" warning.
  - Both foreign cases then follow the existing `--force`/refuse flow. The guard uses the chosen name, `resolveSchedulerName(settings)`, so the default is covered too.
  - The prompt condition widens from `source === 'prompt'` to `source !== 'flag'`, with `isTTY`. AC5 requires a TTY y/N prompt for Enter at the prompt. A `--task-name` flag still needs `--force`.
  - Return whether a foreign chosen job was confirmed.
- In `replaceJob`, before unregistering, print one AC2 line per `snapshot.kept` entry:
  - readable: `Kept existing task "<name>": it is not a CodeMie CLI job.`
  - unreadable: `Kept existing task "<name>": could not read what it runs. If it is CodeMie's, remove it by hand: <manualRemoveCommand>`
- `printSummary` (`:94-135`) gets `collectorReplaced`, defined as `collectorDirExists() && chosen is the default && snapshot.chosen is foreign && confirmed`, in place of `collectorPresent` (`runInstall:471,482`).

### T6: docs

Test-first: no. This is a docs-only change.

Edit these sections of `docs/ANALYTICS-SYNC.md`:
- "Existing tasks" (`:208-221`): ownership is decided by what the job runs. A foreign job under the chosen name, the default included, goes through the warning plus `--force` or the prompt. Other foreign jobs are kept with a notice.
- The reinstall line (`:223-224`): a kept foreign job remains, and uninstall removes only the CLI's job under the saved name.
- "Moving from the standalone collector" (`:482-490`): a custom-name install leaves the collector's job running, and both jobs deliver. A default-name install asks before replacing it.

Then update `docs/COMMANDS.md` wherever it repeats the old default-takeover rule.

---

## Negative-constraint pass

- "Never decides from the job's name alone": T4 `classifyJob` and T5 guard. `ownedNames` is removed.
- "Node path and entry path are not compared": T1 `runsScheduledSync`.
- "XML rather than the `/V` list": T3 win32 reader.
- "Record cannot outrank a readable definition" (AC3): T4 `classifyJob`, plus a test.
- "Foreign job never re-registered or rewritten with the CodeMie command" (AC6): T4. `jobs` holds only CLI candidates. A confirmed foreign chosen job is overwritten by `register`, never restored.
- Non-goal "taking over the collector's job without consent": `collect.js` is foreign (T1, T4). It is replaced only through the T5 guard.
- Non-goal "detecting double delivery": no task adds detection.
- Non-goal "changing the guard's own flow": the warnings, `--force` and refusal are unchanged. The only change is that the prompt also covers Enter at the TTY prompt, which AC5 requires (T5).
- Non-goal "changing uninstall/status": only their test fakes gain `readJobArgs`, in T3. Their code is not touched.

## Open item outside the plan

The spec's assumption that a raw `schtasks /Query /TN <name> /XML` capture from English and non-English Windows should become a fixture is a manual capture. T1 and T3 use generator-produced UTF-16LE bytes until a real capture replaces them.
