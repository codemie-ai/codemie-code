import { logger } from '@/utils/logger.js';
import { recheckLiteLlmPrices } from '@/utils/litellm-prices.js';
import { refreshLiteLlmPrices } from '@/utils/litellm-prices-refresh.js';

/** Budget for the one refresh attempt a report makes; the daily limit keeps most runs fetch-free. */
const REPORT_REFRESH_TIMEOUT_MS = 3000;

/**
 * Refreshes the cached LiteLLM price file (at most one 3 s attempt per day) so the report prices
 * with the newest rates. Best effort: it never fails or delays the command beyond its timeout.
 */
async function refreshPricesBeforeReport(): Promise<void> {
  try {
    await refreshLiteLlmPrices({ timeoutMs: REPORT_REFRESH_TIMEOUT_MS });
    recheckLiteLlmPrices();
  } catch (error) {
    logger.debug('[analytics] price file refresh failed', error);
  }
}

/** Wraps a commander action so the price file is refreshed before it runs. */
export function withFreshPrices<A extends unknown[], R>(action: (...args: A) => R): (...args: A) => Promise<Awaited<R>> {
  return async (...args: A): Promise<Awaited<R>> => {
    await refreshPricesBeforeReport();
    return await action(...args);
  };
}
