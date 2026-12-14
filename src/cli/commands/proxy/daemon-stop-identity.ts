import { readFile, unlink } from 'node:fs/promises';
import os from 'node:os';
import { join } from 'node:path';
import { getCodemieHome } from '../../../utils/paths.js';
import { logger } from '../../../utils/logger.js';
import { sanitizeLogArgs } from '../../../utils/security.js';
import { fetchProxyHealth } from './health-check.js';
import { NO_LISTENER_REASONS, RESTART_IN_PROGRESS_REASON } from './health-reasons.js';
import type { DaemonState } from './daemon-manager.js';
import { writeJsonFileAtomic } from '@/utils/atomic-write.js';
import { ToolExecutionError } from '@/utils/errors.js';
import { comparePrereleaseVersions } from '@/utils/version-utils.js';

/** The last stop on Windows that could not prove the state's pid is the daemon: `{ pid, port, startedAt, at, cause }`. */
const UNPROVEN_STOP_FILE = join(getCodemieHome(), 'proxy-daemon-unproven.json');

/**
 * How long a stop on Windows waits for the daemon's `/health`: a refused loopback connection on Windows is reported to
 * take 1–2 s, past the shallow deadline, and a refusal must not be read as no answer.
 */
export const STOP_IDENTITY_TIMEOUT_MS = 5_000;

/**
 * The pause before a stop on Windows asks `/health` once more after a refusal; a daemon whose listener is down for a
 * restart is told apart by the mark it records in its state, read after the second refusal.
 */
const STOP_REFUSED_RETRY_MS = 1_500;

/** How long a hook's stop on Windows repeats a not-proven stop from its record instead of asking `/health` again. */
const UNPROVEN_STOP_PAUSE_MS = 30_000;

type StopIdentity = { kind: 'daemon' } | { kind: 'not-daemon' } | { kind: 'unproven'; cause: string };

interface UnprovenStop {
  pid: number;
  port: number;
  startedAt: string;
  at: string;
  cause: string;
}

/**
 * One `/health` of a stop on Windows: the daemon, not the daemon, a refused connection, or no answer within the
 * deadline.
 */
async function askStopHealth(
  state: Pick<DaemonState, 'pid' | 'port' | 'version'>
): Promise<'daemon' | 'not-daemon' | 'refused' | 'no-answer'> {
  let res: Response;
  try {
    res = await fetchProxyHealth(state.port, undefined, STOP_IDENTITY_TIMEOUT_MS);
  } catch (error) {
    return (error as { cause?: { code?: unknown } }).cause?.code === 'ECONNREFUSED' ? 'refused' : 'no-answer';
  }
  if (res.status !== 200) return 'not-daemon';
  let body: unknown;
  try {
    body = await res.json();
  } catch (error) {
    // A body that is not JSON is another program's; a body read cut by the deadline or a reset is no answer.
    return error instanceof SyntaxError ? 'not-daemon' : 'no-answer';
  }
  if (typeof body !== 'object' || body === null) return 'not-daemon';
  const reply = body as { status?: unknown; port?: unknown; pid?: unknown };
  if (reply.status !== 'ok' || reply.port !== state.port) return 'not-daemon';
  if ('pid' in reply) return reply.pid === state.pid ? 'daemon' : 'not-daemon';
  // `/health` names its pid since 0.16.5: an answer without one is the daemon only for a state of an earlier CLI.
  const version: unknown = state.version;
  const older = version === undefined || (typeof version === 'string' && comparePrereleaseVersions(version, '0.16.5') === -1);
  return older ? 'daemon' : 'not-daemon';
}

/**
 * Whether the state's pid is the proxy daemon, by its `/health` on the state's port, for a stop on Windows (no start
 * time to compare there). A refusal is asked once more after {@link STOP_REFUSED_RETRY_MS}; refused twice it is not the
 * daemon, unless the state `readCurrent` reads after the refusals, of the same pid and `startedAt`, has a
 * `healthReason` that records a restart in progress or a failed one (a daemon with no listener; it marks before closing
 * its listener), or `afterSigterm` (the ask before the SIGKILL, of a pid proven before its SIGTERM): not proven. No
 * answer within {@link STOP_IDENTITY_TIMEOUT_MS} is not proven. A state started before the machine's boot is never not
 * proven: its daemon cannot have survived the reboot. Unlike `answersOnOwnPort`, an answer with no `pid` proves a
 * daemon of a CLI before 0.16.5: a stop has to prove that daemon to replace it at an update, while liveness only reads.
 */
async function windowsDaemonIdentity(
  state: Pick<DaemonState, 'pid' | 'port' | 'version' | 'startedAt'>,
  readCurrent: () => Promise<DaemonState | null>,
  afterSigterm: boolean
): Promise<StopIdentity> {
  const startedAt = Date.parse(state.startedAt);
  const beforeBoot = Number.isFinite(startedAt) && startedAt < Date.now() - os.uptime() * 1000;
  const notProven = (cause: string): StopIdentity => (beforeBoot ? { kind: 'not-daemon' } : { kind: 'unproven', cause });

  let answer = await askStopHealth(state);
  if (answer === 'refused') {
    await new Promise<void>(r => setTimeout(r, STOP_REFUSED_RETRY_MS));
    answer = await askStopHealth(state);
    if (answer === 'refused') {
      if (afterSigterm) return notProven(`port ${state.port} refuses connections after SIGTERM`);
      const current = await readCurrent();
      const reason = current?.pid === state.pid && current.startedAt === state.startedAt ? current.healthReason : undefined;
      if (typeof reason !== 'string' || !NO_LISTENER_REASONS.some(prefix => reason.startsWith(prefix))) return { kind: 'not-daemon' };
      return notProven(
        reason.startsWith(RESTART_IN_PROGRESS_REASON)
          ? `port ${state.port} refuses connections while the daemon's state records a restart in progress`
          : `port ${state.port} refuses connections and the daemon's state records a failed restart`
      );
    }
  }
  if (answer === 'no-answer') return notProven(`no answer on port ${state.port} within ${STOP_IDENTITY_TIMEOUT_MS / 1000} s`);
  return { kind: answer };
}

