import { writeFile, readFile, unlink, rename } from 'node:fs/promises';
import type { ProjectBindingState } from '../../../utils/project-binding.js';
import { isAbsolute, join } from 'node:path';
import { getCodemieHome } from '../../../utils/paths.js';
import { logger } from '../../../utils/logger.js';
import { sanitizeLogArgs } from '../../../utils/security.js';
import { isOwnerAlive, processStartedAt } from '../../../utils/processes.js';
import { fetchProxyHealth } from './health-check.js';
import { provenOnWindows, removeUnprovenStop, terminateGracefully } from './daemon-stop-identity.js';
import { daemonEntry, launchDaemonProcess } from './daemon-process.js';

export { DAEMON_CONSENT_PROTOCOL, isOlderDaemon, isOlderVersionDaemon, lacksConsentProtocol } from './daemon-compat.js';

/**
 * Upper bound on how long `spawnDaemon` waits for the daemon to become ready. Exported so
 * callers that race their own timeout against a spawn (e.g. the Claude plugin's pre-spawn
 * OTLP endpoint refresh, EPMCDME-16647) can derive their budget from this one instead of
 * guessing at a separate magic number that can drift out of sync with it.
 */
export const DAEMON_READY_TIMEOUT_MS = 5_000;

/** The gateway key a daemon is spawned with when the caller names none. */
export const DEFAULT_GATEWAY_KEY = 'codemie-proxy';

export interface DaemonState {
  pid: number;
  port: number;
  url: string;
  profile: string;
  gatewayKey: string;
  targetUrl?: string;
  provider?: string;
  project?: string;
  /** Binding state `project` was resolved with at start (absent in state files from older CLIs). */
  projectBinding?: ProjectBindingState;
  model?: string;
  syncApiUrl?: string;
  syncCodeMieUrl?: string;
  /** Version of the CLI that started the daemon (absent in state files from older CLIs). */
  version?: string;
  /** Consent protocol the daemon enforces; absent in state files from older daemons. */
  consentProtocol?: number;
  /** When the daemon noticed Claude Desktop connected to it; absent while it is not. Written by the daemon alone. */
  desktopConnectedSince?: string;
  /** `'local'` for the daemon of the local folder (no upstream, no profile); absent for a daemon of a profile. */
  mode?: 'local';
  startedAt: string;
  // Health tracking (written by the daemon's watcher; all optional and
  // backward-compatible — absent means "unknown / assume ok").
  health?: 'ok' | 'unhealthy';
  healthReason?: string;
  lastHealthyAt?: string;
  lastRecoveryAt?: string;
  recoveryAttempts?: number;
}

/**
 * The last daemon start, persisted in proxy-connection.json (no secrets, URL, model, provider or project): its
 * profile, the port the clients were connected with and `profileDir`, the absolute path of the folder whose own config
 * holds that profile (absent for a global profile). The legacy identity fields are kept as an older CLI left them,
 * read for the daemon's default client and never written.
 */
export interface ProxyConnectionRecord {
  version: 1;
  profile: string;
  updatedAt: string;
  port?: number;
  profileDir?: string;
  clientType?: string;
  telemetryMode?: 'none' | 'claude-desktop';
}

export const DEFAULT_STATE_FILE = join(getCodemieHome(), 'proxy-daemon.json');
export const CONNECTION_FILE = join(getCodemieHome(), 'proxy-connection.json');

/** The `startedAt` a daemon writes into its state: the start of its own process. */
export function daemonStartedAt(): string {
  return new Date(processStartedAt()).toISOString();
}

/** The daemon is always the user's own process: any `kill(pid, 0)` error, EPERM included, means it is gone. */
function isDaemonPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Whether a CodeMie proxy answers the shallow `/health` on `port` reporting both that port and `pid` as its own. */
async function answersOnOwnPort(port: number, pid: number): Promise<boolean> {
  try {
    const res = await fetchProxyHealth(port);
    if (!res.ok) return false;
    const body = (await res.json()) as { status?: unknown; port?: unknown; pid?: unknown };
    return body.status === 'ok' && body.port === port && body.pid === pid;
  } catch {
    return false;
  }
}

