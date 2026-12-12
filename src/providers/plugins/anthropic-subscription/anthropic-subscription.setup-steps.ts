/**
 * Anthropic Subscription Setup Steps
 *
 * Interactive setup flow for native Claude Code authentication.
 */

import inquirer from 'inquirer';
import type { ProviderCredentials, ProviderSetupSteps } from '../../core/types.js';
import { ProviderRegistry } from '../../core/registry.js';
import type { CodeMieConfigOptions } from '../../../env/types.js';
import { logger } from '../../../utils/logger.js';
import { ConfigurationError } from '../../../utils/errors.js';
import { hasInteractiveTerminal, NO_TTY_MESSAGE } from '../../../utils/interactive.js';
import { AnthropicSubscriptionTemplate } from './anthropic-subscription.template.js';
import { HEADLESS_LOGIN_TIMEOUT_MS } from '../../core/login-timeouts.js';
import {
  DEFAULT_CODEMIE_BASE_URL,
  authenticateWithCodeMie,
  promptForCodeMieUrl,
  selectCodeMieProject
} from '../../core/codemie-auth-helpers.js';
import {
  ensureClaudeCliAvailable,
  getClaudeAuthStatus,
  runClaudeBrowserLogin
} from './anthropic-subscription.auth.js';

const HEADLESS_INSTRUCTIONS = [
  'No browser on this machine? Two ways to sign in to Claude Code:',
  '  1. `claude auth login` (starting now): open the printed URL on any machine, then paste the code back here.',
  '  2. Run `claude setup-token` on a machine with a browser, then export CLAUDE_CODE_OAUTH_TOKEN with the result here and rerun setup.'
].join('\n');

// Same TTY requirement as the SSO paste prompt (NO_TTY_MESSAGE), with the Claude routes appended
const NO_TTY_CLAUDE_MESSAGE =
  `${NO_TTY_MESSAGE} ` +
  'Run setup from one to use `claude auth login`, or run `claude setup-token` on a machine with a browser, ' +
  'export CLAUDE_CODE_OAUTH_TOKEN here, then run setup again.';

const LOGIN_NOT_COMPLETED_MESSAGE =
  'Claude login did not complete. Retry `claude auth login` (paste the code it prints back into the prompt), ' +
  'or run `claude setup-token` on a machine with a browser and export CLAUDE_CODE_OAUTH_TOKEN here, then run setup again.';

/**
 * Headless `claude auth login`: needs a terminal, prints both sign-in routes first, and replaces
 * the CLI's bare failure text (such as a timeout) with a message that names both routes.
 *
 * @throws ConfigurationError when stdin or stdout is not a TTY, or when the login does not complete.
 */
async function runHeadlessClaudeLogin(): Promise<void> {
  if (!hasInteractiveTerminal()) {
    throw new ConfigurationError(NO_TTY_CLAUDE_MESSAGE);
  }
  console.log(HEADLESS_INSTRUCTIONS);
  try {
    await runClaudeBrowserLogin();
  } catch (error) {
    logger.debug('Headless claude auth login failed:', error);
    throw new ConfigurationError(LOGIN_NOT_COMPLETED_MESSAGE);
  }
}

export const AnthropicSubscriptionSetupSteps: ProviderSetupSteps = {
  name: 'anthropic-subscription',

  async getCredentials(_isUpdate = false, options?: { headless?: boolean }): Promise<ProviderCredentials> {
    logger.info('Anthropic Subscription Setup');
    logger.info('This provider uses Claude Code native browser authentication.');
    logger.info('CodeMie will not store an Anthropic API key for this profile.');

    await ensureClaudeCliAvailable();

    const currentStatus = await getClaudeAuthStatus();
    if (!currentStatus.loggedIn) {
      logger.info('Claude Code is not authenticated yet.');
      if (options?.headless) {
        await runHeadlessClaudeLogin();
      } else {
        logger.info('Launching native Claude browser login...');
        await runClaudeBrowserLogin();
      }
    } else {
      logger.success('Claude Code is already authenticated');
    }

    const finalStatus = await getClaudeAuthStatus();
    if (!finalStatus.loggedIn) {
      throw new ConfigurationError(
        'Claude Code authentication is required. Complete `claude auth login` (paste the code it prints back into the prompt), ' +
        'or run `claude setup-token` on a machine with a browser and export CLAUDE_CODE_OAUTH_TOKEN here, then run setup again.'
      );
    }

    logger.success(`Claude native auth confirmed (${finalStatus.authMethod || 'unknown'})`);

    const answers = await inquirer.prompt([
      {
        type: 'confirm',
        name: 'enableCodeMieAnalytics',
        message: 'Login to CodeMie platform to enable analytics sync?',
        default: false
      }
    ]);

    let codeMieUrl: string | undefined;
    let codeMieProject: string | undefined;
    let userEmail: string | undefined;

    if (answers.enableCodeMieAnalytics) {
      codeMieUrl = await promptForCodeMieUrl(
        DEFAULT_CODEMIE_BASE_URL,
        'CodeMie platform URL for analytics sync:'
      );

      logger.info('Authenticating to CodeMie platform...');
      const authResult = options?.headless
        ? await authenticateWithCodeMie(codeMieUrl, HEADLESS_LOGIN_TIMEOUT_MS, true)
        : await authenticateWithCodeMie(codeMieUrl, 120000);

      if (!authResult.success) {
        throw new ConfigurationError(`CodeMie authentication failed: ${authResult.error || 'Unknown error'}`);
      }

      if (!authResult.auth) {
        throw new ConfigurationError('API URL or credentials not found in authentication result');
      }

      logger.success('CodeMie authentication successful');
      logger.info('Fetching available projects...');
      ({ project: codeMieProject, userEmail } = await selectCodeMieProject(authResult.auth));
      logger.success('Analytics sync enabled for CodeMie platform');
    }

    return {
      baseUrl: AnthropicSubscriptionTemplate.defaultBaseUrl,
      apiKey: '',
      additionalConfig: {
        authMethod: 'manual',
        codeMieUrl,
        codeMieProject,
        userEmail
      }
    };
  },

  async fetchModels(_credentials: ProviderCredentials): Promise<string[]> {
    // No live catalog exists for this provider — return empty so setup prompts
    // the user to enter a model manually instead of showing a static list.
    return [];
  },

  async selectModel(
    credentials: ProviderCredentials,
    models: string[]
  ): Promise<string | null> {
    if (credentials.additionalConfig?.codeMieUrl) {
      // Unattended/auto-config path (analytics sync already linked) — no user
      // is present to prompt. The stored value is never actually forced onto
      // the claude CLI (exportEnvVars always blanks the model tiers for this
      // provider), so a family token here is a harmless placeholder, not a
      // pinned version that could go stale.
      return models[0] || AnthropicSubscriptionTemplate.recommendedModels[0] || null;
    }

    return null;
  },

  buildConfig(
    credentials: ProviderCredentials,
    selectedModel: string
  ): Partial<CodeMieConfigOptions> {
    return {
      provider: 'anthropic-subscription',
      baseUrl: credentials.baseUrl || AnthropicSubscriptionTemplate.defaultBaseUrl,
      apiKey: '',
      model: selectedModel,
      authMethod: 'manual',
      codeMieUrl: credentials.additionalConfig?.codeMieUrl as string | undefined,
      codeMieProject: credentials.additionalConfig?.codeMieProject as string | undefined,
    };
  }
};

ProviderRegistry.registerSetupSteps('anthropic-subscription', AnthropicSubscriptionSetupSteps);
