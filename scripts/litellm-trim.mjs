/**
 * Trims a LiteLLM price file to what the CLI can price, for the copy bundled with the package
 * (src/utils/litellm/model_prices.json). Used by scripts/update-litellm-prices.mjs.
 *
 * Kept rows are exactly the ones src/utils/litellm-rows.ts `isPricedRow` accepts: `mode` absent or
 * one of chat/completion/responses (or image_generation with a numeric `output_cost_per_token`),
 * a numeric `input_cost_per_token`, and at least one non-zero
 * rate. Every other row is ignored by the rate card anyway (and by its bare-key aliases, which are
 * built from priced rows only), so the priced key set, and every price, stay the same. Each kept
 * row carries only the price fields the loader, the rate card and `price_meta` read, plus `mode`.
 *
 * Plain JS with no imports, so `npm run prices:update` needs no build first. Keep the rule in sync
 * with isPricedRow (litellm-trim.test.ts compares them).
 */

/** The row fields the trimmed file keeps, in output order. */
export const TRIMMED_FIELDS = [
  'input_cost_per_token',
  'output_cost_per_token',
  'cache_read_input_token_cost',
  'cache_creation_input_token_cost',
  'cache_creation_input_token_cost_above_1hr',
  'mode',
];

const RATE_FIELDS = TRIMMED_FIELDS.filter((field) => field !== 'mode');
const PRICED_MODES = new Set(['chat', 'completion', 'responses']);
// An image model row prices token usage only with both token rates (see litellm-rows.ts).
const TOKEN_PRICED_IMAGE_MODE = 'image_generation';

/** A usable rate: a finite number that is not negative. */
function isValidRate(rate) {
  return typeof rate === 'number' && Number.isFinite(rate) && rate >= 0;
}

export function isPricedRow(row) {
  if (row === null || typeof row !== 'object' || Array.isArray(row)) return false;
  if (row.mode !== undefined && !PRICED_MODES.has(row.mode)) {
    if (row.mode !== TOKEN_PRICED_IMAGE_MODE || typeof row.output_cost_per_token !== 'number') return false;
  }
  if (typeof row.input_cost_per_token !== 'number') return false;
  // Every rate the row carries must be valid (a malformed one rejects the whole row), and at least one non-zero.
  if (RATE_FIELDS.some((field) => row[field] !== undefined && !isValidRate(row[field]))) return false;
  return RATE_FIELDS.some((field) => isValidRate(row[field]) && row[field] > 0);
}

/**
 * The priced rows of `rows`, in their original order, each reduced to {@link TRIMMED_FIELDS}.
 *
 * @param {Record<string, unknown>} rows
 * @returns {Record<string, Record<string, number | string>>}
 */
export function trimLiteLlmPrices(rows) {
  const trimmed = {};
  for (const [key, row] of Object.entries(rows)) {
    if (!isPricedRow(row)) continue;
    const kept = {};
    for (const field of TRIMMED_FIELDS) {
      if (row[field] !== undefined) kept[field] = row[field];
    }
    trimmed[key] = kept;
  }
  return trimmed;
}
