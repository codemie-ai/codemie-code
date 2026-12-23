/**
 * Dynamic model list fetcher for OpenCode / CodeMie-Code
 *
 * Every time the agent starts, this module fetches the live model catalogue
 * from the CodeMie API (/v1/llm_models?include_all=true) and converts it to
 * the OpenCodeModelConfig format used throughout the plugin layer.
 *
 * Authentication priority (first available wins):
 *   1. JWT Bearer token (env.CODEMIE_JWT_TOKEN)
 *   2. SSO stored credentials (looked up by env.CODEMIE_URL)
 *
 * On any error (network, auth, parse) the module silently falls back to the
 * static OPENCODE_MODEL_CONFIGS so agent startup is never blocked.
 */

import type { LlmModel } from '../../../providers/plugins/sso/sso.http-client.js';
import { isRouterModel } from '../../../providers/plugins/sso/sso.http-client.js';
import { fetchCodeMieCatalogForEnv } from '../../../providers/plugins/sso/sso.catalog.js';
import type { OpenCodeModelConfig } from './opencode-model-configs.js';
import { getModelConfig, OPENCODE_MODEL_CONFIGS } from './opencode-model-configs.js';
import { logger } from '../../../utils/logger.js';
import { isResponsesApiModel } from '../../../utils/responses-api-models.js';
import { fetchAzureDeploymentModels, type AzureConnectionConfig } from '@/providers/plugins/azure-openai/azure-deployment-catalog.js';
import {
  getAzureDeploymentWirePreference,
  type AzureDeploymentDescriptor,
} from '@/providers/plugins/azure-openai/azure-deployment-descriptor.js';
import { resolveAzureMaxOutputTokens } from '@/providers/plugins/azure-openai/azure-output-limits.js';

// ── Family detection ─────────────────────────────────────────────────────────

function detectFamily(id: string): string {
  if (id.startsWith('claude')) return 'claude-4';
  if (id.startsWith('gemini')) return 'gemini-2';
  if (id.startsWith('gpt-4')) return 'gpt-4';
  if (id.startsWith('gpt-5') || /gpt-5[.-]6/.test(id)) return 'gpt-5';
  if (/gpt-6(?!\d)/.test(id)) return 'gpt-6';
  if (/^o[134]-/.test(id) || id === 'o1') return 'openai-reasoning';
  if (id.startsWith('qwen')) return 'qwen3';
  if (id.startsWith('deepseek')) return 'deepseek';
  if (id.startsWith('moonshotai') || id.startsWith('kimi')) return 'kimi';
  return id.split('-')[0] || id;
}

// ── Token-limit heuristics ───────────────────────────────────────────────────
//
// The /v1/llm_models endpoint does not include context/output token limits.
// We derive reasonable defaults from the model family.

function detectLimits(id: string, family: string): { context: number; output: number } {
  if (family === 'claude-4' || id.startsWith('claude')) return { context: 200000, output: 64000 };
  if (family === 'gemini-2' || id.startsWith('gemini')) return { context: 1048576, output: 65536 };
  if (id.startsWith('gpt-4.1')) return { context: 1048576, output: 32768 };
  if (id.startsWith('gpt-4o')) return { context: 128000, output: 16384 };
  if (id.startsWith('gpt-5.5') || id.startsWith('gpt-5-5')) return { context: 1050000, output: 128000 }; // Azure-published window for gpt-5.5
  if (/gpt-5[.-]6/.test(id)) return { context: 1050000, output: 128000 }; // Azure-published window for gpt-5.6
  if (/gpt-6(?!\d)/.test(id)) return { context: 1050000, output: 128000 }; // Vendor-published window for gpt-6 (1,050,000 context, 128k output; covers 6.1-sol, future 6.2+)
  if (id.startsWith('gpt-5')) return { context: 400000, output: 128000 };
  if (/^o[134]-/.test(id) || id === 'o1') return { context: 200000, output: 100000 };
  if (id.startsWith('qwen') || id.startsWith('moonshotai') || id.startsWith('kimi')) return { context: 262144, output: 131072 };
  if (id.startsWith('deepseek')) return { context: 65536, output: 65536 };
  return { context: 128000, output: 4096 };
}

// OpenCode lists a provider's models sorted by name and ignores config order. "(default) " and
// "(router) " both start with "(", which sorts before letters and digits, and "d" < "r", so within
// a provider the session's starting model leads, then the routers, then everything else.
const SELECTED_NAME_PREFIX = '(default) ';
const ROUTER_NAME_PREFIX = '(router) ';

// ── Conversion ───────────────────────────────────────────────────────────────

/**
 * Convert a raw /v1/llm_models entry to an OpenCodeModelConfig.
 *
 * Cost conversion: API uses $/token; OpenCode uses $/million tokens.
 *   e.g. 0.000003 $/token → 3.0 $/M tokens
 */
