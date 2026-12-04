/**
 * `proxy disconnect` orchestration.
 * @group unit
 */
import { stripVTControlCharacters } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

describe('disconnectTargets', () => {
  let consoleLogSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.resetModules();
    consoleLogSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(() => {
    consoleLogSpy.mockRestore();
    vi.doUnmock('../connectors/codex-desktop.js');
    vi.doUnmock('../connectors/claude-code-otlp.js');
    vi.clearAllMocks();
  });

  it('prints the target list when no target is selected', async () => {
    const { disconnectTargets } = await import('../disconnect-orchestrator.js');

    await disconnectTargets({ targets: {} });

    expect(consoleLogSpy).toHaveBeenCalledWith(expect.stringContaining('--codex-desktop'));
    expect(process.exitCode).toBe(1);
    process.exitCode = undefined;
  });

  it.each([
    ['--scope', { scope: 'project' as const }],
    ['--insiders', { insiders: true }],
  ])('%s without a target it applies to warns that it has no effect', async (flag, extra) => {
    vi.doMock('../connectors/codex-desktop.js', () => ({
      removeCodexDesktopConfig: vi.fn().mockResolvedValue({ removed: false, usedBackup: false, configPath: null }),
    }));
    const { disconnectTargets } = await import('../disconnect-orchestrator.js');

    await disconnectTargets({ targets: { codexDesktop: true }, ...extra });

    expect(consoleLogSpy).toHaveBeenCalledWith(expect.stringContaining(`${flag} has no effect`));
  });

  it('--vscode --insiders runs the BYOK remover for Insiders, without the target list or a failure exit', async () => {
    const remove = vi.fn().mockResolvedValue({ removed: true });
    vi.doMock('../connectors/vscode.js', () => ({ removeVsCodeLanguageModelsConfig: remove }));
    process.exitCode = undefined;
    try {
      const { disconnectTargets } = await import('../disconnect-orchestrator.js');

      const ran = await disconnectTargets({ targets: { vscode: true }, insiders: true });

      expect(ran).toBe(true);
      expect(remove).toHaveBeenCalledWith({ insiders: true });
      expect(consoleLogSpy).not.toHaveBeenCalledWith(expect.stringContaining('Select at least one target'));
      expect(consoleLogSpy).toHaveBeenCalledWith(expect.stringContaining('VS Code Insiders BYOK disconnected'));
      expect(process.exitCode).toBeUndefined();
    } finally {
      vi.doUnmock('../connectors/vscode.js');
      process.exitCode = undefined;
    }
  });

  it('reports that no target ran when none is selected', async () => {
    const { disconnectTargets } = await import('../disconnect-orchestrator.js');

    expect(await disconnectTargets({ targets: {} })).toBe(false);
    process.exitCode = undefined;
  });

  it('an omitted --scope reaches the Claude Code remover as the user scope', async () => {
    const remove = vi.fn().mockResolvedValue({ removed: false });
    vi.doMock('../connectors/claude-code-otlp.js', () => ({ removeClaudeCodeOtlpConfig: remove }));
    const { disconnectTargets } = await import('../disconnect-orchestrator.js');

    await disconnectTargets({ targets: { claudeCodeOtlp: true } });

    expect(remove).toHaveBeenCalledWith({ scope: 'user' });
  });

  it('reports the removal for the Codex desktop target', async () => {
    vi.doMock('../connectors/codex-desktop.js', () => ({
      removeCodexDesktopConfig: vi.fn().mockResolvedValue({
        removed: true, usedBackup: false, configPath: '/home/u/.codex/config.toml',
      }),
    }));
    const { disconnectTargets } = await import('../disconnect-orchestrator.js');

    await disconnectTargets({ targets: { codexDesktop: true } });

    expect(consoleLogSpy).toHaveBeenCalledWith(expect.stringContaining('Codex Desktop disconnected'));
  });

  it('notes the backup fallback when removal had to restore it', async () => {
    vi.doMock('../connectors/codex-desktop.js', () => ({
      removeCodexDesktopConfig: vi.fn().mockResolvedValue({
        removed: true, usedBackup: true, configPath: '/home/u/.codex/config.toml',
      }),
    }));
    const { disconnectTargets } = await import('../disconnect-orchestrator.js');

    await disconnectTargets({ targets: { codexDesktop: true } });

    expect(consoleLogSpy).toHaveBeenCalledWith(expect.stringContaining('Restored the backup'));
  });

  it('reports a clean no-op when nothing was connected', async () => {
    vi.doMock('../connectors/codex-desktop.js', () => ({
      removeCodexDesktopConfig: vi.fn().mockResolvedValue({
        removed: false, usedBackup: false, configPath: null,
      }),
    }));
    const { disconnectTargets } = await import('../disconnect-orchestrator.js');

    await disconnectTargets({ targets: { codexDesktop: true } });

    expect(consoleLogSpy).toHaveBeenCalledWith(expect.stringContaining('nothing to disconnect'));
  });

  describe('Claude Code OTLP target', () => {
    const settingsPath = '/home/u/.claude/settings.json';

    it('reports the removal', async () => {
      const remove = vi.fn().mockResolvedValue({ removed: true, path: settingsPath });
      vi.doMock('../connectors/claude-code-otlp.js', () => ({ removeClaudeCodeOtlpConfig: remove }));
      const { disconnectTargets } = await import('../disconnect-orchestrator.js');

      await disconnectTargets({ targets: { claudeCodeOtlp: true }, scope: 'project' });

      expect(remove).toHaveBeenCalledWith({ scope: 'project' });
      expect(consoleLogSpy).toHaveBeenCalledWith(expect.stringContaining('Claude Code OTLP disconnected'));
    });

    it('does not print a restored-backup warning (claude-code-otlp never restores backup content)', async () => {
      vi.doMock('../connectors/claude-code-otlp.js', () => ({
        removeClaudeCodeOtlpConfig: vi.fn().mockResolvedValue({ removed: true, path: settingsPath, mode: 'full' }),
      }));
      const { disconnectTargets } = await import('../disconnect-orchestrator.js');

      await disconnectTargets({ targets: { claudeCodeOtlp: true } });

      expect(consoleLogSpy).toHaveBeenCalledWith(expect.stringContaining('Claude Code OTLP disconnected'));
      expect(consoleLogSpy).not.toHaveBeenCalledWith(expect.stringContaining('Restored the pre-connect backup'));
    });

    it('reports a clean no-op when nothing codemie-owned was found', async () => {
      vi.doMock('../connectors/claude-code-otlp.js', () => ({
        removeClaudeCodeOtlpConfig: vi.fn().mockResolvedValue({ removed: false, path: settingsPath }),
      }));
      const { disconnectTargets } = await import('../disconnect-orchestrator.js');

      await disconnectTargets({ targets: { claudeCodeOtlp: true } });

      expect(consoleLogSpy).toHaveBeenCalledWith(expect.stringContaining('nothing to disconnect'));
      expect(consoleLogSpy).not.toHaveBeenCalledWith(expect.stringContaining('disconnected ('));
    });

    it('lists the remaining tracked projects when only an allowlist entry was removed', async () => {
      vi.doMock('../connectors/claude-code-otlp.js', () => ({
        removeClaudeCodeOtlpConfig: vi.fn().mockResolvedValue({
          removed: true, path: settingsPath, mode: 'entry-removed',
          allowlist: ['/work/a', '/work/b'],
        }),
      }));
      const { disconnectTargets } = await import('../disconnect-orchestrator.js');

      await disconnectTargets({ targets: { claudeCodeOtlp: true }, scope: 'project' });

      expect(consoleLogSpy).toHaveBeenCalledWith(expect.stringContaining('Project removed from Claude Code OTLP tracking'));
      expect(consoleLogSpy).toHaveBeenCalledWith(expect.stringContaining('/work/a'));
      expect(consoleLogSpy).toHaveBeenCalledWith(expect.stringContaining('/work/b'));
      expect(consoleLogSpy).not.toHaveBeenCalledWith(expect.stringContaining('Claude Code OTLP disconnected'));
    });

    it('reports a full disconnect for mode "full"', async () => {
      vi.doMock('../connectors/claude-code-otlp.js', () => ({
        removeClaudeCodeOtlpConfig: vi.fn().mockResolvedValue({
          removed: true, path: settingsPath, mode: 'full',
        }),
      }));
      const { disconnectTargets } = await import('../disconnect-orchestrator.js');

      await disconnectTargets({ targets: { claudeCodeOtlp: true } });

      expect(consoleLogSpy).toHaveBeenCalledWith(expect.stringContaining('Claude Code OTLP disconnected'));
      expect(consoleLogSpy).not.toHaveBeenCalledWith(expect.stringContaining('Still tracked'));
    });

    it('includes the reason in the no-op message for mode "noop"', async () => {
      vi.doMock('../connectors/claude-code-otlp.js', () => ({
        removeClaudeCodeOtlpConfig: vi.fn().mockResolvedValue({
          removed: false, path: settingsPath, mode: 'noop',
          reason: 'CODEMIE_ANALYTICS_PROJECT_FILTER is not set',
        }),
      }));
      const { disconnectTargets } = await import('../disconnect-orchestrator.js');

      await disconnectTargets({ targets: { claudeCodeOtlp: true }, scope: 'project' });

      expect(consoleLogSpy).toHaveBeenCalledWith(
        expect.stringContaining('nothing to disconnect (CODEMIE_ANALYTICS_PROJECT_FILTER is not set)')
      );
    });
  });

  it('sets a failing exit code when removal throws', async () => {
    vi.doMock('../connectors/codex-desktop.js', () => ({
      removeCodexDesktopConfig: vi.fn().mockRejectedValue(new Error('permission denied')),
    }));
    const { disconnectTargets } = await import('../disconnect-orchestrator.js');

    await disconnectTargets({ targets: { codexDesktop: true } });

    expect(process.exitCode).toBe(1);
  });

  it('keeps the stored background destination and the consent answers byte for byte (AC12)', async () => {
    const home = await mkdtemp(join(tmpdir(), 'disconnect-records-'));
    vi.stubEnv('CODEMIE_HOME', home);
    try {
      const { writeStoredDestination, storedDestinationPath } = await import('@/cli/commands/shared/analytics-collection/stored-destination.js');
      const { answerKeyOf, projectConsentPath, writeAnswer } = await import('@/agents/core/evidence/project-consent.js');
      const destination = { project: 'proj', environmentUrl: 'https://api.example.com', owner: 'u@example.com', loginUrl: 'https://api.example.com' };
      await writeStoredDestination(destination);
      await writeAnswer(answerKeyOf(destination), 'no');
      const { readFile } = await import('node:fs/promises');
      const before = [await readFile(storedDestinationPath()), await readFile(projectConsentPath())];
      vi.doMock('../connectors/claude-code-otlp.js', () => ({
        removeClaudeCodeOtlpConfig: vi.fn().mockResolvedValue({ removed: true, path: '/home/u/.claude/settings.json', mode: 'full' }),
      }));
      const { disconnectTargets } = await import('../disconnect-orchestrator.js');

      await disconnectTargets({ targets: { claudeCodeOtlp: true } });

      expect(await readFile(storedDestinationPath())).toEqual(before[0]);
      expect(await readFile(projectConsentPath())).toEqual(before[1]);
    } finally {
      vi.unstubAllEnvs();
      await (await import('@/utils/logger.js')).logger.close();
      await rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });
});

describe('disconnectTargets — the analytics aggregates', () => {
  const CLAUDE = { claudeDesktop: true, vscodeClaudeCode: true, claudeCodeOtlp: true };
  let home: string;
  let printed: string[];
  let removers: Record<'desktop' | 'vscode' | 'claudeCode', ReturnType<typeof vi.fn>>;

  /**
   * The removers mocked; each client of `found` is on this machine and each of `configured` reads connected, under a
   * home of the test's own and a mocked PATH lookup.
   */
  async function machine(
    found: Array<'desktop' | 'vscode' | 'vscodeInsiders' | 'claude'>,
    configured: Array<'desktop' | 'desktopProxy' | 'desktopThrows' | 'claudeCode' | 'routeStable' | 'routeInsiders' | 'routeStableThrows'> = [],
  ): Promise<void> {
    if (found.includes('desktop')) await mkdir(join(home, 'Applications', 'Claude.app'), { recursive: true });
    vi.doMock('@/telemetry/clients/claude-desktop/claude-desktop.paths.js', async (importOriginal) => ({
      ...(await importOriginal<typeof import('@/telemetry/clients/claude-desktop/claude-desktop.paths.js')>()),
      getClaudeDesktopAppCandidates: () => [join(home, 'Applications', 'Claude.app')],
    }));
    vi.doMock('@/utils/processes.js', async (importOriginal) => ({
      ...(await importOriginal<typeof import('@/utils/processes.js')>()),
      getCommandPath: async (command: string) => (command === 'claude' && found.includes('claude') ? '/usr/bin/claude' : null),
    }));
    if (found.includes('vscode')) {
      const { getVsCodeProductDir } = await import('../connectors/vscode.js');
      await mkdir(getVsCodeProductDir(false), { recursive: true });
    }
    if (found.includes('vscodeInsiders')) {
      const { getVsCodeProductDir } = await import('../connectors/vscode.js');
      await mkdir(getVsCodeProductDir(true), { recursive: true });
    }
    removers = {
      desktop: vi.fn().mockResolvedValue({ removed: true, configPath: '/desktop/config.json', deletedConfigFile: true }),
      vscode: vi.fn().mockResolvedValue({ removed: true, path: '/vscode/settings.json' }),
      claudeCode: vi.fn().mockResolvedValue({ removed: true, path: '/home/u/.claude/settings.json', mode: 'full' }),
    };
    vi.doMock('../connectors/desktop.js', async (importOriginal) => {
      const actual = await importOriginal<typeof import('../connectors/desktop.js')>();
      return {
        ...actual,
        removeDesktopConfig: removers.desktop,
        readDesktopGateway: async (...args: Parameters<typeof actual.readDesktopGateway>) => {
          if (configured.includes('desktopThrows')) throw new Error('Claude Desktop config unreadable');
          return configured.includes('desktopProxy') ? { port: 4001 } : actual.readDesktopGateway(...args);
        },
      };
    });
    vi.doMock('@/telemetry/clients/claude-desktop/claude-desktop.gateway.js', async (importOriginal) => ({
      ...(await importOriginal<typeof import('@/telemetry/clients/claude-desktop/claude-desktop.gateway.js')>()),
      readDesktopGatewayConfig: async () => (configured.includes('desktop') ? { port: 4010, apiKey: 'another-tool' } : null),
    }));
    vi.doMock('../connectors/vscode-claude-code.js', async (importOriginal) => ({
      ...(await importOriginal<typeof import('../connectors/vscode-claude-code.js')>()),
      removeVsCodeClaudeCodeConfig: removers.vscode,
      // The extension's route in an edition's settings.json, pointed at a local CodeMie gateway.
      readVsCodeClaudeCodeGateway: async (_key: string, insiders = false) => {
        if (!insiders && configured.includes('routeStableThrows')) throw new Error('settings.json unreadable');
        return configured.includes(insiders ? 'routeInsiders' : 'routeStable') ? { port: 4001, key: 'named' } : null;
      },
    }));
    vi.doMock('../connectors/claude-code-otlp.js', async (importOriginal) => ({
      ...(await importOriginal<typeof import('../connectors/claude-code-otlp.js')>()),
      removeClaudeCodeOtlpConfig: removers.claudeCode,
      hasClaudeCodeOtlpHooks: async () => configured.includes('claudeCode'),
    }));
  }

  beforeEach(async () => {
    vi.resetModules();
    process.exitCode = 0;
    home = await mkdtemp(join(tmpdir(), 'disconnect-aggregate-home-'));
    for (const name of ['HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'XDG_CONFIG_HOME']) vi.stubEnv(name, home);
    vi.stubEnv('CODEMIE_HOME', join(home, '.codemie'));
    printed = [];
    const capture = (message: unknown) => { printed.push(String(message)); };
    vi.spyOn(console, 'log').mockImplementation(capture);
    vi.spyOn(console, 'error').mockImplementation(capture);
  });

  afterEach(async () => {
    // The orchestrator's logger (fresh per vi.resetModules) opens its log file under CODEMIE_HOME/logs; release it
    // before the rm below (Windows ENOTEMPTY).
    await (await import('@/utils/logger.js')).logger.close();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    for (const path of [
      '@/telemetry/clients/claude-desktop/claude-desktop.paths.js', '@/utils/processes.js', '../connectors/desktop.js',
      '@/telemetry/clients/claude-desktop/claude-desktop.gateway.js',
      '../connectors/vscode-claude-code.js', '../connectors/claude-code-otlp.js',
    ]) vi.doUnmock(path);
    process.exitCode = 0;
    await rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  it('--claude-otlp, every member found and the extension routed: the three removers as by the three flags', async () => {
    await machine(['desktop', 'vscode', 'claude'], ['routeStable']);
    const { disconnectTargets } = await import('../disconnect-orchestrator.js');

    await disconnectTargets({ targets: CLAUDE, aggregates: ['claude-otlp'] });

    expect(removers.desktop).toHaveBeenCalled();
    expect(removers.vscode).toHaveBeenCalledWith('codemie-proxy', false);
    expect(removers.claudeCode).toHaveBeenCalledWith({ scope: 'user' });
    expect(process.exitCode).toBe(0);
  });

  it('the extension neither installed nor routed in either edition: no line for it, no exit code', async () => {
    await machine(['desktop', 'claude']);
    const { disconnectTargets } = await import('../disconnect-orchestrator.js');

    await disconnectTargets({ targets: CLAUDE, aggregates: ['claude-otlp'] });

    expect(removers.vscode).not.toHaveBeenCalled();
    expect(printed.some((line) => line.includes('VS Code'))).toBe(false);
    expect(removers.desktop).toHaveBeenCalled();
    expect(removers.claudeCode).toHaveBeenCalled();
    expect(process.exitCode).toBe(0);
  });

  it('Claude Code not found but configured: its remover runs', async () => {
    await machine([], ['claudeCode']);
    const { disconnectTargets } = await import('../disconnect-orchestrator.js');

    await disconnectTargets({ targets: CLAUDE, aggregates: ['claude-otlp'] });

    expect(removers.claudeCode).toHaveBeenCalled();
  });

  it('Claude Desktop not found, its applied config a loopback gateway with a key this proxy does not accept: skipped', async () => {
    await machine([], ['desktop']);
    const { disconnectTargets } = await import('../disconnect-orchestrator.js');

    await disconnectTargets({ targets: CLAUDE, aggregates: ['claude-otlp'] });

    expect(removers.desktop).not.toHaveBeenCalled();
    expect(printed.map(stripVTControlCharacters)).toContain('Claude Desktop: nothing to disconnect.');
    expect(process.exitCode).toBe(0);
  });

  it('Claude Desktop not found, its applied config pointed at this proxy: its remover runs', async () => {
    await machine([], ['desktopProxy']);
    const { disconnectTargets } = await import('../disconnect-orchestrator.js');

    await disconnectTargets({ targets: CLAUDE, aggregates: ['claude-otlp'] });

    expect(removers.desktop).toHaveBeenCalled();
  });

  it('--copilot-otlp, Copilot CLI not found and its record corrupt: its remover not called, no exit code', async () => {
    await machine([]);
    vi.stubEnv('CODEMIE_COPILOT_BIN', '');
    const { getCopilotConnectorsConfigPath } = await import('@/agents/core/copilot-connector-scope.js');
    const recordPath = getCopilotConnectorsConfigPath();
    await mkdir(dirname(recordPath), { recursive: true });
    await writeFile(recordPath, JSON.stringify({ version: 1, connectors: { 'copilot-cli-otlp': { enabled: 'yes' } } }));
    const removeCli = vi.fn().mockResolvedValue({ removed: true, hookFilePath: '/copilot/hooks.json' });
    vi.doMock('../connectors/copilot-cli-otlp.js', async (importOriginal) => ({
      ...(await importOriginal<typeof import('../connectors/copilot-cli-otlp.js')>()),
      removeCopilotCliOtlpConfig: removeCli,
    }));
    const { readCopilotConnectorScope } = await import('@/agents/core/copilot-connector-scope.js');
    const { disconnectTargets } = await import('../disconnect-orchestrator.js');

    try {
      expect(await readCopilotConnectorScope('copilot-cli-otlp')).toEqual({ kind: 'corrupt' });
      await disconnectTargets({ targets: { copilotChatOtlp: true, copilotCliOtlp: true }, aggregates: ['copilot-otlp'] });
    } finally {
      vi.doUnmock('../connectors/copilot-cli-otlp.js');
    }

    expect(removeCli).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(0);
  });

  describe('the VS Code Claude Code extension under --claude-otlp: both editions', () => {
    const lines = (): string[] => printed.map(stripVTControlCharacters);

    it('only Insiders routed and no --insiders: the Insiders route is removed, stable left alone', async () => {
      await machine(['vscodeInsiders'], ['routeInsiders']);
      const { disconnectTargets } = await import('../disconnect-orchestrator.js');

      await disconnectTargets({ targets: CLAUDE, aggregates: ['claude-otlp'] });

      expect(removers.vscode.mock.calls).toEqual([['codemie-proxy', true]]);
      expect(lines()).toContain('✓ VS Code Insiders Claude Code disconnected (/vscode/settings.json)');
      expect(lines().some((line) => line.startsWith('VS Code Claude Code extension'))).toBe(false);
      expect(process.exitCode).toBe(0);
    });

    it('both editions routed: both removed, each on its own line', async () => {
      await machine(['vscode', 'vscodeInsiders'], ['routeStable', 'routeInsiders']);
      const { disconnectTargets } = await import('../disconnect-orchestrator.js');

      await disconnectTargets({ targets: CLAUDE, aggregates: ['claude-otlp'] });

      expect(removers.vscode.mock.calls).toEqual([['codemie-proxy', false], ['codemie-proxy', true]]);
      expect(lines()).toContain('✓ VS Code Claude Code disconnected (/vscode/settings.json)');
      expect(lines()).toContain('✓ VS Code Insiders Claude Code disconnected (/vscode/settings.json)');
    });

    it('an installed edition with no route: nothing to disconnect for that edition', async () => {
      await machine(['vscode', 'vscodeInsiders'], ['routeInsiders']);
      const { disconnectTargets } = await import('../disconnect-orchestrator.js');

      await disconnectTargets({ targets: CLAUDE, aggregates: ['claude-otlp'] });

      expect(removers.vscode.mock.calls).toEqual([['codemie-proxy', true]]);
      expect(lines()).toContain('VS Code Claude Code extension: nothing to disconnect.');
    });

    it('neither edition installed nor routed: no extension line, exit 0', async () => {
      await machine([]);
      const { disconnectTargets } = await import('../disconnect-orchestrator.js');

      await disconnectTargets({ targets: CLAUDE, aggregates: ['claude-otlp'] });

      expect(removers.vscode).not.toHaveBeenCalled();
      expect(lines().some((line) => line.includes('VS Code'))).toBe(false);
      expect(process.exitCode).toBe(0);
    });

    it('--insiders with the vendor flag covers Insiders only', async () => {
      await machine(['vscode', 'vscodeInsiders'], ['routeStable', 'routeInsiders']);
      const { disconnectTargets } = await import('../disconnect-orchestrator.js');

      await disconnectTargets({ targets: CLAUDE, aggregates: ['claude-otlp'], insiders: true });

      expect(removers.vscode.mock.calls).toEqual([['codemie-proxy', true]]);
    });

    it('scope project leaves both editions untouched', async () => {
      await machine(['vscode', 'vscodeInsiders'], ['routeStable', 'routeInsiders']);
      const { disconnectTargets } = await import('../disconnect-orchestrator.js');

      await disconnectTargets({ targets: CLAUDE, aggregates: ['claude-otlp'], scope: 'project' });

      expect(removers.vscode).not.toHaveBeenCalled();
    });

    it('the per-client --vscode-claude-code still covers one edition', async () => {
      await machine(['vscode', 'vscodeInsiders'], ['routeStable', 'routeInsiders']);
      const { disconnectTargets } = await import('../disconnect-orchestrator.js');

      await disconnectTargets({ targets: { vscodeClaudeCode: true } });

      expect(removers.vscode.mock.calls).toEqual([['codemie-proxy', false]]);
    });
  });

  it('scope project: Desktop and the extension left connected, Claude Code removed for the project', async () => {
    await machine(['desktop', 'vscode', 'claude']);
    const { disconnectTargets } = await import('../disconnect-orchestrator.js');

    await disconnectTargets({ targets: CLAUDE, aggregates: ['claude-otlp'], scope: 'project' });

    expect(removers.desktop).not.toHaveBeenCalled();
    expect(removers.vscode).not.toHaveBeenCalled();
    expect(removers.claudeCode).toHaveBeenCalledWith({ scope: 'project' });
  });

  it('nothing left to disconnect: one nothing-to-disconnect line per client of the vendor, no exit code', async () => {
    await machine([]);
    const { disconnectTargets } = await import('../disconnect-orchestrator.js');

    await disconnectTargets({ targets: CLAUDE, aggregates: ['claude-otlp'] });

    expect(printed.map(stripVTControlCharacters)).toEqual([
      'Claude Desktop: nothing to disconnect.',
      'Claude Code: nothing to disconnect.',
    ]);
    expect(process.exitCode).toBe(0);
  });

  it('--vscode-claude-code by its own flag, its remover throwing: the failure line and exit code 1', async () => {
    await machine([]);
    removers.vscode.mockRejectedValue(new Error('VS Code user data directory not found'));
    const { disconnectTargets } = await import('../disconnect-orchestrator.js');

    await disconnectTargets({ targets: { vscodeClaudeCode: true } });

    expect(printed.some((line) => line.includes('✗ VS Code Claude Code — VS Code user data directory not found'))).toBe(true);
    expect(process.exitCode).toBe(1);
  });

  describe('--claude-otlp lists the routed apps and asks before any change (AC15)', () => {
    let confirmReplace: ReturnType<typeof vi.fn>;
    let stderr: string[];
    const isTTY = Object.getOwnPropertyDescriptor(process.stdin, 'isTTY');
    const lines = (): string[] => printed.map(stripVTControlCharacters);

    function terminal(answer: boolean | 'none'): void {
      Object.defineProperty(process.stdin, 'isTTY', { value: answer !== 'none', configurable: true });
      confirmReplace = vi.fn().mockResolvedValue(answer === true);
      vi.doMock('../connect-destination.js', async (importOriginal) => ({
        ...(await importOriginal<typeof import('../connect-destination.js')>()),
        confirmReplace,
      }));
    }

    beforeEach(() => {
      stderr = [];
      vi.spyOn(process.stderr, 'write').mockImplementation((chunk: string | Uint8Array) => {
        stderr.push(String(chunk));
        return true;
      });
    });

    afterEach(() => {
      vi.doUnmock('../connect-destination.js');
      if (isTTY) Object.defineProperty(process.stdin, 'isTTY', isTTY);
      else delete (process.stdin as { isTTY?: boolean }).isTTY;
    });

    it('Desktop and the stable extension routed: both listed, one question, removed on Confirm', async () => {
      await machine(['desktop', 'vscode', 'claude'], ['desktopProxy', 'routeStable']);
      terminal(true);
      const { disconnectTargets } = await import('../disconnect-orchestrator.js');

      expect(await disconnectTargets({ targets: CLAUDE, aggregates: ['claude-otlp'] })).toBe(true);

      expect(lines()).toContain('  - Claude Desktop');
      expect(lines()).toContain('  - VS Code Claude Code extension');
      expect(confirmReplace).toHaveBeenCalledTimes(1);
      expect(removers.desktop).toHaveBeenCalled();
      expect(removers.vscode.mock.calls).toEqual([['codemie-proxy', false]]);
      expect(removers.claudeCode).toHaveBeenCalled();
    });

    it('Decline changes no client file and resolves true', async () => {
      await machine(['desktop', 'vscode', 'claude'], ['desktopProxy', 'routeStable']);
      terminal(false);
      const { disconnectTargets } = await import('../disconnect-orchestrator.js');

      expect(await disconnectTargets({ targets: CLAUDE, aggregates: ['claude-otlp'] })).toBe(true);

      expect(confirmReplace).toHaveBeenCalledTimes(1);
      expect(removers.desktop).not.toHaveBeenCalled();
      expect(removers.vscode).not.toHaveBeenCalled();
      expect(removers.claudeCode).not.toHaveBeenCalled();
      expect(process.exitCode).toBe(0);
    });

    it('an edition whose route check throws: listed as could not be checked, asked about, removed on Confirm', async () => {
      await machine(['vscode', 'claude'], ['routeStableThrows']);
      terminal(true);
      const { disconnectTargets } = await import('../disconnect-orchestrator.js');

      await disconnectTargets({ targets: CLAUDE, aggregates: ['claude-otlp'] });

      expect(lines()).toContain('  - VS Code Claude Code extension (could not be checked)');
      expect(confirmReplace).toHaveBeenCalledTimes(1);
      expect(removers.vscode.mock.calls).toEqual([['codemie-proxy', false]]);
    });

    it('Claude Desktop whose config read fails: listed as could not be checked, asked about, removed on Confirm', async () => {
      await machine(['desktop', 'claude'], ['desktopThrows']);
      terminal(true);
      const { disconnectTargets } = await import('../disconnect-orchestrator.js');

      await disconnectTargets({ targets: CLAUDE, aggregates: ['claude-otlp'] });

      expect(lines()).toContain('  - Claude Desktop (could not be checked)');
      expect(lines()).not.toContain('  - Claude Desktop');
      expect(confirmReplace).toHaveBeenCalledTimes(1);
      expect(removers.desktop).toHaveBeenCalled();
    });

    it('no app in the plan: no question, the hook connector still removed', async () => {
      await machine(['claude'], ['claudeCode']);
      terminal(false);
      const { disconnectTargets } = await import('../disconnect-orchestrator.js');

      await disconnectTargets({ targets: CLAUDE, aggregates: ['claude-otlp'] });

      expect(confirmReplace).not.toHaveBeenCalled();
      expect(removers.claudeCode).toHaveBeenCalled();
    });

    it('--yes asks nothing and removes the routes', async () => {
      await machine(['desktop', 'vscode', 'claude'], ['desktopProxy', 'routeStable']);
      terminal(false);
      const { disconnectTargets } = await import('../disconnect-orchestrator.js');

      await disconnectTargets({ targets: CLAUDE, aggregates: ['claude-otlp'], yes: true });

      expect(confirmReplace).not.toHaveBeenCalled();
      expect(removers.desktop).toHaveBeenCalled();
      expect(removers.vscode).toHaveBeenCalled();
      expect(stderr.join('')).not.toContain('Deprecated:');
    });

    it('unattended without --yes proceeds and writes the notice to stderr', async () => {
      await machine(['desktop', 'vscode', 'claude'], ['desktopProxy', 'routeStable']);
      terminal('none');
      const { disconnectTargets } = await import('../disconnect-orchestrator.js');

      await disconnectTargets({ targets: CLAUDE, aggregates: ['claude-otlp'] });

      expect(confirmReplace).not.toHaveBeenCalled();
      expect(removers.desktop).toHaveBeenCalled();
      expect(removers.vscode).toHaveBeenCalled();
      expect(stderr.join('')).toContain(
        'Deprecated: codemie proxy disconnect --claude-otlp without --yes in a non-interactive run — use codemie proxy disconnect --claude-otlp --yes instead'
      );
    });

    it('the stored destination and the consent answer stay byte for byte on Confirm', async () => {
      await machine(['desktop', 'vscode', 'claude'], ['desktopProxy', 'routeStable']);
      terminal(true);
      const { writeStoredDestination, storedDestinationPath } = await import('@/cli/commands/shared/analytics-collection/stored-destination.js');
      const { answerKeyOf, projectConsentPath, writeAnswer } = await import('@/agents/core/evidence/project-consent.js');
      const destination = { project: 'proj', environmentUrl: 'https://api.example.com', owner: 'u@example.com', loginUrl: 'https://api.example.com' };
      await writeStoredDestination(destination);
      await writeAnswer(answerKeyOf(destination), 'yes');
      const { readFile } = await import('node:fs/promises');
      const before = [await readFile(storedDestinationPath()), await readFile(projectConsentPath())];
      const { disconnectTargets } = await import('../disconnect-orchestrator.js');

      await disconnectTargets({ targets: CLAUDE, aggregates: ['claude-otlp'] });

      expect(confirmReplace).toHaveBeenCalledTimes(1);
      expect(await readFile(storedDestinationPath())).toEqual(before[0]);
      expect(await readFile(projectConsentPath())).toEqual(before[1]);
    });

    it('--claude-desktop alone asks nothing', async () => {
      await machine(['desktop'], ['desktopProxy']);
      terminal(false);
      const { disconnectTargets } = await import('../disconnect-orchestrator.js');

      await disconnectTargets({ targets: { claudeDesktop: true } });

      expect(confirmReplace).not.toHaveBeenCalled();
      expect(removers.desktop).toHaveBeenCalled();
    });
  });

  it('bare disconnect lists the two aggregates', async () => {
    const { disconnectTargets } = await import('../disconnect-orchestrator.js');

    await disconnectTargets({ targets: {} });

    expect(printed.join('\n')).toContain('--claude-otlp');
    expect(printed.join('\n')).toContain('--copilot-otlp');
    const lines = printed.join('\n').split('\n');
    expect(lines).toContain('  --claude-otlp         Every Claude client (analytics, and the Desktop/VS Code proxy route)');
    expect(lines).toContain('  --copilot-otlp        Every Copilot client (Copilot Chat and Copilot CLI analytics)');
    expect(lines).toContain('  codemie proxy disconnect --claude-otlp');
  });
});

describe('disconnectClaudeDesktop — the profile library', () => {
  const LOCAL = 'codemie-proxy';
  const USER_PROFILE = {
    inferenceProvider: 'gateway',
    inferenceGatewayBaseUrl: 'https://gateway.example.com',
    inferenceGatewayApiKey: 'user-secret-key',
  };
  const CODEMIE_PROFILE = {
    inferenceProvider: 'gateway',
    inferenceGatewayBaseUrl: 'http://127.0.0.1:4002',
    inferenceGatewayApiKey: `${LOCAL}.claude-desktop`,
  };
  const LEGACY_CONFIG = {
    inferenceProvider: 'gateway',
    inferenceGatewayBaseUrl: 'http://127.0.0.1:4001',
    inferenceGatewayApiKey: LOCAL,
    unrelatedUserKey: 'kept',
  };
  let home: string;
  let libDir: string;
  let printed: string[];

  async function seed(meta: Record<string, unknown>, profiles: Record<string, unknown>, record?: Record<string, unknown>): Promise<void> {
    await mkdir(libDir, { recursive: true });
    await writeFile(join(libDir, '_meta.json'), JSON.stringify(meta), 'utf-8');
    for (const [id, content] of Object.entries(profiles)) await writeFile(join(libDir, `${id}.json`), JSON.stringify(content), 'utf-8');
    if (record) {
      const { getDesktopStatePath } = await import('../connectors/desktop-library.js');
      await mkdir(dirname(getDesktopStatePath()), { recursive: true });
      await writeFile(getDesktopStatePath(), JSON.stringify({
        version: 1, baseDir: dirname(libDir), codemieProfileId: 'codemie-1', applied: true, previousAppliedId: 'user-1',
        sourceProfile: { kind: 'profile', id: 'user-1', name: 'Mine' },
        imported: { mcp: ['notes'], marketplaces: [], settings: ['someSetting'] }, legacyProfiles: [], ...record,
      }), 'utf-8');
    }
  }

  beforeEach(async () => {
    vi.resetModules();
    process.exitCode = 0;
    home = await mkdtemp(join(tmpdir(), 'disconnect-desktop-home-'));
    for (const name of ['HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'XDG_CONFIG_HOME']) vi.stubEnv(name, home);
    vi.stubEnv('CODEMIE_HOME', join(home, '.codemie'));
    const { getDesktopBaseDir } = await import('../connectors/desktop.js');
    libDir = join(getDesktopBaseDir(), 'configLibrary');
    printed = [];
    const capture = (message: unknown): void => { printed.push(stripVTControlCharacters(String(message))); };
    vi.spyOn(console, 'log').mockImplementation(capture);
    vi.spyOn(console, 'error').mockImplementation(capture);
  });

  afterEach(async () => {
    await (await import('@/utils/logger.js')).logger.close();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    process.exitCode = 0;
    await rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  it('re-applies the user profile and reads what was imported, and from which profile, off the record', async () => {
    await seed(
      { appliedId: 'codemie-1', entries: [{ id: 'user-1', name: 'Mine' }, { id: 'codemie-1', name: 'CodeMie Proxy' }] },
      { 'user-1': USER_PROFILE, 'codemie-1': CODEMIE_PROFILE },
      {}
    );
    const { disconnectClaudeDesktop } = await import('../disconnect-orchestrator.js');

    await disconnectClaudeDesktop();

    const out = printed.join('\n');
    expect(JSON.parse(await readFile(join(libDir, '_meta.json'), 'utf-8')).appliedId).toBe('user-1');
    expect(out).toContain('Applied profile: Mine');
    expect(out).toContain('notes');
    expect(out).toContain('someSetting');
    expect(out).toContain('from "Mine"');
    expect(out).toContain('Quit and reopen Claude Desktop');
    expect(process.exitCode).toBe(0);
  });

  it('says MCP servers none when only marketplaces and settings were imported', async () => {
    await seed(
      { appliedId: 'codemie-1', entries: [{ id: 'user-1', name: 'Mine' }, { id: 'codemie-1', name: 'CodeMie Proxy' }] },
      { 'user-1': USER_PROFILE, 'codemie-1': CODEMIE_PROFILE },
      { imported: { mcp: [], marketplaces: ['acme/plugins'], settings: [] } }
    );
    const { disconnectClaudeDesktop } = await import('../disconnect-orchestrator.js');

    await disconnectClaudeDesktop();

    expect(printed.join('\n')).toContain('MCP servers: none');
    expect(printed.join('\n')).toContain('Plugins (1): acme/plugins');
  });

  it('says nothing is restorable when the previous profile is gone, and names no applied profile', async () => {
    await seed(
      { appliedId: 'codemie-1', entries: [{ id: 'codemie-1', name: 'CodeMie Proxy' }] },
      { 'codemie-1': CODEMIE_PROFILE },
      { previousAppliedId: null }
    );
    const { disconnectClaudeDesktop } = await import('../disconnect-orchestrator.js');

    await disconnectClaudeDesktop();

    const out = printed.join('\n');
    expect(out).toContain('nothing to restore');
    expect(out).toContain('Quit and reopen Claude Desktop');
    expect(JSON.parse(await readFile(join(libDir, '_meta.json'), 'utf-8')).appliedId).toBeUndefined();
  });

  it('names the user\'s own profiles to apply when nothing is restorable', async () => {
    await seed(
      { appliedId: 'codemie-1', entries: [{ id: 'user-1', name: 'Mine' }, { id: 'codemie-1', name: 'CodeMie Proxy' }] },
      { 'user-1': USER_PROFILE, 'codemie-1': CODEMIE_PROFILE },
      { previousAppliedId: null }
    );
    const { disconnectClaudeDesktop } = await import('../disconnect-orchestrator.js');

    await disconnectClaudeDesktop();

    const out = printed.join('\n');
    expect(out).toContain('No profile is applied');
    expect(out).toContain('apply one of yours (Mine)');
    expect(out).toContain('codemie proxy connect --claude-desktop');
    expect(out).not.toContain('will not load its configuration');
  });

  it('names an unreadable profile file and says Desktop will not load its configuration, even when the previous profile is restored', async () => {
    await seed(
      { appliedId: 'codemie-1', entries: [{ id: 'user-1', name: 'Mine' }, { id: 'codemie-1', name: 'CodeMie Proxy' }, { id: 'stray', name: 'Stray' }] },
      { 'user-1': USER_PROFILE, 'codemie-1': CODEMIE_PROFILE },
      {}
    );
    await writeFile(join(libDir, 'stray.json'), '{nope', 'utf-8');
    const { disconnectClaudeDesktop } = await import('../disconnect-orchestrator.js');

    await disconnectClaudeDesktop();

    const out = printed.join('\n');
    expect(out).toContain('will not load its configuration');
    expect(out).toContain(join(libDir, 'stray.json'));
    expect(out).not.toContain('No profile is applied');
    expect(JSON.parse(await readFile(join(libDir, '_meta.json'), 'utf-8')).appliedId).toBe('user-1');
  });

  it('shows the whole path of an unreadable file, however long', async () => {
    const longId = `profile-${'x'.repeat(90)}`;
    await seed(
      { appliedId: 'codemie-1', entries: [{ id: 'user-1', name: 'Mine' }, { id: 'codemie-1', name: 'CodeMie Proxy' }, { id: longId, name: 'Long' }] },
      { 'user-1': USER_PROFILE, 'codemie-1': CODEMIE_PROFILE },
      {}
    );
    await writeFile(join(libDir, `${longId}.json`), '{nope', 'utf-8');
    const { disconnectClaudeDesktop } = await import('../disconnect-orchestrator.js');

    await disconnectClaudeDesktop();

    expect(printed.join('\n')).toContain(join(libDir, `${longId}.json`));
  });

  it('with the previous profile unreadable, names that file and the user\'s other profiles', async () => {
    await seed(
      { appliedId: 'codemie-1', entries: [{ id: 'user-1', name: 'Mine' }, { id: 'codemie-1', name: 'CodeMie Proxy' }, { id: 'user-2', name: 'Other mine' }] },
      { 'codemie-1': CODEMIE_PROFILE, 'user-2': USER_PROFILE },
      {}
    );
    await writeFile(join(libDir, 'user-1.json'), '{nope', 'utf-8');
    const { disconnectClaudeDesktop } = await import('../disconnect-orchestrator.js');

    await disconnectClaudeDesktop();

    const out = printed.join('\n');
    expect(out).toContain(join(libDir, 'user-1.json'));
    expect(out).toContain('apply one of yours (Other mine)');
    expect(out).not.toContain('(Mine');
  });

  it('leaves a different applied profile applied and says so', async () => {
    await seed(
      { appliedId: 'other', entries: [{ id: 'user-1', name: 'Mine' }, { id: 'codemie-1', name: 'CodeMie Proxy' }, { id: 'other', name: 'Other' }] },
      { 'user-1': USER_PROFILE, 'codemie-1': CODEMIE_PROFILE, other: USER_PROFILE },
      {}
    );
    const { disconnectClaudeDesktop } = await import('../disconnect-orchestrator.js');

    await disconnectClaudeDesktop();

    expect(printed.join('\n')).toContain('Applied profile: Other (left as it is)');
    expect(JSON.parse(await readFile(join(libDir, '_meta.json'), 'utf-8')).appliedId).toBe('other');
  });

  it('says the recorded profile is no longer CodeMie\'s and changes no Desktop file', async () => {
    await seed(
      { appliedId: 'codemie-1', entries: [{ id: 'codemie-1', name: 'CodeMie Proxy' }] },
      { 'codemie-1': USER_PROFILE },
      {}
    );
    const before = await readFile(join(libDir, '_meta.json'), 'utf-8');
    const { disconnectClaudeDesktop } = await import('../disconnect-orchestrator.js');

    await disconnectClaudeDesktop();

    expect(printed.join('\n')).toContain('no longer CodeMie\'s');
    expect(await readFile(join(libDir, '_meta.json'), 'utf-8')).toBe(before);
  });

  it('strips control characters from a profile name before showing it', async () => {
    await seed(
      { appliedId: 'codemie-1', entries: [{ id: 'user-1', name: 'Mi\u001b[31mne' }, { id: 'codemie-1', name: 'CodeMie Proxy' }] },
      { 'user-1': USER_PROFILE, 'codemie-1': CODEMIE_PROFILE },
      { sourceProfile: { kind: 'profile', id: 'user-1', name: 'Mi\u001b[31mne' } }
    );
    const { disconnectClaudeDesktop } = await import('../disconnect-orchestrator.js');
    const log = vi.mocked(console.log);

    await disconnectClaudeDesktop();

    expect(log.mock.calls.map((call) => String(call[0])).join('\n')).not.toContain('\u001b[31mne');
  });

  it('with no record, removes a legacy profile in place as before', async () => {
    await seed({ appliedId: 'a', entries: [{ id: 'a', name: 'Foundry Proxy' }] }, { a: LEGACY_CONFIG });
    const { disconnectClaudeDesktop } = await import('../disconnect-orchestrator.js');

    await disconnectClaudeDesktop();

    expect(printed.join('\n')).toContain('Claude Desktop disconnected');
    expect(JSON.parse(await readFile(join(libDir, 'a.json'), 'utf-8'))).toEqual({ unrelatedUserKey: 'kept' });
    expect(process.exitCode).toBe(0);
  });

  it('a profile that cannot be written fails the target with exit code 1 and writes no record', async () => {
    await seed(
      { appliedId: 'codemie-1', entries: [{ id: 'user-1', name: 'Mine' }, { id: 'codemie-1', name: 'CodeMie Proxy' }] },
      { 'user-1': USER_PROFILE, 'codemie-1': CODEMIE_PROFILE },
      {}
    );
    // a directory where the index file must be replaced makes its write fail
    await rm(join(libDir, '_meta.json'));
    await mkdir(join(libDir, '_meta.json'));
    const { disconnectClaudeDesktop } = await import('../disconnect-orchestrator.js');

    await disconnectClaudeDesktop();

    expect(process.exitCode).toBe(1);
    expect(printed.join('\n')).toContain('✗ Claude Desktop');
  });
});
