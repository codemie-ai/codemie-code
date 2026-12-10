/** How a hook of the local mode sends its batch. */
import { forwardOtlpEventsToSpool } from '@/agents/plugins/utils.js';
import { logger } from '@/utils/logger.js';
import type { AnalyticsIntake } from './destination.js';

/**
 * The sender of a hook in the local mode. The daemon state's mode decides, not whether that daemon is alive: with no
 * state in the local mode the batch is neither posted nor committed, and the next hook derives it again; with one, the
 * sender posts to the daemon its state names, and a daemon that does not answer leaves the batch uncommitted as well.
 */
export function localSender(localIntake: () => Promise<AnalyticsIntake | null>): typeof forwardOtlpEventsToSpool {
  return async (events, agentName, forwardOpts) => {
    if (await localIntake()) return forwardOtlpEventsToSpool(events, agentName, forwardOpts);
    logger.debug('[hook] no daemon state in the local mode: the batch is not posted');
    return false;
  };
}