/**
 * Whether the state's daemon still runs: its pid alive as the user's own process, then its start time
 * matching the recorded one. A dead daemon's pid reused by a later process of the same user has a later
 * start; a state without a parsable `startedAt`, or on Windows, is judged by its pid alone. A live pid that
 * fails the start check (a wall-clock step skews it) still counts when the proxy answers on the state's port.
 */
export async function isDaemonAlive(state: Pick<DaemonState, 'pid' | 'startedAt' | 'port'>): Promise<boolean> {
  if (!isDaemonPidAlive(state.pid)) return false;
  if (process.platform === 'win32') return true;
  const startedAt = Date.parse(state.startedAt);
  if (await isOwnerAlive({ pid: state.pid, ...(Number.isFinite(startedAt) && { startedAt }) })) return true;
  return answersOnOwnPort(state.port, state.pid);
}

export async function readState(stateFile: string = DEFAULT_STATE_FILE): Promise<DaemonState | null> {
  try {
    const raw = await readFile(stateFile, 'utf-8');
    return JSON.parse(raw) as DaemonState;
  } catch {
    return null;
  }
}

/** The state as a stop re-reads it: the state, null for a missing file, `'unreadable'` for any other read error or a parse error. */
export type StopStateRead = DaemonState | null | 'unreadable';

/**
 * Reads the state for a stop's re-read, where a file the daemon is renaming over (EBUSY / EPERM on Windows) must not
 * pass for a missing one.
 */
export async function readStateForStop(stateFile: string = DEFAULT_STATE_FILE): Promise<StopStateRead> {
  let raw: string;
  try {
    raw = await readFile(stateFile, 'utf-8');
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? null : 'unreadable';
  }
  try {
    return JSON.parse(raw) as DaemonState;
  } catch {
    return 'unreadable';
  }
}

export async function writeState(
  state: DaemonState,
  stateFile: string = DEFAULT_STATE_FILE
): Promise<void> {
  // Per process: two CLI runs writing at once never rename each other's half-written file.
  const tmp = `${stateFile}.${process.pid}.tmp`;
  await writeFile(tmp, JSON.stringify(state, null, 2), 'utf-8');
  await rename(tmp, stateFile);
}

/** Reads and parses the record file into a plain object; null (with a warning unless absent) otherwise. */
async function readRecordObject(file: string): Promise<Record<string, unknown> | null> {
  let raw: string;
  try {
    raw = await readFile(file, 'utf-8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      logger.warn('[daemon-manager] Cannot read proxy-connection.json', ...sanitizeLogArgs(error));
    }
    return null;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    logger.warn('[daemon-manager] Ignoring proxy-connection.json: not valid JSON', ...sanitizeLogArgs(error));
    return null;
  }

  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    logger.warn('[daemon-manager] Ignoring proxy-connection.json: not a JSON object');
    return null;
  }

  return parsed as Record<string, unknown>;
}

/** Validates the profile and keeps only well-typed identity fields, warning about each dropped one. */
function normalizeConnectionRecord(data: Record<string, unknown>): ProxyConnectionRecord | null {
  if (typeof data.profile !== 'string' || data.profile === '') {
    logger.warn('[daemon-manager] Ignoring proxy-connection.json: missing or empty profile');
    return null;
  }

  const record: ProxyConnectionRecord = {
    version: 1,
    profile: data.profile,
    updatedAt: typeof data.updatedAt === 'string' ? data.updatedAt : ''
  };

  if (typeof data.clientType === 'string') {
    record.clientType = data.clientType;
  } else if (data.clientType !== undefined) {
    logger.warn('[daemon-manager] Dropping proxy-connection.json field "clientType": not a string');
  }

  if (data.telemetryMode === 'none' || data.telemetryMode === 'claude-desktop') {
    record.telemetryMode = data.telemetryMode;
  } else if (data.telemetryMode !== undefined) {
    logger.warn('[daemon-manager] Dropping proxy-connection.json field "telemetryMode": unsupported value');
  }

  if (typeof data.port === 'number' && Number.isInteger(data.port) && data.port > 0 && data.port < 65536) {
    record.port = data.port;
  } else if (data.port !== undefined) {
    logger.warn('[daemon-manager] Dropping proxy-connection.json field "port": not a valid port');
  }

  if (typeof data.profileDir === 'string' && data.profileDir !== '' && isAbsolute(data.profileDir)) {
    record.profileDir = data.profileDir;
  } else if (data.profileDir !== undefined) {
    logger.warn('[daemon-manager] Dropping proxy-connection.json field "profileDir": not an absolute path');
  }

  return record;
}

