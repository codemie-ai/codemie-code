import { join } from 'path';
import type { AgentMetadata, AgentConfig, CanonicalReasoningEffort } from '../../core/types.js';
import { clampToSupported, normalizeReasoningEffort } from '../../core/reasoning-effort.js';
import { logger } from '../../../utils/logger.js';
import { getModelConfig, getChatCompletionsModelConfigs, getResponsesApiModelConfigs } from './opencode-model-configs.js';
import { fetchDynamicModelConfigs } from './opencode-dynamic-models.js';
import { BaseAgentAdapter } from '../../core/BaseAgentAdapter.js';
import { flagValue, hasFlagBeforeSeparator } from '../../core/flag-transform.js';
import type { SessionAdapter } from '../../core/session/BaseSessionAdapter.js';
import type { BaseExtensionInstaller } from '../../core/extension/BaseExtensionInstaller.js';
import { commandExists, uninstallGlobal, wrapperOwnerFromEnv } from '../../../utils/processes.js';
import { OpenCodeSessionAdapter } from './opencode.session.js';
import type { LocatedRun } from './opencode.run-session.js';
import { getOpenCodeConfigDir, getOpenCodeDbPath, getOpenCodeDataDir } from './opencode.paths.js';
import {
  startOpenCodeIncrementalSync,
  stopOpenCodeIncrementalSync,
} from './opencode.incremental-sync.js';
import { getHooksPluginDirUrl, cleanupHooksPluginDir } from '../codemie-code-hooks/index.js';
import type { HookProcessingConfig } from '../../../cli/commands/hook.js';
import { sendPathApiUrl } from '../../core/session/send-path.js';
import { toBedrockModelId } from '../../../providers/plugins/bedrock/bedrock.utils.js';
import { runOpenCodeBeforeRun, DIVERGENCE_FOLLOW_UP, type OpenCodeConfigProfile } from '../../core/opencode-config-builder.js';
import { ensureSessionFile } from '../../core/session/ensure-session.js';

/**
 * Supported OpenCode version
 * Latest version tested and verified with CodeMie backend
 *
 * **UPDATE THIS WHEN BUMPING OPENCODE VERSION**
 */
const OPENCODE_SUPPORTED_VERSION = '2.4.4';

const LEGACY_NPM_PACKAGE = 'opencode-ai';

const OPENCODE_SUBCOMMANDS = ['run', 'chat', 'config', 'init', 'help', 'version'];

const OPENCODE_CLIENT_TYPE = 'codemie-opencode';

/**
 * Provider id that carries the Responses API models. Deliberately not OpenCode's built-in
 * `openai`: that id merges OpenCode's own OpenAI catalog into the list (models the CodeMie
 * backend does not serve, and OpenCode v2 ignores `whitelist`) and brings id-bound behaviour
 * such as the websocket transport.
 */
const RESPONSES_API_PROVIDER_ID = 'codemie-openai';

const CHAT_PROVIDER_ID = 'codemie-proxy';

/**
 * Reasoning variants OpenCode derives for each CodeMie provider block (its Responses and
 * chat-completions protocols differ). Selecting a variant a model does not have fails the
 * session with "Variant unavailable", so a requested level is clamped to this list.
 */
const VARIANTS_BY_PROVIDER: Record<string, CanonicalReasoningEffort[]> = {
  [CHAT_PROVIDER_ID]: ['low', 'medium', 'high'],
  [RESPONSES_API_PROVIDER_ID]: ['minimal', 'low', 'medium', 'high', 'xhigh'],
};

/**
 * OpenCode v2 serves every client from one long-lived background service, which keeps the
 * environment of whichever session started it: that session's proxy port, hooks and session
 * id. A private server per run keeps each CodeMie session on its own configuration.
 */
function withPrivateServer(args: string[]): string[] {
  const choosesServer = args.some(
    (arg) => arg === '--standalone' || arg === '--server' || arg.startsWith('--server=')
  );
  return choosesServer ? args : [...args, '--standalone'];
}

