import { Command } from 'commander';
import { readFileSync } from 'fs';
import { join } from 'path';
import chalk from 'chalk';
import type { AgentAdapter, ResumeOwnershipResult } from './types.js';
import { runProviderSettingsCheck, type ProviderSettingsSwitch } from './provider-settings-check.js';
import { CONTINUE_SESSION_ENV_KEY, RESUME_SESSION_ENV_KEY, SESSION_ORIGIN, SESSION_ORIGIN_ENV_KEY } from './session/types.js';
import {
  ConfigLoader,
  CodeMieConfigOptions,
  resolveAgentModelSet,
  resolveProfileModels,
  withAgentModelView
} from '../../utils/config.js';
import { MODEL_ENV_ORIGIN_ENV, PROFILE_MODEL_ENV, resolveModelEnvOrigin } from '../../utils/model-origin.js';
import { ensureApiBase, DEFAULT_CODEMIE_BASE_URL } from '../../providers/core/codemie-auth-helpers.js';
import { AuthMethod, ProviderName } from '../../providers/core/types.js';
import { JWTTemplate } from '../../providers/plugins/jwt/jwt.template.js';
import { logger } from '../../utils/logger.js';
import { getDirname } from '../../utils/paths.js';
import { installSystemProxyDispatcher } from '../../utils/system-proxy-dispatcher.js';
import { isNonInteractiveEnvironment } from '../../utils/interactive.js';
import { BUILTIN_AGENT_NAME } from '../registry.js';
import { resolveAgentReplacement } from '../../cli/commands/shared/agent-replacement.js';
import { ClaudePluginMetadata } from '../plugins/claude/claude.plugin.js';
import { CodeMieCodePluginMetadata } from '../plugins/codemie-code.plugin.js';
import { GeminiPluginMetadata } from '../plugins/gemini/gemini.plugin.js';
import { GeminiAcpPluginMetadata } from '../plugins/gemini/gemini-acp.plugin.js';
import { AgyPluginMetadata } from '../plugins/agy/agy.plugin.js';
import { AgyAcpPluginMetadata } from '../plugins/agy/agy-acp.plugin.js';
import { OpenCodePluginMetadata } from '../plugins/opencode/opencode.plugin.js';
import { OpenCodeAcpPluginMetadata } from '../plugins/opencode/opencode-acp.plugin.js';
import {ClaudeAcpPluginMetadata} from "../plugins/claude/claude-acp.plugin.js";
import { CodexPluginMetadata } from '../plugins/codex/codex.plugin.js';
import { CodexAcpPluginMetadata } from '../plugins/codex/codex-acp.plugin.js';
import { KimiPluginMetadata } from '../plugins/kimi/kimi.plugin.js';
import { KimiAcpPluginMetadata } from '../plugins/kimi/kimi-acp.plugin.js';
import { PiPluginMetadata } from '../plugins/pi/pi.plugin.js';
import { OpenWikiPluginMetadata } from '../plugins/openwiki/openwiki.plugin.js';
import { CopilotCliPluginMetadata } from '../plugins/copilot-cli/index.js';
import { getAgentInstallCommand, getAgentLauncherCommand } from './agent-aliases.js';
import { formatNotOnPathHint, formatShadowWarning, type ShadowVerdict } from '../../utils/path-shadow.js';
import { classifyModelForAgent } from './model-compat.js';
import { createAssistantsSetupCommand } from '../../cli/commands/assistants/setup/index.js';
import { createSkillsSetupCommand } from '../../cli/commands/skills/setup/index.js';
import { createClaudeModelsCommand } from '../../cli/commands/claude-models.js';
import { deprecateRunningReplacement, type DeprecationEntry } from '../../cli/deprecation.js';
import { isTargetAgent } from '../../cli/commands/shared/agent-targets.js';

/**
 * Universal CLI builder for any agent
 * Builds commander programs from agent metadata
 */
export class AgentCLI {
  private program: Command;
  private version: string = '1.0.0';
  private readonly adapter: AgentAdapter;
  /** Set when the launcher run is a retired agent's, which runs `adapter` in its place. */
  private readonly retiredLauncherNotice?: DeprecationEntry;

  constructor(launched: AgentAdapter) {
    const { adapter, notice } = resolveAgentReplacement(launched, getAgentLauncherCommand);
    this.adapter = adapter;
    this.retiredLauncherNotice = notice;
    this.program = new Command();
    this.loadVersion();
    this.setupProgram(launched.name);

    // Set agent name in logger for consistent log formatting
    logger.setAgentName(adapter.name);
  }

  /**
   * Load version from package.json
   */
  private loadVersion(): void {
    try {
      const packageJsonPath = join(getDirname(import.meta.url), '../../../package.json');
      const packageJsonContent = readFileSync(packageJsonPath, 'utf-8');
      const packageJson = JSON.parse(packageJsonContent);
      this.version = packageJson.version;
    } catch {
      // Use default version
    }
  }

  /**
   * Silent flag definition. Agents whose native CLI already uses `-s`
   * (codex: --sandbox <mode>, gemini: --sandbox, opencode: -s = --session)
   * keep only the long form so `-s` is forwarded to the agent untouched.
   * `opencode-acp` is a different adapter name and keeps `-s` as silent.
   * The launcher run decides, not the agent it runs: `codemie-gemini -s` still asks for Gemini's
   * sandbox, so it reaches agy, which refuses the unknown flag rather than run without a sandbox.
   */
  private getSilentFlags(launchedName: string): string {
    const agentsWithNativeShortS = ['codex', 'gemini', 'opencode'];
    return agentsWithNativeShortS.includes(launchedName) ? '--silent' : '-s, --silent';
  }

