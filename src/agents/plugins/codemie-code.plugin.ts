import type { AgentMetadata, AgentConfig } from '../core/types.js';
import { existsSync } from 'fs';
import { logger } from '../../utils/logger.js';
import { getModelConfig, getChatCompletionsModelConfigs, getResponsesApiModelConfigs } from './opencode/opencode-model-configs.js';
import { fetchDynamicModelConfigs } from './opencode/opencode-dynamic-models.js';
import { BaseAgentAdapter } from '../core/BaseAgentAdapter.js';
import { flagValue, hasFlagBeforeSeparator } from '../core/flag-transform.js';
import type { SessionAdapter } from '../core/session/BaseSessionAdapter.js';
import type { BaseExtensionInstaller } from '../core/extension/BaseExtensionInstaller.js';
import { installGlobal, uninstallGlobal, wrapperOwnerFromEnv } from '../../utils/processes.js';
import { OpenCodeSessionAdapter } from './opencode/opencode.session.js';
import type { LocatedRun } from './opencode/opencode.run-session.js';
import { getOpenCodeStorageBase, getOpenCodeConfigBase } from './opencode/opencode.paths.js';
import { resolveCodemieOpenCodeBinary, getPlatformPackage } from './codemie-code-binary.js';
import { getHooksPluginFileUrl, cleanupHooksPlugin } from './codemie-code-hooks/index.js';
import { getReasoningSanitizerPluginUrl, cleanupReasoningSanitizerPlugin } from './reasoning-sanitizer/index.js';
import { resolveCodemieBinary, resolveHookCommand } from '../../utils/hook-command.js';
import type { HookProcessingConfig } from '../../cli/commands/hook.js';
import { toBedrockModelId } from '../../providers/plugins/bedrock/bedrock.utils.js';
import { runOpenCodeBeforeRun, type OpenCodeConfigProfile } from '../core/opencode-config-builder.js';
import { ensureSessionFile } from '../core/session/ensure-session.js';

/**
 * Built-in agent name constant - single source of truth
 */
export const BUILTIN_AGENT_NAME = 'codemie-code';

// Default session-tracking/metrics hooks, using an absolute codemie command so the
// OpenCode hook plugin can invoke it regardless of shell PATH. See EPMCDME-14035.
export function buildDefaultHooks(binary: string): Record<string, unknown[]> {
  const hookCommand = resolveHookCommand('codemie hook', binary);
  return {
    SessionStart: [{ hooks: [{ type: 'command', command: hookCommand, timeout: 5 }] }],
    SessionEnd: [{ hooks: [{ type: 'command', command: hookCommand, timeout: 10 }] }],
  };
}

// Must match the @codemieai/codemie-opencode dependency in package.json.
// A move to an OpenCode 2 base is the trigger to recheck the subagent depth key, the hooks-plugin API,
// the reasoning sanitizer and the storage paths. See EPMCDME-16953 and EPMCDME-15657.
const CODEMIE_CODE_SUPPORTED_VERSION = '0.0.47';

// Rule for any later XDG redirect (e.g. XDG_STATE_HOME): capture the user's value in beforeRun, restore it in enrichArgs.
let capturedUserXdgConfigHome: { value: string | undefined } | undefined;

const OPENCODE_SUBCOMMANDS = ['run', 'chat', 'config', 'init', 'help', 'version'];

/**
 * Map user-facing provider name to OpenCode's internal provider identifier.
 */
function determineActiveProvider(provider: string | undefined): string {
  if (provider === 'ollama') return 'ollama';
  if (provider === 'bedrock') return 'amazon-bedrock';
  if (provider === 'litellm') return 'litellm';
  return 'codemie-proxy';
}

/**
 * Build a hook config object from environment variables.
 * Used by both onSessionStart and onSessionEnd lifecycle hooks.
 */
function buildHookConfig(env: NodeJS.ProcessEnv, sessionId: string): HookProcessingConfig {
  return {
    agentName: env.CODEMIE_AGENT || BUILTIN_AGENT_NAME,
    sessionId,
    provider: env.CODEMIE_PROVIDER,
    apiBaseUrl: env.CODEMIE_BASE_URL,
    ssoUrl: env.CODEMIE_URL,
    syncApiUrl: env.CODEMIE_SYNC_API_URL,
    env,
    version: env.CODEMIE_CLI_VERSION,
    profileName: env.CODEMIE_PROFILE_NAME,
    project: env.CODEMIE_PROJECT,
    model: env.CODEMIE_MODEL,
    clientType: 'codemie-code',
    ...wrapperOwnerFromEnv(env),
  };
}

