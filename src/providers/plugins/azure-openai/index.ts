/**
 * Azure OpenAI Provider - Complete Provider Implementation
 *
 * Auto-registers with ProviderRegistry on import.
 */

export { AzureOpenAITemplate } from './azure-openai.template.js';
export { AzureOpenAISetupSteps } from './azure-openai.setup-steps.js';
export { AzureOpenAIModelProxy } from './azure-openai.models.js';
export { AzureOpenAIHealthCheck } from './azure-openai.health.js';

// Auto-register setup steps (AzureOpenAITemplate auto-registers on import via registerProvider())
import { ProviderRegistry } from '@/providers/core/registry.js';
import './azure-openai.template.js';
import { AzureOpenAISetupSteps } from './azure-openai.setup-steps.js';

ProviderRegistry.registerSetupSteps('azure-openai', AzureOpenAISetupSteps);
