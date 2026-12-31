/**
 * Core types for the plugin-based agent architecture
 */

import type { SessionAdapter } from './session/BaseSessionAdapter.js';
import type { ShadowVerdict } from '../../utils/path-shadow.js';
import type { AnalyticsDestination } from '@/cli/commands/shared/analytics-collection/destination.js';
import type { PendingFields } from './evidence/owner-pending.js';

/**
 * Post-install hint - simple text lines shown after installation
 * Used to show custom setup instructions (e.g., IDE configuration)
 */
export type PostInstallHint = string;

/**
 * Mapping types for flag transformation
 */
export type FlagMappingType = 'flag' | 'subcommand' | 'positional';

/**
 * Declarative mapping configuration for a single flag
 */
export interface FlagMapping {
  /** How to transform this flag */
  type: FlagMappingType;

  /** Target flag or subcommand name (null for positional) */
  target: string | null;

  /** For subcommands: where to place value relative to other args */
  position?: 'before' | 'after';
}

/**
 * Multiple flag mappings (key = source flag, value = transformation)
 * Similar to envMapping pattern
 *
 * @example
 * flagMappings: {
 *   '--task': { type: 'flag', target: '-p' },
 *   '--profile': { type: 'flag', target: '--workspace' },
 *   '--timeout': { type: 'flag', target: '-t' }
 * }
 */
export interface FlagMappings {
  [sourceFlag: string]: FlagMapping;
}

// ============================================================================
// Reasoning / thinking effort
// ============================================================================

export type CanonicalReasoningEffort =
  | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';

export type ReasoningEffortStrategy = 'cli-flag' | 'cli-config' | 'env';

/**
 * Declarative config for how an agent receives the reasoning effort level.
 * Lives in AgentMetadata.reasoningEffort.
 */
export interface ReasoningEffortConfig {
  strategy: ReasoningEffortStrategy;
  /** Canonical levels this agent accepts (used for clamping). */
  supportedLevels: CanonicalReasoningEffort[];
  /**
   * Optional level mapper. Identity default — clamping handles all current agents.
   * Escape hatch for a future provider that renames levels.
   */
  mapLevel?: (level: CanonicalReasoningEffort) => string | null;
  /**
   * Where to place the injected flag/config relative to existing args.
   * Applies to cli-flag and cli-config; ignored by env. Default: 'append'.
   */
  placement?: 'prepend' | 'append';
  // cli-flag strategy (claude: --effort, opencode: --variant)
  flag?: string;
  // cli-config strategy (codex: --config model_reasoning_effort="<level>")
  configFlag?: string;  // default '--config'
  configKey?: string;   // e.g. 'model_reasoning_effort'
  // env strategy (kimi: KIMI_MODEL_THINKING_*)
  envVars?: Record<string, string>;  // '%s' replaced by the mapped level
  /**
   * Native flag/key names whose presence in pass-through args suppresses injection.
   * Strategy-aware: exact-or-= match for cli-flag, substring for cli-config, N/A for env.
   */
  userOverrideFlags?: string[];
}

/**
 * Provider-specific lifecycle hooks
 * Allows agents to customize behavior per provider
 */
export interface ProviderLifecycleHooks {
  /**
   * Called before agent execution (provider-specific)
   * Can modify environment variables before agent starts
   */
  beforeRun?: (this: any, env: NodeJS.ProcessEnv, config: AgentConfig) => Promise<NodeJS.ProcessEnv>;

  /**
   * Called after agent execution (provider-specific)
   * Can perform cleanup or post-processing
   */
  afterRun?: (this: any, exitCode: number, env: NodeJS.ProcessEnv) => Promise<void>;

  /**
   * Called to enrich CLI arguments (provider-specific)
   * Can inject additional flags or modify existing ones.
   * `env` is the env the agent child is spawned with; only hooks that must hand the child a value derived from the args use it.
   */
  enrichArgs?: (args: string[], config: AgentConfig, env?: NodeJS.ProcessEnv) => string[];

  /**
   * Called when agent session starts (provider-specific)
   * Early initialization before env transformation
   */
  onSessionStart?: (this: any, sessionId: string, env: NodeJS.ProcessEnv) => Promise<void>;

  /**
   * Called when agent session ends (provider-specific)
   * Late cleanup after lifecycle hooks
   */
  onSessionEnd?: (this: any, exitCode: number, env: NodeJS.ProcessEnv) => Promise<void>;
}

