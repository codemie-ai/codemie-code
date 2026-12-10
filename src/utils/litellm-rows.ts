/**
 * Pure LiteLLM price-row helpers: the usability rule, the row-to-rate conversion and CodeMie's own
 * rows.
 *
 * Kept free of the logger, config and keychain modules on purpose: the standalone Claude statusline
 * (src/agents/plugins/claude/plugin/statusline.ts) is bundled by esbuild and runs as a detached
 * `node <path>` process, and it must convert the price file with exactly the rules the analytics
 * report uses (litellm-prices.ts, pricing.ts), so both price from the same file.
 */

import { priceTableKey } from './price-resolution.js';

export interface LiteLlmRow {
  input_cost_per_token?: number;
  output_cost_per_token?: number;
  cache_read_input_token_cost?: number;
  cache_creation_input_token_cost?: number;
  cache_creation_input_token_cost_above_1hr?: number;
  mode?: string;
  litellm_provider?: string;
}

/** USD per single token, in LiteLLM field semantics. An absent field means "not priced". */
export interface PerTokenPrice {
  input?: number;
  output?: number;
  cache_read?: number;
  cache_write?: number;
  cache_write_1h?: number;
}

/**
 * Where a row came from: the LiteLLM file, {@link CODEMIE_PRICES} (CodeMie's own router models), or
 * {@link LOCAL_FALLBACK_PRICES} (a hand-kept price for a model LiteLLM has no direct row for). Only
 * LiteLLM rows are reported in `price_meta`, which declares `source: 'litellm'`.
 */
export type PriceOrigin = 'litellm' | 'codemie' | 'local';

/** A raw row before key normalization: per-token rates plus provenance. */
export interface RawPrice extends PerTokenPrice {
  origin?: PriceOrigin;
  estimated?: boolean;
}

/** Fewer entries than this means a truncated or wrong download. */
const MIN_ENTRIES = 500;
const SAMPLE_SPEC_KEY = 'sample_spec';

/** LiteLLM modes whose rows price chat-style token usage. A row without `mode` is kept too. */
const PRICED_MODES = new Set(['chat', 'completion', 'responses']);

/**
 * Image models that also bill prompt and output per token (Gemini's `-image` models, GPT Image
 * 1.5). Such a row prices token usage only when it carries both token rates: one with an input rate
 * alone bills its output per image, which a token count cannot price.
 */
const TOKEN_PRICED_IMAGE_MODE = 'image_generation';

/**
 * CodeMie-specific ids the LiteLLM file will never carry, USD per token. Merged over the LiteLLM
 * rows by every rate card (the report's and the statusline's).
 *
 * `claude-smart-router` is a Switchyard routing alias, not a generation model. The alias bills
 * only the Haiku classifier hop that picks a target; the generation itself is billed against the
 * model the router dispatched to, which arrives in the response body's own `model` field and is
 * priced from its own row. Haiku rates therefore price what this id actually costs — without a
 * row at all, `lookupPrice` returns null and the turn drops out of every cost total.
 */
export const CODEMIE_PRICES: Readonly<Record<string, RawPrice>> = {
  'claude-smart-router': {
    input: 1e-6, output: 5e-6, cache_read: 1e-7, cache_write: 1.25e-6, cache_write_1h: 2e-6, origin: 'codemie',
  },
};

/**
 * Prices of models the LiteLLM file has no direct row for (it carries only a reseller's row, such as
 * Vertex, or none), kept from the table the CLI priced with before it moved to LiteLLM, USD per
 * token. They are a fallback: a direct LiteLLM row for the same key always wins, and no reseller
 * alias replaces them, so a LiteLLM refresh that adds the real row takes over by itself. Every row is
 * flagged `estimated` (a hand-kept price, not a confirmed one), and none is reported in `price_meta`.
 * Review them when a refresh changes the picture; drop a row once LiteLLM carries the model directly.
 */
