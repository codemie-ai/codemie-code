import { readEffectiveOpenCodeConfig } from './opencode-session-config.js';

/**
 * Reads the opencode config beforeRun() generated back out of env: the inline
 * OPENCODE_CONFIG_CONTENT channel overlaid on the OPENCODE_CONFIG temp-file
 * fallback. beforeRun always supplies an inline `experimental`, so channel presence
 * no longer proves a base URL existed: check the URL itself and throw the same
 * error when it is missing or invalid.
 */
export function extractGeneratedConfig(env: NodeJS.ProcessEnv): unknown {
  const baseUrl = env.CODEMIE_BASE_URL;
  const validUrl = typeof baseUrl === 'string' && /^https?:\/\//.test(baseUrl);
  if (!validUrl) {
    throw new Error('Could not generate opencode config: CODEMIE_BASE_URL is missing or invalid');
  }
  return readEffectiveOpenCodeConfig(env);
}
