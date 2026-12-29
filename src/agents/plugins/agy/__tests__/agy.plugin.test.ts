/**
 * Antigravity CLI plugin: metadata, gateway env, argument enrichment, version
 * detection and native install/uninstall (processes, installer and catalog mocked).
 *
 * @group unit
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { homedir } from 'os';
import { join } from 'path';
import type { AgentConfig, AgentMetadata } from '../../../core/types.js';
import { VERSION_PROBE_OPTIONS } from '../../../../utils/exec.js';

const mocks = vi.hoisted(() => ({
  commandExists: vi.fn(),
  exec: vi.fn(),
  getCommandPath: vi.fn(),
  installNativeAgent: vi.fn(),
  resolveAgyGatewayModels: vi.fn(),
  rm: vi.fn(),
}));

vi.mock('../../../../utils/processes.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../utils/processes.js')>()),
  commandExists: mocks.commandExists,
  exec: mocks.exec,
  getCommandPath: mocks.getCommandPath,
}));
vi.mock('../../../../utils/native-installer.js', () => ({ installNativeAgent: mocks.installNativeAgent }));
vi.mock('../agy.models.js', () => ({ resolveAgyGatewayModels: mocks.resolveAgyGatewayModels }));
vi.mock('fs/promises', async (importOriginal) => ({
  ...(await importOriginal<typeof import('fs/promises')>()),
  rm: mocks.rm,
}));
// The session adapter is covered by its own suite; here only its wiring matters.
vi.mock('../agy.session-adapter.js', () => ({
  AgySessionAdapter: class {
    readonly agentName: string;
    constructor(metadata: AgentMetadata) {
      this.agentName = metadata.name;
    }
  },
}));

const {
  AgyPlugin,
  AgyPluginMetadata,
  configureAgyGateway,
  getAgyNativeBinaryPath,
  normalizeGatewayUrl,
  parseAgyVersion,
  withProfileModel,
} = await import('../agy.plugin.js');
const { AgyHookTransformer } = await import('../agy.hook-transformer.js');
const { AgyExtensionInstaller } = await import('../agy.extension-installer.js');
const { AgentInstallationError } = await import('../../../../utils/errors.js');
const { applyReasoningEffort } = await import('../../../core/reasoning-effort.js');

const NATIVE_BINARY = join(homedir(), '.local', 'bin', 'agy');

describe('AgyPluginMetadata', () => {
  it('describes a native agy binary that CodeMie does not update through npm', () => {
    expect(AgyPluginMetadata).toMatchObject({
      name: 'agy',
      displayName: 'Antigravity CLI',
      cliCommand: 'agy',
      npmPackage: null,
      pathShadowCheck: false,
      supportedVersion: '1.5.24',
      minimumSupportedVersion: '1.5.24',
      installerUrls: {
        macOS: 'https://antigravity.google/cli/install.sh',
        linux: 'https://antigravity.google/cli/install.sh',
        windows: 'https://antigravity.google/cli/install.ps1',
      },
    });
  });

  it('routes the CodeMie endpoint into agy’s gateway env vars', () => {
    expect(AgyPluginMetadata.envMapping).toEqual({
      baseUrl: ['AGY_LLM_GATEWAY_URL'],
      apiKey: ['AGY_LLM_GATEWAY_API_KEY'],
    });
  });

  it('accepts every CodeMie model on the gemini providers', () => {
    expect(AgyPluginMetadata.supportedProviders).toEqual(['ai-run-sso', 'litellm', 'bearer-auth', 'azure-openai']);
    expect(AgyPluginMetadata.blockedModelPatterns).toBeUndefined();
    expect(AgyPluginMetadata.ssoConfig).toEqual({ enabled: true, clientType: 'codemie-agy' });
  });

  it('maps --task to headless -p and --resume to --conversation', () => {
    expect(AgyPluginMetadata.flagMappings).toEqual({
      '--task': { type: 'flag', target: '-p' },
      '--resume': { type: 'flag', target: '--conversation' },
    });
  });

  it('reads skills and MCP servers from agy’s locations', () => {
    expect(AgyPluginMetadata.extensionsConfig).toEqual({
      project: '.agents',
      global: '~/.agents',
      extraGlobalDirs: ['~/.gemini/config'],
      skillsEntryFile: 'SKILL.md',
    });
    expect(AgyPluginMetadata.mcpConfig).toEqual({
      project: { path: '.agents/mcp_config.json', jsonPath: 'mcpServers' },
      user: { path: '~/.gemini/config/mcp_config.json', jsonPath: 'mcpServers' },
    });
  });

  it('wires the gateway setup and model enrichment into the lifecycle', () => {
    expect(AgyPluginMetadata.lifecycle?.beforeRun).toBe(configureAgyGateway);
    expect(AgyPluginMetadata.lifecycle?.enrichArgs).toBe(withProfileModel);
  });
});

describe('normalizeGatewayUrl', () => {
  it.each([
    ['http://localhost:4001', 'http://localhost:4001'],
    ['http://localhost:4001/', 'http://localhost:4001'],
    ['https://litellm.example.com/v1', 'https://litellm.example.com'],
    ['https://litellm.example.com/v1/', 'https://litellm.example.com'],
    ['https://codemie.example.com/code-assistant-api', 'https://codemie.example.com/code-assistant-api'],
    ['https://gw.example.com/v1/v1', 'https://gw.example.com/v1'],
    ['https://gw.example.com/v10', 'https://gw.example.com/v10'],
  ])('%s → %s', (input, expected) => {
    expect(normalizeGatewayUrl(input)).toBe(expected);
  });
});

describe('configureAgyGateway', () => {
  beforeEach(() => {
    mocks.resolveAgyGatewayModels.mockReset();
  });

  it('switches agy to the OpenAI gateway at the normalized CodeMie URL with the model list', async () => {
    mocks.resolveAgyGatewayModels.mockResolvedValue(['claude-sonnet-4-6', 'gpt-5']);
    const env: NodeJS.ProcessEnv = {
      AGY_LLM_GATEWAY_URL: 'http://localhost:4001/v1',
      AGY_LLM_GATEWAY_API_KEY: 'proxy-handled',
      CODEMIE_MODEL: 'claude-sonnet-4-6',
    };

    const result = await configureAgyGateway(env);

    expect(result).toMatchObject({
      AGY_LLM_GATEWAY_URL: 'http://localhost:4001',
      AGY_LLM_GATEWAY_WIRE_PROTOCOL: 'openai',
      AGY_LLM_GATEWAY_MODELS: 'claude-sonnet-4-6,gpt-5',
    });
    expect(mocks.resolveAgyGatewayModels).toHaveBeenCalledWith(env);
  });

  it('leaves the env alone when no CodeMie provider set the gateway URL', async () => {
    const env: NodeJS.ProcessEnv = { CODEMIE_MODEL: 'gpt-5' };

    const result = await configureAgyGateway(env);

    expect(result).toEqual({ CODEMIE_MODEL: 'gpt-5' });
    expect(mocks.resolveAgyGatewayModels).not.toHaveBeenCalled();
  });

  it('does not set an empty model list', async () => {
    mocks.resolveAgyGatewayModels.mockResolvedValue([]);

    const result = await configureAgyGateway({ AGY_LLM_GATEWAY_URL: 'http://localhost:4001' });

    expect(result).not.toHaveProperty('AGY_LLM_GATEWAY_MODELS');
  });
});

describe('withProfileModel', () => {
  const config: AgentConfig = { model: 'claude-sonnet-4-6' };

  it('prepends --model with the profile model', () => {
    expect(withProfileModel(['-p', 'say hi'], config)).toEqual(['--model', 'claude-sonnet-4-6', '-p', 'say hi']);
  });

  it('adds --model to an interactive run without arguments', () => {
    expect(withProfileModel([], config)).toEqual(['--model', 'claude-sonnet-4-6']);
  });

  it.each([[['--model', 'gpt-5', '-p', 'hi']], [['--model=gpt-5']]])('keeps an explicit model: %j', (args) => {
    expect(withProfileModel(args, config)).toEqual(args);
  });

  it.each(['acp', 'models', 'update', 'plugin', 'conversations'])('skips the %s subcommand', (subcommand) => {
    expect(withProfileModel([subcommand, 'list'], config)).toEqual([subcommand, 'list']);
  });

  it('skips when the profile has no model', () => {
    expect(withProfileModel(['-p', 'hi'], {})).toEqual(['-p', 'hi']);
  });
});

describe('agy arguments after CodeMie options are consumed', () => {
  const config: AgentConfig = { model: 'gemini-4-carbon' };
  const effort = AgyPluginMetadata.reasoningEffort!;
  /** The arguments agy receives: model enrichment, then --reasoning-effort, as BaseAgentAdapter.run applies them. */
  const agyArgs = (args: string[], level?: string): string[] =>
    applyReasoningEffort(withProfileModel(args, config), {}, effort, level, 'agy').args;

  it('passes native agy flags through unchanged and in order', () => {
    const native = ['--mode', 'plan', '--add-dir', '/tmp/a', '--dangerously-skip-permissions', '--settings', '{}'];

    expect(agyArgs([...native, '-p', 'hi'])).toEqual(['--model', 'gemini-4-carbon', ...native, '-p', 'hi']);
  });

  it('turns --reasoning-effort into --effort before the first argument that is not a flag', () => {
    expect(agyArgs(['fix the build'], 'high')).toEqual(['--effort', 'high', '--model', 'gemini-4-carbon', 'fix the build']);
  });

  it.each([[['--effort', 'low']], [['--effort=low']]])('keeps the effort the user gives agy: %j', (native) => {
    expect(agyArgs([...native, '-p', 'hi'], 'high')).toEqual(['--model', 'gemini-4-carbon', ...native, '-p', 'hi']);
  });

  it('uses the lowest agy level for minimal, which agy does not have', () => {
    expect(agyArgs([], 'minimal').slice(0, 2)).toEqual(['--effort', 'low']);
  });
});

