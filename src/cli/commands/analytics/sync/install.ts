/**
 * Install runner for `codemie analytics sync install`.
 *
 * Fixed order (spec §Install): validate options -> platform preflight -> resolve the task name
 * and check it does not overwrite a foreign task -> resolve email -> detect the standalone collector -> test-push the git target (if configured) -> resolve
 * the job command (with `CODEMIE_HOME` when set) -> the local folder (`installLocalFolder`: its plan, or why the
 * JSON report alone is delivered) -> unregister any existing job (collector's or a previous CLI install's — same job
 * identities, see `./scheduler/generators.ts`) -> write settings -> register the job (a failure undoes the local
 * plan) -> print the summary.
 * Every side effect is injected via {@link InstallDeps} so tests run without touching the
 * real scheduler, filesystem or a terminal.
 *
 * The git test push proves push access to the configured repository BEFORE anything else is
 * touched: on failure nothing is unregistered, written or registered, and the git target's
 * working copy is removed so a bad clone never lingers. It never requests or stores a token;
 * every printed URL goes through `redactSecrets`.
 *
 * `runInstall` never throws and never calls `process.exit`; every failure path prints a
 * redacted message via `deps.print` and returns a non-zero exit code. It never reads or
 * writes the "last sent" marker (`./marker.ts`) — take-over from the standalone collector
 * keeps that marker exactly as it is, so the next run neither re-sends nor leaves a gap.
 */

import { existsSync } from 'fs';
import { rm } from 'fs/promises';

import { ConfigLoader } from '@/utils/config.js';
import { SyncGitError, SyncSchedulerRegisterError } from '@/utils/errors.js';
import { getCodemiePath } from '@/utils/paths.js';

import { deleteSyncSettings, validateInstallOptions, writeSyncSettings } from './config-store.js';
import { EMAIL_REGEX, realIdentityDeps, resolveSyncIdentity } from './identity.js';
import { restorePreviousInstall, sameClassification, snapshotPreviousInstall } from './install-previous.js';
import type { PreviousInstall, ReplaceState } from './install-previous.js';
import { errorMessage, firstReasonLine } from './redact.js';
import { readSyncSettingsRaw, restoreSyncSettingsRaw } from './settings-raw.js';
import {
  createRealSchedulerDeps,
  createScheduler,
  defaultSchedulerName,
  manualRemoveCommand,
  resolveJobCommand,
  resolveSchedulerName,
  sameSchedulerName,
  assertNameSupportedOnPlatform,
  validateSchedulerName
} from './scheduler/index.js';
import type { JobCommand, RegisterResult, SavedJobDefinition, Scheduler } from './scheduler/index.js';
import { keptJobNotice } from './scheduler/ownership.js';
import {
  installLocalFolder,
  realLocalFolderDeps,
  type LocalFolderOutcome
} from '../../shared/analytics-collection/local-install.js';
import { createGitRunner, gitHint } from './targets/git-client.js';
import { jobCommandAndLocalFolder } from './install-job-command.js';
import { printSummary } from './install-summary.js';
import { GitTarget, gitWorkingCopyPath } from './targets/git-target.js';
import type { GitSettings, InstallOptions, SyncSettings } from './types.js';

/** Every side effect `runInstall` needs, injected so tests run without a real scheduler, fs
 * or terminal. `createRealInstallDeps()` below wires the real ones. */