export const LOCAL_FALLBACK_PRICES: Readonly<Record<string, RawPrice>> = {
  // Kimi Code's recommended model: the Kimi reader supplies this id, LiteLLM has no row for it.
  'kimi-for-coding': { input: 6e-7, output: 3e-6, cache_read: 1e-7, origin: 'local', estimated: true },
  // Claude 3.5 Haiku direct from Anthropic: LiteLLM keeps only the Vertex rows (dearer, no cache rates).
  'claude-3-5-haiku': {
    input: 8e-7, output: 4e-6, cache_read: 8e-8, cache_write: 1e-6, cache_write_1h: 1.6e-6, origin: 'local', estimated: true,
  },
  'claude-3-5-haiku-20241022': {
    input: 8e-7, output: 4e-6, cache_read: 8e-8, cache_write: 1e-6, cache_write_1h: 1.6e-6, origin: 'local', estimated: true,
  },
  'claude-3-5-haiku-latest': {
    input: 8e-7, output: 4e-6, cache_read: 8e-8, cache_write: 1e-6, cache_write_1h: 1.6e-6, origin: 'local', estimated: true,
  },
  // Gemini 3 Flash: LiteLLM has only Kyma and Replicate rows, which disagree with each other.
  'gemini-3-flash': { input: 5e-7, output: 3e-6, cache_read: 5e-8, origin: 'local', estimated: true },
  // Kimi K3 as Kimi Code logs it (the bare id `k3`); LiteLLM has no row under that name.
  k3: { input: 3e-6, output: 1.5e-5, cache_read: 3e-7, cache_write: 3e-6, cache_write_1h: 6e-6, origin: 'local', estimated: true },
  // Anthropic's `-0` aliases and the family-first Sonnet 3.7 id: LiteLLM keys them only as dated or
  // version-first ids, which the lookup does not derive from these spellings.
  'claude-sonnet-4-0': {
    input: 3e-6, output: 1.5e-5, cache_read: 3e-7, cache_write: 3.75e-6, cache_write_1h: 6e-6, origin: 'local', estimated: true,
  },
  'claude-opus-4-0': {
    input: 1.5e-5, output: 7.5e-5, cache_read: 1.5e-6, cache_write: 1.875e-5, cache_write_1h: 3e-5, origin: 'local', estimated: true,
  },
  'claude-sonnet-3-7': {
    input: 3e-6, output: 1.5e-5, cache_read: 3e-7, cache_write: 3.75e-6, cache_write_1h: 6e-6, origin: 'local', estimated: true,
  },
  // xAI's bare fast ids: LiteLLM keys only their `-reasoning` / `-non-reasoning` variants.
  'grok-4-fast': { input: 2e-7, output: 5e-7, cache_read: 5e-8, cache_write: 2e-7, origin: 'local', estimated: true },
  'grok-4-1-fast': { input: 2e-7, output: 5e-7, cache_read: 5e-8, cache_write: 2e-7, origin: 'local', estimated: true },
  // Qwen3 Coder as served through CodeMie and Bedrock; no cache pricing is published for them.
  'qwen3-coder-480b': { input: 4.5e-7, output: 1.5e-6, origin: 'local', estimated: true },
  'qwen3-coder-480b-a35b-v1': { input: 4.5e-7, output: 1.8e-6, origin: 'local', estimated: true },
  'qwen3-coder-30b-a3b-v1': { input: 1.5e-7, output: 6e-7, origin: 'local', estimated: true },
  // GPT-5.3 Codex Spark: LiteLLM has no row; OpenAI bills no separate cache write.
  'gpt-5-3-codex-spark': { input: 1.75e-6, output: 1.4e-5, cache_read: 1.75e-7, cache_write: 0, origin: 'local', estimated: true },
};

/**
 * An Anthropic Bedrock geography row (`apac.anthropic.claude-haiku-4-5-20251001-v1:0`): geography and
 * the model after `anthropic.`.
 */
const BEDROCK_GEOGRAPHY_ROW_PATTERN = /^(us-gov|us|eu|apac|jp|au|in|ca)\.anthropic\.(.+)$/;
const BEDROCK_GEOGRAPHIES = ['us', 'eu', 'jp', 'au', 'apac', 'in', 'ca', 'us-gov'] as const;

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

