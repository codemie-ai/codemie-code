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

const { nextPriceMeta } = await import('@/utils/price-meta-coverage.js');

type Rates = PriceResolution['perToken'];

function resolution(perToken: Rates): PriceResolution {
  return { price: { perToken, origin: 'litellm' }, perToken, origin: 'litellm', key: 'k', match: 'exact', estimated: false } as unknown as PriceResolution;
}

const SONNET: Rates = { input: 3e-6, output: 1.5e-5 };
const HAIKU: Rates = { input: 1e-6, output: 5e-6 };

describe('nextPriceMeta', () => {
  beforeEach(() => {
    resolvePrice.mockReset();
    resolvePrice.mockImplementation((model) => {
      if (model === 'sonnet') return resolution(SONNET);
      if (model === 'haiku') return resolution(HAIKU);
      if (model === 'us.sonnet') return resolution({ input: 3.3e-6, output: 1.65e-5 });
      return null;
    });
  });

  it('builds a meta for a first pass over every model of the pass', () => {
    const { meta, covered } = nextPriceMeta(undefined, [
      ['sonnet', undefined],
      ['haiku', undefined],
    ]);
    expect(meta?.models).toEqual({ haiku: HAIKU, sonnet: SONNET });
    expect(covered).toEqual(['haiku', 'sonnet']);
  });

  it('returns no meta when the pass brings no new model', () => {
    const { meta, covered } = nextPriceMeta(['haiku', 'sonnet'], [['sonnet', undefined]]);
    expect(meta).toBeNull();
    expect(covered).toEqual(['haiku', 'sonnet']);
  });

  it('lists old and new models when the pass introduces a model', () => {
    const { meta, covered } = nextPriceMeta(['sonnet'], [['haiku', undefined]]);
    expect(meta?.models).toEqual({ haiku: HAIKU, sonnet: SONNET });
    expect(covered).toEqual(['haiku', 'sonnet']);
  });

  it('records an unpriceable model as seen so it does not trigger a re-send every pass', () => {
    const first = nextPriceMeta(['sonnet'], [['mystery', undefined]]);
    expect(first.meta?.models).toEqual({ sonnet: SONNET });
    expect(first.covered).toEqual(['mystery', 'sonnet']);

    const second = nextPriceMeta(first.covered, [['mystery', undefined]]);
    expect(second.meta).toBeNull();
  });

  it('returns no meta but still records a pass whose models are all unpriceable', () => {
    const { meta, covered } = nextPriceMeta(undefined, [['mystery', undefined]]);
    expect(meta).toBeNull();
    expect(covered).toEqual(['mystery']);
  });

  it('resolves a pass model through its lookup id, keyed by the sent model', () => {
    const { meta } = nextPriceMeta(undefined, [['sonnet', 'us.sonnet']]);
    expect(meta?.models).toEqual({ sonnet: { input: 3.3e-6, output: 1.65e-5 } });
  });

  it('ignores empty model names', () => {
    const { meta, covered } = nextPriceMeta(['sonnet'], [['', undefined]]);
    expect(meta).toBeNull();
    expect(covered).toEqual(['sonnet']);
  });
});
