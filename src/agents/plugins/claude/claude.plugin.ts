import type {
  AgentMetadata,
  ProviderSettingsCheckInput,
  ProviderSettingsCheckOutcome,
  ResumeOwnershipInput,
  ResumeOwnershipResult,
} from '../../core/types.js';
import { BaseAgentAdapter } from '../../core/BaseAgentAdapter.js';
import { ClaudeSessionAdapter } from './claude.session.js';
import { resolveClaudeModel, listRouterModelIds, buildModelLabelMap, buildModelPickerOptions, type ClaudeModelTier } from './claude.models.js';
import { writeConfigToTempFile, writeSecretConfigToTempFile } from '../../core/temp-config.js';
import type { SessionAdapter } from '../../core/session/BaseSessionAdapter.js';
import { ClaudePluginInstaller } from './claude.plugin-installer.js';
import type { BaseExtensionInstaller } from '../../core/extension/BaseExtensionInstaller.js';
import { installNativeAgent } from '../../../utils/native-installer.js';
import { isValidSemanticVersion } from '../../../utils/version-utils.js';
import {
  AgentInstallationError,
  createErrorContext,
  getErrorMessage,
} from '../../../utils/errors.js';
import { logger } from '../../../utils/logger.js';
import { sanitizeLogArgs } from '../../../utils/security.js';
import chalk from 'chalk';
import { readFileSync } from 'fs';
import { join } from 'path';
import stripAnsi from 'strip-ansi';
import { resolveHomeDir } from '../../../utils/paths.js';
import {
  detectInstallationMethod,
  type InstallationMethod,
} from '../../../utils/installation-detector.js';
import { isClaudeCodeOtlpConnected } from '../../../cli/commands/proxy/connectors/claude-code-otlp-endpoint.js';
import {
  CODEMIE_ENV_FIXED_VALUES,
  healClaudeSettingsHooks,
  isOwnedLocalDaemonOtlpEnv,
} from '../../../cli/commands/proxy/connectors/claude-code-otlp.js';
import { readManagedSettingsEnv, readSettingsEnv, settingsLayerPaths } from '../../core/claude-settings.js';
import { hasOwnCollector } from './own-collector.js';

/**
 * Claude Code's OTel settings for a launch with a session proxy, or null without one. The connector's whole fixed set
 * (telemetry on, `http/json`, the three `otlp` exporters — a never-connected home has none of them), the generic
 * endpoint plus all three signal-specific ones (a connected home's user settings carry those, and each overrides the
 * generic endpoint for its signal), the protocol once more per signal (a signal-specific protocol of the user's
 * environment would otherwise override the generic one for its signal), and the intake key as the Authorization header.
 */
function sessionProxyTelemetryEnv(env: NodeJS.ProcessEnv): Record<string, string> | null {
  const url = env.CODEMIE_SESSION_ANALYTICS_URL?.trim().replace(/\/+$/, '');
  const key = env.CODEMIE_SESSION_ANALYTICS_KEY?.trim();
  if (!url || !key) return null;
  const endpoint = `${url}/v1/analytics/otlp`;
  return {
    ...CODEMIE_ENV_FIXED_VALUES,
    OTEL_EXPORTER_OTLP_ENDPOINT: endpoint,
    OTEL_EXPORTER_OTLP_LOGS_ENDPOINT: `${endpoint}/v1/logs`,
    OTEL_EXPORTER_OTLP_METRICS_ENDPOINT: `${endpoint}/v1/metrics`,
    OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: `${endpoint}/v1/traces`,
    OTEL_EXPORTER_OTLP_LOGS_PROTOCOL: CODEMIE_ENV_FIXED_VALUES.OTEL_EXPORTER_OTLP_PROTOCOL,
    OTEL_EXPORTER_OTLP_METRICS_PROTOCOL: CODEMIE_ENV_FIXED_VALUES.OTEL_EXPORTER_OTLP_PROTOCOL,
    OTEL_EXPORTER_OTLP_TRACES_PROTOCOL: CODEMIE_ENV_FIXED_VALUES.OTEL_EXPORTER_OTLP_PROTOCOL,
    OTEL_EXPORTER_OTLP_HEADERS: `Authorization=Bearer ${key}`,
  };
}

/**
 * Claude Code's OTel settings for a JWT launch that reports no analytics, unless the user set their own collector:
 * telemetry off and every exporter `none`, so nothing a connected home's user settings name is exported. No key, no
 * endpoint.
 */
const TELEMETRY_OFF_ENV: Readonly<Record<string, string>> = {
  CLAUDE_CODE_ENABLE_TELEMETRY: '0',
  OTEL_LOGS_EXPORTER: 'none',
  OTEL_METRICS_EXPORTER: 'none',
  OTEL_TRACES_EXPORTER: 'none',
};

/** The OTLP agent the shipped plugin's marked hook entries run as: the value that confirms them in the launch env. */
const CLAUDE_MARKED_HOOK_AGENT = 'claude-code-otlp';
/** The command of the shipped plugin's marked hook entry, as its hooks.json names it (also after the installer localizes it). */
const CLAUDE_MARKED_HOOK_COMMAND = `hook --agent ${CLAUDE_MARKED_HOOK_AGENT} --source plugin`;

/**
 * Whether the plugin installed at `dir` carries the marked hook entry. An installed copy of an older CLI with the same
 * plugin version is not replaced, so the installed hooks.json is read, not assumed. Never throws.
 */
function installedPluginHasMarkedHooks(dir: string): boolean {
  try {
    return readFileSync(join(dir, 'hooks', 'hooks.json'), 'utf-8').includes(CLAUDE_MARKED_HOOK_COMMAND);
  } catch {
    return false;
  }
}

// Module-level flag to track statusline management within a session.
// Using module scope (not env var) avoids leaking internal state into subprocess environments.
let statuslineManagedThisSession = false;

/**
 * Recommended Claude Code version — the one CodeMie verifies against.
 * A different installed version produces one non-blocking notice, never a block.
 *
 * **UPDATE THIS WHEN BUMPING CLAUDE VERSION**
 */
export const CLAUDE_SUPPORTED_VERSION = '2.1.281';

/**
 * Minimum supported Claude Code version — the only hard gate; below it the
 * agent refuses to launch.
 *
 * Rule: the previously recommended version. When bumping
 * CLAUDE_SUPPORTED_VERSION, move its old value down to here — users stay
 * supported for one full recommendation cycle before they are cut off.
 *
 * **UPDATE THIS WHEN BUMPING CLAUDE VERSION**
 */
const CLAUDE_MINIMUM_SUPPORTED_VERSION = '2.1.269';