export interface InstallDeps {
  /** A scheduler for one job name (see `./scheduler/index.ts`). */
  schedulerFor(name: string): Scheduler;
  writeSettings(settings: SyncSettings): Promise<void>;
  deleteSettings(): Promise<boolean>;
  /** The current settings file as stored, or `null` when there is none. */
  readSettingsRaw(): Promise<string | null>;
  /** Puts back a file returned by `readSettingsRaw`. */
  restoreSettingsRaw(raw: string): Promise<void>;
  /** Config email, then `git config --global user.email` (`./identity.ts`); throws
   * `SyncIdentityMissingError` when neither resolves. */
  resolveIdentity(): Promise<string>;
  isTTY: boolean;
  /** Only called when `isTTY` is true and `resolveIdentity()` throws. */
  promptEmail(): Promise<string>;
  /** Only called when `isTTY` is true and no `--task-name` was given. `defaultName` is the
   * name an empty answer keeps. Returns the raw answer; empty means the default. */
  promptTaskName(defaultName: string): Promise<string>;
  /** Only called when `isTTY` is true, the name was typed at the prompt and a task with that
   * name already exists that this tool does not own. `true` means overwrite it. */
  confirmOverwrite(name: string): Promise<boolean>;
  saveUserEmail(email: string): Promise<void>;
  /** Whether the standalone collector's clone is still present (`~/.codemie/codemie-onboarding`). */
  collectorDirExists(): boolean;
  resolveJobCommand(): Promise<JobCommand>;
  /** Prompt-free test push of a placeholder file into the configured git target, proving
   * push access BEFORE anything is unregistered/written/registered. Only called when
   * `settings.git` is set. Real deps: `new GitTarget(git, email, createGitRunner()).testPush()`. */
  testGitPush(git: GitSettings, email: string): Promise<void>;
  /** Removes the git target's working copy; called when `testGitPush` fails, so a bad clone
   * never lingers. Real deps: `rm(gitWorkingCopyPath(), { recursive: true, force: true })`. */
  removeWorkingCopy(): Promise<void>;
  print(line: string): void;
  /** The local folder of this install: its plan run, or the lines of a JSON-report install. */
  localFolder(): Promise<LocalFolderOutcome>;
}

/**
 * Resolve the email the reports will carry: `deps.resolveIdentity()` first; if that fails and
 * a terminal is attached, prompt and persist it; otherwise return `null` so the caller fails
 * with instructions. Never writes settings or touches the scheduler.
 */
async function resolveInstallEmail(deps: InstallDeps): Promise<string | null> {
  try {
    return await deps.resolveIdentity();
  } catch {
    if (!deps.isTTY) {
      return null;
    }

    const email = await deps.promptEmail();
    await deps.saveUserEmail(email);
    return email;
  }
}

function printFailure(deps: InstallDeps, err: unknown): void {
  deps.print(`Install failed: ${errorMessage(err)}`);
}

/** Same as {@link printFailure}, plus `gitHint(err.gitCause)` naming the likely cause when
 * `err` is a `SyncGitError` (a failed test push). */
function printGitFailure(deps: InstallDeps, err: unknown): void {
  printFailure(deps, err);
  if (err instanceof SyncGitError) {
    deps.print(gitHint(err.gitCause));
  }
}

/** Validate the options and run the platform preflight; `null` (after printing why) on failure. */
async function prepareSettings(opts: InstallOptions, deps: InstallDeps): Promise<SyncSettings | null> {
  try {
    const settings = validateInstallOptions(opts);
    await deps.schedulerFor(defaultSchedulerName(process.platform)).preflight();
    return settings;
  } catch (err) {
    printFailure(deps, err);
    return null;
  }
}

/** Resolve the report email for install; `null` (after printing why) on failure. */
async function resolveEmailOrReport(deps: InstallDeps): Promise<string | null> {
  try {
    const email = await resolveInstallEmail(deps);
    if (email === null) {
      deps.print(
        'No email is configured for analytics sync, and no terminal is attached to ask for one.\n' +
          'Set one with `git config --global user.email <email>`, or run `codemie analytics sync install` ' +
          'again in a terminal to be prompted.\n' +
          'Nothing was registered.'
      );
    }
    return email;
  } catch (err) {
    printFailure(deps, err);
    return null;
  }
}

/**
 * When `settings.git` is configured, proves push access with a prompt-free test push before
 * anything else is touched (spec AC2). Returns `true` (no-op) for a webhook-only install.
 * On failure: prints the redacted message plus `gitHint(err.gitCause)` when the test push
 * threw a `SyncGitError`, removes the working copy (its own failure never masks the test
 * push's), and returns `false` — the caller stops before unregister/write/register.
 */
async function testGitTarget(deps: InstallDeps, settings: SyncSettings, email: string): Promise<boolean> {
  if (settings.git === undefined) {
    return true;
  }

  try {
    await deps.testGitPush(settings.git, email);
    return true;
  } catch (err) {
    printGitFailure(deps, err);
    await deps.removeWorkingCopy().catch(() => undefined);
    return false;
  }
}

/** A copy of the task under `name`, so a failed install can put it back; `null` when no copy
 * can be made (the definition cannot be read). Never throws. */