describe('parseAgyVersion', () => {
  it.each([
    ['1.5.24', '1.5.24'],
    ['agy version 1.5.24 (abc123)\n', '1.5.24'],
    ['no version here', null],
  ])('%j → %s', (output, expected) => {
    expect(parseAgyVersion(output)).toBe(expected);
  });
});

/** Runs each test of the enclosing describe as if on `platform`: the agy lookup differs on Windows. */
function runEachTestOn(platform: NodeJS.Platform): void {
  const originalPlatform = process.platform;

  beforeEach(() => {
    Object.defineProperty(process, 'platform', { value: platform, configurable: true });
  });

  afterEach(() => {
    Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true });
  });
}

describe('AgyPlugin', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe('lazy collaborators', () => {
    it('creates each collaborator once, for its own agent name', () => {
      const plugin = new AgyPlugin();

      expect(plugin.getHookTransformer()).toBeInstanceOf(AgyHookTransformer);
      expect(plugin.getHookTransformer().agentName).toBe('agy');
      expect(plugin.getExtensionInstaller()).toBeInstanceOf(AgyExtensionInstaller);
      expect(plugin.getSessionAdapter().agentName).toBe('agy');
      expect(plugin.getSessionAdapter()).toBe(plugin.getSessionAdapter());
    });
  });

  describe('getAgyNativeBinaryPath', () => {
    const originalPlatform = process.platform;
    const originalLocalAppData = process.env.LOCALAPPDATA;

    afterEach(() => {
      Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true });
      process.env.LOCALAPPDATA = originalLocalAppData;
    });

    it('is ~/.local/bin/agy on Linux and macOS', () => {
      Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });

      expect(getAgyNativeBinaryPath()).toBe(NATIVE_BINARY);
    });

    it('is %LOCALAPPDATA%\\agy\\bin\\agy.exe on Windows', () => {
      Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
      process.env.LOCALAPPDATA = '/c/Users/u/AppData/Local';

      expect(getAgyNativeBinaryPath()).toBe(join('/c/Users/u/AppData/Local', 'agy', 'bin', 'agy.exe'));
    });
  });

  describe('on Windows, where the launcher finds agy through PATH alone', () => {
    runEachTestOn('win32');

    it('is not installed when agy is only at the installer location', async () => {
      mocks.commandExists.mockResolvedValue(false);
      mocks.exec.mockResolvedValue({ code: 0, stdout: '1.5.24', stderr: '' });

      await expect(new AgyPlugin().isInstalled()).resolves.toBe(false);
      expect(mocks.exec).not.toHaveBeenCalled();
    });

    it('reads the version of the agy on PATH only', async () => {
      mocks.exec.mockRejectedValue(new Error('ENOENT'));

      await expect(new AgyPlugin().getVersion()).resolves.toBeNull();
      expect(mocks.exec).toHaveBeenCalledTimes(1);
      expect(mocks.exec).toHaveBeenCalledWith('agy', ['--version'], VERSION_PROBE_OPTIONS);
    });
  });

  describe('getVersion on Linux and macOS', () => {
    runEachTestOn('linux');

    it('reads the agy on PATH first', async () => {
      mocks.exec.mockResolvedValue({ code: 0, stdout: '1.5.24', stderr: '' });

      await expect(new AgyPlugin().getVersion()).resolves.toBe('1.5.24');
      expect(mocks.exec).toHaveBeenCalledWith('agy', ['--version'], VERSION_PROBE_OPTIONS);
    });

    it('falls back to the installer location when agy is not on PATH', async () => {
      mocks.exec.mockRejectedValueOnce(new Error('ENOENT')).mockResolvedValueOnce({ code: 0, stdout: '1.6.0', stderr: '' });

      await expect(new AgyPlugin().getVersion()).resolves.toBe('1.6.0');
      expect(mocks.exec).toHaveBeenLastCalledWith(getAgyNativeBinaryPath(), ['--version'], VERSION_PROBE_OPTIONS);
    });

    it('returns null when no agy runs', async () => {
      mocks.exec.mockResolvedValue({ code: 1, stdout: '', stderr: 'boom' });

      await expect(new AgyPlugin().getVersion()).resolves.toBeNull();
    });
  });

  describe('isInstalled on Linux and macOS', () => {
    runEachTestOn('linux');

    it('is true when agy is on PATH', async () => {
      mocks.commandExists.mockResolvedValue(true);

      await expect(new AgyPlugin().isInstalled()).resolves.toBe(true);
      expect(mocks.exec).not.toHaveBeenCalled();
    });

    it('is true when only the installer location has a working agy', async () => {
      mocks.commandExists.mockResolvedValue(false);
      mocks.exec.mockResolvedValue({ code: 0, stdout: '1.5.24', stderr: '' });

      await expect(new AgyPlugin().isInstalled()).resolves.toBe(true);
      expect(mocks.exec).toHaveBeenCalledWith(getAgyNativeBinaryPath(), ['--version'], VERSION_PROBE_OPTIONS);
    });

    it('is false when agy is nowhere', async () => {
      mocks.commandExists.mockResolvedValue(false);
      mocks.exec.mockRejectedValue(new Error('ENOENT'));

      await expect(new AgyPlugin().isInstalled()).resolves.toBe(false);
    });
  });

  describe('getUpgradeCommand on Linux and macOS', () => {
    runEachTestOn('linux');

    it('is agy update when agy is on PATH', async () => {
      mocks.commandExists.mockResolvedValue(true);

      await expect(new AgyPlugin().getUpgradeCommand()).resolves.toBe('agy update');
    });

    it('names the installer location when agy is not on PATH, where the launch finds it', async () => {
      mocks.commandExists.mockResolvedValue(false);

      await expect(new AgyPlugin().getUpgradeCommand()).resolves.toBe(`${NATIVE_BINARY} update`);
    });
  });

  describe('installVersion', () => {
    beforeEach(() => {
      mocks.installNativeAgent.mockResolvedValue({ success: true, installedVersion: '1.5.24', output: '' });
    });

    it.each([undefined, 'latest', 'stable', 'npm'])(
      'runs the native installer without a version for %s',
      async (version) => {
        await expect(new AgyPlugin().installVersion(version)).resolves.toBe('1.5.24');

        expect(mocks.installNativeAgent).toHaveBeenCalledWith('agy', AgyPluginMetadata.installerUrls, undefined, {
          displayName: 'Antigravity CLI',
          timeout: 300000,
          verifyCommand: 'agy',
          verifyPath: getAgyNativeBinaryPath(),
        });
      },
    );

    it('install() installs the latest build', async () => {
      await new AgyPlugin().install();

      expect(mocks.installNativeAgent).toHaveBeenCalledWith(
        'agy',
        AgyPluginMetadata.installerUrls,
        undefined,
        expect.any(Object),
      );
    });

    it.each(['1.5.20', 'supported'])(
      'refuses the pinned version %s, since the installer only installs the latest one',
      async (version) => {
        const promise = new AgyPlugin().installVersion(version);

        await expect(promise).rejects.toThrow(AgentInstallationError);
        await expect(promise).rejects.toThrow(`Version '${version}' cannot be pinned`);
        expect(mocks.installNativeAgent).not.toHaveBeenCalled();
      },
    );

    it('refuses an invalid version', async () => {
      const promise = new AgyPlugin().installVersion('not-a-version');

      await expect(promise).rejects.toThrow(AgentInstallationError);
      await expect(promise).rejects.toThrow("Invalid version format: 'not-a-version'");
      expect(mocks.installNativeAgent).not.toHaveBeenCalled();
    });

    it('reports an unverified installation as a failure', async () => {
      mocks.installNativeAgent.mockResolvedValue({ success: false, installedVersion: null, output: 'verify failed' });

      await expect(new AgyPlugin().installVersion(undefined)).rejects.toThrow('Installation failed. Output: verify failed');
    });

    it('wraps an unexpected installer error', async () => {
      mocks.installNativeAgent.mockRejectedValue(new Error('curl missing'));

      const promise = new AgyPlugin().installVersion(undefined);

      await expect(promise).rejects.toThrow(AgentInstallationError);
      await expect(promise).rejects.toThrow('curl missing');
    });
  });

  describe('uninstall', () => {
    it('removes only the native binary', async () => {
      mocks.getCommandPath.mockResolvedValue(null);

      await new AgyPlugin().uninstall();

      expect(mocks.rm).toHaveBeenCalledTimes(1);
      expect(mocks.rm).toHaveBeenCalledWith(getAgyNativeBinaryPath(), { force: true });
    });

    it('leaves an agy it did not install on PATH and reports it instead of a success', async () => {
      mocks.getCommandPath.mockResolvedValue('/opt/homebrew/bin/agy');

      await expect(new AgyPlugin().uninstall()).rejects.toThrow(/still on PATH at \/opt\/homebrew\/bin\/agy/);
      expect(mocks.rm).toHaveBeenCalledTimes(1);
    });
  });
});

