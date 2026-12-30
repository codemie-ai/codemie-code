/**
 * The proxy daemon of the local folder: started with `--mode local`, no upstream, no profile, no connection record.
 * A hook's launcher adopts a live local daemon as it finds it; else, under the daemon lock, it starts one while the
 * machine's background collection is still the local one, unless a start failed less than 30 s ago. `proxy start` /
 * `restart` start it under the command's lock. A start's stderr goes to `logs/proxy-daemon-start.log`; a start that
 * does not come up leaves the failed-start record, and a daemon found or started removes it.
 */
import { chmod, mkdir, open, readFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { getCodemiePath } from '@/utils/paths.js';
import { getErrorMessage } from '@/utils/errors.js';
import { logger } from '@/utils/logger.js';
import { maskSecretsInText, sanitizeLogArgs } from '@/utils/security.js';
import {
  DEFAULT_GATEWAY_KEY,
  DEFAULT_STATE_FILE,
  isDaemonAlive,
  readState,
  stopDaemon,
  type DaemonState,
  type StopDaemonOptions,
} from './daemon-manager.js';
import { DaemonStartTimeoutError, forgetStartFailure, launchDaemonProcess, readStartFailure, writeStartFailure } from './daemon-process.js';
import { isOlderVersionDaemon } from './daemon-compat.js';
import { DAEMON_LOCK_COMMAND_BUDGET_MS, DAEMON_LOCK_HOOK_BUDGET_MS, withDaemonLock } from './daemon-lock.js';
import { requestedDaemonPort } from './connect-orchestrator.js';
import { refreshClaudeCodeOtlpEndpoint } from './connectors/claude-code-otlp-endpoint.js';

/** The mode of a daemon with no upstream and no profile. */
export type NoUpstreamMode = NonNullable<DaemonState['mode']>;

/** The daemon's arguments after its entry: the mode, the gateway key, the state file, the port when given. */
export function noUpstreamDaemonArgs(mode: NoUpstreamMode, opts: { port?: number; gatewayKey: string; stateFile: string }): string[] {
  return [
    '--mode', mode,
    '--gateway-key', opts.gatewayKey,
    '--state-file', opts.stateFile,
    ...(opts.port ? ['--port', String(opts.port)] : []),
  ];
}

/** The daemon's arguments of the local mode. */
export const localDaemonArgs = (opts: { port?: number; gatewayKey: string; stateFile: string }): string[] => noUpstreamDaemonArgs('local', opts);

/**
 * The live local daemon of `state`: alive, `mode: 'local'`, and not of an older CLI by its version alone — a local
 * daemon writes no consent protocol, so `isOlderDaemon` would refuse every one.
 */
export async function isLiveLocal(state: DaemonState | null): Promise<boolean> {
  if (state?.mode !== 'local' || !(await isDaemonAlive(state))) return false;
  return !(await isOlderVersionDaemon(state));
}

/** How long after a failed local start a hook does not try another. */
export const START_FAILURE_PAUSE_MS = 30_000;

/** The file the local daemon's stderr goes to, rewritten at each start. */
export function startLogPath(): string {
  return getCodemiePath('logs', 'proxy-daemon-start.log');
}

/**
 * The start log opened for writing from its start, mode `0o600`; `undefined` (logged) when it cannot be. A handle
 * opened before its `chmod` failed is closed first.
 */
async function openStartLog(): Promise<Awaited<ReturnType<typeof open>> | undefined> {
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    await mkdir(dirname(startLogPath()), { recursive: true, mode: 0o700 });
    handle = await open(startLogPath(), 'w', 0o600);
    await chmod(startLogPath(), 0o600);
    return handle;
  } catch (err) {
    await closeStartLog(handle);
    logger.debug('[proxy-daemon] the start log was not opened; the daemon\'s stderr is not kept', ...sanitizeLogArgs({ err: getErrorMessage(err) }));
    return undefined;
  }
}

/**
 * Why a start failed, one line with secrets masked: the start log's last line that begins `[proxy-daemon]`, else its
 * first line that begins with an `…Error` name, else the start's own error — the only reason when this start wrote
 * no log (`logged` false).
 */
async function startFailureReason(error: unknown, logged: boolean): Promise<string> {
  let lines: string[] = [];
  try {
    if (logged) lines = (await readFile(startLogPath(), 'utf-8')).split(/\r?\n/).map((line) => line.trim());
  } catch {
    // No log to read: the start's own error is the reason.
  }
  const reason = lines.filter((line) => line.startsWith('[proxy-daemon]')).at(-1)
    ?? lines.find((line) => /^\w*Error\b/.test(line))
    ?? getErrorMessage(error);
  return maskSecretsInText(reason.replace(/\s*[\r\n]+\s*/g, ' ').trim());
}

/** Closes the start log; a close that fails is logged, never thrown. */
async function closeStartLog(log: Awaited<ReturnType<typeof openStartLog>>): Promise<void> {
  await log?.close().catch((closeErr: unknown) => {
    logger.debug('[proxy-daemon] the start log was not closed', ...sanitizeLogArgs({ err: getErrorMessage(closeErr) }));
  });
}

/**
 * Stops whatever daemon runs and spawns the one of `mode` (local, or the ingest one) on `port` (a free one when that
 * port is busy), with the gateway key of the state left behind, else the shared one, then points Claude Code's OTLP
 * endpoint at it. Writes no connection record. Its stderr goes to the start log; a start that does not come up writes the failed-start record
 * (naming the start log only when it was opened) and rethrows its own error. A start log that does not close changes
 * neither outcome: the failure is logged. `unprovenPause` (the hook's start) is passed to the stop. Called under the
 * daemon lock.
 * @throws {ToolExecutionError} when the pid on Windows cannot be proven to be the proxy daemon
 */
