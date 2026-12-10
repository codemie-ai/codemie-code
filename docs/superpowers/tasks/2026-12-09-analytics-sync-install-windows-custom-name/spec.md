# Spec: install keeps scheduler jobs it did not write

## Problem

`codemie analytics sync install --task-name X` deletes any scheduler job under the platform default
name ("CodeMie Analytics Sync" on Windows, `com.epam.codemie.analytics-sync` on macOS,
`codemie-analytics-sync` on Linux), whoever owns it. `ownedNames` always includes the default
(`src/cli/commands/analytics/sync/scheduler/index.ts:56-58`). `replaceJob` unregisters every owned
name without checking it (`install.ts:336-360`). The overwrite guard checks only the chosen name, and
it returns early when that name is the default or the saved name (`install.ts:410-418`). A plain
install therefore deletes a foreign default-named task without warning. If the install fails,
`restorePreviousInstall` re-registers each enabled owned job with the CodeMie command
(`install.ts:270-326`), so a user's task comes back as a CodeMie task. The takeover came from a prefix
model in which custom names could not collide with a user's task (#879 spec). The shipped code uses
full names as given, so that premise no longer holds and this is a bug.

## Goal

Install decides from one classification of each candidate job whether it may remove that job. It
never decides from the job's name alone. This applies on every install path: `--task-name`, a name
typed at the prompt, Enter at the prompt, and a plain install. It holds on Windows, macOS and Linux
through the shared install and scheduler logic.

## Job classification

The candidates are the chosen name, the saved `taskName` when it differs, and the platform default
when it differs. Each candidate is classified once, in the install snapshot, as one of:
- **absent:** no job has that name.
- **CLI:** the job's definition is readable and runs the CLI's scheduled sync. A job that cannot be
  read also counts as CLI when the settings record shows a previous CLI install under that name.
