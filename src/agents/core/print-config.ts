import { readEffectiveOpenCodeConfig } from './opencode-session-config.js';

/**
 * Reads the opencode config beforeRun() generated back out of env: the inline
 * OPENCODE_CONFIG_CONTENT channel overlaid on the OPENCODE_CONFIG temp-file
 * fallback.
 *
 * beforeRun always supplies an inline `experimental` (the subagent depth), so a populated
 * channel no longer proves a base URL existed. Without a valid CODEMIE_BASE_URL, the only
 * thing CodeMie itself puts in the config is that `experimental` block; anything else is
 * user-supplied config (e.g. an exported OPENCODE_CONFIG_CONTENT) and is still printed, as it
 * was before the depth was injected. With nothing but the depth stub, throw the same error.
 */
export function extractGeneratedConfig(env: NodeJS.ProcessEnv): unknown {
  const config = readEffectiveOpenCodeConfig(env);
  const baseUrl = env.CODEMIE_BASE_URL;
  const validUrl = typeof baseUrl === 'string' && /^https?:\/\//.test(baseUrl);
  if (!validUrl) {
    const hasUserConfig = Object.keys(config).some((key) => key !== 'experimental');
    if (!hasUserConfig) {
      throw new Error('Could not generate opencode config: CODEMIE_BASE_URL is missing or invalid');
    }
  }
  return config;
}
