/**
 * Gemini 4 thinking-level variants in Antigravity CLI's gateway model list.
 *
 * @group unit
 */

import { describe, it, expect } from 'vitest';
import { toCatalogModelId, withGeminiEffortVariants } from '../agy.model-variants.js';

describe('withGeminiEffortVariants', () => {
  it('lists each Gemini 4 model once per thinking level, medium first, in place', () => {
    expect(withGeminiEffortVariants(['gpt-5', 'gemini-4-carbon', 'claude-sonnet-5-5'])).toEqual([
      'gpt-5',
      'gemini-4-carbon-medium',
      'gemini-4-carbon-low',
      'gemini-4-carbon-high',
      'claude-sonnet-5-5',
    ]);
  });

  it('keeps other models, older Gemini models and Gemini 4 ids with a longer name', () => {
    const ids = ['claude-sonnet-5-5', 'gemini-3.8-flash', 'gemini-4-carbon-autotest', 'gemini-nano-banana-2.1'];

    expect(withGeminiEffortVariants(ids)).toEqual(ids);
  });
});

describe('toCatalogModelId', () => {
  it('drops the thinking-level suffix of a Gemini 4 variant', () => {
    expect(['low', 'medium', 'high'].map((effort) => toCatalogModelId(`gemini-4-argon-${effort}`))).toEqual([
      'gemini-4-argon',
      'gemini-4-argon',
      'gemini-4-argon',
    ]);
  });

  it('keeps every other id', () => {
    for (const id of ['gemini-4-carbon', 'gemini-4-hydrogen-xhigh', 'claude-sonnet-5-5-high', 'gpt-6-sol']) {
      expect(toCatalogModelId(id)).toBe(id);
    }
  });
});