// Resolve binary at load time, fallback to 'codemie'
const resolvedBinary = resolveCodemieOpenCodeBinary();

/**
 * What codemie-code hands the shared config builder. Where this differs from the opencode
 * profile, `divergences` names it; see docs/AGENTS.md (OpenCode section).
 *
 * Models are split into two groups:
 * - chatModels: routed via codemie-proxy/litellm (Chat Completions API)
 * - responsesApiModels: routed via OpenCode's built-in openai CUSTOM_LOADER (Responses API)
 */
const CODEMIE_CODE_CONFIG_PROFILE: OpenCodeConfigProfile = {
  agentTag: 'codemie-code',
  enabledProviders: ['codemie-proxy', 'openai', 'ollama', 'amazon-bedrock', 'litellm'],
  chatProviderId: 'codemie-proxy',
  // OpenCode's built-in openai CUSTOM_LOADER — uses @ai-sdk/openai sdk.responses()
  // which calls POST /v1/responses instead of /v1/chat/completions.
  // whitelist: suppress the built-in openai model list (GPT-4, GPT-4o, etc.);
  // OpenCode merges user models with models.dev — whitelist restricts to ours only.
  responsesProvider: {
    id: 'openai',
    whitelist: true,
    // Always set regardless of selected model — fixes model-switching bug where switching
    // from a Claude model to a GPT model mid-session would miss the CUSTOM_LOADER.
    baseUrl: (ctx) => ctx.proxyBaseUrl || (ctx.isLiteLLM ? ctx.baseUrl : undefined),
  },
  litellmBlock: true,

  async loadModels(baseUrl, env, selectedModel) {
    // Live model catalogue from the CodeMie API; falls back to the static configs on any error.
    const allModels = await fetchDynamicModelConfigs(baseUrl, env, selectedModel);
    // Dynamic catalogue first, then the static getModelConfig for unknown ids.
    return {
      modelConfig: allModels[selectedModel] ?? getModelConfig(selectedModel),
      chatModels: getChatCompletionsModelConfigs(allModels),
      responsesApiModels: getResponsesApiModelConfigs(allModels),
    };
  },

  bedrockModelId: toBedrockModelId,

  activeProvider: (ctx) => determineActiveProvider(ctx.provider),

  plugins: () => {
    // Always inject plugins (hooks + reasoning sanitizer)
    const hooksPluginUrl = getHooksPluginFileUrl();
    const sanitizerPluginUrl = getReasoningSanitizerPluginUrl();
    return [hooksPluginUrl, sanitizerPluginUrl];
  },

  async beforeBaseUrlCheck(env) {
    capturedUserXdgConfigHome = { value: process.env.XDG_CONFIG_HOME };
    env.XDG_CONFIG_HOME = getOpenCodeConfigBase();
    logger.debug(`[codemie-code] Setting XDG_CONFIG_HOME=${env.XDG_CONFIG_HOME} to isolate OpenCode config`);

    const sessionId = env.CODEMIE_SESSION_ID;
    if (sessionId) {
      // ensureSessionFile handles its own errors internally
      await ensureSessionFile(sessionId, env, BUILTIN_AGENT_NAME);
    }
  },

  onResolved(ctx) {
    if (ctx.responsesBaseUrl && Object.keys(ctx.responsesApiModels).length > 0) {
      ctx.env.OPENAI_API_KEY = 'proxy-handled';
      logger.debug('[codemie-code] Enabling openai CUSTOM_LOADER for Responses API models');
    }
  },

  async beforeApply(env) {
    // --- Hooks injection ---
    const codemieBinary = await resolveCodemieBinary();
    const defaultHooks: Record<string, unknown[]> = buildDefaultHooks(codemieBinary);

    // 2. Merge profile hooks on top of defaults
    let mergedHooks = { ...defaultHooks };
    if (env.CODEMIE_PROFILE_CONFIG) {
      try {
        const profileConfig = JSON.parse(env.CODEMIE_PROFILE_CONFIG);
        if (profileConfig.hooks && typeof profileConfig.hooks === 'object') {
          mergedHooks = { ...defaultHooks, ...profileConfig.hooks };
          logger.debug('[codemie-code] Merged profile hooks with defaults');
        }
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        logger.debug(`[codemie-code] Profile config parse failed (non-blocking): ${msg}`);
      }
    }

    // 2b. Merge plugin hooks (lower priority than profile hooks)
    try {
      const { resolvePlugins, readPluginSettings } = await import('../../plugins/core/index.js');
      const { mergeHooks } = await import('../../plugins/loaders/hooks-loader.js');
      const pluginSettings = await readPluginSettings();
      const resolvedPlugins = await resolvePlugins({ cwd: process.cwd(), settings: pluginSettings });

      for (const plugin of resolvedPlugins) {
        if (plugin.enabled && plugin.hooks) {
          mergedHooks = mergeHooks(mergedHooks as any, plugin.hooks) as any;
          logger.debug(`[codemie-code] Merged hooks from plugin "${plugin.manifest.name}"`);
        }
      }
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      logger.debug(`[codemie-code] Plugin hooks merge failed (non-blocking): ${msg}`);
    }

    env.OPENCODE_HOOKS = JSON.stringify({ hooks: mergedHooks });

    // --- Storage path configuration ---
    // This ensures codemie-opencode writes sessions to a location we can discover
    // OpenCode will use: ${XDG_DATA_HOME}/opencode/storage/
    // Which becomes: ~/.codemie/opencode-storage/opencode/storage/
    env.XDG_DATA_HOME = getOpenCodeStorageBase();
    logger.debug(`[codemie-code] Setting XDG_DATA_HOME=${env.XDG_DATA_HOME} for OpenCode sessions`);
  },

  divergences: [
    { aspect: 'profile hooks replace per event', kind: 'unexplained', note: 'opencode appends; plugin-system hooks merge is codemie-code only' },
    { aspect: 'provider set and ids', kind: 'unexplained', note: 'built-in openai group (no npm), litellm block, OPENAI_API_KEY=proxy-handled' },
    { aspect: 'active provider', kind: 'unexplained', note: 'chosen from the provider alone; opencode also switches to the Responses group when the model starts there' },
    { aspect: 'small_model, #variant, run model env', kind: 'unexplained', note: 'opencode only; codemie-code sets none of them' },
    { aspect: 'Responses provider base URL', kind: 'unexplained', note: 'proxy URL, or the profile base URL under litellm (opencode: proxy URL only, litellm goes through the proxy)' },
    { aspect: 'plugins', kind: 'unexplained', note: 'hooks file URL plus reasoning sanitizer' },
    { aspect: 'hook command and timeouts', kind: 'unexplained', note: 'resolved binary, SessionStart/SessionEnd' },
    { aspect: 'directories', kind: 'unexplained', note: 'XDG_CONFIG_HOME before the early returns, XDG_DATA_HOME only on the base-URL path; user XDG_CONFIG_HOME restored in enrichArgs' },
    { aspect: 'early-return order', kind: 'unexplained', note: 'no hooks and no data dir without a base URL' },
  ],
};

