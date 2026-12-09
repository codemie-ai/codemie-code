/**
 * Pure LiteLLM row helpers: the priced-row rule, the table and alias building, and the packed form
 * the statusline bundle inlines, which must round-trip.
 */

import { describe, it, expect } from 'vitest';
import {
  isPricedRow,
  packLiteLlmRows,
  rawPricesFromLiteLlm,
  unpackLiteLlmRows,
  type LiteLlmRow,
} from '../litellm-rows.js';

describe('packLiteLlmRows / unpackLiteLlmRows', () => {
  it('keeps only priced rows and their price fields, and round-trips', () => {
    const packed = packLiteLlmRows({
      'claude-a': { input_cost_per_token: 3e-6, output_cost_per_token: 1.5e-5, cache_creation_input_token_cost_above_1hr: 6e-6, mode: 'chat', litellm_provider: 'anthropic' },
      'claude-embed': { input_cost_per_token: 1e-6, mode: 'embedding' },
      'claude-free': { input_cost_per_token: 0 },
    });
    expect(Object.keys(packed)).toEqual(['claude-a']);
    expect(unpackLiteLlmRows(JSON.parse(JSON.stringify(packed)))).toEqual({
      'claude-a': { input_cost_per_token: 3e-6, output_cost_per_token: 1.5e-5, cache_creation_input_token_cost_above_1hr: 6e-6 },
    });
  });
});

const RATE_FIELDS = [
  'input_cost_per_token',
  'output_cost_per_token',
  'cache_read_input_token_cost',
  'cache_creation_input_token_cost',
  'cache_creation_input_token_cost_above_1hr',
] as const;

/** A chat row with a valid input and output rate, plus any overrides. */
function row(overrides: Record<string, unknown> = {}): LiteLlmRow {
  return { input_cost_per_token: 1e-6, output_cost_per_token: 5e-6, mode: 'chat', ...overrides } as LiteLlmRow;
}

describe('isPricedRow', () => {
  describe('valid rows', () => {
    it('accepts a row whose five rates are all finite and non-negative', () => {
      expect(
        isPricedRow(
          row({
            cache_read_input_token_cost: 1e-7,
            cache_creation_input_token_cost: 1.25e-6,
            cache_creation_input_token_cost_above_1hr: 2e-6,
          }),
        ),
      ).toBe(true);
    });

    it('accepts a row with only an input rate', () => {
      expect(isPricedRow({ input_cost_per_token: 2e-6 })).toBe(true);
    });

    it('accepts a zero rate beside a positive one', () => {
      expect(isPricedRow(row({ cache_read_input_token_cost: 0 }))).toBe(true);
    });
  });

  describe('rows without a price', () => {
    it('rejects an all-zero row', () => {
      expect(isPricedRow({ input_cost_per_token: 0, output_cost_per_token: 0, mode: 'chat' })).toBe(false);
    });

    it('rejects a row whose input rate is not a number', () => {
      expect(isPricedRow({ output_cost_per_token: 5e-6 })).toBe(false);
    });

    it('rejects a mode that does not price chat usage', () => {
      expect(isPricedRow(row({ mode: 'embedding' }))).toBe(false);
    });
  });

  describe('malformed rates', () => {
    it.each(RATE_FIELDS)('rejects a row whose %s is negative', (field) => {
      expect(isPricedRow(row({ [field]: -1e-7 }))).toBe(false);
    });

    it.each(RATE_FIELDS)('rejects a row whose %s is a string', (field) => {
      expect(isPricedRow(row({ [field]: '1e-7' }))).toBe(false);
    });

    it.each(RATE_FIELDS.filter((field) => field !== 'input_cost_per_token'))(
      'rejects a row whose %s is null',
      (field) => {
        expect(isPricedRow(row({ [field]: null }))).toBe(false);
      },
    );

    it.each([
      ['NaN', Number.NaN],
      ['Infinity', Number.POSITIVE_INFINITY],
      ['-Infinity', Number.NEGATIVE_INFINITY],
      ['an object', {}],
      ['a boolean', true],
    ])('rejects a row whose output rate is %s', (_label, value) => {
      expect(isPricedRow(row({ output_cost_per_token: value }))).toBe(false);
    });

    it('rejects a row with a negative cache rate even when the input rate is valid and positive', () => {
      expect(isPricedRow(row({ cache_creation_input_token_cost_above_1hr: -2e-6 }))).toBe(false);
    });
  });

  it('is false for null and undefined', () => {
    expect(isPricedRow(null)).toBe(false);
    expect(isPricedRow(undefined)).toBe(false);
  });
});

describe('rawPricesFromLiteLlm', () => {
  it('leaves a row with a malformed rate out of the table and out of the bare-key aliases', () => {
    const raw = rawPricesFromLiteLlm({
      'good-model': row(),
      'vendor/bad-output': row({ output_cost_per_token: -5e-6 }),
      'vendor/bad-cache': row({ cache_read_input_token_cost: '1e-7' }),
    });

    expect(Object.keys(raw)).toEqual(['good-model']);
  });
});
