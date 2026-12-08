/**
 * Model pricing lookup.
 *
 * Data is the LiteLLM price file (`model_prices_and_context_window.json`) selected by
 * {@link loadLiteLlmPrices}: a newer valid cached download, else the dated copy bundled with the
 * package. Each row keeps LiteLLM's own values, USD per token, verbatim in {@link ModelPrice.perToken};
 * the per-1,000,000-token fields (`input`, `output`, `cacheRead`, `cacheCreation`, `cacheWrite1h`)
 * are read-only views derived from it. A field the file lacks stays `undefined` in both views.
 */

import { applyBedrockRegionalPremium } from './bedrock-pricing.mjs';
import { ConfigurationError } from './errors.js';
import { loadLiteLlmPrices, type LiteLlmPriceFile } from './litellm-prices.js';
import {
  CODEMIE_PRICES,
  foldPriceKeys,
  rawPricesFromLiteLlm,
  type PerTokenPrice,
  type PriceOrigin,
  type RawPrice,
} from './litellm-rows.js';
import { logger } from './logger.js';
import { resolvePriceKey, type PriceMatch } from './price-resolution.js';

export { canonicalizeModelId } from './price-resolution.js';
export type { PerTokenPrice, PriceOrigin, RawPrice } from './litellm-rows.js';

/**
 * One model's rates. {@link perToken} is the single source; the per-1,000,000-token fields are
 * getters derived from it (`perToken × 1e6`), `undefined` when the source field is absent.
 */
export interface ModelPrice {
  readonly perToken: PerTokenPrice;
  readonly origin: PriceOrigin;
  /** USD per 1,000,000 input tokens. */
  readonly input?: number;
  /** USD per 1,000,000 output tokens. */
  readonly output?: number;
  /** USD per 1,000,000 cache-read tokens. */
  readonly cacheRead?: number;
  /** USD per 1,000,000 cache-write (5m TTL) tokens. */
  readonly cacheCreation?: number;
  /** USD per 1,000,000 cache-write (1h TTL) tokens. */
  readonly cacheWrite1h?: number;
  /**
   * True when this row is an estimate rather than a published rate. LiteLLM rows never are; kept so
   * callers can still surface "estimated" for an injected row that sets it.
   */
  readonly estimated?: boolean;
}

export interface BuildPriceTableOptions {
  /**
   * What to do when two raw keys normalize to the same table key with different prices.
   * `throw` (default) rejects the table; `keep-canonical` keeps the raw key already in normalized
   * form, else the lexicographically first one.
   */
  onConflict: 'throw' | 'keep-canonical';
}

const PER_TOKEN_FIELDS = ['input', 'output', 'cache_read', 'cache_write', 'cache_write_1h'] as const;

let TABLE: Record<string, ModelPrice> | null = null;
let TABLE_SOURCE: LiteLlmPriceFile | null = null;

function perMillion(value: number | undefined): number | undefined {
  return value === undefined ? undefined : value * 1_000_000;
}

function toModelPrice(raw: RawPrice): ModelPrice {
  const perToken: PerTokenPrice = {};
  for (const field of PER_TOKEN_FIELDS) {
    if (raw[field] !== undefined) {
      perToken[field] = raw[field];
    }
  }
  const origin: PriceOrigin = raw.origin ?? 'litellm';
  const estimated = raw.estimated;
  // Getters on the literal are own enumerable properties, so JSON.stringify and object spread
  // still see the per-1M values.
  return {
    perToken,
    origin,
    estimated,
    get input() { return perMillion(perToken.input); },
    get output() { return perMillion(perToken.output); },
    get cacheRead() { return perMillion(perToken.cache_read); },
    get cacheCreation() { return perMillion(perToken.cache_write); },
    get cacheWrite1h() { return perMillion(perToken.cache_write_1h); },
  };
}