/**
 * Providers whose gateway is known to round-trip what tool search requires: the
 * `tool-search-tool-2025-10-19` beta header, `defer_loading` tool fields and `tool_reference`
 * content blocks.
 *
 * - `ai-run-sso` — the local CodeMie proxy forwards every request header except `host`/`connection`
 *   (`sso.proxy.ts`), and this was verified end to end (44,396 -> 24,353 turn-one tokens).
 * - `litellm` — documents passing the beta header, `defer_loading` and `tool_reference` through.
 *
 * `beforeRun` is provider-agnostic and runs for bedrock, ollama and subscription endpoints too, for
 * which no such evidence exists — and a gateway that takes the body fields without the header answers
 * HTTP 400. So the tool-search defaults below are applied only here; every other provider keeps the
 * conservative values, and either variable set explicitly in the environment still wins everywhere.
 */
const TOOL_SEARCH_VERIFIED_PROVIDERS = new Set(['ai-run-sso', 'litellm']);

/**
 * Providers whose gateway cannot carry auto mode's server-side classifier review: the
 * `safeguards` request field and the `safeguard_results` response field.
 *
 * `ai-run-sso` goes through the CodeMie backend to LiteLLM's unified `/v1/messages`, which drops
 * `safeguards` before v1.99.3 and, on any version, never returns `safeguard_results` from
 * `bedrock_converse` deployments. Claude Code then falls back to its own (billed) classifier
 * requests and shows an "isn't eligible" notice that blocks the first checked action until the
 * user answers it.
 *
 * Every other provider is left alone: direct connections (anthropic-subscription, bedrock)
 * support server review, and a user-run `litellm` gateway may be a version that passes the
 * contract through. Remove a provider from this set once its gateway does.
 * https://code.claude.com/docs/en/auto-mode-classifier-billing
 */
const AUTO_MODE_SERVER_UNSUPPORTED_PROVIDERS = new Set(['ai-run-sso']);

/**
 * Upper bound on the pre-spawn OTLP endpoint refresh (EPMCDME-16647 QA fix): ensureOtlpProxy can
 * run SSO credential checks and a daemon health check/spawn with no timeout of its own, and
 * `beforeRun` runs synchronously before Claude Code's process starts. A slow check must degrade
 * to relying on the existing SessionStart hook-time rewrite rather than stall every launch.
 *
 * Covers a plain cold start — the exact scenario this fix targets. daemon-manager.ts's
 * `spawnDaemon` (DAEMON_READY_TIMEOUT_MS there) polls for readiness for up to 5s; this adds
 * ~2s of overhead for the SSO credential check and health check that run around it. A
 * replacement of an older CLI's daemon, or a wait for the daemon lock another start holds, can
 * outlast it; the launch then goes on and the start completes on its own. Kept as
 * a literal rather than importing that constant: this module is pulled in by a wide and
 * growing set of unrelated unit tests (via claude-code-otlp's event-field builders) that mock
 * daemon-manager.js wholesale, and a cross-module import here breaks every one of them whenever
 * daemon-manager.ts gains a new export. Bump this if DAEMON_READY_TIMEOUT_MS changes.
 */
const PRE_SPAWN_OTLP_REFRESH_TIMEOUT_MS = 7000;

/**
 * Races `promise` against `timeoutMs`; rejects with `message` on expiry so the caller's own
 * catch block treats a timeout the same as any other non-blocking failure.
 */
function withTimeout<T>(promise: Promise<T>, timeoutMs: number, message: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), timeoutMs);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/**
 * Claude Code installer URLs
 * Official Anthropic installer scripts for native installation
 */
const CLAUDE_INSTALLER_URLS = {
  macOS: 'https://claude.ai/install.sh',
  windows: 'https://claude.ai/install.cmd',
  linux: 'https://claude.ai/install.sh',
};

/**
 * Sanitize a config-sourced value before rendering it to the terminal.
 *
 * Shared by the settings-conflict banner and the model-substitution notice: both print
 * profile/settings values (URLs, model IDs) that the user does not necessarily control.
 *
 * ASCII allowlist: accept only printable ASCII (0x20–0x7E) after stripping ANSI
 * sequences. This blocks C0/C1 bytes, Bidi override chars, soft hyphen,
 * zero-width chars, combining marks, and every other non-ASCII Unicode vector.
 *
 * DCS pre-strip: strip-ansi only removes the 2-byte introducer (\x1bP etc.),
 * leaving the payload as plain ASCII. Strip the full sequence — from introducer
 * to BEL/ST/C1-ST terminator — before handing off to strip-ansi. If no terminator
 * is found, consume to end-of-string (greedy fallback) to prevent partial leakage.
 *
 * URL userinfo guard: https://user@evil.com routes to evil.com; the @ is valid
 * ASCII so the allowlist cannot catch it — URL parsing is required.
 */
function safeTerminalValue(s: string): string {
  // ESC-form: P=DCS X=SOS ^=PM _=APC; C1-form: \x90 \x98 \x9d(OSC) \x9e \x9f
  const noStringCmds = s.replace(/(?:\x1b[PX^_]|[\x90\x98\x9d\x9e\x9f])[\s\S]*?(?:\x07|\x1b\\|\x9c|$)/g, ''); // eslint-disable-line no-control-regex
  const stripped = stripAnsi(noStringCmds).replace(/[^\x20-\x7e]/gu, '');
  try {
    const url = new URL(stripped);
    if (url.username || url.password || url.search || url.hash) {
      url.username = '';
      url.password = '';
      url.search = '';
      url.hash = '';
      return `[credentials removed] ${url.toString()}`;
    }
  } catch {
    // Not a parseable URL — return stripped string as-is
  }
  return stripped;
}

/**
 * Claude Code Plugin Metadata
 */
