/**
 * Azure OpenAI Model Proxy
 *
 * Fetches available deployments/models from Azure OpenAI using a data-plane
 * fallback cascade:
 *   1. GET <root>/openai/deployments?api-version=<ver>
 *   2. GET <root>/openai/v1/models
 *   3. GET <root>/openai/models?api-version=<ver>
 */

import type { CodeMieConfigOptions } from '@/env/types.js';
import type { ModelInfo, ProviderModelFetcher } from '@/providers/core/types.js';
import { ProviderRegistry } from '@/providers/core/registry.js';
import { ConfigurationError } from '@/utils/errors.js';
import {
  extractAzureDeploymentDescriptor,
  type AzureDeploymentDescriptor,
} from './azure-deployment-descriptor.js';
import {
  applyAzureAuthHeaders,
  buildAzureModelListUrls,
  DEFAULT_AZURE_API_VERSION,
} from './azure-openai-routing.js';

/** Upper bound per discovery request; a stuck endpoint must not hang setup. */
const DEPLOYMENT_FETCH_TIMEOUT_MS = 15_000;
const FALLBACK_STATUS_CODES = new Set([404, 405, 501]);

export interface AzureOpenAIDeploymentInfo {
  id: string;
  name: string;
  description?: string;
  model?: string;
  descriptor?: AzureDeploymentDescriptor;
}

export class AzureOpenAIModelProxy implements ProviderModelFetcher {
  constructor(
    private baseUrl: string,
    private apiKey?: string,
    private apiVersion: string = DEFAULT_AZURE_API_VERSION
  ) {}

  supports(provider: string): boolean {
    return provider === 'azure-openai';
  }

  async fetchDeploymentInfos(config: CodeMieConfigOptions): Promise<AzureOpenAIDeploymentInfo[]> {
    const endpoint = config.baseUrl || this.baseUrl;
    const isBearer = config.authMethod === 'jwt';
    const apiKey = isBearer ? undefined : config.apiKey || this.apiKey;
    const bearerToken = isBearer ? config.jwtConfig?.token : undefined;
    const apiVersion = config.azureApiVersion || this.apiVersion;

    if (!endpoint) {
      return [];
    }

    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    applyAzureAuthHeaders(headers, {
      authMethod: isBearer ? 'bearer' : apiKey ? 'api-key' : undefined,
      apiKey,
      bearerToken,
    });

    const candidateUrls = buildAzureModelListUrls(endpoint, apiVersion);

    for (const url of candidateUrls) {
      let response: Response;
      try {
        response = await fetch(url, {
          headers,
          signal: AbortSignal.timeout(DEPLOYMENT_FETCH_TIMEOUT_MS),
        });
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        throw new ConfigurationError(`Failed to reach Azure OpenAI deployments endpoint: ${reason}`);
      }

      if (response.ok) {
        const data = await response.json() as { data?: Array<Record<string, unknown>> };
        return parseDeploymentInfos(data.data ?? []);
      }

      if (FALLBACK_STATUS_CODES.has(response.status)) {
        continue;
      }

      throw new ConfigurationError(`Failed to fetch Azure OpenAI deployments: ${response.status} ${response.statusText}`);
    }

    // All data-plane listing endpoints returned 404/405/501 — the resource does not expose
    // model listing over API key/Bearer auth; callers should fall back to manual entry / configured model.
    return [];
  }

  async fetchModels(config: CodeMieConfigOptions): Promise<ModelInfo[]> {
    const deployments = await this.fetchDeploymentInfos(config);
    return deployments.map(deployment => ({
      id: deployment.id,
      name: deployment.name,
      description: deployment.description,
      ...(deployment.descriptor?.limits?.contextWindow !== undefined
        ? { contextWindow: deployment.descriptor.limits.contextWindow }
        : {}),
      metadata: {
        ...(deployment.model ? { model: deployment.model } : {}),
        ...(deployment.descriptor ? { descriptor: deployment.descriptor } : {}),
      }
    }));
  }
}

function parseDeploymentInfos(deployments: Array<Record<string, unknown>>): AzureOpenAIDeploymentInfo[] {
  return deployments
    .map((deployment): AzureOpenAIDeploymentInfo | null => {
      const id = String(deployment.id || deployment.name || deployment.model || '').trim();
      if (!id) {
        return null;
      }

      const name = String(deployment.name || deployment.id || id).trim();
      const model = typeof deployment.model === 'string' && deployment.model.trim()
        ? deployment.model.trim()
        : undefined;
      const description = model ? `Model: ${model}` : undefined;
      const descriptor = extractAzureDeploymentDescriptor(deployment);

      return {
        id,
        name,
        description,
        model,
        ...(descriptor ? { descriptor } : {}),
      };
    })
    .filter((deployment): deployment is AzureOpenAIDeploymentInfo => deployment !== null)
    .sort((a, b) => a.name.localeCompare(b.name));
}

ProviderRegistry.registerModelProxy('azure-openai', new AzureOpenAIModelProxy(''));
