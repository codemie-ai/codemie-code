/**
 * The spawn of the proxy daemon's process: its entry started detached with the caller's arguments, then the wait for
 * the state its process writes. Beside it, the failed-start record: what a local start that did not come up leaves
 * beside `proxy-daemon.json` — when, why, and the log of the child's stderr — until a daemon is found or started.
 */
import { randomUUID } from 'node:crypto';
import { chmod, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { getCodemiePath, getDirname } from '@/utils/paths.js';
import { getErrorMessage, ToolExecutionError } from '@/utils/errors.js';
import { logger } from '@/utils/logger.js';
import { spawnDetached } from '@/utils/processes.js';
import { sanitizeLogArgs } from '@/utils/security.js';
import { DAEMON_READY_TIMEOUT_MS, DEFAULT_STATE_FILE, isDaemonAlive, readState, type DaemonState } from './daemon-manager.js';

/** Poll interval `launchDaemonProcess` uses while waiting for the daemon to become ready. */
const DAEMON_READY_POLL_INTERVAL_MS = 100;

/** The daemon's entry, located relative to this compiled file: dist/cli/commands/proxy → dist/bin/proxy-daemon.js. */
export function daemonEntry(): string {
  return join(getDirname(import.meta.url), '../../../../bin/proxy-daemon.js');
}

/** Thrown when the spawned proxy daemon process does not write a live state file within its readiness budget. */
export class DaemonStartTimeoutError extends ToolExecutionError {
  /** PID of the spawned child process when spawn succeeded, so callers can stop a late-starting child on rollback. */
  readonly pid?: number;

  constructor(timeoutMs: number, pid?: number) {
    super(
      'proxy-daemon',
      `Daemon failed to start within ${timeoutMs / 1000} seconds. Check logs: ~/.codemie/logs/`
    );
    this.name = 'DaemonStartTimeoutError';
    this.pid = pid !== undefined && pid > 0 ? pid : undefined;
  }
}

/**
 * Spawns the daemon's entry with `args` and waits up to `timeoutMs` (default `DAEMON_READY_TIMEOUT_MS`) for the state
 * its process writes, which it answers, the failed-start record removed. `stderrFd`, an open file, takes the child's
 * stderr; without it stderr is ignored. A child slower than that is left running (the next start adopts it) and a
 * timeout carrying its pid is thrown.
 */
export async function launchDaemonProcess(
  args: string[],
  stderrFd?: number,
  env?: NodeJS.ProcessEnv,
  timeoutMs: number = DAEMON_READY_TIMEOUT_MS
): Promise<DaemonState> {
  const stateFile = DEFAULT_STATE_FILE;
  // The child's pid is the one its daemon writes into the state: a state naming another pid is another daemon.
  // A failed spawn returns -1, which no state names, so it ends in the timeout below.
  const pid = spawnDetached(process.execPath, [daemonEntry(), ...args], {
    ...(stderrFd === undefined ? {} : { stdio: ['ignore', 'ignore', stderrFd] }),
    ...(env === undefined ? {} : { env }),
  });

  const effectiveTimeoutMs = Math.max(DAEMON_READY_POLL_INTERVAL_MS, timeoutMs);
  const attempts = Math.max(1, Math.ceil(effectiveTimeoutMs / DAEMON_READY_POLL_INTERVAL_MS));
  for (let i = 0; i < attempts; i++) {
    await new Promise<void>(r => setTimeout(r, DAEMON_READY_POLL_INTERVAL_MS));
    const state = await readState(stateFile);
    if (state && state.pid === pid && (await isDaemonAlive(state))) {
      await forgetStartFailure();
      return state;
    }
  }

  throw new DaemonStartTimeoutError(effectiveTimeoutMs, pid);
}

/** A local start that did not come up: when (ISO), why (one line), and the file the child's stderr went to, when this start opened one. */
export interface StartFailure {
  at: string;
  reason: string;
  log?: string;
}

/** The failed-start record's file, beside the daemon's state. */
export function startFailurePath(): string {
  return getCodemiePath('proxy-daemon-start-failure.json');
}

/** Writes the failed-start record whole (a temp file renamed over it), mode `0o600`. */
export async function writeStartFailure(record: StartFailure): Promise<void> {
  const path = startFailurePath();
  const temp = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temp, JSON.stringify(record), { mode: 0o600 });
    await chmod(temp, 0o600);
    await rename(temp, path);
  } catch (err) {
    await rm(temp, { force: true });
    throw err;
  }
}

/** The failed-start record; `null` when there is none or it cannot be read or parsed (logged at debug). */
export async function readStartFailure(): Promise<StartFailure | null> {
  let raw: string;
  try {
    raw = await readFile(startFailurePath(), 'utf-8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      logger.debug('[proxy-daemon] the failed-start record was not read', ...sanitizeLogArgs({ err: getErrorMessage(err) }));
    }
    return null;
  }
  try {
    const record = JSON.parse(raw) as Partial<StartFailure> | null;
    if (typeof record?.at === 'string' && typeof record.reason === 'string' && (record.log === undefined || typeof record.log === 'string')) {
      return { at: record.at, reason: record.reason, ...(record.log !== undefined && { log: record.log }) };
    }
  } catch {
    // Malformed: logged below like a record of the wrong shape.
  }
  logger.debug('[proxy-daemon] the failed-start record is malformed and was not read');
  return null;
}

/** Removes the failed-start record; none is no error. */
export async function removeStartFailure(): Promise<void> {
  await rm(startFailurePath(), { force: true });
}

/** Removes the failed-start record once a daemon is found or started; a removal that fails is logged, the daemon kept. */
export async function forgetStartFailure(): Promise<void> {
  try {
    await removeStartFailure();
  } catch (err) {
    logger.warn('[proxy-daemon] the failed-start record was not removed', ...sanitizeLogArgs({ err: getErrorMessage(err) }));
  }
}