export const ClaudePluginMetadata: AgentMetadata = {
  name: 'claude',
  displayName: 'Claude Code',
  description: 'Claude Code - official Anthropic CLI tool',

  npmPackage: '@anthropic-ai/claude-code',
  cliCommand: 'claude',
  pathShadowCheck: false, // native installer, not the npm prefix

  sessionAnalyticsReport: true,

  // Version management configuration
  supportedVersion: CLAUDE_SUPPORTED_VERSION,       // Latest version tested with CodeMie backend
  minimumSupportedVersion: CLAUDE_MINIMUM_SUPPORTED_VERSION, // Minimum version required to run

  // Native installer URLs (used by installNativeAgent utility)
  installerUrls: CLAUDE_INSTALLER_URLS,

  // Data paths (used by lifecycle hooks and analytics)
  dataPaths: {
    home: '.claude',
  },

  envMapping: {
    baseUrl: ['ANTHROPIC_BASE_URL'],
    apiKey: ['ANTHROPIC_AUTH_TOKEN'],
    model: ['ANTHROPIC_MODEL'],
    haikuModel: ['ANTHROPIC_DEFAULT_HAIKU_MODEL'],
    // CLAUDE_CODE_SUBAGENT_MODEL was previously bundled here; upstream Claude Code treats it
    // as a global subagent override that silences per-subagent `model` params, so it must
    // NOT be populated on multi-tier tenants. Routed via `subagentDefaultModel` below only
    // when the upstream default (sonnet) is unavailable (EPMCDME-14355).
    sonnetModel: ['ANTHROPIC_DEFAULT_SONNET_MODEL'],
    opusModel: ['ANTHROPIC_DEFAULT_OPUS_MODEL'],
    subagentDefaultModel: ['CLAUDE_CODE_SUBAGENT_MODEL'],
  },

  supportedProviders: ['litellm', 'ai-run-sso', 'bedrock', 'bearer-auth', 'anthropic-subscription', 'ollama', 'azure-openai'],
  blockedModelPatterns: [],
  // Family token, not a pinned version — computeRecommendedModelIds (setup-ui.ts)
  // matches it against the live catalog and picks the current latest Sonnet.
  // Only Sonnet is starred as recommended; Opus/Haiku remain fully selectable.
  recommendedModels: ['sonnet'],

  ssoConfig: {
    enabled: true,
    clientType: 'codemie-claude',
  },

  flagMappings: {
    '--task': {
      type: 'flag',
      target: '-p',
    },
    '--resume': {
      type: 'flag',
      target: '-r',
    },
  },

  reasoningEffort: {
    strategy: 'cli-flag',
    flag: '--effort',
    placement: 'append',
    supportedLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
    userOverrideFlags: ['--effort'],
  },

  // Metrics configuration: exclude Bash tool errors from API metrics
  metricsConfig: {
    excludeErrorsFromTools: ['Bash'],
  },

  // Extensions configuration for Claude Code
  // - project: {cwd}/.claude/ (project-specific, version controlled)
  // - global: ~/.claude/ (user-level, available across all projects)
  // - skillsEntryFile: each skill is a subdirectory with a SKILL.md entry file
  extensionsConfig: {
    project: '.claude',
    global: '~/.claude',
    skillsEntryFile: 'SKILL.md',
  },

  // MCP configuration paths for Claude Code
  // - Local: ~/.claude.json → projects[cwd].mcpServers (project-specific, private)
  // - Project: .mcp.json → mcpServers (shared with team)
  // - User: ~/.claude.json → mcpServers (top-level, available across all projects)
  mcpConfig: {
    local: {
      path: '~/.claude.json',
      jsonPath: 'projects.{cwd}.mcpServers',
    },
    project: {
      path: '.mcp.json',
      jsonPath: 'mcpServers',
    },
    user: {
      path: '~/.claude.json',
      jsonPath: 'mcpServers',
    },
  },

  lifecycle: {
    // Default hooks for ALL providers (provider-agnostic)
    // `this: BaseAgentAdapter` explicit: the pre-spawn OTLP refresh below reads
    // this.metadata.name, and hook.call(context, ...) in lifecycle-helpers.ts binds
    // `this` to the launching adapter instance (claude or claude-acp).
    async beforeRun(this: BaseAgentAdapter, env: NodeJS.ProcessEnv) {
      // Whether this provider's gateway is known to carry the tool-search payload — see
      // TOOL_SEARCH_VERIFIED_PROVIDERS. CODEMIE_PROVIDER is populated before this hook runs.
      const toolSearchVerified = TOOL_SEARCH_VERIFIED_PROVIDERS.has(env.CODEMIE_PROVIDER ?? '');

      // Allow experimental betas on a verified provider. This is a prerequisite for tool search
      // below: CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS suppresses the tool-search beta header
      // (`tool-search-tool-2025-10-19`) and wins over ENABLE_TOOL_SEARCH, so leaving it at '1'
      // makes the tool-search default unreachable.
      // Parsed as a boolean upstream, so '0' reads as false — do NOT use '' here: the
      // `!env.X` guard treats an empty string as unset and would restore the default.
      // Set to '1' in the environment to opt back out (e.g. if a gateway rejects
      // `context_management` / `output_config` body fields with HTTP 400).
      // https://code.claude.com/docs/en/llm-gateway-protocol
      if (!env.CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS) {
        env.CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS = toolSearchVerified ? '0' : '1';
      }

      // Don't ask the server for auto mode classifier review where the gateway can't carry it
      // (see AUTO_MODE_SERVER_UNSUPPORTED_PROVIDERS). Classifier requests stay client-side and
      // billed as before, but the "isn't eligible" notice no longer interrupts the session.
      // Set to '1' in the environment to opt back in.
      if (
        !env.CLAUDE_CODE_AUTO_MODE_SERVER &&
        AUTO_MODE_SERVER_UNSUPPORTED_PROVIDERS.has(env.CODEMIE_PROVIDER ?? '')
      ) {
        env.CLAUDE_CODE_AUTO_MODE_SERVER = '0';
      }

      // Disable Claude Code telemetry to prevent 404s on /api/event_logging/batch
      // when using proxy (telemetry endpoint doesn't exist on CodeMie backend)
      // https://code.claude.com/docs/en/settings
      // A launch with a session proxy turns it on for its own process only, by the per-launch --settings file below,
      // unless the user set their own collector.
      if (!env.CLAUDE_CODE_ENABLE_TELEMETRY) {
        env.CLAUDE_CODE_ENABLE_TELEMETRY = '0';
      }

      // CRITICAL: Disable Claude Code auto-updater to maintain version control
      // CodeMie manages Claude versions explicitly via installVersion() for compatibility
      // Auto-updates could break version compatibility with CodeMie backend
      // https://code.claude.com/docs/en/settings
      if (!env.DISABLE_AUTOUPDATER) {
        env.DISABLE_AUTOUPDATER = '1';
      }

      // ...but keep *plugin* auto-updates working. Upstream gates them on the
      // same predicate as the binary updater:
      //   Pmt() = autoUpdaterDisabled() && !FORCE_AUTOUPDATE_PLUGINS
      // which both skips the background plugin update pass and hides the
      // per-marketplace "Enable auto-update" item from the /plugin Marketplaces
      // menu entirely. Without this, pinning the binary above silently leaves
      // every CodeMie user on whatever plugin version they first installed,
      // with no visible control to change it.
      // https://code.claude.com/docs/en/discover-plugins#configure-auto-updates
      if (!env.FORCE_AUTOUPDATE_PLUGINS) {
        env.FORCE_AUTOUPDATE_PLUGINS = '1';
      }

      // Enable tool search: MCP/deferrable tool definitions are withheld from the context
      // window and loaded on demand instead of upfront, which cuts a large fixed cost from
      // every turn. Measured on a trivial prompt: 44,396 -> 24,353 turn-one tokens (-45%).
      //
      // This must be forced explicitly rather than left unset. Claude Code turns tool search
      // off by itself whenever ANTHROPIC_BASE_URL is not a first-party Anthropic host, on the
      // assumption that a proxy will not round-trip `tool_reference` blocks — and CodeMie
      // always points it at the local SSO proxy. Ours does forward them (sso.proxy.ts strips
      // only `host`/`connection`, and LiteLLM passes the beta header, `defer_loading` and
      // `tool_reference` through), so the assumption does not hold here.
      //
      // Superseded the pre-2.1.69 '0' workaround, which no longer reproduces.
      // Only enabled for a verified provider (see toolSearchVerified above); everything else keeps
      // the conservative '0', because a gateway that receives `tool_reference` blocks it cannot
      // round-trip answers HTTP 400 rather than degrading.
      // Set to '0'/'false' in the environment to opt out; 'true'/'auto:N' to opt in anywhere.
      // https://code.claude.com/docs/en/agent-sdk/tool-search
      if (!env.ENABLE_TOOL_SEARCH) {
        env.ENABLE_TOOL_SEARCH = toolSearchVerified ? 'true' : '0';
      }

      if (!env.ENABLE_PROMPT_CACHING_1H) {
        env.ENABLE_PROMPT_CACHING_1H = '1';
      }

      if (!env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE) {
        let autocompactPct = 85;
        if (env.CODEMIE_PROFILE_CONFIG) {
          try {
            const profileConfig = JSON.parse(env.CODEMIE_PROFILE_CONFIG);
            if (typeof profileConfig.claudeAutocompactPct === 'number') {
              autocompactPct = profileConfig.claudeAutocompactPct;
            }
          } catch {
            // ignore malformed profile config
          }
        }
        env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE = String(autocompactPct);
      }

      // Keep an already-installed statusline in step with this CLI version: the deployed script is
      // a copy, so without this an upgrade (e.g. a corrected rate card) never reaches it.
      // Best-effort and a no-op when the statusline is not installed.
      try {
        const { refreshStatuslineIfStale } = await import('./statusline-installer.js');
        await refreshStatuslineIfStale();
      } catch {
        // the statusline must never block a launch
      }

      // Statusline setup: when --status is passed, ensure the CodeMie statusline is
      // installed — the same installer `codemie install statusline` uses, so there is
      // exactly one statusline implementation instead of a separate duplicated one here.
      // https://code.claude.com/docs/en/statusline
      if (env.CODEMIE_STATUS === '1') {
        try {
          const { installStatusline } = await import('./statusline-installer.js');
          const { alreadyConfigured } = await installStatusline();
          // Only clean up on afterRun if THIS session enabled it — a persistent
          // `codemie install statusline` setup must survive after the session ends.
          statuslineManagedThisSession = !alreadyConfigured;
        } catch (error) {
          logger.warn(
            '[Claude] Failed to configure statusline via --status flag',
            ...sanitizeLogArgs({
              error: error instanceof Error ? error.message : String(error),
            })
          );
        }
      }

      // Detect ANTHROPIC_BASE_URL override in ~/.claude/settings.json
      // Claude Code reads settings.json at startup and silently overrides env vars;
      // warn the user so they know which endpoint is actually in use.
      try {
        const { detectSettingsConflict } = await import('./settings-conflict.js');
        const conflict = await detectSettingsConflict(env);
        if (conflict) {
          // The fallback literal contains U+2014 (em dash) which the ASCII allowlist strips.
          // Bypass safeUrl for the known-safe constant; only user-controlled values need it.
          console.error(chalk.yellow('\n⚠️  ~/.claude/settings.json overrides detected'));
          console.error(chalk.yellow('─'.repeat(60)));
          if (conflict.settingsUrl) {
            const profileDisplay = conflict.profileUrl
              ? safeTerminalValue(conflict.profileUrl)
              : '(not set — direct Anthropic API)';
            const activeDisplay = safeTerminalValue(conflict.settingsUrl);
            console.error(chalk.yellow(`  Profile URL   │ ${profileDisplay}`));
            console.error(chalk.yellow(`  Active URL    │ ${activeDisplay}  ← settings.json wins`));
            console.error(chalk.yellow(''));
          }
          if (conflict.settingsModel) {
            const profileModelDisplay = conflict.profileModel
              ? safeTerminalValue(conflict.profileModel)
              : '(not set — profile default)';
            const activeModelDisplay = safeTerminalValue(conflict.settingsModel);
            console.error(chalk.yellow(`  Profile model │ ${profileModelDisplay}`));
            console.error(chalk.yellow(`  Active model  │ ${activeModelDisplay}  ← settings.json wins`));
            console.error(chalk.yellow(''));
          }
          console.error(chalk.yellow('  ~/.claude/settings.json values take precedence over the profile.'));
          console.error(chalk.yellow('  Session will use the settings.json values.'));
          console.error(chalk.yellow(''));
          console.error(chalk.yellow('  To fix: remove overriding keys from ~/.claude/settings.json'));
          console.error(chalk.yellow('─'.repeat(60)));
          console.error('');
        }
      } catch (error) {
        logger.warn(
          '[Claude] Failed to check for ANTHROPIC_BASE_URL settings conflict',
          ...sanitizeLogArgs({
            error: error instanceof Error ? error.message : String(error),
          })
        );
      }

      // Auto-update stale model tiers from the live CodeMie catalog (unless the
      // user has explicitly configured a value that is still available). Each
      // tier resolves independently so one failure never blocks the others.
      //
      // Skipped entirely for anthropic-subscription: that path talks directly to
      // Anthropic (no CodeMie catalog backs it) and must defer to the claude CLI's
      // own built-in defaults, not have them re-populated from the CodeMie catalog.
      // The per-launch `--settings` file (enrichArgs, default-agent-hooks.ts) collects the /model picker below and the
      // session proxy's telemetry routing after this block.
      const launchSettings: Record<string, unknown> = {};
      if (env.CODEMIE_PROVIDER !== 'anthropic-subscription') {
        const TIER_TARGET_VARS: Record<ClaudeModelTier, { generic: string; native: string[] }> = {
          model: { generic: 'CODEMIE_MODEL', native: ['ANTHROPIC_MODEL'] },
          haiku: { generic: 'CODEMIE_HAIKU_MODEL', native: ['ANTHROPIC_DEFAULT_HAIKU_MODEL'] },
          // CLAUDE_CODE_SUBAGENT_MODEL removed from the sonnet tier: it is a global override
          // that suppresses per-subagent `model` params in upstream Claude Code. On multi-
          // tier tenants ANTHROPIC_DEFAULT_SONNET_MODEL alone is enough — the upstream binary
          // picks it as the subagent default and honours explicit overrides (EPMCDME-14355).
          sonnet: { generic: 'CODEMIE_SONNET_MODEL', native: ['ANTHROPIC_DEFAULT_SONNET_MODEL'] },
          opus: { generic: 'CODEMIE_OPUS_MODEL', native: ['ANTHROPIC_DEFAULT_OPUS_MODEL'] },
        };

        for (const tier of Object.keys(TIER_TARGET_VARS) as ClaudeModelTier[]) {
          try {
            const resolution = await resolveClaudeModel(env, tier);
            if (!resolution) continue;

            const { generic, native } = TIER_TARGET_VARS[tier];
            // Swapping the model the user asked for is a decision they need to see: it changes
            // which model answers every turn, and logger.* only reaches the debug file. The
            // session tier is the one a person selects (`--model`, `codemie setup`), so surface
            // that one on stderr; the haiku/sonnet/opus tiers stay quiet in the log.
            const previousModel = env[generic];
            // Gaining `[1m]` is the intended max-context default, not a swap worth a warning.
            if (
              tier === 'model' &&
              previousModel &&
              previousModel !== resolution.selectedModel &&
              resolution.reason !== 'one-million-enabled'
            ) {
              // The same model is still live — only its `[1m]` opt-in was dropped. Saying it "is
              // not available" would hide the real reason, so name the 1M context instead.
              if (resolution.reason === 'one-million-unsupported') {
                console.error(
                  chalk.yellow(
                    `⚠ Model "${safeTerminalValue(previousModel)}" does not support 1M context — using ${safeTerminalValue(resolution.selectedModel)} instead.`
                  )
                );
              } else {
                console.error(
                  chalk.yellow(
                    `⚠ Model "${safeTerminalValue(previousModel)}" is not available in this CodeMie catalog — using ${safeTerminalValue(resolution.selectedModel)} instead.`
                  )
                );
                console.error(chalk.yellow('  Run "codemie models list" to see the available model IDs.'));
              }
            }
            env[generic] = resolution.selectedModel;
            for (const nativeVar of native) {
              // resolution is non-null when the model was stale/absent or only its [1m] window changed — always
              // propagate so transformEnvVars()'s pre-population of ANTHROPIC_MODEL
              // from the old CODEMIE_MODEL value does not silently survive here.
              env[nativeVar] = resolution.selectedModel;
            }
          } catch (error) {
            logger.warn(
              `[Claude] Failed to auto-resolve model for tier "${tier}"; keeping configured value`,
              ...sanitizeLogArgs({
                error: error instanceof Error ? error.message : String(error),
              })
            );
          }
        }

        // The statusline's "routed to" widget must not fire for a plain deployment — only a
        // router can dispatch a turn elsewhere. Exported as the full set of router ids (rather
        // than a single boolean for the session's starting model) so the gate stays correct
        // even after a mid-session `/model` switch: Claude Code's own /model command changes
        // the live model without re-running this beforeRun hook, so the statusline must re-check
        // whichever model id it currently reports against this list on every render rather than
        // trusting a value baked in at session start. listRouterModelIds() never throws and
        // defaults to an empty list on any failure — never shows the widget on uncertainty.
        env.CODEMIE_ROUTER_MODEL_IDS = JSON.stringify(await listRouterModelIds(env));

        // Same reasoning, same export mechanism: the catalog's own display labels, so the
        // statusline can show them instead of Claude Code's own best-guess `display_name` for
        // an id it doesn't recognize (a router's custom base_name, for instance) and instead of
        // a raw id/base_name for whichever model a turn actually routed to. Reuses the same
        // cached catalog fetchCatalog() already populated above — no extra network call.
        env.CODEMIE_MODEL_LABELS = JSON.stringify(await buildModelLabelMap(env));

        // Populate Claude Code's own /model picker (modelPicker settings key, v2.1.243+) with
        // the live CodeMie catalog so switching mid-session actually works — otherwise the
        // picker only shows Anthropic's built-in rows, none of which are valid IDs on this
        // tenant. Delivered via `--settings <tempfile>` (enrichArgs, default-agent-hooks.ts)
        // rather than writing into ~/.claude/settings.json the way statusLine does below: that
        // file is shared across every concurrent Claude Code process on the machine, and an
        // anthropic-subscription session running alongside this one would inherit SSO
        // deployment IDs it can't use. A per-process --settings file avoids that entirely, and
        // needs no afterRun cleanup — writeConfigToTempFile() already registers deletion on exit.
        try {
          const options = await buildModelPickerOptions(env);
          if (options.length > 0) {
            launchSettings.modelPicker = { options, replaceBuiltInOptions: true };
          }
        } catch (error) {
          logger.warn(
            '[Claude] Failed to populate /model picker from CodeMie catalog',
            ...sanitizeLogArgs({ error: error instanceof Error ? error.message : String(error) })
          );
        }

        // AC-6 (EPMCDME-14355): surface tier availability at startup so the user sees when a
        // subagent-requestable tier is missing. Per-subagent model resolution happens inside
        // the upstream binary — the CLI has no dispatch-time hook — so a launch-time notice is
        // the only place we can flag the mismatch before the sub-agent reports it.
        const hasHaiku = Boolean(env.ANTHROPIC_DEFAULT_HAIKU_MODEL);
        const hasSonnet = Boolean(env.ANTHROPIC_DEFAULT_SONNET_MODEL);
        const hasOpus = Boolean(env.ANTHROPIC_DEFAULT_OPUS_MODEL);
        const subagentDefault = env.CLAUDE_CODE_SUBAGENT_MODEL
          ? `pinned to ${env.CLAUDE_CODE_SUBAGENT_MODEL}`
          : 'per-request';
        logger.info(
          `[Claude] Provisioned tiers: haiku=${hasHaiku ? 'yes' : 'no'}, sonnet=${hasSonnet ? 'yes' : 'no'}, opus=${hasOpus ? 'yes' : 'no'}. Subagent default: ${subagentDefault}.`
        );
        // A pinned CLAUDE_CODE_SUBAGENT_MODEL is read before both the agent's frontmatter
        // `model` and the Agent tool's `model` parameter, so it silently wins over BOTH —
        // including `model: inherit`, which is what a subagent gets when it declares no model
        // at all. The pin only survives when it matches the session model (see
        // BaseAgentAdapter.transformEnvVars), but say so explicitly: without this line the
        // "pinned to X" notice reads as a default rather than an override.
        if (env.CLAUDE_CODE_SUBAGENT_MODEL) {
          logger.warn(
            `[Claude] Subagent model is pinned to ${env.CLAUDE_CODE_SUBAGENT_MODEL} — this overrides both \`model: inherit\` in agent frontmatter and any per-subagent \`model\` parameter. Provision a distinct sonnet tier (CODEMIE_SONNET_MODEL) to restore per-subagent model selection.`
          );
        }
        // The silent-fallback problem is symmetric across tiers, not haiku-specific: a subagent
        // dispatched with model:"opus" (or "sonnet") on a tenant that lacks that tier lands on
        // the subagent default just as a model:"haiku" request does. So warn for EVERY absent
        // subagent-requestable tier, naming the actual fallback model. The fallback is the
        // single effective subagent default: the pinned CLAUDE_CODE_SUBAGENT_MODEL on single-
        // tier tenants, otherwise upstream's own default subagent tier (sonnet), then opus,
        // then haiku. If no tier at all is provisioned there is no fallback to describe, so
        // stay silent.
        const subagentFallback =
          env.CLAUDE_CODE_SUBAGENT_MODEL ||
          env.ANTHROPIC_DEFAULT_SONNET_MODEL ||
          env.ANTHROPIC_DEFAULT_OPUS_MODEL ||
          env.ANTHROPIC_DEFAULT_HAIKU_MODEL;
        if (subagentFallback) {
          const tiers: Array<{ name: string; provisioned: boolean }> = [
            { name: 'haiku', provisioned: hasHaiku },
            { name: 'sonnet', provisioned: hasSonnet },
            { name: 'opus', provisioned: hasOpus },
          ];
          for (const { name, provisioned } of tiers) {
            if (provisioned) continue;
            const label = name.charAt(0).toUpperCase() + name.slice(1);
            logger.warn(
              `[Claude] ${label} tier not provisioned — subagents dispatched with model: "${name}" will fall back to ${subagentFallback} rather than the requested ${label} model. Provision CODEMIE_${name.toUpperCase()}_MODEL or omit the \`model\` parameter to silence this warning.`
            );
          }
        }
      }

      // A launch with a session proxy (SSO or JWT, BaseAgentAdapter.setupProxy) sends Claude Code's own OTel to that
      // proxy's analytics intake. Delivered by the per-launch --settings file, never the process env: a connected
      // home's ~/.claude/settings.json `env` block beats the process env for all four values, and only --settings
      // beats it. Its signal-specific endpoints are overridden too, or the launch key would reach the user's endpoints.
      // A collector the user set (in the process env, the user settings or the managed settings — the file, its
      // drop-in files, the macOS managed plists; Claude Code ignores the exporters of the project layers) is left to
      // the user: no OTel `env` is written. User settings that hold CodeMie's own local-daemon pair are a connected
      // home, not the user's collector, whatever the managed settings or the environment hold.
      const sessionTelemetry = sessionProxyTelemetryEnv(env);
      // A JWT launch with no owner reports no analytics (the off marker, BaseAgentAdapter.setupProxy): unless the user
      // set their own collector, the same per-launch file turns Claude Code's own OTel export off, or a connected home's
      // user settings would keep exporting to the daemon.
      const analyticsOff = env.CODEMIE_SESSION_ANALYTICS_OFF?.trim() === 'jwt';
      let ownCollector = false;
      if (sessionTelemetry || analyticsOff) {
        const [userSettings, managedSettings] = await Promise.all([
          readSettingsEnv([settingsLayerPaths(process.cwd(), env)[0]]),
          readManagedSettingsEnv(),
        ]);
        const seen = { ...env, ...userSettings, ...managedSettings };
        ownCollector = hasOwnCollector(seen) && !isOwnedLocalDaemonOtlpEnv(userSettings);
      }
      if (ownCollector) {
        logger.debug("[Claude] Claude Code's telemetry is left to the user's own collector");
      } else if (sessionTelemetry) {
        launchSettings.env = sessionTelemetry;
      } else if (analyticsOff) {
        launchSettings.env = TELEMETRY_OFF_ENV;
      }
      // The shipped plugin's marked hook entries send this launch's hooks to the session proxy, and the connector's
      // entries stand down only once the launch confirms those entries are loaded: a `claude` launch whose plugin was
      // installed (the provider hook set CODEMIE_CLAUDE_EXTENSION_DIR before this one, and enrichArgs passes it as
      // --plugin-dir) and whose installed hooks.json carries the marked entry. `claude-acp` passes no plugin dir, so its
      // connector entries keep sending.
      delete env.CODEMIE_SESSION_ANALYTICS_HOOKS;
      const pluginDir = env.CODEMIE_CLAUDE_EXTENSION_DIR?.trim();
      if (sessionTelemetry && this.metadata.name === 'claude' && pluginDir && installedPluginHasMarkedHooks(pluginDir)) {
        env.CODEMIE_SESSION_ANALYTICS_HOOKS = CLAUDE_MARKED_HOOK_AGENT;
      }
      // A path inherited from an enclosing launch is never this launch's file; empty, not deleted: the launch env is
      // merged back into the process env, which never removes a key, and the reader passes --settings only when set.
      if (env.CODEMIE_CLAUDE_MODEL_PICKER_SETTINGS) env.CODEMIE_CLAUDE_MODEL_PICKER_SETTINGS = '';
      if (Object.keys(launchSettings).length > 0) {
        try {
          const settingsJson = JSON.stringify(launchSettings);
          // The file name keeps its historic variable; with the launch key in it, it is created 0600 and exclusively.
          env.CODEMIE_CLAUDE_MODEL_PICKER_SETTINGS = sessionTelemetry
            ? writeSecretConfigToTempFile(settingsJson, 'claude-settings')
            : writeConfigToTempFile(settingsJson, 'claude-model-picker');
        } catch (error) {
          logger.warn(
            '[Claude] Failed to write the per-launch settings file',
            ...sanitizeLogArgs({ error: error instanceof Error ? error.message : String(error) })
          );
        }
      }

      // Pre-spawn OTLP endpoint refresh (EPMCDME-16647 QA fix): rewrite
      // ~/.claude/settings.json's endpoint before Claude Code's own process
      // reads it, not only during the SessionStart hook that runs after.
      // Gated on claude-code-otlp already being connected so an unconnected
      // launch never starts the proxy daemon as a side effect. Mirrors
      // OtlpAgentAdapter.ts's own non-blocking contract: a failure here must
      // never fail the launch. this.metadata.name (not the OTLP adapter's own
      // 'claude-code-otlp' name) names the launching client — 'claude' or
      // 'claude-acp' — and reaches neither the daemon nor the connection record.
      // Bounded by PRE_SPAWN_OTLP_REFRESH_TIMEOUT_MS: ensureOtlpProxy's SSO/daemon
      // checks have no timeout of their own and must not stall this synchronous path.
      // Skipped for every launch that has a session proxy or the off marker: with a session proxy the hooks go to that
      // proxy and the telemetry to it or the user's own collector, a JWT launch with no owner reports nothing to
      // CodeMie, and neither writes ~/.claude/settings.json or starts the background daemon.
      if (!sessionTelemetry && !analyticsOff && (await isClaudeCodeOtlpConnected())) {
        // Repair stale CodeMie CLI paths in the shared OTLP hooks (EPMCDME-17164); never blocks launch.
        try {
          await healClaudeSettingsHooks();
        } catch (error) {
          logger.debug(`OTLP hook heal skipped: ${error instanceof Error ? error.message : String(error)}`);
        }

        const timeoutMessage = `pre-spawn OTLP endpoint refresh timed out after ${PRE_SPAWN_OTLP_REFRESH_TIMEOUT_MS}ms`;
        try {
          // The resolved collection's launcher: the backend one starts the profile's daemon, the local one the local daemon.
          const { resolveCollection } = await import('@/cli/commands/shared/analytics-collection/resolve.js');
          await withTimeout(
            (async () => (await resolveCollection()).launcher(this.metadata.name))(),
            PRE_SPAWN_OTLP_REFRESH_TIMEOUT_MS,
            timeoutMessage
          );
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          const logArgs = sanitizeLogArgs({ error: message });
          if (message === timeoutMessage) {
            // Visible on a normal terminal run (logger.warn is log-file-only and would
            // fail silently here): Claude Code is about to launch with a possibly stale
            // endpoint until the next SessionStart hook corrects it.
            logger.notice('[claude] pre-spawn OTLP endpoint refresh timed out (non-blocking)', ...logArgs);
          } else {
            logger.warn('[claude] pre-spawn OTLP endpoint refresh failed (non-blocking)', ...logArgs);
          }
        }
      }

      return env;
    },

    // Clean up injected statusLine from settings.json after the session ends
    async afterRun(_exitCode, _env) {
      if (!statuslineManagedThisSession) return;
      statuslineManagedThisSession = false;

      const { readFile, writeFile } = await import('fs/promises');
      const { existsSync } = await import('fs');
      const { join } = await import('path');

      const settingsPath = join(resolveHomeDir('.claude'), 'settings.json');

      if (existsSync(settingsPath)) {
        try {
          const raw = await readFile(settingsPath, 'utf-8');
          const settings = JSON.parse(raw) as Record<string, unknown>;

          if (settings.statusLine) {
            delete settings.statusLine;
            await writeFile(settingsPath, JSON.stringify(settings, null, 2), 'utf-8');
            logger.debug('[Claude] Statusline config removed from settings.json');
          }
        } catch (error) {
          logger.warn(
            '[Claude] Failed to clean up statusLine from settings.json',
            ...sanitizeLogArgs({
              settingsPath,
              error: error instanceof Error ? error.message : String(error),
            })
          );
        }
      }
    },
  },
};

