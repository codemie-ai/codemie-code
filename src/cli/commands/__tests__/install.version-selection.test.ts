import { beforeEach, describe, expect, it, vi } from 'vitest';

const getAgentMock = vi.fn();
const restoreCliBinLinkMock = vi.fn();
const spinnerSucceedMock = vi.fn();
const spinnerFailMock = vi.fn();
const spinnerWarnMock = vi.fn();

vi.mock('../../../agents/registry.js', () => ({
  AgentRegistry: {
    getAgent: getAgentMock,
    getAllAgents: vi.fn(() => []),
  },
}));

vi.mock('../../../utils/cli-bin.js', () => ({
  restoreCliBinLink: restoreCliBinLinkMock,
}));

vi.mock('../../../utils/logger.js', () => ({
  logger: {
    debug: vi.fn(),
    error: vi.fn(),
  },
}));

vi.mock('ora', () => ({
  default: vi.fn(() => ({
    start: vi.fn(() => ({
      succeed: spinnerSucceedMock,
      fail: spinnerFailMock,
      warn: spinnerWarnMock,
    })),
  })),
}));

describe('install command version selection', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
  });

  it('defaults codex installation to the supported version like claude', async () => {
    const installVersion = vi.fn().mockResolvedValue('0.129.0');
    const checkVersionCompatibility = vi.fn().mockResolvedValue({
      supportedVersion: '0.129.0',
      installedVersion: null,
      compatible: false,
      isNewer: false,
      hasUpdate: false,
      isBelowMinimum: false,
      minimumSupportedVersion: '0.119.0',
    });

    getAgentMock.mockReturnValue({
      name: 'codex',
      displayName: 'OpenAI Codex CLI',
      description: 'OpenAI Codex CLI - AI coding agent by OpenAI',
      metadata: {},
      isInstalled: vi.fn().mockResolvedValue(false),
      install: vi.fn().mockResolvedValue(undefined),
      installVersion,
      checkVersionCompatibility,
      getVersion: vi.fn().mockResolvedValue('0.129.0'),
      warnOnceIfUntested: vi.fn().mockResolvedValue(undefined),
    });

    const { createInstallCommand } = await import('../install.js');
    const command = createInstallCommand();

    await command.parseAsync(['node', 'codemie', 'codex']);

    expect(checkVersionCompatibility).toHaveBeenCalled();
    expect(installVersion).toHaveBeenCalledWith('supported');
    expect(restoreCliBinLinkMock).toHaveBeenCalledOnce();
    expect(spinnerSucceedMock).toHaveBeenCalledWith(
      'OpenAI Codex CLI v0.129.0 installed successfully'
    );
  });

  it('uses the version returned by installVersion() for the success message', async () => {
    const installVersion = vi.fn().mockResolvedValue('2.1.34');
    const getVersion = vi.fn().mockResolvedValue('2.1.33'); // stale — must NOT appear in spinner

    getAgentMock.mockReturnValue({
      name: 'claude',
      displayName: 'Claude Code',
      description: 'Claude Code - AI coding agent by Anthropic',
      metadata: {},
      isInstalled: vi.fn().mockResolvedValue(false),
      install: vi.fn().mockResolvedValue(undefined),
      installVersion,
      checkVersionCompatibility: vi.fn().mockResolvedValue({
        supportedVersion: '2.1.34',
        installedVersion: null,
        compatible: false,
        isNewer: false,
        hasUpdate: false,
        isBelowMinimum: false,
        minimumSupportedVersion: '2.1.199',
      }),
      getVersion,
      warnOnceIfUntested: vi.fn().mockResolvedValue(undefined),
    });

    const { createInstallCommand } = await import('../install.js');
    const command = createInstallCommand();

    await command.parseAsync(['node', 'codemie', 'claude']);

    expect(installVersion).toHaveBeenCalledWith('supported');
    // must show the version from installVersion(), not the stale '2.1.33' from getVersion()
    expect(spinnerSucceedMock).toHaveBeenCalledWith('Claude Code v2.1.34 installed successfully');
  });

  it('warns when detected version does not match requested version (stale PATH)', async () => {
    // Simulates Windows: installVersion() returns the old PATH version, not the one just installed
    const installVersion = vi.fn().mockResolvedValue('2.1.33');
    const getVersion = vi.fn().mockResolvedValue('2.1.33');

    getAgentMock.mockReturnValue({
      name: 'claude',
      displayName: 'Claude Code',
      description: 'Claude Code - AI coding agent by Anthropic',
      metadata: {},
      isInstalled: vi.fn().mockResolvedValue(false),
      install: vi.fn().mockResolvedValue(undefined),
      installVersion,
      checkVersionCompatibility: vi.fn().mockResolvedValue({
        supportedVersion: '2.1.34',
        installedVersion: null,
        compatible: false,
        isNewer: false,
        hasUpdate: false,
        isBelowMinimum: false,
        minimumSupportedVersion: '2.1.199',
      }),
      getVersion,
      warnOnceIfUntested: vi.fn().mockResolvedValue(undefined),
    });

    const { createInstallCommand } = await import('../install.js');
    const command = createInstallCommand();

    await command.parseAsync(['node', 'codemie', 'claude', '2.1.34']);

    expect(spinnerSucceedMock).not.toHaveBeenCalled();
    expect(spinnerWarnMock).toHaveBeenCalledTimes(1);
    const [actualArg] = spinnerWarnMock.mock.calls[0];
    expect(actualArg).toContain('v2.1.33');
    expect(actualArg).toContain('v2.1.34');
    expect(actualArg).toContain('terminal restart');
  });

  it('falls back to getVersion() when installVersion() returns null', async () => {
    const installVersion = vi.fn().mockResolvedValue(null);
    const getVersion = vi.fn().mockResolvedValue('2.1.34');

    getAgentMock.mockReturnValue({
      name: 'claude',
      displayName: 'Claude Code',
      description: 'Claude Code - AI coding agent by Anthropic',
      metadata: {},
      isInstalled: vi.fn().mockResolvedValue(false),
      install: vi.fn().mockResolvedValue(undefined),
      installVersion,
      checkVersionCompatibility: vi.fn().mockResolvedValue({
        supportedVersion: '2.1.34',
        installedVersion: null,
        compatible: false,
        isNewer: false,
        hasUpdate: false,
        isBelowMinimum: false,
        minimumSupportedVersion: '2.1.199',
      }),
      getVersion,
      warnOnceIfUntested: vi.fn().mockResolvedValue(undefined),
    });

    const { createInstallCommand } = await import('../install.js');
    const command = createInstallCommand();

    await command.parseAsync(['node', 'codemie', 'claude']);

    expect(getVersion).toHaveBeenCalled(); // fallback path exercised
    expect(spinnerSucceedMock).toHaveBeenCalledWith('Claude Code v2.1.34 installed successfully');
  });

  it('installs the agent a retired agent is replaced by, and says so', async () => {
    const agyInstall = vi.fn().mockResolvedValue(undefined);
    const gemini = { name: 'gemini', displayName: 'Gemini CLI', metadata: { deprecation: { replacedBy: 'agy', removeOn: '2027-06-30' } }, install: vi.fn() };
    const agy = {
      name: 'agy',
      displayName: 'Antigravity CLI',
      metadata: {},
      isInstalled: vi.fn().mockResolvedValue(false),
      install: agyInstall,
      getVersion: vi.fn().mockResolvedValue('1.5.24'),
      warnOnceIfUntested: vi.fn().mockResolvedValue(undefined),
    };
    getAgentMock.mockImplementation((name: string) => ({ gemini, agy })[name]);
    const stderrWrite = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);

    const { createInstallCommand } = await import('../install.js');
    await createInstallCommand().parseAsync(['node', 'codemie', 'gemini']);

    expect(agyInstall).toHaveBeenCalledOnce();
    expect(gemini.install).not.toHaveBeenCalled();
    expect(stderrWrite).toHaveBeenCalledWith(
      'Deprecated: codemie install gemini — running codemie install agy instead (removal on 2027-06-30)\n'
    );
    expect(spinnerSucceedMock).toHaveBeenCalledWith('Antigravity CLI v1.5.24 installed successfully');
    stderrWrite.mockRestore();
  });
});