/** Carries the `provider/model#variant` selection from beforeRun to enrichArgs. */
const RUN_MODEL_ENV = 'CODEMIE_OPENCODE_RUN_MODEL';

/** The OpenCode variant for the requested reasoning effort, if the provider block has variants. */
function reasoningVariant(env: NodeJS.ProcessEnv, providerId: string): string | undefined {
  const level = normalizeReasoningEffort(env.CODEMIE_REASONING_EFFORT ?? '');
  const supported = VARIANTS_BY_PROVIDER[providerId];
  return level && supported ? clampToSupported(level, supported) : undefined;
}

/** The CodeMie provider block that lists `modelId`, if any. */
function proxyProviderOf(
  modelId: string | undefined,
  chatModels: Record<string, unknown>,
  responsesApiModels: Record<string, unknown>,
): string | undefined {
  if (!modelId) return undefined;
  if (modelId in responsesApiModels) return RESPONSES_API_PROVIDER_ID;
  if (modelId in chatModels) return CHAT_PROVIDER_ID;
  return undefined;
}

/**
 * Hooks the CodeMie CLI always registers with OpenCode, on top of anything the
 * user's profile defines. They measure active session time:
 *   UserPromptSubmit → SessionStore.startActivityTracking
 *   Stop             → SessionStore.accumulateActiveDuration + incremental sync
 *
 * Stop is async (detached spawn) because the plugin executes synchronous hooks
 * with execSync, which would otherwise block OpenCode's event loop while the
 * child re-parses SQLite and rewrites JSONL.
 */
const DEFAULT_HOOKS: Record<string, unknown[]> = {
  UserPromptSubmit: [{ hooks: [{ type: 'command', command: 'codemie hook', timeout: 5 }] }],
  Stop: [{ hooks: [{ type: 'command', command: 'codemie hook', timeout: 10, async: true }] }],
};

/**
 * Merge the CodeMie telemetry hooks with any hooks the active profile defines.
 *
 * Entries are appended per event name rather than spread over the object: a
 * shallow spread lets a profile that defines its own Stop or UserPromptSubmit
 * REPLACE the telemetry hook, which silently zeroes active_duration_ms for
 * exactly the users who customise hooks.
 */
function buildMergedHooks(env: NodeJS.ProcessEnv): Record<string, unknown[]> {
  const mergedHooks: Record<string, unknown[]> = { ...DEFAULT_HOOKS };

  if (!env.CODEMIE_PROFILE_CONFIG) {
    return mergedHooks;
  }

  try {
    const profileConfig = JSON.parse(env.CODEMIE_PROFILE_CONFIG);
    if (profileConfig.hooks && typeof profileConfig.hooks === 'object') {
      for (const [eventName, entries] of Object.entries(profileConfig.hooks)) {
        if (!Array.isArray(entries)) {
          logger.warn(`[opencode] Ignoring non-array profile hook entry: ${eventName}`);
          continue;
        }
        mergedHooks[eventName] = [...(mergedHooks[eventName] ?? []), ...entries];
      }
      logger.debug('[opencode] Merged profile hooks with defaults');
    }
  } catch {
    // Non-critical — profile config parse failure doesn't block startup
  }

  return mergedHooks;
}

/**
 * Build a hook config object from environment variables.
 * Used by both onSessionStart and onSessionEnd lifecycle hooks.
 *
 * clientType reads env.CODEMIE_CLIENT_TYPE (set by BaseAgentAdapter from
 * metadata.ssoConfig.clientType for every agent) rather than the fixed
 * OPENCODE_CLIENT_TYPE constant, so that plugins extending OpenCodePlugin with
 * a different clientType (e.g. opencode-acp's 'codemie-opencode-acp') are
 * tagged correctly in telemetry. Falls back to OPENCODE_CLIENT_TYPE to
 * preserve behavior for plain OpenCode / any caller that doesn't set the env var.
 */
