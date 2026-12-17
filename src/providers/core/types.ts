/**
 * Core Types for Provider Plugin Architecture
 *
 * Defines all TypeScript interfaces and types for the provider plugin system.
 */

import type { CodeMieConfigOptions } from '../../env/types.js';
import type { ProviderLifecycleHooks } from '../../agents/core/types.js';

/**
 * Provider capabilities
 */
export type ProviderCapability =
  | 'streaming'          // Supports streaming
  | 'tools'              // Supports function calling
  | 'vision'             // Supports image inputs
  | 'embeddings'         // Supports embeddings
  | 'model-management'   // Can install/uninstall models
  | 'fine-tuning'        // Supports fine-tuning
  | 'function-calling'   // Supports function/tool calling
  | 'json-mode'          // Supports JSON mode
  | 'sso-auth';          // Requires SSO authentication

/**
 * Model metadata for enriched display
 */
export interface ModelMetadata {
  name: string;                      // Display name
  description?: string;              // Model description
  popular?: boolean;                 // Mark as popular/recommended
  contextWindow?: number;            // Token context window
  minMemoryGb?: number;              // Minimum memory (RAM/VRAM) to run locally - omit for cloud-hosted models
  pricing?: {                        // Pricing information (optional)
    input: number;
    output: number;
  };
}

/**
 * Authentication type for providers
 */
export type AuthenticationType = 'api-key' | 'sso' | 'oauth' | 'jwt' | 'none';

/**
 * Known provider names — use instead of hardcoded strings
 */
export const ProviderName = {
  BEARER_AUTH: 'bearer-auth',
  AI_RUN_SSO: 'ai-run-sso',
  LITELLM: 'litellm',
  BEDROCK: 'bedrock',
  OLLAMA: 'ollama',
  ANTHROPIC_SUBSCRIPTION: 'anthropic-subscription',
} as const;

/**
 * Auth method values — use instead of hardcoded strings
 */
export const AuthMethod = {
  JWT: 'jwt',
  SSO: 'sso',
  MANUAL: 'manual',
  API_KEY: 'api-key',
} as const;

/**
 * Provider template - declarative metadata
 *
 * Auto-registers with ProviderRegistry via @registerProvider decorator
 */
export interface ProviderTemplate {
  // Identity
  name: string;                      // Internal ID (e.g., 'ollama', 'ai-run-sso')
  displayName: string;               // User-facing name (e.g., 'Ollama', 'CodeMie SSO')
  description: string;               // Short description for UI

  // Connectivity
  defaultPort?: number;              // Default port (e.g., 11434 for Ollama)
  defaultBaseUrl: string;            // Default API endpoint
  requiresAuth?: boolean;            // Whether authentication is required (default: false)
  authType?: AuthenticationType;     // Authentication method (default: 'api-key')

  // UI & UX
  priority?: number;                 // Display priority (0=highest, used for sorting)
  defaultProfileName?: string;       // Suggested profile name in setup wizard
  hidden?: boolean;                  // Hide from interactive setup (for programmatic/script use only)

  // Model Configuration
  recommendedModels: string[];       // Default recommended models
  modelMetadata?: Record<string, ModelMetadata>; // Enriched model information

  // Capabilities
  capabilities: ProviderCapability[]; // Supported features
  supportsModelInstallation: boolean; // Can install models locally
  supportsStreaming?: boolean;       // Supports streaming responses (default: true)

  // Health & Setup
  healthCheckEndpoint?: string;      // Endpoint for health check
  setupInstructions?: string;        // Markdown installation guide

  // Custom Extensions
  customProperties?: Record<string, unknown>; // Provider-specific metadata

  // Environment Variable Export (Pluggable)
  /**
   * Provider-specific environment variable export function
   * Transforms provider-specific config fields to CODEMIE_* env vars
   *
   * This allows providers to export their custom fields without hardcoding
   * logic in ConfigLoader. Providers own their env transformation logic.
   *
   * @param config - Provider profile configuration
   * @returns Record of environment variables to export
   *
   * @example
   * exportEnvVars: (config) => {
   *   const env: Record<string, string> = {};
   *   if (config.awsProfile) env.CODEMIE_AWS_PROFILE = config.awsProfile;
   *   if (config.awsRegion) env.CODEMIE_AWS_REGION = config.awsRegion;
   *   return env;
   * }
   */
  exportEnvVars?: (config: CodeMieConfigOptions) => Record<string, string>;

  // Agent Lifecycle Hooks (Pluggable)
  /**
   * Provider-specific hooks for agents
   * Key = agent name ('claude', 'gemini')
   * Value = lifecycle hooks for that agent
   *
   * @example
   * agentHooks: {
   *   'claude': {
   *     beforeRun: async (env, config) => {
   *       env.CLAUDE_CODE_USE_BEDROCK = '1';
   *       return env;
   *     }
   *   }
   * }
   */
  agentHooks?: Record<string, ProviderLifecycleHooks>;
}