  /**
   * Setup commander program
   */
  private setupProgram(launchedName: string): void {
    // Handle special case where adapter name already includes 'codemie-' prefix (built-in agent)
    const programName = this.adapter.name.startsWith('codemie-')
      ? this.adapter.name
      : `codemie-${this.adapter.name}`;

    this.program
      .name(programName)
      .description(`CodeMie ${this.adapter.displayName} - ${this.adapter.description}`)
      .option(this.getSilentFlags(launchedName), 'Enable silent mode')
      .option('--status', 'Enable status bar (shows model, context usage, git branch, and cost)')
      .option('--profile <name>', 'Use specific provider profile')
      .option('--provider <provider>', 'Override provider (ai-run-sso, litellm, ollama)')
      .option('-m, --model <model>', 'Override model')
      .option('--api-key <key>', 'Override API key')
      .option('--base-url <url>', 'Override base URL')
      .option('--timeout <seconds>', 'Override timeout (in seconds)', parseInt)
      .option('--jwt-token <token>', 'JWT token for authentication (overrides config)')
      .option('--task <prompt>', 'Execute a single task (agent-specific flag mapping)')
      .option('--reasoning-effort <level>', 'Reasoning/thinking effort: minimal|low|medium|high|xhigh|max')
      .option('--resume <session-id>', 'Resume an existing session by ID')
      .option('--no-analytics-report', 'Disable the automatic per-session analytics report written on exit')
      .option('--print-config', 'Print the generated opencode config and exit without starting opencode')
      .allowUnknownOption()
      .argument('[args...]', `Arguments to pass to ${this.adapter.displayName}`)
      .action(async (args, options) => {
        // Commander.js v11 behavior: options is Command instance when args array is empty,
        // but plain object when args are provided. Handle both cases defensively.
        const opts = typeof options?.opts === 'function' ? options.opts() : options;

        // Debug logging
        logger.debug(`[AgentCLI] action called with args: ${JSON.stringify(args)}`);
        logger.debug(`[AgentCLI] options type: ${typeof options}, has opts(): ${typeof options?.opts === 'function'}`);
        logger.debug(`[AgentCLI] extracted opts: ${JSON.stringify(opts)}`);

        await this.handleRun(args, opts);
      });

    // Add health check command
    this.program
      .command('health')
      .description(`Check ${this.adapter.displayName} health and installation`)
      .action(async () => {
        await this.handleHealthCheck();
      });

    if (isTargetAgent(this.adapter.name)) {
      const setupCommand = new Command('setup')
        .description(`Setup ${this.adapter.displayName} integrations`);

      setupCommand.addCommand(createAssistantsSetupCommand(this.adapter.name).name('assistants'));
      setupCommand.addCommand(createSkillsSetupCommand(this.adapter.name).name('skills'));
      this.program.addCommand(setupCommand);
    }

    // Non-Claude models a profile offers alongside Claude ones (Claude Code /model picker and
    // Claude Desktop). Claude Code has no `models` subcommand of its own, so nothing is shadowed.
    if (this.adapter.name === ClaudePluginMetadata.name && !this.adapter.ownedSubcommands?.includes('models')) {
      this.program.addCommand(createClaudeModelsCommand());
    }

    // Add init command for frameworks, but only when the agent binary doesn't
    // already own an 'init' subcommand (avoids shadowing the binary's native command).
    if (!this.adapter.ownedSubcommands?.includes('init')) {
      this.program
        .command('init')
        .description('Initialize development framework')
        .argument('[framework]', 'Framework to initialize (speckit, bmad, codebase-memory)')
        .option('-l, --list', 'List available frameworks')
        .option('--force', 'Force re-initialization')
        .option('--project-name <name>', 'Project name for framework initialization')
        .option('--preset <preset>', 'Framework preset (for BMAD: sdlc, minimal, interactive)')
        .option('--bmad-channel <channel>', 'BMAD installer channel (latest, next)')
        .option('--bmad-modules <modules>', 'BMAD modules to install, comma-separated (for example: bmm,tea)')
        .option('--bmad-tools <tools>', 'BMAD tool IDs to configure, comma-separated (for example: claude-code)')
        .option('--bmad-set <key=value...>', 'BMAD module config override; repeat values after the flag')
        .option('--interactive', 'Use the upstream interactive installer when the framework supports it')
        .action(async (framework, options) => {
          // Commander.js v11 behavior: options might be Command instance or plain object
          const opts = typeof options?.opts === 'function' ? options.opts() : options;
          await this.handleInit(framework, opts);
        });
    }
  }

  /**
   * Display Windows-specific guidance for PATH refresh issues
   * Shows helpful message when agent is not detected after installation
   */
  private displayWindowsPathGuidance(): void {
    if (process.platform === 'win32') {
      // stderr: this guidance only ever accompanies an error, and stdout must
      // stay clean for wrappers that parse it.
      console.error(chalk.yellow(`⚠️  Windows users: If you just installed ${this.adapter.displayName},`));
      console.error(chalk.yellow('   you may need to restart your terminal/PowerShell/CMD'));
      console.error(chalk.yellow('   for PATH changes to take effect.\n'));
    }
  }

  /** PATH shadow verdict for launch; `unknown` when the adapter has no check or it throws. */
  private async resolvePathShadow(): Promise<ShadowVerdict> {
    try {
      return (await this.adapter.checkPathShadow?.()) ?? { status: 'unknown' };
    } catch (error) {
      logger.debug('[AgentCLI] PATH shadow check failed', {
        error: error instanceof Error ? error.message : String(error),
      });
      return { status: 'unknown' };
    }
  }