/**
 * Agent lifecycle hooks (provider-agnostic)
 *
 * Agents define DEFAULT behavior only - no provider-specific logic!
 * Provider plugins register their own hooks via ProviderTemplate.agentHooks
 *
 * Execution order:
 * 1. onSessionStart (provider hook OR agent default)
 * 2. beforeRun (provider hook OR agent default)
 * 3. enrichArgs (provider hook OR agent default)
 * 4. [Agent execution]
 * 5. onSessionEnd (provider hook OR agent default)
 * 6. afterRun (provider hook OR agent default)
 *
 * Hook Resolution Priority (Loose Coupling):
 * 1. Provider plugin's agent hook (ProviderTemplate.agentHooks[agentName])
 * 2. Agent's default hook (AgentMetadata.lifecycle)
 *
 * @example Agent stays provider-agnostic
 * ```typescript
 * lifecycle: {
 *   // ONLY default hooks - no provider knowledge!
 *   beforeRun: async (env, config) => {
 *     env.AGENT_DISABLE_TELEMETRY = '1';
 *     return env;
 *   }
 * }
 * ```
 *
 * @example Provider registers hooks for agent
 * ```typescript
 * // In provider plugin (src/providers/plugins/bedrock/)
 * export const BedrockTemplate: ProviderTemplate = {
 *   agentHooks: {
 *     'claude': {
 *       beforeRun: async (env) => {
 *         env.CLAUDE_CODE_USE_BEDROCK = '1';
 *         return env;
 *       }
 *     }
 *   }
 * };
 * ```
 */
export interface AgentLifecycle {
  /**
   * Default hooks (provider-agnostic)
   */
  beforeRun?: (this: any, env: NodeJS.ProcessEnv, config: AgentConfig) => Promise<NodeJS.ProcessEnv>;
  afterRun?: (this: any, exitCode: number, env: NodeJS.ProcessEnv) => Promise<void>;
  enrichArgs?: (args: string[], config: AgentConfig, env?: NodeJS.ProcessEnv) => string[];
  onSessionStart?: (this: any, sessionId: string, env: NodeJS.ProcessEnv) => Promise<void>;
  onSessionEnd?: (this: any, exitCode: number, env: NodeJS.ProcessEnv) => Promise<void>;
}

// Forward declaration for circular dependency
// Full interface defined in src/analytics/aggregation/core/adapter.interface.ts
export interface AgentAnalyticsAdapter {
  agentName: string;
  displayName: string;
  version: string;
  findSessions(options?: any): Promise<any[]>;
  extractSession(descriptor: any): Promise<any>;
  extractMessages(descriptor: any): Promise<any[]>;
  extractToolCalls(descriptor: any): Promise<any[]>;
  extractFileModifications(descriptor: any): Promise<any[]>;
  extractRawEvents(descriptor: any): Promise<{ messages: any[]; toolCalls: any[]; fileModifications: any[] }>;
  validateSource(): Promise<boolean>;
}

/**
 * Result of version compatibility check
 * Used to compare installed version against supported version
 */
export interface VersionCompatibilityResult {
  compatible: boolean;              // true if installed version is compatible
  installedVersion: string | null;  // null if not installed
  supportedVersion: string;         // version from metadata
  isSupported: boolean;             // true if installed needs no notice (see AgentMetadata.acceptsSupportedMajor)
  isNewer: boolean;                 // true if installed > supported (one-time notice)
  hasUpdate: boolean;               // true if newer supported version available (one-time notice)
  isBelowMinimum: boolean;          // true if installed < minimumSupportedVersion (blocks startup)
  minimumSupportedVersion?: string; // minimum version required to run (from metadata)
}

/**
 * Agent metadata schema - declarative configuration for agents
 */
export interface AgentMetadata {
  // === Identity ===
  name: string;                    // 'claude', 'gemini'
  displayName: string;             // 'Claude Code'
  description: string;

  /**
   * Set when CodeMie is retiring this agent: its launcher runs the `replacedBy`
   * agent in its place and says so on stderr on every invocation.
   */
  deprecation?: {
    replacedBy: string;            // Agent the launcher runs instead: 'agy'
    removeOn: string;              // Removal date of the launcher (YYYY-MM-DD)
  };

  // === Installation ===
  npmPackage: string | null;       // '@anthropic-ai/claude-code' or null for built-in
  cliCommand: string | null;       // 'claude' or null for built-in

  /**
   * Set to `false` for agents that do not install through the CodeMie-managed npm prefix
   * (native installers, bundled binaries), so no PATH shadow check applies. Default: checked.
   */
  pathShadowCheck?: false;

  /**
   * Latest version tested with the CodeMie backend — a recommendation, not a
   * requirement. A mismatch produces one non-blocking notice per version.
   *
   * Format: Semantic version string (e.g., '2.0.30')
   * Special values: 'latest', 'stable' (channels)
   */
  supportedVersion?: string;

  /**
   * Treat every release on `supportedVersion`'s major line as supported (e.g.
   * '1.5.2' accepts any 1.x.x), so neither the launch notice nor `codemie doctor`
   * flags it. Default: only an exact match is supported.
   */
  acceptsSupportedMajor?: boolean;

  /**
   * Command the version notices and `codemie doctor` name to reach a supported version.
   * Default: `codemie install <name> --supported`. An agent CodeMie cannot pin to a
   * version names its own updater instead, and `codemie update <name>` names it too.
   */
  upgradeCommand?: string;

