/**
 * SSO Provider Setup Steps
 *
 * Implements interactive setup flow for CodeMie SSO provider.
 * Features:
 * - Browser-based SSO authentication
 * - CodeMie URL configuration
 * - LiteLLM integration discovery (optional)
 * - Model fetching from SSO API
 */

import { CodeMieError, ConfigurationError } from '../../../utils/errors.js';
import inquirer from 'inquirer';
import chalk from 'chalk';
import ora from 'ora';
import type {
  ProviderSetupSteps,
  ProviderCredentials,
  AuthValidationResult,
  AuthStatus
} from '../../core/types.js';
import type { SSOLoginResult } from './auth/index.js';
import type { CodeMieConfigOptions, CodeMieIntegrationInfo } from '../../../env/types.js';
import { ProviderRegistry } from '../../core/registry.js';
import { CodeMieSSO } from './sso.auth.js';
import { authMaterial, resolveSSOAuth } from './auth/index.js';
import { SSOModelProxy } from './sso.models.js';
import { fetchCodeMieModels, fetchCodeMieIntegrations } from './sso.http-client.js';
import type { CodeMieIntegration } from '../../core/types.js';
import { logger } from '../../../utils/logger.js';
import { HEADLESS_LOGIN_TIMEOUT_MS } from '../../core/login-timeouts.js';
import {
  DEFAULT_CODEMIE_BASE_URL,
  authenticateWithCodeMie,
  promptForCodeMieUrl,
  selectCodeMieProject,
  getPlatformUrl
} from '../../core/codemie-auth-helpers.js';

/**
 * SSO setup steps implementation
 */
/** Thrown by selectIntegrationForProject() when `onFetchError: 'throw'` and the list cannot be fetched. */
export class IntegrationFetchError extends CodeMieError {
  constructor(message: string) {
    super(message);
    this.name = 'IntegrationFetchError';
  }
}

/**
 * LiteLLM integration step for a picked project, shared by `codemie setup` and the
 * launch-time project prompt: one integration is auto-selected, several are
 * offered in a list, none means no integration.
 *
 * @param options.onFetchError - `none` (setup): warn and continue without an
 *   integration; `throw`: raise IntegrationFetchError so the caller saves nothing
 */
/**
 * Fetch the integrations visible to the caller, filtered to the picked project. A fetch failure
 * either throws (`onFetchError: 'throw'`) or yields an empty list and a returned message.
 */
async function fetchProjectIntegrations(
  apiUrl: string,
  auth: Record<string, string> | string,
  project: string | undefined,
  onFetchError: 'none' | 'throw'
): Promise<{ integrations: CodeMieIntegration[]; fetchError: string | undefined }> {
  const integrationsSpinner = ora('Fetching user integrations...').start();
  try {
    // Use the caller's auth directly (same as the userInfo fetch) instead of retrieving from storage
    const allIntegrations = await fetchCodeMieIntegrations(apiUrl, auth);
    integrationsSpinner.stop();
    // Filter by project if specified
    const integrations = project
      ? allIntegrations.filter(integration => integration.project_name === project)
      : allIntegrations;
    return { integrations, fetchError: undefined };
  } catch (error) {
    integrationsSpinner.stop();
    const fetchError = error instanceof Error ? error.message : String(error);
    if (onFetchError === 'throw') {
      throw new IntegrationFetchError(fetchError);
    }
    // Don't fail setup - integrations are optional. Nothing is returned, so saving the profile
    // keeps an integration already stored for the same project (preserve existing on failure).
    console.log(chalk.yellow(
      `⚠️  Could not fetch integrations: ${fetchError}. An integration already saved for this project is kept.\n`
    ));
    return { integrations: [], fetchError };
  }
}

export async function selectIntegrationForProject(
  apiUrl: string,
  auth: Record<string, string> | string,
  project: string | undefined,
  options: { onFetchError?: 'none' | 'throw' } = {}
): Promise<CodeMieIntegrationInfo | undefined> {
  const { integrations, fetchError: integrationsFetchError } =
    await fetchProjectIntegrations(apiUrl, auth, project, options.onFetchError ?? 'none');

  const projectLabel = project ? ` for project "${project}"` : '';

  if (integrations.length === 1) {
    // Auto-select the only available integration
    const single = integrations[0];
    return { id: single.id, alias: single.alias };
  }
  if (integrations.length > 1) {
    console.log(chalk.cyan(`📦 Found ${integrations.length} LiteLLM integration(s)${projectLabel}\n`));
    const integrationAnswers = await inquirer.prompt([
      {
        type: 'list',
        name: 'integration',
        message: 'Select LiteLLM integration:',
        choices: integrations.map(i => ({
          name: `${i.alias} (${i.project_name || 'Default'})`,
          value: { id: i.id, alias: i.alias }
        }))
      }
    ]);
    return integrationAnswers.integration;
  }

  if (integrationsFetchError) {
    logger.debug(`Proceeding without LiteLLM integration (fetch failed): ${integrationsFetchError}`);
  } else {
    logger.debug(`No LiteLLM integrations configured${projectLabel}`);
  }
  return undefined;
}

