/**
 * Maintenance helpers of the bundled LiteLLM price file (scripts/litellm-prices-tools.mjs): the jump
 * guard of `npm run prices:update` and the freshness check of `npm run prices:check`.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  MAX_JUMPS,
  ageInDays,
  checkBundledPrices,
  findPriceJumps,
  isUsableFile,
  summarizeUpdate,
} from '../../../scripts/litellm-prices-tools.mjs';
import { isUsableLiteLlmFile } from '../litellm-rows.js';

type Rows = Record<string, Record<string, unknown>>;

function usableRows(inputCost = 3e-6): Rows {
  const rows: Rows = { 'claude-x': { input_cost_per_token: inputCost, output_cost_per_token: inputCost * 5, mode: 'chat' } };
  for (let i = 0; i < 600; i++) rows[`filler-${i}`] = { input_cost_per_token: 1e-6, mode: 'chat' };
  return rows;
}

describe('isUsableFile', () => {
  it('agrees with isUsableLiteLlmFile of the CLI', () => {
    const tooSmall = { 'claude-x': { input_cost_per_token: 1e-6 } };
    const noClaude = { ...usableRows(), 'claude-x': { input_cost_per_token: '1' } };
    for (const candidate of [usableRows(), tooSmall, noClaude, null, [], 'x']) {
      expect(isUsableFile(candidate)).toBe(isUsableLiteLlmFile(candidate));
    }
  });
});

describe('findPriceJumps', () => {
  it('reports a model whose input rate moved by more than x10, up or down', () => {
    const previous = { a: { input_cost_per_token: 1e-6 }, b: { input_cost_per_token: 1e-6 }, c: { input_cost_per_token: 1e-6 } };
    const next = { a: { input_cost_per_token: 2e-5 }, b: { input_cost_per_token: 5e-8 }, c: { input_cost_per_token: 9e-6 } };

    expect(findPriceJumps(next, previous).map((j) => j.key)).toEqual(['a', 'b']);
  });

  it('ignores new models, models without a positive input rate, and keys such as constructor', () => {
    const previous = { a: { input_cost_per_token: 0 } };
    const next = { a: { input_cost_per_token: 1 }, fresh: { input_cost_per_token: 1 }, constructor: { input_cost_per_token: 1 } };

    expect(findPriceJumps(next, previous)).toEqual([]);
  });
});

describe('summarizeUpdate', () => {
  it('lists added, removed and rate-changed rows', () => {
    const previous = { keep: { input_cost_per_token: 1e-6 }, gone: { input_cost_per_token: 1e-6 }, moved: { input_cost_per_token: 1e-6 } };
    const next = { keep: { input_cost_per_token: 1e-6 }, moved: { input_cost_per_token: 2e-6 }, added: { input_cost_per_token: 1e-6 } };

    const summary = summarizeUpdate(previous, next);

    expect(summary.added).toEqual(['added']);
    expect(summary.removed).toEqual(['gone']);
    expect(summary.changed).toEqual(['moved']);
    expect(summary.jumps).toEqual([]);
  });

  it('keeps the allowed number of jumps below the refusal limit', () => {
    expect(MAX_JUMPS).toBe(5);
  });
});

describe('ageInDays', () => {
  it('counts whole days, negative for a later source date', () => {
    expect(ageInDays('2026-12-01', '2026-12-09')).toBe(8);
    expect(ageInDays('2026-12-10', '2026-12-09')).toBe(-1);
  });
});

describe('checkBundledPrices', () => {
  const today = '2026-12-09';
  const check = (over: Partial<Parameters<typeof checkBundledPrices>[0]> = {}) =>
    checkBundledPrices({ rows: usableRows(), sourceDate: '2026-12-08', today, ...over });

  it('accepts a fresh usable file', () => {
    expect(check({ maxAgeDays: 14 })).toEqual([]);
  });

  it('rejects prices older than the limit, but only when a limit is given', () => {
    expect(check({ sourceDate: '2026-11-01', maxAgeDays: 14 })).toHaveLength(1);
    expect(check({ sourceDate: '2026-11-01' })).toEqual([]);
  });

  it('rejects a missing, malformed or future source_date', () => {
    expect(check({ sourceDate: undefined })).toHaveLength(1);
    expect(check({ sourceDate: '12/08/2026' })).toHaveLength(1);
    expect(check({ sourceDate: '2027-01-01' })).toHaveLength(1);
  });

  it('rejects an unusable file and a file with unpriced rows', () => {
    expect(check({ rows: { 'claude-x': { input_cost_per_token: 1e-6 } } })).toHaveLength(1);
    const withJunk = { ...usableRows(), junk: { mode: 'image_generation' } };
    expect(check({ rows: withJunk }).join(' ')).toContain('junk');
  });

  it('passes for the file bundled in the repository (modulo age)', () => {
    const dir = join(__dirname, '..', 'litellm');
    const rows = JSON.parse(readFileSync(join(dir, 'model_prices.json'), 'utf-8'));
    const { source_date } = JSON.parse(readFileSync(join(dir, 'model_prices.source.json'), 'utf-8'));

    expect(checkBundledPrices({ rows, sourceDate: source_date, today: source_date })).toEqual([]);
  });
});