/**
 * Environment variable contract between the umbrella CLI and whitelabel binary.
 *
 * The umbrella CLI orchestrates everything (proxy, auth, metrics, session sync)
 * and spawns the whitelabel binary as a child process. The whitelabel knows
 * nothing about SSO, cookies, or metrics — it just sees an OpenAI-compatible
 * endpoint at localhost.
 *
 * Flow: BaseAgentAdapter.run() → setupProxy() → beforeRun hook → spawn(binary)
 *
 * | Env Var                  | Set By               | Consumed By          | Purpose                                        |
 * |--------------------------|----------------------|----------------------|------------------------------------------------|
 * | OPENCODE_CONFIG_CONTENT  | beforeRun hook       | Whitelabel config.ts | Full provider config JSON (proxy URL, models)  |
 * | OPENCODE_CONFIG          | beforeRun (fallback) | Whitelabel config.ts | Temp file path when JSON exceeds env var limit |
 * | OPENCODE_DISABLE_SHARE   | beforeRun hook       | Whitelabel           | Disables share functionality                   |
 * | CODEMIE_SESSION_ID       | BaseAgentAdapter     | onSessionEnd hook    | Session ID for metrics correlation             |
 * | CODEMIE_AGENT            | BaseAgentAdapter     | Lifecycle helpers    | Agent name ('codemie-code')                    |
 * | CODEMIE_PROVIDER         | Config loader        | setupProxy()         | Provider name (e.g., 'ai-run-sso')             |
 * | CODEMIE_BASE_URL         | setupProxy()         | beforeRun hook       | Proxy URL (http://localhost:{port})             |
 * | CODEMIE_MODEL            | Config/CLI           | beforeRun hook       | Selected model ID                              |
 * | CODEMIE_PROJECT          | SSO exportEnvVars    | Session metadata     | CodeMie project name                           |
 */
