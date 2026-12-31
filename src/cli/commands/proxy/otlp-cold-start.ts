/**
 * Hook cold start of the proxy daemon: restores the profile `proxy connect` recorded in
 * proxy-connection.json instead of the working directory's active profile — or, when that profile is gone, the stored
 * project record's environment and login — and replaces a daemon of an older CLI from that daemon's own state.
 */
import { ConfigLoader } from '../../../utils/config.js';
import { logger } from '../../../utils/logger.js';
import { sanitizeLogArgs } from '../../../utils/security.js';
import { reportDaemonProfileIdentity } from '../../../agents/core/launch-identity.js';
import {
  isDaemonAlive,
  isOlderDaemon,
  readState,
  seedConnectionRecord,
  spawnDaemon,
  stopDaemon,
  writeState,
  type DaemonState,
  type StopDaemonOptions,
} from './daemon-manager.js';
import { isProfileDaemon } from './daemon-mode.js';
import { startTargetOf, type RestartableState } from './cold-start-target.js';
import { DAEMON_LOCK_HOOK_BUDGET_MS, withDaemonLock } from './daemon-lock.js';
import {
  assertSsoCredentials,
  buildRequestedConfig,
  ensureDaemon,
  normalizeDaemonModel,
  requestedDaemonPort,
  type LoadedConfig,
} from './connect-orchestrator.js';
import { refreshClaudeCodeOtlpEndpoint } from './connectors/claude-code-otlp-endpoint.js';
import { profileConfigOfRecord } from './connect-destination.js';
import { recordedProfileDir, type ProfileFoundIn } from './profile-scope.js';
import { CLAUDE_CODE_OTLP_AGENT_NAME } from '../../../agents/plugins/claude-code-otlp/claude-code-otlp.constants.js';
import { daemonAnalyticsOf } from '@/cli/commands/shared/analytics-collection/daemon-analytics.js';
import {
  readStoredDestination,
  storedDestinationPath,
  type StoredDestination,
} from '@/cli/commands/shared/analytics-collection/stored-destination.js';

/**
 * Claude Code's hook events whose time belongs to other work (the sign-in wait, the transcript work): on them, in
 * Claude Code's hook alone, a live daemon of an older CLI is adopted as it is, and the next other event replaces it.
 * Another client's hook of the same event name replaces it.
 */
const ADOPT_OLDER_DAEMON_EVENTS: ReadonlySet<string> = new Set(['UserPromptSubmit', 'PostCompact']);

// Moved to cold-start-target.ts (shared with the hook's credentials and the analytics resolver); re-exported for callers.
export { isRestartableState, type RestartableState } from './cold-start-target.js';

/**
 * The model of a start from a daemon's state: the state's own; for a state without a model, the model of the
 * global profile when that profile's name is the state's; otherwise none.
 */
export async function modelFromState(state: DaemonState): Promise<string | undefined> {
  if (normalizeDaemonModel(state.model)) return normalizeDaemonModel(state.model);
  // A legacy global config answers `default` for any name, hence the name check.
  const profile = await ConfigLoader.loadGlobalConfigProfile(state.profile);
  return profile.name === state.profile ? normalizeDaemonModel(profile.model) : undefined;
}

/**
 * Replaces the daemon from its own state, with everything it ran with — profile, provider, target and sync URLs,
 * project and binding, gateway key — and the state's model, else the global profile's of the state's name, on
 * `port`. The sync URLs are the stored destination's when one is stored (`daemonAnalyticsOf`; an unreadable one throws
 * before anything is stopped); the project stays the state's. No config of the working directory is read. The stopped daemon deletes its own state file, so the state
 * is written back before the spawn: a start cut between the two leaves the state of a dead daemon, from which the
 * next start comes back. The record gets nothing but its port. `unprovenPause` (the hook's start) is passed to the stop.
 * Called under the daemon lock.
 * @throws {ToolExecutionError} when the pid on Windows cannot be proven to be the proxy daemon
 */
export async function startFromState(
  state: RestartableState,
  port: number,
  { unprovenPause }: Pick<StopDaemonOptions, 'unprovenPause'> = {}
): Promise<DaemonState> {
  const model = await modelFromState(state);
  // The sync URLs are the stored destination's when one is stored; the state's own otherwise.
  const analytics = await daemonAnalyticsOf({ ssoConfig: { apiUrl: state.syncApiUrl }, codeMieUrl: state.syncCodeMieUrl });
  await stopDaemon({ unprovenPause });
  await writeState(state);
  const started = await spawnDaemon({
    targetUrl: state.targetUrl,
    provider: state.provider,
    profile: state.profile,
    port,
    gatewayKey: state.gatewayKey,
    ...(model ? { model } : {}),
    ...(state.project ? { project: state.project } : {}),
    ...(state.projectBinding ? { projectBinding: state.projectBinding } : {}),
    syncApiUrl: analytics.syncApiUrl,
    syncCodeMieUrl: analytics.syncCodeMieUrl,
    writeRecord: false,
  });
  await refreshClaudeCodeOtlpEndpoint(started);
  return started;
}