/**
 * Fetch the applications for a fresh login and select one. Project selection is required:
 * any failure is re-thrown with the project-selection message.
 */
async function chooseProject(
  authResult: SSOLoginResult
): Promise<{ selectedProject: string | undefined; selectedUserEmail: string | undefined }> {
  console.log(chalk.cyan('📂 Fetching available projects...\n'));
  try {
    // The login result carries the credential the resolver stored (cookie or JWT)
    if (!authResult.apiUrl || !authResult.auth) {
      throw new ConfigurationError('API URL or credentials not found in authentication result');
    }
    const { project, userEmail } = await selectCodeMieProject(authResult.auth);
    return { selectedProject: project, selectedUserEmail: userEmail };
  } catch (error) {
    const errorMsg = error instanceof Error ? error.message : String(error);
    console.log(chalk.red(`✗ Project selection failed: ${errorMsg}
`));

    // Fail fast - project selection is required
    throw new Error(`Project selection required: ${errorMsg}`);
  }
}

/**
 * Run the SSO login chosen at re-auth and report the outcome. Headless login prompts for input,
 * so it gets no spinner.
 */
async function runReauthLogin(codeMieUrl: string, headless: boolean): Promise<boolean> {
  const spinner = headless ? undefined : ora('Launching SSO authentication...').start();

  const sso = new CodeMieSSO();
  const result = await sso.authenticate({
    codeMieUrl,
    timeout: headless ? HEADLESS_LOGIN_TIMEOUT_MS : 120000,
    ...(headless ? { headless: true } : {}),
    // The account question is printed and asked: the spinner must not redraw over it
    beforeConfirmation: () => spinner?.stop(),
  });

  if (result.success) {
    if (spinner) spinner.succeed(chalk.green('SSO authentication successful'));
    else console.log(chalk.green('SSO authentication successful'));
    return true;
  } else {
    if (spinner) spinner.fail(chalk.red('SSO authentication failed'));
    else console.log(chalk.red('SSO authentication failed'));
    console.log(chalk.red(`Error: ${result.error}`));
    return false;
  }
}

