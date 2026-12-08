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

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { getCodemiePath, getDirname } from './paths.js';
import { ConfigurationError } from './errors.js';
import { logger } from './logger.js';

export interface LiteLlmRow {
  input_cost_per_token?: number;
  output_cost_per_token?: number;
  cache_read_input_token_cost?: number;
  cache_creation_input_token_cost?: number;
  cache_creation_input_token_cost_above_1hr?: number;
  mode?: string;
  litellm_provider?: string;
}

export interface LiteLlmPriceFile {
  /** `YYYY-MM-DD` the file was taken from LiteLLM (bundled sidecar date, or the cache file name). */
  sourceDate: string;
  origin: 'bundled' | 'cache';
  rows: Record<string, LiteLlmRow>;
}

/** Fewer entries than this means a truncated or wrong download. */
const MIN_ENTRIES = 500;
const SAMPLE_SPEC_KEY = 'sample_spec';
const CACHE_FILE_RE = /^model_prices\.(\d{4}-\d{2}-\d{2})\.json$/;

const BUNDLED_DIR = join(getDirname(import.meta.url), 'litellm');

let memo: LiteLlmPriceFile | undefined;

/** Directory holding downloaded (cached) price files. */
export function litellmCacheDir(): string {
  return getCodemiePath('cache', 'litellm-prices');
}

/**
 * True only for an object with at least 500 entries in which at least one `claude-*` key has a
 * numeric `input_cost_per_token`.
 */
export function isUsableLiteLlmFile(json: unknown): json is Record<string, LiteLlmRow> {
  if (json === null || typeof json !== 'object' || Array.isArray(json)) return false;
  const entries = Object.entries(json as Record<string, unknown>);
  if (entries.length < MIN_ENTRIES) return false;
  return entries.some(([key, row]) => {
    if (!key.startsWith('claude-')) return false;
    if (row === null || typeof row !== 'object') return false;
    return typeof (row as LiteLlmRow).input_cost_per_token === 'number';
  });
}

function withoutSampleSpec(rows: Record<string, LiteLlmRow>): Record<string, LiteLlmRow> {
  const { [SAMPLE_SPEC_KEY]: _sample, ...rest } = rows;
  return rest;
}

function todayUtc(): string {
  return new Date().toISOString().slice(0, 10);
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
  const dir = litellmCacheDir();
  if (!existsSync(dir)) return undefined;

  const today = todayUtc();
  let dates: string[];
  try {
    dates = readdirSync(dir)
      .map((name) => CACHE_FILE_RE.exec(name)?.[1])
      .filter((date): date is string => date !== undefined)
      .filter((date) => date >= bundledDate && date <= today)
      .sort()
      .reverse();
  } catch (error) {
    logger.debug('[litellm-prices] cannot list cache dir', error);
    return undefined;
  }

  for (const date of dates) {
    try {
      const rows: unknown = JSON.parse(
        readFileSync(join(dir, `model_prices.${date}.json`), 'utf-8')
      );
      if (isUsableLiteLlmFile(rows)) {
        return { sourceDate: date, origin: 'cache', rows: withoutSampleSpec(rows) };
      }
      logger.debug(`[litellm-prices] ignoring unusable cache file for ${date}`);
    } catch (error) {
      logger.debug(`[litellm-prices] ignoring unreadable cache file for ${date}`, error);
    }
  }
  return undefined;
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
