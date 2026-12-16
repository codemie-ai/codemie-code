/**
 * Pure cost/token math. No I/O — safe to unit test in isolation, and dependency-free so the
 * standalone Claude statusline bundles it: one cost formula for the report and the statusline.
 * It lives in utils (not under cli/commands) because the Claude plugin imports it too, and the
 * layer flow is CLI -> Registry -> Plugin -> Core -> Utils; the analytics report re-exports it
 * from cli/commands/analytics/cost/cost-calculator.ts.
 */

/** Token usage normalized across agents. All counts default to 0 when unknown. */
export interface TokenUsage {
  input: number;
  output: number;
  cacheRead: number;
  cacheCreation: number;    // aggregate (5m + 1h) — for display and total
  cacheCreation1h: number;  // 1h-TTL subset; 0 when absent in transcript
  total: number;
}

export function emptyUsage(): TokenUsage {
  return { input: 0, output: 0, cacheRead: 0, cacheCreation: 0, cacheCreation1h: 0, total: 0 };
}

export function addUsage(a: TokenUsage, b: TokenUsage): TokenUsage {
  return {
    input: a.input + b.input,
    output: a.output + b.output,
    cacheRead: a.cacheRead + b.cacheRead,
    cacheCreation: a.cacheCreation + b.cacheCreation,
    cacheCreation1h: a.cacheCreation1h + b.cacheCreation1h,
    total: a.total + b.total,
  };
}

/**
 * How completely a model's rates priced a usage row (the shared Formula, see
 * `src/utils/__tests__/fixtures/cost-vectors.json`):
 * - `priced`: every token present had its own rate;
 * - `partial`: a fallback rate priced tokens that are present (a missing cache rate charged at a
 *   cheaper/neighbouring rate, or a missing output rate charged at 0);
 * - `unpriced`: the row has no input rate or every rate is 0, so there is no cost at all.
 */
export type CostStatus = 'priced' | 'partial' | 'unpriced';

/**
 * Rates per 1,000,000 tokens. An absent field means the rate is missing (not zero).
 * `ModelPrice` (src/utils/pricing.ts) satisfies it, so does any plain rate-card row with these fields.
 */
export interface CostRates {
  readonly input?: number;
  readonly output?: number;
  readonly cacheRead?: number;
  /** Cache-write rate for the 5m TTL. */
  readonly cacheCreation?: number;
  /** Cache-write rate for the 1h TTL. */
  readonly cacheWrite1h?: number;
}

/**
 * USD cost split by token component. Components sum to {@link costForUsage}. When `status` is
 * `unpriced` every component is 0 and the caller must treat the cost as unknown, not free.
 */
export interface CostBreakdown {
  input: number;
  output: number;
  cacheRead: number;
  cacheCreation: number;
  total: number;
  status: CostStatus;
}

/** A model is priced only when it has an input rate and at least one non-zero rate. */
function isPriced(price: CostRates): price is CostRates & { readonly input: number } {
  if (typeof price.input !== 'number') return false;
  return [price.input, price.output, price.cacheRead, price.cacheCreation, price.cacheWrite1h]
    .some((rate) => typeof rate === 'number' && rate > 0);
}

const UNPRICED: CostBreakdown = { input: 0, output: 0, cacheRead: 0, cacheCreation: 0, total: 0, status: 'unpriced' };

/**
 * Per-component USD for one usage row; rates are per 1,000,000 tokens. Applies the shared Formula:
 * the 1h-TTL subset is `min(cacheCreation1h, cacheCreation)` and the rest bills at the 5m rate; a
 * missing 1h rate falls back to the 5m rate, then input; a missing 5m or cache-read rate falls back
 * to input; a missing output rate is 0. Any fallback that prices tokens actually present makes the
 * row `partial`.
 */
export function costBreakdown(usage: TokenUsage, price: CostRates): CostBreakdown {
  if (!isPriced(price)) return { ...UNPRICED };
  let partial = false;
  const fallback = (rate: number | undefined, otherwise: number, tokens: number): number => {
    if (rate !== undefined) return rate;
    if (tokens > 0) partial = true;
    return otherwise;
  };

  // cacheCreation1h is the 1h-TTL subset of the aggregate cacheCreation; clamp it so a malformed
  // transcript (1h > aggregate) can never price more tokens than were actually written.
  const tokens1h = Math.min(usage.cacheCreation1h, usage.cacheCreation);
  const tokens5m = usage.cacheCreation - tokens1h;

  const outputRate = fallback(price.output, 0, usage.output);
  const cacheReadRate = fallback(price.cacheRead, price.input, usage.cacheRead);
  const rate5m = fallback(price.cacheCreation, price.input, tokens5m);
  const rate1h = fallback(price.cacheWrite1h, price.cacheCreation ?? price.input, tokens1h);

  const input = (usage.input * price.input) / 1_000_000;
  const output = (usage.output * outputRate) / 1_000_000;
  const cacheRead = (usage.cacheRead * cacheReadRate) / 1_000_000;
  const cacheCreation = (tokens1h * rate1h + tokens5m * rate5m) / 1_000_000;
  return {
    input,
    output,
    cacheRead,
    cacheCreation,
    total: input + output + cacheRead + cacheCreation,
    status: partial ? 'partial' : 'priced',
  };
}

/** USD; price is per 1,000,000 tokens. 0 for an unpriced row (see {@link costBreakdown}). */
export function costForUsage(usage: TokenUsage, price: CostRates): number {
  return costBreakdown(usage, price).total;
}
