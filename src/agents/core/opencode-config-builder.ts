/**
 * One builder for the OpenCode config that opencode, opencode-acp and codemie-code hand to the
 * child process (EPMCDME-16953). Each agent supplies a profile; where the agents differ, the
 * difference lives in the profile as data or as a named hook, tagged in `divergences`.
 *
 * Depth (`experimental.subagent_depth`) is not decided here: the finished config goes to
 * applyOpenCodeSessionConfig, the single owner of it. This module imports nothing from
 * `agents/plugins/`; the agents pass in what they own (model catalogue, plugin URLs, hooks).
 */
import { applyOpenCodeSessionConfig } from './opencode-session-config.js';
import { logger } from '../../utils/logger.js';
import type { AgentConfig } from './types.js';

/** What the OpenCode model catalogue entry must carry for the builder. */
export interface BuilderModelConfig {
  id: string;
  providerOptions?: { headers?: Record<string, string>; timeout?: number };
}

export interface ModelCatalogue {
  modelConfig: BuilderModelConfig;
  chatModels: Record<string, unknown>;
  responsesApiModels: Record<string, unknown>;
}

/** Everything resolved from the environment before the config object is assembled. */
export interface BuildContext {
  env: NodeJS.ProcessEnv;
  agentTag: string;
  baseUrl: string;
  provider: string | undefined;
  isBedrock: boolean;
  isLiteLLM: boolean;
  modelConfig: BuilderModelConfig;
  /** Model id as OpenCode names it (Bedrock ids are converted). */
  modelId: string;
  chatModels: Record<string, unknown>;
  responsesApiModels: Record<string, unknown>;
  /** CodeMie proxy URL for the chat provider block, or undefined for ollama, bedrock (and litellm where the agent has its own block). */
  proxyBaseUrl: string | undefined;
  /** Base URL of the Responses API provider block, or undefined for none. */
  responsesBaseUrl: string | undefined;
  timeout: number;
}

/** Follow-up ticket that owns the unexplained divergences. Replace once it is filed. */
export const DIVERGENCE_FOLLOW_UP = 'TBD';

export interface Divergence {
  aspect: string;
  kind: 'intentional' | 'unexplained';
  /** Where the agents differ, one line. */
  note: string;
  /** Present on `unexplained` entries. */
  followUp?: string;
}

export interface OpenCodeConfigProfile {
  /** Tags logs and the temp config file, and is the agent applyOpenCodeSessionConfig reports for. */
  agentTag: 'opencode' | 'codemie-code';
  enabledProviders: string[];
  chatProviderId: string;
  responsesProvider: {
    id: string;
    /** Only set where the provider id is not one OpenCode already knows. */
    npm?: string;
    /** Restrict the provider to the CodeMie Responses API models. */
    whitelist: boolean;
    /** Base URL of the block; the default is the CodeMie proxy URL. */
    baseUrl?: (ctx: BuildContext) => string | undefined;
  };
  /** The agent has a `litellm` provider block (and so does not route litellm through the proxy). */
  litellmBlock: boolean;
  /** The model catalogue for the selected model; the agent owns the fetch and its static fallback. */
  loadModels(baseUrl: string, env: NodeJS.ProcessEnv, selectedModel: string): Promise<ModelCatalogue>;
  bedrockModelId(modelId: string, region: string | undefined): string;
  /** The provider id the default model starts on. */
  activeProvider(ctx: BuildContext): string;
  /** Plugin URLs injected into the config, in order. */
  plugins(): string[];
  /** Env work that runs before the base-URL check (and so also when the early returns fire). */
  beforeBaseUrlCheck(env: NodeJS.ProcessEnv): Promise<void>;
  /** Runs once the catalogue and provider are resolved, before the config is assembled. */
  onResolved?(ctx: BuildContext): void;
  /** Adjusts the assembled config (model variant, small model). */
  refine?(ctx: BuildContext, config: Record<string, unknown>, activeProvider: string): void;
  /** Env work after the config is final, before it is applied (hooks, data directory). */
  beforeApply?(env: NodeJS.ProcessEnv, config: Record<string, unknown>): Promise<void>;
  divergences: Divergence[];
}

export interface BuilderRunOptions {
  silent: boolean;
}

function ollamaBaseUrlFor(baseUrl: string, provider: string | undefined): string {
  if (provider !== 'ollama') return 'http://localhost:11434/v1';
  return baseUrl.endsWith('/v1') || baseUrl.includes('/v1/') ? baseUrl : `${baseUrl.replace(/\/$/, '')}/v1`;
}