export const SSOSetupSteps: ProviderSetupSteps = {
  name: 'ai-run-sso',

  /**
   * Step 1: Gather credentials/configuration
   *
   * Prompts for CodeMie URL and performs browser-based authentication
   */
  async getCredentials(_isUpdate = false, options?: { headless?: boolean }): Promise<ProviderCredentials> {
    const codeMieUrl = await promptForCodeMieUrl(DEFAULT_CODEMIE_BASE_URL);

    // Authenticate via browser
    console.log(chalk.cyan(options?.headless
      ? '\n🔐 Authenticating (paste-back, no browser launch)...\n'
      : '\n🔐 Authenticating via browser...\n'));
    const authResult = options?.headless
      ? await authenticateWithCodeMie(codeMieUrl, HEADLESS_LOGIN_TIMEOUT_MS, true)
      : await authenticateWithCodeMie(codeMieUrl, 120000);

    if (!authResult.success) {
      throw new Error(`SSO authentication failed: ${authResult.error || 'Unknown error'}`);
    }

    console.log(chalk.green('✓ Authentication successful!\n'));

    const { selectedProject, selectedUserEmail } = await chooseProject(authResult);
    // Narrow here: the later calls need the resolved credential
    if (!authResult.auth) {
      throw new ConfigurationError('API URL or credentials not found in authentication result');
    }
    const integrationInfo = await selectIntegrationForProject(
      authResult.auth.apiUrl,
      authMaterial(authResult.auth),
      selectedProject
    );

    return {
      baseUrl: authResult.apiUrl,
      additionalConfig: {
        codeMieUrl,
        codeMieProject: selectedProject,
        userEmail: selectedUserEmail,
        codeMieIntegration: integrationInfo,
        apiUrl: authResult.apiUrl,
        // Reused by fetchModels() below so it hits the API with the same
        // authenticated session instead of re-resolving credentials from
        // storage (which can race with the credential store write on Windows).
        auth: authResult.auth
      }
    };
  },

  /**
   * Step 2: Fetch available models
   *
   * Queries SSO API to discover available models
   */
  async fetchModels(credentials: ProviderCredentials): Promise<string[]> {
    const modelProxy = new SSOModelProxy(credentials.baseUrl);
    const models = await modelProxy.fetchModels({
      codeMieUrl: credentials.additionalConfig?.codeMieUrl,
      baseUrl: credentials.baseUrl,
      auth: credentials.additionalConfig?.auth
    } as CodeMieConfigOptions);

    return models.map(m => m.id);
  },

  /**
   * Step 3: Build final configuration
   *
   * Transform credentials + model selection into CodeMieConfigOptions
   */
  buildConfig(
    credentials: ProviderCredentials,
    selectedModel: string
  ): Partial<CodeMieConfigOptions> {
    const config: Partial<CodeMieConfigOptions> = {
      provider: 'ai-run-sso',
      codeMieUrl: credentials.additionalConfig?.codeMieUrl as string | undefined,
      codeMieProject: credentials.additionalConfig?.codeMieProject as string | undefined,
      apiKey: "sso-provided",
      baseUrl: credentials.baseUrl,
      model: selectedModel
    };

    // Only include codeMieIntegration if it has a value
    const integration = credentials.additionalConfig?.codeMieIntegration as CodeMieIntegrationInfo | undefined;
    if (integration) {
      config.codeMieIntegration = integration;
    }

    return config;
  },

  /**
   * Validate SSO authentication status
   *
   * Checks credential validity, expiration, and API access
   */
  async validateAuth(config: CodeMieConfigOptions): Promise<AuthValidationResult> {
    try {
      const baseUrl = getPlatformUrl(config);
      if (!baseUrl) {
        return {
          valid: false,
          error: 'No CodeMie URL configured'
        };
      }

      const auth = await resolveSSOAuth(config);

      if (!auth) {
        return {
          valid: false,
          error: `No SSO credentials found for ${baseUrl}. Please run: codemie profile login --url ${baseUrl}`
        };
      }

      // Test API access
      try {
        // Only checks that the session can read the catalog; no project narrowing needed.
        await fetchCodeMieModels(auth.apiUrl, authMaterial(auth), undefined);
      } catch (error) {
        return {
          valid: false,
          error: `API access test failed: ${error instanceof Error ? error.message : String(error)}`
        };
      }

      return {
        valid: true,
        expiresAt: auth.expiresAt
      };
    } catch (error) {
      return {
        valid: false,
        error: error instanceof Error ? error.message : String(error)
      };
    }
  },

  /**
   * Prompt user for re-authentication
   *
   * Interactive re-auth flow when validation fails
   */
  async promptForReauth(config: CodeMieConfigOptions): Promise<boolean> {
    try {
      // Show warning about credentials
      console.log(chalk.yellow('\n⚠️  Authentication required\n'));

      const { choice } = await inquirer.prompt([
        {
          type: 'list',
          name: 'choice',
          message: 'Re-authenticate now?',
          choices: [
            { name: 'Yes, open the browser', value: 'browser' },
            { name: 'Yes, but paste the login result (no browser on this machine)', value: 'paste' },
            { name: 'No', value: 'no' }
          ],
          default: 'browser'
        }
      ]);

      if (choice === 'no') {
        return false;
      }
      const headless = choice === 'paste';

      // Run authentication
      const codeMieUrl = getPlatformUrl(config);
      if (!codeMieUrl) {
        console.log(chalk.red('\n✗ No CodeMie URL configured\n'));
        return false;
      }

      return await runReauthLogin(codeMieUrl, headless);
    } catch (error) {
      logger.error('Re-authentication failed:', error);
      return false;
    }
  },

  /**
   * Get authentication status for display
   *
   * Returns current auth status information
   */
  async getAuthStatus(config: CodeMieConfigOptions): Promise<AuthStatus> {
    try {
      const auth = await resolveSSOAuth(config);

      if (!auth) {
        return { authenticated: false };
      }

      return {
        authenticated: true,
        expiresAt: auth.expiresAt,
        apiUrl: auth.apiUrl
      };
    } catch (error) {
      logger.error('Failed to get auth status:', error);
      return { authenticated: false };
    }
  }
};

// Auto-register setup steps
ProviderRegistry.registerSetupSteps('ai-run-sso', SSOSetupSteps);
