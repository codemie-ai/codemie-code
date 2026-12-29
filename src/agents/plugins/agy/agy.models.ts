/**
 * Model list for Antigravity CLI's enterprise gateway mode.
 *
 * agy reads `AGY_LLM_GATEWAY_MODELS` instead of discovering models from the gateway,
 * and the first entry is its default model in both the CLI and ACP modes (`agy acp`
 * has no --model flag). The profile model therefore goes first; the rest of the
 * CodeMie catalog follows so it stays selectable inside agy. Gemini 4 models are listed
 * once per thinking level, so their effort is adjustable (see agy.model-variants.ts).
 */

import type { LlmModel } from '../../../providers/plugins/sso/sso.http-client.js';
import { fetchCodeMieCatalogForEnv } from '../../../providers/plugins/sso/sso.catalog.js';
import { fetchAzureDeploymentModels, getAzureConnectionConfig } from '@/providers/plugins/azure-openai/azure-deployment-catalog.js';
import { getErrorMessage } from '../../../utils/errors.js';
import { logger } from '../../../utils/logger.js';
import { sanitizeLogArgs } from '../../../utils/security.js';
import { withGeminiEffortVariants } from './agy.model-variants.js';

const LOG_PREFIX = '[agy-models]';

function getModelId(model: LlmModel): string | undefined {
  const candidates = [model.deployment_name, model.base_name, model.label].filter(Boolean);
  // Prefer an API identifier without whitespace (labels can be "Gemini 3.1 Pro").
  return candidates.find((candidate) => !/\s/.test(candidate)) ?? candidates[0];
}

/** Ids of the enabled models in a raw catalog, in catalog order. */
export function getAgyModelIds(models: LlmModel[]): string[] {
  return models
    .filter((model) => model.enabled !== false)
    .map(getModelId)
    .filter((id): id is string => Boolean(id));
}

/** Best effort: an unreachable catalog only narrows the list to the profile model. */
async function fetchCatalogModelIds(env: NodeJS.ProcessEnv): Promise<string[]> {
  if (env.CODEMIE_PROVIDER === 'azure-openai') {
    // No CodeMie backend: the gateway's own deployment list is the catalog.
    const deployments = await fetchAzureDeploymentModels(
      getAzureConnectionConfig(env),
      env.CODEMIE_MODEL ?? '',
    );
    return deployments.map((deployment) => deployment.id).filter(Boolean);
  }

  try {
    const models = await fetchCodeMieCatalogForEnv(env, { logPrefix: LOG_PREFIX, requireCredentials: false });
    return models ? getAgyModelIds(models) : [];
  } catch (error) {
    logger.debug(
      `${LOG_PREFIX} Model list fetch failed; offering the profile model only`,
      ...sanitizeLogArgs({ error: getErrorMessage(error) }),
    );
    return [];
  }
}

/**
 * The value of `AGY_LLM_GATEWAY_MODELS`: `CODEMIE_MODEL` first, then the other enabled
 * catalog models, without duplicates, each Gemini 4 model as its thinking-level variants.
 */
export async function resolveAgyGatewayModels(env: NodeJS.ProcessEnv): Promise<string[]> {
  const catalogIds = await fetchCatalogModelIds(env);
  const ordered = env.CODEMIE_MODEL ? [env.CODEMIE_MODEL, ...catalogIds] : catalogIds;
  return withGeminiEffortVariants([...new Set(ordered)]);
}
