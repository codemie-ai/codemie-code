import { readEffectiveOpenCodeConfig } from './opencode-session-config.js';

/** True when the user had already set an OpenCode config channel before beforeRun() ran. */
export function hasUserSuppliedOpenCodeConfig(env: NodeJS.ProcessEnv): boolean {
  return Boolean(env.OPENCODE_CONFIG_CONTENT || env.OPENCODE_CONFIG);
}

/**
 * Reads the opencode config beforeRun() generated back out of env: the inline
 * OPENCODE_CONFIG_CONTENT channel overlaid on the OPENCODE_CONFIG temp-file
 * fallback.
 *
 * beforeRun always supplies an inline `experimental` (the subagent depth), so a populated
 * channel no longer proves a base URL existed. Pass `userSupplied` (taken from the env before
 * beforeRun ran): with no valid CODEMIE_BASE_URL the config is still printed when the user
 * brought their own, as before the depth was injected, and the original error is thrown only
 * when there is neither a base URL nor user config.
 */
export function extractGeneratedConfig(env: NodeJS.ProcessEnv, userSupplied = false): unknown {
  const baseUrl = env.CODEMIE_BASE_URL;
  const validUrl = typeof baseUrl === 'string' && /^https?:\/\//.test(baseUrl);
  if (!validUrl && !userSupplied) {
    throw new Error('Could not generate opencode config: CODEMIE_BASE_URL is missing or invalid');
  }
  return readEffectiveOpenCodeConfig(env);
}
