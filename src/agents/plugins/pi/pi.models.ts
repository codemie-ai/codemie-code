import { mkdir, writeFile } from 'fs/promises';
import type { LlmModel } from '../../../providers/plugins/sso/sso.http-client.js';
import { fetchCodeMieCatalogForEnv } from '../../../providers/plugins/sso/sso.catalog.js';
import { ConfigurationError } from '../../../utils/errors.js';
import { logger } from '../../../utils/logger.js';
import type { ModelPrice } from '../../../utils/pricing.js';
import { lookupPrice } from '../../../utils/pricing.js';
import { getPiAgentDir, getPiModelsPath } from './pi.paths.js';
import {
  fetchAzureDeploymentModels,
  getAzureConnectionConfig,
} from '@/providers/plugins/azure-openai/azure-deployment-catalog.js';
import {
  getAzureDeploymentWirePreference,
  type AzureDeploymentDescriptor,
} from '@/providers/plugins/azure-openai/azure-deployment-descriptor.js';
import { resolveAzureMaxOutputTokens } from '@/providers/plugins/azure-openai/azure-output-limits.js';

export interface PiModelClassification {
  provider: 'codemie-proxy' | 'codemie-anthropic';
  api?: 'openai-responses';
}

const RESPONSES_API_PATTERNS: RegExp[] = [
  /^gpt-5-2-/,
  /^gpt-5\.2-/,
  /^gpt-5-1-codex/,
  /^gpt-5\.1-codex/,
  /^gpt-5-3-codex/,
  /^gpt-5\.3-codex/,
  /^gpt-5\.4-/,
  /^gpt-5-4-/,
  /^gpt-5\.5-/,
  /^gpt-5-5-/,
  /gpt-5[.-]6/,
  // gpt-6-*/gpt-6.* (e.g. gpt-6-luna, gpt-6.1-sol, openai.gpt-6-luna, bare openai.gpt-6).
  // (?!\d) keeps gpt-60-style ids out while staying ready for 6.2+.
  /gpt-6(?!\d)/,
];

export function classifyPiModel(modelId: string): PiModelClassification {
  if (modelId.startsWith('claude')) {
    return { provider: 'codemie-anthropic' };
  }
  if (RESPONSES_API_PATTERNS.some(pattern => pattern.test(modelId))) {
    return { provider: 'codemie-proxy', api: 'openai-responses' };
  }
  return { provider: 'codemie-proxy' };
}

/**
 * Pi's per-model rates, in USD per 1,000,000 tokens.
 *
 * All four are required together: Pi's schema declares the `cost` block itself optional but
 * every rate inside it mandatory, and one missing rate rejects the whole `models.json` rather
 * than the single entry. Pi has no rate for 1h cache writes — it bills those as `input * 2`.
 */
