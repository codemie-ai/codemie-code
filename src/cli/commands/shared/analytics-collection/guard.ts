/**
 * The refusal of a command the machine's collection mode does not allow, printed the way `proxy connect` prints it.
 */
import { ConfigurationError } from '@/utils/errors.js';
import { logger } from '@/utils/logger.js';
import { sanitizeLogArgs } from '@/utils/security.js';
import { resolveGuardCollection } from './resolve.js';

/**
 * Asks this machine's collection as `resolveGuardCollection()` answers it whether `name` may run — sync settings that do
 * not load on a machine with a trace of the local mode refuse it: allowed — returns; refused — prints `✗ <the refusal>` and exits 1,
 * through `printProxyError`, or by itself when that printer cannot be loaded or fails. A collection that does not
 * resolve, or a failure of the check itself, refuses nothing. Never throws.
 */
export async function exitIfRefused(name: 'launch' | 'setup'): Promise<void> {
  try {
    (await resolveGuardCollection()).guardProxyCommand(name);
  } catch (error) {
    if (!(error instanceof ConfigurationError)) {
      logger.debug(
        `[analytics-collection] the ${name} check not run; nothing refused`,
        ...sanitizeLogArgs({ err: error instanceof Error ? error.message : String(error) })
      );
      return;
    }
    try {
      const { printProxyError } = await import('../../proxy/connect-orchestrator.js');
      printProxyError(error, `Refused ${name}`);
    } catch (printerError) {
      logger.debug(
        `[analytics-collection] the ${name} refusal printer failed; refusing without it`,
        ...sanitizeLogArgs({ err: printerError instanceof Error ? printerError.message : String(printerError) })
      );
      console.error(`✗ ${error.message}`);
      process.exit(1);
    }
  }
}