/**
 * Model information
 */
export interface ModelInfo {
  id: string;                        // Model ID
  name: string;                      // Display name
  description?: string;              // Model description
  size?: number;                     // Model size in bytes
  contextWindow?: number;            // Token context window
  popular?: boolean;                 // Mark as popular/recommended
  metadata?: Record<string, unknown>; // Additional metadata
}

/**
 * Health check result
 */
export interface HealthCheckResult {
  provider: string;                  // Provider name
  status: 'healthy' | 'unhealthy' | 'unreachable'; // Status
  message: string;                   // Status message
  version?: string;                  // Provider version
  models?: ModelInfo[];              // Available models
  remediation?: string;              // Instructions to fix issues
  details?: HealthCheckDetail[];     // Detailed check results
}

/**
 * Health check detail
 */
export interface HealthCheckDetail {
  status: 'ok' | 'warning' | 'error'; // Status
  message: string;                   // Detail message
  hint?: string;                     // Actionable hint
}

/**
 * Health check configuration
 */
export interface HealthCheckConfig {
  provider: string;                  // Provider name
  baseUrl: string;                   // Base URL to check
  timeout?: number;                  // Timeout in milliseconds (default: 5000)
  headers?: Record<string, string>;  // Additional headers
}

/**
 * Provider health check interface
 *
 * Extends base implementation for common patterns
 */
export interface ProviderHealthCheck {
  /**
   * Check if this health check supports the given provider
   */
  supports(provider: string): boolean;

  /**
   * Run health check against provider
   */
  check(config: CodeMieConfigOptions): Promise<HealthCheckResult>;
}

/**
 * Installation progress callback
 */
export interface InstallProgress {
  status: 'downloading' | 'installing' | 'complete' | 'error';
  progress?: number;                 // 0-100
  message?: string;                  // Progress message
}

/**
 * Model installer interface
 *
 * For providers that support local model installation (Ollama, LM Studio)
 */
export interface ModelInstallerProxy {
  /**
   * Check if installation is supported
   */
  supportsInstallation(): boolean;

  /**
   * List installed models
   */
  listModels(): Promise<ModelInfo[]>;

  /**
   * Install model with progress tracking
   */
  installModel(modelName: string, onProgress?: (status: InstallProgress) => void): Promise<void>;

  /**
   * Remove model
   */
  removeModel(modelName: string): Promise<void>;

  /**
   * Get detailed model information
   */
  getModelInfo(modelName: string): Promise<ModelInfo | null>;
}

/**
 * Provider model fetcher interface
 *
 * For setup wizard - discover available models
 */
export interface ProviderModelFetcher {
  /**
   * Check if this fetcher supports the given provider
   */
  supports(provider: string): boolean;

  /**
   * Fetch available models for setup wizard
   *
   * Returns installed models if available, otherwise recommended models
   */
  fetchModels(config: CodeMieConfigOptions): Promise<ModelInfo[]>;
}

/**
 * Provider credentials result
 */
export interface ProviderCredentials {
  baseUrl?: string;
  apiKey?: string;
  additionalConfig?: Record<string, unknown>;
}

/**
 * Validation result
 */
export interface ValidationResult {
  valid: boolean;
  errors?: string[];
}

/**
 * Provider setup steps interface
 *
 * Defines interactive setup flow for a provider
 *
 * Note: name should match the provider template name
 * Display name and other metadata come from the template
 */
export interface ProviderSetupSteps {
  // Identity (matches provider template)
  name: string;

  /**
   * Step 1: Gather credentials/configuration
   *
   * Interactive prompts for API keys, URLs, etc.
   */
  getCredentials(isUpdate?: boolean, options?: { headless?: boolean }): Promise<ProviderCredentials>;

  /**
   * Step 2: Fetch available models
   *
   * Query provider API to discover models
   */
  fetchModels(credentials: ProviderCredentials): Promise<string[]>;

  /**
   * Optional: choose model programmatically and skip interactive model selection
   */
  selectModel?(
    credentials: ProviderCredentials,
    models: string[],
    template?: ProviderTemplate
  ): Promise<string | null | undefined>;

  /**
   * Optional: interactive live search against an external model catalog
   * (e.g. Ollama's model library). Runs its own prompts and returns the
   * chosen model id, or null if the user cancelled/backed out - the caller
   * falls back to the normal model list in that case.
   */
  searchModel?(credentials: ProviderCredentials): Promise<string | null>;

  /**
   * Optional: compute which of the given models should be marked/starred
   * as recommended, using live signals (fits the current machine, has the
   * capabilities a coding agent needs, real-world popularity) instead of a
   * static hardcoded list. Returning fewer/no ids is fine - callers treat
   * this as "no recommendation" rather than an error.
   */
  getRecommendedModels?(models: string[], credentials: ProviderCredentials): Promise<string[]>;

