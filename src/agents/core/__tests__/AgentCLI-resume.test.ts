import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { AgentCLI, buildResumeEnvOverride, shouldBlockNonInteractiveResume } from '../AgentCLI.js';
import type { AgentAdapter } from '../types.js';
import { ConfigLoader } from '../../../utils/config.js';
import { ProviderRegistry } from '../../../providers/core/registry.js';
import * as auditModule from '../session/session-origin-audit.js';
import { logger } from '../../../utils/logger.js';
import { CopilotCliPlugin } from '../../plugins/copilot-cli/copilot-cli.plugin.js';
import { OpenCodePlugin } from '../../plugins/opencode/opencode.plugin.js';
import { CodeMieCodePlugin } from '../../plugins/codemie-code.plugin.js';

const resolveOpenCodeResume = vi.hoisted(() => vi.fn());
vi.mock('../../plugins/opencode/opencode.resume-resolver.js', () => ({ resolveOpenCodeResume }));

class ExitError extends Error {
  constructor(public code?: string | number | null) {
    super(`process.exit:${code}`);
  }
}

function createAdapter(overrides: Partial<AgentAdapter> = {}): AgentAdapter {
  return {
    name: 'claude',
    displayName: 'Claude',
    description: 'Test adapter for resume flow',
    metadata: {
      name: 'claude',
      displayName: 'Claude',
      description: 'Test adapter for resume flow',
      npmPackage: null,
      cliCommand: 'claude',
      envMapping: {},
      supportedProviders: [],
    },
    install: async () => {},
    uninstall: async () => {},
    isInstalled: async () => true,
    run: async () => {},
    getVersion: async () => null,
    getMetricsConfig: () => undefined,
    ...overrides,
  };
}

function mockHandleRunDependencies(overrides: Record<string, unknown> = {}) {
  vi.spyOn(ConfigLoader, 'load').mockResolvedValue({
    name: 'default',
    provider: 'litellm',
    model: 'claude-sonnet-4-6',
    baseUrl: 'https://example.invalid',
    apiKey: 'test-key',
    timeout: 0,
    debug: false,
    allowedDirs: [],
    ignorePatterns: ['node_modules'],
    ...overrides,
  } as Awaited<ReturnType<typeof ConfigLoader.load>>);
  vi.spyOn(ConfigLoader, 'exportProviderEnvVars').mockReturnValue({
    CODEMIE_API_KEY: 'test-key',
  });
  vi.spyOn(ProviderRegistry, 'getProvider').mockReturnValue({ requiresAuth: true } as never);
  vi.spyOn(ProviderRegistry, 'getSetupSteps').mockReturnValue(null as never);
}

describe('buildResumeEnvOverride', () => {
  it('returns CODEMIE_SESSION_ORIGIN=external-resume for an external confirmed resume', () => {
    const env = buildResumeEnvOverride(true);
    expect(env).toEqual({ CODEMIE_SESSION_ORIGIN: 'external-resume' });
  });

  it('returns empty object for a CodeMie-owned session', () => {
    const env = buildResumeEnvOverride(false);
    expect(env).toEqual({});
  });
});

describe('shouldBlockNonInteractiveResume', () => {
  let origNoPrompts: string | undefined;
  let origConvSyncDisabled: string | undefined;

  beforeEach(() => {
    origNoPrompts = process.env.CODEMIE_NO_PROMPTS;
    origConvSyncDisabled = process.env.CODEMIE_CONV_SYNC_DISABLED;
  });

  afterEach(() => {
    if (origNoPrompts === undefined) {
      delete process.env.CODEMIE_NO_PROMPTS;
    } else {
      process.env.CODEMIE_NO_PROMPTS = origNoPrompts;
    }

    if (origConvSyncDisabled === undefined) {
      delete process.env.CODEMIE_CONV_SYNC_DISABLED;
    } else {
      process.env.CODEMIE_CONV_SYNC_DISABLED = origConvSyncDisabled;
    }

    vi.restoreAllMocks();
  });

  it('returns true when CODEMIE_NO_PROMPTS=1', () => {
    process.env.CODEMIE_NO_PROMPTS = '1';
    expect(shouldBlockNonInteractiveResume()).toBe(true);
  });

  it('returns true when stdin is not a TTY (test environment default)', () => {
    delete process.env.CODEMIE_NO_PROMPTS;
    // In Vitest, process.stdin.isTTY is false/undefined — non-interactive by default
    expect(shouldBlockNonInteractiveResume()).toBe(true);
  });
});

