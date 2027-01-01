import chalk from 'chalk';
import { ConfigLoader } from '../../../utils/config.js';
import { ConfigurationError, ToolExecutionError } from '../../../utils/errors.js';
import type { ProjectBindingState } from '../../../utils/project-binding.js';
import {
  checkStatus,
  readConnectionRecord,
  readDaemonStatus,
  stopDaemon,
  writeConnectionRecord,
  type DaemonState,
} from './daemon-manager.js';
import { isProfileDaemon } from './daemon-mode.js';
import { DAEMON_LOCK_COMMAND_BUDGET_MS, withDaemonLock } from './daemon-lock.js';
import { reportDaemonProfileIdentity } from '../../../agents/core/launch-identity.js';
import { moveClientsToNamedKeys, requestedDaemonPort } from './connect-orchestrator.js';
import { modelFromState, resolveColdStartProfile, startsFromRecord } from './otlp-cold-start.js';
import {
  prepareDaemonLaunch,
  shouldWriteConnectionRecord,
  spawnForProfile,
} from './launch-daemon.js';
import { printAnalyticsProject } from './analytics-project-report.js';
import { logger } from '@/utils/logger.js';
import { sanitizeLogArgs } from '@/utils/security.js';
import { daemonAnalyticsOf } from '@/cli/commands/shared/analytics-collection/daemon-analytics.js';
import { readStoredDestination, type StoredDestination } from '@/cli/commands/shared/analytics-collection/stored-destination.js';
import { isLocalFolderMachine, projectReplacingLocalFolder, refuseProfileOverIngest, replaceLocalFolder } from './local-replacement.js';
import { profileConfigOfRecord, type LoadedProfileConfig } from './connect-destination.js';
import { profileDirToRecord } from './profile-scope.js';

export interface ProxyRestartOptions {
  profile?: string;
  /** Answers yes to the replacement of the local folder by the profile's project. */
  yes?: boolean;
}

/** The project record replacing the local folder, handed to the daemon as its analytics values. */
type Replacing = Omit<StoredDestination, 'savedAt'> | undefined;

function printRestarted(daemonState: DaemonState): void {
  console.log(chalk.green(`✓ Proxy restarted at ${daemonState.url}  (profile: ${daemonState.profile})`));
}

/**
 * Nothing (alive) to preserve: a stale state file is ignored, as `proxy start` does. The profile is `--profile`,
 * else the recorded one, loaded from the folder it resolves in (`restartConfig`), else the working directory's active
 * one; the port is the one the clients were connected with (`requestedDaemonPort`). Prepared before the daemon lock,
 * spawned under it.
 */
async function prepareStopped(opts: ProxyRestartOptions, replacing: Replacing): Promise<() => Promise<DaemonState>> {
  const port = await requestedDaemonPort();
  const { config, profileDir } = await restartConfig((await readConnectionRecord())?.profile, opts);
  const profile = config.name ?? 'default';
  const projectBinding = await reportDaemonProfileIdentity(config, 'proxy', profileDir);
  // `--profile` chooses the upstream and the request project; the sync URLs are the stored destination's.
  const analytics = await daemonAnalyticsOf(config, replacing);
  const prepared = await prepareDaemonLaunch(config, profile);
  const writeRecord = await shouldWriteConnectionRecord(opts.profile);
  // A record is written only for `--profile` or with no record: the profile was taken from the working folder.
  const recordDir = writeRecord ? await profileDirToRecord(profile) : undefined;
  return async () => {
    const daemonState = await spawnForProfile(prepared, profile, {
      ...analytics, port, projectBinding, writeRecord, profileDir: recordDir,
    });
    printRestarted(daemonState);
    return daemonState;
  };
}

/** A hook can cold-start a daemon between the stop and the spawn; stop it so the recorded port is free. */
async function stopRacingDaemon(state: DaemonState): Promise<void> {
  const { running, state: racing } = await checkStatus();
  if (!running || !racing) return;
  await stopOrFail(
    state,
    racing,
    '[restart] The daemon started during the restart could not be stopped',
    `Proxy was stopped, but a daemon started meanwhile on port ${racing.port} as pid ${racing.pid} could not be stopped`
  );
}

/** Both post-stop failures leave nothing running; a plain restart would then drop what a restart keeps. */
function lostIdentityError(state: DaemonState, reason: string, fix: string): ToolExecutionError {
  return new ToolExecutionError(
    'proxy-daemon',
    `${reason} Nothing is running now, so a plain restart would start a default proxy and drop what this ` +
    `daemon kept (port ${state.port} and its gateway key). ` +
    `${fix}, then run: codemie proxy start --port ${state.port} --profile ${state.profile} ` +
    `and reconnect the client (codemie proxy connect).`
  );
}

