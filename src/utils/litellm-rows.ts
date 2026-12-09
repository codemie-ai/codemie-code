/**
 * Pure LiteLLM price-row helpers: the usability rule, the cache-file selection rule, the
 * row-to-rate conversion and CodeMie's own rows.
 *
 * Kept free of the logger, config and keychain modules on purpose: the standalone Claude statusline
 * (src/agents/plugins/claude/plugin/statusline.ts) is bundled by esbuild and runs as a detached
 * `node <path>` process, and it must select and convert the price file with exactly the rules the
 * analytics report uses (litellm-prices.ts, pricing.ts), so both price with the same file.
 */

import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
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
 * Where a row came from: the LiteLLM file, or {@link CODEMIE_PRICES} (CodeMie's own router
 * models). CodeMie rows are never reported in `price_meta`, which declares `source: 'litellm'`.
 */
export type PriceOrigin = 'litellm' | 'codemie';

/** A raw row before key normalization: per-token rates plus provenance. */
export interface RawPrice extends PerTokenPrice {
  origin?: PriceOrigin;
  estimated?: boolean;
}

/** A price file picked from the cache dir. */
export interface CachedLiteLlmFile {
  /** `YYYY-MM-DD` taken from the cache file name. */
  sourceDate: string;
  rows: Record<string, LiteLlmRow>;
}

/** Fewer entries than this means a truncated or wrong download. */
const MIN_ENTRIES = 500;
const SAMPLE_SPEC_KEY = 'sample_spec';
const CACHE_FILE_RE = /^model_prices\.(\d{4}-\d{2}-\d{2})\.json$/;

/** Name of the cache file holding the price file taken on `date` (`YYYY-MM-DD`). */
export function cachedLiteLlmFileName(date: string): string {
  return `model_prices.${date}.json`;
}

/** The `YYYY-MM-DD` of a cache file name, or undefined for any other name. */
export function cachedLiteLlmFileDate(name: string): string | undefined {
  return CACHE_FILE_RE.exec(name)?.[1];
}

/**
 * The kill switch: `CODEMIE_PRICES_REFRESH=off` stops the daily download and makes every reader
 * (report, daemon, statusline) ignore cache files and use only the copy bundled with the package.
 */
export function pricesRefreshDisabled(): boolean {
  return process.env.CODEMIE_PRICES_REFRESH?.trim().toLowerCase() === 'off';
}

/** LiteLLM modes whose rows price chat-style token usage. A row without `mode` is kept too. */
const PRICED_MODES = new Set(['chat', 'completion', 'responses']);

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

/** `YYYY-MM-DD` of today in UTC. */
export function todayUtc(): string {
  return new Date().toISOString().slice(0, 10);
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

/** The rows without LiteLLM's `sample_spec` documentation entry. */
export function withoutSampleSpec(rows: Record<string, LiteLlmRow>): Record<string, LiteLlmRow> {
  const { [SAMPLE_SPEC_KEY]: _sample, ...rest } = rows;
  return rest;
}

/**
 * Newest usable `model_prices.<date>.json` in `dir` dated within [`minDate`, `today`], or
 * undefined. Never throws: an unlistable dir or an unreadable/unusable file is reported through
 * `onSkip` and skipped.
 */
export function readNewestCachedLiteLlmFile(
  dir: string,
  minDate: string,
  today: string = todayUtc(),
  onSkip: (message: string, error?: unknown) => void = () => undefined,
): CachedLiteLlmFile | undefined {
  let dates: string[];
  try {
    dates = readdirSync(dir)
      .map(cachedLiteLlmFileDate)
      .filter((date): date is string => date !== undefined)
      .filter((date) => date >= minDate && date <= today)
      .sort()
      .reverse();
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') onSkip('cannot list cache dir', error);
    return undefined;
  }

  for (const date of dates) {
    try {
      const rows: unknown = JSON.parse(readFileSync(join(dir, cachedLiteLlmFileName(date)), 'utf-8'));
      if (isUsableLiteLlmFile(rows)) {
        return { sourceDate: date, rows: withoutSampleSpec(rows) };
      }
      onSkip(`ignoring unusable cache file for ${date}`);
    } catch (error) {
      onSkip(`ignoring unreadable cache file for ${date}`, error);
    }
  }
  return undefined;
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
 * A row prices chat-style usage when its mode is absent or one of {@link PRICED_MODES}, its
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
  if (row.mode !== undefined && !PRICED_MODES.has(row.mode)) return false;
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
 * own key; then, in sorted key order, adds an alias
 * under the part after the last `/` when no row already has that bare key (first alias wins).
 */
export function rawPricesFromLiteLlm(rows: Record<string, LiteLlmRow>): Record<string, RawPrice> {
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
