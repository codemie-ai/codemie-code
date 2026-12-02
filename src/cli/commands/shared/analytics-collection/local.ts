/**
 * The collection of a machine in the local mode: no CodeMie backend; hooks spool through the local proxy daemon,
 * which moves every finished session into `~/.codemie/analytics/sessions`, and the daily sync delivers the OTLP files
 * of that folder beside the JSON report every machine delivers.
 */
import { existsSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { resolve } from 'node:path';
import { ConfigurationError } from '@/utils/errors.js';
import { logger } from '@/utils/logger.js';
import { sanitizeLogArgs } from '@/utils/security.js';
import { codemieHomeOverride, getCodemieHome, isSamePath } from '@/utils/paths.js';
import { excludedSessionsRoot } from '@/providers/plugins/sso/proxy/plugins/otlp-spool/analytics-exclusion-mark.js';
import { resolveMarkers } from '@/providers/plugins/sso/proxy/plugins/otlp-spool/analytics-folder.js';
import { localSpoolRoot } from '@/providers/plugins/sso/proxy/plugins/otlp-spool/analytics-folder-paths.js';
import { loadSyncSettings } from '../../analytics/sync/config-store.js';
import { includeExternalFor } from '../../analytics/sync/policy.js';
import { defaultSchedulerName, resolveSchedulerName, sameSchedulerName } from '../../analytics/sync/scheduler/index.js';
import { createRealStatusDeps } from '../../analytics/sync/status.js';
import type { SyncSettings } from '../../analytics/sync/types.js';
import { DEFAULT_DAEMON_PORT } from '../../proxy/connect-orchestrator.js';
import { isDaemonAlive, readState, stopDaemon, type DaemonState } from '../../proxy/daemon-manager.js';
import { DAEMON_LOCK_COMMAND_BUDGET_MS, withDaemonLock } from '../../proxy/daemon-lock.js';
import { ensureLocalOtlpProxy, restartLocalDaemon, startLocalDaemon } from '../../proxy/local-daemon.js';
import { parsePortOption } from '../../proxy/start.js';
import { FolderReportSource } from './export-source.js';
import { jobPaths, localDoctorPlan, missingJobPathRow, missingJobPaths } from './local-doctor.js';
import { LOCAL_CLIENTS, localInstallPlan, localModeText } from './local-install.js';
import { LocalPolicy } from './local-policy.js';
import type { AnalyticsCollection, FoundSyncJob, StatusContext, UninstallPlan } from './types.js';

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

/**
 * The teardown of `sync uninstall`: each client holding any of CodeMie's own entries is cleared first — a client with
 * none of them is not touched; then, in one hold of the daemon lock, the local daemon stopped and its state cleared,
 * whether it is alive or not, half-done moves undone,
 * the local spool removed, the uninstall's own removal, so no hook sees a stopped daemon while `local` is still set,
 * and the exclusion marks last, so a failed step before them leaves no excluded session to be gathered again. A
 * failure to remove the marks is logged: by then the job and the settings are gone. The analytics folder stays.
 * Answers whether it took anything away: a client's entries, a live local daemon, the local spool or the marks; the
 * state of a local daemon that is not alive counts for nothing.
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
    const state = await readState();
    if (state?.mode === 'local') {
      // A daemon that is not alive leaves only its state, which `stopDaemon` clears; it takes nothing away.
      if (await isDaemonAlive(state)) tookAway = true;
      await stopDaemon();
    }
    await resolveMarkers();
    if (existsSync(localSpoolRoot())) tookAway = true;
    await rm(localSpoolRoot(), { recursive: true, force: true });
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
