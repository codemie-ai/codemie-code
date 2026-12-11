import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { PriceResolution } from '@/utils/pricing.js';

const resolvePrice = vi.fn<(model: string) => PriceResolution | null>();

vi.mock('@/utils/pricing.js', () => ({
  resolvePrice: (model: string) => resolvePrice(model),
  priceSourceDate: () => '2026-12-01',
}));

vi.mock('@/utils/logger.js', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const { buildPriceMeta, priceMetaDiscriminator, PRICE_META_MAX_BYTES } = await import('@/utils/price-meta.js');

type Rates = PriceResolution['perToken'];

function resolution(perToken: Rates, origin: 'litellm' | 'codemie' | 'local' = 'litellm'): PriceResolution {
  return {
    price: { perToken, origin },
    perToken,
    origin,
    key: 'k',
    match: 'exact',
    estimated: false,
  } as unknown as PriceResolution;
}

const SONNET: Rates = { input: 3e-6, output: 1.5e-5, cache_read: 3e-7, cache_write: 3.75e-6, cache_write_1h: 6e-6 };
const HAIKU: Rates = { input: 1e-6, output: 5e-6, cache_read: 1e-7, cache_write: 1.25e-6 };

describe('buildPriceMeta', () => {
  beforeEach(() => {
    resolvePrice.mockReset();
    resolvePrice.mockImplementation((model) => {
      if (model === 'claude-sonnet-4-5') return resolution(SONNET);
      if (model === 'claude-haiku-4-5') return resolution(HAIKU);
      if (model === 'claude-smart-router') return resolution({ input: 1e-6, output: 2e-6 }, 'codemie');
      if (model === 'kimi-for-coding') return resolution({ input: 6e-7, output: 3e-6 }, 'local');
      return null;
    });
  });

  it('builds one sorted models map with verbatim per-token values', () => {
    const meta = buildPriceMeta([
      ['claude-sonnet-4-5', undefined],
      ['claude-haiku-4-5', undefined],
    ]);
    expect(meta).toEqual({
      version: 1,
      source: 'litellm',
      source_date: '2026-12-01',
      models: { 'claude-haiku-4-5': HAIKU, 'claude-sonnet-4-5': SONNET },
    });
    expect(Object.keys(meta?.models ?? {})).toEqual(['claude-haiku-4-5', 'claude-sonnet-4-5']);
  });

  it('omits unknown models and returns null when none is priceable', () => {
    const meta = buildPriceMeta([
      ['claude-sonnet-4-5', undefined],
      ['no-such-model', undefined],
    ]);
    expect(Object.keys(meta?.models ?? {})).toEqual(['claude-sonnet-4-5']);
    expect(buildPriceMeta([['no-such-model', undefined], ['', undefined], ['  ', undefined]])).toBeNull();
    expect(buildPriceMeta([])).toBeNull();
  });

  it('leaves out an absent 1h field instead of sending null', () => {
    const meta = buildPriceMeta([['claude-haiku-4-5', undefined]]);
    const entry = meta?.models['claude-haiku-4-5'] as Record<string, unknown>;
    expect('cache_write_1h' in entry).toBe(false);
    expect(JSON.stringify(meta)).not.toContain('null');
  });

  it('copies only the five contract fields', () => {
    resolvePrice.mockReturnValue(resolution({ ...SONNET, row: 'x', extra: 1 } as unknown as Rates));
    const meta = buildPriceMeta([['claude-sonnet-4-5', undefined]]);
    expect(meta?.models['claude-sonnet-4-5']).toEqual(SONNET);
  });

  it('never reports CodeMie router rows', () => {
    expect(buildPriceMeta([['claude-smart-router', undefined]])).toBeNull();
  });

  it('keys by the sent model but looks up through the lookup id first', () => {
    const meta = buildPriceMeta([['sent-alias', 'claude-sonnet-4-5']]);
    expect(meta?.models).toEqual({ 'sent-alias': SONNET });
  });

  it('falls back to the sent model when the lookup id is unpriced or a codemie row', () => {
    expect(buildPriceMeta([['claude-haiku-4-5', 'no-such-model']])?.models).toEqual({ 'claude-haiku-4-5': HAIKU });
    expect(buildPriceMeta([['claude-haiku-4-5', 'claude-smart-router']])?.models).toEqual({ 'claude-haiku-4-5': HAIKU });
  });

  it('never reports a hand-kept local fallback price: price_meta declares source litellm', () => {
    expect(buildPriceMeta([['kimi-for-coding', undefined]])).toBeNull();
    expect(buildPriceMeta([['kimi-for-coding', undefined], ['claude-haiku-4-5', undefined]])?.models).toEqual({ 'claude-haiku-4-5': HAIKU });
  });

  it('returns null and drops everything when the compact JSON exceeds the cap', () => {
    resolvePrice.mockReturnValue(resolution(SONNET));
    const entries: Array<[string, string | undefined]> = Array.from({ length: 400 }, (_, i) => [
      `bulk-model-name-${String(i).padStart(4, '0')}`,
      undefined,
    ]);
    expect(buildPriceMeta(entries)).toBeNull();
    expect(PRICE_META_MAX_BYTES).toBe(16384);
  });
});

describe('priceMetaDiscriminator', () => {
  beforeEach(() => {
    resolvePrice.mockReset();
    resolvePrice.mockImplementation((model) =>
      model === 'a' ? resolution(SONNET) : model === 'b' ? resolution(HAIKU) : null,
    );
  });

  it('is empty for null', () => {
    expect(priceMetaDiscriminator(null)).toBe('');
  });

  it('is 12 hex chars and stable across entry order', () => {
    const one = buildPriceMeta([['a', undefined], ['b', undefined]]);
    const two = buildPriceMeta([['b', undefined], ['a', undefined]]);
    expect(priceMetaDiscriminator(one)).toMatch(/^[0-9a-f]{12}$/);
    expect(priceMetaDiscriminator(one)).toBe(priceMetaDiscriminator(two));
  });

  it('ignores source_date but changes with the prices', () => {
    const one = buildPriceMeta([['a', undefined]]);
    const dated = one && { ...one, source_date: '2027-01-01' };
    expect(priceMetaDiscriminator(dated ?? null)).toBe(priceMetaDiscriminator(one));
    const other = buildPriceMeta([['b', undefined]]);
    expect(priceMetaDiscriminator(other)).not.toBe(priceMetaDiscriminator(one));
  });
});