function buildHookConfig(env: NodeJS.ProcessEnv, sessionId: string): HookProcessingConfig {
  return {
    agentName: env.CODEMIE_AGENT || 'opencode',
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
    clientType: env.CODEMIE_CLIENT_TYPE || OPENCODE_CLIENT_TYPE,
    ...wrapperOwnerFromEnv(env),
  };
}

/**
 * What opencode and opencode-acp hand the shared config builder. Where this differs from the
 * codemie-code profile, `divergences` names it; see docs/AGENTS.md (OpenCode section).
 */
const OPENCODE_CONFIG_PROFILE: OpenCodeConfigProfile = {
  agentTag: 'opencode',
  enabledProviders: [CHAT_PROVIDER_ID, RESPONSES_API_PROVIDER_ID, 'ollama', 'amazon-bedrock'],
  chatProviderId: CHAT_PROVIDER_ID,
  // `@ai-sdk/openai` under a custom id speaks the Responses API (POST /responses) and
  // carries only the models listed here.
  responsesProvider: { id: RESPONSES_API_PROVIDER_ID, npm: '@ai-sdk/openai', whitelist: false },
  litellmBlock: false,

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

  // - ollama / bedrock: their own providers
  // - Responses API models: their own provider block, never `codemie-proxy`. A
  //   `codemie-proxy/<id>` default would not resolve, and OpenCode would silently start on
  //   another model than the one the user selected.
  // - all others: route through codemie-proxy (SSO/proxy)
  activeProvider(ctx) {
    const startsOnResponsesApiModel = Boolean(ctx.proxyBaseUrl) && ctx.modelConfig.id in ctx.responsesApiModels;
    if (startsOnResponsesApiModel) return RESPONSES_API_PROVIDER_ID;
    if (ctx.provider === 'ollama') return 'ollama';
    return ctx.isBedrock ? 'amazon-bedrock' : CHAT_PROVIDER_ID;
  },

  // The shell-hooks plugin is what delivers OPENCODE_HOOKS to `codemie hook`.
  plugins: () => {
    const pluginUrl = getHooksPluginDirUrl();
    return [pluginUrl];
  },

  async beforeBaseUrlCheck(env) {
    // Safety net only — onSessionStart normally created the record already,
    // and ensureSessionFile early-returns when it exists.
    const sessionId = env.CODEMIE_SESSION_ID;
    if (sessionId) {
      try {
        await ensureSessionFile(sessionId, env, 'opencode');
      } catch (error) {
        logger.error('[opencode] Failed to create session file in beforeRun', { error });
        // Don't throw - let OpenCode run even if session file creation fails
      }
    }

    // Point the injected plugin at the transcript codemie hook must re-parse.
    // performIncrementalSync skips any event without a transcript_path.
    // getOpenCodeDbPath() gates on existsSync, and the DB is only created once
    // opencode itself first writes it — i.e. after beforeRun. Falling back to
    // the expected location keeps transcript_path non-empty on a first-ever
    // run; without it validateHookEvent rejects every UserPromptSubmit and
    // Stop with exit 2 for that entire first session.
    env.CODEMIE_OPENCODE_TRANSCRIPT = getOpenCodeDbPath() ?? join(getOpenCodeDataDir(), 'opencode.db');

    // Register the telemetry hooks BEFORE the base-URL early returns.
    // Hook registration does not depend on the proxy config, and leaving it
    // downstream meant any run without CODEMIE_BASE_URL got no turn
    // boundaries at all, so active_duration_ms stayed 0.
    env.OPENCODE_HOOKS = JSON.stringify({ hooks: buildMergedHooks(env) });
  },

  refine(ctx, config, activeProvider) {
    const { env } = ctx;
    const modelRef = `${activeProvider}/${ctx.modelId}`;
    const variant = reasoningVariant(env, activeProvider);
    const modelSelection = variant ? `${modelRef}#${variant}` : modelRef;
    // `opencode run` starts on the configured model but drops its variant, so enrichArgs
    // passes the full selection as `--model`.
    if (variant) {
      env[RUN_MODEL_ENV] = modelSelection;
    }
    config.model = modelSelection;

    // A custom provider block has no "small" model of its own, so OpenCode would generate
    // session titles with the selected model. The profile's haiku tier is CodeMie's small model.
    const smallModelProvider = ctx.proxyBaseUrl
      ? proxyProviderOf(env.CODEMIE_HAIKU_MODEL, ctx.chatModels, ctx.responsesApiModels)
      : undefined;
    if (smallModelProvider) {
      config.small_model = `${smallModelProvider}/${env.CODEMIE_HAIKU_MODEL}`;
    }
  },

  divergences: [
    { aspect: 'hooks registered before the base-URL early return', kind: 'intentional', note: 'hooks are independent of the proxy and feed telemetry turn boundaries' },
    { aspect: 'profile hooks appended per event', kind: 'intentional', note: 'a replacing profile would zero active_duration_ms', },
    { aspect: 'provider set and ids', kind: 'unexplained', followUp: DIVERGENCE_FOLLOW_UP, note: 'codemie-openai group with @ai-sdk/openai, no litellm block (litellm goes through the proxy)' },
    { aspect: 'small_model, #variant, Responses-aware active provider, run model env', kind: 'unexplained', followUp: DIVERGENCE_FOLLOW_UP, note: 'opencode only' },
    { aspect: 'plugins', kind: 'unexplained', followUp: DIVERGENCE_FOLLOW_UP, note: 'hooks plugin dir URL only, no reasoning sanitizer' },
    { aspect: 'hook command and timeouts', kind: 'unexplained', followUp: DIVERGENCE_FOLLOW_UP, note: 'literal `codemie hook`' },
    { aspect: 'directories', kind: 'unexplained', followUp: DIVERGENCE_FOLLOW_UP, note: 'no XDG redirect; sets CODEMIE_OPENCODE_TRANSCRIPT' },
  ],
};

