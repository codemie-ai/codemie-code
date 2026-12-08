/**
 * Configuration types for CodeMie Code
 */

import type { HooksConfiguration } from '../hooks/types.js';
import type { CanonicalReasoningEffort } from '../agents/core/types.js';

export enum StorageScope {
  GLOBAL = 'global',
  LOCAL = 'local',
}

/**
 * Minimal CodeMie integration info for config storage
 */
export interface CodeMieIntegrationInfo {
  id: string;
  alias: string;
}

/**
 * CodeMie assistant information
 */
/** An agent that `codemie setup skills` and `codemie setup assistants` write files for. */
export type RegistrationTarget = 'claude' | 'codex' | 'gemini' | 'agy';

export interface CodemieAssistant {
  id: string;
  name: string;
  slug: string;
  description?: string;
  project?: string;
  registeredAt: string;
  registrationMode?: 'agent' | 'skill';
  agentTargets?: RegistrationTarget[];
}

/**
 * CodeMie skill information
 */
export interface CodemieSkill {
  id: string;
  name: string;
  slug: string;
  description: string;
  project?: string;
  registeredAt: string;
  agentTargets?: RegistrationTarget[];
  /**
   * The folder name each target wrote: Claude Code adds the scope (and project) to it, the
   * other agents do not. Registrations saved before this was recorded have only `slug`.
   */
  targetSlugs?: Partial<Record<RegistrationTarget, string>>;
}

/**
 * Models one agent uses on a profile, chosen per agent by `codemie setup` (EPMCDME-15641).
 */
export interface AgentModelSet {
  /** The agent's models; never empty and always includes `activeModel`. */
  models: string[];
  /** The agent's active model. */
  activeModel: string;
  /**
   * Ids accepted despite the agent's model-name rule (typed names, catalog routers).
   * Always a subset of `models`; reported as unverified instead of incompatible.
   */
  confirmedModels?: string[];
}

/**
 * Provider profile configuration
 */
export interface ProviderProfile {
  name?: string;  // Optional - set during save
  provider?: string;
  baseUrl?: string;
  apiKey?: string;
  /**
   * Active model. On a profile with `agentModels` it is the first agent's active model, used by
   * agents outside the map and by profile-level displays.
   */
  model?: string;

  // Per-global-profile CodeMie identity (EPMCDME-15411). `codeMieProject: null`
  // means "this profile stays off CodeMie": such a record holds no URL or
  // integration. Local profiles still resolve identity via WorkspaceConfig.
  codeMieUrl?: string;
  codeMieProject?: string | null;
  codeMieIntegration?: CodeMieIntegrationInfo;
  /**
   * Per-agent models, keyed by base agent name (no `-acp` suffix). Absent on legacy profiles,
   * which keep the single `model` (see `resolveProfileModels` in `src/utils/config.ts`).
   */
  agentModels?: Record<string, AgentModelSet>;
  /** Reasoning/thinking effort level. Persisted profile default; CLI flag overrides. */
  reasoningEffort?: CanonicalReasoningEffort;

  // Claude model tier configuration (maps to ANTHROPIC_DEFAULT_*_MODEL)
  haikuModel?: string;
  sonnetModel?: string;
  opusModel?: string;
  /**
   * Non-Claude catalog models the user opted into for the Claude clients (the Claude Code
   * `/model` picker and Claude Desktop). Claude-family models are always offered; these are
   * added on top. Set with `codemie-claude models select`.
   */
  claudeExtraModels?: string[];

  timeout?: number;
  debug?: boolean;
  allowedDirs?: string[];
  ignorePatterns?: string[];

  // SSO-specific fields
  authMethod?: 'manual' | 'sso' | 'jwt' | 'api-key';
  ssoConfig?: {
    apiUrl?: string;
    cookiesEncrypted?: string;
  };

  // JWT-specific fields
  jwtConfig?: {
    token?: string;
    tokenEnvVar?: string;
    expiresAt?: number;
  };
  // Keycloak / SSO auth fields (required by SDK for SSO; not used with jwt_token)
  authServerUrl?: string;
  authRealm?: string;

  // AWS Bedrock-specific fields
  awsProfile?: string;
  awsRegion?: string;
  awsSecretAccessKey?: string;

  // Token configuration (for Claude Code with Bedrock)
  maxOutputTokens?: number;
  maxThinkingTokens?: number;

  // In-memory assistants/skills state (not persisted here; stored at MultiProviderConfig level)
  codemieAssistants?: CodemieAssistant[];
}