describe('AgyPlugin resume of a conversation', () => {
  const plugin = new AgyPlugin();

  it.each([
    [['--conversation', 'conv-1'], 'conv-1'],
    [['--conversation=conv-1', '-p', 'hi'], 'conv-1'],
    [['--mode', 'plan', '-r', 'conv-1'], 'conv-1'],
    [['-p', 'hi'], undefined],
    [['--', '-r', 'conv-1'], undefined],
  ])('reads the conversation agy resumes from %j', (args, conversationId) => {
    expect(plugin.extractNativeResumeId(args)).toBe(conversationId);
  });

  it.each([
    [['--continue'], true],
    [['-c', '-p', 'hi'], true],
    [['-p', 'hi'], false],
    [['--', '-c'], false],
  ])('knows that %j continues the most recent conversation', (args, continues) => {
    expect(plugin.continuesNativeSession(args)).toBe(continues);
  });

  describe('resolveResumeOwnership', () => {
    const CODEMIE_SESSION_ID = '0b9c2f4e-8d1a-4c3b-9e7f-1a2b3c4d5e6f';
    const previousHome = process.env.CODEMIE_HOME;
    let home: string;

    const ownershipOf = (resumeId: string) =>
      plugin.resolveResumeOwnership({ resumeId, cwd: home, env: process.env });

    beforeEach(async () => {
      const { mkdtempSync, mkdirSync, writeFileSync } = await import('fs');
      const { tmpdir } = await import('os');
      home = mkdtempSync(join(tmpdir(), 'agy-resume-'));
      process.env.CODEMIE_HOME = home;
      const sessionsDir = join(home, 'sessions');
      mkdirSync(sessionsDir);
      const record = (sessionId: string, agentName: string, conversationId: string): void =>
        writeFileSync(join(sessionsDir, `${sessionId}.json`), JSON.stringify({ sessionId, agentName, correlation: { agentSessionId: conversationId } }));
      record(CODEMIE_SESSION_ID, 'agy', 'conv-1');
      record('5d6e7f80-1a2b-4c3d-8e9f-0a1b2c3d4e5f', 'claude', 'conv-claude');
    });

    afterEach(async () => {
      const { rmSync } = await import('fs');
      if (previousHome === undefined) delete process.env.CODEMIE_HOME;
      else process.env.CODEMIE_HOME = previousHome;
      rmSync(home, { recursive: true, force: true });
    });

    it('owns a conversation an earlier CodeMie launch recorded', async () => {
      await expect(ownershipOf('conv-1')).resolves.toEqual(expect.objectContaining({ supported: true, owned: true, nativeResumeId: 'conv-1' }));
    });

    it('maps the CodeMie session id of that launch to its conversation', async () => {
      await expect(ownershipOf(CODEMIE_SESSION_ID)).resolves.toEqual(expect.objectContaining({ owned: true, nativeResumeId: 'conv-1' }));
    });

    it.each(['conv-elsewhere', 'conv-claude'])('does not own %s, started outside CodeMie or by another agent', async (resumeId) => {
      await expect(ownershipOf(resumeId)).resolves.toEqual(expect.objectContaining({
        supported: true,
        owned: false,
        fallbackResumeCommand: `agy --conversation ${resumeId}`,
      }));
    });
  });
});
