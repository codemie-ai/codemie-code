import chalk from 'chalk';
import { ConfigLoader } from '../../../utils/config.js';
import { ConfigurationError } from '../../../utils/errors.js';
import {
  checkStatus,
  isOlderDaemon,
  readDaemonStatus,
  seedConnectionRecord,
  stopDaemon,
  writeConnectionPort,
  writeConnectionRecord,
  type DaemonState,
} from './daemon-manager.js';
import { isProfileDaemon } from './daemon-mode.js';
import { DAEMON_LOCK_COMMAND_BUDGET_MS, withDaemonLock } from './daemon-lock.js';
import { reportDaemonProfileIdentity } from '../../../agents/core/launch-identity.js';
import { prepareDaemonLaunch, shouldWriteConnectionRecord, spawnForProfile } from './launch-daemon.js';
import { formatDaemonConflict } from './daemon-conflict.js';
import {
  DEFAULT_DAEMON_PORT,
  daemonMatchesRequest,
  moveClientsToNamedKeys,
  requestedDaemonPort,
  type RequestedDaemonConfig,
} from './connect-orchestrator.js';
import { isRestartableState, startFromState } from './otlp-cold-start.js';
import { printAnalyticsProject } from './analytics-project-report.js';
import { profileDirToRecord } from './profile-scope.js';
import { daemonAnalyticsOf } from '@/cli/commands/shared/analytics-collection/daemon-analytics.js';
import { isLocalFolderMachine, projectReplacingLocalFolder, refuseProfileOverIngest, replaceLocalFolder } from './local-replacement.js';

export interface ProxyStartOptions {
  port?: string;
  profile?: string;
  /** Answers yes to the replacement of the local folder by the profile's project. */
  yes?: boolean;
}

export function parsePortOption(value: string | undefined, fallback: number): number {
  if (!value) {
    return fallback;
  }

  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new ConfigurationError(`Invalid port value: ${value}`);
  }

  return parsed;
}

/**
 * `codemie proxy start`: the profile's daemon adopted when it runs, else started; a local daemon or one an older CLI
 * started is replaced.
 * @throws {ToolExecutionError} when the pid on Windows cannot be proven to be the proxy daemon
 */
export async function startProxy(opts: ProxyStartOptions): Promise<void> {
  // Read before any status check, which can delete the state file the port is read from.
  const requestedPort = opts.port ? parsePortOption(opts.port, DEFAULT_DAEMON_PORT) : await requestedDaemonPort();
  if (opts.profile !== undefined) await refuseProfileOverIngest(`codemie proxy start --profile ${opts.profile}`);
  // Loaded by name, as `proxy connect` loads it: without one the environment overrides the profile's values, and the
  // next connect would restart the daemon.
  const profileName = opts.profile ?? await ConfigLoader.getActiveProfileName(process.cwd());
  const config = await ConfigLoader.load(process.cwd(), profileName ? { name: profileName } : undefined);
  const profile = config.name ?? 'default';
  const projectBinding = await reportDaemonProfileIdentity(config, 'proxy');
  // Over the local folder `--profile` replaces it with the profile's project, asked before anything changes.
  let replacing: Awaited<ReturnType<typeof projectReplacingLocalFolder>> = null;
  if (opts.profile !== undefined && (await isLocalFolderMachine())) {
    replacing = await projectReplacingLocalFolder(config, Boolean(opts.yes), `codemie proxy start --profile ${opts.profile}`);
    if (replacing === null) return;
  }
  // The sync URLs are the stored destination's (the one replacing the local folder); the request project stays this profile's.
  const analytics = await daemonAnalyticsOf(config, replacing ?? undefined);
  const requestedDaemon: RequestedDaemonConfig = {
    profile,
    port: requestedPort,
    project: config.codeMieProject,
    provider: config.provider ?? 'ai-run-sso',
    targetUrl: config.baseUrl,
  };
  /** `--port <N>` is recorded as the clients' port once the daemon runs on it. */
  const recordExplicitPort = async (daemonState: DaemonState): Promise<void> => {
    if (opts.port && daemonState.port === requestedPort) await writeConnectionPort(requestedPort);
  };
  /** `--profile` records the running daemon with its profile; without it an absent record is seeded. */
  const recordConnection = async (state: DaemonState): Promise<void> => {
    if (opts.profile) {
      await writeConnectionRecord(state, state.profile, { profileDir: await profileDirToRecord(state.profile) });
    } else {
      await seedConnectionRecord(state);
    }
    await recordExplicitPort(state);
  };
  const alreadyRunning = async (state: DaemonState): Promise<void> => {
    await recordConnection(state);
    console.log(chalk.green(`✓ Proxy already running at ${state.url}  (profile: ${state.profile})`));
  };
  const first = await readDaemonStatus();
  if (!replacing && first.running && first.state && daemonMatchesRequest(first.state, requestedDaemon) && !(await isOlderDaemon(first.state))) {
    await alreadyRunning(first.state);
    await moveClientsToNamedKeys(first.state, new Map());
    await printAnalyticsProject({ profile: first.state.profile });
    return;
  }

  const prepared = await prepareDaemonLaunch(config, profile);
  const start = async (): Promise<DaemonState> => {
    const { running, state } = await checkStatus();
    // A live local daemon is replaced by this profile's, as an older daemon is: not a daemon conflict.
    if (running && state && !isProfileDaemon(state)) await stopDaemon();
    else if (running && state) {
      if (!daemonMatchesRequest(state, requestedDaemon)) {
        throw new ConfigurationError(formatDaemonConflict(state));
      }
      if (!(await isOlderDaemon(state))) {
        await alreadyRunning(state);
        return state;
      }
      if (!isRestartableState(state)) {
        throw new ConfigurationError(formatDaemonConflict(state));
      }
      // Started by an older CLI: replaced from its own state on its port, as a hook replaces it.
      const replaced = await startFromState(state, state.port);
      await recordConnection(replaced);
      console.log(chalk.green(`✓ Proxy running at ${replaced.url}  (profile: ${replaced.profile})`));
      return replaced;
    }

    const writeRecord = await shouldWriteConnectionRecord(opts.profile);
    const daemonState = await spawnForProfile(prepared, profile, {
      ...analytics,
      port: requestedPort,
      projectBinding,
      writeRecord,
      profileDir: writeRecord ? await profileDirToRecord(profile) : undefined,
    });
    await recordExplicitPort(daemonState);
    console.log(chalk.green(`✓ Proxy running at ${daemonState.url}  (profile: ${daemonState.profile})`));
    return daemonState;
  };
  const target = replacing;
  const runningState = await withDaemonLock(DAEMON_LOCK_COMMAND_BUDGET_MS, () =>
    target ? replaceLocalFolder(target, start) : start());
  await moveClientsToNamedKeys(runningState, new Map());
  await printAnalyticsProject({ profile: runningState.profile });
}
