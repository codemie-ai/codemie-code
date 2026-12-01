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
import { OtlpFolderSource } from '../../analytics/sync/otlp-file-builder.js';
import { includeExternalFor } from '../../analytics/sync/policy.js';
import { ReportSource } from '../../analytics/sync/report-builder.js';
import { defaultSchedulerName, resolveSchedulerName, sameSchedulerName } from '../../analytics/sync/scheduler/index.js';
import { createRealStatusDeps } from '../../analytics/sync/status.js';
import { errorMessage } from '../../analytics/sync/redact.js';
import type { ExportSource, SyncFiles, SyncSettings } from '../../analytics/sync/types.js';
import { DEFAULT_DAEMON_PORT } from '../../proxy/connect-orchestrator.js';
import { isDaemonAlive, readState, stopDaemon, type DaemonState } from '../../proxy/daemon-manager.js';
import { DAEMON_LOCK_COMMAND_BUDGET_MS, withDaemonLock } from '../../proxy/daemon-lock.js';
import { ensureLocalOtlpProxy, restartLocalDaemon, startLocalDaemon } from '../../proxy/local-daemon.js';
import { parsePortOption } from '../../proxy/start.js';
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

/** The refusal of a command on a local machine; a launch also names `codemie proxy connect` as the step after the uninstall. */
function refusal(name?: Parameters<AnalyticsCollection['guardProxyCommand']>[0]): ConfigurationError {
  const text = 'This machine runs the local analytics mode of `codemie analytics sync`. Run `codemie analytics sync uninstall` first';
  return new ConfigurationError(name === 'launch' ? `${text}, then \`codemie proxy connect\`.` : `${text}.`);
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
 * The files of a local machine's run: the OTLP files of the analytics folder first, the JSON report last, both built
 * for the run's input; `null` when neither has anything. A build that throws holds the other's files back only when
 * those are none:
 * - the folder throws, a report is built — the report alone, with a warning that names the failure and keeps the
 *   run's marker; no report — the folder's error is the run's;
 * - the report throws, the folder built some file — the folder's files alone, the folder's `warning` and then the
 *   same kind of warning; the folder built nothing, or threw too — the report's error is the run's;
 * - neither throws — the folder's files and the report.
 * Every answer carries the folder's `warning` and the `leftOut` of both, the folder's then the report's joined by `; `;
 * with nothing to deliver and any of them set the answer is an empty list that carries them, not `null`. The runs where
 * they are not seen: the folder built no file and the report throws — the report's error is the run's; the folder
 * throws and the report built no file — the folder's error is the run's.
 */
export class LocalExportSource implements ExportSource {
  constructor(
    private readonly folder: ExportSource = new OtlpFolderSource(),
    private readonly report: ExportSource = new ReportSource()
  ) {}

  async build(input: Parameters<ExportSource['build']>[0]): Promise<SyncFiles | null> {
    let folderFiles: SyncFiles = [];
    let folderError: unknown;
    try {
      folderFiles = (await this.folder.build(input)) ?? [];
    } catch (err) {
      folderError = err;
    }
    const folderWarning = folderFiles.warning === undefined ? {} : { warning: folderFiles.warning };
    let reportFiles: SyncFiles = [];
    try {
      reportFiles = (await this.report.build(input)) ?? [];
    } catch (err) {
      if (folderError !== undefined || folderFiles.length === 0) throw err;
      const reportWarning = `JSON report not built, the marker stays and the next run tries it again: ${errorMessage(err)}`;
      return Object.assign([...folderFiles], {
        warning: [folderFiles.warning, reportWarning].filter((part) => part !== undefined).join('; '),
        ...joinedLeftOut(folderFiles, []),
      });
    }
    const leftOut = joinedLeftOut(folderFiles, reportFiles);
    if (folderError !== undefined) {
      if (reportFiles.length === 0) throw folderError;
      return Object.assign([...reportFiles], {
        warning: `OTLP files not built, the marker stays and the next run tries them again: ${errorMessage(folderError)}`,
        ...leftOut,
      });
    }
    const files = [...folderFiles, ...reportFiles];
    if (files.length === 0 && leftOut.leftOut === undefined && folderFiles.warning === undefined) return null;
    return Object.assign(files, folderWarning, leftOut);
  }
}

/** The `leftOut` of the folder's and the report's files, joined by `; `; none when neither set one. */
function joinedLeftOut(folderFiles: SyncFiles, reportFiles: SyncFiles): { leftOut?: string } {
  const parts = [folderFiles.leftOut, reportFiles.leftOut].filter((part): part is string => part !== undefined);
  return parts.length === 0 ? {} : { leftOut: parts.join('; ') };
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
    launcher: (agentName, event) => ensureLocalOtlpProxy(installed, agentName, event),
    exportSource: () => new LocalExportSource(),
    install: localInstallPlan,
    uninstall: localUninstallPlan,
    teardown,
    statusLines,
    doctor: localDoctorPlan(createRealStatusDeps(statusLines)),
    guardProxyCommand: (name) => {
      throw refusal(name);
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
