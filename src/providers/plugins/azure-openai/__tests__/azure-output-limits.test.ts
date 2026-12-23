import { describe, expect, it } from 'vitest';
import {
  AZURE_DEFAULT_OUTPUT_TOKENS,
  resolveAzureMaxOutputTokens,
} from '../azure-output-limits.js';

describe('resolveAzureMaxOutputTokens', () => {
  it('uses the gateway-published limit when the client heuristic only knows the 4096 fallback', () => {
    expect(resolveAzureMaxOutputTokens(4096, 'Foundry.FW-GLM-5.3-Flash', { limits: { maxOutputTokens: 131072 } }))
      .toBe(131072);
  });

  it('keeps a larger client value for a known family and raises it to a larger published limit', () => {
    expect(resolveAzureMaxOutputTokens(128000, 'gpt-5.6-luna-2026-07-09')).toBe(128000);
    expect(resolveAzureMaxOutputTokens(64000, 'claude-sonnet-5-5@default', { limits: { maxOutputTokens: 128000 } }))
      .toBe(128000);
  });

  it('does not lower a known client value to a smaller published limit', () => {
    expect(resolveAzureMaxOutputTokens(65536, 'gemini-3.7-flash', { limits: { maxOutputTokens: 8192 } })).toBe(65536);
  });

  it('matches families case-insensitively when nothing is published', () => {
    expect(resolveAzureMaxOutputTokens(4096, 'DeepSeek-V4.1-Flash-2026-09-10')).toBe(65536);
    expect(resolveAzureMaxOutputTokens(4096, 'zai.glm-5')).toBe(131072);
  });

  it('never returns the useless 4096 for an unknown deployment', () => {
    expect(resolveAzureMaxOutputTokens(4096, 'brand-new-model')).toBe(AZURE_DEFAULT_OUTPUT_TOKENS);
    expect(resolveAzureMaxOutputTokens(undefined, 'brand-new-model', { limits: { maxOutputTokens: 0 } }))
      .toBe(AZURE_DEFAULT_OUTPUT_TOKENS);
  });
});
