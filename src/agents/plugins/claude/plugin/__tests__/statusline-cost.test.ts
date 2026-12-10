/**
 * The statusline's price source and its cost-cache key: the rate card comes only from the card
 * inlined into the bundle (nothing is downloaded), and the price signature is that card's date, so a
 * new release's prices invalidate a cached session cost.
 */
import { describe, it, expect } from 'vitest';
import {
  computeSessionCost,
  lookupRate,
  readStatuslinePrices,
  statuslinePriceSignature,
  type FallbackPrices,
} from '../statusline-cost.js';
import { packLiteLlmRows } from '@/utils/litellm-rows.js';

const MODEL = 'claude-test-model';
const FALLBACK: FallbackPrices = {
  sourceDate: '2020-01-01',
  rows: packLiteLlmRows({ [MODEL]: { input_cost_per_token: 1e-6, output_cost_per_token: 5e-6, mode: 'chat' } }),
};

describe('readStatuslinePrices', () => {
  it('prices from the inlined card', () => {
    expect(lookupRate(readStatuslinePrices({ fallback: FALLBACK }), MODEL)?.input).toBeCloseTo(1, 10);
  });

  it('prices a non-Claude model from the inlined card, by its id and by its bare name', () => {
    const card: FallbackPrices = {
      sourceDate: '2020-01-01',
      rows: packLiteLlmRows({
        [MODEL]: { input_cost_per_token: 1e-6, output_cost_per_token: 5e-6, mode: 'chat' },
        'gpt-test-model': { input_cost_per_token: 2e-6, output_cost_per_token: 8e-6, mode: 'chat' },
        'vendor/gemini-test-flash': { input_cost_per_token: 3e-7, output_cost_per_token: 2.5e-6, mode: 'chat' },
      }),
    };
    const table = readStatuslinePrices({ fallback: card });

    expect(lookupRate(table, 'gpt-test-model')?.output).toBeCloseTo(8, 10);
    expect(lookupRate(table, 'vendor/gemini-test-flash')?.input).toBeCloseTo(0.3, 10);
    expect(lookupRate(table, 'gemini-test-flash')?.output).toBeCloseTo(2.5, 10);
  });

  it('throws when there is no inlined card (unbundled run), so the caller keeps the figure of Claude Code', () => {
    expect(() => readStatuslinePrices({ fallback: undefined })).toThrow();
  });
});

describe('statuslinePriceSignature', () => {
  it('is the date of the inlined card', () => {
    expect(statuslinePriceSignature({ fallback: FALLBACK })).toBe('2020-01-01');
  });

  it('changes with the card date, so a new release re-prices a cached session', () => {
    const newer: FallbackPrices = { ...FALLBACK, sourceDate: '2021-01-01' };
    expect(statuslinePriceSignature({ fallback: newer })).not.toBe(statuslinePriceSignature({ fallback: FALLBACK }));
  });

  it('is `none` without an inlined card', () => {
    expect(statuslinePriceSignature({ fallback: undefined })).toBe('none');
  });
});