/**
 * Claude Code Adapter
 */
export class ClaudePlugin extends BaseAgentAdapter {
  private sessionAdapter: SessionAdapter;
  private extensionInstaller: BaseExtensionInstaller;

  constructor() {
    super(ClaudePluginMetadata);
    // Initialize session adapter with metadata for unified session sync
    this.sessionAdapter = new ClaudeSessionAdapter(ClaudePluginMetadata);
    // Initialize extension installer with metadata (agent name from metadata)
    this.extensionInstaller = new ClaudePluginInstaller(ClaudePluginMetadata);
  }

  /**
   * Get session adapter for this agent (used by unified session sync)
   */
  getSessionAdapter(): SessionAdapter {
    return this.sessionAdapter;
  }

  async resolveResumeOwnership(
    input: ResumeOwnershipInput,
  ): Promise<ResumeOwnershipResult> {
    const { resolveClaudeResumeSession } = await import('../../core/session/session-ownership.js');
    const match = resolveClaudeResumeSession(input.resumeId);
    const nativeId = match.nativeId ?? input.resumeId;

    return {
      supported: true,
      owned: match.owned,
      nativeResumeId: match.nativeId,
      fallbackResumeCommand: `claude --resume ${nativeId}`,
      auditData: {
        nativeAgent: 'claude',
        nativeResumeId: nativeId,
        ...(match.codemieSessionId && { codemieSessionId: match.codemieSessionId }),
      },
    };
  }