export async function spawnNoUpstreamDaemon(
  mode: NoUpstreamMode,
  port: number,
  {
    unprovenPause,
    env,
    readyTimeoutMs,
    deadlineMs,
  }: Pick<StopDaemonOptions, 'unprovenPause'> & { env?: NodeJS.ProcessEnv; readyTimeoutMs?: number; deadlineMs?: number } = {}
): Promise<DaemonState> {
  const gatewayKey = (await readState())?.gatewayKey ?? DEFAULT_GATEWAY_KEY;
  if (deadlineMs !== undefined) {
    const beforeStop = Math.max(0, deadlineMs - Date.now());
    const stopOptions: StopDaemonOptions = {
      unprovenPause,
      graceful: beforeStop >= 500,
      gracefulTimeoutMs: Math.min(1_500, Math.floor(beforeStop / 2)),
      sigkillTimeoutMs: Math.min(1_000, Math.max(100, Math.floor(beforeStop / 4))),
    };
    await stopDaemon(stopOptions);
  } else {
    await stopDaemon({ unprovenPause });
  }
  const effectiveReadyTimeoutMs =
    deadlineMs !== undefined ? deadlineMs - Date.now() : readyTimeoutMs;
  if (deadlineMs !== undefined && (effectiveReadyTimeoutMs ?? 0) <= 0) {
    throw new DaemonStartTimeoutError(0);
  }
  const log = await openStartLog();
  let state: DaemonState;
  try {
    const args = noUpstreamDaemonArgs(mode, { port, gatewayKey, stateFile: DEFAULT_STATE_FILE });
    state = effectiveReadyTimeoutMs !== undefined
      ? await launchDaemonProcess(args, log?.fd, env, effectiveReadyTimeoutMs)
      : env === undefined
        ? await launchDaemonProcess(args, log?.fd)
        : await launchDaemonProcess(args, log?.fd, env);
  } catch (err) {
    await closeStartLog(log);
    try {
      await writeStartFailure({
        at: new Date().toISOString(),
        reason: await startFailureReason(err, log !== undefined),
        ...(log !== undefined && { log: startLogPath() }),
      });
    } catch (writeErr) {
      logger.warn('[proxy-daemon] the failed-start record was not written', ...sanitizeLogArgs({ err: getErrorMessage(writeErr) }));
    }
    throw err;
  }
  await closeStartLog(log);
  await refreshClaudeCodeOtlpEndpoint(state);
  return state;
}

/** Spawns the local daemon: {@link spawnNoUpstreamDaemon} in local mode. */
export const spawnLocalDaemon = (port: number, opts: Pick<StopDaemonOptions, 'unprovenPause'> = {}): Promise<DaemonState> =>
  spawnNoUpstreamDaemon('local', port, opts);

/**
 * True while the failed-start record is younger than {@link START_FAILURE_PAUSE_MS}; a record dated later than now or
 * with an unparsable time does not pause.
 */
export async function startFailedRecently(): Promise<boolean> {
  const failure = await readStartFailure();
  if (failure === null) return false;
  const age = Date.now() - Date.parse(failure.at);
  return age >= 0 && age < START_FAILURE_PAUSE_MS;
}

/**
 * The hook's launcher of the local folder: a live local daemon is adopted; otherwise, under the daemon lock with the
 * hook's budget, the state is read again and `stillLocal` asked again (the machine's collection may have changed
 * meanwhile) — when it still answers true, and no start failed less than 30 s ago (asked before the lock and again
 * inside it, so a hook queued on the lock behind a failed start starts nothing), the local daemon replaces whatever
 * runs, on the requested port. A lock still held after its budget throws to the hook, which goes on without the daemon.
 * @throws {ToolExecutionError} when the pid on Windows cannot be proven to be the proxy daemon
 */
export async function ensureLocalOtlpProxy(stillLocal: () => Promise<boolean>): Promise<void> {
  const state = await readState();
  if (state && (await isLiveLocal(state))) {
    await forgetStartFailure();
    await refreshClaudeCodeOtlpEndpoint(state);
    return;
  }
  if (await startFailedRecently()) return;
  await withDaemonLock(DAEMON_LOCK_HOOK_BUDGET_MS, async () => {
    const current = await readState();
    if (current && (await isLiveLocal(current))) {
      await forgetStartFailure();
      await refreshClaudeCodeOtlpEndpoint(current);
      return;
    }
    if (!(await stillLocal())) return;
    if (await startFailedRecently()) return;
    await spawnLocalDaemon(await requestedDaemonPort(), { unprovenPause: true });
  });
}

/**
 * `proxy start` of the local folder: the state of a live local daemon of this CLI, else a new one on `port`.
 * @throws {ToolExecutionError} when the pid on Windows cannot be proven to be the proxy daemon
 */
export async function startLocalDaemon(port?: number): Promise<DaemonState> {
  return withDaemonLock(DAEMON_LOCK_COMMAND_BUDGET_MS, async () => {
    const state = await readState();
    if (state && (await isLiveLocal(state))) {
      await forgetStartFailure();
      await refreshClaudeCodeOtlpEndpoint(state);
      return state;
    }
    return spawnLocalDaemon(port ?? (await requestedDaemonPort()));
  });
}

/**
 * `proxy restart` of the local folder: whatever runs stopped and the local daemon started on its port.
 * @throws {ToolExecutionError} when the pid on Windows cannot be proven to be the proxy daemon
 */
export async function restartLocalDaemon(): Promise<DaemonState> {
  return withDaemonLock(DAEMON_LOCK_COMMAND_BUDGET_MS, async () => {
    const state = await readState();
    return spawnLocalDaemon(state?.port ?? (await requestedDaemonPort()));
  });
}
