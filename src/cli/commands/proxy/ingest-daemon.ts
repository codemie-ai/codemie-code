/**
 * The proxy daemon of the credential-less collection: started with `--mode ingest`, no upstream, no profile, no login,
 * no connection record. It spools each session into the ingest destination's segment and its forwarder sends to the
 * ingest URL the background destination record names, so the daemon takes no ingest URL argument. A hook's launcher
 * adopts a live ingest daemon as it finds it; else, under the daemon lock, it starts one while the record still names
 * an ingest URL, unless a start failed less than 30 s ago. Starts share the local daemon's start log and failed-start
 * record.
 */
import { readBackgroundChoice } from '@/cli/commands/shared/analytics-collection/stored-destination.js';
import { isDaemonAlive, readState, stopDaemon, type DaemonState } from './daemon-manager.js';
import { forgetStartFailure } from './daemon-process.js';
import { isOlderVersionDaemon } from './daemon-compat.js';
import { DAEMON_LOCK_COMMAND_BUDGET_MS, DAEMON_LOCK_HOOK_BUDGET_MS, withDaemonLock } from './daemon-lock.js';
import { refreshClaudeCodeOtlpEndpoint } from './connectors/claude-code-otlp-endpoint.js';

/*
 * The hook's launcher runs on every agent tool call and almost always finds the daemon live, so the modules that only
 * a start needs (the local daemon's spawn code, the connect orchestrator and the agents behind it) load where a start
 * happens, not with this one.
 */

/** The port a new daemon asks for (connect-orchestrator.ts, loaded here because it pulls in every agent). */
async function requestedPort(): Promise<number> {
  return (await import('./connect-orchestrator.js')).requestedDaemonPort();
}

/** Whether a daemon start failed less than 30 s ago (local-daemon.ts). */
async function startFailedRecently(): Promise<boolean> {
  return (await import('./local-daemon.js')).startFailedRecently();
}

/**
 * The live ingest daemon of `state`: alive, `mode: 'ingest'`, and not of an older CLI by its version alone — an ingest
 * daemon writes no consent protocol, so `isOlderDaemon` would refuse every one.
 */
export async function isLiveIngest(state: DaemonState | null): Promise<boolean> {
  if (state?.mode !== 'ingest' || !(await isDaemonAlive(state))) return false;
  return !(await isOlderVersionDaemon(state));
}

/** Whether the background destination record names an ingest URL, read anew. */
export async function ingestRecorded(): Promise<boolean> {
  return (await readBackgroundChoice()).kind === 'ingest';
}

/**
 * Stops whatever daemon runs and spawns the ingest one on `port` (a free one when that port is busy), with the gateway
 * key of the state left behind, else the shared one. Writes no connection record. Called under the daemon lock.
 * @throws {ToolExecutionError} when the pid on Windows cannot be proven to be the proxy daemon
 */
export async function spawnIngestDaemon(port: number, opts: { unprovenPause?: boolean } = {}): Promise<DaemonState> {
  return (await import('./local-daemon.js')).spawnNoUpstreamDaemon('ingest', port, opts);
}

/**
 * The hook's launcher of the credential-less collection: a live ingest daemon is adopted; otherwise, under the daemon
 * lock with the hook's budget, the state is read again and `stillIngest` asked again (the record may have changed
 * meanwhile) — when it still answers true, and no start failed less than 30 s ago, the ingest daemon replaces whatever
 * runs, on the requested port. A lock still held after its budget throws to the hook, which goes on without the daemon.
 * @throws {ToolExecutionError} when the pid on Windows cannot be proven to be the proxy daemon
 */
export async function ensureIngestOtlpProxy(stillIngest: () => Promise<boolean> = ingestRecorded): Promise<void> {
  const state = await readState();
  if (state && (await isLiveIngest(state))) {
    await forgetStartFailure();
    await refreshClaudeCodeOtlpEndpoint(state);
    return;
  }
  if (await startFailedRecently()) return;
  await withDaemonLock(DAEMON_LOCK_HOOK_BUDGET_MS, async () => {
    const current = await readState();
    if (current && (await isLiveIngest(current))) {
      await forgetStartFailure();
      await refreshClaudeCodeOtlpEndpoint(current);
      return;
    }
    if (!(await stillIngest())) return;
    if (await startFailedRecently()) return;
    await spawnIngestDaemon(current?.port ?? (await requestedPort()), { unprovenPause: true });
  });
}

/**
 * The state of a live ingest daemon of this CLI, else a new one on `port`.
 * @throws {ToolExecutionError} when the pid on Windows cannot be proven to be the proxy daemon
 */
export async function startIngestDaemon(port?: number): Promise<DaemonState> {
  return withDaemonLock(DAEMON_LOCK_COMMAND_BUDGET_MS, async () => {
    const state = await readState();
    if (state && (await isLiveIngest(state))) {
      await forgetStartFailure();
      await refreshClaudeCodeOtlpEndpoint(state);
      return state;
    }
    return spawnIngestDaemon(port ?? (await requestedPort()));
  });
}

/**
 * Whatever runs stopped and the ingest daemon started on its port.
 * @throws {ToolExecutionError} when the pid on Windows cannot be proven to be the proxy daemon
 */
export async function restartIngestDaemon(): Promise<DaemonState> {
  return withDaemonLock(DAEMON_LOCK_COMMAND_BUDGET_MS, async () => {
    const state = await readState();
    return spawnIngestDaemon(state?.port ?? (await requestedPort()));
  });
}

/**
 * Stops the ingest daemon, only while the state names one; a daemon of another mode is left running. `true` when none
 * runs afterwards.
 * @throws {ToolExecutionError} when the pid on Windows cannot be proven to be the proxy daemon
 */
export async function stopIngestDaemon(): Promise<boolean> {
  return withDaemonLock(DAEMON_LOCK_COMMAND_BUDGET_MS, async () => {
    const state = await readState();
    if (state?.mode !== 'ingest') return true;
    return stopDaemon();
  });
}
