/**
 * Output-token (completion) limit for an Azure OpenAI deployment shown to agent clients (Pi, OpenCode).
 *
 * The client-side heuristics (`detectLimits`) match ids case-sensitively and fall back to 4096 for
 * anything they do not know (`DeepSeek-V4.1-*`, `Foundry.FW-GLM-*`, `grok-*`, ...). 4096 is below what
 * a reasoning model spends on thinking alone, so the answer is cut ("Response was truncated").
 * Here the gateway's own `max_completion_tokens` (descriptor) is used when it is published, then a
 * case-insensitive family guess, then a usable default. A limit is never lowered below what the
 * client heuristic already chose for a known family.
 */
import type { AzureDeploymentDescriptor } from './azure-deployment-descriptor.js';

/** The value the client heuristics return for "unknown model". */
export const CLIENT_UNKNOWN_OUTPUT_TOKENS = 4096;

/** Default for an unknown deployment with no published limit: enough for thinking plus a real answer. */
export const AZURE_DEFAULT_OUTPUT_TOKENS = 32768;

const FAMILY_OUTPUT_TOKENS: Array<[RegExp, number]> = [
  [/deepseek/i, 65536],
  [/glm/i, 131072],
  [/qwen|kimi|moonshot/i, 65536],
  [/minimax/i, 65536],
  [/nemotron/i, 32768],
  [/llama|mistral/i, 8192],
];

export function resolveAzureMaxOutputTokens(
  clientValue: number | undefined,
  deploymentId: string,
  descriptor?: AzureDeploymentDescriptor,
): number {
  const published = descriptor?.limits?.maxOutputTokens;
  const hasPublished = typeof published === 'number' && Number.isFinite(published) && published > 0;
  const known = typeof clientValue === 'number' && clientValue > CLIENT_UNKNOWN_OUTPUT_TOKENS;

  if (known) {
    return hasPublished ? Math.max(clientValue, published) : clientValue;
  }
  if (hasPublished) return published;
  const family = FAMILY_OUTPUT_TOKENS.find(([pattern]) => pattern.test(deploymentId));
  return family ? family[1] : AZURE_DEFAULT_OUTPUT_TOKENS;
}