  /**
   * Oldest version that still works with CodeMie. Versions below this are
   * known-broken (protocol breaks), so startup is refused — the only hard gate
   * left in version handling.
   *
   * Format: Semantic version string (e.g., '2.0.0')
   */
  minimumSupportedVersion?: string;

  /**
   * Native installer URLs for platform-specific installation
   * Optional: Only needed for agents using native installers (not npm)
   */
  installerUrls?: {
    macOS: string;
    windows: string;
    linux: string;
  };

  // === Environment Variable Mapping ===
  envMapping: {
    baseUrl?: string[];            // ['ANTHROPIC_BASE_URL']
    apiKey?: string[];             // ['ANTHROPIC_AUTH_TOKEN']
    model?: string[];              // ['ANTHROPIC_MODEL']
    haikuModel?: string[];         // ['ANTHROPIC_DEFAULT_HAIKU_MODEL']
    sonnetModel?: string[];        // ['ANTHROPIC_DEFAULT_SONNET_MODEL']
    opusModel?: string[];          // ['ANTHROPIC_DEFAULT_OPUS_MODEL']
    /**
     * Vars that redirect the *subagent* default when the upstream agent binary would
     * otherwise pick an unavailable tier. Only set by `transformEnvVars` on tenants that
     * lack the upstream's own default subagent tier (e.g. haiku-only or opus-only Claude
     * tenants). Never populated on multi-tier tenants — leaving it unset lets per-subagent
     * `model` overrides from the Agent tool flow through (EPMCDME-14355).
     */
    subagentDefaultModel?: string[]; // ['CLAUDE_CODE_SUBAGENT_MODEL']
  };

  // === Compatibility Rules ===
  supportedProviders: string[];    // ['openai', 'litellm', 'ai-run-sso']
  blockedModelPatterns?: RegExp[]; // Optional: Block certain model patterns
  recommendedModels?: string[];    // ['gpt-4.1', 'gpt-4o'] - suggested models for error messages

  // === Proxy Configuration ===
  ssoConfig?: {
    enabled: boolean;              // Enable proxy support
    clientType: string;            // 'codemie-claude'
  };

  // === CLI Options ===
  customOptions?: Array<{
    flags: string;                 // '--plan'
    description: string;
  }>;

  /**
   * Subcommands natively owned by the agent binary.
   * AgentCLI will not register a Commander command for any name listed here,
   * preventing conflicts between CodeMie's framework commands and the binary's
   * own subcommands (e.g. opencode's `init`).
   */
  ownedSubcommands?: string[];

  /**
   * The agent's own subcommands that run a task with nobody to answer (codex `exec`, opencode `run`). A launch with
   * one counts as unattended, as `--task` does, so `codemie msgraph` refuses `--yes` writes in it.
   */
  batchSubcommands?: readonly string[];

  // === Runtime Behavior ===
  /** Declarative mapping for multiple CLI flags */
  flagMappings?: FlagMappings;

  /** Declarative reasoning-effort injection config. Omit for agents that do not support effort control. */
  reasoningEffort?: ReasoningEffortConfig;

  /**
   * Silent mode - skip welcome/goodbye messages in console
   * Used by ACP adapters where stdout is JSON-RPC protocol
   */
  silentMode?: boolean;

  /**
   * Custom post-install hints for IDE configuration
   * Used instead of default "Interactive mode" / "Single task" hints
   * For ACP adapters, shows IDE configuration examples
   */
  postInstallHints?: PostInstallHint[];

  lifecycle?: AgentLifecycle;

  // === Built-in Agent Support ===
  isBuiltIn?: boolean;
  customRunHandler?: (args: string[], options: Record<string, unknown>, config: AgentConfig) => Promise<void>;
  customHealthCheck?: () => Promise<boolean>;

  // === Data Paths ===
  dataPaths?: {
    home: string;        // Main directory: '~/.gemini', '~/.claude'
    settings?: string;   // Settings file path (relative to home, agent-specific)
    binary?: string;     // Optional native binary path relative to home: '.kimi-code/bin/kimi'
  };

  // === Analytics Support ===
  analyticsAdapter?: AgentAnalyticsAdapter;  // Optional analytics adapter

  /**
   * True for agents CodeMie only reads analytics for and never installs, launches, or manages.
   * The managed `copilot-cli` plugin does not qualify (it launches the `copilot` binary); the
   * hooks-only `copilot-chat-otlp`/`copilot-cli-otlp` collectors are a separate `OtlpAgentAdapter`
   * registration (see `AgentRegistry`'s `otlpAdapters` map) and are not read through this flag.
   *
   * Such an agent can never carry a CodeMie ownership marker, so the analytics
   * ownership gate must not apply to it — see `isAnalyticsOnlyAgent` in
   * `src/cli/commands/analytics/native-loader.ts`. Applying the gate would tag every
   * one of its sessions `native-external` and drop them from the default report.
   */
  analyticsOnly?: boolean;