function assembleConfig(profile: OpenCodeConfigProfile, ctx: BuildContext, activeProvider: string): Record<string, unknown> {
  const { env, proxyBaseUrl, responsesBaseUrl, timeout, modelConfig } = ctx;
  const headers = modelConfig.providerOptions?.headers;
  const responses = profile.responsesProvider;
  const hasResponsesApiModels = Object.keys(ctx.responsesApiModels).length > 0;

  return {
    enabled_providers: [...profile.enabledProviders],
    share: 'disabled',
    provider: {
      ...(proxyBaseUrl && {
        [profile.chatProviderId]: {
          npm: '@ai-sdk/openai-compatible',
          name: 'CodeMie SSO',
          options: {
            baseURL: `${proxyBaseUrl}/`,
            apiKey: 'proxy-handled',
            timeout,
            ...(headers && { headers })
          },
          models: ctx.chatModels
        }
      }),
      ...(responsesBaseUrl && hasResponsesApiModels && {
        [responses.id]: {
          ...(responses.npm && { npm: responses.npm }),
          // OpenCode orders provider groups by name; a distinct, longer name keeps this group below
          // the 'CodeMie SSO' group that holds the routers (equal names left the order arbitrary).
          name: 'CodeMie SSO (Responses API)',
          ...(responses.whitelist && { whitelist: Object.keys(ctx.responsesApiModels) }),
          options: {
            baseURL: `${responsesBaseUrl}/`,
            apiKey: 'proxy-handled',
            timeout,
            ...(headers && { headers })
          },
          models: ctx.responsesApiModels
        }
      }),
      ...(profile.litellmBlock && ctx.isLiteLLM && {
        litellm: {
          npm: '@ai-sdk/openai-compatible',
          name: 'LiteLLM',
          options: {
            baseURL: `${ctx.baseUrl.replace(/\/$/, '')}/`,
            apiKey: env.CODEMIE_API_KEY || 'not-required',
            timeout,
          },
          models: ctx.chatModels
        }
      }),
      ollama: {
        npm: '@ai-sdk/openai-compatible',
        name: 'Ollama',
        options: {
          baseURL: `${ollamaBaseUrlFor(ctx.baseUrl, ctx.provider)}/`,
          apiKey: 'ollama',
          timeout,
        }
      }
    },
    model: `${activeProvider}/${ctx.modelId}`
  };
}

/**
 * The shared beforeRun body: agent env work, base-URL gating, model catalogue, provider
 * resolution, config assembly, plugin injection, then applyOpenCodeSessionConfig.
 */
export async function runOpenCodeBeforeRun(
  env: NodeJS.ProcessEnv,
  config: AgentConfig | undefined,
  profile: OpenCodeConfigProfile,
  run: BuilderRunOptions
): Promise<NodeJS.ProcessEnv> {
  await profile.beforeBaseUrlCheck(env);

  const sessionOpts = { agentTag: profile.agentTag, silent: run.silent };
  const provider = env.CODEMIE_PROVIDER;
  const baseUrl = env.CODEMIE_BASE_URL;

  if (!baseUrl) {
    applyOpenCodeSessionConfig(env, undefined, sessionOpts);
    return env;
  }

  if (!baseUrl.startsWith('http://') && !baseUrl.startsWith('https://')) {
    logger.warn(`Invalid CODEMIE_BASE_URL format: ${baseUrl}`, { agent: profile.agentTag });
    applyOpenCodeSessionConfig(env, undefined, sessionOpts);
    return env;
  }

  // Model selection priority: env var > config > default
  const selectedModel = env.CODEMIE_MODEL || config?.model || 'gpt-5-2-2025-12-11';
  const { modelConfig, chatModels, responsesApiModels } = await profile.loadModels(baseUrl, env, selectedModel);

  const isBedrock = provider === 'bedrock';
  const isLiteLLM = provider === 'litellm';
  const proxyBaseUrl = provider !== 'ollama' && !isBedrock && !(profile.litellmBlock && isLiteLLM) ? baseUrl : undefined;

  const ctx: BuildContext = {
    env,
    agentTag: profile.agentTag,
    baseUrl,
    provider,
    isBedrock,
    isLiteLLM,
    modelConfig,
    modelId: isBedrock
      ? profile.bedrockModelId(modelConfig.id, env.AWS_REGION || env.CODEMIE_AWS_REGION)
      : modelConfig.id,
    chatModels,
    responsesApiModels,
    proxyBaseUrl,
    responsesBaseUrl: undefined,
    timeout: modelConfig.providerOptions?.timeout ?? parseInt(env.CODEMIE_TIMEOUT || '600') * 1000,
  };
  ctx.responsesBaseUrl = profile.responsesProvider.baseUrl ? profile.responsesProvider.baseUrl(ctx) : proxyBaseUrl;

  profile.onResolved?.(ctx);

  const activeProvider = profile.activeProvider(ctx);
  const openCodeConfig = assembleConfig(profile, ctx, activeProvider);
  profile.refine?.(ctx, openCodeConfig, activeProvider);

  // The hooks plugin delivers OPENCODE_HOOKS to `codemie hook`; it only matters with a proxy config.
  const plugins = (openCodeConfig.plugin as string[] | undefined) || [];
  openCodeConfig.plugin = plugins;
  for (const url of profile.plugins()) {
    plugins.push(url);
    logger.debug(`[${profile.agentTag}] Injected plugin: ${url}`);
  }

  await profile.beforeApply?.(env, openCodeConfig);

  env.OPENCODE_DISABLE_SHARE = 'true';
  applyOpenCodeSessionConfig(env, openCodeConfig, sessionOpts);
  return env;
}