/**
 * Reads the proxy connection record. A missing file is `null`; so is anything that is not a
 * JSON object with a non-empty string `profile` (with a warning giving the reason). Wrongly
 * typed optional fields are dropped with a warning naming the field.
 */
export async function readConnectionRecord(
  file: string = CONNECTION_FILE
): Promise<ProxyConnectionRecord | null> {
  const data = await readRecordObject(file);
  return data ? normalizeConnectionRecord(data) : null;
}

let connectionTmpCounter = 0;

/** The current record file as a plain object, or empty when missing or unreadable (silent). */
async function readExistingRecord(file: string): Promise<Record<string, unknown>> {
  try {
    const parsed: unknown = JSON.parse(await readFile(file, 'utf-8'));
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Missing or unreadable — start from an empty record
  }
  return {};
}

/**
 * Merges the daemon's profile (and `port`, when given) over the existing record, keeping every other field.
 * `profileDir`: a string is written, `null` removes it, absent keeps the existing one — unless the profile changes, which
 * drops it.
 */
function buildConnectionRecord(
  existing: Record<string, unknown>,
  state: DaemonState,
  port: number | undefined,
  profileDir: string | null | undefined
): Record<string, unknown> {
  const record: Record<string, unknown> = {
    ...existing,
    version: 1,
    profile: state.profile,
    ...(port !== undefined ? { port } : {}),
    updatedAt: new Date().toISOString()
  };
  if (typeof profileDir === 'string') record.profileDir = profileDir;
  else if (profileDir === null || existing.profile !== state.profile) delete record.profileDir;
  return record;
}

/** Replaces the record file by tmp + rename; false (with a warning) when that fails. Never throws. */
async function replaceRecordFile(record: Record<string, unknown>, file: string): Promise<boolean> {
  const tmp = `${file}.${process.pid}.${++connectionTmpCounter}.tmp`;
  try {
    await writeFile(tmp, JSON.stringify(record, null, 2), 'utf-8');
    await rename(tmp, file);
    return true;
  } catch (error) {
    logger.warn('[daemon-manager] Failed to write proxy-connection.json', ...sanitizeLogArgs(error));
    try {
      await unlink(tmp);
    } catch {
      // Nothing to clean up
    }
    return false;
  }
}

/**
 * Records a daemon start: the daemon's profile, and `options.port` when given (else the record's port stays);
 * `options.profileDir` as `buildConnectionRecord` takes it. `profile` is what the caller asked for; the write is refused
 * (false) when the daemon state disagrees. Never throws.
 */
export async function writeConnectionRecord(
  state: DaemonState,
  profile: string,
  options: { port?: number; profileDir?: string | null } = {},
  file: string = CONNECTION_FILE
): Promise<boolean> {
  if (state.profile !== profile) {
    logger.warn(
      `[daemon-manager] Not recording proxy-connection.json: daemon profile "${state.profile}" differs from requested profile "${profile}"`
    );
    return false;
  }
  return replaceRecordFile(buildConnectionRecord(await readExistingRecord(file), state, options.port, options.profileDir), file);
}

/** Sets the port of an existing valid record and nothing else; with no record nothing is written. Never throws. */
export async function writeConnectionPort(port: number, file: string = CONNECTION_FILE): Promise<boolean> {
  if (!(await readConnectionRecord(file))) return false;
  return replaceRecordFile({ ...(await readExistingRecord(file)), port }, file);
}

/**
 * Removes `clientType` and `telemetryMode`, the client identity an older CLI wrote, from an existing valid record,
 * every other field kept; a record without them, or no valid record, is not written. Never throws.
 */