  /**
   * When true, a per-session analytics JSON report is written automatically on
   * session exit (see BaseAgentAdapter finalization). Default off; enabled on the
   * interactive agents. A `--no-analytics-report` CLI flag disables it per run.
   */
  sessionAnalyticsReport?: boolean;

  // === Metrics Configuration ===
  /**
   * Metrics collection configuration for this agent
   * Controls which tool errors are excluded from metrics sent to API
   */
  metricsConfig?: AgentMetricsConfig;

  // === MCP Configuration ===
  /**
   * MCP (Model Context Protocol) server configuration paths
   * Agent-specific locations for MCP config files
   */
  mcpConfig?: AgentMCPConfig;

  // === Extensions Configuration ===
  /**
   * Agent-specific extensions directory paths
   * Defines where to find agents/commands/skills/hooks/rules for this agent
   */
  extensionsConfig?: AgentExtensionsConfig;

  // === Hook Configuration ===
  /**
   * Hook event name mapping for agents whose native hook names differ
   * from the internal names used by the hook router.
   */
  hookConfig?: AgentHookConfig;
}

/**
 * MCP configuration source definition
 * Describes where to find MCP servers in a config file
 */
export interface MCPConfigSource {
  /**
   * Path to config file, or several candidate paths tried in order (the first
   * one that exists and parses wins). Multiple candidates cover agents that
   * accept more than one config filename — OpenCode reads both `opencode.json`
   * and `opencode.jsonc`.
   * - Absolute: an absolute path, or one starting with '~/' (resolved to home)
   * - Relative: resolved from cwd
   */
  path: string | string[];

  /**
   * JSON path to mcpServers object
   * Supports nested paths like 'projects.{cwd}.mcpServers'
   * {cwd} is replaced with actual working directory
   */
  jsonPath: string;
}

/**
 * Agent-specific MCP configuration
 * Defines where this agent stores MCP server configs
 */
export interface AgentMCPConfig {
  /**
   * Local scope: Project-specific, private to user
   * Example: Claude uses ~/.claude.json → projects[cwd].mcpServers
   */
  local?: MCPConfigSource;

  /**
   * Project scope: Shared with team (version controlled)
   * Example: .mcp.json in project root
   */
  project?: MCPConfigSource;

  /**
   * User scope: Available across all projects
   * Example: Gemini uses ~/.gemini/settings.json → mcpServers
   */
  user?: MCPConfigSource;
}

/**
 * MCP configuration summary for metrics
 * Contains counts and server names per scope
 */
export interface MCPConfigSummary {
  /** Total server count across all scopes */
  totalServers: number;
  /** Server count in local scope */
  localServers: number;
  /** Server count in project scope */
  projectServers: number;
  /** Server count in user scope */
  userServers: number;
  /** All unique server names */
  serverNames: string[];
  /** Server names in local scope */
  localServerNames: string[];
  /** Server names in project scope */
  projectServerNames: string[];
  /** Server names in user scope */
  userServerNames: string[];
}

/**
 * Agent-specific extensions directory configuration
 * Defines where agents/commands/skills/hooks/rules live for this agent
 *
 * Supports '~/' prefix for home-relative paths and relative paths from cwd
 */
export interface AgentExtensionsConfig {
  /**
   * Project-level extensions directory (relative to cwd)
   * Example: '.claude' → scans {cwd}/.claude/{agents,commands,skills,hooks,rules}/
   */
  project?: string;

  /**
   * Global extensions directory (user-level, across all projects)
   * Example: '~/.claude' → scans ~/.claude/{agents,commands,skills,hooks,rules}/
   */
  global?: string;

  /**
   * Exact filename that represents one skill entry (case-insensitive match)
   * When set, only files with this name are counted as skills (e.g., 'SKILL.md' for Claude)
   * When unset, all .md files in the skills/ directory are counted
   * Example: Claude uses subdirectory-per-skill with a 'SKILL.md' entry file
   */
  skillsEntryFile?: string;

  /**
   * Per-category subdirectory names to scan, overriding the defaults
   * ('agents', 'commands', 'skills', 'hooks', 'rules').
   *
   * Every listed directory is scanned and the results merged, which covers
   * agents that accept more than one spelling — OpenCode reads both `agent/`
   * and `agents/`. An empty array means the agent has no such concept and the
   * category always reports zero.
   */
  dirNames?: {
    agents?: string[];
    commands?: string[];
    skills?: string[];
    hooks?: string[];
    rules?: string[];
  };

  /**
   * Additional global (user-level) roots scanned alongside `global`, for agents
   * that read extensions from more than one location.
   */
  extraGlobalDirs?: string[];

  /**
   * Additional project-level roots scanned alongside `project`.
   */
  extraProjectDirs?: string[];
}

/**
 * Extension counts for a single .claude/ scope directory
 */