/**
 * Builds the rate card from a bag of raw rows (the converted LiteLLM file, an injected fixture for
 * tests, or any merge of the two): every key is lowercased and dots are turned to dashes, so
 * `GLM-4.7` and `glm-4-7` land on the same table entry. Two distinct raw keys that normalize to the
 * same table key with identical prices are fine. With different prices the default (`throw`)
 * rejects the table; `keep-canonical` keeps the raw key that already equals its normalized form,
 * else the lexicographically first one, and logs both keys at debug level.
 */
export function buildPriceTable(
  rows: Record<string, RawPrice>,
  opts: BuildPriceTableOptions = { onConflict: 'throw' },
): Record<string, ModelPrice> {
  const folded = foldPriceKeys(rows, ({ rawKey, holder, key, kept }) => {
    if (opts.onConflict === 'throw') {
      throw new ConfigurationError(
        `[pricing] "${rawKey}" normalizes to key "${key}", which already holds a different price`,
      );
    }
    logger.debug(`[pricing] "${rawKey}" and "${holder}" both normalize to "${key}" with different prices; keeping "${kept}"`);
  });
  const built: Record<string, ModelPrice> = {};
  for (const [key, raw] of Object.entries(folded)) {
    built[key] = toModelPrice(raw);
  }
  return built;
}

function table(): Record<string, ModelPrice> {
  const file = loadLiteLlmPrices();
  if (TABLE && TABLE_SOURCE === file) {
    return TABLE;
  }
  TABLE = buildPriceTable({ ...rawPricesFromLiteLlm(file.rows), ...CODEMIE_PRICES }, { onConflict: 'keep-canonical' });
  TABLE_SOURCE = file;
  return TABLE;
}

/**
 * The fully built rate card: the LiteLLM rows with {@link CODEMIE_PRICES} merged over them and every
 * key lowercased. The standalone Claude statusline cannot import this module (it pulls the logger);
 * it builds the same card from the same file through litellm-rows.ts.
 */
export function priceTable(): Record<string, ModelPrice> {
  return table();
}

/** `YYYY-MM-DD` of the LiteLLM price file the rate card was built from. */
export function priceSourceDate(): string {
  return loadLiteLlmPrices().sourceDate;
}

/** How {@link resolvePrice} matched an observed model id to a table row. */
export interface PriceResolution {
  price: ModelPrice;
  /** The matched row's per-token rates (same object as `price.perToken`). */
  perToken: PerTokenPrice;
  origin: PriceOrigin;
  key: string;
  match: PriceMatch;
  estimated: boolean;
}

/**
 * Resolves pricing for a model, reporting how it was matched. Returns null when no entry
 * matches (the caller marks the model `unpriced` — never a silent $0, and never a guessed
 * family/tier price). The lookup order (the raw id as-is, then its canonical form exact, then one
 * snapshot suffix stripped, then a version-first Claude id reordered to family-first) lives in
 * {@link resolvePriceKey}, shared with the Claude statusline so the two can never price the same
 * id differently.
 *
 * Pass the raw backend id straight through rather than pre-normalizing it: a Bedrock/Vertex id
 * such as `us.anthropic.…` resolves to its own regional LiteLLM row only in its raw form.
 */
export function resolvePrice(model: string): PriceResolution | null {
  const prices = table();
  const hit = resolvePriceKey(model, (key) => (Object.hasOwn(prices, key) ? prices[key] : undefined));
  if (!hit) {
    return null;
  }
  // LiteLLM rows carry no bedrockRegionalMultiplier (regional rates come from their own exact
  // keys, e.g. `us.anthropic.…`), so this is a no-op for them; kept wired for any row that sets one.
  const price = applyBedrockRegionalPremium(hit.value, model);
  return {
    price,
    perToken: price.perToken,
    origin: price.origin,
    key: hit.key,
    match: hit.match,
    estimated: hit.value.estimated ?? false,
  };
}

/**
 * Look up pricing for a model. Returns null when no entry matches. Thin wrapper over
 * {@link resolvePrice} for callers that only need the price, not its provenance.
 */
export function lookupPrice(model: string): ModelPrice | null {
  return resolvePrice(model)?.price ?? null;
}
