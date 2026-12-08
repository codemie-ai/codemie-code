/**
 * Unit tests for the agent setup targets shared by `skills setup` and `assistants setup`.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { ConfigurationError } from '@/utils/errors.js';

vi.mock('@/agents/registry.js', () => ({
  AgentRegistry: {
    getAgent: vi.fn(),
  },
}));

import { AgentRegistry } from '@/agents/registry.js';
import {
  AGENT_TARGET_OPTION_DESCRIPTION,
  formatAgentInvocation,
  formatAgentSetupTarget,
  isTargetAgent,
  parseAgentSetupTarget,
  resolveAgentSetupTargets,
  targetsAgy,
  targetsGemini,
} from '../agent-targets.js';

describe('agent-targets', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe('isTargetAgent', () => {
    it.each(['claude', 'codex', 'gemini', 'agy'])('accepts %s', (name) => {
      expect(isTargetAgent(name)).toBe(true);
    });

    it('rejects an agent that cannot be a setup target', () => {
      expect(isTargetAgent('opencode')).toBe(false);
    });
  });

  describe('parseAgentSetupTarget', () => {
    it('parses agy as a target', () => {
      expect(parseAgentSetupTarget('agy')).toEqual(['agy']);
    });

    it('keeps agy alongside other targets, normalised and de-duplicated', () => {
      expect(parseAgentSetupTarget(['Gemini, AGY', 'agy'])).toEqual(['gemini', 'agy']);
    });

    it('lists agy among the expected targets when a value is invalid', () => {
      expect(() => parseAgentSetupTarget('emacs')).toThrow(ConfigurationError);
      expect(() => parseAgentSetupTarget('emacs')).toThrow(
        'Invalid agent target "emacs". Expected one or more of: claude, codex, gemini, agy.'
      );
    });
  });

  describe('targetsAgy', () => {
    it('is true only when agy is among the targets', () => {
      expect(targetsAgy(['claude', 'agy'])).toBe(true);
      expect(targetsAgy(['gemini'])).toBe(false);
    });

    it('does not make gemini match agy', () => {
      expect(targetsGemini(['agy'])).toBe(false);
    });
  });

  describe('formatting', () => {
    it('labels agy as Antigravity CLI', () => {
      expect(formatAgentSetupTarget(['agy'])).toBe('Antigravity CLI');
      expect(formatAgentSetupTarget(['gemini', 'agy'])).toBe('Gemini CLI and Antigravity CLI');
    });

    it('formats agy invocations as slash commands', () => {
      expect(formatAgentInvocation('my-skill', 'agy')).toBe('/my-skill in Antigravity CLI');
    });

    it('keeps the gemini invocation unchanged', () => {
      expect(formatAgentInvocation('my-skill', 'gemini')).toBe('@my-skill in Gemini CLI');
    });

    it('lists every supported target in the --agent option description', () => {
      expect(AGENT_TARGET_OPTION_DESCRIPTION).toBe('Target agent(s), comma-separated: claude, codex, gemini, agy');
    });
  });

  describe('resolveAgentSetupTargets', () => {
    it('uses agy as the host agent when no --agent value is given', async () => {
      await expect(resolveAgentSetupTargets(undefined, 'agy')).resolves.toEqual(['agy']);
    });

    it('auto-detects agy when it is the only installed target', async () => {
      vi.mocked(AgentRegistry.getAgent).mockImplementation((name: string) => ({
        isInstalled: vi.fn().mockResolvedValue(name === 'agy'),
      }) as unknown as ReturnType<typeof AgentRegistry.getAgent>);

      await expect(resolveAgentSetupTargets(undefined)).resolves.toEqual(['agy']);
    });

    it('names agy in the error when no supported agent is installed', async () => {
      vi.mocked(AgentRegistry.getAgent).mockReturnValue(undefined);

      await expect(resolveAgentSetupTargets(undefined)).rejects.toThrow(
        'No supported agent is installed. Install at least one of: claude, codex, gemini, agy.'
      );
    });
  });
});
