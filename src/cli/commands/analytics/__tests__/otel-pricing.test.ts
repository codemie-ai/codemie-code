/**
 * OTEL event pricing: an event priced through a fallback rate is an estimate, like a tier-estimate row.
 */
import { describe, it, expect, vi } from 'vitest';

// `claude-haiku-9-9`: a confirmed (not estimated) $1/$5 row with no cache-read rate, so cache reads
// fall back to the input rate (status `partial`); every other id uses the real table.
vi.mock('@/utils/pricing.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/utils/pricing.js')>();
  const PARTIAL_ID = 'claude-haiku-9-9';
  const row = actual.buildPriceTable({ [PARTIAL_ID]: { input: 1e-6, output: 5e-6 } })[PARTIAL_ID];
  const resolvePrice = (model: string): ReturnType<typeof actual.resolvePrice> =>
    model === PARTIAL_ID
      ? { price: row, perToken: row.perToken, origin: row.origin, key: PARTIAL_ID, match: 'exact', estimated: false }
      : actual.resolvePrice(model);
  return { ...actual, resolvePrice, lookupPrice: (model: string) => resolvePrice(model)?.price ?? null };
});

import { priceOtelEvent } from '../otel-pricing.js';
import type { TokenUsage } from '../cost/types.js';

const usage = (over: Partial<TokenUsage>): TokenUsage => ({
  input: 0, output: 0, cacheRead: 0, cacheCreation: 0, cacheCreation1h: 0, total: 0, ...over,
});

describe('priceOtelEvent', () => {
  it('marks an event priced through a fallback rate as an estimate', () => {
    const priced = priceOtelEvent(false, undefined, 'claude-haiku-9-9', usage({ input: 1_000_000, cacheRead: 1_000_000, total: 2_000_000 }));
    expect(priced.cost).toBeCloseTo(2, 6); // both @ $1/1M
    expect(priced.estimated).toBe(true);
    expect(priced.unpriced).toBe(false);
    expect(priced.tablePriced).toBe(true);
  });

  it('does not mark a fully priced event, nor one with no tokens of the missing kind', () => {
    expect(priceOtelEvent(false, undefined, 'claude-haiku-9-9', usage({ input: 1_000_000, total: 1_000_000 })).estimated).toBe(false);
    expect(priceOtelEvent(false, undefined, 'claude-sonnet-4-5', usage({ input: 1_000, cacheRead: 1_000, total: 2_000 })).estimated).toBe(false);
  });

  it('keeps the reported cost as no estimate', () => {
    expect(priceOtelEvent(true, 0.5, 'claude-haiku-9-9', usage({ input: 1, total: 1 })).estimated).toBe(false);
  });
});