describe('computeSessionCost cost cache', () => {
  const TRANSCRIPT = '/p/sess.jsonl';
  const transcript = JSON.stringify({
    message: { id: 'm1', model: MODEL, usage: { input_tokens: 1_000_000, output_tokens: 0 } },
  });

  /** Files by path; the cost cache is held in memory so a second call can hit it. */
  function deps(prices: Record<string, unknown>, signature: string, cache: { body?: string }) {
    return {
      readPrices: async () => prices,
      priceSignature: () => signature,
      readDir: async () => {
        throw new Error('ENOENT');
      },
      readFile: async (p: string) => {
        if (p === TRANSCRIPT) return transcript;
        if (cache.body !== undefined) return cache.body;
        throw new Error('ENOENT');
      },
      writeFile: async (_p: string, body: string) => {
        cache.body = body;
      },
      stat: async (p: string) => {
        if (p === TRANSCRIPT) return { size: transcript.length, mtimeMs: 1 };
        throw new Error('ENOENT');
      },
    };
  }

  it('reuses the cached cost while the price signature is unchanged', async () => {
    const cache: { body?: string } = {};
    expect(await computeSessionCost(TRANSCRIPT, deps({ [MODEL]: { input: 1 } }, 'a', cache))).toEqual({ cost: 1, exact: true });
    expect(await computeSessionCost(TRANSCRIPT, deps({ [MODEL]: { input: 2 } }, 'a', cache))).toEqual({ cost: 1, exact: true });
  });

  it('discards a cost cached under an older schema, even with the same signatures', async () => {
    const cache: { body?: string } = {};
    await computeSessionCost(TRANSCRIPT, deps({ [MODEL]: { input: 1 } }, 'a', cache));
    const written = JSON.parse(cache.body as string) as { schema: number };
    cache.body = JSON.stringify({ ...written, schema: written.schema - 1, cost: 99 });

    expect(await computeSessionCost(TRANSCRIPT, deps({ [MODEL]: { input: 2 } }, 'a', cache))).toEqual({ cost: 2, exact: true });
  });

  it('recomputes when the price signature changed', async () => {
    const cache: { body?: string } = {};
    await computeSessionCost(TRANSCRIPT, deps({ [MODEL]: { input: 1 } }, 'a', cache));
    expect(await computeSessionCost(TRANSCRIPT, deps({ [MODEL]: { input: 2 } }, 'b', cache))).toEqual({ cost: 2, exact: true });
  });
});

describe('computeSessionCost estimate marker', () => {
  const PATH = '/p/est.jsonl';
  const lines = (usage: Record<string, number>): string =>
    JSON.stringify({ message: { id: 'm1', model: MODEL, usage } });

  function deps(prices: Record<string, unknown>, transcript: string, cache: { body?: string } = {}) {
    return {
      readPrices: async () => prices,
      priceSignature: () => 'sig',
      readDir: async () => {
        throw new Error('ENOENT');
      },
      readFile: async (p: string) => {
        if (p === PATH) return transcript;
        if (cache.body !== undefined) return cache.body;
        throw new Error('ENOENT');
      },
      writeFile: async (_p: string, body: string) => {
        cache.body = body;
      },
      stat: async (p: string) => {
        if (p === PATH) return { size: transcript.length, mtimeMs: 1 };
        throw new Error('ENOENT');
      },
    };
  }

  it('is not exact when a fallback rate priced tokens that are present (no cache-read rate, cache reads used)', async () => {
    const transcript = lines({ input_tokens: 1_000_000, output_tokens: 0, cache_read_input_tokens: 1_000_000 });
    // The row has an input rate only: cache reads are charged at the input rate (partial).
    expect(await computeSessionCost(PATH, deps({ [MODEL]: { input: 1 } }, transcript))).toEqual({ cost: 2, exact: false });
  });

  it('stays exact when every used token kind has its own rate', async () => {
    const transcript = lines({ input_tokens: 1_000_000, output_tokens: 0, cache_read_input_tokens: 1_000_000 });
    expect(await computeSessionCost(PATH, deps({ [MODEL]: { input: 1, cacheRead: 0.1 } }, transcript))).toEqual({ cost: 1.1, exact: true });
  });

  it('stays exact when the rate card lacks a rate for a token kind the turn did not use', async () => {
    const transcript = lines({ input_tokens: 1_000_000, output_tokens: 0 });
    expect(await computeSessionCost(PATH, deps({ [MODEL]: { input: 1 } }, transcript))).toEqual({ cost: 1, exact: true });
  });

  it('does not reuse a cost cached by the previous cache schema (it carried exact: true for such a turn)', async () => {
    const transcript = lines({ input_tokens: 1_000_000, output_tokens: 0, cache_read_input_tokens: 1_000_000 });
    const cache: { body?: string } = {};
    await computeSessionCost(PATH, deps({ [MODEL]: { input: 1 } }, transcript, cache));
    const written = JSON.parse(cache.body as string) as { schema: number };
    cache.body = JSON.stringify({ ...written, schema: written.schema - 1, cost: 2, exact: true });

    expect(await computeSessionCost(PATH, deps({ [MODEL]: { input: 1 } }, transcript, cache))).toEqual({ cost: 2, exact: false });
  });
});