/**
 * Why the profile has no usable SSO login, or undefined when it has one. Never throws and never
 * blocks a start: a daemon without credentials holds its port and answers 401 until the user signs in.
 */
async function ssoCredentialsProblem(config: LoadedConfig, name: string): Promise<string | undefined> {
  return assertSsoCredentials(config.baseUrl as string, name, config.codeMieUrl, config.provider)
    .then(() => undefined, (error: Error) => error.message);
}

const PROFILE_NOT_FOUND = 'profile not found';
const NO_BASE_URL = 'no baseUrl configured';

/**
 * Loads the recorded profile from the folder it resolves in (`recordedProfileDir`: the working folder, a repo-local
 * profile winning over the global one, else the connection record's folder) and checks it can start a daemon. Returns
 * the config, or the reason it cannot, with where it was found (`'local'`, `'global'` or `'record'`) and that folder.
 */
export async function resolveColdStartProfile(
  name: string
): Promise<{ scope?: ProfileFoundIn; config?: LoadedConfig; skipReason?: string; profileDir?: string }> {
  const found = await recordedProfileDir(name);
  if (!found) return { skipReason: PROFILE_NOT_FOUND };
  const { profileDir, foundIn: scope } = found;

  const config = await ConfigLoader.load(profileDir, { name });
  if (config.name !== name) return { scope, profileDir, skipReason: `profile resolved to '${config.name}'` };
  if (!config.baseUrl?.trim()) return { scope, profileDir, skipReason: NO_BASE_URL };
  return { scope, config, profileDir };
}

/** Whether a daemon of a profile `resolveColdStartProfile` refused this way starts from the stored project record. */
export function startsFromRecord(skipReason: string | undefined): skipReason is string {
  return skipReason === PROFILE_NOT_FOUND || skipReason === NO_BASE_URL;
}

function warnStartingWithoutCredentials(name: string, problem: string, scope?: string): void {
  logger.warn(
    `[ensureOtlpProxy] no SSO credentials (profile: ${name}${scope ? `, ${scope} scope` : ''}): ${problem}; ` +
      'starting the proxy anyway, it holds the port until you sign in'
  );
}

/**
 * Adopts the state's daemon when it is alive, a profile's (never the local folder's) and not of an older CLI (or
 * `acceptOlder`): seeds the connection record and re-points Claude Code's OTLP endpoint at it.
 */
async function adoptLiveDaemon(state: DaemonState | null, acceptOlder: boolean): Promise<boolean> {
  if (!state || !isProfileDaemon(state) || !(await isDaemonAlive(state))) return false;
  if (!acceptOlder && (await isOlderDaemon(state))) return false;
  await seedConnectionRecord(state);
  await refreshClaudeCodeOtlpEndpoint(state);
  return true;
}

/**
 * Starts the daemon for the profile on `port`. With `stopOlder` the live older daemon read under the lock is
 * stopped first; `ensureDaemon` then adopts a live daemon it still finds (one an older install's hook, which
 * takes no lock, started after that read).
 */
async function startDaemon(
  name: string,
  config: LoadedConfig,
  projectBinding: Awaited<ReturnType<typeof reportDaemonProfileIdentity>>,
  port: number,
  stopOlder: boolean
): Promise<void> {
  const requested = buildRequestedConfig(name, config, projectBinding, port);
  if (stopOlder) await stopDaemon({ unprovenPause: true });
  const { state: live, startedInThisRun } = await ensureDaemon(requested, config, false, false, true, true);
  if (!startedInThisRun) await seedConnectionRecord(live);
  await refreshClaudeCodeOtlpEndpoint(live);
}

/**
 * Hook cold start. A live daemon of this CLI's version or a newer one is adopted without the lock,
 * whatever else differs. Otherwise, under the daemon lock and after reading the state again: a live
 * daemon that is not older is adopted; a state that names its upstream — of a live older daemon, or of
 * a daemon that is no longer alive — brings the daemon back from that state (`startFromState`); with
 * no such state the daemon starts on the profile `proxy connect` recorded in proxy-connection.json,
 * never on the cwd's active profile (with no record nothing starts: `proxy connect` names the profile),
 * its project from the loaded config; a live older
 * daemon is stopped first, once that profile is loaded and a start is due. When `agentName`
 * is Claude Code's hook adapter and `event` is one of {@link ADOPT_OLDER_DAEMON_EVENTS}, a live older daemon
 * is adopted as it is; every other agent, and a call without an event (the Claude launcher), replaces it.
 *
 * A recorded profile that is not found or has no baseUrl starts the daemon from the stored project record when there
 * is one (`startFromRecord`). Hooks run as a background side effect on every tracked project, so an unusable profile
 * with no such record is warned and skipped rather than thrown, and nothing here writes to the console or
 * exits: a hook's stdout is the agent's protocol channel. Missing or expired SSO credentials do not
 * stop the start: the daemon holds its port and answers 401 until the user signs in, and then swaps
 * the real proxy in by itself. A lock still held after its budget throws to the caller, which goes
 * on without the daemon.
 * @throws {ToolExecutionError} when the pid on Windows cannot be proven to be the proxy daemon
 */