async function saveOverwrittenTask(deps: InstallDeps, name: string): Promise<SavedJobDefinition | null> {
  return deps.schedulerFor(name).saveDefinition().catch(() => null);
}

/**
 * Unregisters the old job `name`. When the OS refuses: a job a refused uninstall kept throws, so the install stops; any
 * other one is named with the OS's reason, except under the new name, where `register` replaces it or fails itself.
 */
async function removeOldJob(deps: InstallDeps, name: string, previous: PreviousInstall, newName: string): Promise<void> {
  const scheduler = deps.schedulerFor(name);
  const result = await scheduler.unregister();
  if (result.removed) return;
  const kept = previous.kept.includes(name);
  if (!kept && sameSchedulerName(name, newName, process.platform)) return;
  const presence = await scheduler.exists();
  if (presence === 'absent') return;
  const shown = firstReasonLine(result.reason);
  const what = presence === 'unknown' ? 'could not be removed or checked' : 'could not be removed';
  const failure = `the OS job ${name} ${what}${shown === undefined ? '' : ` (${shown})`}`;
  if (kept) {
    throw new SyncSchedulerRegisterError(`${failure}; run \`codemie analytics sync uninstall\` again`, shown);
  }
  deps.print(`Warning: ${failure} and may keep running. Remove it by hand: ${manualRemoveCommand(name, process.platform)}`);
}

/**
 * Replaces the OS job and settings with `settings`: unregisters every CLI job in `previous`,
 * writes the settings, registers the resolved name. On any failure after an old job was removed,
 * restores the previous settings and jobs ({@link restorePreviousInstall}). CodeMie's own jobs
 * are registered again; a foreign job the user confirmed overwriting is restored when its
 * definition could be saved, otherwise it is lost (the user was warned before confirming). Only
 * `previous.remove` is ever unregistered before `register`. `confirmed` is the guard's answer:
 * its copy of the foreign task predates the prompt and the test push, so a fresh one is taken
 * here and the earlier one is the fallback.
 * Over a name-only file, a kept job not removed that is still there ("could not be removed") or
 * cannot be checked ("could not be removed or checked") stops the install before the settings are
 * written; a failure after every kept job was removed deletes the file. Any other old job the OS
 * refuses to remove does not stop the install: it is named, with the command that removes it.
 */
async function replaceJob(
  deps: InstallDeps,
  settings: SyncSettings,
  previous: PreviousInstall,
  confirmed: OverwriteDecision,
  cmd: JobCommand
): Promise<RegisterResult | null> {
  for (const job of previous.foreign) {
    const notice = keptJobNotice(job.name, job.jobClass, manualRemoveCommand(job.name, process.platform));
    if (notice !== null) deps.print(notice);
  }

  const newName = resolveSchedulerName(settings, process.platform);
  const state: ReplaceState = {
    newName,
    foreignConfirmed: confirmed.foreignConfirmed,
    overwritten: confirmed.foreignConfirmed
      ? ((await saveOverwrittenTask(deps, newName)) ?? confirmed.overwritten)
      : null,
    registerStarted: false,
    keptRemoved: false
  };
  try {
    for (const name of previous.remove) await removeOldJob(deps, name, previous, newName);
    state.keptRemoved = previous.kept.length > 0;
    await deps.writeSettings(settings);
    state.registerStarted = true;
    return await deps.schedulerFor(newName).register(cmd, settings.at);
  } catch (err) {
    printFailure(deps, err);
    await restorePreviousInstall(deps, previous, cmd, state);
    return null;
  }
}

/** Where the install's task name came from: the `--task-name` flag, an answer typed at the
 * prompt, or nothing (the platform default). */
type TaskNameSource = 'flag' | 'prompt' | 'default';

interface ResolvedTaskName {
  settings: SyncSettings;
  source: TaskNameSource;
}

/** Drops `taskName` when it is the platform default, so default installs store nothing. */
function withoutDefaultName(settings: SyncSettings): SyncSettings {
  const defaultName = defaultSchedulerName(process.platform);
  if (settings.taskName === undefined || !sameSchedulerName(settings.taskName, defaultName, process.platform)) {
    return settings;
  }
  const { taskName: _default, ...rest } = settings;
  return rest;
}

