// Which providers load the codemie plugin that carries /codemie:switch-profile, and whether it is installed.
import { existsSync } from 'node:fs';
import { join } from 'node:path';

/** Providers whose templates install and load the codemie plugin (guarded by tests/integration/claude-profile-switch/provider-gate.test.ts). */
export const PLUGIN_LOADING_PROVIDERS = ['sso', 'jwt', 'anthropic-subscription'];

// Profiles store the provider's registered name, which differs from the template directory for these two.
const REGISTERED_NAMES = { 'ai-run-sso': 'sso', 'bearer-auth': 'jwt' };

/**
 * @param {unknown} provider provider name of a profile, either its registered name or its template directory
 * @returns {boolean} whether a Claude launched with this provider loads the codemie plugin
 */
export function providerLoadsPlugin(provider) {
  return typeof provider === 'string' &&
    PLUGIN_LOADING_PROVIDERS.includes(REGISTERED_NAMES[provider] ?? provider);
}

/**
 * The installer ignores CODEMIE_HOME and always writes under the user's home directory.
 *
 * @param {string} homeDir the user's home directory
 * @returns {boolean} whether the installed plugin contains the switch hook
 */
export function installedSwitchHookExists(homeDir) {
  return existsSync(join(homeDir, '.codemie', 'claude-plugin', 'hooks', 'switch-hook.mjs'));
}

/**
 * @param {string} profile name of the target profile
 * @param {unknown} provider provider of the target profile, when it has one
 * @returns {string} the reason shown when a switch to this profile is refused
 */
export function refusalReason(profile, provider) {
  const supported = 'Switching works for these providers: ' + PLUGIN_LOADING_PROVIDERS.join(', ') + '.';
  return typeof provider === 'string' && provider
    ? 'Cannot switch to profile "' + profile + '": its provider "' + provider +
      '" does not load the codemie plugin, so you could not switch back from that session. ' + supported
    : 'Cannot switch to profile "' + profile + '": it has no provider set, so it does not load the codemie plugin ' +
      'and you could not switch back from that session. ' + supported;
}
