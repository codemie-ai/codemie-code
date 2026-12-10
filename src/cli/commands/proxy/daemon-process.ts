/**
 * The spawn of the proxy daemon's process: its entry started detached with the caller's arguments, then the wait for
 * the state its process writes.
 */
import { join } from 'node:path';
import { getDirname } from '@/utils/paths.js';
import { ToolExecutionError } from '@/utils/errors.js';
import { spawnDetached } from '@/utils/processes.js';
import { DAEMON_READY_TIMEOUT_MS, DEFAULT_STATE_FILE, isDaemonAlive, readState, type DaemonState } from './daemon-manager.js';

/** Poll interval `launchDaemonProcess` uses while waiting for the daemon to become ready. */
const DAEMON_READY_POLL_INTERVAL_MS = 100;

/** The daemon's entry, located relative to this compiled file: dist/cli/commands/proxy → dist/bin/proxy-daemon.js. */
export function daemonEntry(): string {
  return join(getDirname(import.meta.url), '../../../../bin/proxy-daemon.js');
}

/**
 * Spawns the daemon's entry with `args` and waits up to DAEMON_READY_TIMEOUT_MS for the state its process writes,
 * which it answers. A child slower than that is left running (the next start adopts it) and a timeout is thrown.
 */
export async function launchDaemonProcess(args: string[]): Promise<DaemonState> {
  const stateFile = DEFAULT_STATE_FILE;
  // The child's pid is the one its daemon writes into the state: a state naming another pid is another daemon.
  // A failed spawn returns -1, which no state names, so it ends in the timeout below.
  const pid = spawnDetached(process.execPath, [daemonEntry(), ...args]);

  const attempts = DAEMON_READY_TIMEOUT_MS / DAEMON_READY_POLL_INTERVAL_MS;
  for (let i = 0; i < attempts; i++) {
    await new Promise<void>(r => setTimeout(r, DAEMON_READY_POLL_INTERVAL_MS));
    const state = await readState(stateFile);
    if (state && state.pid === pid && (await isDaemonAlive(state))) return state;
  }

  throw new ToolExecutionError(
    'proxy-daemon',
    `Daemon failed to start within ${DAEMON_READY_TIMEOUT_MS / 1000} seconds. Check logs: ~/.codemie/logs/`
  );
}
