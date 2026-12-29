import type { CodeMieConfigOptions } from '@/env/types.js';
import type { ModelInfo } from '@/providers/core/types.js';
import { ProviderRegistry } from '@/providers/core/registry.js';
import { ConfigurationError } from '@/utils/errors.js';
import { logger } from '@/utils/logger.js';
import { sanitizeLogArgs } from '@/utils/security.js';
import type { AzureAuthMethod } from './azure-openai-routing.js';

export interface AzureConnectionConfig {
  endpoint?: string;
  apiKey?: string;
  bearerToken?: string;
  authMethod?: AzureAuthMethod;
  apiVersion?: string;
}

export function getAzureConnectionConfig(env: NodeJS.ProcessEnv): AzureConnectionConfig {
  let profile: Partial<CodeMieConfigOptions> = {};
  if (env.CODEMIE_PROFILE_CONFIG) {
    try {
      profile = JSON.parse(env.CODEMIE_PROFILE_CONFIG) as Partial<CodeMieConfigOptions>;
    } catch (error) {
      logger.debug('[azure-openai] CODEMIE_PROFILE_CONFIG is not valid JSON; ignoring profile', ...sanitizeLogArgs({ error: String(error) }));
      profile = {};
    }
  }

  const bearerMode = env.CODEMIE_AUTH_METHOD === 'jwt' || profile.authMethod === 'jwt';
  const tokenEnvVar = profile.jwtConfig?.tokenEnvVar || 'CODEMIE_JWT_TOKEN';
  const bearerToken = bearerMode
    ? firstNonEmpty(env[tokenEnvVar], env.CODEMIE_JWT_TOKEN, profile.jwtConfig?.token)
    : undefined;
  const apiKey = bearerMode ? undefined : firstNonEmpty(profile.apiKey, env.CODEMIE_API_KEY);

  return {
    endpoint: env.CODEMIE_AZURE_OPENAI_BASE_URL || profile.baseUrl || env.CODEMIE_BASE_URL,
    ...(bearerMode ? { authMethod: 'bearer' as const } : apiKey ? { authMethod: 'api-key' as const } : {}),
    ...(bearerToken ? { bearerToken } : {}),
    ...(apiKey ? { apiKey } : {}),
    apiVersion: profile.azureApiVersion || env.CODEMIE_AZURE_OPENAI_API_VERSION,
  };
}

export async function fetchAzureDeploymentModels(
  connection: AzureConnectionConfig,
  selectedModel: string,
): Promise<ModelInfo[]> {
  const selected: ModelInfo = { id: selectedModel, name: selectedModel };
  if (!connection.endpoint) return [selected];

  try {
    const fetcher = ProviderRegistry.getModelProxy('azure-openai');
    if (!fetcher) return [selected];

    const models = await fetcher.fetchModels({
      provider: 'azure-openai',
      baseUrl: connection.endpoint,
      apiKey: connection.apiKey,
      model: selectedModel,
      timeout: 300,
      azureApiVersion: connection.apiVersion,
      ...(connection.authMethod === 'bearer' ? { authMethod: 'jwt' as const } : {}),
      ...(connection.bearerToken ? { jwtConfig: { token: connection.bearerToken } } : {}),
    } as CodeMieConfigOptions);

    if (selectedModel && !models.some(model => model.id === selectedModel)) {
      models.unshift(selected);
    }
    return models.length > 0 ? models : [selected];
  } catch (error) {
    return logAzureDeploymentFallback(selected, error);
  }
}

export function assertExplicitAzureDeploymentAllowed(
  deployment: string,
  availableDeployments: string[],
  agentName: string,
): void {
  if (availableDeployments.length > 0 && !availableDeployments.includes(deployment)) {
    throw new ConfigurationError(
      `Azure OpenAI deployment "${deployment}" is not available for ${agentName}. ` +
      `Available deployments: ${availableDeployments.join(', ')}`,
    );
  }
}

function logAzureDeploymentFallback(selected: ModelInfo, error: unknown): ModelInfo[] {
  logger.debug(
    '[azure-models] Failed to fetch deployments, using selected deployment only',
    ...sanitizeLogArgs({ error: error instanceof Error ? error.message : String(error) }),
  );
  return [selected];
}

function firstNonEmpty(...values: Array<string | undefined>): string | undefined {
  return values.find(value => typeof value === 'string' && value.trim().length > 0)?.trim();
}
