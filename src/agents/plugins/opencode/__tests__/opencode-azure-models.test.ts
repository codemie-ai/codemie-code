import { beforeEach, describe, expect, it, vi } from 'vitest';

const azureModelsMock = vi.hoisted(() => vi.fn());

vi.mock('../../../../utils/logger.js', () => ({
  logger: { debug: vi.fn(), warn: vi.fn(), info: vi.fn(), error: vi.fn() },
}));
vi.mock('@/providers/plugins/azure-openai/azure-deployment-catalog.js', () => ({
  fetchAzureDeploymentModels: azureModelsMock,
  getAzureConnectionConfig: vi.fn(() => ({})),
}));

import { fetchAzureOpenCodeModelConfigs, stripAzureVendorPrefix } from '../opencode-dynamic-models.js';

describe('stripAzureVendorPrefix', () => {
  it.each([
    ['anthropic.claude-haiku-5-5', 'claude-haiku-5-5'],
    ['global.anthropic.claude-sonnet-5-5', 'claude-sonnet-5-5'],
    ['zai.glm-4.7-flash', 'glm-4.7-flash'],
    ['gpt-4.1-mini', 'gpt-4.1-mini'],
    ['gpt-5.6-luna-2026-07-09', 'gpt-5.6-luna-2026-07-09'],
    ['grok-4.1-fast', 'grok-4.1-fast'],
    ['DeepSeek-V4.1-Flash-2026-09-10', 'DeepSeek-V4.1-Flash-2026-09-10'],
  ])('maps %s to %s', (input, expected) => {
    expect(stripAzureVendorPrefix(input)).toBe(expected);
  });
});

describe('fetchAzureOpenCodeModelConfigs', () => {
  beforeEach(() => {
    azureModelsMock.mockReset();
  });

  it('takes image input from the gateway-published attachment types and keeps unknown deployments text-only', async () => {
    azureModelsMock.mockResolvedValue([
      { id: 'vision-model', name: 'Vision', metadata: { descriptor: { inputModalities: ['text', 'image'] } } },
      { id: 'text-model', name: 'Text', metadata: { descriptor: { inputModalities: ['text'] } } },
      { id: 'unknown-model', name: 'Unknown' },
    ]);

    const configs = await fetchAzureOpenCodeModelConfigs({ endpoint: 'https://gateway.example' }, 'unknown-model');

    expect(configs['vision-model'].attachment).toBe(true);
    expect(configs['vision-model'].modalities?.input).toEqual(['text', 'image']);
    expect(configs['text-model'].attachment).toBe(false);
    expect(configs['text-model'].modalities?.input).toEqual(['text']);
    expect(configs['unknown-model'].modalities?.input).toEqual(['text']);
  });

  it('never falls back to the 4096 output limit', async () => {
    azureModelsMock.mockResolvedValue([
      { id: 'DeepSeek-V4.1-Flash-2026-09-10', name: 'DeepSeek' },
      { id: 'some-unknown-model', name: 'Unknown' },
    ]);

    const configs = await fetchAzureOpenCodeModelConfigs({ endpoint: 'https://gateway.example' }, 'some-unknown-model');

    expect(configs['DeepSeek-V4.1-Flash-2026-09-10'].limit?.output).toBe(65536);
    expect(configs['some-unknown-model'].limit?.output).toBe(32768);
  });
});