export interface ExtensionsCount {
  /** Agent definition files (.md) in agents/ */
  agents: number;
  /** Command definition files (.md) in commands/ */
  commands: number;
  /** Skill definition files (.md) in skills/ */
  skills: number;
  /** Hook scripts (.sh/.js/.py/.ts) in hooks/ */
  hooks: number;
  /** Rule definition files (.md) in rules/ */
  rules: number;
}

/**
 * Extension names for a single scope directory
 * Mirrors MCPConfigSummary's per-scope server name arrays
 */
export interface ExtensionsNames {
  /** Agent names (.md filenames without extension) in agents/ */
  agents: string[];
  /** Command names (.md filenames without extension) in commands/ */
  commands: string[];
  /** Skill names (directory names for SKILL.md pattern, or .md filenames) in skills/ */
  skills: string[];
  /** Hook filenames (.sh/.js/.py/.ts) in hooks/ */
  hooks: string[];
  /** Rule names (.md filenames without extension) in rules/ */
  rules: string[];
}

/**
 * Extensions scan result covering project and global scopes
 * Used for session start metrics
 */
export interface ExtensionsScanSummary {
  /** Extension counts in {cwd}/.claude/ (project-specific, version controlled) */
  project: ExtensionsCount;
  /** Extension counts in ~/.claude/ (user-level, all projects) */
  global: ExtensionsCount;
  /** Extension names in {cwd}/.claude/ — mirrors MCP's per-scope server name arrays */
  projectNames: ExtensionsNames;
  /** Extension names in ~/.claude/ — mirrors MCP's per-scope server name arrays */
  globalNames: ExtensionsNames;
}

/**
 * Agent-specific metrics configuration
 * Used by post-processor to filter/sanitize metrics before API transmission
 */
export interface AgentMetricsConfig {
  /**
   * List of tool names whose errors should be excluded from metrics
   * Example: ['Bash', 'Execute', 'Shell']
   * This prevents sensitive command output from being sent to the API
   */
  excludeErrorsFromTools?: string[];
}

/**
 * Global metrics collection configuration
 * Controls how agents collect and process metrics
 */
export interface MetricsConfig {
  // Retry configuration
  retry: {
    attempts: number;
    delays: number[]; // Exponential backoff delays
  };

  // Post-processing configuration
  /**
   * Global list of tool names whose errors should be excluded from metrics
   * Agents can override this via their metricsConfig.excludeErrorsFromTools
   * Example: ['Bash', 'Execute', 'Shell']
   */
  excludeErrorsFromTools?: string[];
}

/**
 * Agent configuration passed to runtime handlers
 */
export interface AgentConfig {
  agent?: string;           // Agent name ('claude', 'gemini', etc.)
  agentDisplayName?: string; // Display name ('Claude Code', 'Gemini CLI', etc.)
  provider?: string;
  model?: string;
  baseUrl?: string;
  apiKey?: string;
  timeout?: number;
  profileName?: string;
}

/**
 * Hook transformer interface for agent-specific payload transformation
 * Transforms agent-specific hook events to internal BaseHookEvent format
 *
 * Agents implement this interface to convert their hook payloads to the
 * internal format expected by CodeMie CLI hook handlers.
 *
 * @example Gemini transformer
 * ```typescript
 * class GeminiHookTransformer implements HookTransformer {
 *   readonly agentName = 'gemini';
 *
 *   transform(event: unknown): BaseHookEvent {
 *     const geminiEvent = event as GeminiHookEvent;
 *     return {
 *       ...geminiEvent,
 *       permission_mode: 'default' // Add default value
 *     };
 *   }
 * }
 * ```
 */
export interface HookTransformer {
  /**
   * Transform agent-specific hook event to internal format
   * @param event - Raw hook event from agent
   * @returns Transformed event in internal BaseHookEvent format
   */
  transform(event: unknown): BaseHookEvent;

  /**
   * Agent name for this transformer
   */
  readonly agentName: string;
}

/**
 * Internal hook event names recognized by the hook router.
 * These are the canonical event names used by CodeMie CLI hook handlers.
 */
export type InternalHookEventName =
  | 'SessionStart'
  | 'SessionEnd'
  | 'PermissionRequest'
  | 'Stop'
  | 'UserPromptSubmit'
  | 'SubagentStop'
  | 'PreCompact';

/**
 * Agent-specific hook configuration.
 */
export interface AgentHookConfig {
  /**
   * Maps agent-native hook event names to internal hook event names.
   * Keys are event names emitted by the agent; values are names used by the hook router.
   *
   * Valid internal values: SessionStart, SessionEnd, PermissionRequest, Stop,
   * UserPromptSubmit, SubagentStop, PreCompact.
   *
   * @example
   * eventNameMapping: {
   *   'session_start': 'SessionStart',
   *   'session_end': 'SessionEnd'
   * }
   */
  eventNameMapping?: Record<string, InternalHookEventName>;
}