export async function ensureOtlpProxy(agentName: string, event?: string): Promise<void> {
  const acceptOlder =
    agentName === CLAUDE_CODE_OTLP_AGENT_NAME && event !== undefined && ADOPT_OLDER_DAEMON_EVENTS.has(event);
  if (await adoptLiveDaemon(await readState(), acceptOlder)) return;

  await withDaemonLock(DAEMON_LOCK_HOOK_BUDGET_MS, async () => {
    const state = await readState();
    if (await adoptLiveDaemon(state, acceptOlder)) return;
    // The machine moved to the local folder since this hook resolved its collection: its daemon is the local one's.
    if (await localBackground()) return;
    // An unreadable stored destination gives no analytics values: nothing starts and the hook holds its batch.
    const stored = await readStoredDestination();
    if (stored.kind === 'unreadable') {
      logger.warn(`[ensureOtlpProxy] proxy not started: the background destination record is unreadable (${storedDestinationPath()})`);
      return;
    }
    const port = await requestedDaemonPort();
    // The one target order (cold-start-target.ts), on the state read under the lock.
    const target = await startTargetOf(state);
    if (!target) {
      logger.debug('[ensureOtlpProxy] no proxy connection recorded; proxy not started (run codemie proxy connect)');
      return;
    }
    if (target.kind === 'state') {
      logger.info(`[ensureOtlpProxy] starting the proxy from its last state (profile: ${target.profile})`);
      await startFromState(target.state as RestartableState, port, { unprovenPause: true });
      return;
    }
    // Not adopted above, so a daemon still alive here is an older one this event does not accept.
    const stopOlder = state !== null && (await isDaemonAlive(state));
    await coldStartOnRecord(target.profile, port, stopOlder, stored.kind === 'stored' ? stored.value : null);
  });
}

/** Whether the machine's background collection is the local folder's, asked anew. */
async function localBackground(): Promise<boolean> {
  const [{ backgroundCollection }, { isLocalCollection }] = await Promise.all([
    import('@/cli/commands/shared/analytics-collection/resolve.js'),
    import('@/cli/commands/shared/analytics-collection/local.js'),
  ]);
  return isLocalCollection(await backgroundCollection());
}

/**
 * Cold start on the profile `proxy connect` recorded, on `port`; with `stopOlder` the live older daemon is
 * stopped right before the start. A recorded profile that is not found or has no baseUrl starts the daemon from
 * `stored`, the stored project record, when there is one (`startFromRecord`); else nothing starts.
 */
async function coldStartOnRecord(name: string, port: number, stopOlder: boolean, stored: StoredDestination | null): Promise<void> {
  try {
    const { scope, config, skipReason, profileDir } = await resolveColdStartProfile(name);
    if (!config && stored && startsFromRecord(skipReason)) {
      await startFromRecord(name, stored, port, stopOlder, skipReason);
      return;
    }
    if (!config) {
      logger.warn(
        `[ensureOtlpProxy] proxy not started (profile: ${name}${scope ? `, ${scope}` : ''}): ${skipReason}`
      );
      return;
    }

    const credentialsProblem = await ssoCredentialsProblem(config, name);
    if (credentialsProblem) warnStartingWithoutCredentials(name, credentialsProblem, scope);

    logger.info(`[ensureOtlpProxy] cold start (profile: ${name}, ${scope} scope)`);
    // An unowned profile is only logged here, never printed or prompted.
    const projectBinding = await reportDaemonProfileIdentity(config, 'hook', profileDir);
    await startDaemon(name, config, projectBinding, port, stopOlder);
  } catch (error) {
    logger.warn(`[ensureOtlpProxy] cold start failed (profile: ${name})`, ...sanitizeLogArgs(error));
    throw error;
  }
}

/**
 * Starts the daemon from the stored project record, for a recorded profile that is gone: target URL = the record's
 * environment, provider `ai-run-sso`, the recorded name, no request project — the record's project is the analytics
 * project, never a daemon's —, the analytics addresses as `daemonAnalyticsOf` gives them. Missing credentials do not
 * stop the start: the daemon holds its port until the user signs in at the record's login address.
 */
async function startFromRecord(name: string, stored: StoredDestination, port: number, stopOlder: boolean, why: string): Promise<void> {
  const config = profileConfigOfRecord(name, stored);
  const credentialsProblem = await ssoCredentialsProblem(config, name);
  if (credentialsProblem) warnStartingWithoutCredentials(name, credentialsProblem);
  logger.info(`[ensureOtlpProxy] cold start from the background destination (profile: ${name}, ${why})`);
  await startDaemon(name, config, undefined, port, stopOlder);
}
