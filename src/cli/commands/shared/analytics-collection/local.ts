/**
 * The collection of a machine in the local mode: no CodeMie backend; hooks spool through the local proxy daemon,
 * which moves every finished session into `~/.codemie/analytics/sessions`, and the daily sync delivers the OTLP files
 * of that folder beside the JSON report every machine delivers.
 */
import { existsSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { resolve } from 'node:path';
import chalk from 'chalk';
import { ConfigurationError } from '@/utils/errors.js';
import { isNonInteractiveEnvironment } from '@/utils/interactive.js';
import { logger } from '@/utils/logger.js';
import { sanitizeLogArgs } from '@/utils/security.js';
import { codemieHomeOverride, getCodemieHome, isSamePath } from '@/utils/paths.js';
import { excludedSessionsRoot } from '@/providers/plugins/sso/proxy/plugins/otlp-spool/analytics-exclusion-mark.js';
import { resolveMarkers, sweepToFolder } from '@/providers/plugins/sso/proxy/plugins/otlp-spool/analytics-folder.js';
import { localSpoolRoot } from '@/providers/plugins/sso/proxy/plugins/otlp-spool/analytics-folder-paths.js';
import { spoolBaseRoot, useSpoolRoot } from '@/providers/plugins/sso/proxy/plugins/otlp-spool/spool-paths.js';
import {
  getSyncSettingsPath,
  loadSyncSettings,
  readSyncSettingsRaw,
  restoreSyncSettingsRaw,
  writeSyncSettings,
} from '../../analytics/sync/config-store.js';
import { includeExternalFor } from '../../analytics/sync/policy.js';
import { defaultSchedulerName, resolveSchedulerName, sameSchedulerName } from '../../analytics/sync/scheduler/index.js';
import { createRealStatusDeps } from '../../analytics/sync/status.js';
import type { SyncSettings } from '../../analytics/sync/types.js';
import { MEMBER_LABELS } from '../../proxy/analytics-clients.js';
import { renderSessionLines } from '../../proxy/session-lines.js';
import { DEFAULT_DAEMON_PORT } from '../../proxy/connect-orchestrator.js';
import { isDaemonAlive, readState, stopDaemon, type DaemonState } from '../../proxy/daemon-manager.js';
import { DAEMON_LOCK_COMMAND_BUDGET_MS, withDaemonLock } from '../../proxy/daemon-lock.js';
import { ensureLocalOtlpProxy, restartLocalDaemon, startLocalDaemon } from '../../proxy/local-daemon.js';
import { parsePortOption } from '../../proxy/start.js';
import { NO_CONNECT_LEAVE } from './backend.js';
import { FolderReportSource } from './export-source.js';
import { jobPaths, localDoctorPlan, localSessionReport, missingJobPathRow, missingJobPaths } from './local-doctor.js';
import { LOCAL_CLIENTS, localInstallPlan, localModeText, type LocalClient } from './local-install.js';
import { LocalPolicy } from './local-policy.js';
import type { AnalyticsCollection, ConnectLeave, FoundSyncJob, StatusContext, UninstallPlan } from './types.js';

/**
 * The status lines, built when printed (the folder's path follows `CODEMIE_HOME`): the mode, the sync email, then one
 * line per missing Node or CLI of the job (`jobPaths`), then the local session lines. Never throws: no sync email leaves out its line, a failure to
 * read the job leaves out the path lines; neither leaves out the other.
 */
async function statusLines({ job, settings, resolveIdentity }: StatusContext): Promise<string[]> {
  const mode = `Mode: ${localModeText()}`;
  let email: string[] = [];
  try {
    email = [`  Sync email:            ${await resolveIdentity()}`];
  } catch (error) {
    logger.debug('[local] no sync email for the status', ...sanitizeLogArgs({ err: error instanceof Error ? error.message : String(error) }));
  }
  const sessions = renderSessionLines(await localSessionReport(new Date()), { doctor: false }).map((line) => `  ${line}`);
  try {
    const missing = missingJobPaths(await jobPaths(job, settings)).map(missingJobPathRow);
    return [mode, ...email, ...missing.map((row) => `  ${row.message} — ${row.hint}`), ...sessions];
  } catch (error) {
    logger.debug(
      '[local] the scheduled job not read for the status',
      ...sanitizeLogArgs({ err: error instanceof Error ? error.message : String(error) })
    );
    return [mode, ...email, ...sessions];
  }
}

/**
 * Whether a found sync job is of this home: its `CODEMIE_HOME` is the folder this run uses; with none, when this run
 * has no home override, or under the platform's default name (what an install with no environment under an
 * override left there).
 */
function isOfThisHome(job: FoundSyncJob): boolean {
  const jobHome = job.command.env.CODEMIE_HOME;
  if (jobHome !== undefined) return isSamePath(resolve(jobHome), resolve(getCodemieHome()));
  if (codemieHomeOverride() === undefined) return true;
  return sameSchedulerName(job.name, defaultSchedulerName(process.platform), process.platform);
}

/**
 * The local uninstall: loaded settings ask for the saved or default job name alone; lost settings ask for the sync
 * jobs of this home the search finds. A line per name asked, then the settings line when the file was removed.
 */
const localUninstallPlan: UninstallPlan = {
  async jobNames(settings, find) {
    if (settings !== null) return [{ name: resolveSchedulerName(settings, process.platform), seen: false }];
    return (await find()).filter(isOfThisHome).map(({ name }) => ({ name, seen: true }));
  },
  summary({ asked, jobs, settings }) {
    const lines = asked.length === 0
      ? ['  No OS job of analytics sync was found.']
      : asked.map(({ name, seen }) => {
        if (jobs.includes(name)) return `  The OS job ${name} was removed.`;
        return seen ? `  The OS job ${name} could not be removed.` : `  No OS job named ${name} was found.`;
      });
    return settings ? [...lines, '  The sync settings were removed.'] : lines;
  },
};

/** The refusal of a command on a local machine. */
function refusal(): ConfigurationError {
  return new ConfigurationError(
    'This machine runs the local analytics mode of `codemie analytics sync`. Run `codemie analytics sync uninstall` first.'
  );
}

/** The sync settings, read again: whether the local mode is still installed. */
async function installed(): Promise<boolean> {
  return (await loadSyncSettings())?.local === true;
}

/**
 * Whether this machine holds a trace the local mode alone makes: a daemon state that says `local` (its daemon alive or
 * not), the local spool, or the exclusion marks. The analytics folder is none: it stays after an uninstall.
 */
export async function hasLocalModeTrace(): Promise<boolean> {
  return (await readState())?.mode === 'local' || existsSync(localSpoolRoot()) || existsSync(excludedSessionsRoot());
}

function printRunning(state: DaemonState): void {
  console.log(`The local analytics proxy is running on ${state.url}.`);
}

/**
 * The final move of a leave: every session of the local spool into the analytics folder, whatever its grace (moves
 * left half-done finished first, an excluded session and one with no hook event dropped, as at every sweep). Throws a
 * `ConfigurationError` naming the sessions when one could not be moved, or when the sweep did not run: the spool is
 * then left as it is, so no gathered session is lost with it.
 */
async function moveSpoolToFolder(): Promise<void> {
  // This process names no spool of its own (the daemon does): the sweep reads the local one for this call alone.
  const previous = spoolBaseRoot();
  useSpoolRoot(localSpoolRoot());
  let swept: Awaited<ReturnType<typeof sweepToFolder>>;
  try {
    swept = await sweepToFolder({ ignoreGrace: true });
  } finally {
    useSpoolRoot(previous);
  }
  if (swept.ran && swept.failed.length === 0) return;
  const which = swept.ran ? ` (${swept.failed.join(', ')})` : '';
  throw new ConfigurationError(
    `Sessions of the local spool could not be moved into the analytics folder${which}. Nothing was removed and ` +
      'this machine stays in the local analytics mode. Run the command again; `codemie analytics sync status` shows the mode.'
  );
}

/**
 * The local daemon stopped and its state cleared, whether it is alive or not, so no sweep of its runs on. Answers
 * whether a live local daemon was stopped: the state of one that is not alive counts for nothing.
 */
async function stopLocalDaemon(): Promise<boolean> {
  const state = await readState();
  if (state?.mode !== 'local') return false;
  // A daemon that is not alive leaves only its state, which `stopDaemon` clears; it takes nothing away.
  const alive = await isDaemonAlive(state);
  await stopDaemon();
  return alive;
}

/**
 * The part of the uninstall's removal held under the daemon lock, before the caller's own step: the local daemon
 * stopped (`stopLocalDaemon`), the half-done moves undone, then the spool removed. Answers whether it took anything
 * away: a live local daemon or the spool.
 */
async function releaseLocalSpool(): Promise<boolean> {
  let tookAway = await stopLocalDaemon();
  await resolveMarkers();
  if (existsSync(localSpoolRoot())) tookAway = true;
  await rm(localSpoolRoot(), { recursive: true, force: true });
  return tookAway;
}

/**
 * The teardown of `sync uninstall`: each client holding any of CodeMie's own entries is cleared first — a client with
 * none of them is not touched; then, in one hold of the daemon lock, the local daemon stopped, half-done moves undone
 * and the local spool removed (`releaseLocalSpool`), the uninstall's own removal, so no hook sees a stopped daemon
 * while `local` is still set, and the exclusion marks last, so a failed step before them leaves no excluded session to
 * be gathered again. A failure to remove the marks is logged: by then the job and the settings are gone. The analytics
 * folder stays. Answers whether it took anything away: a client's entries, a live local daemon, the local spool or the
 * marks.
 */
async function teardown(removeInstall: () => Promise<void>): Promise<boolean> {
  let tookAway = false;
  for (const client of LOCAL_CLIENTS) {
    if (await client.hasEntries()) {
      await client.remove();
      tookAway = true;
    }
  }
  await withDaemonLock(DAEMON_LOCK_COMMAND_BUDGET_MS, async () => {
    if (await releaseLocalSpool()) tookAway = true;
    await removeInstall();
    if (existsSync(excludedSessionsRoot())) tookAway = true;
    await rm(excludedSessionsRoot(), { recursive: true, force: true }).catch((error: unknown) =>
      logger.warn(
        '[local] exclusion marks not removed',
        ...sanitizeLogArgs({ path: excludedSessionsRoot(), err: error instanceof Error ? error.message : String(error) })
      )
    );
  });
  return tookAway;
}

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** Whether CodeMie's own entries of `client` are in place; a check that fails counts as yes (the removal is tried). */
async function holdsEntries(client: LocalClient): Promise<boolean> {
  try {
    return await client.hasEntries();
  } catch (error) {
    logger.debug(`[local] entries of ${client.name} not read`, ...sanitizeLogArgs({ err: errorText(error) }));
    return true;
  }
}

/**
 * The question of a connect: with `--yes` no question (its one line is printed by `finish`, once the replacement is
 * done); with no interactive terminal a stop; else what the project connection changes — it replaces the local folder,
 * the sessions already gathered are still delivered by the daily job, the clients whose local entries go (`removed`) —
 * and a Confirm / Decline list. Answers whether to go on.
 */
async function confirmLeave(removed: readonly LocalClient[], yes: boolean): Promise<boolean> {
  if (yes) return true;
  if (isNonInteractiveEnvironment()) {
    throw new ConfigurationError(
      'Replacing the local analytics folder with a project connection needs confirmation, but no interactive ' +
        'terminal is available. Nothing was changed. Run the same command with --yes to confirm it.'
    );
  }
  console.log(chalk.cyan('This machine gathers its analytics into the local folder; the project connection replaces it.'));
  console.log('  Sessions already gathered are still delivered by the daily job of `codemie analytics sync`.');
  if (removed.length > 0) {
    console.log(`  CodeMie's local analytics entries are removed from: ${removed.map((client) => MEMBER_LABELS[client.member]).join(', ')}.`);
  }
  const { confirmReplace } = await import('../../proxy/connect-destination.js');
  if (await confirmReplace('Replace the local analytics folder?')) return true;
  console.log(chalk.yellow('The local analytics folder was not replaced.'));
  return false;
}

/**
 * The settings of `raw` with the local mode off: every key the file holds kept, the ones the loader does not model
 * too, `local` dropped, and `localSwitchTried` set so no scheduled run switches the machine back.
 */
async function withoutLocal(raw: string): Promise<SyncSettings> {
  const { storedKeys } = await import('./local-switch.js');
  const kept = storedKeys(raw);
  delete kept.local;
  return { ...kept, localSwitchTried: true } as SyncSettings;
}

/**
 * The undo of a leave whose connect wired nothing: the settings text read before the leave written back, and one line
 * that says the machine stays local. The spool, the exclusion marks and the clients' local entries were never taken
 * away; the local daemon the leave stopped is started again by the next hook event. A failed write is printed, naming
 * the file. Never throws.
 */
async function restoreSettings(raw: string | null): Promise<void> {
  if (raw === null) return;
  try {
    await restoreSyncSettingsRaw(raw);
    console.log(chalk.yellow('Nothing was connected: this machine stays in the local analytics mode.'));
  } catch (error) {
    console.error(chalk.yellow(
      `The sync settings at ${getSyncSettingsPath()} could not be put back (${errorText(error)}). ` +
        'Run `codemie analytics sync install` to turn the local analytics mode on again.'
    ));
  }
}

/**
 * What a leave removes for good once the connect wired a client: the local spool, whose sessions the final move put
 * into the analytics folder, and the exclusion marks. A failure is printed and the rest goes on. Never throws.
 */
async function removeLocalLeftovers(): Promise<void> {
  for (const path of [localSpoolRoot(), excludedSessionsRoot()]) {
    try {
      await rm(path, { recursive: true, force: true });
    } catch (error) {
      console.log(chalk.yellow(`The local analytics mode's ${path} was not removed: ${errorText(error)}`));
    }
  }
}

/** The local entries of `clients` removed where they are in place; a failure is printed and the rest go on. Never throws. */
async function removeLocalEntries(clients: readonly LocalClient[]): Promise<void> {
  for (const client of clients) {
    try {
      if (await client.hasEntries()) await client.remove();
    } catch (error) {
      console.log(chalk.yellow(`CodeMie's local analytics entries were not removed from ${MEMBER_LABELS[client.member]}: ${errorText(error)}`));
    }
  }
}

/**
 * The local mode's part before `proxy connect`: a form with no target leaves nothing (connect lists its targets and
 * stops). Else the question (`confirmLeave`), `null` on Decline with nothing changed; then, in one hold of the daemon
 * lock, the settings text read, the local daemon stopped, the final move of the spool (`moveSpoolToFolder`, which
 * stops the leave when a session could not be moved), and last the settings written without `local`: a hook that
 * fires after the write finds no local mode and brings no local daemon back, and none fires before it with the daemon
 * gone, for a hook's launcher waits for the lock. Nothing is removed there: connect's own questions and checks come
 * after, and until a client is wired the leave is undone by `restore` (the settings text written back; the spool, the
 * exclusion marks and the clients' entries are still in place). `finish` removes the spool and the exclusion marks,
 * and the local entries of every local client the connect did not wire — one its form named and then declined, skipped
 * or failed to write included — and, with `--yes`, prints its one line.
 */
async function beforeConnect({ targets, yes }: { targets: readonly string[]; yes: boolean }): Promise<ConnectLeave | null> {
  if (targets.length === 0) return NO_CONNECT_LEAVE;
  const outside = LOCAL_CLIENTS.filter((client) => !targets.includes(client.member));
  const removed: LocalClient[] = [];
  for (const client of outside) if (await holdsEntries(client)) removed.push(client);
  if (!(await confirmLeave(removed, yes))) return null;

  const before = await withDaemonLock(DAEMON_LOCK_COMMAND_BUDGET_MS, async () => {
    const raw = await readSyncSettingsRaw();
    await stopLocalDaemon();
    await moveSpoolToFolder();
    if (raw !== null) await writeSyncSettings(await withoutLocal(raw));
    return raw;
  });
  return {
    finish: async (wired) => {
      await removeLocalLeftovers();
      await removeLocalEntries(LOCAL_CLIENTS.filter((client) => !wired.has(client.member)));
      // `--yes`'s one line, said once the connect wired a client: a connect that wires nothing is undone by `restore`.
      if (yes) console.log(chalk.yellow('Local analytics folder replaced by the project connection.'));
    },
    restore: () => restoreSettings(before),
  };
}

/**
 * The local collection. `settings` are the installed sync settings; `null` only for `sync install` on a machine with
 * none yet, whose collection is used for its install plan alone.
 */
export function localCollection(settings: SyncSettings | null): AnalyticsCollection {
  return {
    hookPolicy: () => {
      if (settings === null) throw new ConfigurationError('Local analytics collection is not installed.');
      return new LocalPolicy(includeExternalFor(settings.includeExternal, process.platform));
    },
    // The local mode has no profile, so no background destination.
    destination: async () => null,
    launcher: (agentName, event) => ensureLocalOtlpProxy(installed, agentName, event),
    exportSource: () => new FolderReportSource(),
    install: localInstallPlan,
    uninstall: localUninstallPlan,
    teardown,
    statusLines,
    doctor: localDoctorPlan(createRealStatusDeps(statusLines)),
    guardProxyCommand: () => {
      throw refusal();
    },
    beforeConnect,
    daemon: {
      async start(opts) {
        if (opts.profile !== undefined) throw refusal();
        const port = opts.port ? parsePortOption(opts.port, DEFAULT_DAEMON_PORT) : undefined;
        printRunning(await startLocalDaemon(installed, port));
      },
      async restart(opts) {
        if (opts.profile !== undefined) throw refusal();
        printRunning(await restartLocalDaemon(installed));
      },
    },
  };
}