export async function clearLegacyClientIdentity(file: string = CONNECTION_FILE): Promise<boolean> {
  if (!(await readConnectionRecord(file))) return false;
  const record = await readExistingRecord(file);
  if (!('clientType' in record) && !('telemetryMode' in record)) return false;
  delete record.clientType;
  delete record.telemetryMode;
  return replaceRecordFile(record, file);
}

/**
 * Whether the record file holds `clientType` or `telemetryMode`, the client identity an older CLI wrote, whatever
 * their values; false for no record and an unreadable one. Never throws.
 */
export async function hasLegacyClientIdentity(file: string = CONNECTION_FILE): Promise<boolean> {
  const record = await readExistingRecord(file);
  return 'clientType' in record || 'telemetryMode' in record;
}

/** The port a start records: the one it asked for, once the daemon runs on it, when the record has none. */
async function startPortToRecord(asked: number | undefined, state: DaemonState): Promise<number | undefined> {
  if (asked === undefined || state.port !== asked) return undefined;
  return (await readConnectionRecord())?.port === undefined ? asked : undefined;
}

/** Creates the connection record from a running daemon when none (valid) exists yet. */
export async function seedConnectionRecord(
  state: DaemonState,
  file: string = CONNECTION_FILE
): Promise<void> {
  if (await readConnectionRecord(file)) return;
  if (await writeConnectionRecord(state, state.profile, {}, file)) {
    logger.info(`Seeding proxy-connection.json from the running daemon (profile: ${state.profile})`);
  }
}

/** Removes the state file; for the default state file the record of a not-proven stop goes with it. */
export async function clearState(stateFile: string = DEFAULT_STATE_FILE): Promise<void> {
  try {
    await unlink(stateFile);
  } catch {
    // Already gone — no-op
  }
  if (stateFile === DEFAULT_STATE_FILE) await removeUnprovenStop();
}

/** The daemon's status; the state of a daemon that is no longer alive is deleted. Called under the daemon lock only. */
export async function checkStatus(
  stateFile: string = DEFAULT_STATE_FILE
): Promise<{ running: boolean; state: DaemonState | null }> {
  const state = await readState(stateFile);
  if (!state) return { running: false, state: null };

  if (!(await isDaemonAlive(state))) {
    await clearState(stateFile);
    return { running: false, state: null };
  }

  return { running: true, state };
}

/** The daemon's status for a command that only reads it: a daemon that is not alive reads as stopped, its file stays. */
export async function readDaemonStatus(
  stateFile: string = DEFAULT_STATE_FILE
): Promise<{ running: boolean; state: DaemonState | null }> {
  const state = await readState(stateFile);
  return state && (await isDaemonAlive(state)) ? { running: true, state } : { running: false, state: null };
}

export interface SpawnOptions {
  targetUrl: string;
  provider: string;
  profile: string;
  port?: number;
  gatewayKey?: string;
  model?: string;
  project?: string;
  projectBinding?: ProjectBindingState;
  syncApiUrl?: string;
  syncCodeMieUrl?: string;
  /** Record this start's profile in proxy-connection.json (default true). Not passed to the daemon. */
  writeRecord?: boolean;
  /** The record's `profileDir`, as `writeConnectionRecord` takes it; ignored with `writeRecord: false`. Not passed to the daemon. */
  profileDir?: string | null;
  /**
   * With `writeRecord: false`: still record `port` as the record's port once the daemon runs on it, when the
   * record has none (default true). Not passed to the daemon.
   */
  recordPort?: boolean;
}

