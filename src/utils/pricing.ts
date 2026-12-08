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
import { loadLiteLlmPrices, type LiteLlmPriceFile, type LiteLlmRow } from './litellm-prices.js';
import { logger } from './logger.js';
import { priceTableKey, resolvePriceKey, type PriceMatch } from './price-resolution.js';

export { canonicalizeModelId } from './price-resolution.js';

/** USD per single token, in LiteLLM field semantics. An absent field means "not priced". */
export interface PerTokenPrice {
  input?: number;
  output?: number;
  cache_read?: number;
  cache_write?: number;
  cache_write_1h?: number;
}

/**
 * Where a row came from: the LiteLLM file, or {@link CODEMIE_PRICES} (CodeMie's own router
 * models). CodeMie rows are never reported in `price_meta`, which declares `source: 'litellm'`.
 */
export type PriceOrigin = 'litellm' | 'codemie';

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

/** A raw row before key normalization: per-token rates plus provenance. */
export interface RawPrice extends PerTokenPrice {
  origin?: PriceOrigin;
  estimated?: boolean;
}

export interface BuildPriceTableOptions {
  /**
   * What to do when two raw keys normalize to the same table key with different prices.
   * `throw` (default) rejects the table; `keep-canonical` keeps the raw key already in normalized
   * form, else the lexicographically first one.
   */
  onConflict: 'throw' | 'keep-canonical';
}

/**
 * CodeMie-specific ids the LiteLLM file will never carry, USD per token. Merged over the LiteLLM
 * rows in {@link table}.
 *
 * `claude-smart-router` is a Switchyard routing alias, not a generation model. The alias bills
 * only the Haiku classifier hop that picks a target; the generation itself is billed against the
 * model the router dispatched to, which arrives in the response body's own `model` field and is
 * priced from its own row. Haiku rates therefore price what this id actually costs — without a
 * row at all, `lookupPrice` returns null and the turn drops out of every cost total.
 */
const CODEMIE_PRICES: Record<string, RawPrice> = {
  'claude-smart-router': {
    input: 1e-6, output: 5e-6, cache_read: 1e-7, cache_write: 1.25e-6, cache_write_1h: 2e-6, origin: 'codemie',
  },
};

/** LiteLLM modes whose rows price chat-style token usage. A row without `mode` is kept too. */
const PRICED_MODES = new Set(['chat', 'completion', 'responses']);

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
  // Getters on the literal are own enumerable properties, so JSON.stringify (the statusline's
  // embedded rate card) and object spread still see the per-1M values.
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

function pricesEqual(a: ModelPrice, b: ModelPrice): boolean {
  return (
    PER_TOKEN_FIELDS.every((field) => a.perToken[field] === b.perToken[field])
    && a.origin === b.origin
    && a.estimated === b.estimated
  );
}

/** Raw key `candidate` should replace `holder` under the keep-canonical policy. */
function prefersCandidate(candidate: string, holder: string, key: string): boolean {
  const candidateCanonical = candidate === key;
  const holderCanonical = holder === key;
  if (candidateCanonical !== holderCanonical) {
    return candidateCanonical;
  }
  return candidate < holder;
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
  const built: Record<string, ModelPrice> = {};
  const heldBy: Record<string, string> = {};
  for (const [rawKey, raw] of Object.entries(rows)) {
    if (rawKey.startsWith('_')) {
      continue; // skip _meta and similar
    }
    const key = priceTableKey(rawKey);
    const price = toModelPrice(raw);
    const existing = built[key];
    if (existing && !pricesEqual(existing, price)) {
      if (opts.onConflict === 'throw') {
        throw new ConfigurationError(
          `[pricing] "${rawKey}" normalizes to key "${key}", which already holds a different price`,
        );
      }
      const holder = heldBy[key];
      const keep = prefersCandidate(rawKey, holder, key) ? rawKey : holder;
      logger.debug(`[pricing] "${rawKey}" and "${holder}" both normalize to "${key}" with different prices; keeping "${keep}"`);
      if (keep === holder) {
        continue;
      }
    }
    built[key] = price;
    heldBy[key] = rawKey;
  }
  return built;
}

function rawPriceFromLiteLlm(row: LiteLlmRow): RawPrice {
  const raw: RawPrice = { origin: 'litellm' };
  if (row.input_cost_per_token !== undefined) raw.input = row.input_cost_per_token;
  if (row.output_cost_per_token !== undefined) raw.output = row.output_cost_per_token;
  if (row.cache_read_input_token_cost !== undefined) raw.cache_read = row.cache_read_input_token_cost;
  if (row.cache_creation_input_token_cost !== undefined) raw.cache_write = row.cache_creation_input_token_cost;
  if (row.cache_creation_input_token_cost_above_1hr !== undefined) {
    raw.cache_write_1h = row.cache_creation_input_token_cost_above_1hr;
  }
  return raw;
}

/**
 * A row prices chat-style usage when its mode is absent or one of {@link PRICED_MODES}, its
 * `input_cost_per_token` is a number, and at least one rate is non-zero. An all-zero row (e.g.
 * LiteLLM's `ollama/…-cloud` entries) carries no price, so it stays "not priced" rather than "free".
 */
function isPricedRow(row: LiteLlmRow | null | undefined): row is LiteLlmRow {
  if (row === null || typeof row !== 'object') return false;
  if (row.mode !== undefined && !PRICED_MODES.has(row.mode)) return false;
  if (typeof row.input_cost_per_token !== 'number') return false;
  const rates = [
    row.input_cost_per_token,
    row.output_cost_per_token,
    row.cache_read_input_token_cost,
    row.cache_creation_input_token_cost,
    row.cache_creation_input_token_cost_above_1hr,
  ];
  return rates.some((rate) => typeof rate === 'number' && rate > 0);
}

/**
 * Converts LiteLLM rows to raw rows: keeps the rows {@link isPricedRow} accepts, each under its
 * own key; then, in sorted key order, adds an alias
 * under the part after the last `/` when no row already has that bare key (first alias wins).
 */
function rawPricesFromLiteLlm(rows: Record<string, LiteLlmRow>): Record<string, RawPrice> {
  const out: Record<string, RawPrice> = {};
  for (const [key, row] of Object.entries(rows)) {
    if (isPricedRow(row)) {
      out[key] = rawPriceFromLiteLlm(row);
    }
  }
  for (const key of Object.keys(out).sort()) {
    const slash = key.lastIndexOf('/');
    if (slash === -1) continue;
    const alias = key.slice(slash + 1);
    if (alias && !Object.hasOwn(out, alias)) {
      out[alias] = out[key];
    }
  }
  return out;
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
 * key lowercased. Exported so consumers that cannot import this module — the standalone Claude
 * statusline, which runs as a detached `node <path>` process — can be handed the same rates.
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
