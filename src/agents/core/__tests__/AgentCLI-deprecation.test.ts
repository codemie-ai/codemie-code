/**
 * A retired agent's launcher (metadata.deprecation) runs the agent that replaces it, and says so
 * in one stderr line on every invocation, --version and --help included.
 *
 * @group unit
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { AgentCLI } from '../AgentCLI.js';
import type { AgentAdapter, AgentMetadata } from '../types.js';
import { logger } from '../../../utils/logger.js';
import { AgentRegistry } from '../../registry.js';
import { GeminiPluginMetadata } from '../../plugins/gemini/gemini.plugin.js';
import { GeminiAcpPluginMetadata } from '../../plugins/gemini/gemini-acp.plugin.js';
import { AgyPluginMetadata } from '../../plugins/agy/agy.plugin.js';
import { AgyAcpPluginMetadata } from '../../plugins/agy/agy-acp.plugin.js';

function makeAdapter(metadata: AgentMetadata, installed = true): AgentAdapter {
  return {
    name: metadata.name,
    displayName: metadata.displayName,
    description: metadata.description,
    metadata,
    install: async () => {},
    uninstall: async () => {},
    isInstalled: async () => installed,
    run: vi.fn(),
    getVersion: vi.fn(async () => (installed ? `${metadata.name} 1.0.0` : null)),
    getMetricsConfig: () => undefined,
  } as unknown as AgentAdapter;
}

describe('a retired agent launcher', () => {
  let stderrWrite: ReturnType<typeof vi.spyOn>;
  let agy: AgentAdapter;
  let agyAcp: AgentAdapter;
  let gemini: AgentAdapter;

  function stderrText(): string {
    return stderrWrite.mock.calls.map(([chunk]) => String(chunk)).join('');
  }

  async function runVersion(adapter: AgentAdapter): Promise<void> {
    await new AgentCLI(adapter).run(['node', `codemie-${adapter.name}`, '--version']);
  }

  beforeEach(() => {
    vi.spyOn(logger, 'setAgentName').mockImplementation(() => undefined);
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    stderrWrite = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    agy = makeAdapter(AgyPluginMetadata);
    agyAcp = makeAdapter(AgyAcpPluginMetadata);
    gemini = makeAdapter(GeminiPluginMetadata);
    vi.spyOn(AgentRegistry, 'getAgent').mockImplementation((name) => ({ agy, 'agy-acp': agyAcp })[name]);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    process.exitCode = undefined;
  });

  it('runs codemie-agy in place of codemie-gemini and says so', async () => {
    await runVersion(gemini);

    expect(stderrText()).toBe('Deprecated: codemie-gemini — running codemie-agy instead (removal on 2027-06-30)\n');
    expect(console.log).toHaveBeenCalledWith('agy 1.0.0');
    expect(gemini.getVersion).not.toHaveBeenCalled();
  });

  it('runs codemie-agy-acp in place of codemie-gemini-acp and says so', async () => {
    await runVersion(makeAdapter(GeminiAcpPluginMetadata));

    expect(stderrText()).toBe('Deprecated: codemie-gemini-acp — running codemie-agy-acp instead (removal on 2027-06-30)\n');
    expect(console.log).toHaveBeenCalledWith('agy-acp 1.0.0');
  });

  it('reports a missing agy as codemie-agy does', async () => {
    agy = makeAdapter(AgyPluginMetadata, false);

    await runVersion(gemini);

    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('Antigravity CLI is not installed'));
    expect(process.exitCode).toBe(1);
  });

  it('prints the notice before --help output exits', async () => {
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    vi.spyOn(process, 'exit').mockImplementation(() => {
      throw new Error('process.exit');
    });

    await expect(new AgentCLI(gemini).run(['node', 'codemie-gemini', '--help'])).rejects.toThrow('process.exit');

    expect(stderrText()).toContain('Deprecated: codemie-gemini — running codemie-agy instead');
  });

  it('prints nothing for an agent that is not deprecated', async () => {
    await runVersion(agy);

    expect(stderrText()).toBe('');
  });
});
