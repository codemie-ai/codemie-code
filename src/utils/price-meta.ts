import { createHash } from 'node:crypto';
import { canonicalJson } from './canonical-json.js';
import { logger } from './logger.js';
import { priceSourceDate, resolvePrice, type PerTokenPrice } from './pricing.js';

/**
 * The `price_meta` object sent on telemetry events: the LiteLLM per-token rates the CLI used,
 * keyed by the event's `model` exactly as sent. Wire contract fixed by CodeMie MR 5102.
 */
export interface PriceMeta {
  version: 1;
  source: 'litellm';
  source_date: string;
  models: Record<string, PerTokenPrice>;
}

/** CodeMie rejects a `price_meta` whose compact JSON is larger than this. */
export const PRICE_META_MAX_BYTES = 16384;

const PER_TOKEN_FIELDS = ['input', 'output', 'cache_read', 'cache_write', 'cache_write_1h'] as const;

function litellmRates(id: string | undefined): PerTokenPrice | null {
  if (!id || id.trim() === '') {
    return null;
  }
  const hit = resolvePrice(id);
  // CodeMie's own router rows are not LiteLLM prices; `price_meta` declares `source: 'litellm'`.
  // An estimated row (a bare-name alias whose provider rows disagree) is not an exact LiteLLM price
  // either: CodeMie would store it as the session's price, so the model is left to its own catalog.
  if (!hit || hit.origin !== 'litellm' || hit.estimated) {
    return null;
  }
  const rates: PerTokenPrice = {};
  for (const field of PER_TOKEN_FIELDS) {
    const value = hit.perToken[field];
    if (typeof value === 'number') {
      rates[field] = value;
    }
  }
  return rates;
}

/**
 * Builds `price_meta` for a set of models. Each entry is `[sentModel, lookupId]`: the result is
 * keyed by `sentModel`, and the price is resolved by `lookupId` first, then `sentModel`.
 * Models the CLI cannot price from an exact LiteLLM row are omitted. Returns `null` when none is
 * priceable or when the compact JSON would exceed {@link PRICE_META_MAX_BYTES}.
 */
export function buildPriceMeta(entries: Iterable<[string, string | undefined]>): PriceMeta | null {
  const found = new Map<string, PerTokenPrice>();
  for (const [sentModel, lookupId] of entries) {
    if (sentModel.trim() === '' || found.has(sentModel)) {
      continue;
    }
    const rates = litellmRates(lookupId) ?? litellmRates(sentModel);
    if (rates) {
      found.set(sentModel, rates);
    }
  }
  if (found.size === 0) {
    return null;
  }
  const models: Record<string, PerTokenPrice> = {};
  for (const key of [...found.keys()].sort()) {
    models[key] = found.get(key) as PerTokenPrice;
  }
  const meta: PriceMeta = { version: 1, source: 'litellm', source_date: priceSourceDate(), models };
  const bytes = Buffer.byteLength(JSON.stringify(meta), 'utf8');
  if (bytes > PRICE_META_MAX_BYTES) {
    logger.debug(`[price-meta] dropped: ${bytes} bytes for ${found.size} models exceeds ${PRICE_META_MAX_BYTES}`);
    return null;
  }
  return meta;
}

/**
 * First 12 hex chars of the sha256 of the canonical JSON of `meta.models` only (`''` for null).
 * A new `source_date` with equal prices keeps the same value, so sessions do not re-send daily.
 * This is the CLI's event-id discriminator, not CodeMie's `price_meta_key`.
 */
export function priceMetaDiscriminator(meta: PriceMeta | null): string {
  if (!meta) {
    return '';
  }
  return createHash('sha256').update(canonicalJson(meta.models)).digest('hex').slice(0, 12);
}