export function convertApiModelToOpenCodeConfig(model: LlmModel, isSelected = false): OpenCodeModelConfig {
  const id = model.deployment_name || model.base_name;
  const baseName = model.label || id;
  const name = `${isSelected ? SELECTED_NAME_PREFIX : ''}${isRouterModel(model) ? ROUTER_NAME_PREFIX : ''}${baseName}`;
  const family = detectFamily(id);
  const limit = detectLimits(id, family);
  const responsesApi = isResponsesApiModel(id);

  const toPerMillion = (v: number | undefined) => (v ?? 0) * 1_000_000;

  const costInput = toPerMillion(model.cost?.input);
  const costOutput = toPerMillion(model.cost?.output);
  const cacheRead = model.cost?.cache_read_input_token_cost != null
    ? toPerMillion(model.cost.cache_read_input_token_cost)
    : undefined;

  const today = new Date().toISOString().split('T')[0];

  return {
    id,
    name,
    displayName: baseName,
    family,
    tool_call: model.features?.tools ?? true,
    reasoning: true,
    attachment: model.multimodal ?? false,
    temperature: model.features?.temperature ?? true,
    structured_output: model.features?.tools ? true : undefined,
    ...(responsesApi && { use_responses_api: true }),
    modalities: {
      input: model.multimodal ? ['text', 'image'] : ['text'],
      output: ['text'],
    },
    knowledge: today,
    release_date: today,
    last_updated: today,
    open_weights: false,
    cost: {
      input: costInput,
      output: costOutput,
      ...(cacheRead != null ? { cache_read: cacheRead } : {}),
    },
    limit,
  };
}

// ── Main export ──────────────────────────────────────────────────────────────

/**
 * Fetch the live model catalogue from the CodeMie API and convert it to
 * OpenCodeModelConfig format.
 *
 * @param baseUrl - CODEMIE_BASE_URL (authenticated proxy endpoint, used for JWT auth only)
 * @param env     - Agent environment. CODEMIE_JWT_TOKEN (Bearer, preferred) is read from it;
 *                  otherwise SSO credentials are looked up from the profile baseUrl in
 *                  CODEMIE_PROFILE_CONFIG, falling back to CODEMIE_URL.
 * @param selectedModelId - the session's starting model; it is listed first within its provider
 * @returns Map of modelId → OpenCodeModelConfig (dynamic) or OPENCODE_MODEL_CONFIGS (fallback)
 */
export async function fetchDynamicModelConfigs(
  baseUrl: string,
  env: NodeJS.ProcessEnv,
  selectedModelId?: string,
): Promise<Record<string, OpenCodeModelConfig>> {
  try {
    const rawModels = await fetchCodeMieCatalogForEnv(env, {
      logPrefix: '[dynamic-models]',
      jwtBaseUrl: baseUrl,
      requireCredentials: false,
    });
    if (!rawModels) {
      logger.debug('[dynamic-models] No SSO credentials found, using static model configs');
      return OPENCODE_MODEL_CONFIGS;
    }

    const result: Record<string, OpenCodeModelConfig> = {};
    for (const model of rawModels) {
      if (!model.enabled) continue;
      const config = convertApiModelToOpenCodeConfig(
        model,
        selectedModelId !== undefined && (model.deployment_name || model.base_name) === selectedModelId,
      );
      result[config.id] = config;
    }

    if (Object.keys(result).length === 0) {
      logger.debug('[dynamic-models] API returned no enabled models, using static model configs');
      return OPENCODE_MODEL_CONFIGS;
    }

    logger.debug(`[dynamic-models] Loaded ${Object.keys(result).length} models from API`);
    return result;
  } catch (error) {
    logger.debug('[dynamic-models] Failed to fetch dynamic models, falling back to static model configs', {
      error: error instanceof Error ? error.message : String(error),
    });
    return OPENCODE_MODEL_CONFIGS;
  }
}

export function stripAzureVendorPrefix(id: string): string {
  // Gateway ids may carry vendor segments ("anthropic.claude-...", "global.anthropic.claude-...", "zai.glm-4.7-flash").
  // Only a segment that is followed by a letter is a prefix: "gpt-4.1" and "gpt-5.6-luna" keep their version dots.
  return id.replace(/^(?:[a-z0-9_-]+\.)+(?=[a-z])/i, '');
}

export async function fetchAzureOpenCodeModelConfigs(
  connection: AzureConnectionConfig,
  selectedModel: string,
): Promise<Record<string, OpenCodeModelConfig>> {
  const deployments = await fetchAzureDeploymentModels(connection, selectedModel);
  return Object.fromEntries(deployments.map(deployment => {
    const modelHint = stripAzureVendorPrefix(typeof deployment.metadata?.model === 'string'
      ? deployment.metadata.model
      : deployment.id);
    const descriptor = deployment.metadata?.descriptor && typeof deployment.metadata.descriptor === 'object'
      && !Array.isArray(deployment.metadata.descriptor)
      ? deployment.metadata.descriptor as AzureDeploymentDescriptor
      : undefined;
    const { use_responses_api: _responses, ...base } = getModelConfig(modelHint);
    const wirePreference = getAzureDeploymentWirePreference(descriptor);
    const output = resolveAzureMaxOutputTokens(base.limit?.output, deployment.id, descriptor);
    const published = descriptor?.inputModalities;
    const acceptsImage = published ? published.includes('image') : undefined;
    return [deployment.id, {
      ...base,
      ...(acceptsImage === undefined ? {} : {
        attachment: acceptsImage,
        modalities: { input: acceptsImage ? ['text', 'image'] : ['text'], output: ['text'] },
      }),
      limit: { ...base.limit, context: base.limit?.context ?? 128000, output },
      id: deployment.id,
      name: deployment.name || deployment.id,
      displayName: deployment.name || deployment.id,
      ...(wirePreference === 'responses' ? { use_responses_api: true } : {}),
    }];
  }));
}
