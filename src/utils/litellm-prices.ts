/**
 * LiteLLM price file loader.
 *
 * Prices come from LiteLLM's `model_prices_and_context_window.json`, taken once at release time and
 * bundled with the package (`litellm/model_prices.json`, trimmed to the rows the CLI can price; the
 * date it was taken is in `litellm/model_prices.source.json`). The CLI never downloads a newer file:
 * a new price list ships with a new release. Refresh the bundled copy with `npm run prices:update`.
 *
 * Rows carry USD per single token (LiteLLM's own unit); callers convert.
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { getDirname } from './paths.js';
import { ConfigurationError } from './errors.js';
import { isUsableLiteLlmFile, withoutSampleSpec, type LiteLlmRow } from './litellm-rows.js';

export { isUsableLiteLlmFile, type LiteLlmRow } from './litellm-rows.js';

export interface LiteLlmPriceFile {
  /** `YYYY-MM-DD` the bundled file was taken from LiteLLM (the date in its sidecar). */
  sourceDate: string;
  rows: Record<string, LiteLlmRow>;
}

/** Resolved on first use, so importing this module has no side effect on `paths.js`. */
function bundledDir(): string {
  return join(getDirname(import.meta.url), 'litellm');
}

let memo: LiteLlmPriceFile | undefined;

/** The price file bundled with the package. Read once per process. */
export function loadLiteLlmPrices(): LiteLlmPriceFile {
  if (memo) return memo;
  const sidecar = JSON.parse(
    readFileSync(join(bundledDir(), 'model_prices.source.json'), 'utf-8')
  ) as { source_date?: unknown };
  const rows: unknown = JSON.parse(readFileSync(join(bundledDir(), 'model_prices.json'), 'utf-8'));
  if (typeof sidecar.source_date !== 'string' || !isUsableLiteLlmFile(rows)) {
    throw new ConfigurationError('Bundled LiteLLM price file is missing or unusable');
  }
  memo = { sourceDate: sidecar.source_date, rows: withoutSampleSpec(rows) };
  return memo;
}

/** Drops the memoised file so the next {@link loadLiteLlmPrices} reads it again (tests). */
export function resetLiteLlmPricesCache(): void {
  memo = undefined;
}
