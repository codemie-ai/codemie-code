/**
 * Azure OpenAI Provider Template
 *
 * Template definition for Azure OpenAI.
 * Auto-registers on import via registerProvider().
 *
 * Architecture notes:
 *
 * 1. AUTH: All supported agents route through the local CodeMie proxy, which
 *    injects upstream Azure auth (`api-key` or `Authorization: Bearer` for
 *    OpenAI routes; `x-api-key` or `Authorization: Bearer` for Anthropic
 *    routes) and strips local placeholders.
 *
 * 2. URL ROUTING: classic Azure routes target
 *    `/openai/deployments/{deployment}/{operation}?api-version={ver}`.
 *    Native v1 routes target `/openai/v1/{operation}`; the proxy negotiates
 *    transport and Chat <-> Responses bridging automatically.
 *
 * 3. PROTOCOL SCOPE: OpenAI-compatible agents use automatic Chat/Responses
 *    routing and bridging; Claude Code/ACP uses Azure's native Anthropic
 *    Messages endpoint (`/anthropic/v1/messages`).
 */

import type { ProviderTemplate } from '@/providers/core/types.js';
import { registerProvider } from '@/providers/core/decorators.js';
import { defaultAgentHooks } from '@/providers/core/default-agent-hooks.js';
import { DEFAULT_AZURE_API_VERSION, DEFAULT_AZURE_FALLBACK_MODEL } from './azure-openai-routing.js';

export const AzureOpenAITemplate = registerProvider<ProviderTemplate>({
  name: 'azure-openai',
  displayName: 'Azure OpenAI',
  description: 'Microsoft Azure — automatic Chat/Responses routing for available deployments',
  defaultBaseUrl: 'https://YOUR-RESOURCE-NAME.openai.azure.com',
  requiresAuth: true,
  authType: 'api-key',
  priority: 13,
  defaultProfileName: 'azure-openai',
  // Models are fetched dynamically during setup; this serves only as a manual-entry default.
  recommendedModels: [DEFAULT_AZURE_FALLBACK_MODEL],
  capabilities: ['streaming', 'tools', 'function-calling', 'vision', 'json-mode'],
  supportsModelInstallation: false,
  supportsStreaming: true,

  // Export Azure-specific fields as CODEMIE_AZURE_OPENAI_* env vars.
  // Standard CODEMIE_BASE_URL / CODEMIE_API_KEY / CODEMIE_MODEL are exported
  // automatically by ConfigLoader.exportProviderEnvVars.
  exportEnvVars: (config) => {
    const env: Record<string, string> = {};

    // Preserve the real upstream endpoint alongside CODEMIE_BASE_URL (which
    // BaseAgentAdapter rewrites to the local proxy URL once the proxy starts).
    if (config.baseUrl) env.CODEMIE_AZURE_OPENAI_BASE_URL = config.baseUrl;
    if (config.azureApiVersion) env.CODEMIE_AZURE_OPENAI_API_VERSION = config.azureApiVersion;
    if (config.azureApiMode) env.CODEMIE_AZURE_OPENAI_API_MODE = config.azureApiMode;

    return env;
  },

  agentHooks: defaultAgentHooks,

  setupInstructions: `
# Azure OpenAI Setup Instructions

## Prerequisites

1. Azure subscription with Azure OpenAI access
2. An Azure OpenAI resource
3. At least one deployed model in Azure OpenAI Studio

## Required Settings

- **Endpoint**: https://<resource-name>.openai.azure.com
- **API Key**: Azure OpenAI key
- **API Version**: ${DEFAULT_AZURE_API_VERSION} (or another supported Azure API version)
- **Deployment Name**: Azure deployment identifier (stored in \`model\`)

## Using CodeMie with Azure OpenAI

\`\`\`bash
codemie setup
# Select "Azure OpenAI" as provider
\`\`\`

## Documentation

- Azure OpenAI: https://learn.microsoft.com/azure/ai-services/openai/
- Quotas and limits: https://learn.microsoft.com/azure/ai-services/openai/quotas-limits
`
});
