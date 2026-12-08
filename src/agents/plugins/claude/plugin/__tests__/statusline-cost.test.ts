/**
 * The statusline's default price source (CR-003) and its cost-cache key (CR-012): the newest usable
 * downloaded LiteLLM file under the cache dir wins over the fallback inlined into the bundle, unless
 * the kill switch is set or the file predates the fallback; and a new price file invalidates a
 * cached session cost.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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

/** A file the usable rule accepts (>= 500 entries, a priced claude-* key) with `inputCost` for MODEL. */
function usableFile(inputCost: number): Record<string, unknown> {
  const rows: Record<string, unknown> = {
    [MODEL]: { input_cost_per_token: inputCost, output_cost_per_token: inputCost * 5, mode: 'chat' },
  };
  for (let i = 0; i < 600; i++) rows[`filler-${i}`] = { input_cost_per_token: 1e-6, mode: 'chat' };
  return rows;
}

describe('readStatuslinePrices', () => {
  let dir: string;

  const writeCache = (date: string, inputCost: number): void => {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `model_prices.${date}.json`), JSON.stringify(usableFile(inputCost)));
  };

  beforeEach(() => {
    dir = join(mkdtempSync(join(tmpdir(), 'statusline-prices-')), 'litellm-prices');
  });

  afterEach(() => {
    delete process.env.CODEMIE_PRICES_REFRESH;
    rmSync(join(dir, '..'), { recursive: true, force: true });
  });

  it('prices from the newest usable downloaded file when one exists', () => {
    writeCache('2021-01-01', 7e-6);
    writeCache('2021-06-01', 9e-6);
    expect(lookupRate(readStatuslinePrices({ dir, fallback: FALLBACK }), MODEL)?.input).toBeCloseTo(9, 10);
  });

  it('uses the fallback when the cache dir is missing', () => {
    expect(lookupRate(readStatuslinePrices({ dir, fallback: FALLBACK }), MODEL)?.input).toBeCloseTo(1, 10);
  });

  it('uses the fallback with CODEMIE_PRICES_REFRESH=off, even with a newer downloaded file', () => {
    writeCache('2021-01-01', 7e-6);
    process.env.CODEMIE_PRICES_REFRESH = 'off';
    expect(lookupRate(readStatuslinePrices({ dir, fallback: FALLBACK }), MODEL)?.input).toBeCloseTo(1, 10);
  });

  it('uses the fallback when the only downloaded file is older than the fallback', () => {
    writeCache('2019-06-01', 7e-6);
    expect(lookupRate(readStatuslinePrices({ dir, fallback: FALLBACK }), MODEL)?.input).toBeCloseTo(1, 10);
  });

  it('throws when there is no fallback (unbundled run), so the caller keeps Claude Code\'s figure', () => {
    expect(() => readStatuslinePrices({ dir, fallback: undefined })).toThrow();
  });

  it('changes its price signature when a new file lands or the kill switch flips', () => {
    const before = statuslinePriceSignature({ dir, fallback: FALLBACK });
    writeCache('2021-01-01', 7e-6);
    const after = statuslinePriceSignature({ dir, fallback: FALLBACK });
    expect(after).not.toBe(before);
    process.env.CODEMIE_PRICES_REFRESH = 'off';
    expect(statuslinePriceSignature({ dir, fallback: FALLBACK })).not.toBe(after);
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

  it('recomputes when a new price file changed the signature', async () => {
    const cache: { body?: string } = {};
    await computeSessionCost(TRANSCRIPT, deps({ [MODEL]: { input: 1 } }, 'a', cache));
    expect(await computeSessionCost(TRANSCRIPT, deps({ [MODEL]: { input: 2 } }, 'b', cache))).toEqual({ cost: 2, exact: true });
  });
});
