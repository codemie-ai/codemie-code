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

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { getCodemiePath, getDirname } from './paths.js';
import { ConfigurationError } from './errors.js';
import { logger } from './logger.js';
import {
  cachedLiteLlmFileDate,
  isUsableLiteLlmFile,
  pricesRefreshDisabled,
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

/** Resolved on first use, so importing this module has no side effect on `paths.js`. */
function bundledDir(): string {
  return join(getDirname(import.meta.url), 'litellm');
}

let memo: LiteLlmPriceFile | undefined;
/** What the cache dir looked like when {@link memo} was selected; see {@link cacheSignature}. */
let memoSignature = '';
let bundledMemo: LiteLlmPriceFile | undefined;
let bundledDateMemo: string | undefined;

/** Directory holding downloaded (cached) price files. */
export function litellmCacheDir(): string {
  return getCodemiePath('cache', 'litellm-prices');
}

/**
 * The bundled copy's date, from its small sidecar only: a hook process whose cache file wins never
 * has to parse the bundled price file itself.
 */
function bundledSourceDate(): string {
  if (bundledDateMemo) return bundledDateMemo;
  const sidecar = JSON.parse(
    readFileSync(join(bundledDir(), 'model_prices.source.json'), 'utf-8')
  ) as { source_date?: unknown };
  if (typeof sidecar.source_date !== 'string') {
    throw new ConfigurationError('Bundled LiteLLM price file is missing or unusable');
  }
  bundledDateMemo = sidecar.source_date;
  return bundledDateMemo;
}

function loadBundled(): LiteLlmPriceFile {
  if (bundledMemo) return bundledMemo;
  const sourceDate = bundledSourceDate();
  const rows: unknown = JSON.parse(readFileSync(join(bundledDir(), 'model_prices.json'), 'utf-8'));
  if (!isUsableLiteLlmFile(rows)) {
    throw new ConfigurationError('Bundled LiteLLM price file is missing or unusable');
  }
  bundledMemo = { sourceDate, origin: 'bundled', rows: withoutSampleSpec(rows) };
  return bundledMemo;
}

/** The copy shipped with the package (never a cache file); also the jump guard's reference. */
export function loadBundledLiteLlmPrices(): LiteLlmPriceFile {
  return loadBundled();
}

/**
 * Identifies the cache files {@link loadLiteLlmPrices} could pick: name, mtime and size of every
 * dated file in [`bundledDate`, today]. Changes when a file appears, is replaced or is removed;
 * `off` while the kill switch is set.
 */
function cacheSignature(bundledDate: string): string {
  if (pricesRefreshDisabled()) return 'off';
  const dir = litellmCacheDir();
  const today = todayUtc();
  try {
    return readdirSync(dir)
      .filter((name) => {
        const date = cachedLiteLlmFileDate(name);
        return date !== undefined && date >= bundledDate && date <= today;
      })
      .sort()
      .map((name) => {
        try {
          const { mtimeMs, size } = statSync(join(dir, name));
          return `${name}:${mtimeMs}:${size}`;
        } catch {
          return `${name}:gone`; // removed between listing and stat
        }
      })
      .join('|');
  } catch {
    return ''; // no cache dir yet
  }
}

/** Newest valid cache file within [bundledDate, today], or undefined. */
function loadFromCache(bundledDate: string): LiteLlmPriceFile | undefined {
  const cached = readNewestCachedLiteLlmFile(litellmCacheDir(), bundledDate, todayUtc(), (message, error) =>
    logger.debug(`[litellm-prices] ${message}`, error)
  );
  return cached && { ...cached, origin: 'cache' };
}

/**
 * Selected price file (cache if newer and valid, else bundled). Memoised per process; a long-lived
 * process calls {@link recheckLiteLlmPrices} to pick up a newer file. With
 * `CODEMIE_PRICES_REFRESH=off` only the bundled copy is used.
 */
export function loadLiteLlmPrices(): LiteLlmPriceFile {
  if (!memo) {
    const bundledDate = bundledSourceDate();
    // Taken before the read: a file that lands meanwhile changes the signature at the next recheck.
    memoSignature = cacheSignature(bundledDate);
    // The bundled file is parsed only when no cache file wins.
    memo = (pricesRefreshDisabled() ? undefined : loadFromCache(bundledDate)) ?? loadBundled();
  }
  return memo;
}

/**
 * Drops the memo when the cache dir changed since the selection (a new, replaced or removed file),
 * so the next {@link loadLiteLlmPrices} re-selects. The memoised object is kept otherwise, which
 * keeps dependants keyed on its identity (the rate card in pricing.ts) from rebuilding.
 */
export function recheckLiteLlmPrices(): void {
  if (!memo) return;
  if (cacheSignature(bundledSourceDate()) !== memoSignature) {
    memo = undefined;
  }
}

/** Drops the memoised selection so the next {@link loadLiteLlmPrices} re-reads the cache dir. */
export function resetLiteLlmPricesCache(): void {
  memo = undefined;
  memoSignature = '';
}