function portMismatchError(state: DaemonState, actualPort: number): ToolExecutionError {
  return lostIdentityError(
    state,
    `Proxy could not rebind port ${state.port}; it came up on ${actualPort} and was stopped.`,
    `Free port ${state.port}`
  );
}

/**
 * Stops a daemon the restart meets after stopping the user's. One that cannot be stopped is still running: the stop's
 * own error is logged, not embedded, because its advice to re-run the command would restart that daemon and drop the
 * recorded port.
 */
async function stopOrFail(state: DaemonState, daemon: DaemonState, logMessage: string, reason: string): Promise<void> {
  try {
    await stopDaemon();
  } catch (error) {
    // The message, not the Error: an Error has no own enumerable fields, so sanitizing it as an object leaves `{}`.
    const cause = error instanceof Error ? error.message : String(error);
    logger.warn(logMessage, ...sanitizeLogArgs({ pid: daemon.pid, port: daemon.port, cause }));
    throw new ToolExecutionError(
      'proxy-daemon',
      `${reason} (its cause is in the CodeMie log). If the process at pid ${daemon.pid} is the CodeMie proxy ` +
      '(on Windows, Task Manager shows it as node.exe running CodeMie), end it, else restart the machine; ' +
      `then free port ${state.port} and run: codemie proxy start --port ${state.port} --profile ${state.profile} ` +
      'and reconnect the client (codemie proxy connect).'
    );
  }
}

/** The new daemon came up on another port: stop it and fail, naming what the restart lost. */
async function rejectPortMismatch(state: DaemonState, newDaemon: DaemonState): Promise<never> {
  // Clients are configured for the recorded port; do not leave a daemon elsewhere.
  await stopOrFail(
    state,
    newDaemon,
    '[restart] The daemon on the unexpected port could not be stopped',
    `Proxy could not rebind port ${state.port}; it came up on ${newDaemon.port} as pid ${newDaemon.pid} and could not be stopped`
  );
  throw portMismatchError(state, newDaemon.port);
}

function spawnFailedError(state: DaemonState, error: unknown): ToolExecutionError {
  const message = error instanceof Error ? error.message : String(error);
  return lostIdentityError(
    state,
    `Proxy was stopped but the replacement failed to start: ${message}.`,
    'Fix that'
  );
}

/**
 * Project for a restarted daemon (EPMCDME-15411; PR #758 review, finding 6). The project can
 * depend on the directory the daemon was started from, so a restart from elsewhere must not move it:
 * - `--profile`: the newly resolved project.
 * - Started from a repo config (`local`): the recorded project; that config is not visible here.
 * - The profile now owns its identity (`own` / `none`): the resolved value, so a profile that gained
 *   its own project bills it.
 * - Otherwise (unowned, not-applicable, or a state file without a binding): the recorded project.
 */
export function restartProject(
  state: Pick<DaemonState, 'project' | 'projectBinding'>,
  opts: Pick<ProxyRestartOptions, 'profile'>,
  resolvedProject: string | undefined,
  resolvedBinding: ProjectBindingState | undefined
): { project?: string; projectBinding?: ProjectBindingState } {
  if (opts.profile) return { project: resolvedProject, projectBinding: resolvedBinding };
  if (state.projectBinding !== 'local' && (resolvedBinding === 'own' || resolvedBinding === 'none')) {
    return { project: resolvedProject, projectBinding: resolvedBinding };
  }
  return {
    project: state.project ?? resolvedProject,
    projectBinding: state.project ? state.projectBinding : resolvedBinding,
  };
}

/**
 * The profile of a restart and the folder it was loaded from: `--profile` from the working folder; else `recorded` (the
 * state's profile, or the record's for a stopped daemon) from the folder it resolves in (`resolveColdStartProfile`);
 * with neither, the working folder's active profile. A recorded profile that the cold start would not start on — no
 * config holds it, or it has no `baseUrl` (`startsFromRecord`) —, with a destination stored, is the profile built from
 * that destination (`profileConfigOfRecord`): a cold start or connect started the daemon from it.
 */
async function restartConfig(
  recorded: string | undefined,
  opts: ProxyRestartOptions
): Promise<{ config: LoadedProfileConfig; profileDir?: string }> {
  if (opts.profile !== undefined) return { config: await ConfigLoader.load(process.cwd(), { name: opts.profile }) };
  if (recorded === undefined) {
    const active = await ConfigLoader.getActiveProfileName(process.cwd());
    return { config: await ConfigLoader.load(process.cwd(), active ? { name: active } : undefined) };
  }
  const read = await readStoredDestination();
  const resolved = await resolveColdStartProfile(recorded);
  if (read.kind === 'stored' && startsFromRecord(resolved.skipReason)) {
    return { config: profileConfigOfRecord(recorded, read.value) };
  }
  const profileDir = resolved.profileDir ?? process.cwd();
  return { config: resolved.config ?? (await ConfigLoader.load(profileDir, { name: recorded })), profileDir };
}