export interface PiModelCost {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

export interface PiModelEntry {
  id: string;
  name: string;
  api?: 'openai-responses';
  reasoning?: boolean;
  thinkingLevelMap?: Record<string, string | null>;
  input: ('text' | 'image')[];
  contextWindow: number;
  maxTokens: number;
  compat?: Record<string, unknown>;
  cost?: PiModelCost;
}

function detectLimits(id: string): { contextWindow: number; maxTokens: number } {
  if (id.startsWith('claude')) return { contextWindow: 200000, maxTokens: 64000 };
  if (id.startsWith('gemini')) return { contextWindow: 1048576, maxTokens: 65536 };
  if (id.startsWith('gpt-4.1')) return { contextWindow: 1048576, maxTokens: 32768 };
  if (/^gpt-5\.5-/.test(id) || /^gpt-5-5-/.test(id)) return { contextWindow: 1050000, maxTokens: 128000 };
  if (/gpt-5[.-]6/.test(id)) return { contextWindow: 1050000, maxTokens: 128000 };
  if (/gpt-6(?!\d)/.test(id)) return { contextWindow: 1050000, maxTokens: 128000 };
  if (id.startsWith('gpt-5')) return { contextWindow: 400000, maxTokens: 128000 };
  if (/^o[134]-/.test(id) || id === 'o1') return { contextWindow: 200000, maxTokens: 100000 };
  if (id.startsWith('qwen') || id.startsWith('moonshotai') || id.startsWith('kimi')) {
    return { contextWindow: 262144, maxTokens: 131072 };
  }
  if (id.startsWith('deepseek')) return { contextWindow: 65536, maxTokens: 65536 };
  return { contextWindow: 128000, maxTokens: 4096 };
}

/**
 * The catalog's own window (LiteLLM `max_input_tokens`) wins over the `detectLimits` guess, which
 * stays the fallback for models the catalog does not size. Screened because it arrives from
 * `JSON.parse`: Pi rejects a non-positive window, and one bad value voids the whole `models.json`.
 */
function catalogContextWindow(maxInputTokens: unknown, fallback: number): number {
  return typeof maxInputTokens === 'number' && Number.isSafeInteger(maxInputTokens) && maxInputTokens > 0
    ? maxInputTokens
    : fallback;
}

function defaultThinkingLevelMap(): Record<string, string | null> {
  return {
    off: null,
    minimal: 'minimal',
    low: 'low',
    medium: 'medium',
    high: 'high',
    xhigh: 'high',
    max: 'high',
  };
}

function isReasoningModel(id: string): boolean {
  return (
    id.startsWith('claude') ||
    id.startsWith('gemini') ||
    id.startsWith('gpt-5') ||
    /gpt-5[.-]6/.test(id) ||
    /gpt-6(?!\d)/.test(id) ||
    /^o[134]-/.test(id) ||
    id === 'o1' ||
    id.startsWith('deepseek') ||
    id.startsWith('moonshotai') ||
    id.startsWith('kimi')
  );
}

/**
 * A rate we can hand to Pi. `LlmModel.cost` is typed `number`, but it arrives from
 * `JSON.parse` of an HTTP response, so the type is a claim rather than a guarantee: a string,
 * `NaN` or `Infinity` would serialize into `models.json` as a non-number and cost Pi the entire
 * file, not just this model. A negative rate has no meaning here and would flip the sign of a
 * real estimate, so it falls back too.
 *
 * Screening the payload is not enough on its own: `1e308` passes every check here and still
 * overflows to `Infinity` once scaled to per-million, so the product is checked as well.
 */
function isValidRate(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

/** CodeMie reports cost per token; Pi expects it per million. */
function toPerMillion(value: number): number {
  return value * 1_000_000;
}

/**
 * One rate, resolved per field the way Pi resolves its own `modelOverrides`: the live API value
 * wins, then the vendored price table, then zero. An explicit `0` from the API is a price, not a
 * gap, so it too suppresses the table for that field.
 */
function resolveRate(apiPerToken: unknown, vendoredPerMillion: number | undefined): number {
  if (isValidRate(apiPerToken)) {
    const perMillion = toPerMillion(apiPerToken);
    if (isValidRate(perMillion)) {
      return perMillion;
    }
  }
  if (isValidRate(vendoredPerMillion)) {
    return vendoredPerMillion;
  }
  return 0;
}

/**
 * An unreadable price table is process-wide and permanent — `lookupPrice` memoizes only on
 * success, so it throws again for every one of the ~44 models in the list. Worth exactly one log
 * line, hence the latch.
 */
let priceTableFailureLogged = false;

/**
 * A price table we cannot read is a cost-reporting problem, not a reason to refuse to launch the
 * agent. `lookupPrice` reads a vendored JSON asset on first call, and this runs inside the
 * plugin's `beforeRun`, which nothing guards — an unreadable asset would otherwise abort the
 * user's whole session over missing metrics.
 *
 * The failure still has to be recorded: every rate falls to zero, the block is omitted, and Pi
 * reports the same `$0` as a genuinely free model, so nothing downstream can tell the two apart.
 * `warn` because it always reaches the log file (`debug` is a complete no-op without
 * `CODEMIE_DEBUG`), and because it is the level this module already uses one function below for
 * the larger degradation of losing the live model list.
 */
function vendoredPrice(id: string): ModelPrice | null {
  try {
    return lookupPrice(id);
  } catch (error) {
    if (!priceTableFailureLogged) {
      priceTableFailureLogged = true;
      const message = error instanceof Error ? error.message : String(error);
      logger.warn(
        `[pi-models] Model price table unavailable; models the CodeMie API does not price will be reported to Pi as free: ${message}`,
      );
    }
    return null;
  }
}

/**
 * Build the `cost` block, or return `undefined` when no source prices this model.
 *
 * Omitting is what Pi already does with an entry that has no `cost` — it defaults every rate to
 * zero — so an unpriced model behaves exactly as it did before this block existed. Emitting
 * explicit zeros instead would assert "this model is free", which is a different claim from
 * "we have no price for it".
 */
function resolveModelCost(model: LlmModel, id: string): PiModelCost | undefined {
  const vendored = vendoredPrice(id);
  const cost: PiModelCost = {
    input: resolveRate(model.cost?.input, vendored?.input),
    output: resolveRate(model.cost?.output, vendored?.output),
    cacheRead: resolveRate(model.cost?.cache_read_input_token_cost, vendored?.cacheRead),
    cacheWrite: resolveRate(model.cost?.cache_creation_input_token_cost, vendored?.cacheCreation),
  };

  const unpriced = cost.input === 0 && cost.output === 0 && cost.cacheRead === 0 && cost.cacheWrite === 0;
  return unpriced ? undefined : cost;
}

export function convertLlmModelToPiEntry(
  model: LlmModel,
  modelHint?: string,
  forceChat = false,
): PiModelEntry {
  const id = model.deployment_name || model.base_name || model.label;
  const capabilityId = modelHint?.trim() || id;
  const limits = detectLimits(capabilityId);

  const entry: PiModelEntry = {
    id,
    name: model.label || id,
    input: model.multimodal ? ['text', 'image'] : ['text'],
    contextWindow: catalogContextWindow(model.max_input_tokens, limits.contextWindow),
    maxTokens: limits.maxTokens,
  };

  const classification = forceChat
    ? { provider: 'codemie-proxy' as const }
    : classifyPiModel(capabilityId);
  if (classification.api) {
    entry.api = classification.api;
  }

  if (isReasoningModel(capabilityId)) {
    entry.reasoning = true;
    entry.thinkingLevelMap = defaultThinkingLevelMap();
  }

  if (
    capabilityId.startsWith('claude-sonnet-4-6') ||
    capabilityId.startsWith('claude-sonnet-5') ||
    /^claude-opus-4-[6-8]/.test(capabilityId) ||
    capabilityId.startsWith('claude-opus-5') ||
    capabilityId.startsWith('claude-haiku-5')
  ) {
    entry.compat = { forceAdaptiveThinking: true };
  }

  const cost = resolveModelCost(model, id);
  if (cost) {
    entry.cost = cost;
  }

  return entry;
}

// Pi validates provider `compat` against a strict schema; an unknown `thinkingFormat` literal makes Pi drop the whole file.
interface PiModelsConfig {
  providers: Record<string, {
    baseUrl: string;
    api: string;
    apiKey: string;
    authHeader?: boolean;
    compat?: Record<string, unknown>;
    models: PiModelEntry[];
  }>;
}

async function fetchCodeMieModels(env: NodeJS.ProcessEnv): Promise<LlmModel[]> {
  const models = await fetchCodeMieCatalogForEnv(env, { logPrefix: '[pi-models]' });
  if (!models) {
    throw new Error('No CodeMie authentication available. Run codemie setup or set CODEMIE_JWT_TOKEN.');
  }
  return models;
}

function buildModelsConfig(
  entries: PiModelEntry[],
  baseUrl: string,
  apiKey: string,
  forceProxy = false,
): PiModelsConfig {
  const proxyModels: PiModelEntry[] = [];
  const anthropicModels: PiModelEntry[] = [];

  for (const entry of entries) {
    const classification = forceProxy
      ? { provider: 'codemie-proxy' as const }
      : classifyPiModel(entry.id);
    if (classification.provider === 'codemie-anthropic') {
      anthropicModels.push(entry);
    } else {
      proxyModels.push(entry);
    }
  }

  const providers: PiModelsConfig['providers'] = {};

  if (proxyModels.length > 0) {
    providers['codemie-proxy'] = {
      baseUrl: `${baseUrl.replace(/\/$/, '')}/v1`,
      api: 'openai-completions',
      apiKey,
      compat: {
        supportsReasoningEffort: true,
      },
      models: proxyModels,
    };
  }

  if (anthropicModels.length > 0) {
    providers['codemie-anthropic'] = {
      baseUrl: baseUrl.replace(/\/$/, ''),
      api: 'anthropic-messages',
      apiKey,
      authHeader: true,
      compat: {
        supportsReasoningEffort: true,
      },
      models: anthropicModels,
    };
  }

  return { providers };
}

function createSyntheticLlmModel(modelId: string): LlmModel {
  return {
    base_name: modelId,
    deployment_name: modelId,
    label: modelId,
    enabled: true,
    multimodal: false,
    features: {},
  };
}

/**
 * Build Pi's models.json for an Ollama profile.
 *
 * Registers an `ollama` provider speaking OpenAI-compatible chat completions
 * against the configured base URL (local daemon or ollama.com directly).
 * Models come from the merged local + cloud listing; for local daemons the
 * cloud catalog ids are mapped to their `-cloud` offload tags so every entry
 * is actually runnable (see toCloudOffloadTag).
 */
async function buildOllamaModelsConfig(env: NodeJS.ProcessEnv): Promise<PiModelsConfig> {
  const { OllamaModelProxy, toCloudOffloadTag } = await import('../../../providers/plugins/ollama/ollama.models.js');

  const rawBaseUrl = env.CODEMIE_BASE_URL || 'http://localhost:11434/v1';
  const baseUrl = rawBaseUrl.endsWith('/v1') ? rawBaseUrl : `${rawBaseUrl.replace(/\/$/, '')}/v1`;
  // Local daemons ignore the key but Pi requires one; a real ollama.com API
  // key is passed through when configured.
  const apiKey = env.CODEMIE_API_KEY && env.CODEMIE_API_KEY !== 'not-required'
    ? env.CODEMIE_API_KEY
    : 'ollama';
  const isCloudHost = rawBaseUrl.includes('ollama.com');

  let ids: string[] = [];
  try {
    const proxy = new OllamaModelProxy(baseUrl.replace(/\/v1\/?$/, ''), env.CODEMIE_API_KEY);
    const models = await proxy.fetchModels({
      provider: 'ollama',
      baseUrl,
      apiKey: env.CODEMIE_API_KEY || '',
      model: 'temp',
      timeout: 300,
    });
    ids = models.map(m =>
      !isCloudHost && m.metadata?.origin === 'cloud' ? toCloudOffloadTag(m.id) : m.id
    );
  } catch (error) {
    logger.warn(`[pi-models] Failed to list Ollama models, using configured model only: ${error instanceof Error ? error.message : error}`);
  }

  if (env.CODEMIE_MODEL && !ids.includes(env.CODEMIE_MODEL)) {
    ids.unshift(env.CODEMIE_MODEL);
  }

  if (ids.length === 0) {
    throw new Error('No model configured for codemie-pi and Ollama is unreachable.');
  }

  return {
    providers: {
      ollama: {
        baseUrl,
        api: 'openai-completions',
        apiKey,
        compat: {
          supportsReasoningEffort: true,
        },
        models: ids.map(id => convertLlmModelToPiEntry(createSyntheticLlmModel(id))),
      },
    },
  };
}

function buildStaticFallbackModel(modelId: string, baseUrl: string, apiKey: string): PiModelsConfig {
  const entry = convertLlmModelToPiEntry(createSyntheticLlmModel(modelId));
  return buildModelsConfig([entry], baseUrl, apiKey);
}

export async function fetchAndBuildPiModels(
  env: NodeJS.ProcessEnv,
  cwd: string = process.cwd(),
): Promise<void> {
  const agentDir = getPiAgentDir(cwd);
  await mkdir(agentDir, { recursive: true });

  // Ollama profiles have no CodeMie backend - build the model list from the
  // Ollama daemon / ollama.com directly.
  if (env.CODEMIE_PROVIDER === 'ollama') {
    const config = await buildOllamaModelsConfig(env);
    await writeFile(getPiModelsPath(cwd), JSON.stringify(config, null, 2), 'utf-8');
    return;
  }

  if (env.CODEMIE_PROVIDER === 'azure-openai') {
    const selectedModel = env.CODEMIE_MODEL;
    if (!selectedModel) {
      throw new ConfigurationError('No Azure OpenAI deployment configured for codemie-pi. Run codemie setup to select a deployment.');
    }

    const deployments = await fetchAzureDeploymentModels(
      getAzureConnectionConfig(env),
      selectedModel,
    );
    const entries = deployments.map(deployment => {
      const synthetic = createSyntheticLlmModel(deployment.id);
      synthetic.label = deployment.name || deployment.id;
      const modelHint = typeof deployment.metadata?.model === 'string'
        ? deployment.metadata.model
        : undefined;
      const entry = convertLlmModelToPiEntry(synthetic, modelHint, true);
      const descriptor = deployment.metadata?.descriptor && typeof deployment.metadata.descriptor === 'object'
        && !Array.isArray(deployment.metadata.descriptor)
        ? deployment.metadata.descriptor as AzureDeploymentDescriptor
        : undefined;
      if (getAzureDeploymentWirePreference(descriptor) === 'responses') {
        entry.api = 'openai-responses';
      }
      entry.maxTokens = resolveAzureMaxOutputTokens(entry.maxTokens, deployment.id, descriptor);
      // the synthetic model is never multimodal: take the gateway-published attachment types instead
      if (descriptor?.inputModalities) {
        entry.input = descriptor.inputModalities.includes('image') ? ['text', 'image'] : ['text'];
      }
      return entry;
    });
    const baseUrl = env.CODEMIE_BASE_URL || 'http://127.0.0.1';
    const apiKey = 'proxy-handled';
    const config = buildModelsConfig(entries, baseUrl, apiKey, true);
    delete config.providers['codemie-proxy'].compat?.thinkingFormat;
    await writeFile(getPiModelsPath(cwd), JSON.stringify(config, null, 2), 'utf-8');
    return;
  }

  const baseUrl = env.CODEMIE_BASE_URL || '';
  const apiKey = env.CODEMIE_API_KEY || 'proxy-handled';

  let entries: PiModelEntry[] = [];
  try {
    const rawModels = await fetchCodeMieModels(env);
    entries = rawModels
      .filter(model => model.enabled)
      .map(model => convertLlmModelToPiEntry(model));
    logger.debug(`[pi-models] Loaded ${entries.length} models from CodeMie API`);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    logger.warn(`[pi-models] Failed to fetch live models, falling back to static model: ${message}`);
    const configuredModel = env.CODEMIE_MODEL;
    if (!configuredModel) {
      throw new Error('No CodeMie model configured and live model fetch failed.');
    }
    const fallback = buildStaticFallbackModel(configuredModel, baseUrl, apiKey);
    await writeFile(getPiModelsPath(cwd), JSON.stringify(fallback, null, 2), 'utf-8');
    return;
  }

  if (entries.length === 0) {
    throw new Error('CodeMie returned no enabled models for codemie-pi.');
  }

  const config = buildModelsConfig(entries, baseUrl, apiKey);
  await writeFile(getPiModelsPath(cwd), JSON.stringify(config, null, 2), 'utf-8');
}