/** The name to install with: `--task-name` (already in `settings`), else on a terminal the
 * prompt's answer (empty keeps the default), else the default. Throws `SyncConfigError` on an
 * invalid answer or a name this OS cannot use. */
async function resolveTaskName(opts: InstallOptions, settings: SyncSettings, deps: InstallDeps): Promise<ResolvedTaskName> {
  let resolved: ResolvedTaskName = { settings, source: opts.taskName !== undefined ? 'flag' : 'default' };

  if (opts.taskName === undefined && deps.isTTY) {
    const answer = (await deps.promptTaskName(defaultSchedulerName(process.platform))).trim();
    if (answer !== '') {
      resolved = { settings: { ...settings, taskName: validateSchedulerName(answer) }, source: 'prompt' };
    }
  }

  const normalized = withoutDefaultName(resolved.settings);
  if (normalized.taskName === undefined) {
    return { settings: normalized, source: 'default' };
  }
  assertNameSupportedOnPlatform(normalized.taskName, process.platform);
  return { settings: normalized, source: resolved.source };
}

/** The overwrite guard's answer for the chosen name. */
interface OverwriteDecision {
  /** Whether a foreign job under the chosen name was confirmed for overwrite. */
  foreignConfirmed: boolean;
  /** The copy of that job taken before the answer, or `null` when there is none. */
  overwritten: SavedJobDefinition | null;
}

/**
 * Before anything is removed: decides from what the chosen name's job runs. An absent or CLI
 * job proceeds silently. A foreign job, or one whose content cannot be read, is only replaced
 * on `--force` or after an interactive yes at a terminal (not for a `--task-name` flag). The
 * job is copied first, so a job that cannot be put back after a failed install is named in the
 * warning the user answers, not after it. Returns `null` (after printing why) when install must
 * stop with everything untouched, else the decision.
 */
async function confirmNameAvailable(
  opts: InstallOptions,
  resolved: ResolvedTaskName,
  previous: PreviousInstall,
  deps: InstallDeps
): Promise<OverwriteDecision | null> {
  if (previous.chosen === 'absent' || previous.chosen === 'cli') {
    return { foreignConfirmed: false, overwritten: null };
  }

  const name = resolveSchedulerName(resolved.settings, process.platform);
  const overwritten = await saveOverwrittenTask(deps, name);
  const warning =
    previous.chosen === 'foreign-readable' || previous.chosen === 'other-home'
      ? `The following task already exists and will be deleted and overwritten by this one: ${name}`
      : `Could not check whether a scheduler task named "${name}" already exists; if it does, it will be deleted and overwritten by this one.`;
  deps.print(warning);
  if (overwritten === null) {
    deps.print(`The task "${name}" cannot be restored if the install fails.`);
  }

  if (opts.force === true) {
    return { foreignConfirmed: true, overwritten };
  }

  if (resolved.source !== 'flag' && deps.isTTY) {
    if (await deps.confirmOverwrite(name)) {
      return { foreignConfirmed: true, overwritten };
    }
    deps.print(`Install cancelled. The task "${name}" was not changed. Nothing was changed.`);
    return null;
  }

  deps.print('Re-run with --force to overwrite it.');
  deps.print('Nothing was changed.');
  return null;
}

/** Undoes the local folder's plan for an install that registers no job, and names what was already given back. */
async function undoLocalFolder(deps: InstallDeps, local: Exclude<LocalFolderOutcome, { kind: 'failed' }>): Promise<void> {
  if (local.kind === 'local') await local.undo().catch((err: unknown) => printFailure(deps, err));
  if (local.givenBack) deps.print(local.givenBack);
}