  /**
   * Get extension installer for this agent
   * Returns installer to handle plugin installation
   */
  getExtensionInstaller(): BaseExtensionInstaller {
    return this.extensionInstaller;
  }

  /**
   * Bedrock selected by Claude's own settings would send Claude traffic around the CodeMie gateway: detect it
   * and ask whether to back up and switch it off (see `AgentAdapter.checkProviderSettings`).
   */
  async checkProviderSettings(input: ProviderSettingsCheckInput): Promise<ProviderSettingsCheckOutcome> {
    const { checkClaudeProviderSettings } = await import('./cloud-provider-conflict/adapter-check.js');
    return checkClaudeProviderSettings(this.name, input);
  }

  /**
   * Get Claude version (override from BaseAgentAdapter)
   * Parses version from 'claude --version' output
   * Claude outputs: '2.1.23 (Claude Code)' - we need just '2.1.23'
   *
   * Checks full path first on Unix systems (for native installations),
   * then falls back to command in PATH for other installation methods
   *
   * @returns Version string or null if not installed
   */
  private async execVersionAtFullPath(): Promise<string | null> {
    if (process.platform === 'win32') return null;
    const { exec } = await import('../../../utils/processes.js');
    const fullPath = resolveHomeDir('.local/bin/claude');
    try {
      const result = await exec(fullPath, ['--version']);
      if (result.code !== 0) return null;
      const trimmed = result.stdout.trim();
      return trimmed.length > 0 ? trimmed : null;
    } catch {
      return null;
    }
  }