/**
 * Replace a running daemon, keeping its port, gateway key, model (the state's, else the global profile's of the
 * state's name — `modelFromState`) and project rule (`restartProject`); the start-time conflict check does not
 * apply. The profile (`restartConfig`) is prepared before the daemon lock, so a bad profile or expired SSO leaves the
 * working daemon running; the stop and the spawn run under it.
 */
async function prepareRunning(
  state: DaemonState,
  opts: ProxyRestartOptions,
  replacing: Replacing
): Promise<() => Promise<DaemonState>> {
  const { config, profileDir } = await restartConfig(state.profile, opts);
  const profile = config.name ?? opts.profile ?? state.profile;
  const resolvedBinding = await reportDaemonProfileIdentity(config, 'proxy', profileDir);
  const { project, projectBinding } = restartProject(state, opts, config.codeMieProject, resolvedBinding);
  // The sync URLs are the stored destination's when one is stored; the request project is the one `restartProject` keeps.
  const analytics = await daemonAnalyticsOf(config, replacing);
  const prepared = await prepareDaemonLaunch(config, profile);
  // `--profile`: the new profile's own model, never the old one, which its tenant may not serve. Otherwise the state's
  // model, else the global profile's of the state's name, else the loaded config's.
  const model = opts.profile ? undefined : await modelFromState(state);
  // `--profile` was taken from the working folder; the state's profile keeps the record's folder.
  const recordOptions = opts.profile ? { profileDir: await profileDirToRecord(profile) } : {};
  return async () => {
    await stopDaemon();
    await stopRacingDaemon(state);

    let daemonState: DaemonState;
    try {
      daemonState = await spawnForProfile(prepared, profile, {
        port: state.port,
        gatewayKey: state.gatewayKey,
        model,
        project,
        ...analytics,
        projectBinding,
        // Written below, only once the port check has passed: a rolled-back restart leaves no record.
        writeRecord: false,
      });
    } catch (error) {
      throw spawnFailedError(state, error);
    }

    if (daemonState.port !== state.port) await rejectPortMismatch(state, daemonState);
    // `profile` is the one the daemon was just spawned for (equal to daemonState.profile).
    if (await shouldWriteConnectionRecord(opts.profile)) {
      await writeConnectionRecord(daemonState, profile, recordOptions);
    }
    printRestarted(daemonState);
    return daemonState;
  };
}

/** Whether the daemon found under the lock is not the one the restart was prepared for. */
function daemonChanged(
  before: { running: boolean; state: DaemonState | null },
  now: { running: boolean; state: DaemonState | null }
): boolean {
  if (before.running !== now.running) return true;
  return before.running && (before.state?.pid !== now.state?.pid || before.state?.startedAt !== now.state?.startedAt);
}

/**
 * `codemie proxy restart`: restart the daemon, preserving what it ran with when one is running. The
 * status is read and the profile prepared before the daemon lock; under it the status is read again,
 * and a daemon that changed in between fails the restart, touching nothing. Once the restarted daemon
 * runs, outside the lock, the clients move to their named keys as at `proxy start`.
 * @throws {ToolExecutionError} when the pid on Windows cannot be proven to be the proxy daemon
 */
export async function restartProxy(opts: ProxyRestartOptions): Promise<void> {
  if (opts.profile !== undefined) await refuseProfileOverIngest(`codemie proxy restart --profile ${opts.profile}`);
  const before = await readDaemonStatus();
  // Over the local folder `--profile` replaces it with the profile's project, asked before anything changes.
  let replacing: Replacing;
  if (opts.profile !== undefined && (await isLocalFolderMachine())) {
    const config = await ConfigLoader.load(process.cwd(), { name: opts.profile });
    const asked = await projectReplacingLocalFolder(config, Boolean(opts.yes), `codemie proxy restart --profile ${opts.profile}`);
    if (asked === null) return;
    replacing = asked;
  }
  // A live local daemon has no profile to preserve: it is replaced by the profile's, as a stopped daemon is started.
  const local = before.state !== null && !isProfileDaemon(before.state);
  const run = before.running && before.state && !local
    ? await prepareRunning(before.state, opts, replacing)
    : await prepareStopped(opts, replacing);
  const target = replacing;
  const restarted = await withDaemonLock(DAEMON_LOCK_COMMAND_BUDGET_MS, async () => {
    if (daemonChanged(before, await checkStatus())) {
      throw new ConfigurationError('The proxy changed while restarting; run the command again.');
    }
    if (target) return replaceLocalFolder(target, run);
    if (local) await stopDaemon();
    return run();
  });
  await moveClientsToNamedKeys(restarted, new Map());
  await printAnalyticsProject({ profile: restarted.profile });
}