export async function spawnDaemon(opts: SpawnOptions): Promise<DaemonState> {
  const stateFile = DEFAULT_STATE_FILE;
  const gatewayKey = opts.gatewayKey ?? DEFAULT_GATEWAY_KEY;
  const daemonBin = daemonEntry();

  const args = [
    '--target-url', opts.targetUrl,
    '--provider', opts.provider,
    '--profile', opts.profile,
    '--gateway-key', gatewayKey,
    ...(opts.model ? ['--model', opts.model] : []),
    ...(opts.project ? ['--project', opts.project] : []),
    ...(opts.projectBinding ? ['--project-binding', opts.projectBinding] : []),
    '--state-file', stateFile,
    ...(opts.port ? ['--port', String(opts.port)] : []),
    ...(opts.syncApiUrl ? ['--sync-api-url', opts.syncApiUrl] : []),
    ...(opts.syncCodeMieUrl ? ['--sync-codemie-url', opts.syncCodeMieUrl] : []),
  ];

  // The gateway key is deliberately absent: sanitizeLogArgs redacts by key name and `gatewayKey` matches none of its patterns.
  logger.debug(
    '[daemon-manager] Spawning daemon',
    ...sanitizeLogArgs({
      daemonBin,
      targetUrl: opts.targetUrl,
      provider: opts.provider,
      profile: opts.profile,
      port: opts.port,
      model: opts.model,
      project: opts.project,
      syncApiUrl: opts.syncApiUrl,
      syncCodeMieUrl: opts.syncCodeMieUrl
    })
  );

  const state = await launchDaemonProcess(args);
  const port = await startPortToRecord(opts.port, state);
  if (opts.writeRecord !== false) {
    await writeConnectionRecord(state, opts.profile, { port, profileDir: opts.profileDir });
  } else if (opts.recordPort !== false && port !== undefined) {
    await writeConnectionPort(port);
  }
  return state;
}

export interface StopDaemonOptions {
  /** False: SIGKILL at once, so an older daemon's last spool flush never sends under rules this CLI no longer applies; a Windows SIGTERM runs no shutdown work either. */
  graceful?: boolean;
  /** A hook's stop on Windows: a not-proven stop of the same daemon within 30 s is repeated from its record, no `/health` asked. */
  unprovenPause?: boolean;
}

/**
 * Stops the running daemon: SIGTERM first, SIGKILL after 5 s. Answers false only when its pid is still alive after the
 * SIGKILL wait. The state is cleared once the daemon is gone; when it is not, a graceful stop that sent its SIGKILL clears
 * it anyway (a wedged daemon never blocks the next connect) and `graceful: false` keeps it, so a retry finds that daemon.
 * On Windows a signal goes only to a daemon its `/health` proves, asked before each signal: a pid not the daemon is a
 * stale state, cleared (true); one not proven is not signalled, its state kept; after SIGTERM a pid gone ends the stop (true).
 * @throws {ToolExecutionError} when the pid on Windows cannot be proven to be the proxy daemon
 */
export async function stopDaemon(options: StopDaemonOptions = {}): Promise<boolean> {
  const stateFile = DEFAULT_STATE_FILE;
  const state = await readState(stateFile);
  if (!state) {
    await removeUnprovenStop();
    return true;
  }

  if (!(await isDaemonAlive(state))) {
    await clearState(stateFile);
    return true;
  }
  const readCurrent = () => readStateForStop(stateFile);
  if (process.platform === 'win32' && !(await provenOnWindows(state, readCurrent, options.unprovenPause === true))) {
    await clearState(stateFile);
    return true;
  }

  if (options.graceful !== false && (await terminateGracefully(state, readCurrent, isDaemonPidAlive))) {
    await clearState(stateFile);
    return true;
  }
  try {
    process.kill(state.pid, 'SIGKILL');
  } catch {
    // Already gone between the check and the signal — fine.
  }
  let gone = false;
  for (let i = 0; i < 20 && !gone; i++) {
    await new Promise<void>(r => setTimeout(r, 100));
    gone = !isDaemonPidAlive(state.pid);
  }

  if (!gone && options.graceful === false) {
    // Exit is not established: the state is kept, so the next command still finds this daemon and does not take its
    // absence for a stop (a consent refusal stored then would be ignored by a daemon that can still send).
    logger.warn(
      '[daemon-manager] Daemon still alive after SIGKILL; its state is kept',
      ...sanitizeLogArgs({ pid: state.pid })
    );
    return false;
  }

  // 3. Clear state — the SIGKILL'd process won't run its own cleanup.
  await clearState(stateFile);
  return gone;
}
