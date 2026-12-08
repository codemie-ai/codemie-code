/**
 * LiteLLM price file loader.
 *
 * Prices come from LiteLLM's `model_prices_and_context_window.json`. A dated copy is bundled with
 * the package (`litellm/model_prices.json`, date in `litellm/model_prices.source.json`); a newer
 * copy downloaded into the cache dir (`<codemie home>/cache/litellm-prices/model_prices.<date>.json`)
 * wins when it is valid, not older than the bundled copy and not dated in the future. Refresh the
 * bundled copy with `npm run prices:update`.
 *
 * Rows carry USD per single token (LiteLLM's own unit); callers convert.
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { getCodemiePath, getDirname } from './paths.js';
import { ConfigurationError } from './errors.js';
import { logger } from './logger.js';
import {
  isUsableLiteLlmFile,
  readNewestCachedLiteLlmFile,
  todayUtc,
  withoutSampleSpec,
  type LiteLlmRow,
} from './litellm-rows.js';

export { isUsableLiteLlmFile, type LiteLlmRow } from './litellm-rows.js';

export interface LiteLlmPriceFile {
  /** `YYYY-MM-DD` the file was taken from LiteLLM (bundled sidecar date, or the cache file name). */
  sourceDate: string;
  origin: 'bundled' | 'cache';
  rows: Record<string, LiteLlmRow>;
}

const BUNDLED_DIR = join(getDirname(import.meta.url), 'litellm');

let memo: LiteLlmPriceFile | undefined;

/** Directory holding downloaded (cached) price files. */
export function litellmCacheDir(): string {
  return getCodemiePath('cache', 'litellm-prices');
}

function loadBundled(): LiteLlmPriceFile {
  const sidecar = JSON.parse(
    readFileSync(join(BUNDLED_DIR, 'model_prices.source.json'), 'utf-8')
  ) as { source_date?: unknown };
  const rows: unknown = JSON.parse(readFileSync(join(BUNDLED_DIR, 'model_prices.json'), 'utf-8'));
  if (typeof sidecar.source_date !== 'string' || !isUsableLiteLlmFile(rows)) {
    throw new ConfigurationError('Bundled LiteLLM price file is missing or unusable');
  }
  return { sourceDate: sidecar.source_date, origin: 'bundled', rows: withoutSampleSpec(rows) };
}

/** Newest valid cache file within [bundledDate, today], or undefined. */
function loadFromCache(bundledDate: string): LiteLlmPriceFile | undefined {
  const cached = readNewestCachedLiteLlmFile(litellmCacheDir(), bundledDate, todayUtc(), (message, error) =>
    logger.debug(`[litellm-prices] ${message}`, error)
  );
  return cached && { ...cached, origin: 'cache' };
}

/** Selected price file (cache if newer and valid, else bundled). Memoised per process. */
export function loadLiteLlmPrices(): LiteLlmPriceFile {
  if (!memo) {
    const bundled = loadBundled();
    memo = loadFromCache(bundled.sourceDate) ?? bundled;
  }
  return memo;
}

/** Drops the memoised selection so the next {@link loadLiteLlmPrices} re-reads the cache dir. */
export function resetLiteLlmPricesCache(): void {
  memo = undefined;
}