export const OpenCodePluginMetadata: AgentMetadata = {
  name: 'opencode',
  displayName: 'OpenCode CLI',
  description: 'OpenCode - open-source AI coding assistant',
  npmPackage: '@opencode/cli',  // Official npm package; the old `opencode-ai` is frozen at 1.19.6
  supportedVersion: OPENCODE_SUPPORTED_VERSION,  // Latest version tested with CodeMie backend
  cliCommand: process.env.CODEMIE_OPENCODE_BIN || 'opencode',

  sessionAnalyticsReport: true,
  dataPaths: {
    home: '.opencode'
    // NOTE: Session storage is NOT in home - it's in XDG_DATA_HOME/opencode/storage/
    // This is handled by getSessionStoragePath() in opencode.paths.ts
  },
  ownedSubcommands: OPENCODE_SUBCOMMANDS,
  // `run` executes one prompt and exits.
  batchSubcommands: ['run'],
  envMapping: {
    baseUrl: [],
    apiKey: [],
    model: []
  },
  supportedProviders: ['litellm', 'ai-run-sso', 'ollama', 'bedrock', 'bearer-auth'],
  ssoConfig: { enabled: true, clientType: OPENCODE_CLIENT_TYPE },

  // Tool names are lower-cased before they reach the aggregator, and
  // filterErrorTools does an exact match — the global default
  // ['Bash','Execute','Shell'] would silently never match here.
  metricsConfig: {
    excludeErrorsFromTools: ['bash', 'shell'],
  },

  // MCP servers live under a top-level `mcp` key. OpenCode accepts both the
  // .json and .jsonc filenames, so each scope lists candidates in priority order.
  mcpConfig: {
    project: {
      path: ['opencode.json', 'opencode.jsonc'],
      jsonPath: 'mcp',
    },
    local: {
      path: ['.opencode/opencode.json', '.opencode/opencode.jsonc'],
      jsonPath: 'mcp',
    },
    user: {
      path: [
        join(getOpenCodeConfigDir(), 'opencode.json'),
        join(getOpenCodeConfigDir(), 'opencode.jsonc'),
        '~/.opencode/opencode.json',
      ],
      jsonPath: 'mcp',
    },
  },

  // OpenCode accepts singular and plural directory names for every category.
  // Two deliberate mappings:
  //   hooks → plugin/ + plugins/  (OpenCode has no hooks/ directory; plugins are
  //                                the closest equivalent extension point)
  //   rules → []                  (OpenCode has no rules/ concept, so the
  //                                rules_* metric fields stay at zero)
  extensionsConfig: {
    project: '.opencode',
    global: getOpenCodeConfigDir(),
    extraGlobalDirs: ['~/.opencode'],
    skillsEntryFile: 'SKILL.md',
    dirNames: {
      agents: ['agent', 'agents'],
      commands: ['command', 'commands'],
      skills: ['skill', 'skills'],
      hooks: ['plugin', 'plugins'],
      rules: [],
    },
  },

  flagMappings: {
    '--resume': {
      type: 'flag',
      target: '-s',
    },
  },

  // OpenCode takes the level as a variant of the model selection (`provider/model#variant`), not
  // as a flag, so beforeRun applies it (see reasoningVariant). This block declares support to
  // the central step, which only validates the level: the `env` strategy sets nothing here.
  reasoningEffort: {
    strategy: 'env',
    supportedLevels: ['minimal', 'low', 'medium', 'high', 'xhigh'],
  },

  lifecycle: {
    /**
     * Emit the `started` codemie_cli_session_total row and scan MCP/extensions.
     *
     * Runs in-process rather than via a hook: OpenCode's session.created event
     * does not correspond to CLI startup, and this must happen before
     * ensureSessionFile in beforeRun — otherwise the placeholder record with
     * agentSessionId 'unknown' and a fabricated startTime wins, and every
     * downstream metric inherits it.
     *
     * session_id is the CodeMie session UUID: OpenCode's own ses_* id does not
     * exist yet, and using it only at SessionEnd would leave the started and
     * completed rows uncorrelatable.
     *
     * SIDE EFFECT (user-visible, accepted): routing SessionStart through
     * processEvent means handleSessionStart's syncSkillsToClaude step now runs
     * for codemie-opencode too, so running this agent creates
     * `{cwd}/.claude/skills/` in the user's project and copies CodeMie-managed
     * skills into it — the same behaviour codemie-claude has always had.
     * OpenCode does read those skills, so this is intentional rather than
     * incidental, but it means a project where the user only ever ran opencode
     * will now gain a .claude/ directory. Call this out in the release notes
     * for any version that ships this change.
     */
    async onSessionStart(sessionId: string, env: NodeJS.ProcessEnv) {
      try {
        const { processEvent } = await import('../../../cli/commands/hook.js');
        await processEvent(
          {
            hook_event_name: 'SessionStart',
            session_id: sessionId,
            transcript_path: '',
            permission_mode: 'default',
            cwd: process.cwd(),
            source: 'startup',
          },
          buildHookConfig(env, sessionId)
        );
        logger.info(`[opencode] SessionStart hook completed for session ${sessionId}`);
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        logger.error(`[opencode] SessionStart hook failed (non-blocking): ${msg}`);
      }

      // Failsafe path for metrics and conversations: everything it reads is
      // already durable in opencode.db, so deltas keep flowing even if the
      // injected plugin never loads.
      startOpenCodeIncrementalSync({
        sessionId,
        metadata: OpenCodePluginMetadata,
        buildContext: () => ({
          sessionId,
          apiBaseUrl: sendPathApiUrl(env) || '',
          cookies: '',
          clientType: env.CODEMIE_CLIENT_TYPE || OPENCODE_CLIENT_TYPE,
          version: env.CODEMIE_CLI_VERSION || '0.0.0',
          dryRun: false,
          gitBranch: env.CODEMIE_GIT_BRANCH,
        }),
        ssoUrl: env.CODEMIE_URL,
        env,
        syncApiUrl: sendPathApiUrl(env),
        cliVersion: env.CODEMIE_CLI_VERSION,
      });
    },

    // NOTE: beforeRun signature is (env, config) per AgentLifecycle interface
    // Claude plugin only uses (env), but interface supports both
    async beforeRun(env: NodeJS.ProcessEnv, config: AgentConfig) {
      const silent = Boolean((this as { metadata?: { silentMode?: boolean } } | undefined)?.metadata?.silentMode ?? OpenCodePluginMetadata.silentMode);
      return runOpenCodeBeforeRun(env, config, OPENCODE_CONFIG_PROFILE, { silent });
    },

    enrichArgs: (args: string[], _config: AgentConfig) => {
      if (args.length > 0 && OPENCODE_SUBCOMMANDS.includes(args[0])) {
        return args[0] === 'run' ? withPrivateServer(args) : args;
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
        // Message is a positional arg: `opencode run <message>`
        // Note: -m in upstream opencode-ai means --model, NOT --message.
        const runModel = process.env[RUN_MODEL_ENV];
        return withPrivateServer(['run', taskValue, ...otherArgs, ...(runModel ? ['--model', runModel] : [])]);
      }
      // A leading bare word is an OpenCode subcommand CodeMie does not know, and not every
      // subcommand takes a server flag; the TUI (no subcommand) does.
      const startsTui = args.length === 0 || args[0].startsWith('-');
      return startsTui ? withPrivateServer(args) : args;
    },

    /**
     * Close out the session: flush remaining deltas and conversations, upload
     * them, emit the `completed` codemie_cli_session_total row, and archive the
     * spool files.
     *
     * Routed through processEvent rather than calling the adapter directly, so
     * the full SessionEnd pipeline runs in the right order:
     *   accumulateActiveDuration → incremental sync → SessionSyncer upload →
     *   session-end metrics → status update → rename to completed_*
     *
     * The previous implementation only wrote JSONL, with an empty cookie jar
     * and no SessionSyncer call, and relied on the proxy's shutdown timer to
     * upload whatever happened to be on disk.
     */
    async onSessionEnd(exitCode: number, env: NodeJS.ProcessEnv) {
      const sessionId = env.CODEMIE_SESSION_ID;

      if (!sessionId) {
        logger.debug('[opencode] No CODEMIE_SESSION_ID in environment, skipping session end');
        return;
      }

      stopOpenCodeIncrementalSync(sessionId);

      try {
        // The transcript of this record's run (the shared selection): the user's shared
        // opencode.db holds sessions from every project they have open.
        let located: LocatedRun | undefined;
        try {
          const adapter = new OpenCodeSessionAdapter(OpenCodePluginMetadata);
          located = await adapter.locateSessionTranscript(sessionId);
          logger.debug(`[opencode] Run transcript: ${located?.transcript ?? 'none'}`);
        } catch (discoverError) {
          const msg = discoverError instanceof Error ? discoverError.message : String(discoverError);
          logger.debug(`[opencode] Session discovery failed (non-blocking): ${msg}`);
        }

        const { processEvent } = await import('../../../cli/commands/hook.js');
        await processEvent(
          {
            hook_event_name: 'SessionEnd',
            // The CodeMie id: processing takes every OpenCode session of the record's run, each in turn
            session_id: sessionId,
            transcript_path: located?.transcript ?? '',
            permission_mode: 'default',
            cwd: process.cwd(),
            reason: exitCode === 0 ? 'exit' : `exit(${exitCode})`,
          },
          buildHookConfig(env, sessionId)
        );
        logger.info(`[opencode] SessionEnd hook completed for session ${sessionId}`);
      } catch (error) {
        const errorMessage = error instanceof Error ? error.message : String(error);
        logger.error(`[opencode] SessionEnd hook failed (non-blocking): ${errorMessage}`);
        // Don't throw - metrics failure shouldn't block exit
      } finally {
        cleanupHooksPluginDir();
      }
    }
  }
};

