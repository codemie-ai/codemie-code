/**
 * Antigravity CLI ACP variant: same binary, `agy acp` arguments, ACP identity.
 *
 * @group unit
 */

import { describe, it, expect, vi } from 'vitest';
import type { AgentConfig, AgentMetadata } from '../../../core/types.js';

// The session adapter is covered by its own suite; here only its wiring matters.
vi.mock('../agy.session-adapter.js', () => ({
  AgySessionAdapter: class {
    readonly agentName: string;
    constructor(metadata: AgentMetadata) {
      this.agentName = metadata.name;
    }
  },
}));

const { AgyAcpPlugin, AgyAcpPluginMetadata } = await import('../agy-acp.plugin.js');
const { AgyPluginMetadata } = await import('../agy.plugin.js');

describe('AgyAcpPluginMetadata', () => {
  it('has the ACP identity and reuses the agy binary', () => {
    expect(AgyAcpPluginMetadata).toMatchObject({
      name: 'agy-acp',
      displayName: 'Antigravity CLI ACP',
      cliCommand: 'agy',
      npmPackage: null,
      installerUrls: AgyPluginMetadata.installerUrls,
    });
  });

  it('uses the ACP SSO client type', () => {
    expect(AgyAcpPluginMetadata.ssoConfig).toEqual({ enabled: true, clientType: 'codemie-agy-acp' });
  });

  it('has no flag mappings and is silent', () => {
    expect(AgyAcpPluginMetadata.flagMappings).toEqual({});
    expect(AgyAcpPluginMetadata.silentMode).toBe(true);
  });

  it('keeps the gateway setup of the CLI variant', () => {
    expect(AgyAcpPluginMetadata.lifecycle?.beforeRun).toBe(AgyPluginMetadata.lifecycle?.beforeRun);
  });

  it('prepends the acp subcommand without --model, which agy acp does not accept', () => {
    const enrichArgs = AgyAcpPluginMetadata.lifecycle!.enrichArgs!;

    expect(enrichArgs([], { model: 'gpt-5' } as AgentConfig)).toEqual(['acp']);
    expect(enrichArgs(['--debug'], { model: 'gpt-5' } as AgentConfig)).toEqual(['acp', '--debug']);
  });

  it('maps no --reasoning-effort, because agy acp has no --effort flag', () => {
    expect(AgyPluginMetadata.reasoningEffort).toBeDefined();
    expect(AgyAcpPluginMetadata.reasoningEffort).toBeUndefined();
  });

  it('shows IDE configuration for codemie-agy-acp', () => {
    const hints = AgyAcpPluginMetadata.postInstallHints ?? [];

    expect(hints.filter((hint) => hint.includes('"command": "codemie-agy-acp"'))).toHaveLength(3);
  });
});

describe('AgyAcpPlugin', () => {
  it('runs with the ACP metadata', () => {
    expect(new AgyAcpPlugin().name).toBe('agy-acp');
  });

  it('attributes hooks and sessions to agy-acp', () => {
    const plugin = new AgyAcpPlugin();

    expect(plugin.getHookTransformer().agentName).toBe('agy-acp');
    expect(plugin.getSessionAdapter().agentName).toBe('agy-acp');
  });
});
