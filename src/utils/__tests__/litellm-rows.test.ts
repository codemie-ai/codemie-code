/**
 * Pure LiteLLM row helpers: the priced-row rule, the table and alias building, and the packed form
 * the statusline bundle inlines, which must round-trip.
 */

import { describe, it, expect } from 'vitest';
import {
  LOCAL_FALLBACK_PRICES,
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

    // The hand-kept local fallbacks are added to every card; they are not LiteLLM rows.
    expect(Object.keys(raw).filter((key) => raw[key].origin !== 'local')).toEqual(['good-model']);
  });
});

describe('rawPricesFromLiteLlm: bare-name aliases and local fallbacks', () => {
  const row = (input: number, output: number, extra: Partial<LiteLlmRow> = {}): LiteLlmRow => ({
    input_cost_per_token: input, output_cost_per_token: output, mode: 'chat', ...extra,
  });

  it('aliases a bare name exactly when every provider row of it carries the same price', () => {
    const raw = rawPricesFromLiteLlm({ 'a/model-x': row(1e-6, 2e-6), 'b/model-x': row(1e-6, 2e-6) });
    expect(raw['model-x'].input).toBe(1e-6);
    expect(raw['model-x'].estimated).toBeFalsy();
  });

  it('aliases a bare name whose provider rows disagree to the first in key order, flagged as an estimate', () => {
    const raw = rawPricesFromLiteLlm({ 'b/model-y': row(3e-6, 9e-6), 'a/model-y': row(1e-6, 2e-6) });
    expect(raw['model-y'].input).toBe(1e-6); // 'a/' sorts first: the choice is stable, not a guess dressed as exact
    expect(raw['model-y'].estimated).toBe(true);
    expect(raw['a/model-y'].estimated).toBeFalsy(); // the provider rows themselves stay exact
  });

  it('never replaces a real bare row with an alias', () => {
    const raw = rawPricesFromLiteLlm({ 'model-z': row(5e-6, 6e-6), 'a/model-z': row(1e-6, 2e-6) });
    expect(raw['model-z'].input).toBe(5e-6);
    expect(raw['model-z'].estimated).toBeFalsy();
  });

  it('adds a local fallback only for a key no LiteLLM row has, flagged local and estimated', () => {
    const raw = rawPricesFromLiteLlm({ 'claude-sonnet-5': row(3e-6, 1.5e-5) });
    expect(raw['kimi-for-coding']).toMatchObject({ origin: 'local', estimated: true });
    expect(raw['kimi-for-coding']).toEqual(LOCAL_FALLBACK_PRICES['kimi-for-coding']);
  });

  it('lets a direct LiteLLM row replace a local fallback of the same key', () => {
    const raw = rawPricesFromLiteLlm({ 'gemini-3-flash': row(9e-7, 4e-6) });
    expect(raw['gemini-3-flash']).toMatchObject({ input: 9e-7, origin: 'litellm' });
    expect(raw['gemini-3-flash'].estimated).toBeFalsy();
  });

  it('keeps a local fallback over a reseller alias of the same bare name', () => {
    const raw = rawPricesFromLiteLlm({ 'vertex_ai/claude-3-5-haiku': row(1e-6, 5e-6) });
    expect(raw['claude-3-5-haiku']).toMatchObject({ input: 8e-7, output: 4e-6, cache_read: 8e-8, origin: 'local' });
  });
});