/**
 * Base hook event structure - all hooks include these fields
 * This is the internal format used by CodeMie CLI hook handlers
 *
 * See Claude Code hook documentation: https://code.claude.com/docs/en/hooks#hook-input
 */
export interface BaseHookEvent {
  session_id: string;              // Agent's session ID
  transcript_path: string;         // Path to conversation file (agent session file)
  transcript_paths?: string[];     // Agents that produce multiple transcript files per run (e.g. Pi /new)
  permission_mode: string;         // "default", "plan", "acceptEdits", "dontAsk", or "bypassPermissions"
  hook_event_name: string;         // Event identifier (SessionStart, SessionEnd, etc.)
  cwd?: string;                    // Current working directory (not present in all hooks)
  source?: string;                 // SessionStart only: "startup", "resume", "clear"
  reason?: string;                 // SessionEnd only: "exit", "logout", "clear", etc.
  agent_id?: string;               // SubagentStop only: Sub-agent ID
  agent_transcript_path?: string;  // SubagentStop only: Path to agent's transcript
  stop_hook_active?: boolean;      // SubagentStop only: Whether stop hook is active
  endTimeFromActivity?: boolean;   // SessionEnd only: end the session at its last recorded activity, not now
  endTime?: number;                // SessionEnd only: the session's end (epoch ms), already resolved by the caller
}

// Forward declaration for extension installer
export interface BaseExtensionInstaller {
  getTargetPath(): string;
  install(): Promise<any>;
}

/**
 * Base installation options available to all agents
 */
export interface BaseInstallationOptions {
  /** Enable verbose debug output with detailed logs */
  verbose?: boolean;
  /** Force reinstallation even if already installed */
  force?: boolean;
}

/**
 * Agent installation options with extension support
 * Agent plugins can extend this interface for custom options
 */
export interface AgentInstallationOptions extends BaseInstallationOptions {
  /** Enable sounds (plays audio on hook events) - Claude specific */
  sounds?: boolean;
  /** Additional agent-specific options */
  [key: string]: unknown;
}

export interface ResumeOwnershipInput {
  resumeId: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
  /** True when the id came from the wrapper's `--resume` flag, false for an agent-native form such as `--session`. */
  viaResumeFlag?: boolean;
}

export interface ResumeOwnershipResult {
  supported: boolean;
  owned?: boolean;
  /**
   * Native agent session id the resume id resolved to. When set and different from the
   * id the user passed (e.g. a CodeMie session id), the CLI passes this id to the agent instead.
   */
  nativeResumeId?: string;
  fallbackResumeCommand?: string;
  auditData?: Record<string, unknown>;
  /** Message to print before exiting 1: the id cannot be resumed (no prompt, no launch). */
  failure?: string;
}

export enum AgentAdapterType {
  BASE,
  OTLP,
}

/**
 * How a hook adapter collects: each step is handed the adapter's own check, and the policy decides whether and how it
 * runs. Generic: it knows no adapter, no store and no mode.
 */
export interface CollectionPolicy {
  /** The per-hook session gate, after the tracked check. */
  admit(sessionId: string | undefined, gate: () => Promise<'continue' | 'stop' | 'retry-after-proxy-start'>): Promise<'continue' | 'stop' | 'retry-after-proxy-start'>;
  /** The evidence inputs of a hook context; `undefined` stamps nothing. */
  evidenceInputs<T>(build: () => Promise<T>): Promise<T | undefined>;
  /** The sign-in check of an enforced event; `allowed` is the adapter's own "ok" answer. */
  authorize<T>(check: () => Promise<T>, allowed: T): Promise<T>;
  /** An untracked hook; `byFilter` is true when the developer's own filters left it out. */
  onUntracked(sessionId: string | undefined, byFilter: boolean, stopMarker: () => Promise<void>): Promise<void>;
  /** The block reason of an enforced event when the connector scope file is corrupt: what to do, in this mode's words. */
  scopeCorruptReason(): string;
  /**
   * True when the mode tracks every session without asking the developer's filters (excluded folder, project scope,
   * disabled analytics): a session-proxy session. Absent means false; the decision lives here, not at call sites.
   */
  alwaysTracked?(): boolean;
  /**
   * The project of every event of this collection, the working folder's config and the session pin not asked. Absent:
   * the event's project is resolved as for any hook.
   */
  eventProject?(): string;
  /**
   * What an enforced event does when the analytics intake did not take its batch: `'block'` stops the prompt or the
   * tool call, `'pass'` lets it go on with the event dropped. The mode's answer, chosen at the hook's entry with the
   * policy. Absent means `'block'`.
   */
  onBatchNotTaken?(): 'block' | 'pass';
}