/**
 * OpenCode agent plugin
 * Phase 1: Core plugin with CLI wrapping and SSO proxy support
 * Phase 2: Session analytics integration
 */
export class OpenCodePlugin extends BaseAgentAdapter {
  private sessionAdapter: SessionAdapter;

  constructor() {
    super(OpenCodePluginMetadata);
    // Initialize session adapter with metadata for unified session sync
    this.sessionAdapter = new OpenCodeSessionAdapter(OpenCodePluginMetadata);
  }

  /**
   * The legacy `opencode-ai` package ships the same `opencode` binary as `@opencode/cli`,
   * so npm fails with EEXIST while it is still installed globally.
   */
  private async removeLegacyPackage(): Promise<void> {
    try {
      await uninstallGlobal(LEGACY_NPM_PACKAGE);
    } catch (error) {
      logger.debug(`[opencode-plugin] Could not remove legacy ${LEGACY_NPM_PACKAGE}`, { error });
    }
  }

  /** OpenCode v2 prints `opencode v2.4.4`; v1 printed the bare `1.19.6`. */
  async getVersion(): Promise<string | null> {
    const output = await super.getVersion();
    return output?.match(/\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?/)?.[0] ?? output;
  }

  async install(): Promise<void> {
    await this.removeLegacyPackage();
    return super.install();
  }