  /**
   * Step 3: Build final configuration
   *
   * Transform credentials + model selection into CodeMieConfigOptions
   */
  buildConfig(
    credentials: ProviderCredentials,
    selectedModel: string
  ): Partial<CodeMieConfigOptions>;

  /**
   * Optional: Install model during setup
   *
   * For providers that support model installation (e.g., Ollama)
   */
  installModel?(
    credentials: ProviderCredentials,
    selectedModel: string,
    availableModels: string[]
  ): Promise<void>;

  /**
   * Optional: Custom validation
   */
  validate?(config: Partial<CodeMieConfigOptions>): Promise<ValidationResult>;

  /**
   * Optional: Post-setup actions
   */
  postSetup?(config: Partial<CodeMieConfigOptions>): Promise<void>;

  /**
   * Optional: Validate authentication status
   *
   * Provider-specific auth validation (e.g., SSO credential checks)
   */
  validateAuth?(config: CodeMieConfigOptions): Promise<AuthValidationResult>;

  /**
   * Optional: Prompt for re-authentication
   *
   * Interactive re-auth flow when validation fails
   */
  promptForReauth?(config: CodeMieConfigOptions): Promise<boolean>;

  /**
   * Optional: Get authentication status for display
   *
   * Returns current auth status information
   */
  getAuthStatus?(config: CodeMieConfigOptions): Promise<AuthStatus>;
}

/**
 * Authentication validation result
 */
export interface AuthValidationResult {
  valid: boolean;
  error?: string;
  expiresAt?: number;
}

/**
 * Authentication status information
 */
export interface AuthStatus {
  authenticated: boolean;
  expiresAt?: number;
  apiUrl?: string;
}

/**
 * SSO Authentication Types
 */

/**
 * SSO authentication configuration
 */
export interface SSOAuthConfig {
  codeMieUrl: string;
  timeout?: number;
  /** Suppress stdout banners (e.g. browser-opening messages). Use when a caller's
   * own stdout contract (e.g. a hook's JSON response) cannot tolerate extra output. */
  quiet?: boolean;
  /** Paste-back login for machines without a browser: print the login URL and read the
   * pasted token instead of starting a callback server. Opt-in only; never inferred. */
  headless?: boolean;
  /** Called right before a question about the login is shown: the API address when it differs from
   * the one signed in to, or the account for a pasted login. A caller that runs a spinner stops it
   * here, so the spinner does not redraw over the question. */
  beforeConfirmation?: () => void;
}

/**
 * SSO authentication result
 */
export interface SSOAuthResult {
  success: boolean;
  apiUrl?: string;
  cookies?: Record<string, string>;
  /**
   * JWT bearer token, extracted from the callback payload's `authorization` field (with any
   * `Bearer ` prefix stripped). Used when a reverse proxy in front of the backend strips cookies
   * entirely (`cookies` then arrives absent or empty).
   */
  jwt?: string;
  error?: string;
}

/**
 * CodeMie model metadata
 */
export interface CodeMieModel {
  id?: string;
  base_name?: string;
  deployment_name?: string;
  label?: string;
  name?: string;
  description?: string;
  context_length?: number;
  provider?: string;
  multimodal?: boolean;
  react_agent?: boolean;
  enabled?: boolean;
  default?: boolean;
}

/**
 * SSO credentials for storage
 */
export interface SSOCredentials {
  cookies: Record<string, string>;
  apiUrl: string;
  expiresAt?: number;
  /** Marks the record as a cookie login. Absent on records written before 2026-11. */
  authType?: 'cookie';
  /** When the record was stored (epoch ms); decides which login is newest. Absent on records written before 2026-11. */
  storedAt?: number;
  /**
   * Signed-in email, attached at runtime by `withVerifiedOwner` (credential-owner.ts) for these exact
   * cookies. Not part of the stored login; absent until established.
   */
  email?: string;
}

/**
 * JWT credentials for storage
 */
export interface JWTCredentials {
  token: string;
  apiUrl: string;
  expiresAt?: number;
  /** Marks the record as a JWT login. Absent on records written before 2026-11. */
  authType?: 'jwt';
  /** When the record was stored (epoch ms); decides which login is newest. Absent on records written before 2026-11. */
  storedAt?: number;
}

/**
 * Unified authentication credentials
 */
export type AuthCredentials = SSOCredentials | JWTCredentials;

/**
 * CodeMie integration metadata
 */
export interface CodeMieIntegration {
  id: string;
  alias: string;
  project_name: string;
  credential_type: string;
  created_at?: string;
  updated_at?: string;
}

/**
 * CodeMie integrations API response
 */
export interface CodeMieIntegrationsResponse {
  data?: CodeMieIntegration[];
  // Allow for flexible response structure
  [key: string]: any;
}
