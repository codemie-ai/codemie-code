import { logger } from '@/utils/logger.js';

const DEPLOY_SIGNALS: NodeJS.Signals[] = ['SIGINT', 'SIGTERM', 'SIGHUP'];

/**
 * Trap Ctrl-C, SIGTERM and SIGHUP for a deploy (pattern: `hook.ts` createHookCommand). The first
 * signal aborts `controller` so the running step can clean up; any second one calls `onForcedExit`,
 * for a cleanup that hangs. Returns the function that removes every listener it added.
 */
export function trapDeploySignals(controller: AbortController, onForcedExit: () => void): () => void {
  const forced = (): void => onForcedExit();
  const first = (signal: NodeJS.Signals): void => {
    logger.debug(`[deploy] Received ${signal}; canceling (repeat the signal to exit at once)`);
    for (const name of DEPLOY_SIGNALS) {
      process.removeListener(name, first);
      process.once(name, forced);
    }
    controller.abort();
  };
  for (const name of DEPLOY_SIGNALS) process.once(name, first);
  return () => {
    for (const name of DEPLOY_SIGNALS) {
      process.removeListener(name, first);
      process.removeListener(name, forced);
    }
  };
}