export const CodeMieCodePluginMetadata: AgentMetadata = {
  name: BUILTIN_AGENT_NAME,
  displayName: 'CodeMie Code',
  description: 'CodeMie Code - AI coding assistant',

  npmPackage: '@codemieai/codemie-opencode',
  supportedVersion: CODEMIE_CODE_SUPPORTED_VERSION,
  cliCommand: resolvedBinary || null,
  pathShadowCheck: false, // cliCommand is a resolved binary path, not a PATH shim

  dataPaths: {
    home: '.opencode'
  },

  ownedSubcommands: OPENCODE_SUBCOMMANDS,
  // `run` executes one prompt and exits.
  batchSubcommands: ['run'],

  customOptions: [
    { flags: '--task <task>', description: 'Execute a single task and exit' },
    { flags: '--debug', description: 'Enable debug logging' },
    { flags: '--plan', description: 'Enable planning mode' },
    { flags: '--plan-only', description: 'Plan without execution' },
    { flags: '--plugin-dir <path>', description: 'Load plugins from specified directory' }
  ],

  isBuiltIn: true,

  envMapping: {
    baseUrl: [],
    apiKey: [],
    model: []
  },

  supportedProviders: ['litellm', 'ai-run-sso', 'ollama', 'bedrock', 'bearer-auth'],

  ssoConfig: { enabled: true, clientType: 'codemie-code' },

  lifecycle: {
    async onSessionStart(sessionId: string, env: NodeJS.ProcessEnv) {
      try {
        const { processEvent } = await import('../../cli/commands/hook.js');
        const event = {
          hook_event_name: 'SessionStart',
          session_id: sessionId,
          transcript_path: '',
          permission_mode: 'default',
          cwd: process.cwd(),
          source: 'startup',
        };
        await processEvent(event, buildHookConfig(env, sessionId));
        logger.info(`[codemie-code] SessionStart hook completed for session ${sessionId}`);
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        logger.error(`[codemie-code] SessionStart hook failed (non-blocking): ${msg}`);
      }
    },

    async beforeRun(env: NodeJS.ProcessEnv, config: AgentConfig) {
      const silent = Boolean((this as { metadata?: { silentMode?: boolean } } | undefined)?.metadata?.silentMode ?? CodeMieCodePluginMetadata.silentMode);
      return runOpenCodeBeforeRun(env, config, CODEMIE_CODE_CONFIG_PROFILE, { silent });
    },

    enrichArgs: (args: string[], _config: AgentConfig) => {
      // BaseAgentAdapter merges beforeRun's env into process.env and spawns the child from its own env object,
      // so restoring here keeps the user's XDG_CONFIG_HOME for the wrapper while the child keeps the redirect.
      if (capturedUserXdgConfigHome) {
        if (capturedUserXdgConfigHome.value === undefined) {
          delete process.env.XDG_CONFIG_HOME;
        } else {
          process.env.XDG_CONFIG_HOME = capturedUserXdgConfigHome.value;
        }
        capturedUserXdgConfigHome = undefined;
      }

      if (args.length > 0 && OPENCODE_SUBCOMMANDS.includes(args[0])) {
        return args;
      }

      const taskIndex = args.indexOf('--task');
      if (taskIndex !== -1 && taskIndex < args.length - 1) {
        const taskValue = args[taskIndex + 1];
        const otherArgs = args.filter((arg, i, arr) => {
          if (i === taskIndex || i === taskIndex + 1) return false;
          if (arg === '-m' || arg === '--message') return false;
          if (i > 0 && (arr[i - 1] === '-m' || arr[i - 1] === '--message')) return false;
          return true;
        });
        return ['run', ...otherArgs, taskValue];
      }

      // Bare positional args without a subcommand or --task are treated as a direct message.
      // Without this, the underlying binary interprets the first arg as a directory to chdir into.
      if (args.length > 0) {
        return ['run', ...args];
      }

      return args;
    },

    async onSessionEnd(exitCode: number, env: NodeJS.ProcessEnv) {
      const sessionId = env.CODEMIE_SESSION_ID;

      if (!sessionId) {
        logger.debug('[codemie-code] No CODEMIE_SESSION_ID in environment, skipping session end');
        return;
      }

      try {
        // 1. The transcript of this record's run (the shared selection, best effort), in the
        //    storage beforeRun pointed the child's XDG_DATA_HOME at
        let located: LocatedRun | undefined;
        try {
          const adapter = new OpenCodeSessionAdapter(CodeMieCodePluginMetadata);
          located = await adapter.locateSessionTranscript(sessionId);
          logger.debug(`[codemie-code] Run transcript: ${located?.transcript ?? 'none'}`);
        } catch (discoverError) {
          const msg = discoverError instanceof Error ? discoverError.message : String(discoverError);
          logger.debug(`[codemie-code] Session discovery failed (non-blocking): ${msg}`);
        }

        // 2. Route through processEvent for full SessionEnd pipeline:
        //    accumulateActiveDuration → incrementalSync → syncToAPI →
        //    sendSessionEndMetrics → updateStatus → renameFiles
        const { processEvent } = await import('../../cli/commands/hook.js');
        const event = {
          hook_event_name: 'SessionEnd',
          // The CodeMie id: processing takes every OpenCode session of the record's run, each in turn
          session_id: sessionId,
          transcript_path: located?.transcript ?? '',
          permission_mode: 'default',
          cwd: process.cwd(),
          reason: exitCode === 0 ? 'exit' : `exit(${exitCode})`,
        };
        await processEvent(event, buildHookConfig(env, sessionId));
        logger.info(`[codemie-code] SessionEnd hook completed for session ${sessionId}`);
      } catch (error) {
        const errorMessage = error instanceof Error ? error.message : String(error);
        logger.error(`[codemie-code] SessionEnd hook failed (non-blocking): ${errorMessage}`);
      } finally {
        cleanupHooksPlugin();
        cleanupReasoningSanitizerPlugin();
      }
    }
  }
};

