/**
 * Tests for the Claude plugin's auto-mode environment setup.
 *
 * Auto mode classifies user intent without blocking on a server decision on providers
 * whose gateway cannot carry the `safeguards` request field and `safeguard_results`
 * response field. When these fields are dropped, Claude Code falls back to its own
 * (billed) classifier requests and shows an "isn't eligible" notice that blocks the
 * first checked action until the user answers it. Setting CLAUDE_CODE_AUTO_MODE_SERVER
 * to '0' disables the server-side classifier review, leaving only the client-side
 * classifier requests that stay billed as before — removing the interrupting notice.
 *
 * The gate only applies to providers in AUTO_MODE_SERVER_UNSUPPORTED_PROVIDERS
 * (`ai-run-sso` and any future gateways with the same limitation). Other providers
 * are left alone, as they support the full contract. If the env var is already set
 * by the caller, it is never overwritten.
 *
 * @group unit
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { ClaudePluginMetadata } from '../claude.plugin.js';

vi.mock('fs/promises');
vi.mock('fs');

describe('ClaudePluginMetadata.lifecycle.beforeRun — auto-mode env', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  async function runBeforeRun(
    env: Record<string, string> = {}
  ): Promise<Record<string, string>> {
    await ClaudePluginMetadata.lifecycle?.beforeRun?.(env as never);
    return env;
  }

  describe('on unsupported providers', () => {
    it('forces CLAUDE_CODE_AUTO_MODE_SERVER to 0 for ai-run-sso when not set', async () => {
      const env = await runBeforeRun({ CODEMIE_PROVIDER: 'ai-run-sso' });
      expect(env.CLAUDE_CODE_AUTO_MODE_SERVER).toBe('0');
    });

    it('leaves CLAUDE_CODE_AUTO_MODE_SERVER untouched for supported providers like litellm', async () => {
      const env = await runBeforeRun({ CODEMIE_PROVIDER: 'litellm' });
      expect(env.CLAUDE_CODE_AUTO_MODE_SERVER).toBeUndefined();
    });

    it('does not override an explicit CLAUDE_CODE_AUTO_MODE_SERVER opt-in on ai-run-sso', async () => {
      const env = await runBeforeRun({
        CODEMIE_PROVIDER: 'ai-run-sso',
        CLAUDE_CODE_AUTO_MODE_SERVER: '1',
      });
      expect(env.CLAUDE_CODE_AUTO_MODE_SERVER).toBe('1');
    });
  });
});
