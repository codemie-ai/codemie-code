import { afterEach, describe, expect, it, vi } from 'vitest';
import inquirer from 'inquirer';
import { AzureOpenAISetupSteps } from '../azure-openai.setup-steps.js';

const credentials = {
  baseUrl: 'https://resource.example.test',
  apiKey: 'PLACEHOLDER-KEY-FOR-TESTING-ONLY',
  additionalConfig: { azureApiVersion: '2025-04-01-preview' },
};

describe('AzureOpenAISetupSteps', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('returns [] on fetch failure instead of a fake hardcoded model', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('Unauthorized', { status: 401, statusText: 'Unauthorized' })));

    const models = await AzureOpenAISetupSteps.fetchModels(credentials);

    expect(models).toEqual([]);
  });

  it('reuses fetched deployment metadata in selectModel without a second HTTP call and shows Model only when distinct', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({
      data: [
        { id: 'prod-gpt', name: 'prod-gpt', model: 'gpt-5.4' },
        { id: 'gpt-5.4', name: 'gpt-5.4', model: 'gpt-5.4' },
      ],
    }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    const promptSpy = vi.spyOn(inquirer, 'prompt').mockResolvedValueOnce({ selectedDeployment: 'prod-gpt' });

    const models = await AzureOpenAISetupSteps.fetchModels(credentials);
    const selected = await AzureOpenAISetupSteps.selectModel(credentials, models);

    expect(selected).toBe('prod-gpt');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const promptConfig = (promptSpy.mock.calls[0][0] as Array<{ choices: Array<{ name: string; value: string }> }>)[0];
    expect(promptConfig.choices.map(c => c.name)).toEqual([
      'gpt-5.4',
      'prod-gpt — Model: gpt-5.4',
      'Custom model (manual entry)...',
    ]);
  });

  it('allows entering a custom deployment name from the picker', async () => {
    vi.spyOn(inquirer, 'prompt')
      .mockResolvedValueOnce({ selectedDeployment: '__codemie_custom_azure_deployment__' })
      .mockResolvedValueOnce({ customDeployment: '  my-custom-dep  ' });

    const selected = await AzureOpenAISetupSteps.selectModel(credentials, ['dep-a']);

    expect(selected).toBe('my-custom-dep');
  });

  it('returns null when models list is empty so setup falls back to manual entry', async () => {
    const promptSpy = vi.spyOn(inquirer, 'prompt');

    const selected = await AzureOpenAISetupSteps.selectModel(credentials, []);

    expect(selected).toBeNull();
    expect(promptSpy).not.toHaveBeenCalled();
  });

  it('buildConfig stores deployment in model without a redundant azureDeployment field', () => {
    const config = AzureOpenAISetupSteps.buildConfig(credentials, 'prod-gpt');

    expect(config).toEqual({
      provider: 'azure-openai',
      baseUrl: 'https://resource.example.test',
      apiKey: 'PLACEHOLDER-KEY-FOR-TESTING-ONLY',
      model: 'prod-gpt',
      azureApiVersion: '2025-04-01-preview',
      azureApiMode: 'auto',
    });
  });
});
