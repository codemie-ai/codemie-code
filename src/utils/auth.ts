/**
 * Shared authentication utilities for assistants commands
 */

import chalk from 'chalk';
import type { CodeMieClient } from 'codemie-sdk';
import { getCodemieClient, HOSTED_WRITE_CLIENT_MARKER } from '@/utils/sdk-client.js';
import { ConfigurationError, SignInRequiredError } from '@/utils/errors.js';
import { resolveJwtToken, resolveJwtTokenEnvVar } from '@/providers/plugins/jwt/jwt.utils.js';
import { AuthMethod } from '@/providers/core/types.js';
import type { CodeMieConfigOptions } from '@/env/types.js';
import { ProviderRegistry } from '@/providers/core/registry.js';
import { handleAuthValidationFailure } from '@/providers/core/auth-validation.js';
import { applySystemProxyEnvironment } from '@/utils/system-proxy.js';
import { installNetworkErrorCapture } from '@/utils/network-error-capture.js';

export interface AuthenticationOptions {
  /**
   * When true, an expired session fails fast with the original error instead of
   * opening the interactive re-authentication prompt. Callers running headlessly
   * must set this: the prompt's own guard only checks for a TTY, and a
   * flag-triggered headless run can still have one attached (CI with a pty).
   */
  nonInteractive?: boolean;
  /**
   * When true, the SSO client is built without the spinner and its status lines, so a caller that
   * reports a missing session itself prints the only message.
   */
  quiet?: boolean;
}

/**
 * Get authenticated CodeMie client with automatic re-authentication on failure
 *
 * @param config - Provider configuration
 * @param options - Authentication behaviour; set `nonInteractive` to forbid prompting, `quiet` to
 *   build the SSO client without status output
 * @returns Authenticated CodeMieClient instance
 * @throws ConfigurationError if authentication fails and user declines re-auth,
 *         or immediately when `nonInteractive` is set
 */
export async function getAuthenticatedClient(
  config: CodeMieConfigOptions,
  options: AuthenticationOptions = {}
): Promise<CodeMieClient> {
  if (config.authMethod === AuthMethod.JWT) {
    const token = resolveJwtToken(config);
    if (!token) {
      throw new ConfigurationError(
        `JWT token not found in ${resolveJwtTokenEnvVar(config)} environment variable. ` +
        'Provide it via the environment variable or set it in your profile configuration.'
      );
    }
    if (!config.baseUrl) {
      throw new ConfigurationError(
        'baseUrl is required for JWT authentication. Set it in your profile configuration.'
      );
    }
    // The SDK talks over axios, which resolves proxies from the environment per
    // request; on Windows the corporate proxy lives in Internet Settings only.
    await applySystemProxyEnvironment(config.baseUrl);
    // Must precede the constructor: axios.create() copies the default adapter.
    installNetworkErrorCapture();
    // Imported here: the SDK is heavy and agent launchers reach this file without building a client.
    const { CodeMieClient: SdkClient } = await import('codemie-sdk');
    return new SdkClient({
      codemie_api_domain: config.baseUrl,
      external_token: token,
      verify_ssl: process.env.CODEMIE_INSECURE !== '1',
      clientMarker: HOSTED_WRITE_CLIENT_MARKER,
    });
  }

  const quiet = Boolean(options.quiet);
  try {
    return await getCodemieClient(quiet, config);
  } catch (error) {
    if (
      !options.nonInteractive
      && error instanceof SignInRequiredError
      && error.reason === 'missing'
    ) {
      const reauthed = await promptReauthentication(config);
      if (reauthed) {
        return await getCodemieClient(quiet, config);
      }
    }
    throw error;
  }
}

/**
 * Prompt user for re-authentication
 *
 * @param config - Provider configuration
 * @returns True if re-authentication succeeded, false otherwise
 * @throws ConfigurationError if re-authentication is not available
 */
export async function promptReauthentication(config: CodeMieConfigOptions): Promise<boolean> {
  const setupSteps = ProviderRegistry.getSetupSteps(config.provider || '');

  if (setupSteps?.validateAuth) {
    const validationResult = await setupSteps.validateAuth(config);
    const reauthed = await handleAuthValidationFailure(validationResult, setupSteps, config);

    if (reauthed) {
      console.log(chalk.green('\n✓ Re-authentication successful\n'));
      return true;
    }
  }

  throw new SignInRequiredError('Authentication expired. Please re-authenticate.', 'expired');
}
