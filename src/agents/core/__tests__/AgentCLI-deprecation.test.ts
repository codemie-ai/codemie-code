/**
 * AgentCLI prints a deprecation notice on stderr for every invocation of a
 * retiring agent's launcher (metadata.deprecation), --version and --help included.
 *
 * @group unit
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { AgentCLI } from '../AgentCLI.js';
import type { AgentAdapter, AgentMetadata } from '../types.js';
import { logger } from '../../../utils/logger.js';
import { GeminiPluginMetadata } from '../../plugins/gemini/gemini.plugin.js';
import { GeminiAcpPluginMetadata } from '../../plugins/gemini/gemini-acp.plugin.js';
import { AgyPluginMetadata } from '../../plugins/agy/agy.plugin.js';

function makeAdapter(metadata: AgentMetadata): AgentAdapter {
  return {
    name: metadata.name,
    displayName: metadata.displayName,
    description: metadata.description,
    metadata,
    install: async () => {},
    uninstall: async () => {},
    isInstalled: async () => true,
    run: vi.fn(),
    getVersion: async () => '1.0.0',
    getMetricsConfig: () => undefined,
  } as unknown as AgentAdapter;
}

describe('AgentCLI deprecation notice', () => {
  let stderrWrite: ReturnType<typeof vi.spyOn>;

  function stderrText(): string {
    return stderrWrite.mock.calls.map(([chunk]) => String(chunk)).join('');
  }

  async function runVersion(metadata: AgentMetadata): Promise<void> {
    await new AgentCLI(makeAdapter(metadata)).run(['node', `codemie-${metadata.name}`, '--version']);
  }

  beforeEach(() => {
    vi.spyOn(logger, 'setAgentName').mockImplementation(() => undefined);
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    stderrWrite = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('names codemie-agy as the replacement of codemie-gemini', async () => {
    await runVersion(GeminiPluginMetadata);

    expect(stderrText()).toBe('Deprecated: codemie-gemini — use codemie-agy instead (removal on 2027-06-30)\n');
  });

  it('names codemie-agy-acp as the replacement of codemie-gemini-acp', async () => {
    await runVersion(GeminiAcpPluginMetadata);

    expect(stderrText()).toBe('Deprecated: codemie-gemini-acp — use codemie-agy-acp instead (removal on 2027-06-30)\n');
  });

  it('prints the notice before --help output exits', async () => {
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    vi.spyOn(process, 'exit').mockImplementation(() => {
      throw new Error('process.exit');
    });

    await expect(
      new AgentCLI(makeAdapter(GeminiPluginMetadata)).run(['node', 'codemie-gemini', '--help']),
    ).rejects.toThrow('process.exit');

    expect(stderrText()).toContain('Deprecated: codemie-gemini — use codemie-agy instead');
  });

  it('prints nothing for an agent that is not deprecated', async () => {
    await runVersion(AgyPluginMetadata);

    expect(stderrText()).toBe('');
  });
});