export interface OtlpAdapterDeps {
  /** `event` — the hook input's `hook_event_name` as the client sent it, when it has one. */
  ensureOtlpProxy: (agentName: string, event?: string) => Promise<void>;
  /** The collection policy this hook runs under. */
  policy: CollectionPolicy;
  /**
   * Where this hook's analytics go, when the launch's own env names it (a session-proxy or do-not-send destination:
   * built without reading anything). Absent or `null`, or `source: 'background'`: the background daemon, whose state
   * each site reads as before. A session-proxy destination is read instead of daemon state. It carries no credentials.
   */
  destination?: AnalyticsDestination | null;
  /**
   * The background destination, resolved lazily: called at most once per hook, only after the adapter's tracked gate
   * passed (its lookup reads daemon state and stored credentials, which an untracked project must not pay for).
   */
  resolveDestination?: () => Promise<AnalyticsDestination | null>;
  /**
   * Sends one hook invocation's events as a single batch; true only for a 2xx response. A batch the adapter holds in the
   * owner-pending queue instead counts as accepted for the adapter's `finalize`, not for this function's result.
   */
  forwardOtlpEventsToSpool: (
    events: Record<string, unknown>[],
    agentName: string,
    /** `evidenceV: 1` marks the spooled records as stamped (envelope only, never the event body). */
    opts?: {
      evidenceV?: 1;
      evidenceLoss?: { sessionId: string; reason: string; events: number };
      /**
       * Set to true when the daemon certainly did not take the batch: no daemon state, a refused connection (every address),
       * or a 401 answered before any spool. A timeout, a reset or another status leaves it false: the batch may be spooled.
       */
      undelivered?: { value: boolean };
      /** The hook's destination: a session-proxy one is posted to its intake, `none` is never sent. */
      destination?: AnalyticsDestination | null;
      /** A session-proxy batch the hook could not stamp: its session proxy holds it for the destination's owner. */
      ownerPending?: { fields: PendingFields; cwd: string; project_at_cwd: string };
    }
  ) => Promise<boolean>;
}

/** The command a provider-settings check runs for (see `AgentAdapter.checkProviderSettings`). */
export type ProviderSettingsCheckFlow = 'launch' | 'install' | 'connect';

/** The part of a CodeMie profile a provider-settings check reads. */
export interface ProviderSettingsProfile {
  provider?: string;
}

/**
 * The client files a `proxy connect` run is about to configure. Only the selected targets are set; the
 * CLI supplies the paths because only its connectors know where each client keeps its settings.
 */
export interface ProviderSettingsConnectTargets {
  /** Claude Desktop: the applied config file, and its managed settings file (null where the platform has none). */
  desktop?: { configFile: string; managedFile: string | null };
  /** VS Code `settings.json` files (stable and Insiders) of the editions that exist. */
  vscodeSettingsFiles?: string[];
  /** Claude Code analytics is connected. */
  claudeCodeOtlp?: boolean;
}

export interface ProviderSettingsCheckInput {
  flow: ProviderSettingsCheckFlow;
  /** False when no question may be asked: no TTY, `CODEMIE_NO_PROMPTS`, `--task`, `--silent`. */
  canPrompt: boolean;
  /** The active profile; `null`/absent when there is none. */
  profile?: ProviderSettingsProfile | null;
  /** Required for `connect`, ignored otherwise. */
  connect?: ProviderSettingsConnectTargets;
}

/** What applying an agreed settings switch did. */
export interface ProviderSettingsSwitchResult {
  /** Backup folder of the switched files, or null when nothing needed switching. */
  backupDir: string | null;
}

/**
 * Outcome of a provider-settings check. `proceed.apply` performs the switch the user agreed to and does
 * nothing when there was nothing to switch, so callers always call it once their own steps are ready.
 * `stop.guidance` is ready to print; the caller decides how to exit.
 */
export type ProviderSettingsCheckOutcome =
  | { kind: 'proceed'; apply(): Promise<ProviderSettingsSwitchResult> }
  | { kind: 'stop'; guidance: string };

/**
 * Result of a verified uninstall. `removed` is whether the npm package was present;
 * `foreign` lists PATH matches that belong to another install and were left alone.
 */
export interface UninstallOutcome {
  removed: boolean;
  foreign: string[];
}

/**
 * Agent adapter interface - implemented by BaseAgentAdapter
 */
export interface AgentAdapter {
  readonly type: AgentAdapterType.BASE;
  name: string;
  displayName: string;
  description: string;
  readonly metadata: AgentMetadata;
  install(): Promise<void>;
  uninstall(): Promise<UninstallOutcome | void>;
  isInstalled(): Promise<boolean>;
  /** Whether another install of this agent shadows the CodeMie-managed one on PATH (win32 only). */
  checkPathShadow?(opts?: { resolvePrefix?: boolean }): Promise<ShadowVerdict>;
  run(args: string[], env?: Record<string, string>, options?: { dryRun?: boolean }): Promise<void>;
  getVersion(): Promise<string | null>;
  /**
   * The upgrade command for this installation, when the agent resolves it itself (e.g. through its
   * binary's path when the command is not on PATH). Default: `metadata.upgradeCommand` or
   * `codemie install <name> --supported`; read it through `resolveAgentUpgradeCommand`.
   */
  getUpgradeCommand?(): Promise<string>;
  getMetricsConfig(): AgentMetricsConfig | undefined;
  readonly ownedSubcommands?: string[];