- **foreign:** everything else. That covers a readable definition running any other command
  (including the collector's `node collect.js`), and an unreadable definition with no settings record.

**Runs the CLI's scheduled sync** means the job's decoded argument list ends with the four tokens
`analytics`, `sync`, `run`, `--scheduled`. These are the same tokens `resolveJobCommand` writes
(`scheduler/generators.ts:94-101`), kept in one shared constant. The node path and entry path are not
compared, so a CLI job written by another Node or CLI install still counts as the CLI's. The text is
decoded per platform before matching:
- **Windows:** the task XML (`schtasks /Query /TN <name> /XML`). The `<Exec><Arguments>` string is
  decoded from the output's actual byte encoding and split on its quoting. The XML is used rather
  than the `/V` list, whose labels may be localized.
- **macOS:** the `ProgramArguments` array in the plist at `darwinPlistPath`.
- **Linux:** `ExecStart` in the unit file at `linuxServicePath`, split by systemd's quoting rules. The
  generator quotes each argument.

**Settings record:** a previous CLI install under a name means one of two things. Either the saved
`taskName` equals that name, or a valid `analytics-sync.json` exists with no `taskName`, which means
the default name. The record is only a fallback for an unreadable definition. A readable definition
that runs anything else is foreign, whatever the record says. The record cannot outrank what the job
actually runs, because it can be stale.

## Behaviour

- **Chosen name, CLI or absent:** replaced or registered silently, as today.
- **Chosen name, foreign** (including the default on a plain install or Enter at the prompt): it goes
  through the existing overwrite guard (`install.ts:420-445`). Install warns, then requires a `y` at a
  TTY prompt or `--force`. Otherwise it refuses and changes nothing.
- **Other candidate, CLI:** unregistered, then the chosen name is registered.
- **Other candidate, foreign:** left untouched, with one notice line per kept job.
- **Rollback:** re-registers only the jobs this install unregistered.

## Acceptance criteria

1. AC1: When the chosen name (from `--task-name` or the prompt) differs from the default and the
   default-named job is foreign, install does not unregister, disable or modify that job. It registers
   the chosen name and exits 0.
2. AC2: Each foreign job kept under AC1 produces one line naming it. When the definition was
   readable, the line is `Kept existing task "<name>": it is not a CodeMie CLI job.` When it was not
   readable, the line says install could not read what the task runs, and gives the per-platform
   command to remove the task by hand if it is CodeMie's.
3. AC3: A job with an unreadable or unparseable definition counts as CLI when the settings record shows
   a previous CLI install under its name, and as foreign otherwise. A readable non-CLI definition is
   never classified CLI on the settings record alone.
4. AC4: A non-chosen candidate whose definition runs the CLI's scheduled sync is unregistered, and the
   chosen name is registered.
5. AC5: When the chosen name is the default (a plain install, or Enter at the prompt) and the
   default-named job is foreign, install goes through the overwrite guard. That means the warning,
   then a TTY `y/N` prompt or `--force`, and otherwise a refusal that changes nothing.
6. AC6: Rollback after a failed register re-registers only jobs this install unregistered. A foreign
   job is never re-registered or rewritten with the CodeMie command.
7. AC7: The "standalone collector's job was taken over … folder can be deleted" message
   (`install.ts:122-128`) is printed only when install replaced a foreign default-named job after
   confirmation and the collector folder exists.
8. AC8: The behaviour is the same on win32, darwin and linux.
9. AC9: The docs describe the new rule. In `docs/ANALYTICS-SYNC.md` that means "Existing tasks"
   (`:208-221`), the reinstall line (`:223-224`, stating that a kept foreign job remains and that
   uninstall removes only the CLI's job under the saved name), and "Moving from the standalone
   collector" (`:482-490`: a custom-name install leaves the collector's job running and both deliver,
   while a default-name install asks before replacing it). `docs/COMMANDS.md` is updated where it
   repeats the rule.
10. AC10: The tests asserting the name-only takeover (`install.test.ts:610,636,678`) are updated. New
    tests cover:
    - a foreign default job, both with a flag name and with a name typed at the prompt;
    - a collector default job;
    - an unreadable definition, with and without a settings record;
    - a readable non-CLI definition that has a settings record;
    - a plain install over a foreign default job;
    - rollback with a foreign job kept;
    - one test per platform showing that a definition produced by the real generators is classified
      CLI.

## Non-goals

- Taking over the standalone collector's job without consent. On a custom-name install it keeps
  running next to the CLI job. On a default-name install it is treated like any foreign task.
- Detecting or preventing double delivery when the collector and the CLI both run.
- Changing the overwrite guard's own flow (warning, prompt, `--force`) for the chosen name.
- Changing `uninstall` or `status`, which use one resolved name (`uninstall.ts:48`, `status.ts:184`).

## Decisions

- Leave a collector job under the default name running over taking it over when a custom name is
  chosen — user
- Treat a job as the CLI's when its definition runs the CLI's scheduled sync, rather than trusting
  the settings record, because the record can be stale
- Match on the CLI arguments only, without comparing node or entry paths, so a CLI job from another
  install still counts as the CLI's
- On Windows, read the task XML rather than the verbose `/FO LIST /V` output, because the list labels
  may be localized
- A foreign default job is kept with a one-line notice rather than a prompt, `--force` or an
  error — user
- Fix all three platforms through the shared logic rather than Windows only — user
- Rollback re-registers only jobs this install removed — user
- Print the collector takeover message only when the collector's job may have been replaced, rather
  than advising the user to delete a folder that a running job still uses
- Bring default-name installs into scope rather than leave them deleting by name — user, answers AR-1
- Send a foreign job under the chosen default name through the existing overwrite guard, rather than
  keep it and abort or invent a new flow. This is the repo's established handling for a chosen name
  held by a foreign task (`install.ts:420-445`, `docs/ANALYTICS-SYNC.md:208-221`)
- Use one classification for every candidate name, the saved name included, rather than a separate
  rule for the default name
- Use the settings record as a fallback only for an unreadable definition, never against a readable
  non-CLI one — user, answers AR-2
- Match on decoded argument tokens rather than a text suffix, because systemd's per-argument quoting
  and Windows XML escaping defeat a suffix match
- A user task that itself runs `codemie analytics sync run --scheduled` counts as the CLI's job,
  rather than adding a further marker, because it is functionally that job

## Assumptions

- `schtasks /Query /TN <name> /XML` returns the definition with `<Exec><Arguments>` on Windows 10 and
  11. Checked on 2026-12-10 on English Windows with console code page 437: through a pipe the output
  is single-byte text in the console's OEM code page, with no BOM, under a header that claims UTF-16.
  The capture is kept as a test fixture
  (`scheduler/__tests__/fixtures/schtasks-query-xml.en-US.cp437.bin`, author and SID replaced). The
  command runner decodes it as UTF-8, which is exact for the ASCII arguments the classification
  matches.
- That output is not used to copy a task. On the same machine a task holding "é" was written as 0x82
  and `schtasks /Create /XML` imported it as U+201A, so a restore from it changes the task. The copy
  for a restore is exported through PowerShell's `Export-ScheduledTask` as UTF-16 text instead.
  Checked by hand on that machine with the same commands install runs: the export, written as
  UTF-16 LE with a BOM and imported with `schtasks /Create /XML`, brought the task back with "é"
  intact. The install code path itself has run only against fakes.
- Not captured: output from a second UI language, which this spec first asked for before merge. What
  still depends on it is small: the task XML's element names come from a fixed schema, the
  classification matches ASCII tokens only, and the restore no longer reads this output.
- The macOS plist at `darwinPlistPath` describes the job loaded under that label (unverified).
