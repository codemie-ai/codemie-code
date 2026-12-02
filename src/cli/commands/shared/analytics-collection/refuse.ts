/** The one loader of the refusal check that `codemie setup` and every agent launch run first. */
import { logger } from '@/utils/logger.js';
import { sanitizeLogArgs } from '@/utils/security.js';

/**
 * Ends the process with the refusal when this machine's collection mode does not allow `name`; returns otherwise.
 * Never throws: a guard that cannot be loaded refuses nothing.
 */
export async function refuseOnLocalMachine(name: 'launch' | 'setup'): Promise<void> {
  let guard: typeof import('./guard.js');
  try {
    guard = await import('./guard.js');
  } catch (error) {
    logger.debug(
      `[analytics-collection] the ${name} check not loaded; nothing refused`,
      ...sanitizeLogArgs({ err: error instanceof Error ? error.message : String(error) })
    );
    return;
  }
  await guard.exitIfRefused(name);
}
