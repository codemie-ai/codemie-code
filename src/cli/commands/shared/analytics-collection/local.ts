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
import { DEFAULT_DAEMON_PORT } from '../../proxy/connect-orchestrator.js';
import { isDaemonAlive, readState, stopDaemon, type DaemonState } from '../../proxy/daemon-manager.js';
import { DAEMON_LOCK_COMMAND_BUDGET_MS, withDaemonLock } from '../../proxy/daemon-lock.js';
import { ensureLocalOtlpProxy, restartLocalDaemon, startLocalDaemon } from '../../proxy/local-daemon.js';
import { parsePortOption } from '../../proxy/start.js';
import { NO_CONNECT_LEAVE } from './backend.js';
import { FolderReportSource } from './export-source.js';
import { jobPaths, localDoctorPlan, missingJobPathRow, missingJobPaths } from './local-doctor.js';
import { LOCAL_CLIENTS, localInstallPlan, localModeText, type LocalClient } from './local-install.js';
import { LocalPolicy } from './local-policy.js';
import type { AnalyticsCollection, ConnectLeave, FoundSyncJob, StatusContext, UninstallPlan } from './types.js';

/**
 * The status lines, built when printed (the folder's path follows `CODEMIE_HOME`): the mode, the sync email, then one
 * line per missing Node or CLI of the job (`jobPaths`). Never throws: no sync email leaves out its line, a failure to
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
  try {
    const missing = missingJobPaths(await jobPaths(job, settings)).map(missingJobPathRow);
    return [mode, ...email, ...missing.map((row) => `  ${row.message} — ${row.hint}`)];
  } catch (error) {
    logger.debug(
      '[local] the scheduled job not read for the status',
      ...sanitizeLogArgs({ err: error instanceof Error ? error.message : String(error) })
    );
    return [mode, ...email];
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

/** The final move of a leave: every session of the local spool into the analytics folder, whatever its grace. */
async function moveSpoolToFolder(): Promise<void> {
  // This process names no spool of its own (the daemon does): the sweep reads the local one for this call alone.
  const previous = spoolBaseRoot();
  useSpoolRoot(localSpoolRoot());
  try {
    await sweepToFolder({ ignoreGrace: true });
  } finally {
    useSpoolRoot(previous);
  }
}

/**
 * The part of the local mode's removal held under the daemon lock, before the caller's own step: the local daemon
 * stopped and its state cleared, whether it is alive or not, so no sweep of its runs on; then the local spool either
 * moved into the analytics folder whatever its grace (`move`: moves left half-done finished first, an excluded session
 * and one with no hook event dropped, as at every sweep) or its half-done moves undone (`remove`); then the spool
 * removed. Answers whether it took anything away: a live local daemon or the spool; the state of a local daemon that is
 * not alive counts for nothing.
 */
async function releaseLocalSpool(spool: 'move' | 'remove'): Promise<boolean> {
  let tookAway = false;
  const state = await readState();
  if (state?.mode === 'local') {
    // A daemon that is not alive leaves only its state, which `stopDaemon` clears; it takes nothing away.
    if (await isDaemonAlive(state)) tookAway = true;
    await stopDaemon();
  }
  if (spool === 'move') await moveSpoolToFolder();
  else await resolveMarkers();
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
    if (await releaseLocalSpool('remove')) tookAway = true;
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
 * The question of a connect: with `--yes` one line and no question; with no interactive terminal a stop; else what
 * the project connection changes — it replaces the local folder, the sessions already gathered are still delivered by
 * the daily job, the clients whose local entries go (`removed`) — and a Confirm / Decline list. Answers whether to go on.
 */
async function confirmLeave(removed: readonly LocalClient[], yes: boolean): Promise<boolean> {
  if (yes) {
    console.log(chalk.yellow('Local analytics folder replaced by the project connection.'));
    return true;
  }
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

/** The settings text read before the leave, written back; a failure is printed, naming the file. Never throws. */
async function restoreSettings(raw: string | null): Promise<void> {
  if (raw === null) return;
  try {
    await restoreSyncSettingsRaw(raw);
  } catch (error) {
    console.error(chalk.yellow(
      `The sync settings at ${getSyncSettingsPath()} could not be put back (${errorText(error)}). ` +
        'Run `codemie analytics sync install` to turn the local analytics mode on again.'
    ));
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
 * lock, the settings text read, the local daemon stopped, the final move of the spool and its removal
 * (`releaseLocalSpool('move')`), the exclusion marks removed, and last the settings written without `local`: a hook
 * that fires after the write finds no local mode and brings no local daemon back, and none fires before it with the
 * daemon gone, for a hook's launcher waits for the lock. `finish` removes the local entries of the clients this form
 * does not write; `restore` writes the settings text read back.
 */
async function beforeConnect({ targets, yes }: { targets: readonly string[]; yes: boolean }): Promise<ConnectLeave | null> {
  if (targets.length === 0) return NO_CONNECT_LEAVE;
  const outside = LOCAL_CLIENTS.filter((client) => !targets.includes(client.member));
  const removed: LocalClient[] = [];
  for (const client of outside) if (await holdsEntries(client)) removed.push(client);
  if (!(await confirmLeave(removed, yes))) return null;

  const before = await withDaemonLock(DAEMON_LOCK_COMMAND_BUDGET_MS, async () => {
    const raw = await readSyncSettingsRaw();
    await releaseLocalSpool('move');
    await rm(excludedSessionsRoot(), { recursive: true, force: true });
    if (raw !== null) await writeSyncSettings(await withoutLocal(raw));
    return raw;
  });
  return {
    finish: () => removeLocalEntries(outside),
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
