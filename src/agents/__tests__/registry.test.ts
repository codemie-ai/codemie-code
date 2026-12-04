/**
 * Agent Registry Unit Tests
 *
 * Tests the agent registry and plugin loading system
 */

import { describe, it, expect } from 'vitest';
import { AgentRegistry, BUILTIN_AGENT_NAME } from '../registry.js';

describe('AgentRegistry', () => {
  describe('Agent Registration', () => {
    it('should register all default agents', () => {
      const agentNames = AgentRegistry.getAgentNames();

      // Asserting the membership rather than just the count, so adding or removing a
      // plugin fails with the offending name instead of an opaque length mismatch.
      expect(agentNames.sort()).toEqual(
        [
          'codemie-code',
          'claude',
          'claude-acp',
          'gemini',
          'gemini-acp',
          'agy',
          'agy-acp',
          'opencode',
          'opencode-acp',
          'codex',
          'codex-acp',
          'pi',
          'kimi',
          'kimi-acp',
          'openwiki',
          'copilot-cli', // analytics-only: read for the report, never managed by CodeMie
        ].sort()
      );
    });

    it('should register built-in agent', () => {
      const agent = AgentRegistry.getAgent(BUILTIN_AGENT_NAME);

      expect(agent).toBeDefined();
      expect(agent?.name).toBe(BUILTIN_AGENT_NAME);
    });

    it('should register Claude plugin', () => {
      const agent = AgentRegistry.getAgent('claude');

      expect(agent).toBeDefined();
      expect(agent?.name).toBe('claude');
    });

    it('should register Gemini plugin', () => {
      const agent = AgentRegistry.getAgent('gemini');

      expect(agent).toBeDefined();
      expect(agent?.name).toBe('gemini');
    });

    it('should register OpenCode plugin', () => {
      const agent = AgentRegistry.getAgent('opencode');

      expect(agent).toBeDefined();
      expect(agent?.name).toBe('opencode');
    });

    it('should register Claude ACP plugin', () => {
      const agent = AgentRegistry.getAgent('claude-acp');

      expect(agent).toBeDefined();
      expect(agent?.name).toBe('claude-acp');
    });

    it('should register Codex ACP plugin', () => {
      const agent = AgentRegistry.getAgent('codex-acp');

      expect(agent).toBeDefined();
      expect(agent?.name).toBe('codex-acp');
    });

    it('should register Gemini ACP plugin', () => {
      const agent = AgentRegistry.getAgent('gemini-acp');

      expect(agent).toBeDefined();
      expect(agent?.name).toBe('gemini-acp');
    });

    it('should register OpenCode ACP plugin', () => {
      const agent = AgentRegistry.getAgent('opencode-acp');

      expect(agent).toBeDefined();
      expect(agent?.name).toBe('opencode-acp');
    });

    it('should register Kimi plugin', () => {
      const agent = AgentRegistry.getAgent('kimi');

      expect(agent).toBeDefined();
      expect(agent?.name).toBe('kimi');
    });

    it('should register Kimi ACP plugin', () => {
      const agent = AgentRegistry.getAgent('kimi-acp');

      expect(agent).toBeDefined();
      expect(agent?.name).toBe('kimi-acp');
    });

    it('should register Antigravity CLI plugin', () => {
      const agent = AgentRegistry.getAgent('agy');

      expect(agent).toBeDefined();
      expect(agent?.name).toBe('agy');
    });

    it('should register Antigravity CLI ACP plugin', () => {
      const agent = AgentRegistry.getAgent('agy-acp');

      expect(agent).toBeDefined();
      expect(agent?.name).toBe('agy-acp');
    });
  });

  describe('Agent Retrieval', () => {
    it('should return undefined for unknown agent', () => {
      const agent = AgentRegistry.getAgent('unknown-agent');

      expect(agent).toBeUndefined();
    });

    it('should return all registered agents', () => {
      const agents = AgentRegistry.getAllAgents();

      expect(agents).toHaveLength(AgentRegistry.getAgentNames().length);
      expect(agents.every((agent) => agent.name)).toBe(true);
    });

    it('should return all agent names', () => {
      const names = AgentRegistry.getAgentNames();

      expect(names).toContain(BUILTIN_AGENT_NAME);
      expect(names).toContain('claude');
      expect(names).toContain('claude-acp');
      expect(names).toContain('gemini');
      expect(names).toContain('gemini-acp');
      expect(names).toContain('opencode');
      expect(names).toContain('opencode-acp');
      expect(names).toContain('codex');
      expect(names).toContain('codex-acp');
      expect(names).toContain('kimi');
      expect(names).toContain('kimi-acp');
    });
  });

  describe('Agent Properties', () => {
    it('should have required adapter properties', () => {
      const agents = AgentRegistry.getAllAgents();

      agents.forEach((agent) => {
        expect(agent.name).toBeDefined();
        expect(agent.displayName).toBeDefined();
        expect(agent.description).toBeDefined();
        expect(typeof agent.isInstalled).toBe('function');
        expect(typeof agent.install).toBe('function');
        expect(typeof agent.uninstall).toBe('function');
        expect(typeof agent.run).toBe('function');
      });
    });

    it('should have unique agent names', () => {
      const names = AgentRegistry.getAgentNames();
      const uniqueNames = new Set(names);

      expect(names.length).toBe(uniqueNames.size);
    });
  });

  describe('Installed Agents', () => {
    it('should filter installed agents', async () => {
      const installedAgents = await AgentRegistry.getInstalledAgents();

      // Should return an array (may be empty if no agents installed)
      expect(Array.isArray(installedAgents)).toBe(true);

      // All returned agents should report as installed
      for (const agent of installedAgents) {
        const isInstalled = await agent.isInstalled();
        expect(isInstalled).toBe(true);
      }
    });

    it('should include built-in agent in all agents', () => {
      const allAgents = AgentRegistry.getAllAgents();

      // Built-in agent should always be registered
      const builtInAgent = allAgents.find(
        (agent) => agent.name === BUILTIN_AGENT_NAME
      );

      expect(builtInAgent).toBeDefined();
    });
  });

  describe('Agent Adapter Interface', () => {
    it('should implement AgentAdapter interface', () => {
      const agent = AgentRegistry.getAgent('claude');

      if (agent) {
        // Check all required methods exist
        expect(typeof agent.isInstalled).toBe('function');
        expect(typeof agent.install).toBe('function');
        expect(typeof agent.uninstall).toBe('function');
        expect(typeof agent.run).toBe('function');
        expect(typeof agent.getVersion).toBe('function');

        // Check all required properties exist
        expect(typeof agent.name).toBe('string');
        expect(typeof agent.displayName).toBe('string');
        expect(typeof agent.description).toBe('string');
      }
    });
  });
});