  async getVersion(): Promise<string | null> {
    if (!this.metadata.cliCommand) {
      return null;
    }

    const { exec } = await import('../../../utils/processes.js');

    // Try full path first on Unix systems (native installer places binary at ~/.local/bin/claude)
    const fullPathOutput = await this.execVersionAtFullPath();
    if (fullPathOutput !== null) {
      const versionMatch = fullPathOutput.match(/^(\d+\.\d+\.\d+)/);
      return versionMatch ? versionMatch[1] : fullPathOutput;
    }

    // Fall back to command in PATH (works for npm installations, Windows, etc.)
    try {
      const result = await exec(this.metadata.cliCommand, ['--version']);

      // Parse version from output like '2.1.23 (Claude Code)'
      const versionMatch = result.stdout.trim().match(/^(\d+\.\d+\.\d+)/);
      if (versionMatch) {
        return versionMatch[1];
      }

      return result.stdout.trim();
    } catch {
      return null;
    }
  }

  /**
   * Detect how Claude was installed (npm vs native)
   * Returns installation method for informational purposes
   *
   * @returns Installation method: 'npm', 'native', or 'unknown'
   */
  async getInstallationMethod(): Promise<InstallationMethod> {
    if (!this.metadata.cliCommand) {
      return 'unknown';
    }

    return await detectInstallationMethod(this.metadata.cliCommand);
  }

