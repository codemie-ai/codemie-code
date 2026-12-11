/**
 * The local spool as a CLI process works on it. A session's lock holds inside one process only, so a CLI process
 * touches the spool under the daemon lock and never beside a live local daemon, which appends to it and moves it itself.
 */
import { existsSync } from 'node:fs';
import { sweepToFolder } from '@/providers/plugins/sso/proxy/plugins/otlp-spool/analytics-folder.js';
import { localSpoolRoot } from '@/providers/plugins/sso/proxy/plugins/otlp-spool/analytics-folder-paths.js';
import { withSpoolRoot } from '@/providers/plugins/sso/proxy/plugins/otlp-spool/spool-paths.js';
import { logger } from '@/utils/logger.js';
import { sanitizeLogArgs } from '@/utils/security.js';
import { DAEMON_LOCK_COMMAND_BUDGET_MS, DaemonLockError, withDaemonLock } from '../../proxy/daemon-lock.js';
import { isDaemonAlive, readState } from '../../proxy/daemon-manager.js';

/** Runs `fn` with the local spool as the spool root of its call chain. */
export function withLocalSpool<T>(fn: () => Promise<T>): Promise<T> {
  return withSpoolRoot(localSpoolRoot(), fn);
}

/**
 * Moves what the local spool holds past its grace into the analytics folder, inside one hold of the daemon lock — unless
 * a daemon whose state says `local` is alive, whatever its version: that daemon's own sweep moves the sessions. No local
 * spool → nothing done, the lock not taken. The lock not obtained → no move, a warning, nothing thrown.
 */
export async function moveLocalSpool(): Promise<void> {
  if (!existsSync(localSpoolRoot())) return;
  try {
    await withDaemonLock(DAEMON_LOCK_COMMAND_BUDGET_MS, async () => {
      const state = await readState();
      if (state?.mode === 'local' && (await isDaemonAlive(state))) return;
      if (existsSync(localSpoolRoot())) await withLocalSpool(() => sweepToFolder());
    });
  } catch (err) {
    if (!(err instanceof DaemonLockError)) throw err;
    logger.warn('[analytics-sync] the local spool was not moved into the analytics folder', ...sanitizeLogArgs({ err: err.message }));
  }
}
