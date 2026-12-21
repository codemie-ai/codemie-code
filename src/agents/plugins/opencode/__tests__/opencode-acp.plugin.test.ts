import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../../../../utils/exec.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../utils/exec.js')>();
  return { ...actual, exec: vi.fn() };
});
vi.mock('fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs/promises')>();
  return { ...actual, realpath: vi.fn() };
});

import { realpath } from 'fs/promises';
import { exec } from '../../../../utils/exec.js';
import { OpenCodeAcpPlugin, OpenCodeAcpPluginMetadata } from '../opencode-acp.plugin.js';
import { OpenCodePluginMetadata } from '../opencode.plugin.js';
import type { AgentConfig } from '../../../core/types.js';

// These fixtures use POSIX paths (/usr/local/lib/node_modules), so pin the platform:
// the code under test picks win32/posix branches from process.platform (CI runs on Windows too).
const realPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!;
function pinPlatform(value: NodeJS.Platform): void {
  Object.defineProperty(process, 'platform', { value, configurable: true });
}

describe('OpenCodeAcpPluginMetadata', () => {
  it('has ACP-specific identity, reusing the same opencode binary', () => {
    expect(OpenCodeAcpPluginMetadata.name).toBe('opencode-acp');
    expect(OpenCodeAcpPluginMetadata.cliCommand).toBe(OpenCodePluginMetadata.cliCommand);
    expect(OpenCodeAcpPluginMetadata.npmPackage).toBe('@opencode/cli');
  });

  it('uses the ACP-specific SSO client type', () => {
    expect(OpenCodeAcpPluginMetadata.ssoConfig).toEqual({
      enabled: true,
      clientType: 'codemie-opencode-acp',
    });
  });

  it('has no flag mappings and is silent', () => {
    expect(OpenCodeAcpPluginMetadata.flagMappings).toEqual({});
    expect(OpenCodeAcpPluginMetadata.silentMode).toBe(true);
  });

  it('inherits beforeRun and onSessionEnd from OpenCodePluginMetadata', () => {
    expect(OpenCodeAcpPluginMetadata.lifecycle?.beforeRun).toBe(OpenCodePluginMetadata.lifecycle?.beforeRun);
    expect(OpenCodeAcpPluginMetadata.lifecycle?.onSessionEnd).toBe(OpenCodePluginMetadata.lifecycle?.onSessionEnd);
  });

  describe('enrichArgs', () => {
    it('prepends the acp subcommand as a pass-through — no --task translation', () => {
      const result = OpenCodeAcpPluginMetadata.lifecycle!.enrichArgs!(['--task', 'x'], {} as AgentConfig);
      expect(result).toEqual(['acp', '--task', 'x']);
    });

    it('prepends acp even for an empty argv', () => {
      const result = OpenCodeAcpPluginMetadata.lifecycle!.enrichArgs!([], {} as AgentConfig);
      expect(result).toEqual(['acp']);
    });
  });
});

describe('OpenCodeAcpPlugin', () => {
  afterEach(() => {
    Object.defineProperty(process, 'platform', realPlatform);
  });

  beforeEach(() => {
    pinPlatform('linux');
  });

  it('uses ACP metadata', () => {
    const plugin = new OpenCodeAcpPlugin();
    expect(plugin.name).toBe('opencode-acp');
  });

  it('inherits the base uninstall check (rejects on leftover)', async () => {
    const target = '/usr/local/lib/node_modules/@opencode/cli/bin/opencode';
    vi.mocked(exec).mockImplementation(async (cmd: string, args: string[] = []) => {
      if (cmd === 'npm' && args[0] === 'uninstall') return { code: 0, stdout: '', stderr: '' };
      if (cmd === 'npm' && args[0] === 'prefix') return { code: 0, stdout: '/usr/local\n', stderr: '' };
      if (cmd === 'which') return { code: 0, stdout: '/usr/local/bin/opencode\n', stderr: '' };
      return { code: 1, stdout: '', stderr: '' };
    });
    vi.mocked(realpath).mockImplementation((async (p: string) =>
      p === '/usr/local/bin/opencode' ? target : p) as never);
    await expect(new OpenCodeAcpPlugin().uninstall()).rejects.toThrow(/still present.*@opencode\/cli/);
  });
});