function unprovenStopError(pid: number, cause: string): ToolExecutionError {
  return new ToolExecutionError(
    'proxy-daemon',
    `the process at pid ${pid} could not be confirmed as the proxy daemon (${cause}), so it was not stopped; ` +
      'if Task Manager shows it as node.exe running CodeMie, end it, else restart Windows; then run the command again'
  );
}

/** The record of a not-proven stop of the state's daemon younger than {@link UNPROVEN_STOP_PAUSE_MS}, else null. */
async function recentUnprovenStop(state: Pick<DaemonState, 'pid' | 'startedAt'>): Promise<UnprovenStop | null> {
  let record: UnprovenStop;
  try {
    record = JSON.parse(await readFile(UNPROVEN_STOP_FILE, 'utf-8')) as UnprovenStop;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      logger.debug('[daemon-stop-identity] the not-proven stop record was not read', ...sanitizeLogArgs({ err: String(error) }));
    }
    return null;
  }
  if (record?.pid !== state.pid || record.startedAt !== state.startedAt) return null;
  const age = Date.now() - Date.parse(record.at);
  return age >= 0 && age < UNPROVEN_STOP_PAUSE_MS ? record : null;
}

async function writeUnprovenStop(state: Pick<DaemonState, 'pid' | 'port' | 'startedAt'>, cause: string): Promise<void> {
  const record: UnprovenStop = { pid: state.pid, port: state.port, startedAt: state.startedAt, at: new Date().toISOString(), cause };
  try {
    await writeJsonFileAtomic(UNPROVEN_STOP_FILE, record);
  } catch (error) {
    logger.debug('[daemon-stop-identity] the not-proven stop record was not written', ...sanitizeLogArgs({ err: String(error) }));
  }
}

/** Deletes the not-proven stop record; a missing record is no error, any other failure is logged at debug. */
export async function removeUnprovenStop(): Promise<void> {
  try {
    await unlink(UNPROVEN_STOP_FILE);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      logger.debug('[daemon-stop-identity] the not-proven stop record was not removed', ...sanitizeLogArgs({ err: String(error) }));
    }
  }
}

/**
 * On Windows, asked right before each signal: whether the state's pid is the daemon (`windowsDaemonIdentity`). A pid
 * not proven gets no signal: its record is written and the stop throws, the state kept. With `unprovenPause` a record
 * of the same pid and `startedAt` younger than {@link UNPROVEN_STOP_PAUSE_MS} throws at once, with no request.
 * `readCurrent` reads the state file as it is now. `afterSigterm` marks the ask before the SIGKILL.
 */
export async function provenOnWindows(
  state: DaemonState,
  readCurrent: () => Promise<DaemonState | null>,
  unprovenPause: boolean,
  afterSigterm = false
): Promise<boolean> {
  if (unprovenPause) {
    const recent = await recentUnprovenStop(state);
    if (recent) throw unprovenStopError(state.pid, `${recent.cause}, at ${recent.at}`);
  }
  const identity = await windowsDaemonIdentity(state, readCurrent, afterSigterm);
  if (identity.kind === 'unproven') {
    await writeUnprovenStop(state, identity.cause);
    throw unprovenStopError(state.pid, identity.cause);
  }
  return identity.kind === 'daemon';
}

/**
 * The graceful part of `stopDaemon`: SIGTERM, then up to 5 s for the pid to go. True when the stop is over: the pid gone,
 * `ESRCH` / `EPERM` on the SIGTERM, or, on Windows, not the daemon at the ask before the SIGKILL; false when the caller
 * escalates to SIGKILL. `isPidAlive` is the stop's own liveness check of the pid.
 */
export async function terminateGracefully(
  state: DaemonState,
  readCurrent: () => Promise<DaemonState | null>,
  isPidAlive: (pid: number) => boolean
): Promise<boolean> {
  // 1. Graceful: SIGTERM, wait up to 5s.
  try {
    process.kill(state.pid, 'SIGTERM');
  } catch (error) {
    // ESRCH: gone since the check; EPERM: the pid now belongs to another user — not our daemon either way
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'ESRCH' && code !== 'EPERM') throw error;
    return true;
  }
  // The caller has proven the identity before this SIGTERM; the waits watch the pid alone, with no `ps` or `/health`
  // per tick.
  for (let i = 0; i < 50; i++) {
    await new Promise<void>(r => setTimeout(r, 100));
    if (!isPidAlive(state.pid)) return true;
  }
  // On Windows the pid may have been reused during the wait: it is proven again before the SIGKILL.
  if (process.platform === 'win32' && !(await provenOnWindows(state, readCurrent, false, true))) return true;

  // 2. Escalate: SIGKILL so a wedged daemon can never block the next connect.
  logger.warn(
    '[daemon-stop-identity] Daemon ignored SIGTERM; escalating to SIGKILL',
    ...sanitizeLogArgs({ pid: state.pid })
  );
  return false;
}
