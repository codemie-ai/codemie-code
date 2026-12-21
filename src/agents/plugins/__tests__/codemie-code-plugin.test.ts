/**
 * Tests for CodeMieCodePlugin and CodeMieCodePluginMetadata
 *
 * @group unit
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

// Mock BaseAgentAdapter to avoid dependency tree
vi.mock('../../core/BaseAgentAdapter.js', () => ({
  BaseAgentAdapter: class {
    metadata: any;
    constructor(metadata: any) {
      this.metadata = metadata;
    }
  },
}));

const { resolveOpenCodeResume } = vi.hoisted(() => ({ resolveOpenCodeResume: vi.fn() }));
vi.mock('../opencode/opencode.resume-resolver.js', () => ({ resolveOpenCodeResume }));

// Mock binary resolution
vi.mock('../codemie-code-binary.js', () => ({
  resolveCodemieOpenCodeBinary: vi.fn(() => '/mock/bin/codemie'),
  getPlatformPackage: vi.fn(() => '@codemieai/codemie-opencode-darwin-arm64'),
}));

// Mock logger
vi.mock('../../../utils/logger.js', () => ({
  logger: {
    debug: vi.fn(),
    warn: vi.fn(),
    info: vi.fn(),
    error: vi.fn(),
    success: vi.fn(),
    setAgentName: vi.fn(),
    setSessionId: vi.fn(),
    setProfileName: vi.fn(),
  },
}));

// Mock installGlobal / uninstallGlobal
vi.mock('../../../utils/processes.js', async (importOriginal) => ({
  installGlobal: vi.fn(),
  uninstallGlobal: vi.fn(() => Promise.resolve({ removed: true })),
  wrapperOwnerFromEnv: (await importOriginal<typeof import('../../../utils/processes.js')>()).wrapperOwnerFromEnv,
}));

// Mock processEvent from hook.js
const { mockProcessEvent } = vi.hoisted(() => ({
  mockProcessEvent: vi.fn(),
}));
vi.mock('../../../cli/commands/hook.js', () => ({
  processEvent: mockProcessEvent,
}));

// Mock getCodemieHome from paths.js
vi.mock('../../../utils/paths.js', () => ({
  getCodemieHome: vi.fn(() => '/mock/.codemie'),
  getCodemiePath: vi.fn((...args: string[]) => `/mock/.codemie/${args.join('/')}`),
}));

// Mock codemie-code-hooks
vi.mock('../codemie-code-hooks/index.js', () => ({
  getHooksPluginFileUrl: vi.fn(() => 'file:///mock/hooks-plugin.js'),
  cleanupHooksPlugin: vi.fn(),
}));

// Mock reasoning-sanitizer
vi.mock('../reasoning-sanitizer/index.js', () => ({
  getReasoningSanitizerPluginUrl: vi.fn(() => 'file:///mock/reasoning-sanitizer.ts'),
  cleanupReasoningSanitizerPlugin: vi.fn(),
}));

// Use vi.hoisted for mock functions referenced in vi.mock factories
const { mockLocateSessionTranscriptCC, mockProcessSessionCC } = vi.hoisted(() => ({
  mockLocateSessionTranscriptCC: vi.fn(),
  mockProcessSessionCC: vi.fn(),
}));

// Mock OpenCodeSessionAdapter - must use function (not arrow) to support `new`
vi.mock('../opencode/opencode.session.js', () => ({
  OpenCodeSessionAdapter: vi.fn(function () {
    return {
      locateSessionTranscript: mockLocateSessionTranscriptCC,
      processSession: mockProcessSessionCC,
    };
  }),
}));

// Mock getModelConfig and model config helpers
vi.mock('../opencode/opencode-model-configs.js', () => ({
  getModelConfig: vi.fn(() => ({
    id: 'gpt-5-2-2025-12-11',
    name: 'gpt-5-2-2025-12-11',
    family: 'gpt-5',
    tool_call: true,
    reasoning: true,
    attachment: true,
    temperature: true,
    modalities: { input: ['text'], output: ['text'] },
    knowledge: '2025-06-01',
    release_date: '2025-12-11',
    last_updated: '2025-12-11',
    open_weights: false,
    cost: { input: 2.5, output: 10 },
    limit: { context: 1048576, output: 65536 },
  })),
  getChatCompletionsModelConfigs: vi.fn(() => ({})),
  getResponsesApiModelConfigs: vi.fn(() => ({})),
}));

// Mock dynamic model fetcher so tests don't make real API calls
vi.mock('../opencode/opencode-dynamic-models.js', () => ({
  fetchDynamicModelConfigs: vi.fn(() => Promise.resolve({})),
}));

// Mock fs
vi.mock('fs', () => ({
  existsSync: vi.fn(),
  writeFileSync: vi.fn(),
  unlinkSync: vi.fn(),
}));

const { existsSync } = await import('fs');
const { resolveCodemieOpenCodeBinary, getPlatformPackage } = await import('../codemie-code-binary.js');
const { installGlobal, uninstallGlobal } = await import('../../../utils/processes.js');
const { logger } = await import('../../../utils/logger.js');
const { OpenCodeSessionAdapter } = await import('../opencode/opencode.session.js');
const { CodeMieCodePlugin, CodeMieCodePluginMetadata, BUILTIN_AGENT_NAME } = await import('../codemie-code.plugin.js');
const { fetchDynamicModelConfigs } = await import('../opencode/opencode-dynamic-models.js');

const mockExistsSync = vi.mocked(existsSync);
const mockResolve = vi.mocked(resolveCodemieOpenCodeBinary);
const mockGetPlatformPackage = vi.mocked(getPlatformPackage);
const mockInstallGlobal = vi.mocked(installGlobal);
const mockUninstallGlobal = vi.mocked(uninstallGlobal);

describe('CodeMieCodePluginMetadata', () => {
  it('has name codemie-code', () => {
    expect(CodeMieCodePluginMetadata.name).toBe('codemie-code');
    expect(BUILTIN_AGENT_NAME).toBe('codemie-code');
  });

  it('has beforeRun defined', () => {
    expect(CodeMieCodePluginMetadata.lifecycle!.beforeRun).toBeDefined();
    expect(typeof CodeMieCodePluginMetadata.lifecycle!.beforeRun).toBe('function');
  });

  it('has enrichArgs defined', () => {
    expect(CodeMieCodePluginMetadata.lifecycle!.enrichArgs).toBeDefined();
    expect(typeof CodeMieCodePluginMetadata.lifecycle!.enrichArgs).toBe('function');
  });

  it('has onSessionEnd defined', () => {
    expect(CodeMieCodePluginMetadata.lifecycle!.onSessionEnd).toBeDefined();
    expect(typeof CodeMieCodePluginMetadata.lifecycle!.onSessionEnd).toBe('function');
  });
});

describe('CodeMieCodePluginMetadata beforeRun model catalogue', () => {
  it('passes the agent env through to fetchDynamicModelConfigs', async () => {
    vi.mocked(fetchDynamicModelConfigs).mockClear();
    const env: NodeJS.ProcessEnv = {
      CODEMIE_BASE_URL: 'http://localhost:3000',
      CODEMIE_PROFILE_CONFIG: JSON.stringify({ provider: 'ai-run-sso', baseUrl: 'https://profile.example.com' }),
    };

    // Later steps of beforeRun need a fuller environment than this unit test builds;
    // only the catalogue call matters here.
    await CodeMieCodePluginMetadata.lifecycle!.beforeRun!(env, {} as never).catch(() => undefined);

    expect(fetchDynamicModelConfigs).toHaveBeenCalledWith('http://localhost:3000', env, expect.any(String));
  });
});

describe('CodeMieCodePlugin', () => {
  let plugin: InstanceType<typeof CodeMieCodePlugin>;

  beforeEach(() => {
    vi.clearAllMocks();
    mockResolve.mockReturnValue('/mock/bin/codemie');
    mockExistsSync.mockReturnValue(true);
    plugin = new CodeMieCodePlugin();
  });

  describe('isInstalled', () => {
    it('returns true when binary resolved and exists', async () => {
      const result = await plugin.isInstalled();
      expect(result).toBe(true);
    });

    it('returns false when resolveCodemieOpenCodeBinary returns null', async () => {
      mockResolve.mockReturnValue(null);

      const result = await plugin.isInstalled();
      expect(result).toBe(false);
    });

    it('returns false when path resolved but file missing', async () => {
      mockResolve.mockReturnValue('/mock/bin/codemie');
      mockExistsSync.mockReturnValue(false);

      const result = await plugin.isInstalled();
      expect(result).toBe(false);
    });
  });

  describe('install', () => {
    it('calls installGlobal with the correct package name', async () => {
      await plugin.install();
      expect(mockInstallGlobal).toHaveBeenCalledWith('@codemieai/codemie-opencode');
    });
  });

  describe('uninstall', () => {
    it('removes both wrapper and platform-specific packages', async () => {
      mockResolve.mockReturnValue(null); // binary gone after uninstall

      await plugin.uninstall();

      expect(mockUninstallGlobal).toHaveBeenCalledWith('@codemieai/codemie-opencode');
      expect(mockUninstallGlobal).toHaveBeenCalledWith('@codemieai/codemie-opencode-darwin-arm64');
    });

    it('warns when binary persists after uninstall', async () => {
      mockResolve.mockReturnValue('/still/here/bin/codemie');

      await plugin.uninstall();

      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining('Binary still found after uninstall')
      );
    });

    it('does not warn when binary is gone after uninstall', async () => {
      mockResolve.mockReturnValue(null);

      await plugin.uninstall();

      expect(logger.warn).not.toHaveBeenCalledWith(
        expect.stringContaining('Binary still found')
      );
    });

    it('succeeds even if platform package uninstall fails', async () => {
      mockUninstallGlobal
        .mockResolvedValueOnce(undefined) // wrapper succeeds
        .mockRejectedValueOnce(new Error('not installed')); // platform fails
      mockResolve.mockReturnValue(null);

      await expect(plugin.uninstall()).resolves.toBeUndefined();

      expect(mockUninstallGlobal).toHaveBeenCalledTimes(2);
    });

    it('skips platform package when getPlatformPackage returns null', async () => {
      mockGetPlatformPackage.mockReturnValue(null);
      mockResolve.mockReturnValue(null);

      await plugin.uninstall();

      expect(mockUninstallGlobal).toHaveBeenCalledTimes(1);
      expect(mockUninstallGlobal).toHaveBeenCalledWith('@codemieai/codemie-opencode');
    });
  });

  describe('getSessionAdapter', () => {
    it('returns an OpenCodeSessionAdapter instance', () => {
      const adapter = plugin.getSessionAdapter();
      expect(adapter).toBeDefined();
      expect(OpenCodeSessionAdapter).toHaveBeenCalled();
    });
  });

  describe('resolveResumeOwnership', () => {
    const input = { resumeId: 'ses_abc', cwd: '/w', env: {}, viaResumeFlag: true };

    it('a plain native --session launch passes through without the resolver', async () => {
      resolveOpenCodeResume.mockClear();
      expect(await plugin.resolveResumeOwnership({ ...input, viaResumeFlag: false })).toEqual({ supported: false });
      expect(resolveOpenCodeResume).not.toHaveBeenCalled();
    });

    it.each([
      ['ses_ id', 'ses_abc'],
      ['unknown id', 'nope'],
      ['CodeMie id', 'b7e2c1d0-1111-4222-8333-444455556666'],
    ])('delegates a %s to the shared resolver with the agent name and storage path', async (_label, resumeId) => {
      const result = { supported: true, owned: true, nativeResumeId: 'ses_abc' };
      resolveOpenCodeResume.mockResolvedValue(result);

      expect(await plugin.resolveResumeOwnership({ ...input, resumeId })).toBe(result);
      expect(resolveOpenCodeResume).toHaveBeenCalledWith({
        resumeId,
        agentName: 'codemie-code',
        storagePath: '/mock/.codemie/opencode-storage/opencode/storage',
      });
    });
  });

  describe('getExtensionInstaller', () => {
    it('returns undefined', () => {
      const installer = plugin.getExtensionInstaller();
      expect(installer).toBeUndefined();
    });
  });
});

describe('CodeMieCodePluginMetadata enrichArgs --resume', () => {
  const enrich = (args: string[]): string[] =>
    CodeMieCodePluginMetadata.lifecycle!.enrichArgs!(args, {} as never);

  it('emits the top-level -s form when only --resume is given', () => {
    expect(enrich(['--resume', 'ses_abc'])).toEqual(['-s', 'ses_abc']);
  });

  it('keeps pure flags after -s', () => {
    expect(enrich(['--resume', 'ses_abc', '--debug'])).toEqual(['-s', 'ses_abc', '--debug']);
  });

  it('wraps --resume with --task as run --session <id> <task>', () => {
    expect(enrich(['--resume', 'ses_abc', '--task', 'fix it'])).toEqual(['run', '--session', 'ses_abc', 'fix it']);
  });

  it('wraps --resume with a bare message as run --session <id> <message>', () => {
    expect(enrich(['hello', '--resume', 'ses_abc'])).toEqual(['run', '--session', 'ses_abc', 'hello']);
  });

  it('puts --session after an explicit run subcommand and never forwards --resume', () => {
    expect(enrich(['run', 'hello', '--resume', 'ses_abc'])).toEqual(['run', '--session', 'ses_abc', 'hello']);
  });

  it('leaves other owned subcommands untouched', () => {
    expect(enrich(['chat', '--resume', 'ses_abc'])).toEqual(['chat', '--resume', 'ses_abc']);
  });

  it('keeps -s for a flag value that is not a message (--model foo)', () => {
    expect(enrich(['--resume', 'ses_x', '--model', 'foo'])).toEqual(['-s', 'ses_x', '--model', 'foo']);
  });

  it('does not count a dangling --task without a value as a message', () => {
    expect(enrich(['--resume', 'ses_x', '--task'])).toEqual(['-s', 'ses_x', '--task']);
  });

  it('takes the id from --resume=<id>', () => {
    expect(enrich(['--resume=ses_x'])).toEqual(['-s', 'ses_x']);
  });

  it('does not take a following flag as the --resume id', () => {
    expect(enrich(['--resume', '--debug'])).not.toContain('-s');
    expect(enrich(['--resume', '--debug'])).toContain('--debug');
  });

  it('lets --resume win over an existing --session pair, with one --session in argv', () => {
    const out = enrich(['--session', 'ses_old', '--resume', 'ses_new', 'hello']);
    expect(out).toEqual(['run', '--session', 'ses_new', 'hello']);
    expect(out.filter((a) => a === '--session')).toHaveLength(1);
  });

  it('drops an existing --session=<v> form too', () => {
    expect(enrich(['--session=ses_old', '--resume', 'ses_new'])).toEqual(['-s', 'ses_new']);
  });

  it('leaves a plain --session without --resume unchanged', () => {
    expect(enrich(['--session', 'ses_abc'])).toEqual(['run', '--session', 'ses_abc']);
  });
});

describe('CodeMieCodePlugin onSessionStart', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('hands processEvent the wrapper owner and the sync URL from the env, so the record stores it and the hook can send', async () => {
    mockProcessEvent.mockResolvedValue(undefined);

    await CodeMieCodePluginMetadata.lifecycle!.onSessionStart!('sid-owner', {
      CODEMIE_WRAPPER_PID: '4242',
      CODEMIE_WRAPPER_STARTED_AT: '1790000000000',
      CODEMIE_SYNC_API_URL: 'https://sync.example.com/code-assistant-api',
    } as NodeJS.ProcessEnv);

    expect(mockProcessEvent).toHaveBeenCalledWith(
      expect.objectContaining({ hook_event_name: 'SessionStart' }),
      expect.objectContaining({
        ownerPid: 4242,
        ownerStartedAt: 1_790_000_000_000,
        syncApiUrl: 'https://sync.example.com/code-assistant-api',
      }),
    );
  });
});

describe('CodeMieCodePlugin onSessionEnd', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('uses clientType codemie-code in context; the event carries the CodeMie id and the located transcript', async () => {
    mockLocateSessionTranscriptCC.mockResolvedValue({ transcript: '/path/to/session', sessionIds: ['ses_run'] });
    mockProcessEvent.mockResolvedValue(undefined);

    const env = {
      CODEMIE_SESSION_ID: 'test-123',
      CODEMIE_BASE_URL: 'http://localhost:3000',
    } as unknown as NodeJS.ProcessEnv;

    await CodeMieCodePluginMetadata.lifecycle!.onSessionEnd!(0, env);

    expect(mockProcessEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        hook_event_name: 'SessionEnd',
        session_id: 'test-123',
        transcript_path: '/path/to/session',
      }),
      expect.objectContaining({ clientType: 'codemie-code' })
    );
  });

  it('locates the transcript of its own record\'s run; none located → an empty transcript_path under the CodeMie id', async () => {
    mockLocateSessionTranscriptCC.mockResolvedValue(undefined);
    mockProcessEvent.mockResolvedValue(undefined);

    await CodeMieCodePluginMetadata.lifecycle!.onSessionEnd!(0, { CODEMIE_SESSION_ID: 'test-456' } as NodeJS.ProcessEnv);

    expect(mockLocateSessionTranscriptCC).toHaveBeenCalledWith('test-456');
    expect(mockProcessEvent).toHaveBeenCalledWith(
      expect.objectContaining({ session_id: 'test-456', transcript_path: '' }),
      expect.anything()
    );
  });

  it('skips when no CODEMIE_SESSION_ID', async () => {
    const env = {} as NodeJS.ProcessEnv;

    await CodeMieCodePluginMetadata.lifecycle!.onSessionEnd!(0, env);

    expect(logger.debug).toHaveBeenCalledWith(
      expect.stringContaining('skipping')
    );
  });

  it('handles errors gracefully', async () => {
    mockLocateSessionTranscriptCC.mockResolvedValue(undefined);
    mockProcessEvent.mockRejectedValue(new Error('hook error'));

    const env = {
      CODEMIE_SESSION_ID: 'test-123',
    } as unknown as NodeJS.ProcessEnv;

    // Should not throw
    await CodeMieCodePluginMetadata.lifecycle!.onSessionEnd!(0, env);

    expect(logger.error).toHaveBeenCalledWith(
      expect.stringContaining('failed')
    );
  });
});