  async installVersion(version?: string): Promise<string | null> {
    await this.removeLegacyPackage();
    return super.installVersion(version);
  }

  /**
   * Check if OpenCode is installed
   * Overridden to provide custom install instructions (AC-1.2)
   *
   * NOTE (GPT-5.5 review): This method should be SIDE-EFFECT FREE.
   * Install instructions are displayed via logger (file-only in non-debug mode)
   * so they appear in logs but don't pollute stdout during programmatic checks
   * like `codemie doctor`. The CLI layer (AgentCLI) handles user-facing output.
   */
  async isInstalled(): Promise<boolean> {
    // Use metadata.cliCommand which respects CODEMIE_OPENCODE_BIN
    const cliCommand = this.metadata.cliCommand;
    if (!cliCommand) return false;

    const installed = await commandExists(cliCommand);

    if (!installed) {
      // Log install guidance to debug log (file-only unless CODEMIE_DEBUG=true)
      // Actual user-facing message is handled by AgentCLI layer
      logger.debug('[opencode-plugin] OpenCode not installed. Install with:');
      logger.debug('[opencode-plugin]   codemie install opencode');
      logger.debug('[opencode-plugin]   Or directly: npm i -g @opencode/cli');
    }

    return installed;
  }

  /**
   * Return session adapter for analytics
   * Phase 2: Returns OpenCodeSessionAdapter instance
   */
  getSessionAdapter(): SessionAdapter {
    return this.sessionAdapter;
  }

  /** The session the launch names: `--session <ses_>` / `-s <ses_>`. */
  extractNativeResumeId(args: string[]): string | undefined {
    // `-s` reaches this helper only for `opencode`; for `opencode-acp` (inherits this helper) `-s` is the wrapper's silent flag and never arrives. `--resume <ses_>` is the wrapper's form and travels separately
    return flagValue(args, ['--session', '-s']);
  }

  /** A `--continue` / `-c` launch continues the last session without naming it. */
  continuesNativeSession(args: string[]): boolean {
    return hasFlagBeforeSeparator(args, ['--continue', '-c']);
  }

  /**
   * No extension installer - OpenCode installed manually
   * Returns undefined (interface allows optional return)
   */
  getExtensionInstaller(): BaseExtensionInstaller | undefined {
    return undefined;
  }
}
