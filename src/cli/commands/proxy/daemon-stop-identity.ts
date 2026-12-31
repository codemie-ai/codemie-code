import { readFile, unlink } from 'node:fs/promises';
import os from 'node:os';
import { join } from 'node:path';
import { getCodemieHome } from '@/utils/paths.js';
import { logger } from '@/utils/logger.js';
import { sanitizeLogArgs } from '@/utils/security.js';
import { fetchProxyHealth } from './health-check.js';
import { NO_LISTENER_REASONS, RESTART_IN_PROGRESS_REASON } from './health-reasons.js';
import type { DaemonState } from './daemon-manager.js';
import { writeJsonFileAtomic } from '@/utils/atomic-write.js';
import { ToolExecutionError } from '@/utils/errors.js';
import { comparePrereleaseVersions } from '@/utils/version-utils.js';

/** The state as a stop re-reads it: the state, null for a missing file, `'unreadable'` for any other read error or a parse error. */
export type StopStateRead = DaemonState | null | 'unreadable';

/**
 * Reads the state for a stop's re-read, where a file the daemon is renaming over (EBUSY / EPERM on Windows) must not
 * pass for a missing one.
 */
export async function readStateForStop(stateFile: string): Promise<StopStateRead> {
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

/**
 * How much older than the computed boot a state has to be to count as started before it: a forward clock correction
 * after the boot moves the computed boot later, and must not make a live daemon's state look older than the boot.
 */
const BOOT_SKEW_MARGIN_MS = 60_000;

type StopIdentity = { kind: 'daemon' } | { kind: 'not-daemon' } | { kind: 'unproven'; cause: string };

type StopHealthAnswer = { kind: 'daemon' | 'not-daemon' | 'refused' } | { kind: 'no-answer'; cause: string };

interface UnprovenStop {
  pid: number;
  port: number;
  startedAt: string;
  at: string;
  cause: string;
}

/**
 * The cause of a request or body read of a stop's `/health` that failed: the deadline is no answer within it; any
 * other failure is named by its cause's code, else its own code, else its `name` and `message` followed by its
 * cause's `message`, else the error as text for a string or a number; `unknown error` when none of them names it.
 */
function failedAskCause(error: unknown, port: number): string {
  const { name, message, code, cause } = (error ?? {}) as {
    name?: unknown;
    message?: unknown;
    code?: unknown;
    cause?: { code?: unknown; message?: unknown };
  };
  if (name === 'TimeoutError' || name === 'AbortError') {
    return `no answer on port ${port} within ${STOP_IDENTITY_TIMEOUT_MS / 1000} s`;
  }
  const text = (value: unknown): string => (typeof value === 'string' || typeof value === 'number' ? String(value) : '');
  const named =
    text(cause?.code) || text(code) || [text(name), text(message), text(cause?.message)].filter(Boolean).join(': ') || text(error);
  return `port ${port} failed the request: ${named || 'unknown error'}`;
}

/**
 * One `/health` of a stop on Windows: the daemon, not the daemon, a refused connection, or no answer (the deadline or
 * any other failure of the request or of the body read) with its cause.
 */
async function askStopHealth(state: Pick<DaemonState, 'pid' | 'port' | 'version'>): Promise<StopHealthAnswer> {
  let res: Response;
  try {
    res = await fetchProxyHealth(state.port, undefined, STOP_IDENTITY_TIMEOUT_MS);
  } catch (error) {
    if ((error as { cause?: { code?: unknown } } | null | undefined)?.cause?.code === 'ECONNREFUSED') return { kind: 'refused' };
    return { kind: 'no-answer', cause: failedAskCause(error, state.port) };
  }
  if (res.status !== 200) return { kind: 'not-daemon' };
  let body: unknown;
  try {
    body = await res.json();
  } catch (error) {
    // A body that is not JSON is another program's; a body read cut by the deadline or a reset is no answer.
    return error instanceof SyntaxError ? { kind: 'not-daemon' } : { kind: 'no-answer', cause: failedAskCause(error, state.port) };
  }
  if (typeof body !== 'object' || body === null) return { kind: 'not-daemon' };
  const reply = body as { status?: unknown; port?: unknown; pid?: unknown };
  if (reply.status !== 'ok' || reply.port !== state.port) return { kind: 'not-daemon' };
  if ('pid' in reply) return { kind: reply.pid === state.pid ? 'daemon' : 'not-daemon' };
  // `/health` names its pid since 0.16.5: an answer without one is the daemon only for a state of an earlier CLI.
  const version: unknown = state.version;
  const older = version === undefined || (typeof version === 'string' && comparePrereleaseVersions(version, '0.16.5') === -1);
  return { kind: older ? 'daemon' : 'not-daemon' };
}

/**
 * Whether the state's pid is the proxy daemon, by its `/health` on the state's port, for a stop on Windows (no start
 * time to compare there). A refusal is asked once more after {@link STOP_REFUSED_RETRY_MS}; refused twice it is not the
 * daemon, unless the state `readCurrent` reads after the refusals, of the same pid and `startedAt`, has a
 * `healthReason` that records a restart in progress or a failed one (a daemon with no listener; it marks before closing
 * its listener), or the ask is the one before the SIGKILL (`pidAliveAfterSigterm` given, of a pid proven before its
 * SIGTERM): not proven. A state of the same pid and `startedAt` without that mark that differs from `state` in any field
 * gets a third ask, whose answer is the outcome (refused again: not the daemon). A state file missing at that re-read
 * is not the daemon; one that cannot be read or parsed is not proven. No answer within
 * {@link STOP_IDENTITY_TIMEOUT_MS}, or any other failure of the ask, is not proven. After the SIGTERM, a not-proven answer for a pid `pidAliveAfterSigterm` finds gone is not the daemon. A state
 * started over {@link BOOT_SKEW_MARGIN_MS} before the machine's boot is never not proven: its daemon cannot have survived the reboot. Unlike `answersOnOwnPort`, an answer with no `pid` proves a
 * daemon of a CLI before 0.16.5: a stop has to prove that daemon to replace it at an update, while liveness only reads.
 */
async function windowsDaemonIdentity(
  state: DaemonState,
  readCurrent: () => Promise<StopStateRead>,
  pidAliveAfterSigterm: ((pid: number) => boolean) | undefined
): Promise<StopIdentity> {
  const startedAt = Date.parse(state.startedAt);
  const beforeBoot = Number.isFinite(startedAt) && startedAt < Date.now() - os.uptime() * 1000 - BOOT_SKEW_MARGIN_MS;
  const notProven = (cause: string): StopIdentity =>
    beforeBoot || (pidAliveAfterSigterm !== undefined && !pidAliveAfterSigterm(state.pid))
      ? { kind: 'not-daemon' }
      : { kind: 'unproven', cause };

  let answer = await askStopHealth(state);
  if (answer.kind === 'refused') {
    await new Promise<void>(r => setTimeout(r, STOP_REFUSED_RETRY_MS));
    answer = await askStopHealth(state);
    if (answer.kind === 'refused') {
      if (pidAliveAfterSigterm) return notProven(`port ${state.port} refuses connections after SIGTERM`);
      const current = await readCurrent();
      if (current === 'unreadable') return notProven(`port ${state.port} refuses connections and the daemon's state cannot be read`);
      const sameDaemon = current?.pid === state.pid && current.startedAt === state.startedAt;
      const reason = sameDaemon ? current.healthReason : undefined;
      if (typeof reason === 'string' && NO_LISTENER_REASONS.some(prefix => reason.startsWith(prefix))) {
        return notProven(
          reason.startsWith(RESTART_IN_PROGRESS_REASON)
            ? `port ${state.port} refuses connections while the daemon's state records a restart in progress`
            : `port ${state.port} refuses connections and the daemon's state records a failed restart`
        );
      }
      // A dead daemon's state does not change: a rewritten one is a live daemon that may have finished a restart.
      if (!sameDaemon || JSON.stringify(current) === JSON.stringify(state)) return { kind: 'not-daemon' };
      answer = await askStopHealth(state);
      if (answer.kind === 'refused') return { kind: 'not-daemon' };
    }
  }
  if (answer.kind === 'no-answer') return notProven(answer.cause);
  return { kind: answer.kind };
}

function unprovenStopError(pid: number, cause: string): ToolExecutionError {
  return new ToolExecutionError(
    'proxy-daemon',
    `the process at pid ${pid} could not be confirmed as the proxy daemon (${cause}), so it was not stopped; ` +
      'if Task Manager shows it as node.exe running CodeMie, end it, else restart Windows; then run the command again'
  );
}

/** The record of a not-proven stop of the state's pid, `startedAt` and port younger than {@link UNPROVEN_STOP_PAUSE_MS}, else null. */
async function recentUnprovenStop(state: Pick<DaemonState, 'pid' | 'port' | 'startedAt'>): Promise<UnprovenStop | null> {
  let record: UnprovenStop;
  try {
    record = JSON.parse(await readFile(UNPROVEN_STOP_FILE, 'utf-8')) as UnprovenStop;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      logger.debug('[daemon-stop-identity] the not-proven stop record was not read', ...sanitizeLogArgs({ err: String(error) }));
    }
    return null;
  }
  if (record?.pid !== state.pid || record.startedAt !== state.startedAt || record.port !== state.port) return null;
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
 * of the same pid, `startedAt` and port younger than {@link UNPROVEN_STOP_PAUSE_MS} throws at once, with no request. A pid
 * proven the daemon removes the record of an earlier not-proven stop. `readCurrent` reads the state file as it is now.
 * `pidAliveAfterSigterm`, the stop's liveness check of the pid, is given only for the ask before the SIGKILL.
 * @throws {ToolExecutionError} when the pid on Windows cannot be proven to be the proxy daemon
 */
export async function provenOnWindows(
  state: DaemonState,
  readCurrent: () => Promise<StopStateRead>,
  unprovenPause: boolean,
  pidAliveAfterSigterm?: (pid: number) => boolean
): Promise<boolean> {
  if (unprovenPause) {
    const recent = await recentUnprovenStop(state);
    if (recent) throw unprovenStopError(state.pid, `${recent.cause}, at ${recent.at}`);
  }
  const identity = await windowsDaemonIdentity(state, readCurrent, pidAliveAfterSigterm);
  if (identity.kind === 'unproven') {
    await writeUnprovenStop(state, identity.cause);
    throw unprovenStopError(state.pid, identity.cause);
  }
  if (identity.kind !== 'daemon') return false;
  await removeUnprovenStop();
  return true;
}

/**
 * The graceful part of `stopDaemon`: SIGTERM, then up to 5 s for the pid to go. True when the stop is over: the pid gone,
 * `ESRCH` / `EPERM` on the SIGTERM, or, on Windows, not the daemon at the ask before the SIGKILL; false when the caller
 * escalates to SIGKILL. `isPidAlive` is the stop's own liveness check of the pid.
 * @throws {ToolExecutionError} when the pid on Windows cannot be proven to be the proxy daemon
 */
export async function terminateGracefully(
  state: DaemonState,
  readCurrent: () => Promise<StopStateRead>,
  isPidAlive: (pid: number) => boolean,
  gracefulTimeoutMs = 5_000
): Promise<boolean> {
  // 1. Graceful: SIGTERM, wait up to gracefulTimeoutMs (default 5s).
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
  const ticks = Math.max(0, Math.ceil(gracefulTimeoutMs / 100));
  for (let i = 0; i < ticks; i++) {
    await new Promise<void>(r => setTimeout(r, 100));
    if (!isPidAlive(state.pid)) return true;
  }
  // On Windows the pid may have been reused during the wait: it is proven again before the SIGKILL.
  if (process.platform === 'win32' && !(await provenOnWindows(state, readCurrent, false, isPidAlive))) return true;

  // 2. Escalate: SIGKILL so a wedged daemon can never block the next connect.
  logger.warn(
    '[daemon-stop-identity] Daemon ignored SIGTERM; escalating to SIGKILL',
    ...sanitizeLogArgs({ pid: state.pid })
  );
  return false;
}