describe('promptExternalResume', () => {
  it('prints the adapter-provided fallback resume command in non-interactive mode', async () => {
    const cli = new AgentCLI(createAdapter()) as unknown as {
      promptExternalResume: (sessionId: string, fallbackResumeCommand?: string) => Promise<boolean>;
    };
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    const confirmed = await cli.promptExternalResume('session-slug', 'test-agent resume session-slug');

    expect(confirmed).toBe(false);
    expect(errorSpy).toHaveBeenCalledWith(
      expect.stringContaining("Use 'test-agent resume session-slug' to resume without CodeMie tracking.")
    );

    errorSpy.mockRestore();
  });

  it('prints a generic native-agent fallback message when no fallback command is provided', async () => {
    const cli = new AgentCLI(createAdapter()) as unknown as {
      promptExternalResume: (sessionId: string, fallbackResumeCommand?: string) => Promise<boolean>;
    };
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    const confirmed = await cli.promptExternalResume('epmcdme-12992');

    expect(confirmed).toBe(false);
    expect(errorSpy).toHaveBeenCalledWith(
      expect.stringContaining('Resume without CodeMie tracking using the native agent CLI.')
    );

    errorSpy.mockRestore();
  });
});

describe('handleRun resume ownership flow', () => {
  beforeEach(() => {
    vi.spyOn(logger, 'debug').mockImplementation(() => undefined);
    vi.spyOn(logger, 'info').mockImplementation(() => undefined);
    vi.spyOn(logger, 'error').mockImplementation(() => undefined);
    vi.spyOn(logger, 'setAgentName').mockImplementation(() => undefined);
    vi.spyOn(logger, 'setProfileName').mockImplementation(() => undefined);
  });

  afterEach(() => {
    delete process.env.CODEMIE_SESSION_ORIGIN;
    vi.restoreAllMocks();
  });

  it('invokes the ownership resolver with the sanitized resume id, cwd, and env', async () => {
    mockHandleRunDependencies();
    const resolveResumeOwnership = vi.fn().mockResolvedValue({ supported: false });
    const run = vi.fn().mockResolvedValue(undefined);
    const cli = new AgentCLI(createAdapter({ resolveResumeOwnership, run })) as unknown as {
      handleRun: (args: string[], options: Record<string, unknown>) => Promise<void>;
    };

    await cli.handleRun(['--hello'], { resume: 'session-\u0007slug' });

    expect(resolveResumeOwnership).toHaveBeenCalledTimes(1);
    expect(resolveResumeOwnership).toHaveBeenCalledWith({
      resumeId: 'session-slug',
      cwd: process.cwd(),
      env: process.env,
      viaResumeFlag: true,
    });
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('prompts, appends audit data, and injects the origin override for confirmed external resumes', async () => {
    mockHandleRunDependencies();
    const resolveResumeOwnership = vi.fn().mockResolvedValue({
      supported: true,
      owned: false,
      fallbackResumeCommand: 'claude --resume external-123',
      auditData: {
        source: 'native-cli',
        ownerCheck: 'marker-miss',
      },
    });
    const run = vi.fn().mockResolvedValue(undefined);
    const auditSpy = vi.spyOn(auditModule, 'appendAuditEvent').mockImplementation(() => {});
    const cli = new AgentCLI(createAdapter({ resolveResumeOwnership, run })) as unknown as {
      handleRun: (args: string[], options: Record<string, unknown>) => Promise<void>;
      promptExternalResume: (sessionId: string, fallbackResumeCommand?: string) => Promise<boolean>;
    };
    const promptSpy = vi.spyOn(cli, 'promptExternalResume').mockResolvedValue(true);

    await cli.handleRun([], { resume: 'external-123' });

    expect(promptSpy).toHaveBeenCalledWith('external-123', 'claude --resume external-123');
    expect(auditSpy).toHaveBeenCalledWith('resume_external_confirmed', {
      agent: 'claude',
      resumeId: 'external-123',
      source: 'native-cli',
      ownerCheck: 'marker-miss',
    });
    expect(run).toHaveBeenCalledWith(
      ['--resume', 'external-123'],
      expect.objectContaining({
        CODEMIE_SESSION_ORIGIN: 'external-resume',
      }),
      undefined,
    );
    // No same-process env write is needed — origin is persisted to the Session record
    // by createSessionRecord() before any upload is attempted, not read from process env here.
    expect(process.env.CODEMIE_SESSION_ORIGIN).toBeUndefined();
  });

  it('blocks unowned external resumes and records the blocked audit payload when confirmation is denied', async () => {
    mockHandleRunDependencies();
    const resolveResumeOwnership = vi.fn().mockResolvedValue({
      supported: true,
      owned: false,
      auditData: {
        source: 'native-cli',
      },
    });
    const run = vi.fn().mockResolvedValue(undefined);
    const auditSpy = vi.spyOn(auditModule, 'appendAuditEvent').mockImplementation(() => {});
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(((code?: string | number | null) => {
      throw new ExitError(code);
    }) as never);
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const cli = new AgentCLI(createAdapter({ resolveResumeOwnership, run })) as unknown as {
      handleRun: (args: string[], options: Record<string, unknown>) => Promise<void>;
      promptExternalResume: (sessionId: string, fallbackResumeCommand?: string) => Promise<boolean>;
    };
    vi.spyOn(cli, 'promptExternalResume').mockResolvedValue(false);

    await expect(cli.handleRun([], { resume: 'external-456' })).rejects.toMatchObject({
      code: 1,
    });

    expect(auditSpy).toHaveBeenCalledWith('resume_blocked', {
      agent: 'claude',
      resumeId: 'external-456',
      source: 'native-cli',
    });
    expect(run).not.toHaveBeenCalled();
    expect(exitSpy).toHaveBeenCalled();
    expect(errorSpy).toHaveBeenCalled();
  });

  it('fails open when the ownership resolver throws and still runs without prompt or audit writes', async () => {
    mockHandleRunDependencies();
    const resolveResumeOwnership = vi.fn().mockRejectedValue(new Error('resolver boom'));
    const run = vi.fn().mockResolvedValue(undefined);
    const auditSpy = vi.spyOn(auditModule, 'appendAuditEvent').mockImplementation(() => {});
    const cli = new AgentCLI(createAdapter({ resolveResumeOwnership, run })) as unknown as {
      handleRun: (args: string[], options: Record<string, unknown>) => Promise<void>;
      promptExternalResume: (sessionId: string, fallbackResumeCommand?: string) => Promise<boolean>;
    };
    const promptSpy = vi.spyOn(cli, 'promptExternalResume').mockResolvedValue(true);

    await cli.handleRun([], { resume: 'resume-789' });

    expect(promptSpy).not.toHaveBeenCalled();
    expect(auditSpy).not.toHaveBeenCalled();
    expect(run).toHaveBeenCalledWith(
      ['--resume', 'resume-789'],
      expect.not.objectContaining({
        CODEMIE_SESSION_ORIGIN: 'external-resume',
      }),
      undefined,
    );
  });

  describe('when the resolver maps the id to a native id', () => {
    function createCli(resolveResumeOwnership: ReturnType<typeof vi.fn>, extra: Partial<AgentAdapter> = {}) {
      const run = vi.fn().mockResolvedValue(undefined);
      const cli = new AgentCLI(createAdapter({ resolveResumeOwnership, run, ...extra })) as unknown as {
        handleRun: (args: string[], options: Record<string, unknown>) => Promise<void>;
        promptExternalResume: (sessionId: string, fallbackResumeCommand?: string) => Promise<boolean>;
      };
      return { cli, run };
    }

    it('rewrites --resume and CODEMIE_RESUME_SESSION_ID to the native id', async () => {
      mockHandleRunDependencies();
      const { cli, run } = createCli(
        vi.fn().mockResolvedValue({ supported: true, owned: true, nativeResumeId: 'native-1' }),
      );

      await cli.handleRun([], { resume: 'cm-1' });

      expect(run).toHaveBeenCalledWith(
        ['--resume', 'native-1'],
        expect.objectContaining({ CODEMIE_RESUME_SESSION_ID: 'native-1' }),
        undefined,
      );
    });

    it('keeps the session owned: no prompt, no audit, no external-resume origin', async () => {
      mockHandleRunDependencies();
      const { cli, run } = createCli(
        vi.fn().mockResolvedValue({ supported: true, owned: true, nativeResumeId: 'native-1' }),
      );
      const promptSpy = vi.spyOn(cli, 'promptExternalResume').mockResolvedValue(true);
      const auditSpy = vi.spyOn(auditModule, 'appendAuditEvent').mockImplementation(() => {});

      await cli.handleRun([], { resume: 'cm-1' });

      expect(promptSpy).not.toHaveBeenCalled();
      expect(auditSpy).not.toHaveBeenCalled();
      expect(run).toHaveBeenCalledWith(
        expect.any(Array),
        expect.not.objectContaining({ CODEMIE_SESSION_ORIGIN: 'external-resume' }),
        undefined,
      );
    });

    it('leaves --resume untouched when the resolver returns no native id', async () => {
      mockHandleRunDependencies();
      const { cli, run } = createCli(vi.fn().mockResolvedValue({ supported: true, owned: true }));

      await cli.handleRun([], { resume: 'cm-2' });

      expect(run).toHaveBeenCalledWith(
        ['--resume', 'cm-2'],
        expect.objectContaining({ CODEMIE_RESUME_SESSION_ID: 'cm-2' }),
        undefined,
      );
    });

    it('leaves --resume untouched when the native id equals the given id', async () => {
      mockHandleRunDependencies();
      const { cli, run } = createCli(
        vi.fn().mockResolvedValue({ supported: true, owned: true, nativeResumeId: 'native-3' }),
      );

      await cli.handleRun([], { resume: 'native-3' });

      expect(run).toHaveBeenCalledWith(['--resume', 'native-3'], expect.anything(), undefined);
    });

    it('strips control characters from the resolved native id', async () => {
      mockHandleRunDependencies();
      const { cli, run } = createCli(
        vi.fn().mockResolvedValue({ supported: true, owned: true, nativeResumeId: 'native\u0007-4' }),
      );

      await cli.handleRun([], { resume: 'cm-4' });

      expect(run).toHaveBeenCalledWith(
        ['--resume', 'native-4'],
        expect.objectContaining({ CODEMIE_RESUME_SESSION_ID: 'native-4' }),
        undefined,
      );
    });

    it('does not rewrite a native positional resume (extractNativeResumeId path)', async () => {
      mockHandleRunDependencies();
      const { cli, run } = createCli(
        vi.fn().mockResolvedValue({ supported: true, owned: true, nativeResumeId: 'other-id' }),
        { extractNativeResumeId: () => 'positional-5' },
      );

      await cli.handleRun(['resume', 'positional-5'], {});

      expect(run).toHaveBeenCalledWith(
        ['resume', 'positional-5'],
        expect.objectContaining({ CODEMIE_RESUME_SESSION_ID: 'positional-5' }),
        undefined,
      );
    });
  });
});

describe('handleRun resume failure and empty id', () => {
  beforeEach(() => {
    vi.spyOn(logger, 'debug').mockImplementation(() => undefined);
    vi.spyOn(logger, 'info').mockImplementation(() => undefined);
    vi.spyOn(logger, 'error').mockImplementation(() => undefined);
    vi.spyOn(logger, 'setAgentName').mockImplementation(() => undefined);
    vi.spyOn(logger, 'setProfileName').mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  type TestCli = {
    handleRun: (args: string[], options: Record<string, unknown>) => Promise<void>;
    promptExternalResume: (sessionId: string, fallbackResumeCommand?: string) => Promise<boolean>;
  };

  it('prints the resolver failure and exits 1 without prompting, auditing or running', async () => {
    mockHandleRunDependencies();
    const resolveResumeOwnership = vi.fn().mockResolvedValue({
      supported: true,
      owned: false,
      failure: 'No session found for id ses_nope',
    });
    const run = vi.fn().mockResolvedValue(undefined);
    const auditSpy = vi.spyOn(auditModule, 'appendAuditEvent').mockImplementation(() => {});
    vi.spyOn(process, 'exit').mockImplementation(((code?: string | number | null) => {
      throw new ExitError(code);
    }) as never);
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const cli = new AgentCLI(createAdapter({ resolveResumeOwnership, run })) as unknown as TestCli;
    const promptSpy = vi.spyOn(cli, 'promptExternalResume').mockResolvedValue(true);

    await expect(cli.handleRun([], { resume: 'ses_nope' })).rejects.toMatchObject({ code: 1 });

    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('No session found for id ses_nope'));
    expect(promptSpy).not.toHaveBeenCalled();
    expect(auditSpy).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
  });

  it('hands the agent the ses_ id a CodeMie id resolved to (opencode plugin)', async () => {
    mockHandleRunDependencies();
    resolveOpenCodeResume.mockResolvedValue({ supported: true, owned: true, nativeResumeId: 'ses_native1' });
    const plugin = new OpenCodePlugin();
    const run = vi.fn().mockResolvedValue(undefined);
    const cli = new AgentCLI(createAdapter({
      name: 'opencode',
      run,
      resolveResumeOwnership: plugin.resolveResumeOwnership.bind(plugin),
    })) as unknown as TestCli;

    await cli.handleRun([], { resume: 'b7e2c1d0-1111-4222-8333-444455556666' });

    expect(run).toHaveBeenCalledWith(
      ['--resume', 'ses_native1'],
      expect.objectContaining({ CODEMIE_RESUME_SESSION_ID: 'ses_native1' }),
      undefined,
    );
  });

  it('still rejects --resume without a value', async () => {
    mockHandleRunDependencies();
    const run = vi.fn().mockResolvedValue(undefined);
    vi.spyOn(process, 'exit').mockImplementation(((code?: string | number | null) => {
      throw new ExitError(code);
    }) as never);
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const cli = new AgentCLI(createAdapter({ run })) as unknown as TestCli;

    await expect(cli.handleRun([], { resume: '' })).rejects.toMatchObject({ code: 1 });

    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('--resume requires a session id'));
    expect(run).not.toHaveBeenCalled();
  });
});

describe('handleRun hands the launch\'s resume id to the plugin', () => {
  const copilotExtract = CopilotCliPlugin.prototype.extractNativeResumeId;
  const opencodeExtract = OpenCodePlugin.prototype.extractNativeResumeId;
  const codemieCodeExtract = CodeMieCodePlugin.prototype.extractNativeResumeId;
  const previousResumeId = process.env.CODEMIE_RESUME_SESSION_ID;

  beforeEach(() => {
    vi.spyOn(logger, 'debug').mockImplementation(() => undefined);
    vi.spyOn(logger, 'info').mockImplementation(() => undefined);
    vi.spyOn(logger, 'setAgentName').mockImplementation(() => undefined);
    vi.spyOn(logger, 'setProfileName').mockImplementation(() => undefined);
  });

  afterEach(() => {
    if (previousResumeId === undefined) delete process.env.CODEMIE_RESUME_SESSION_ID;
    else process.env.CODEMIE_RESUME_SESSION_ID = previousResumeId;
    vi.restoreAllMocks();
  });

  async function resumeEnvOf(
    args: string[],
    options: Record<string, unknown>,
    extractNativeResumeId?: (args: string[]) => string | undefined
  ): Promise<string | undefined> {
    mockHandleRunDependencies();
    const run = vi.fn().mockResolvedValue(undefined);
    const cli = new AgentCLI(createAdapter({ run, extractNativeResumeId })) as unknown as {
      handleRun: (args: string[], options: Record<string, unknown>) => Promise<void>;
    };
    await cli.handleRun(args, options);
    return (run.mock.calls[0][1] as Record<string, string>).CODEMIE_RESUME_SESSION_ID;
  }

  it.each([
    ['--resume <id>', [], { resume: 'b7e2c1d0-1111-4222-8333-444455556666' }, copilotExtract, 'b7e2c1d0-1111-4222-8333-444455556666'],
    ['copilot -r <id>', ['-r', 'b7e2c1d0-1111-4222-8333-444455556666'], {}, copilotExtract, 'b7e2c1d0-1111-4222-8333-444455556666'],
    ['copilot --session-id <id>', ['--session-id', 'copilot-native-1'], {}, copilotExtract, 'copilot-native-1'],
    ['copilot --session-id=<id>', ['--session-id=copilot-native-2'], {}, copilotExtract, 'copilot-native-2'],
    ['opencode --session <ses_>', ['--session', 'ses_abc123'], {}, opencodeExtract, 'ses_abc123'],
    ['opencode --session=<ses_>', ['--session=ses_def456'], {}, opencodeExtract, 'ses_def456'],
    ['opencode -s <ses_> (codex/gemini have no -s resume helper)', ['-s', 'ses_short1'], {}, opencodeExtract, 'ses_short1'],
    ['opencode --resume <ses_> unchanged', [], { resume: 'ses_wrapper1' }, opencodeExtract, 'ses_wrapper1'],
    ['codemie-code --session <ses_>', ['--session', 'ses_ghi789'], {}, codemieCodeExtract, 'ses_ghi789'],
  ])('%s → the id', async (_form, args, options, extract, expected) => {
    expect(await resumeEnvOf(args as string[], options, extract)).toBe(expected);
  });

  it('a launch that names no session → empty', async () => {
    expect(await resumeEnvOf(['--continue'], {}, opencodeExtract)).toBe('');
  });

  it('a launch inside an agent whose env carries a parent id, naming no session → empty, the parent value overwritten', async () => {
    process.env.CODEMIE_RESUME_SESSION_ID = 'ses_parent';

    expect(await resumeEnvOf([], {}, opencodeExtract)).toBe('');
  });

  async function continueEnvOf(args: string[]): Promise<string | undefined> {
    mockHandleRunDependencies();
    const run = vi.fn().mockResolvedValue(undefined);
    const continuesNativeSession = OpenCodePlugin.prototype.continuesNativeSession;
    const cli = new AgentCLI(createAdapter({ run, continuesNativeSession })) as unknown as {
      handleRun: (args: string[], options: Record<string, unknown>) => Promise<void>;
    };
    await cli.handleRun(args, {});
    return (run.mock.calls[0][1] as Record<string, string>).CODEMIE_CONTINUE_SESSION;
  }

  it('a continued launch (`--continue`) → the continue flag "1" in the spawned env', async () => {
    expect(await continueEnvOf(['--continue'])).toBe('1');
  });

  it('a launch that does not continue → an empty continue flag', async () => {
    expect(await continueEnvOf([])).toBe('');
  });

  it('a launch that does not continue inside a parent whose env carries "1" → the parent value overwritten', async () => {
    const previous = process.env.CODEMIE_CONTINUE_SESSION;
    process.env.CODEMIE_CONTINUE_SESSION = '1';
    try {
      expect(await continueEnvOf([])).toBe('');
    } finally {
      if (previous === undefined) delete process.env.CODEMIE_CONTINUE_SESSION;
      else process.env.CODEMIE_CONTINUE_SESSION = previous;
    }
  });
});

describe.each([
  ['opencode', OpenCodePlugin.prototype.continuesNativeSession],
  ['codemie-code', CodeMieCodePlugin.prototype.continuesNativeSession],
])('%s continuesNativeSession reads flags only before a bare --', (_agent, continuesNativeSession) => {
  it.each([
    [['-c'], true],
    [['--', '-c'], false],
    [['--continue', '--', 'x'], true],
  ])('%j → %s', (args, expected) => {
    expect(continuesNativeSession(args)).toBe(expected);
  });
});