  /**
   * Handle main run action
   */
  private async handleRun(args: string[], options: Record<string, unknown>): Promise<void> {
    // Settings switch agreed during this launch; its backup folder is repeated if a later step fails
    let settingsSwitch: ProviderSettingsSwitch | null = null;
    try {
      // Check if agent is installed
      const [installed, shadow] = await Promise.all([this.adapter.isInstalled(), this.resolvePathShadow()]);
      if (!installed) {
        // stderr, not stdout: callers that capture our stdout (t3code, SDKs)
        // must not receive install instructions in the stream they parse.
        if (shadow.status === 'missing-on-path') {
          // Installed by CodeMie but its directory is not on PATH: say so instead of "not installed".
          for (const line of formatNotOnPathHint(shadow)) console.error(chalk.yellow(line));
          console.error('');
        } else {
          console.error(chalk.red(`\n✗ ${this.adapter.displayName} is not installed\n`));
          console.error(chalk.white('Install it with:\n'));
          console.error(chalk.cyan(`  ${getAgentInstallCommand(this.adapter.name)}\n`));

          // Windows-specific guidance for PATH refresh issue
          this.displayWindowsPathGuidance();
        }

        process.exit(1);
      }

      if (shadow.status === 'shadowed') {
        for (const line of formatShadowWarning(shadow)) console.error(chalk.yellow(line));
        console.error('');
      }

      // Auto-enable silent mode whenever this wrapper is not driving an
      // interactive terminal session. Programmatic consumers (t3code, the Claude
      // SDK, ACP editors, CI pipelines) capture our stdio, so the ASCII logo,
      // welcome/goodbye messages and update notices would corrupt the stream
      // they parse. Triggers:
      //   - --task flag is present (explicit single-task invocation)
      //   - stdin is not a TTY (spawned by a parent process / piped input),
      //     which also means we must never reach an inquirer prompt
      //   - stdout is not a TTY (captured to a pipe or redirected to a file)
      //   - --print-config is set (only printing the generated config)
      const isNonInteractiveMode =
        !!options.task || isNonInteractiveEnvironment() || !process.stdout.isTTY;
      const shouldBeSilent = Boolean(options.silent) || isNonInteractiveMode || !!options.printConfig;

      // Apply silent mode from CLI flag or auto-detected non-interactive mode
      if (shouldBeSilent) {
        // Type-safe check: ensure adapter has setSilentMode method
        if ('setSilentMode' in this.adapter && typeof this.adapter.setSilentMode === 'function') {
          this.adapter.setSilentMode(true);
        }
      }

      // --print-config only makes sense for opencode: it's the only agent that
      // generates its own on-the-fly config via a beforeRun hook.
      if (options.printConfig && this.adapter.name !== 'opencode') {
        console.error(chalk.red(`\n✗ --print-config is not supported for ${this.adapter.displayName}\n`));
        process.exit(1);
      }

      // Load configuration with CLI overrides
      // Every managed agent reads config from the nearest `.codemie` up from the cwd (the project it
      // exports is what its session records carry); `.env` and the agent itself stay in process.cwd().
      const { findNearestConfigDir } = await import('./event-fields/identity-fields.js');
      const configDir = await findNearestConfigDir(process.cwd());
      const loadedConfig = await ConfigLoader.load(configDir, {
        name: options.profile as string | undefined,  // Profile selection
        provider: options.provider as string | undefined,
        model: options.model as string | undefined,
        apiKey: options.apiKey as string | undefined,
        baseUrl: options.baseUrl as string | undefined,
        timeout: options.timeout as number | undefined,
        reasoningEffort: options.reasoningEffort as import('./types.js').CanonicalReasoningEffort | undefined,
      }, process.cwd());

      // An explicit --model or CODEMIE_MODEL is the user's own choice for this run: it beats the
      // agent's persisted active model, and the persisted-model harness check does not apply to it.
      // With --profile, ConfigLoader.load ignores CODEMIE_MODEL (profile protection), so an
      // inherited value (e.g. from a parent codemie session) must not count as an override either.
      const modelOverridden = Boolean(options.model) || (Boolean(process.env.CODEMIE_MODEL) && !options.profile);
      // A per-agent profile launches with this agent's own active model and model list.
      const config = withAgentModelView(loadedConfig, this.adapter.name);
      if (modelOverridden) {
        config.model = loadedConfig.model;
      }

      // JWT token from CLI overrides everything
      if (options.jwtToken) {
        process.env.CODEMIE_JWT_TOKEN = options.jwtToken as string;
        process.env.CODEMIE_AUTH_METHOD = AuthMethod.JWT;

        const hasNoConfig = !options.provider
          && !(await ConfigLoader.hasGlobalConfig())
          && !(await ConfigLoader.hasLocalConfig(configDir));

        if (hasNoConfig) {
          config.provider = ProviderName.BEARER_AUTH;
          if (!config.model) {
            config.model = JWTTemplate.recommendedModels?.[0];
          }
        }
        if (!config.baseUrl) {
          config.baseUrl = config.codeMieUrl
            ? ensureApiBase(config.codeMieUrl)
            : ensureApiBase(DEFAULT_CODEMIE_BASE_URL);
        }
        config.authMethod = AuthMethod.JWT;
      }

      // Normalize a user-supplied --base-url (or one loaded from a profile) so the
      // required /code-assistant-api path is always present, even when the root
      // CodeMie URL is passed. Idempotent: leaves an already-correct URL untouched.
      // Keyed on provider (not authMethod) because stored SSO profiles never set
      // authMethod — proxy routing there is decided by provider.authType === 'sso'.
      if (
        config.baseUrl
        && (config.provider === ProviderName.AI_RUN_SSO || config.provider === ProviderName.BEARER_AUTH)
      ) {
        config.baseUrl = ensureApiBase(config.baseUrl);
      }

      // Validate --reasoning-effort (catches both CLI flag and profile defaults)
      if (config.reasoningEffort) {
        const { normalizeReasoningEffort } = await import('./reasoning-effort.js');
        const normalized = normalizeReasoningEffort(config.reasoningEffort);
        if (!normalized) {
          console.error(chalk.red(`\n✗ Invalid --reasoning-effort '${config.reasoningEffort}'`));
          console.error(chalk.white('  Valid values: minimal, low, medium, high, xhigh, max\n'));
          logger.error(`Invalid --reasoning-effort value '${config.reasoningEffort}'`);
          process.exit(1);
        }
        config.reasoningEffort = normalized;
      }

      // Validate --resume (must have a non-empty value when specified)
      if (options.resume !== undefined && !options.resume) {
        console.error(chalk.red('\n✗ --resume requires a session id\n'));
        process.exit(1);
      }

      // Validate essential configuration
      const missingFields: string[] = [];
      if (!config.baseUrl) missingFields.push('baseUrl');
      if (!config.model) missingFields.push('model');

      // Only validate apiKey for providers that require authentication
      const { ProviderRegistry } = await import('../../providers/core/registry.js');
      const provider = config.provider ? ProviderRegistry.getProvider(config.provider) : null;
      const requiresAuth = provider?.requiresAuth ?? true; // Default to true for safety

      // Skip apiKey validation for SSO and JWT authentication methods
      const authMethod = config.authMethod;
      const usesAlternativeAuth = authMethod === AuthMethod.SSO || authMethod === AuthMethod.JWT;

      if (requiresAuth && !config.apiKey && !usesAlternativeAuth) {
        missingFields.push('apiKey');
      }

      if (missingFields.length > 0) {
        console.log(chalk.yellow('\n⚠️  Configuration incomplete'));
        console.log(chalk.white('Missing: ') + chalk.red(missingFields.join(', ')));
        console.log(chalk.white('Run ') + chalk.cyan('codemie setup') + chalk.white(' to configure your AI provider.\n'));
        process.exit(1);
      }

      // Agents whose own settings can select a cloud provider (Claude: Bedrock) check them before auth, so a
      // cancel never starts a sign-in; the agreed switch is applied only once the launch is ready to run.
      const { canPromptForProject } = await import('../../utils/interactive.js');
      settingsSwitch = await runProviderSettingsCheck(
        this.adapter,
        { flow: 'launch', canPrompt: canPromptForProject({ task: options.task }) && !options.silent, profile: config },
        'exit'
      );

      // NEW: Auth validation via provider plugin
      // Skip when --jwt-token is explicitly provided: it overrides any configured provider auth
      try {
        const setupSteps = provider ? ProviderRegistry.getSetupSteps(config.provider || '') : null;

        if (setupSteps?.validateAuth && !options.jwtToken) {
          const validationResult = await setupSteps.validateAuth(config);

          if (!validationResult.valid) {
            const { handleAuthValidationFailure } = await import('../../providers/core/auth-validation.js');
            const reauthed = await handleAuthValidationFailure(validationResult, setupSteps, config);

            if (!reauthed) {
              console.log(chalk.yellow('\n⚠️  Authentication required\n'));
              process.exit(1);
            }
          }
        }
      } catch (error) {
        logger.error('Auth validation failed:', error);
        console.log(chalk.red('\n✗ Authentication check failed\n'));
        process.exit(1);
      }

      // Per-profile CodeMie project (EPMCDME-15411): a global profile without a project
      // of its own is asked once in a terminal; otherwise it warns once and continues
      // with the shared project. Runs after authentication, before the environment export.
      const { resolveLaunchIdentity, finalizeLaunchIdentity } = await import('./launch-identity.js');
      const { resolveJwtToken } = await import('../../providers/plugins/jwt/jwt.utils.js');
      const launchIdentity = await resolveLaunchIdentity(config, {
        workingDir: configDir,
        canPrompt: canPromptForProject({ task: options.task }),
        surface: 'agent',
        jwtToken: (options.jwtToken as string | undefined) ?? resolveJwtToken(config),
      });

      // Analytics auth validation for providers where CodeMie auth is analytics-only
      // (e.g. anthropic-subscription, moonshot-subscription). ai-run-sso already
      // validated these same credentials via its own validateAuth above.
      // Enabled only when analytics sync is configured (codeMieUrl → CODEMIE_URL +
      // CODEMIE_SYNC_API_URL) — same condition the UserPromptSubmit hook gate uses.
      // Non-fatal: the hook gate enforces auth at prompt level; here we only offer
      // an early interactive re-auth.
      if (config.provider !== ProviderName.AI_RUN_SSO && config.codeMieUrl) {
        try {
          const ssoSetupSteps = ProviderRegistry.getSetupSteps(ProviderName.AI_RUN_SSO);

          if (ssoSetupSteps?.validateAuth) {
            const analyticsAuth = await ssoSetupSteps.validateAuth(config);

            if (!analyticsAuth.valid) {
              const { handleAuthValidationFailure } = await import('../../providers/core/auth-validation.js');
              const reauthed = await handleAuthValidationFailure(analyticsAuth, ssoSetupSteps, config);

              if (!reauthed) {
                console.log(chalk.yellow('⚠️  CodeMie analytics authentication is invalid — session metrics will not be uploaded.'));
                console.log(chalk.white(`  Re-authenticate later with: codemie profile login --url ${config.codeMieUrl}\n`));
                logger.warn(`Analytics auth invalid for ${config.codeMieUrl}: ${analyticsAuth.error}`);
              }
            } else {
              // Credentials verified against the API — clear any stale invalid-auth marker
              const { clearAnalyticsAuthStatus } = await import('../../utils/analytics-auth-status.js');
              await clearAnalyticsAuthStatus();
            }
          }
        } catch (error) {
          // Analytics auth is auxiliary — never block agent launch on check errors
          logger.error('Analytics auth validation failed:', error);
        }
      }

      // Validate provider and model compatibility
      if (!this.validateCompatibility(config, modelOverridden)) {
        process.exit(1);
      }

      await settingsSwitch.apply();

      const providerEnv = ConfigLoader.exportProviderEnvVars(config);

      // Mark an explicit --model CLI flag so plugin-level auto-heal logic (e.g.
      // Claude's live-catalog fallback) can tell it apart from a value that just
      // came from a persisted profile, and never silently substitute it.
      if (options.model) {
        providerEnv.CODEMIE_MODEL_SOURCE = 'cli';
      }

      // JWT token from CLI overrides the profile's auth method in envOverrides.
      // Without this, exportProviderEnvVars would emit CODEMIE_AUTH_METHOD='sso'
      // which gets spread after process.env in BaseAgentAdapter.run(), erasing the
      // 'jwt' value we set in process.env above and causing the proxy to use the SSO path.
      if (options.jwtToken) {
        providerEnv.CODEMIE_AUTH_METHOD = AuthMethod.JWT;
        providerEnv.CODEMIE_JWT_TOKEN = options.jwtToken as string;
      }

      // Pass config info for welcome message display
      providerEnv.CODEMIE_PROFILE_NAME = config.name || 'default';
      // Binding state next to the profile name; clears inherited identity for own/none
      // and writes the one unowned warning (stderr) when no prompt was possible.
      finalizeLaunchIdentity(launchIdentity, providerEnv);
      providerEnv.CODEMIE_CLI_VERSION = this.version;

      // Record where the model came from. Plugin-side model resolution (e.g. the Claude
      // plugin's live-catalog refresh) otherwise cannot tell a value the user typed seconds
      // ago from a profile value that has gone stale, and silently replaces both. Mirrors
      // the marker bin/codemie-copilot.js already sets for the Copilot plugin.
      providerEnv.CODEMIE_MODEL_SOURCE = options.model
        ? 'cli'
        : ConfigLoader.modelResolutionOf(config)?.envModelUsed
          ? 'env'
          : 'default';
      // Always set, so a nested launch never inherits a stale override marker for the banner.
      const envModelShown = providerEnv.CODEMIE_MODEL_SOURCE === 'env' && Boolean(providerEnv.CODEMIE_MODEL);
      providerEnv[MODEL_ENV_ORIGIN_ENV] = envModelShown ? (resolveModelEnvOrigin(process.env) ?? '') : '';
      providerEnv[PROFILE_MODEL_ENV] = envModelShown ? (ConfigLoader.modelResolutionOf(config)?.profileModel ?? '') : '';

      // Pass status flag to lifecycle hooks
      if (options.status) {
        providerEnv.CODEMIE_STATUS = '1';
      }

      // Disable per-session analytics report on exit (default enabled).
      // Commander sets options.analyticsReport = false only when --no-analytics-report is passed.
      if (options.analyticsReport === false) {
        providerEnv.CODEMIE_SESSION_ANALYTICS_REPORT = '0';
      }

      // Serialize full profile config for proxy plugins (read once at CLI level)
      providerEnv.CODEMIE_PROFILE_CONFIG = JSON.stringify(config);

      // Resume ownership check — after providerEnv is built so we can extend it
      //
      // options.resume only reflects the CodeMie `--resume <id>` flag. Some agents
      // (e.g. Codex) also accept a native positional `resume <id>` invocation, which
      // Commander's catch-all [args...] absorbs without populating options.resume.
      // Ask the adapter to recognize its own native form so the ownership check still
      // applies to it.
      let nativeResumeId: string | undefined;
      if (!options.resume) {
        try {
          nativeResumeId = this.adapter.extractNativeResumeId?.(args);
        } catch (error) {
          logger.debug('[AgentCLI] Native resume id extraction failed; proceeding without validation', {
            agent: this.adapter.name,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }

      // Strip only control characters before using the value in output.
      // Native resume commands may accept non-UUID identifiers (slugs, ticket IDs, etc.),
      // so we must not validate the format here.
      const resumeId = ((options.resume as string | undefined) ?? nativeResumeId ?? '').replace(/\p{Cc}/gu, '');
      providerEnv[RESUME_SESSION_ENV_KEY] = resumeId;
      providerEnv[CONTINUE_SESSION_ENV_KEY] = this.adapter.continuesNativeSession?.(args) ? '1' : '';

      if (options.resume || nativeResumeId) {
        const resolveResumeOwnership = this.adapter.resolveResumeOwnership?.bind(this.adapter);

        if (resolveResumeOwnership && resumeId) {
          let ownership: ResumeOwnershipResult | undefined;

          try {
            ownership = await resolveResumeOwnership({
              resumeId,
              cwd: process.cwd(),
              env: process.env,
            });
          } catch (error) {
            logger.debug('[AgentCLI] Resume ownership resolver failed; proceeding without validation', {
              agent: this.adapter.name,
              resumeId,
              error: error instanceof Error ? error.message : String(error),
            });
          }

          const isExternal = ownership?.supported === true && ownership.owned === false;

          if (isExternal) {
            const confirmed = await this.promptExternalResume(
              resumeId,
              ownership?.fallbackResumeCommand,
            );
            const { appendAuditEvent } = await import('./session/session-origin-audit.js');
            const auditData = {
              agent: this.adapter.name,
              resumeId,
              ...(ownership?.auditData ?? {}),
            };

            if (!confirmed) {
              appendAuditEvent('resume_blocked', auditData);
              process.exit(1);
            }

            // Inject into subprocess env — the spawned agent (and, transitively, the
            // `codemie hook` invocations it shells out to) reads this to persist the
            // session's origin, which is what actually gates ingestion. No same-process
            // env write is needed here: origin is persisted to the Session record before
            // any upload is attempted.
            Object.assign(providerEnv, buildResumeEnvOverride(true));
            appendAuditEvent('resume_external_confirmed', auditData);
            logger.info(`[AgentCLI] External resume confirmed for agent ${this.adapter.name}; session will not be synced`);
          }

          // The user may have passed an id the agent does not know (e.g. a CodeMie session id
          // shown by analytics). Hand the agent the native id the resolver mapped it to.
          // Only the `--resume` option is rewritten; a native positional resume stays as typed.
          const resolvedNativeId = ownership?.nativeResumeId?.replace(/\p{Cc}/gu, '');
          if (options.resume && resolvedNativeId && resolvedNativeId !== resumeId) {
            logger.info(`[AgentCLI] Resuming session ${resumeId} as native ${this.adapter.name} session ${resolvedNativeId}`);
            options.resume = resolvedNativeId;
            providerEnv[RESUME_SESSION_ENV_KEY] = resolvedNativeId;
          }
        }
      }

      // Set profile name in logger for log formatting
      logger.setProfileName(config.name || 'default');

      // Collect all arguments to pass to the agent
      const agentArgs = this.collectPassThroughArgs(args, options);

      // Debug logging
      logger.debug(`[AgentCLI] collected agentArgs: ${JSON.stringify(agentArgs)}`);

      // Run the agent (welcome message will be shown inside)
      await this.adapter.run(agentArgs, providerEnv, options.printConfig ? { dryRun: true } : undefined);
    } catch (error) {
      // Show user-friendly error message in console first
      const errorMessage = error instanceof Error ? error.message : String(error);
      console.error(chalk.red(`\n✗ Failed to run ${this.adapter.displayName}\n`));
      console.error(chalk.white(errorMessage));
      settingsSwitch?.printBackupNote();
      console.error('');

      // Log detailed error for debugging
      logger.error(`Failed to run ${this.adapter.displayName}:`, error);
      process.exit(1);
    }
  }

  /**
   * Handle health check command
   */
  private async handleHealthCheck(): Promise<void> {
    try {
      if (await this.adapter.isInstalled()) {
        const version = await this.adapter.getVersion();
        logger.success(`${this.adapter.displayName} is installed and ready`);
        if (version) {
          console.log(`Version: ${version}`);
        }
      } else {
        // Failure diagnostics go to stderr; the non-zero exit code is the
        // machine-readable signal for health-check callers.
        console.error(chalk.red(`\n✗ ${this.adapter.displayName} is not installed\n`));
        console.error(chalk.white('Install it with:\n'));
        console.error(chalk.cyan(`  ${getAgentInstallCommand(this.adapter.name)}\n`));

        // Windows-specific guidance for PATH refresh issue
        this.displayWindowsPathGuidance();

        process.exit(1);
      }
    } catch (error) {
      logger.error('Health check failed:', error);
      process.exit(1);
    }
  }

  /**
   * Handle framework initialization command
   */
  private async handleInit(framework: string | undefined, options: Record<string, unknown>): Promise<void> {
    try {
      // Import framework registry
      const { FrameworkRegistry } = await import('../../frameworks/index.js');

      // Handle --list flag
      if (options.list) {
        const frameworks = FrameworkRegistry.getFrameworksForAgent(this.adapter.name);

        if (frameworks.length === 0) {
          console.log(chalk.yellow('\n⚠️  No frameworks available for this agent\n'));
          return;
        }

        console.log(chalk.bold('\n📦 Available Frameworks:\n'));
        for (const fw of frameworks) {
          console.log(chalk.cyan(`  ${fw.metadata.name}`) + chalk.white(` - ${fw.metadata.description}`));
          if (fw.metadata.docsUrl) {
            console.log(chalk.gray(`    Docs: ${fw.metadata.docsUrl}`));
          }
        }
        console.log('');
        return;
      }

      // Framework name is required if not listing
      if (!framework) {
        console.log(chalk.red('\n✗ Framework name is required\n'));
        console.log(chalk.white('Usage:\n'));
        console.log(chalk.cyan(`  codemie-${this.adapter.name} init <framework>\n`));
        console.log(chalk.white('List available frameworks:\n'));
        console.log(chalk.cyan(`  codemie-${this.adapter.name} init --list\n`));
        process.exit(1);
      }

      // Get framework adapter
      const frameworkAdapter = FrameworkRegistry.getFramework(framework);
      if (!frameworkAdapter) {
        console.log(chalk.red(`\n✗ Unknown framework '${framework}'\n`));
        console.log(chalk.white('List available frameworks:\n'));
        console.log(chalk.cyan(`  codemie-${this.adapter.name} init --list\n`));
        process.exit(1);
      }

      // Check if agent is supported by framework
      const agentMapping = frameworkAdapter.getAgentMapping(this.adapter.name);
      if (!agentMapping) {
        console.log(chalk.red(`\n✗ Framework '${framework}' does not support agent '${this.adapter.name}'\n`));
        const supportedAgents = frameworkAdapter.metadata.supportedAgents || [];
        if (supportedAgents.length > 0) {
          console.log(chalk.white(`Supported agents: ${supportedAgents.join(', ')}\n`));
        }
        process.exit(1);
      }

      // Initialize framework
      await frameworkAdapter.init(this.adapter.name, {
        force: options.force as boolean | undefined,
        projectName: options.projectName as string | undefined,
        cwd: process.cwd(),
        preset: options.interactive ? 'interactive' : options.preset,
        bmadChannel: options.bmadChannel,
        bmadModules: options.bmadModules,
        bmadTools: options.bmadTools,
        bmadSet: options.bmadSet
      });

    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      console.error(chalk.red(`\n✗ Framework initialization failed\n`));
      console.error(chalk.white(errorMessage));
      console.error('');
      logger.error('Framework initialization failed:', error);
      process.exit(1);
    }
  }


  /**
   * Collect pass-through arguments from Commander options
   */
  private collectPassThroughArgs(
    args: string[],
    options: Record<string, unknown>
  ): string[] {
    const agentArgs = [...args];
    // Config-only options (not passed to agent, handled by CodeMie CLI)
    const configOnlyOptions = ['profile', 'provider', 'apiKey', 'baseUrl', 'timeout', 'model', 'silent', 'status', 'jwtToken', 'reasoningEffort', 'analyticsReport'];

    for (const [key, value] of Object.entries(options)) {
      // Skip config-only options (handled by CodeMie CLI layer)
      if (configOnlyOptions.includes(key)) continue;

      // Build flag key (--task or -t)
      const flagKey = key.length === 1 ? `-${key}` : `--${key}`;

      // Include all remaining options:
      // 1. Options with flagMappings (will be transformed in BaseAgentAdapter)
      // 2. Unknown options (allowUnknownOption enabled, pass through as-is)
      agentArgs.push(flagKey);

      if (value !== true && value !== undefined) {
        agentArgs.push(String(value));
      }
    }

    return agentArgs;
  }

  /**
   * Get agent metadata (single source of truth)
   */
  private getAgentMetadata() {
    const metadataMap: Record<string, typeof ClaudePluginMetadata> = {
      'claude': ClaudePluginMetadata,
      [BUILTIN_AGENT_NAME]: CodeMieCodePluginMetadata,
      'gemini': GeminiPluginMetadata,
      'opencode': OpenCodePluginMetadata,
      'claude-acp': ClaudeAcpPluginMetadata,
      'codex': CodexPluginMetadata,
      'codex-acp': CodexAcpPluginMetadata,
      'gemini-acp': GeminiAcpPluginMetadata,
      'agy': AgyPluginMetadata,
      'agy-acp': AgyAcpPluginMetadata,
      'opencode-acp': OpenCodeAcpPluginMetadata,
      'kimi': KimiPluginMetadata,
      'kimi-acp': KimiAcpPluginMetadata,
      'pi': PiPluginMetadata,
      'openwiki': OpenWikiPluginMetadata,
      'copilot-cli': CopilotCliPluginMetadata,
    };
    return metadataMap[this.adapter.name];
  }

  /**
   * Validate provider and model compatibility
   */
  private validateCompatibility(config: CodeMieConfigOptions, modelOverridden = false): boolean {
    const metadata = this.getAgentMetadata();
    if (!metadata) {
      logger.error(`Unknown agent '${this.adapter.name}'`);
      return false;
    }

    const provider = config.provider || 'unknown';
    const model = config.model || 'unknown';

    // Check provider compatibility (skip when empty — agent manages its own auth)
    if (metadata.supportedProviders.length > 0 && !metadata.supportedProviders.includes(provider)) {
      logger.error(`Provider '${provider}' is not supported by ${this.adapter.displayName}`);
      console.log(chalk.white(`\nSupported providers: ${metadata.supportedProviders.join(', ')}`));
      console.log(chalk.white('\nOptions:'));
      console.log(chalk.white('  1. Run setup to choose a different provider: ') + chalk.cyan('codemie setup'));
      return false;
    }

    // Check model compatibility
    const blockedPatterns = metadata.blockedModelPatterns || [];
    const isBlocked = blockedPatterns.some(pattern => pattern.test(model));

    if (isBlocked) {
      logger.error(`Model '${model}' is not compatible with ${this.adapter.displayName}`);
      console.log(chalk.white('\nOptions:'));

      // Get recommended models from agent metadata
      const recommendedModels = metadata.recommendedModels;

      if (recommendedModels && recommendedModels.length > 0) {
        // recommendedModels entries may be family tokens (e.g. "sonnet") rather
        // than literal ids, so these are shown as category hints, not a
        // guaranteed-valid --model value — point to `codemie models list` for
        // an actual current id instead of asserting one here.
        const modelExamples = recommendedModels.slice(0, 3).join(', ');
        const command = getAgentLauncherCommand(this.adapter.name);

        console.log(chalk.white(`  1. ${this.adapter.displayName} requires compatible models (e.g., ${modelExamples})`));
        console.log(chalk.white('  2. Update profile: ') + chalk.cyan('codemie setup'));
        console.log(chalk.white(`  3. See available models: `) + chalk.cyan('codemie models list'));
        console.log(chalk.white(`  4. Override for this session: ${command} --model <model-id>`));

        // When the agent has 2+ models, point at the in-place switch
        // command too — it's narrower than --model (only ever offers this
        // profile's own list) and persists, unlike the one-off override above.
        if (resolveProfileModels(config, this.adapter.name).length >= 2) {
          console.log(chalk.white('  Or run: ') + chalk.cyan(this.modelsSwitchCommand(config)) + chalk.white(' to pick a compatible model from this profile.'));
        }
      } else {
        console.log(chalk.white('  1. Update profile: ') + chalk.cyan('codemie setup'));
      }

      return false;
    }

    // Persisted active model vs the launching harness (EPMCDME-15641). Only a model that
    // classifies as `incompatible` acts; `unverified` and unrestricted agents print nothing.
    if (!modelOverridden && config.model) {
      return this.checkHarnessCompatibility(config, config.model);
    }

    return true;
  }

  /**
   * A per-agent profile (`agentModels`, set up by `codemie setup`) blocks the launch on a mismatch;
   * a legacy profile only gets a warning, because nothing was ever validated for it.
   */
  private checkHarnessCompatibility(config: CodeMieConfigOptions, model: string): boolean {
    const agentSet = resolveAgentModelSet(config, this.adapter.name);
    const opts = { confirmedModels: agentSet?.confirmedModels, provider: config.provider };
    if (classifyModelForAgent(this.adapter.name, model, opts) !== 'incompatible') {
      return true;
    }

    const name = this.adapter.displayName;
    const siblings = resolveProfileModels(config, this.adapter.name).filter(
      id => id !== model && classifyModelForAgent(this.adapter.name, id, opts) !== 'incompatible'
    );
    const isPerAgentProfile = Boolean(config.agentModels);

    // stderr only: stdout is parsed by ACP/SDK/CI callers, and a legacy profile continues to launch.
    if (isPerAgentProfile) {
      logger.error(`Active model '${model}' is not compatible with ${name}`);
    } else {
      console.error(chalk.yellow(`\n⚠ Active model '${model}' does not look compatible with ${name}; it may fail at launch.`));
    }

    if (siblings.length > 0) {
      console.error(chalk.white(`Compatible models on this profile: ${siblings.join(', ')}`));
      console.error(chalk.white('Run ') + chalk.cyan(this.modelsSwitchCommand(config)) + chalk.white(' to pick one.'));
    } else {
      console.error(chalk.white(`No model on this profile works with ${name}. Run `) + chalk.cyan('codemie setup') + chalk.white(' to add one.'));
    }

    return !isPerAgentProfile;
  }

  /** `codemie models switch`, scoped to this agent when the profile sets models per agent. */
  private modelsSwitchCommand(config: CodeMieConfigOptions): string {
    return resolveAgentModelSet(config, this.adapter.name)
      ? `codemie models switch --agent ${this.adapter.name.replace(/-acp$/, '')}`
      : 'codemie models switch';
  }

  private async promptExternalResume(
    sessionId: string,
    fallbackResumeCommand?: string,
  ): Promise<boolean> {
    const fallbackLine = fallbackResumeCommand
      ? `Use '${fallbackResumeCommand}' to resume without CodeMie tracking.\n`
      : 'Resume without CodeMie tracking using the native agent CLI.\n';

    if (shouldBlockNonInteractiveResume()) {
      console.error(
        chalk.red(`\n✗ Session ${sessionId} was not created through CodeMie.\n`) +
        chalk.white('Non-interactive mode: resume blocked.\n') +
        chalk.white(fallbackLine)
      );
      return false;
    }

    const { createInterface } = await import('node:readline');
    const rl = createInterface({ input: process.stdin, output: process.stdout });

    const wrapperCommand = this.adapter.name.startsWith('codemie-')
      ? this.adapter.name
      : `codemie-${this.adapter.name}`;

    console.log(chalk.yellow(`\n⚠  Warning: Session ${sessionId} was not created through CodeMie.`));
    console.log(chalk.white('If you continue:'));
    console.log(chalk.white('  • This session will NOT be tracked as a CodeMie session — no CodeMie session metrics, no transcript sync, and it will not appear in CodeMie Analytics.'));
    console.log(chalk.white(`  • API calls still route through the CodeMie proxy while using ${wrapperCommand}, so usage will still be logged/billed there.\n`));
    console.log(chalk.dim(
      fallbackResumeCommand
        ? `To resume without any CodeMie tracking, use: ${fallbackResumeCommand}\n`
        : 'To resume without any CodeMie tracking, use the native agent CLI.\n'
    ));

    try {
      const answer = await new Promise<string>((resolve) => {
        rl.question(chalk.yellow('Continue with CodeMie? (y/N): '), resolve);
      });
      return answer.trim().toLowerCase() === 'y';
    } finally {
      rl.close();
    }
  }

  /**
   * Handle a bare `--version` / `-V` invocation by reporting the DOWNSTREAM
   * agent version rather than the CodeMie wrapper version.
   *
   * External tooling (e.g. t3code) shells out to `codemie-<agent> --version` to
   * decide whether the underlying harness is a supported version and whether it
   * needs an update. It must therefore see the agent's own version on stdout and
   * nothing else — no banner, no colour, no wrapper version.
   *
   * IMPORTANT: this is deliberately NOT registered via Commander's `.version()`,
   * because resolving the agent version is async and Commander's version handler
   * is synchronous. That makes `run()` the SOLE entry point for version handling:
   * calling `this.program.parseAsync()` directly (in a test or a future refactor)
   * bypasses this interception and silently reverts to wrapper-version output.
   * Route every invocation through `run()`.
   *
   * @param argv - Raw process argv (node + script + args)
   * @returns true when the invocation was handled and the caller must stop
   */
  private async tryHandleVersionRequest(argv: string[]): Promise<boolean> {
    const args = argv.slice(2); // strip node + script

    // Only intercept when a version flag is the sole argument. A raw scan for
    // `--version` anywhere would hijack invocations that merely carry the flag
    // (e.g. `codemie-<agent> run --version`) and exit early instead of
    // forwarding them to the downstream agent.
    const isVersionOnlyRequest =
      args.length === 1 && (args[0] === '--version' || args[0] === '-V');

    if (!isVersionOnlyRequest) {
      return false;
    }

    let agentVersion: string | null = null;
    try {
      agentVersion = await this.adapter.getVersion();
    } catch (error) {
      // Adapters are expected to swallow exec/spawn failures and return null,
      // but a throwing adapter must not surface as an unhandled rejection.
      logger.debug(`[AgentCLI] getVersion() threw while resolving agent version: ${error instanceof Error ? error.message : String(error)}`);
      agentVersion = null;
    }

    if (agentVersion !== null) {
      console.log(agentVersion);
      return true;
    }

    // No agent version available. Distinguish the two reasons, because a
    // version-checking caller must not be handed a plausible-but-wrong number:
    //   - agent missing  -> reporting the CodeMie wrapper version here would be
    //     read as the agent's own version (e.g. "Gemini CLI 0.14.1") and silently
    //     produce a bogus supported/needs-update verdict. Stay silent on stdout
    //     and fail, so the caller sees the agent as unavailable.
    //   - agent present but versionless (built-in agents, ACP adapters that
    //     intentionally report no version) -> the wrapper version is the only
    //     meaningful answer, so keep `--version` parseable.
    let installed = false;
    try {
      installed = await this.adapter.isInstalled();
    } catch (error) {
      logger.debug(`[AgentCLI] isInstalled() threw while resolving agent version: ${error instanceof Error ? error.message : String(error)}`);
    }

    if (!installed) {
      console.error(chalk.red(`✗ ${this.adapter.displayName} is not installed`));
      console.error(chalk.white(`  Install it with: ${getAgentInstallCommand(this.adapter.name)}`));
      process.exitCode = 1;
      return true;
    }

    console.log(this.version);
    return true;
  }

  /**
   * One stderr line on every invocation of a retired agent's launcher, --help and
   * --version included. stdout stays clean for callers that parse it (ACP among them).
   */
  private printDeprecationNotice(): void {
    if (this.retiredLauncherNotice) {
      deprecateRunningReplacement(this.retiredLauncherNotice);
    }
  }

  /**
   * Run the CLI
   */
  async run(argv: string[]): Promise<void> {
    this.printDeprecationNotice();

    // Auth validation and SSO re-login use global fetch before the adapter runs.
    installSystemProxyDispatcher();

    if (await this.tryHandleVersionRequest(argv)) {
      // Return instead of process.exit(0): when stdout is a pipe (which is
      // exactly how t3code and other wrappers read us) writes are asynchronous,
      // and exiting immediately can truncate the version line. Letting run()
      // return lets Node drain stdout and exit 0 on its own.
      return;
    }

    await this.program.parseAsync(argv);
  }
}

export function buildResumeEnvOverride(isExternal: boolean): Record<string, string> {
  return isExternal ? { [SESSION_ORIGIN_ENV_KEY]: SESSION_ORIGIN.EXTERNAL_RESUME } : {};
}

export function shouldBlockNonInteractiveResume(): boolean {
  return !process.stdin.isTTY || process.env.CODEMIE_NO_PROMPTS === '1';
}