  /**
   * Check if Claude is installed (override from BaseAgentAdapter)
   * Checks full path first (for native installations to ~/.local/bin/claude),
   * then falls back to PATH check for compatibility with other installation methods
   *
   * @returns true if Claude is installed and accessible
   */
  async isInstalled(): Promise<boolean> {
    if (!this.metadata.cliCommand) {
      return true; // Built-in agents are always "installed"
    }

    // On Unix, check full path first to avoid PATH issues
    if (await this.execVersionAtFullPath() !== null) {
      return true;
    }

    // Fall back to base implementation (checks if command is in PATH)
    return super.isInstalled();
  }

  /**
   * Install Claude Code using native installer (override from BaseAgentAdapter)
   * Installs latest available version from native installer
   * For version-specific installs, use installVersion() method
   *
   * @throws {AgentInstallationError} If installation fails
   */
  async install(): Promise<void> {
    // Install latest available version (no version specified)
    await this.installVersion(undefined);
  }

  /**
   * Install specific version of Claude Code
   * Uses native installer with version parameter
   * Special handling for version parameter:
   * - undefined/'latest': Install latest available version
   * - 'supported': Install version from metadata.supportedVersion
   * - Semantic version string (e.g., '2.0.30'): Install specific version
   *
   * @param version - Version string (e.g., '2.0.30', 'latest', 'supported')
   * @throws {AgentInstallationError} If installation fails
   */
  async installVersion(version?: string): Promise<string | null> {
    const metadata = this.metadata;

    // Resolve 'supported' to actual version from metadata
    let resolvedVersion: string | undefined = version;
    if (version === 'supported') {
      if (!metadata.supportedVersion) {
        throw new AgentInstallationError(
          metadata.name,
          'No supported version defined in metadata',
        );
      }
      resolvedVersion = metadata.supportedVersion;
      logger.debug('Resolved version', {
        from: 'supported',
        to: resolvedVersion,
      });
    }

    // SECURITY: Validate version format to prevent command injection
    // Only allow semantic versions (e.g., '2.0.30') or special channels
    if (resolvedVersion) {
      const allowedChannels = ['latest', 'stable'];
      const isValidChannel = allowedChannels.includes(
        resolvedVersion.toLowerCase(),
      );
      const isValidVersion = isValidSemanticVersion(resolvedVersion);

      if (!isValidChannel && !isValidVersion) {
        throw new AgentInstallationError(
          metadata.name,
          `Invalid version format: '${resolvedVersion}'. Expected semantic version (e.g., '2.0.30'), 'latest', or 'stable'.`,
        );
      }

      logger.debug('Version validation passed', {
        version: resolvedVersion,
        isValidChannel,
        isValidVersion,
      });
    }

    // Validate installer URLs are configured
    if (!metadata.installerUrls) {
      throw new AgentInstallationError(
        metadata.name,
        'No installer URLs configured for native installation',
      );
    }

    logger.info(
      `Installing ${metadata.displayName} ${resolvedVersion || 'latest'}...`,
    );

    // Execute native installer
    const result = await installNativeAgent(
      metadata.name,
      metadata.installerUrls,
      resolvedVersion,
      {
        timeout: 300000, // 5 minute timeout
        verifyCommand: metadata.cliCommand || undefined,
        // Use full path for verification to avoid PATH refresh issues
        // Claude installer places binary at ~/.local/bin/claude on macOS/Linux
        verifyPath: process.platform === 'win32' ? undefined : resolveHomeDir('.local/bin/claude'),
        installFlags: ['--force'], // Force installation to overwrite existing version
      },
    );

    if (!result.success) {
      throw new AgentInstallationError(
        metadata.name,
        `Installation failed. Output: ${result.output}`,
      );
    }

    // Log success with version verification status
    if (result.installedVersion) {
      logger.success(
        `${metadata.displayName} ${result.installedVersion} installed successfully`,
      );
    } else {
      // Installation succeeded but verification failed (common on Windows due to PATH refresh)
      const isWindows = process.platform === 'win32';
      logger.success(
        `${metadata.displayName} ${resolvedVersion || 'latest'} installation completed`,
      );

      if (isWindows) {
        logger.info(
          'Note: Command verification requires restarting your terminal on Windows.',
        );
        logger.info(
          `After restart, verify with: ${metadata.cliCommand} --version`,
        );
      } else {
        logger.warn(
          'Installation completed but command verification failed.',
        );
        logger.info(
          'Possible causes: PATH not updated, slow filesystem, or permission issues.',
        );
        logger.info(
          `Try: 1) Restart your shell/terminal, or 2) Run: ${metadata.cliCommand} --version`,
        );
      }
    }

    return result.installedVersion ?? null;
  }

