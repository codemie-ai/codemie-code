/**
 * The proxy daemon of the local folder: started with `--mode local`, no upstream, no profile, no connection record.
 * A hook's launcher adopts a live local daemon as it finds it; else, under the daemon lock, it starts one while the
 * machine's background collection is still the local one. `proxy start` / `restart` start it under the command's lock.
 */
import {
  DEFAULT_GATEWAY_KEY,
  DEFAULT_STATE_FILE,
  isDaemonAlive,
  readState,
  stopDaemon,
  type DaemonState,
} from './daemon-manager.js';
import { launchDaemonProcess } from './daemon-process.js';
import { isOlderVersionDaemon } from './daemon-compat.js';
import { DAEMON_LOCK_COMMAND_BUDGET_MS, DAEMON_LOCK_HOOK_BUDGET_MS, withDaemonLock } from './daemon-lock.js';
import { requestedDaemonPort } from './connect-orchestrator.js';
import { refreshClaudeCodeOtlpEndpoint } from './connectors/claude-code-otlp-endpoint.js';

/** The daemon's arguments after its entry: the local mode, the gateway key, the state file, the port when given. */
export function localDaemonArgs(opts: { port?: number; gatewayKey: string; stateFile: string }): string[] {
  return [
    '--mode', 'local',
    '--gateway-key', opts.gatewayKey,
    '--state-file', opts.stateFile,
    ...(opts.port ? ['--port', String(opts.port)] : []),
  ];
}

/**
 * The live local daemon of `state`: alive, `mode: 'local'`, and not of an older CLI by its version alone — a local
 * daemon writes no consent protocol, so `isOlderDaemon` would refuse every one.
 */
export async function isLiveLocal(state: DaemonState | null): Promise<boolean> {
  if (state?.mode !== 'local' || !(await isDaemonAlive(state))) return false;
  return !(await isOlderVersionDaemon(state));
}

/**
 * Stops whatever daemon runs and spawns the local one on `port` (a free one when that port is busy), with the gateway
 * key of the state left behind, else the shared one, then points Claude Code's OTLP endpoint at it. Writes no
 * connection record. Called under the daemon lock.
 */
export async function spawnLocalDaemon(port: number): Promise<DaemonState> {
  const gatewayKey = (await readState())?.gatewayKey ?? DEFAULT_GATEWAY_KEY;
  await stopDaemon();
  const state = await launchDaemonProcess(localDaemonArgs({ port, gatewayKey, stateFile: DEFAULT_STATE_FILE }));
  await refreshClaudeCodeOtlpEndpoint(state);
  return state;
}

/**
 * The hook's launcher of the local folder: a live local daemon is adopted; otherwise, under the daemon lock with the
 * hook's budget, the state is read again and `stillLocal` asked again (the machine's collection may have changed
 * meanwhile) — when it still answers true the local daemon replaces whatever runs, on the requested port. A lock
 * still held after its budget throws to the hook, which goes on without the daemon.
 */
export async function ensureLocalOtlpProxy(stillLocal: () => Promise<boolean>): Promise<void> {
  const state = await readState();
  if (state && (await isLiveLocal(state))) {
    await refreshClaudeCodeOtlpEndpoint(state);
    return;
  }
  await withDaemonLock(DAEMON_LOCK_HOOK_BUDGET_MS, async () => {
    const current = await readState();
    if (current && (await isLiveLocal(current))) {
      await refreshClaudeCodeOtlpEndpoint(current);
      return;
    }
    if (!(await stillLocal())) return;
    await spawnLocalDaemon(await requestedDaemonPort());
  });
}

/** `proxy start` of the local folder: the state of a live local daemon of this CLI, else a new one on `port`. */
export async function startLocalDaemon(port?: number): Promise<DaemonState> {
  return withDaemonLock(DAEMON_LOCK_COMMAND_BUDGET_MS, async () => {
    const state = await readState();
    if (state && (await isLiveLocal(state))) {
      await refreshClaudeCodeOtlpEndpoint(state);
      return state;
    }
    return spawnLocalDaemon(port ?? (await requestedDaemonPort()));
  });
}

/** `proxy restart` of the local folder: whatever runs stopped and the local daemon started on its port. */
export async function restartLocalDaemon(): Promise<DaemonState> {
  return withDaemonLock(DAEMON_LOCK_COMMAND_BUDGET_MS, async () => {
    const state = await readState();
    return spawnLocalDaemon(state?.port ?? (await requestedDaemonPort()));
  });
}