export async function runInstall(opts: InstallOptions, deps: InstallDeps): Promise<number> {
  const validated = await prepareSettings(opts, deps);
  if (validated === null) {
    return 1;
  }

  let settings: SyncSettings;
  let previous: PreviousInstall;
  let confirmed: OverwriteDecision;
  try {
    const resolved = await resolveTaskName(opts, validated, deps);
    previous = await snapshotPreviousInstall(deps, resolveSchedulerName(resolved.settings, process.platform));
    const guard = await confirmNameAvailable(opts, resolved, previous, deps);
    if (guard === null) {
      return 1;
    }
    confirmed = guard;
    settings = resolved.settings;
  } catch (err) {
    printFailure(deps, err);
    return 1;
  }

  const email = await resolveEmailOrReport(deps);
  if (email === null) {
    return 1;
  }

  const collectorReplaced =
    deps.collectorDirExists() &&
    confirmed.foreignConfirmed &&
    sameSchedulerName(resolveSchedulerName(settings, process.platform), defaultSchedulerName(process.platform), process.platform);

  if (!(await testGitTarget(deps, settings, email))) {
    return 1;
  }

  const prepared = await jobCommandAndLocalFolder(deps, printFailure);
  if (prepared === null) {
    return 1;
  }
  const { cmd, local } = prepared;

  // The first snapshot predates the prompts and the test push; act only on what is still true.
  const current = await snapshotPreviousInstall(deps, resolveSchedulerName(settings, process.platform));
  if (!sameClassification(previous, current)) {
    deps.print('The scheduler task changed while installing. Nothing was changed. Re-run the install.');
    await undoLocalFolder(deps, local);
    return 1;
  }

  const registerResult = await replaceJob(deps, settings, current, confirmed, cmd);
  if (registerResult === null) {
    await undoLocalFolder(deps, local);
    return 1;
  }

  printSummary(deps, settings, email, collectorReplaced, registerResult, local.summary);
  return local.kind === 'json' && local.exitCode === 1 ? 1 : 0;
}

/** Real dependencies for `runInstall`: the real scheduler, settings store, identity
 * resolution, an inquirer email prompt, `ConfigLoader.saveUserEmail`, the real collector-dir
 * check and job command, and `console.log`. */
export function createRealInstallDeps(): InstallDeps {
  return {
    schedulerFor: (name: string) => createScheduler(createRealSchedulerDeps(), name),
    writeSettings: (settings: SyncSettings) => writeSyncSettings(settings),
    deleteSettings: () => deleteSyncSettings(),
    readSettingsRaw: () => readSyncSettingsRaw(),
    restoreSettingsRaw: (raw: string) => restoreSyncSettingsRaw(raw),
    resolveIdentity: () => resolveSyncIdentity(realIdentityDeps),
    isTTY: Boolean(process.stdin.isTTY),
    promptEmail: async (): Promise<string> => {
      const inquirer = (await import('inquirer')).default;
      const { email } = await inquirer.prompt<{ email: string }>([
        {
          type: 'input',
          name: 'email',
          message: 'Enter the email address your analytics reports will carry:',
          validate: (value: string) => EMAIL_REGEX.test(value.trim()) || 'Please enter a valid email address'
        }
      ]);
      return email.trim();
    },
    promptTaskName: async (defaultName: string): Promise<string> => {
      const inquirer = (await import('inquirer')).default;
      const { taskName } = await inquirer.prompt<{ taskName: string }>([
        {
          type: 'input',
          name: 'taskName',
          message: `Scheduler task name (Enter for default "${defaultName}"):`,
          validate: (value: string) => {
            if (value.trim() === '') return true;
            try {
              assertNameSupportedOnPlatform(validateSchedulerName(value.trim()), process.platform);
              return true;
            } catch (err) {
              return errorMessage(err);
            }
          }
        }
      ]);
      return taskName.trim();
    },
    confirmOverwrite: async (name: string): Promise<boolean> => {
      const inquirer = (await import('inquirer')).default;
      const { overwrite } = await inquirer.prompt<{ overwrite: boolean }>([
        {
          type: 'confirm',
          name: 'overwrite',
          message: `A task named "${name}" already exists and will be deleted and overwritten. Continue?`,
          default: false
        }
      ]);
      return overwrite;
    },
    saveUserEmail: (email: string) => ConfigLoader.saveUserEmail(email),
    collectorDirExists: () => existsSync(getCodemiePath('codemie-onboarding')),
    resolveJobCommand,
    testGitPush: (git: GitSettings, email: string) => new GitTarget(git, email, createGitRunner()).testPush(),
    removeWorkingCopy: () => rm(gitWorkingCopyPath(), { recursive: true, force: true }),
    print: (line: string): void => {
      console.log(line);
    },
    localFolder: () => installLocalFolder(realLocalFolderDeps((line) => console.log(line)))
  };
}