/**
 * CodeMie Code Plugin
 * Wraps the @codemieai/codemie-opencode binary as the built-in agent
 */
export class CodeMieCodePlugin extends BaseAgentAdapter {
  private sessionAdapter: SessionAdapter;

  constructor() {
    super(CodeMieCodePluginMetadata);
    this.sessionAdapter = new OpenCodeSessionAdapter(CodeMieCodePluginMetadata);
  }

  /**
   * Check if the agent is available.
   * Returns true only if the whitelabel binary is present on disk.
   */
  async isInstalled(): Promise<boolean> {
    const binaryPath = resolveCodemieOpenCodeBinary();
    if (!binaryPath) return false;
    return existsSync(binaryPath);
  }

  /**
   * Install the whitelabel package globally.
   */
  async install(): Promise<void> {
    await installGlobal('@codemieai/codemie-opencode');
  }

  /**
   * Uninstall the whitelabel package and its platform-specific binary.
   *
   * npm hoists the platform-specific binary package (e.g.
   * @codemieai/codemie-opencode-darwin-arm64) to the top-level global
   * node_modules. `npm uninstall -g @codemieai/codemie-opencode` only removes
   * the wrapper, leaving the binary as an orphan. We explicitly remove both.
   */
  async uninstall(): Promise<void> {
    await uninstallGlobal('@codemieai/codemie-opencode');

    const platformPkg = getPlatformPackage();
    if (platformPkg) {
      try {
        await uninstallGlobal(platformPkg);
      } catch {
        // Platform package may not be hoisted separately — ignore
        logger.debug(`[codemie-code] Platform package ${platformPkg} was not installed separately`);
      }
    }

    // Verify the binary is actually gone
    const remaining = resolveCodemieOpenCodeBinary();
    if (remaining) {
      logger.warn(`[codemie-code] Binary still found after uninstall: ${remaining}`);
      logger.warn('[codemie-code] You may need to manually remove it');
    }
  }

  /**
   * Return session adapter for analytics.
   */
  getSessionAdapter(): SessionAdapter {
    return this.sessionAdapter;
  }

  /** The session the launch names: `--session <ses_>` / `--session=<ses_>`. */
  extractNativeResumeId(args: string[]): string | undefined {
    // Only `--session` is a native resume form here: `-s` is the wrapper's own `--silent` and never reaches opencode; `--resume <ses_>` is the wrapper's form and travels separately
    return flagValue(args, ['--session']);
  }

  /** A `--continue` / `-c` launch continues the last session without naming it. */
  continuesNativeSession(args: string[]): boolean {
    return hasFlagBeforeSeparator(args, ['--continue', '-c']);
  }

  /**
   * No extension installer needed.
   */
  getExtensionInstaller(): BaseExtensionInstaller | undefined {
    return undefined;
  }
}
