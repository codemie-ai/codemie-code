/**
 * Pricing lookup unit tests.
 *
 * The rate card is built from the LiteLLM price file; these tests replace the loader with a small
 * LiteLLM-shaped fixture (USD per token, LiteLLM field names), so results never depend on the
 * bundled file's current numbers.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { LiteLlmPriceFile } from '../litellm-prices.js';

const fixture = vi.hoisted((): LiteLlmPriceFile => ({
  sourceDate: '2026-12-01',
  rows: {
    'claude-sonnet-4-5': {
      input_cost_per_token: 3e-6,
      output_cost_per_token: 1.5e-5,
      cache_read_input_token_cost: 3e-7,
      cache_creation_input_token_cost: 3.75e-6,
      cache_creation_input_token_cost_above_1hr: 6e-6,
      mode: 'chat',
    },
    'us.anthropic.claude-sonnet-4-5-20250929-v1:0': {
      input_cost_per_token: 3.3e-6,
      output_cost_per_token: 1.65e-5,
      cache_read_input_token_cost: 3.3e-7,
      cache_creation_input_token_cost: 4.125e-6,
      cache_creation_input_token_cost_above_1hr: 6.6e-6,
      mode: 'chat',
    },
    'claude-haiku-4-5': {
      input_cost_per_token: 1e-6,
      output_cost_per_token: 5e-6,
      cache_read_input_token_cost: 1e-7,
      cache_creation_input_token_cost: 1.25e-6,
      mode: 'chat',
    },
    // LiteLLM's unprefixed Bedrock geo rows: regional (us/eu) at 1.1x, global at 1x.
    'us.anthropic.claude-haiku-4-5-20251001-v1:0': { input_cost_per_token: 1.1e-6, output_cost_per_token: 5.5e-6, mode: 'chat' },
    'eu.anthropic.claude-haiku-4-5-20251001-v1:0': { input_cost_per_token: 1.1e-6, output_cost_per_token: 5.5e-6, mode: 'chat' },
    'global.anthropic.claude-haiku-4-5-20251001-v1:0': { input_cost_per_token: 1e-6, output_cost_per_token: 5e-6, mode: 'chat' },
    'claude-opus-4-6': { input_cost_per_token: 5e-6, output_cost_per_token: 2.5e-5, mode: 'chat' },
    // Regional row keyed WITHOUT the Bedrock model-version suffix (`:0`), as LiteLLM ships some.
    'us.anthropic.claude-opus-4-6-v1': { input_cost_per_token: 5.5e-6, output_cost_per_token: 2.75e-5, mode: 'chat' },
    // Sonnet 5 geography rows. Each carries its own input rate so a test can tell which row won:
    // a swap of jp and apac, or a us. fallback given to GovCloud, changes the figure.
    'claude-sonnet-5': { input_cost_per_token: 2e-6, output_cost_per_token: 1e-5, mode: 'chat' },
    'us.anthropic.claude-sonnet-5': { input_cost_per_token: 2.2e-6, output_cost_per_token: 1.1e-5, mode: 'chat' },
    'jp.anthropic.claude-sonnet-5': { input_cost_per_token: 2.21e-6, output_cost_per_token: 1.1e-5, mode: 'chat' },
    'apac.anthropic.claude-sonnet-5': { input_cost_per_token: 2.22e-6, output_cost_per_token: 1.1e-5, mode: 'chat' },
    'eu.anthropic.claude-sonnet-5': { input_cost_per_token: 2.23e-6, output_cost_per_token: 1.1e-5, mode: 'chat' },
    'us-gov.anthropic.claude-sonnet-5': { input_cost_per_token: 2.64e-6, output_cost_per_token: 1.32e-5, mode: 'chat' },
    // LiteLLM keys the GovCloud Haiku 4.5 rows under the literal region, in its route form.
    'bedrock/us-gov-west-1/anthropic.claude-haiku-4-5-20251001-v1:0': { input_cost_per_token: 1.2e-6, output_cost_per_token: 6e-6, mode: 'chat' },
    // Image models: one billing tokens both ways is priced, one with an input rate alone is not.
    'gemini-3.1-flash-image': { input_cost_per_token: 5e-7, output_cost_per_token: 3e-6, mode: 'image_generation' },
    'per-image-model': { input_cost_per_token: 5e-7, output_cost_per_image: 0.04, mode: 'image_generation' },
    'claude-3-5-sonnet': { input_cost_per_token: 3e-6, output_cost_per_token: 1.5e-5, mode: 'chat' },
    'claude-3-7-sonnet-20250219': { input_cost_per_token: 3e-6, output_cost_per_token: 1.5e-5, mode: 'chat' },
    'gpt-4o': { input_cost_per_token: 2.5e-6, output_cost_per_token: 1e-5, cache_read_input_token_cost: 1.25e-6, mode: 'chat' },
    'gpt-4o-2024-05-13': { input_cost_per_token: 5e-6, output_cost_per_token: 1.5e-5, mode: 'chat' },
    'azure/gpt-4o': { input_cost_per_token: 9e-6, output_cost_per_token: 9e-6, mode: 'chat' },
    'anthropic/claude-x': { input_cost_per_token: 2e-6, output_cost_per_token: 8e-6, mode: 'chat' },
    'openrouter/anthropic/claude-x': { input_cost_per_token: 7e-6, output_cost_per_token: 7e-6, mode: 'chat' },
    'glm-4.7': { input_cost_per_token: 6e-7, output_cost_per_token: 2.2e-6 },
    'gemini-3.7-flash': { input_cost_per_token: 9e-7, output_cost_per_token: 3e-6, mode: 'chat' },
    'gemini-3-7-flash': { input_cost_per_token: 5e-7, output_cost_per_token: 3e-6, mode: 'chat' },
    'o-responses-model': { input_cost_per_token: 1e-6, output_cost_per_token: 4e-6, mode: 'responses' },
    'legacy-completion': { input_cost_per_token: 1e-6, output_cost_per_token: 2e-6, mode: 'completion' },
    'text-embedding-3-small': { input_cost_per_token: 2e-8, mode: 'embedding' },
    'output-only-model': { output_cost_per_token: 1e-6, mode: 'chat' },
    'ollama/zero-cloud-model': { input_cost_per_token: 0, output_cost_per_token: 0, mode: 'chat' },
  },
}));

vi.mock('../litellm-prices.js', () => ({
  loadLiteLlmPrices: (): LiteLlmPriceFile => fixture,
}));

vi.mock('../logger.js', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), success: vi.fn() },
}));

import { lookupPrice, resolvePrice, canonicalizeModelId, buildPriceTable, priceSourceDate } from '../pricing.js';
import { costForUsage, emptyUsage } from '../cost-calculator.js';
import { ConfigurationError } from '../errors.js';
import { logger } from '../logger.js';

beforeEach(() => {
  vi.mocked(logger.debug).mockClear();
});

describe('LiteLLM rate card', () => {
  it('resolves claude-sonnet-4-5 with per-1M input 3 and per-token input 3e-6', () => {
    const resolution = resolvePrice('claude-sonnet-4-5');
    expect(resolution).not.toBeNull();
    expect(resolution!.price.input).toBe(3);
    expect(resolution!.perToken.input).toBe(3e-6);
    expect(resolution!.price.perToken.input).toBe(3e-6);
    expect(resolution!.price.output).toBe(15);
    expect(resolution!.price.cacheCreation).toBeCloseTo(3.75, 9);
    expect(resolution!.price.cacheWrite1h).toBe(6);
    expect(resolution!.origin).toBe('litellm');
    expect(resolution!.price.origin).toBe('litellm');
  });

  it('carries the LiteLLM values verbatim into perToken, with LiteLLM field semantics', () => {
    expect(lookupPrice('claude-sonnet-4-5')!.perToken).toEqual({
      input: 3e-6, output: 1.5e-5, cache_read: 3e-7, cache_write: 3.75e-6, cache_write_1h: 6e-6,
    });
  });

  it('leaves cacheWrite1h undefined for a row without cache_creation_input_token_cost_above_1hr', () => {
    const price = lookupPrice('claude-haiku-4-5');
    expect(price).not.toBeNull();
    expect(price!.cacheWrite1h).toBeUndefined();
    expect(price!.perToken.cache_write_1h).toBeUndefined();
  });

  it('leaves an absent cache field undefined rather than 0', () => {
    const price = lookupPrice('gpt-4o');
    expect(price).not.toBeNull();
    expect(price!.cacheCreation).toBeUndefined();
    expect(price!.cacheRead).toBeCloseTo(1.25, 9);
    expect(price!.perToken).not.toHaveProperty('cache_write');
  });

  it('resolves claude-x through the alias of anthropic/claude-x when no bare key exists', () => {
    const resolution = resolvePrice('claude-x');
    expect(resolution).not.toBeNull();
    expect(resolution!.key).toBe('claude-x');
    // anthropic/claude-x sorts before openrouter/anthropic/claude-x, so its alias wins.
    expect(resolution!.perToken.input).toBe(2e-6);
  });

  it('keeps the provider-prefixed row under its own key too', () => {
    expect(resolvePrice('openrouter/anthropic/claude-x')).not.toBeNull();
    expect(lookupPrice('openrouter/anthropic/claude-x')!.perToken.input).toBe(7e-6);
  });

  it('never lets an alias shadow an existing bare key', () => {
    expect(lookupPrice('gpt-4o')!.perToken.input).toBe(2.5e-6);
  });

  it('keeps the canonical key on a dot/dash collision with different prices', () => {
    const resolution = resolvePrice('gemini-3-7-flash');
    expect(resolution).not.toBeNull();
    expect(resolution!.perToken.input).toBe(5e-7);
    expect(lookupPrice('gemini-3.7-flash')!.perToken.input).toBe(5e-7);
  });

  it('still resolves the CodeMie-only claude-smart-router row, marked origin codemie', () => {
    const resolution = resolvePrice('claude-smart-router');
    expect(resolution).not.toBeNull();
    expect(resolution!.origin).toBe('codemie');
    expect(resolution!.price.input).toBe(1);
    expect(resolution!.perToken).toEqual({
      input: 1e-6, output: 5e-6, cache_read: 1e-7, cache_write: 1.25e-6, cache_write_1h: 2e-6,
    });
  });

  it('resolves us.anthropic.claude-… to its own regional row, not the global one', () => {
    const resolution = resolvePrice('us.anthropic.claude-sonnet-4-5-20250929-v1:0');
    expect(resolution).not.toBeNull();
    expect(resolution!.perToken.input).toBe(3.3e-6);
    expect(resolution!.key).toBe('us-anthropic-claude-sonnet-4-5-20250929-v1:0');
    expect(resolution!.match).toBe('exact');
  });

  it('keeps chat, completion, responses and mode-less rows; drops other modes and rows without input price', () => {
    expect(lookupPrice('o-responses-model')).not.toBeNull();
    expect(lookupPrice('legacy-completion')).not.toBeNull();
    expect(lookupPrice('glm-4.7')).not.toBeNull();
    expect(lookupPrice('text-embedding-3-small')).toBeNull();
    expect(lookupPrice('output-only-model')).toBeNull();
  });

  it('treats a row whose rates are all 0 as not priced, never as free', () => {
    expect(lookupPrice('ollama/zero-cloud-model')).toBeNull();
    expect(lookupPrice('zero-cloud-model')).toBeNull();
  });

  it('reports the LiteLLM file date as the price source date', () => {
    expect(priceSourceDate()).toBe('2026-12-01');
  });

  it('reports estimated:false for LiteLLM rows', () => {
    expect(resolvePrice('claude-sonnet-4-5')!.estimated).toBe(false);
  });
});

describe('lookupPrice', () => {
  it('matches Bedrock-style names via normalization', () => {
    expect(lookupPrice('converse/global.anthropic.claude-haiku-4-5-20251001-v1:0')).not.toBeNull();
  });

  it('returns null for an unknown model', () => {
    expect(lookupPrice('totally-made-up-model')).toBeNull();
  });

  it('returns null for a model newer than any table entry (no tier fallback)', () => {
    expect(lookupPrice('claude-opus-9')).toBeNull();
  });

  it('returns null for a wrong-model-family guess (gpt-4o-mini-9 must not resolve to gpt-4o)', () => {
    expect(lookupPrice('gpt-4o-mini-9')).toBeNull();
  });
});

describe('canonicalizeModelId', () => {
  it('passes through a plain id lowercased with dots turned to dashes', () => {
    expect(canonicalizeModelId('glm-4.7')).toBe('glm-4-7');
  });

  it('strips Bedrock prefixes and version suffix (existing normalizeModelName behavior)', () => {
    expect(canonicalizeModelId('converse/global.anthropic.claude-haiku-4-5-20251001-v1:0')).toBe(
      'claude-haiku-4-5-20251001',
    );
  });

  it('strips the combined bedrock/converse/ prefix', () => {
    expect(canonicalizeModelId('bedrock/converse/us.anthropic.claude-haiku-4-5-20251001-v1:0')).toBe(
      'claude-haiku-4-5-20251001',
    );
  });

  it('strips the openai. vendor prefix', () => {
    expect(canonicalizeModelId('openai.gpt-4o')).toBe('gpt-4o');
  });

  it('strips the openai/ vendor prefix', () => {
    expect(canonicalizeModelId('openai/gpt-4o')).toBe('gpt-4o');
  });

  it('strips the azure/ vendor prefix', () => {
    expect(canonicalizeModelId('azure/gpt-4o')).toBe('gpt-4o');
  });

  it('strips the vertex_ai/ vendor prefix', () => {
    expect(canonicalizeModelId('vertex_ai/gemini-3-pro')).toBe('gemini-3-pro');
  });

  it('turns @ into a dash, matching a Vertex-style dated id to the dash form', () => {
    expect(canonicalizeModelId('claude-opus-4-6@20260205')).toBe('claude-opus-4-6-20260205');
  });

  it('strips a trailing -vertex suffix', () => {
    expect(canonicalizeModelId('claude-opus-5-vertex')).toBe('claude-opus-5');
  });

  it('strips the moonshotai. vendor prefix and folds the dotted remainder to dashes', () => {
    expect(canonicalizeModelId('moonshotai.kimi-k2.5')).toBe('kimi-k2-5');
  });

  it('strips the qwen. vendor prefix', () => {
    expect(canonicalizeModelId('qwen.qwen3-coder-480b-a35b-v1')).toBe('qwen3-coder-480b-a35b-v1');
  });
});

describe('resolvePrice', () => {
  it('returns null for an unknown model', () => {
    expect(resolvePrice('gpt-5.9')).toBeNull();
  });

  it.each([
    'claude-opus-4-6-20260205',
    'claude-opus-4-6@20260205',
  ])('resolves %s to key claude-opus-4-6 via snapshot-suffix stripping', (model) => {
    const resolution = resolvePrice(model);
    expect(resolution).not.toBeNull();
    expect(resolution!.key).toBe('claude-opus-4-6');
    expect(resolution!.match).toBe('snapshot');
  });

  it('gives an exact match for a dated id that has its own table row', () => {
    const resolution = resolvePrice('gpt-4o-2024-05-13');
    expect(resolution).not.toBeNull();
    expect(resolution!.key).toBe('gpt-4o-2024-05-13');
    expect(resolution!.match).toBe('exact');
  });

  it('resolves openai.gpt-4o via vendor-prefix stripping', () => {
    expect(resolvePrice('openai.gpt-4o')!.key).toBe('gpt-4o');
  });

  it('resolves azure/gpt-4o to its own LiteLLM row through the raw-id step', () => {
    const resolution = resolvePrice('azure/gpt-4o');
    expect(resolution).not.toBeNull();
    expect(resolution!.key).toBe('azure/gpt-4o');
    expect(resolution!.perToken.input).toBe(9e-6);
  });

  it('resolves the dotted glm-4.7 id', () => {
    const resolution = resolvePrice('glm-4.7');
    expect(resolution).not.toBeNull();
    expect(resolution!.key).toBe('glm-4-7');
    expect(resolution!.match).toBe('exact');
  });

  it('resolves a provider-prefixed regional Bedrock id to its own regional row', () => {
    const resolution = resolvePrice('bedrock/converse/us.anthropic.claude-haiku-4-5-20251001-v1:0');
    expect(resolution).not.toBeNull();
    expect(resolution!.key).toBe('us-anthropic-claude-haiku-4-5-20251001-v1:0');
    expect(resolution!.match).toBe('exact');
    expect(resolution!.perToken.input).toBe(1.1e-6);
  });

  it('resolves a converse/-prefixed geo id to its regional row, and a global id to the global rate', () => {
    expect(resolvePrice('converse/eu.anthropic.claude-haiku-4-5-20251001-v1:0')!.perToken.input).toBe(1.1e-6);
    expect(resolvePrice('bedrock/converse/global.anthropic.claude-haiku-4-5-20251001-v1:0')!.perToken.input).toBe(1e-6);
  });

  it('resolves a regional Bedrock id with a :0 suffix to the regional row keyed without the suffix', () => {
    const resolution = resolvePrice('us.anthropic.claude-opus-4-6-v1:0');
    expect(resolution).not.toBeNull();
    expect(resolution!.key).toBe('us-anthropic-claude-opus-4-6-v1');
    expect(resolution!.perToken.input).toBe(5.5e-6);
    expect(resolution!.match).toBe('exact');
  });

  it('resolves a bedrock/-prefixed regional id with a :0 suffix to the regional row', () => {
    const resolution = resolvePrice('bedrock/us.anthropic.claude-opus-4-6-v1:0');
    expect(resolution).not.toBeNull();
    expect(resolution!.key).toBe('us-anthropic-claude-opus-4-6-v1');
    expect(resolution!.perToken.input).toBe(5.5e-6);
    expect(resolution!.match).toBe('exact');
  });

  it.each([
    'anthropic.claude-opus-4-6-v1:0',
    'global.anthropic.claude-opus-4-6-v1:0',
  ])('keeps %s on the global claude-opus-4-6 row when no regional row exists for it', (model) => {
    const resolution = resolvePrice(model);
    expect(resolution).not.toBeNull();
    expect(resolution!.key).toBe('claude-opus-4-6');
    expect(resolution!.perToken.input).toBe(5e-6);
  });

  it.each([
    'apac.anthropic.claude-opus-4-6-v1:0',
    'bedrock/converse/jp.anthropic.claude-opus-4-6-v1:0',
    'bedrock/ap-southeast-1.anthropic.claude-opus-4-6-v1:0',
  ])('prices %s, whose geography has no row for the model, at the us. regional rate', (model) => {
    const resolution = resolvePrice(model);
    expect(resolution!.key).toBe('us-anthropic-claude-opus-4-6-v1');
    expect(resolution!.perToken.input).toBe(5.5e-6);
  });

  it('prices a literal us-east-1 id at the regional rate, not the global one', () => {
    const resolution = resolvePrice('bedrock/us-east-1.anthropic.claude-sonnet-5');
    expect(resolution!.key).toBe('us-anthropic-claude-sonnet-5');
    expect(costForUsage({ ...emptyUsage(), input: 125_000 }, resolution!.price)).toBeCloseTo(0.275, 9);
  });

  it.each([
    ['bedrock/ap-northeast-1.anthropic.claude-sonnet-5', 'jp-anthropic-claude-sonnet-5', 2.21e-6],
    ['bedrock/ap-northeast-3/anthropic.claude-sonnet-5', 'jp-anthropic-claude-sonnet-5', 2.21e-6],
    ['bedrock/ap-southeast-1.anthropic.claude-sonnet-5', 'apac-anthropic-claude-sonnet-5', 2.22e-6],
    // Sydney is `au`, which has no Sonnet 5 row in the fixture: it falls to apac, not to us.
    ['bedrock/ap-southeast-2.anthropic.claude-sonnet-5', 'apac-anthropic-claude-sonnet-5', 2.22e-6],
    ['bedrock/ap-south-1.anthropic.claude-sonnet-5', 'apac-anthropic-claude-sonnet-5', 2.22e-6],
    ['bedrock/eu-west-1/anthropic.claude-sonnet-5', 'eu-anthropic-claude-sonnet-5', 2.23e-6],
    // ca. has no Sonnet 5 row; South America has no geography at all: both take the us. row.
    ['bedrock/ca-central-1.anthropic.claude-sonnet-5', 'us-anthropic-claude-sonnet-5', 2.2e-6],
    ['bedrock/sa-east-1.anthropic.claude-sonnet-5', 'us-anthropic-claude-sonnet-5', 2.2e-6],
    ['bedrock/us-gov-west-1.anthropic.claude-sonnet-5', 'us-gov-anthropic-claude-sonnet-5', 2.64e-6],
  ])('prices %s from the %s row of its region', (model, key, input) => {
    const resolution = resolvePrice(model);
    expect(resolution!.key).toBe(key);
    expect(resolution!.perToken.input).toBe(input);
  });

  it('gives GovCloud no us. fallback: a model without a us-gov row stays on the global row', () => {
    const resolution = resolvePrice('bedrock/us-gov-east-1.anthropic.claude-opus-4-6-v1:0');
    expect(resolution!.key).toBe('claude-opus-4-6');
    expect(resolution!.perToken.input).toBe(5e-6);
  });

  it.each([
    'bedrock/us-gov-west-1/anthropic.claude-haiku-4-5-20251001-v1:0',
    'bedrock/us-gov-west-1.anthropic.claude-haiku-4-5-20251001-v1:0',
    'us-gov-west-1.anthropic.claude-haiku-4-5-20251001-v1:0',
  ])('prices %s from the row LiteLLM keys under the literal GovCloud region', (model) => {
    const resolution = resolvePrice(model);
    expect(resolution!.key).toBe('bedrock/us-gov-west-1/anthropic-claude-haiku-4-5-20251001-v1:0');
    expect(resolution!.perToken.input).toBe(1.2e-6);
  });

  it('prices an image model that bills by the token from its own row', () => {
    const resolution = resolvePrice('gemini-3.1-flash-image');
    expect(resolution!.key).toBe('gemini-3-1-flash-image');
    expect(costForUsage({ ...emptyUsage(), input: 100_000, output: 10_000 }, resolution!.price)).toBeCloseTo(0.08, 9);
  });

  it('leaves an image model with an input rate alone unpriced: its output is billed per image', () => {
    expect(resolvePrice('per-image-model')).toBeNull();
  });

  it('prefers a row that literally carries the :0 suffix over the suffix-less fallback', () => {
    const resolution = resolvePrice('us.anthropic.claude-sonnet-4-5-20250929-v1:0');
    expect(resolution!.key).toBe('us-anthropic-claude-sonnet-4-5-20250929-v1:0');
    expect(resolution!.perToken.input).toBe(3.3e-6);
  });

  it.each([
    'claude-4-5-sonnet',
    'claude-4-5-sonnet-vertex',
    'claude-4.5-sonnet',
  ])('reorders version-first %s to the family-first claude-sonnet-4-5 row', (model) => {
    const resolution = resolvePrice(model);
    expect(resolution).not.toBeNull();
    expect(resolution!.key).toBe('claude-sonnet-4-5');
    expect(resolution!.match).toBe('reordered');
  });

  it.each([
    'claude-3-5-sonnet',
    'claude-3-7-sonnet-20250219',
  ])('still resolves the existing old-style Claude key %s unchanged, without reordering', (model) => {
    const resolution = resolvePrice(model);
    expect(resolution).not.toBeNull();
    expect(resolution!.key).toBe(model);
    expect(resolution!.match).toBe('exact');
  });
});

describe('buildPriceTable', () => {
  it('lowercases keys, turns dots into dashes and derives the per-1M view from per-token values', () => {
    const built = buildPriceTable({ 'GLM-4.7': { input: 1e-6, output: 2e-6, cache_read: 1e-7, cache_write: 2e-7 } });
    const price = built['glm-4-7'];
    expect(price.perToken).toEqual({ input: 1e-6, output: 2e-6, cache_read: 1e-7, cache_write: 2e-7 });
    expect(price.input).toBe(1);
    expect(price.output).toBe(2);
    expect(price.cacheRead).toBeCloseTo(0.1, 9);
    expect(price.cacheCreation).toBeCloseTo(0.2, 9);
    expect(price.cacheWrite1h).toBeUndefined();
  });

  it('allows two keys that collide after normalization when their prices are identical', () => {
    const raw = {
      'gemini-3.7-flash': { input: 5e-7, output: 3e-6 },
      'gemini-3-7-flash': { input: 5e-7, output: 3e-6 },
    };
    expect(() => buildPriceTable(raw)).not.toThrow();
  });

  it('throws a ConfigurationError by default when two keys collide with different prices', () => {
    const raw = {
      'gemini-3.7-flash': { input: 5e-7, output: 3e-6 },
      'gemini-3-7-flash': { input: 9e-4, output: 3e-6 },
    };
    expect(() => buildPriceTable(raw)).toThrow(ConfigurationError);
  });

  it.each([
    ['canonical second', { 'gemini-3.7-flash': { input: 9e-7 }, 'gemini-3-7-flash': { input: 5e-7 } }],
    ['canonical first', { 'gemini-3-7-flash': { input: 5e-7 }, 'gemini-3.7-flash': { input: 9e-7 } }],
  ])('keep-canonical keeps the key already in normalized form (%s)', (_label, raw) => {
    const built = buildPriceTable(raw, { onConflict: 'keep-canonical' });
    expect(built['gemini-3-7-flash'].perToken.input).toBe(5e-7);
  });

  it('keep-canonical keeps the lexicographically first key when neither is canonical, and logs both', () => {
    const built = buildPriceTable(
      { 'Model.B': { input: 2e-6 }, 'Model-B': { input: 1e-6 } },
      { onConflict: 'keep-canonical' },
    );
    expect(built['model-b'].perToken.input).toBe(1e-6);
    const logged = vi.mocked(logger.debug).mock.calls.map((args) => String(args[0])).join('\n');
    expect(logged).toContain('Model.B');
    expect(logged).toContain('Model-B');
  });

  it('carries the estimated flag and origin through', () => {
    const built = buildPriceTable({ 'foo-bar': { input: 1e-6, estimated: true, origin: 'codemie' } });
    expect(built['foo-bar'].estimated).toBe(true);
    expect(built['foo-bar'].origin).toBe('codemie');
  });

  it('defaults origin to litellm', () => {
    expect(buildPriceTable({ 'foo-bar': { input: 1e-6 } })['foo-bar'].origin).toBe('litellm');
  });
});

describe('local fallback prices through the real rate card', () => {
  it('prices Kimi Code, direct Claude 3.5 Haiku and Gemini 3 Flash from the hand-kept rows, flagged as estimates', async () => {
    vi.resetModules();
    const { LOCAL_FALLBACK_PRICES, rawPricesFromLiteLlm } = await import('../litellm-rows.js');
    const { buildPriceTable } = await import('../pricing.js');
    const table = buildPriceTable({ ...rawPricesFromLiteLlm({ 'vertex_ai/claude-3-5-haiku': { input_cost_per_token: 1e-6, output_cost_per_token: 5e-6, mode: 'chat' } }) });
    expect(table['kimi-for-coding']).toBeDefined();
    expect(table['kimi-for-coding'].origin).toBe('local');
    expect(table['kimi-for-coding'].estimated).toBe(true);
    // Direct Anthropic Haiku 3.5, not the Vertex row: input 0.80, cache read 0.08 USD per 1M tokens.
    expect(table['claude-3-5-haiku'].perToken).toMatchObject({ input: 8e-7, cache_read: 8e-8 });
    expect(Object.keys(LOCAL_FALLBACK_PRICES)).toContain('gemini-3-flash');
  });
});
