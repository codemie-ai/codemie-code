/**
 * The bundled LiteLLM price file is trimmed at `npm run prices:update` time to what the CLI can
 * price (CR-017): the rows and fields the resolver reads, nothing else, with the same priced key set.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { trimLiteLlmPrices, TRIMMED_FIELDS } from '../../../scripts/litellm-trim.mjs';
import { isPricedRow, isUsableLiteLlmFile, rawPricesFromLiteLlm, type LiteLlmRow } from '../litellm-rows.js';

const FIXTURE: Record<string, Record<string, unknown>> = {
  sample_spec: { mode: 'chat', input_cost_per_token: 0, max_tokens: 'LEGACY' },
  'claude-x': {
    input_cost_per_token: 3e-6,
    output_cost_per_token: 15e-6,
    cache_read_input_token_cost: 3e-7,
    cache_creation_input_token_cost: 3.75e-6,
    cache_creation_input_token_cost_above_1hr: 6e-6,
    mode: 'chat',
    litellm_provider: 'anthropic',
    max_tokens: 8192,
    supports_vision: true,
  },
  'bedrock/eu.anthropic.claude-x': { input_cost_per_token: 3.3e-6, mode: 'responses', supports_pdf_input: true },
  'legacy-completion': { input_cost_per_token: 1e-6, mode: 'completion' },
  'no-mode-model': { input_cost_per_token: 2e-6 },
  'text-embedding-x': { input_cost_per_token: 1e-7, mode: 'embedding' },
  'image-model': { output_cost_per_image: 0.04, mode: 'image_generation' },
  // an image model is kept only when it bills tokens both ways
  'token-image-model': { input_cost_per_token: 5e-7, output_cost_per_token: 3e-6, mode: 'image_generation' },
  'input-only-image-model': { input_cost_per_token: 5e-7, output_cost_per_image: 0.04, mode: 'image_generation' },
  'ollama/free-cloud': { input_cost_per_token: 0, output_cost_per_token: 0, mode: 'chat' },
  'string-priced': { input_cost_per_token: '1e-6', mode: 'chat' },
  // a malformed rate rejects the whole row, even beside a valid input rate
  'negative-output': { input_cost_per_token: 1e-6, output_cost_per_token: -5e-6, mode: 'chat' },
  'string-cache-read': { input_cost_per_token: 1e-6, cache_read_input_token_cost: '1e-7', mode: 'chat' },
  'null-cache-write': { input_cost_per_token: 1e-6, cache_creation_input_token_cost: null, mode: 'chat' },
  'negative-1h-write': { input_cost_per_token: 1e-6, cache_creation_input_token_cost_above_1hr: -2e-6, mode: 'chat' },
};

describe('trimLiteLlmPrices', () => {
  it('keeps exactly the rows the resolver prices, with only the price fields and mode', () => {
    const trimmed = trimLiteLlmPrices(FIXTURE);

    expect(Object.keys(trimmed)).toEqual([
      'claude-x',
      'bedrock/eu.anthropic.claude-x',
      'legacy-completion',
      'no-mode-model',
      'token-image-model',
    ]);
    expect(trimmed['claude-x']).toEqual({
      input_cost_per_token: 3e-6,
      output_cost_per_token: 15e-6,
      cache_read_input_token_cost: 3e-7,
      cache_creation_input_token_cost: 3.75e-6,
      cache_creation_input_token_cost_above_1hr: 6e-6,
      mode: 'chat',
    });
    expect(trimmed['no-mode-model']).toEqual({ input_cost_per_token: 2e-6 });
  });

  it('drops a row with a malformed rate whole', () => {
    const trimmed = trimLiteLlmPrices(FIXTURE);

    for (const key of ['negative-output', 'string-cache-read', 'null-cache-write', 'negative-1h-write']) {
      expect(trimmed[key], key).toBeUndefined();
    }
  });

  it('makes the same keep-or-drop decision as isPricedRow for every fixture row', () => {
    const trimmed = trimLiteLlmPrices(FIXTURE);

    for (const [key, row] of Object.entries(FIXTURE)) {
      expect(Object.hasOwn(trimmed, key), key).toBe(isPricedRow(row as LiteLlmRow));
    }
  });

  it('prices every id exactly as the untrimmed file does', () => {
    const full = FIXTURE as Record<string, LiteLlmRow>;
    expect(rawPricesFromLiteLlm(trimLiteLlmPrices(full))).toEqual(rawPricesFromLiteLlm(full));
  });
});

describe('bundled model_prices.json', () => {
  const bundled = JSON.parse(readFileSync(join(__dirname, '..', 'litellm', 'model_prices.json'), 'utf-8')) as Record<
    string,
    Record<string, unknown>
  >;

  it('is trimmed: every row is priced and carries only the kept fields', () => {
    const allowed = new Set<string>(TRIMMED_FIELDS);
    for (const [key, row] of Object.entries(bundled)) {
      expect(isPricedRow(row as LiteLlmRow), key).toBe(true);
      expect(Object.keys(row).filter((field) => !allowed.has(field)), key).toEqual([]);
    }
  });

  it('is still a usable LiteLLM file', () => {
    expect(isUsableLiteLlmFile(bundled)).toBe(true);
  });
});