  /**
   * Resolve whether a native resume target belongs to a CodeMie-managed session.
   * Agents that do not support ownership validation may omit this capability.
   */
  resolveResumeOwnership?(
    input: ResumeOwnershipInput,
  ): Promise<ResumeOwnershipResult>;

  /**
   * Detect a resume invocation expressed via the agent's native positional
   * CLI syntax (e.g. Codex's `codex resume <id>`) rather than the CodeMie
   * `--resume <id>` flag, and extract the resume id if present. Commander
   * routes unrecognized positional tokens into the pass-through args array,
   * so this lets AgentCLI apply the same ownership check to native
   * invocations. Agents without a native positional resume form may omit
   * this capability.
   */
  extractNativeResumeId?(args: string[]): string | undefined;

  /**
   * Whether the launch continues the agent's earlier session without naming it (e.g. `--continue`).
   * Agents without such a form may omit this capability.
   */
  continuesNativeSession?(args: string[]): boolean;

  /**
   * Additional installation steps that run regardless of agent installation status
   * Called after checking if agent is installed, before or after actual installation
   *
   * Use this for optional features, extensions, or configurations that:
   * - Should be available even if agent was already installed
   * - Don't require reinstalling the agent itself
   * - Are independent of the agent version
   *
   * @param options - Typed installation options (base or agent-specific)
   */
  additionalInstallation?(options?: AgentInstallationOptions): Promise<void>;

  /**
   * Get hook transformer for this agent (optional)
   * Returns a transformer to convert agent-specific hook payloads to internal format
   *
   * Agents that use different hook payload structures should implement this.
   * Agents using Claude-compatible payloads can omit this.
   *
   * @returns Hook transformer instance or undefined
   */
  getHookTransformer?(): HookTransformer | undefined;

  /**
   * Get extension installer for this agent (optional)
   * Returns installer to handle plugin/extension installation
   *
   * Agents that require extensions/plugins should implement this.
   * Installer will be called automatically by provider lifecycle hooks.
   *
   * @returns BaseExtensionInstaller instance or undefined
   */
  getExtensionInstaller?(): BaseExtensionInstaller | undefined;

  /**
   * Get the session adapter for this agent (optional)
   * Returns the parser for the agent's native session logs, used by analytics cost
   * enrichment and native-session discovery.
   *
   * Agents that persist session transcripts implement this; others may omit it.
   *
   * @returns SessionAdapter instance or undefined
   */
  getSessionAdapter?(): SessionAdapter;

  /**
   * Get MCP configuration summary for this agent
   * Returns counts and server names for session metrics
   *
   * @param cwd - Current working directory
   * @returns MCP configuration summary
   */
  getMCPConfigSummary?(cwd: string): Promise<MCPConfigSummary>;

  /**
   * Get extensions scan summary for session metrics
   * Returns counts of agents/commands/skills/hooks/rules at project and global scopes
   *
   * @param cwd - Current working directory
   * @returns Extensions scan summary
   */
  getExtensionsSummary?(cwd: string): Promise<ExtensionsScanSummary>;

  /**
   * Install specific version of agent (optional, for version-managed agents)
   * @param version - Version string or channel ('latest', 'stable', 'supported')
   */
  installVersion?(version: string): Promise<string | null>;

  /**
   * Check version compatibility (optional, for version-managed agents)
   * @returns Version compatibility result
   */
  checkVersionCompatibility?(): Promise<VersionCompatibilityResult>;

  /**
   * Emit a one-time notice when the installed version differs from the
   * recommended one, and record it so later launches stay silent. Never
   * prompts, never blocks, never throws.
   */
  warnOnceIfUntested(): Promise<void>;

  /**
   * Detect installation method (optional, for installation-aware agents)
   * Returns how the agent was installed (npm vs native installer)
   * Used to warn users about deprecated installation methods
   *
   * @returns Installation method: 'npm', 'native', or 'unknown'
   */
  getInstallationMethod?(): Promise<'npm' | 'native' | 'unknown'>;

  /**
   * Check the agent's own settings for a cloud-provider selection that would send its traffic around the
   * CodeMie gateway, and ask the user whether to switch it off (optional). Called before a launch, before
   * an install, and before `proxy connect` configures the agent's clients. Changes nothing until
   * `apply()` of a `proceed` outcome is called. For `launch` it may also adjust `process.env`, which the
   * agent's child environment is built from.
   *
   * @param input - The flow, whether a question may be asked, the active profile and, for connect, the targets
   * @returns `proceed` with the switch to apply, or `stop` with guidance to print
   */
  checkProviderSettings?(input: ProviderSettingsCheckInput): Promise<ProviderSettingsCheckOutcome>;
}