/**
 * CodeMie identity keys: the trio that attributes a session to a CodeMie
 * project. Stored per global profile; local profiles take them from the
 * scope workspace.
 */
export const IDENTITY_KEYS = ['codeMieUrl', 'codeMieProject', 'codeMieIntegration'] as const;
export type IdentityKey = typeof IDENTITY_KEYS[number];

/**
 * Identity as stored on a global profile. `codeMieProject: null` = off CodeMie.
 */
export interface StoredIdentity {
  codeMieUrl?: string;
  codeMieProject?: string | null;
  codeMieIntegration?: CodeMieIntegrationInfo;
}

/**
 * Workspace-level configuration: repo/tooling-context fields that are shared
 * across all profiles in a scope (global or local), so switching the active
 * profile does not drop workspace context. See MultiProviderConfig.workspace.
 */
export interface WorkspaceConfig {
  codeMieUrl?: string;
  codeMieProject?: string;  // Selected project/application name
  codeMieIntegration?: CodeMieIntegrationInfo;

  // Hooks configuration
  hooks?: HooksConfiguration;

  // Plugin configuration
  plugins?: {
    enabled?: string[];
    disabled?: string[];
    dirs?: string[];
  };

  // Assistants chat configuration
  assistants?: {
    maxHistoryMessages?: number; // Maximum conversation turns to load (default: 10, which loads 20 messages = 10 user + 10 AI)
  };

  // Skills search — internal catalog endpoint used by `codemie skills find`.
  // Overridden by the CODEMIE_SKILLS_SEARCH_URL env var. When unset, the
  // `find` command shows a friendly placeholder for the internal section
  // and does not make an internal HTTP call.
  skillsSearchUrl?: string;

  // Claude Code-specific settings
  claudeAutocompactPct?: number; // Auto-compact threshold percentage (sets CLAUDE_AUTOCOMPACT_PCT_OVERRIDE, default: 85)

  // Metrics configuration
  metrics?: {
    enabled?: boolean;  // Enable metrics collection (default: true)
    sync?: {
      enabled?: boolean;  // Enable metrics sync (default: true for SSO)
      interval?: number;  // Sync interval in ms (default: 300000 = 5 min)
      maxRetries?: number; // Max retry attempts (default: 3)
      dryRun?: boolean;   // Dry-run mode: log metrics without sending (default: false)
    };
  };
}

/**
 * Legacy single-provider configuration (version 1)
 */
export interface LegacyConfig {
  provider?: string;
  baseUrl?: string;
  apiKey?: string;
  model?: string;
  timeout?: number;
  debug?: boolean;
  allowedDirs?: string[];
  ignorePatterns?: string[];
  authMethod?: 'manual' | 'sso' | 'jwt' | 'api-key';
  codeMieUrl?: string;
  codeMieProject?: string;  // Selected project/application name
  codeMieIntegration?: CodeMieIntegrationInfo;
  ssoConfig?: {
    apiUrl?: string;
    cookiesEncrypted?: string;
  };
  jwtConfig?: {
    token?: string;
    tokenEnvVar?: string;
    expiresAt?: number;
  };
}

/**
 * Multi-provider configuration (version 2)
 */
export interface MultiProviderConfig {
  version: 2;
  activeProfile: string;
  codemieSkills?: CodemieSkill[];
  codemieAssistants?: CodemieAssistant[];
  userEmail?: string;
  workspace?: WorkspaceConfig;
  profiles: Record<string, ProviderProfile>;
}

/**
 * Configuration with source tracking (single field)
 */
export interface ConfigWithSource {
  value: any;
  source: 'default' | 'global' | 'project' | 'profile' | 'env' | 'dotenv' | 'cli';
}

/**
 * Configuration with source tracking (full config)
 */
export interface ConfigWithSources {
  config: CodeMieConfigOptions;    // Merged configuration
  hasLocalConfig: boolean;         // Whether local .codemie/ exists
  sources: Record<string, ConfigWithSource>;  // Track source of each field
}

/**
 * Unified configuration options (for runtime use)
 */
export type CodeMieConfigOptions = Omit<ProviderProfile, 'codeMieProject'> & WorkspaceConfig;

/**
 * Type guard to check if config is multi-provider format
 */
export function isMultiProviderConfig(config: any): config is MultiProviderConfig {
  return Boolean(
    config?.version === 2 && config.profiles && config.activeProfile
  );
}

/**
 * Type guard to check if config is legacy format
 */
export function isLegacyConfig(config: any): config is LegacyConfig {
  return Boolean(
    config && !config.version && (config.provider || config.baseUrl || config.apiKey)
  );
}
