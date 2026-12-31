/**
 * CodeMie SDK Client Utilities
 *
 * Shared utilities for initializing and working with CodeMieClient
 */

import ora from 'ora';
import chalk from 'chalk';
import type { CodeMieClient } from 'codemie-sdk';
import type { CodeMieConfigOptions } from '../env/types.js';
import { getPlatformUrl } from '../providers/core/codemie-auth-helpers.js';
import { resolveSSOAuth, toSdkAuthOptions } from '../providers/plugins/sso/auth/index.js';
import { ConfigLoader } from './config.js';
import { ConfigurationError, SignInRequiredError } from './errors.js';
import { logger } from './logger.js';
import { applySystemProxyEnvironment } from './system-proxy.js';
import { installNetworkErrorCapture } from './network-error-capture.js';

/**
 * Value of the `X-CodeMie-Client` header on hosted application writes.
 *
 * The backend's SSO hosted-write contract accepts a hosted write only when the
 * request carries exactly one `X-CodeMie-Client: codemie-cli` header. The SDK
 * sends it on hosted writes only. This is a fixed marker for every client
 * CodeMie Code builds, not the per-agent client type (CODEMIE_CLIENT_TYPE).
 */
export const HOSTED_WRITE_CLIENT_MARKER = 'codemie-cli';

/**
 * Get authenticated CodeMieClient instance
 *
 * @param quiet - Suppress spinner and status messages
 * @param config - Configuration to authenticate with; the active one is loaded when omitted
 * @returns Initialized CodeMieClient instance
 * @throws ConfigurationError if setup is incomplete or credentials are invalid
 */
export async function getCodemieClient(
  quiet = false,
  config?: CodeMieConfigOptions
): Promise<CodeMieClient> {
  let spinner;
  if (!quiet) {
    spinner = ora('Loading configuration...').start();
  }

  // 1. Load configuration
  let activeConfig: CodeMieConfigOptions;
  try {
    activeConfig = config ?? await ConfigLoader.load();
  } catch {
    if (spinner) {
      spinner.fail(chalk.red('Failed to load configuration'));
    }
    throw new ConfigurationError(
      'No configuration found. Please run "codemie setup" first.'
    );
  }

  // 2. Get stored SSO credentials
  if (spinner) {
    spinner.text = 'Retrieving authentication credentials...';
  }

  // Profile baseUrl is tried first, workspace codeMieUrl is the fallback
  const credentialLookupUrl = getPlatformUrl(activeConfig);

  logger.debug('Attempting to retrieve SSO credentials', {
    baseUrl: activeConfig.baseUrl,
    credentialLookupUrl,
    hasBaseUrl: !!activeConfig.baseUrl
  });

  const auth = await resolveSSOAuth(activeConfig);

  logger.debug('SSO credentials retrieval result', {
    hasCredentials: !!auth,
    authType: auth?.type,
    hasApiUrl: !!auth?.apiUrl
  });

  if (!auth || !auth.apiUrl) {
    if (spinner) {
      spinner.fail(chalk.red('No valid SSO credentials found'));
    }
    logger.error('SSO credentials not found or incomplete', {
      credentials: auth ? 'exists but incomplete' : 'not found',
      baseUrl: activeConfig.baseUrl
    });
    throw new SignInRequiredError(
      'SSO authentication required. Please run "codemie setup" with SSO provider first.',
      'missing',
    );
  }

  logger.debug('Retrieved SSO credentials', {
    apiUrl: auth.apiUrl,
    authType: auth.type
  });

  // 3. Initialize CodeMie SDK client with the resolved credential (toSdkAuthOptions maps cookies
  // to the SDK's `cookies` option and a JWT to its `jwt_token` option).
  if (spinner) {
    spinner.text = 'Initializing SDK...';
  }

  // The SDK talks over axios, which resolves proxies from the environment per
  // request; on Windows the corporate proxy lives in Internet Settings only.
  await applySystemProxyEnvironment(auth.apiUrl);

  // Must precede the constructor: axios.create() copies the default adapter.
  installNetworkErrorCapture();

  // Imported here: the SDK is heavy and most modules that reach this file never build a client. A load failure
  // (broken or partial install, module resolution) is not a setup problem, so it keeps its own error and stack.
  let SdkClient: typeof CodeMieClient;
  try {
    ({ CodeMieClient: SdkClient } = await import('codemie-sdk'));
  } catch (error) {
    if (spinner) {
      spinner.fail(chalk.red('Failed to load CodeMie SDK'));
    }
    throw error;
  }

  try {
    const client = new SdkClient({
      codemie_api_domain: auth.apiUrl,
      ...toSdkAuthOptions(auth),
      verify_ssl: process.env.CODEMIE_INSECURE !== '1',
      clientMarker: HOSTED_WRITE_CLIENT_MARKER
    });

    logger.debug('CodeMieClient created', { apiUrl: auth.apiUrl, authType: auth.type });
    if (spinner) {
      spinner.succeed(chalk.green('Connected to CodeMie'));
    }

    return client;
  } catch (error) {
    if (spinner) {
      spinner.fail(chalk.red('Failed to initialize SDK'));
    }
    logger.error('SDK initialization failed', { error });
    throw new ConfigurationError(
      'Failed to initialize CodeMie SDK. Please verify your setup.'
    );
  }
}