/** The rows without LiteLLM's `sample_spec` documentation entry. */
export function withoutSampleSpec(rows: Record<string, LiteLlmRow>): Record<string, LiteLlmRow> {
  const { [SAMPLE_SPEC_KEY]: _sample, ...rest } = rows;
  return rest;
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

/** A usable rate: a finite number that is not negative. */
function isValidRate(rate: unknown): rate is number {
  return typeof rate === 'number' && Number.isFinite(rate) && rate >= 0;
}

/**
 * A row prices chat-style usage when its mode is absent or one of {@link PRICED_MODES} (or
 * {@link TOKEN_PRICED_IMAGE_MODE} with a numeric `output_cost_per_token`), its
 * `input_cost_per_token` is a number, every rate the row carries (input, output, cache read, cache
 * write, 1 h cache write) is a finite, non-negative number, and at least one rate is non-zero. A row
 * with any malformed rate (negative, non-numeric, null, NaN, Infinity) is rejected whole: a single
 * bad rate would otherwise give a negative or non-finite total, and `price_meta` built from it would
 * be dropped by the server for the whole session. An all-zero row (e.g. LiteLLM's `ollama/…-cloud`
 * entries) carries no price, so it stays "not priced" rather than "free".
 *
 * Keep scripts/litellm-trim.mjs `isPricedRow` in sync (litellm-trim.test.ts compares them).
 */
export function isPricedRow(row: LiteLlmRow | null | undefined): row is LiteLlmRow {
  if (row === null || typeof row !== 'object') return false;
  if (row.mode !== undefined && !PRICED_MODES.has(row.mode)) {
    if (row.mode !== TOKEN_PRICED_IMAGE_MODE || typeof row.output_cost_per_token !== 'number') return false;
  }
  if (typeof row.input_cost_per_token !== 'number') return false;
  const rates: unknown[] = [
    row.input_cost_per_token,
    row.output_cost_per_token,
    row.cache_read_input_token_cost,
    row.cache_creation_input_token_cost,
    row.cache_creation_input_token_cost_above_1hr,
  ];
  if (rates.some((rate) => rate !== undefined && !isValidRate(rate))) return false;
  return rates.some((rate) => isValidRate(rate) && rate > 0);
}

/**
 * Converts LiteLLM rows to raw rows: keeps the rows {@link isPricedRow} accepts, each under its
 * own key; adds {@link LOCAL_FALLBACK_PRICES} for the keys no row has; then adds an alias under the
 * part after the last `/` (in table-key form) when no row already has that key. When the provider rows
 * of that bare name include the model vendor's own row ({@link vendorRowKey}), that row is used as an
 * exact price. Otherwise, when they disagree on the price, the row {@link consensusKey} picks is used
 * but flagged `estimated`: a bare model name does not say which provider served it, so the figure must not read as an exact match
 * (leaving the name unpriced would drop most models LiteLLM lists only under a provider).
 */
export function rawPricesFromLiteLlm(rows: Record<string, LiteLlmRow>): Record<string, RawPrice> {
  const out: Record<string, RawPrice> = {};
  for (const [key, row] of Object.entries(rows)) {
    if (isPricedRow(row)) {
      out[key] = rawPriceFromLiteLlm(row);
    }
  }
  fillMissingGeographyCacheWrite1h(out);
  for (const [key, price] of Object.entries(LOCAL_FALLBACK_PRICES)) {
    if (!Object.hasOwn(out, key)) {
      out[key] = price;
    }
  }
  // Grouped by table key (lowercased, dots to dashes), so `gemini-3.1-pro` and `gemini-3-1-pro`
  // provider rows compete as one name rather than as two spellings the fold later picks between.
  const tableKeys = new Set(Object.keys(out).map(priceTableKey));
  const byAlias = new Map<string, string[]>();
  for (const key of Object.keys(out).sort()) {
    const slash = key.lastIndexOf('/');
    if (slash === -1) continue;
    const alias = priceTableKey(key.slice(slash + 1));
    if (alias && !tableKeys.has(alias)) {
      byAlias.set(alias, [...(byAlias.get(alias) ?? []), key]);
    }
  }
  for (const [alias, keys] of byAlias) {
    const vendorKey = vendorRowKey(alias, keys);
    if (vendorKey) {
      // The model vendor's own row is its list price: exact, not an estimate.
      out[alias] = out[vendorKey];
      continue;
    }
    const first = out[keys[0]];
    const agree = keys.every((key) => rawPricesEqual(out[key], first));
    out[alias] = agree ? first : { ...out[consensusKey(keys, out)], estimated: true };
  }
  return out;
}

/**
 * Gives an Anthropic Bedrock geography row that lists a 5-minute cache-write rate but no 1-hour one
 * the 1-hour rate of a sibling geography row of the same model, in place. Only a sibling whose
 * input, output, cache-read and cache-write rates all equal the row's is used, so the copied rate is
 * the one that row's own tier carries; no rate the row lists is replaced. LiteLLM omits the field
 * on some rows (`apac.anthropic.claude-haiku-4-5-20251001-v1:0`), and without it a 1-hour write
 * would be priced at the 5-minute rate.
 */
function fillMissingGeographyCacheWrite1h(prices: Record<string, RawPrice>): void {
  for (const [key, price] of Object.entries(prices)) {
    if (price.cache_write === undefined || price.cache_write_1h !== undefined) continue;
    const match = BEDROCK_GEOGRAPHY_ROW_PATTERN.exec(key);
    if (!match) continue;
    const [, own, model] = match;
    for (const geography of BEDROCK_GEOGRAPHIES) {
      if (geography === own) continue;
      const sibling = prices[`${geography}.anthropic.${model}`];
      if (sibling?.cache_write_1h !== undefined && sameTierRates(price, sibling)) {
        price.cache_write_1h = sibling.cache_write_1h;
        break;
      }
    }
  }
}

/** True when both rows list the same input, output, cache-read and cache-write rates. */
function sameTierRates(a: PerTokenPrice, b: PerTokenPrice): boolean {
  return a.input === b.input && a.output === b.output && a.cache_read === b.cache_read && a.cache_write === b.cache_write;
}

/**
 * LiteLLM provider prefixes of the vendor that makes a model family, in preference order. A bare
 * name of the family is priced from the vendor's own row (`moonshot/kimi-k2.6` for `kimi-k2-6`)
 * when the file has one, rather than from a reseller. Anthropic and OpenAI rows are keyed without a
 * prefix in LiteLLM, so they never reach this fallback.
 */
const VENDOR_PROVIDERS: ReadonlyArray<{ family: RegExp; providers: readonly string[] }> = [
  { family: /^gemini-/, providers: ['gemini', 'vertex_ai'] },
  { family: /^grok-/, providers: ['xai'] },
  { family: /^kimi-/, providers: ['moonshot'] },
  { family: /^glm-/, providers: ['zai'] },
  { family: /^minimax-/, providers: ['minimax'] },
  { family: /^deepseek-/, providers: ['deepseek'] },
  { family: /^(?:mistral|codestral|devstral|magistral|ministral)-/, providers: ['mistral'] },
  { family: /^qwen/, providers: ['dashscope'] },
];

/**
 * The vendor's own row among a bare name's provider rows: a `<vendor>/<model>` key (one segment
 * after the prefix, so a reseller path such as `vertex_ai/xai/…` is not the vendor's), the first
 * vendor prefix in preference order winning. Undefined when the family has no known vendor or the
 * file carries no row from it.
 */
function vendorRowKey(alias: string, sortedKeys: readonly string[]): string | undefined {
  const vendor = VENDOR_PROVIDERS.find(({ family }) => family.test(alias));
  if (!vendor) return undefined;
  for (const provider of vendor.providers) {
    const key = sortedKeys.find((candidate) => {
      const parts = candidate.split('/');
      return parts.length === 2 && parts[0].toLowerCase() === provider;
    });
    if (key) return key;
  }
  return undefined;
}

/** How many of the five rates a raw row carries with a non-zero value (a 0 prices nothing). */
function pricedRateCount(price: RawPrice): number {
  return RAW_PRICE_FIELDS.filter((field) => (price[field] ?? 0) > 0).length;
}

/**
 * Of provider rows that disagree, the one a bare name is priced from:
 *   1. the input/output price most of the rows share (the list price most providers resell at),
 *      the lower input rate on a tie, so one dear reseller does not set the price;
 *   2. among the rows at that price, the one with the most non-zero rates, so cache tokens keep
 *      their own rates where a reseller lists them;
 *   3. the first in sorted key order on a remaining tie.
 */
function consensusKey(sortedKeys: readonly string[], rows: Record<string, RawPrice>): string {
  const priceOf = (key: string): string => `${rows[key].input}|${rows[key].output ?? ''}`;
  const counts = new Map<string, number>();
  for (const key of sortedKeys) counts.set(priceOf(key), (counts.get(priceOf(key)) ?? 0) + 1);
  let chosen = priceOf(sortedKeys[0]);
  for (const [price, count] of counts) {
    const best = counts.get(chosen) ?? 0;
    const cheaper = Number(price.split('|')[0]) < Number(chosen.split('|')[0]);
    if (count > best || (count === best && cheaper)) chosen = price;
  }
  let pick = '';
  for (const key of sortedKeys) {
    if (priceOf(key) !== chosen) continue;
    if (pick === '' || pricedRateCount(rows[key]) > pricedRateCount(rows[pick])) pick = key;
  }
  return pick;
}

/** Two raw keys that fold to the same table key with different prices. */
export interface PriceKeyConflict {
  rawKey: string;
  holder: string;
  key: string;
  /** The raw key the keep-canonical policy keeps (`rawKey` or `holder`). */
  kept: string;
}

const RAW_PRICE_FIELDS = ['input', 'output', 'cache_read', 'cache_write', 'cache_write_1h'] as const;

function rawPricesEqual(a: RawPrice, b: RawPrice): boolean {
  return (
    RAW_PRICE_FIELDS.every((field) => a[field] === b[field])
    && (a.origin ?? 'litellm') === (b.origin ?? 'litellm')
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
 * Re-keys raw rows by their table key ({@link priceTableKey}: lowercased, dots to dashes), skipping
 * `_`-prefixed keys. Two raw keys that fold together with identical prices are fine; with different
 * prices the raw key already equal to its table key wins, else the lexicographically first one.
 * `onConflict` sees every such conflict first and may throw to reject the whole table.
 */
export function foldPriceKeys(
  rows: Record<string, RawPrice>,
  onConflict: (conflict: PriceKeyConflict) => void = () => undefined,
): Record<string, RawPrice> {
  const folded: Record<string, RawPrice> = {};
  const heldBy: Record<string, string> = {};
  for (const [rawKey, raw] of Object.entries(rows)) {
    if (rawKey.startsWith('_')) {
      continue; // skip _meta and similar
    }
    const key = priceTableKey(rawKey);
    const existing = folded[key];
    if (existing && !rawPricesEqual(existing, raw)) {
      const holder = heldBy[key];
      const kept = prefersCandidate(rawKey, holder, key) ? rawKey : holder;
      onConflict({ rawKey, holder, key, kept });
      if (kept === holder) {
        continue;
      }
    }
    folded[key] = raw;
    heldBy[key] = rawKey;
  }
  return folded;
}

/** The LiteLLM price fields a packed row carries, in tuple order. */
const PACKED_FIELDS = [
  'input_cost_per_token',
  'output_cost_per_token',
  'cache_read_input_token_cost',
  'cache_creation_input_token_cost',
  'cache_creation_input_token_cost_above_1hr',
] as const;

/** One LiteLLM row as a tuple of {@link PACKED_FIELDS}; `null` marks an absent field. */
export type PackedLiteLlmRow = Array<number | null>;

/**
 * Compact form of priced LiteLLM rows, for inlining into the statusline bundle: only rows
 * {@link isPricedRow} accepts, only their price fields (`mode` is dropped, which is safe because
 * the filter already ran). Round-trips through {@link unpackLiteLlmRows}.
 */
export function packLiteLlmRows(rows: Record<string, LiteLlmRow>): Record<string, PackedLiteLlmRow> {
  const packed: Record<string, PackedLiteLlmRow> = {};
  for (const [key, row] of Object.entries(rows)) {
    if (isPricedRow(row)) {
      packed[key] = PACKED_FIELDS.map((field) => row[field] ?? null);
    }
  }
  return packed;
}

/** Inverse of {@link packLiteLlmRows}. Malformed entries are skipped. */
export function unpackLiteLlmRows(packed: Record<string, PackedLiteLlmRow>): Record<string, LiteLlmRow> {
  const rows: Record<string, LiteLlmRow> = {};
  for (const [key, tuple] of Object.entries(packed)) {
    if (!Array.isArray(tuple)) continue;
    const row: LiteLlmRow = {};
    PACKED_FIELDS.forEach((field, i) => {
      const value = tuple[i];
      if (typeof value === 'number') row[field] = value;
    });
    rows[key] = row;
  }
  return rows;
}
