import { describe, it, expect } from 'vitest';
import { ProviderRegistry } from '@/providers/core/registry.js';
import { defaultAgentHooks } from '@/providers/core/default-agent-hooks.js';
import { getAllProviderChoices } from '@/providers/integration/setup-ui.js';
import '../index.js';
import { AzureOpenAITemplate } from '../azure-openai.template.js';

describe('AzureOpenAITemplate', () => {
  it('auto-registers provider template and setup steps so codemie setup lists Azure OpenAI', () => {
    expect(ProviderRegistry.getProvider('azure-openai')).toBe(AzureOpenAITemplate);
    expect(ProviderRegistry.getSetupSteps('azure-openai')?.name).toBe('azure-openai');

    const choices = getAllProviderChoices(ProviderRegistry.getAllProviders());
    const azureChoice = choices.find(choice => choice.value === 'azure-openai');
    expect(azureChoice).toBeDefined();
    expect(azureChoice?.name).toContain('Azure OpenAI');
  });

  it('exports Azure-specific environment variables without duplicating standard config vars', () => {
    const exported = AzureOpenAITemplate.exportEnvVars?.({
      provider: 'azure-openai',
      baseUrl: 'https://my-azure-openai.example.com',
      apiKey: 'PLACEHOLDER-KEY-FOR-TESTING-ONLY',
      model: 'deployment-a',
      azureApiVersion: '2025-04-01-preview',
      azureApiMode: 'auto',
    });

    expect(exported).toEqual({
      CODEMIE_AZURE_OPENAI_BASE_URL: 'https://my-azure-openai.example.com',
      CODEMIE_AZURE_OPENAI_API_VERSION: '2025-04-01-preview',
      CODEMIE_AZURE_OPENAI_API_MODE: 'auto',
    });
  });

  it('reuses standard defaultAgentHooks without custom wildcard proxy hooks', () => {
    expect(AzureOpenAITemplate.agentHooks).toBe(defaultAgentHooks);
  });
});