  /**
   * Additional installation steps for Claude Code
   * Handles optional features like sounds installation
   *
   * @param options - Typed installation options
   */
  async additionalInstallation(options?: import('../../core/types.js').AgentInstallationOptions): Promise<void> {
    // Install sounds if requested
    if (options?.sounds) {
      try {
        logger.info('Installing sounds...', { agent: 'claude' });
        const { installSounds, isSoundsInstalled } = await import('./sounds-installer.js');

        // Check if already installed
        if (!isSoundsInstalled()) {
          const result = await installSounds();
          if (result === null) {
            // Installation failed (no audio player or other error)
            logger.warn('Sounds installation skipped or failed (no audio player)', {
              agent: 'claude'
            });
            console.error(chalk.yellow('\n⚠️  Sounds installation failed (optional feature)'));
            console.error(chalk.dim('You can try installing sounds later with: codemie install claude --sounds\n'));
          } else {
            logger.info('Sounds installed successfully', { agent: 'claude' });
          }
        } else {
          logger.info('Sounds already installed, skipping', { agent: 'claude' });
          console.log(chalk.blue('\nℹ️  Sounds already installed, skipping\n'));
        }
      } catch (error) {
        const errorContext = createErrorContext(error, {
          agent: 'claude'
        });

        logger.error('Sounds installation failed', errorContext);

        // Don't throw - sounds are optional, allow installation to continue
        console.error(chalk.yellow('\n⚠️  Sounds installation failed (optional feature)'));
        console.error(chalk.dim(`Error: ${getErrorMessage(error)}`));
        console.error(chalk.dim('You can try installing sounds later with: codemie install claude --sounds\n'));
      }
    }
  }

}
