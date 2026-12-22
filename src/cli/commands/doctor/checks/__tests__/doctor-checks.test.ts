/**
 * Doctor health-check contract tests.
 *
 * Pins the current result shape ({ name, success, details: [{status, message, hint?}] })
 * and the pass / warn / fail / info branches of each doctor check. Every external
 * system the checks touch (exec, config, credential store, registries, VCS, frameworks)
 * is mocked so results are deterministic and no real process/network/fs probing occurs.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { AuthMethod } from '@/providers/core/types.js';

// ── Hoisted mock functions (available inside the hoisted vi.mock factories) ──────────
const h = vi.hoisted(() => ({
  execMock: vi.fn(),
  loadMock: vi.fn(),
  listProfilesMock: vi.fn(),
  getActiveProfileNameMock: vi.fn(),
  retrieveJWTMock: vi.fn(),
  resolveEnvVarMock: vi.fn(),
  getProviderMock: vi.fn(),
  getInstalledAgentsMock: vi.fn(),
  getManageableAgentsMock: vi.fn(),
  getAllFrameworksMock: vi.fn(),
  detectVCSMock: vi.fn(),
  listWorkflowsMock: vi.fn(),
  getUserNpmrcPrefixMock: vi.fn(),
  getCodemieNpmPrefixMock: vi.fn(),
  composeMock: vi.fn(),
  readUpdateStateMock: vi.fn(),
  readActiveVersionMock: vi.fn(),
  installIdentityMock: vi.fn(),
  versionPackageRootMock: vi.fn(),
  readLockHolderMock: vi.fn(),
  isNpmGlobalInstallMock: vi.fn(),
  isElevatedProcessMock: vi.fn(),
}));

// exec() drives AwsCliCheck and UvCheck.
vi.mock('@/utils/processes.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/utils/processes.js')>();
  return { ...actual, exec: h.execMock };
});

// ConfigLoader drives JWTAuthCheck and AIConfigCheck (mutate statics, keep other exports).
vi.mock('@/utils/config.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/utils/config.js')>();
  (actual.ConfigLoader as unknown as Record<string, unknown>).load = h.loadMock;
  (actual.ConfigLoader as unknown as Record<string, unknown>).listProfiles = h.listProfilesMock;
  (actual.ConfigLoader as unknown as Record<string, unknown>).getActiveProfileName = h.getActiveProfileNameMock;
  return actual;
});

// CredentialStore.getInstance().retrieveJWTCredentials drives JWTAuthCheck.
vi.mock('@/utils/security.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/utils/security.js')>();
  (actual.CredentialStore as unknown as Record<string, unknown>).getInstance = () => ({
    retrieveJWTCredentials: h.retrieveJWTMock,
  });
  return actual;
});

// resolveJwtTokenEnvVar drives which env var JWTAuthCheck reads.
vi.mock('@/providers/plugins/jwt/jwt.utils.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/providers/plugins/jwt/jwt.utils.js')>();
  return { ...actual, resolveJwtTokenEnvVar: h.resolveEnvVarMock };
});

// ProviderRegistry.getProvider drives AIConfigCheck provider-template lookups.
vi.mock('@/providers/core/registry.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/providers/core/registry.js')>();
  (actual.ProviderRegistry as unknown as Record<string, unknown>).getProvider = h.getProviderMock;
  return actual;
});

// AgentRegistry.getInstalledAgents drives AgentsCheck.
vi.mock('@/agents/registry.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/agents/registry.js')>();
  (actual.AgentRegistry as unknown as Record<string, unknown>).getInstalledAgents = h.getInstalledAgentsMock;
  (actual.AgentRegistry as unknown as Record<string, unknown>).getManageableAgents = h.getManageableAgentsMock;
  return actual;
});

// FrameworkRegistry.getAllFrameworks drives FrameworksCheck.
vi.mock('@/frameworks/index.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/frameworks/index.js')>();
  (actual.FrameworkRegistry as unknown as Record<string, unknown>).getAllFrameworks = h.getAllFrameworksMock;
  return actual;
});

// detectVCSProvider / listInstalledWorkflows drive WorkflowsCheck.
vi.mock('@/workflows/index.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/workflows/index.js')>();
  return { ...actual, detectVCSProvider: h.detectVCSMock, listInstalledWorkflows: h.listWorkflowsMock };
});

// getUserNpmrcPrefix / getCodemieNpmPrefix drive NpmPrefixOverrideCheck; getLegacyNpmPrefixPath stays real (pure).
vi.mock('@/utils/npm-prefix.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/utils/npm-prefix.js')>();
  return {
    ...actual,
    getUserNpmrcPrefix: h.getUserNpmrcPrefixMock,
    getCodemieNpmPrefix: h.getCodemieNpmPrefixMock
  };
});

vi.mock('@/cli/commands/proxy/doctor/compose.js', () => ({
  composeProxyDoctor: (...args: unknown[]) => h.composeMock(...args),
}));

// SelfUpdateCheck reads the update state, the active-version pointer and the install identity.
vi.mock('@/utils/self-update/update-state.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/utils/self-update/update-state.js')>();
  return { ...actual, readUpdateState: h.readUpdateStateMock };
});
vi.mock('@/utils/self-update/active-version.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/utils/self-update/active-version.js')>();
  return { ...actual, readActiveVersion: h.readActiveVersionMock, versionPackageRoot: h.versionPackageRootMock };
});
vi.mock('@/utils/self-update/update-lock.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/utils/self-update/update-lock.js')>();
  return { ...actual, readLockHolder: h.readLockHolderMock };
});
vi.mock('@/utils/self-update/update-eligibility.js', () => ({ isNpmGlobalInstall: h.isNpmGlobalInstallMock }));
vi.mock('@/utils/self-update/elevation.js', () => ({ isElevatedProcess: h.isElevatedProcessMock }));
vi.mock('@/utils/install-identity.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/utils/install-identity.js')>();
  return { ...actual, installIdentity: h.installIdentityMock };
});

// Import checks AFTER mocks are registered.
import { NodeVersionCheck } from '../NodeVersionCheck.js';
import { AwsCliCheck } from '../AwsCliCheck.js';
import { UvCheck } from '../UvCheck.js';
import { JWTAuthCheck } from '../JWTAuthCheck.js';
import { AgentsCheck } from '../AgentsCheck.js';
import { AIConfigCheck } from '../AIConfigCheck.js';
import { WorkflowsCheck } from '../WorkflowsCheck.js';
import { FrameworksCheck } from '../FrameworksCheck.js';
import { NpmPrefixOverrideCheck } from '../NpmPrefixOverrideCheck.js';
import { ProxyCheck } from '../ProxyCheck.js';
import { SelfUpdateCheck } from '../SelfUpdateCheck.js';
import { mkdtemp, mkdir, utimes, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { getLegacyNpmPrefixPath } from '@/utils/npm-prefix.js';

/** Build a fake JWT whose payload has the given exp (seconds since epoch), or none. */
function fakeJwt(exp?: number): string {
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64');
  const payload = Buffer.from(JSON.stringify(exp === undefined ? { sub: 'x' } : { exp })).toString('base64');
  return `${header}.${payload}.sig`;
}

beforeEach(() => {
  vi.clearAllMocks();
  h.getManageableAgentsMock.mockReturnValue([]);
});

afterEach(() => {
  vi.restoreAllMocks();
});

// ────────────────────────────────────────────────────────────────────────────────────
describe('NodeVersionCheck', () => {
  const original = process.version;
  const setVersion = (v: string) =>
    Object.defineProperty(process, 'version', { value: v, configurable: true });
  afterEach(() => Object.defineProperty(process, 'version', { value: original, configurable: true }));

  it('passes for Node >= 18', async () => {
    setVersion('v20.11.0');
    const result = await new NodeVersionCheck().run();
    expect(result.name).toBe('Node.js');
    expect(result.success).toBe(true);
    expect(result.details).toEqual([{ status: 'ok', message: 'Version v20.11.0' }]);
  });

  it('warns and fails for Node < 18', async () => {
    setVersion('v16.20.0');
    const result = await new NodeVersionCheck().run();
    expect(result.success).toBe(false);
    expect(result.details[0].status).toBe('warn');
    expect(result.details[0].hint).toBe('Recommended: >= 18.0.0');
  });

  it('treats exactly v18 as ok (boundary)', async () => {
    setVersion('v18.0.0');
    const result = await new NodeVersionCheck().run();
    expect(result.success).toBe(true);
    expect(result.details[0].status).toBe('ok');
  });
});

// ────────────────────────────────────────────────────────────────────────────────────
describe('AwsCliCheck', () => {
  it('passes when aws --version succeeds', async () => {
    h.execMock.mockResolvedValueOnce({ stdout: 'aws-cli/2.15.0', stderr: '' });
    const result = await new AwsCliCheck().run();
    expect(result.name).toBe('AWS CLI');
    expect(result.success).toBe(true);
    expect(result.details).toEqual([{ status: 'ok', message: 'Version aws-cli/2.15.0' }]);
    expect(h.execMock).toHaveBeenCalledWith('aws', ['--version']);
  });

  it('warns (success=false) when aws is not installed', async () => {
    h.execMock.mockRejectedValueOnce(new Error('command not found'));
    const result = await new AwsCliCheck().run();
    expect(result.success).toBe(false);
    expect(result.details[0].status).toBe('warn');
    expect(result.details[0].message).toBe('AWS CLI not found');
    expect(result.details[0].hint).toContain('aws.amazon.com/cli');
  });
});

// ────────────────────────────────────────────────────────────────────────────────────
describe('UvCheck', () => {
  it('passes and strips the "uv " prefix from the version', async () => {
    h.execMock.mockResolvedValueOnce({ stdout: 'uv 0.4.18\n', stderr: '' });
    const result = await new UvCheck().run();
    expect(result.name).toBe('uv');
    expect(result.success).toBe(true);
    expect(result.details).toEqual([{ status: 'ok', message: 'Version 0.4.18' }]);
  });

  it('reports info (not a failure) when uv is absent', async () => {
    h.execMock.mockRejectedValueOnce(new Error('not found'));
    const result = await new UvCheck().run();
    // uv is optional: missing uv must NOT flip success to false.
    expect(result.success).toBe(true);
    expect(result.details[0].status).toBe('info');
    expect(result.details[0].message).toBe('uv not found');
  });
});

// ────────────────────────────────────────────────────────────────────────────────────
describe('JWTAuthCheck', () => {
  const ENV = 'CODEMIE_JWT_TOKEN_TEST';
  let savedEnv: string | undefined;

  beforeEach(() => {
    savedEnv = process.env[ENV];
    delete process.env[ENV];
    h.resolveEnvVarMock.mockReturnValue(ENV);
    h.loadMock.mockResolvedValue({ authMethod: AuthMethod.JWT, baseUrl: 'https://api.example.com' });
    h.retrieveJWTMock.mockResolvedValue(null);
  });
  afterEach(() => {
    if (savedEnv === undefined) delete process.env[ENV];
    else process.env[ENV] = savedEnv;
  });

  it('skips (info) when the profile is not using JWT auth', async () => {
    h.loadMock.mockResolvedValueOnce({ authMethod: AuthMethod.SSO, baseUrl: 'https://api.example.com' });
    const result = await new JWTAuthCheck().run();
    expect(result.name).toBe('JWT Authentication');
    expect(result.success).toBe(true);
    expect(result.details).toEqual([
      { status: 'info', message: 'Not using JWT authentication (skipped)' },
    ]);
  });

  it('errors when no token is present in env or credential store', async () => {
    const result = await new JWTAuthCheck().run();
    expect(result.success).toBe(false);
    expect(result.details[0].status).toBe('error');
    expect(result.details[0].message).toContain(`JWT token not found in ${ENV}`);
  });

  it('passes with an env token that expires far in the future', async () => {
    const exp = Math.floor(Date.now() / 1000) + 60 * 60 * 24 * 30; // +30 days
    process.env[ENV] = fakeJwt(exp);
    const result = await new JWTAuthCheck().run();
    expect(result.success).toBe(true);
    const statuses = result.details.map((d) => d.status);
    expect(statuses).toContain('ok');
    expect(result.details.some((d) => d.message.includes(`JWT token found in ${ENV}`))).toBe(true);
    expect(result.details.some((d) => d.message.startsWith('JWT token expires on'))).toBe(true);
  });

  it('warns when the token expires within 7 days', async () => {
    const exp = Math.floor(Date.now() / 1000) + 60 * 60 * 24 * 3; // +3 days
    process.env[ENV] = fakeJwt(exp);
    const result = await new JWTAuthCheck().run();
    expect(result.success).toBe(true); // near-expiry is a warn, not a failure
    expect(result.details.some((d) => d.status === 'warn' && d.message.includes('expires in'))).toBe(true);
  });

  it('errors (success=false) when the token is already expired', async () => {
    const exp = Math.floor(Date.now() / 1000) - 60; // 1 minute ago
    process.env[ENV] = fakeJwt(exp);
    const result = await new JWTAuthCheck().run();
    expect(result.success).toBe(false);
    expect(result.details.some((d) => d.status === 'error' && d.message.includes('expired on'))).toBe(true);
  });

  it('reports info when the token has no expiration field', async () => {
    process.env[ENV] = fakeJwt(undefined);
    const result = await new JWTAuthCheck().run();
    expect(result.success).toBe(true);
    expect(result.details.some((d) => d.message === 'JWT token has no expiration date')).toBe(true);
  });

  it('falls back to the credential store when env is empty', async () => {
    const exp = Math.floor(Date.now() / 1000) + 60 * 60 * 24 * 30;
    h.retrieveJWTMock.mockResolvedValue({ token: fakeJwt(exp) });
    const result = await new JWTAuthCheck().run();
    expect(result.success).toBe(true);
    expect(result.details.some((d) => d.message === 'JWT token found in credential store')).toBe(true);
  });
});

// ────────────────────────────────────────────────────────────────────────────────────
describe('AgentsCheck', () => {
  it('reports info when no agents are installed', async () => {
    h.getInstalledAgentsMock.mockResolvedValue([]);
    const result = await new AgentsCheck().run();
    expect(result.name).toBe('Installed Agents');
    expect(result.success).toBe(true);
    expect(result.details).toEqual([
      { status: 'info', message: 'No agents installed (CodeMie Code is built-in)' },
    ]);
  });

  it('lists installed agents with versions (ok)', async () => {
    h.getInstalledAgentsMock.mockResolvedValue([
      { displayName: 'Claude Code', getVersion: async () => '1.2.3' },
      { displayName: 'Codex', getVersion: async () => null },
    ]);
    const result = await new AgentsCheck().run();
    expect(result.success).toBe(true);
    expect(result.details).toEqual([
      { status: 'ok', message: 'Claude Code (1.2.3)' },
      { status: 'ok', message: 'Codex' },
    ]);
  });

  it('warns for agents installed via the deprecated npm method', async () => {
    h.getInstalledAgentsMock.mockResolvedValue([
      {
        displayName: 'Claude Code',
        getVersion: async () => '1.0.0',
        getInstallationMethod: async () => 'npm',
      },
    ]);
    const result = await new AgentsCheck().run();
    expect(result.details[0].status).toBe('warn');
    expect(result.details[0].message).toContain('installed via npm (deprecated');
  });

  describe('PATH shadow', () => {
    // AgentsCheck splits the active path with the host platform's path module, so the fixture must use host separators.
    const sep = process.platform === 'win32' ? '\\' : '/';
    const oldDir = process.platform === 'win32' ? 'C:\\old\\bin' : '/old/bin';
    const activePath = `${oldDir}${sep}claude.cmd`;
    const shadowed = { status: 'shadowed', active: activePath, managedDir: 'C:\\managed\\bin' };
    const missingOnPath = { status: 'missing-on-path', managedDir: 'C:\\managed\\bin', shimPath: 'C:\\managed\\bin\\codex.cmd' };
    const agent = (name: string, verdict: unknown) => ({
      name,
      displayName: name,
      metadata: { name },
      getVersion: async () => '1.0.0',
      checkPathShadow: vi.fn(async () => verdict),
    });

    beforeEach(() => {
      h.getManageableAgentsMock.mockReturnValue([]);
    });

    it('warns with a put-ahead hint for a shadowed installed agent', async () => {
      h.getInstalledAgentsMock.mockResolvedValue([agent('claude', shadowed)]);
      const result = await new AgentsCheck().run();
      expect(result.success).toBe(true);
      expect(result.details).toHaveLength(1);
      expect(result.details[0].status).toBe('warn');
      expect(result.details[0].message).toContain('claude (1.0.0)');
      expect(result.details[0].message).toContain(activePath);
      expect(result.details[0].hint).toBe(`  - Put "C:\\managed\\bin" ahead of "${oldDir}" on your PATH`);
    });

    it('appends the version warning to a shadowed agent message', async () => {
      h.getInstalledAgentsMock.mockResolvedValue([
        {
          ...agent('claude', shadowed),
          checkVersionCompatibility: async () => ({ isSupported: false, isBelowMinimum: false, supportedVersion: '2.0.0' }),
        },
      ]);
      const result = await new AgentsCheck().run();
      expect(result.details[0].status).toBe('warn');
      expect(result.details[0].message).toContain('CodeMie recommends v2.0.0');
    });

    it("hints the agent's own upgrade command when it has one", async () => {
      h.getInstalledAgentsMock.mockResolvedValue([
        {
          ...agent('agy', { status: 'clear' }),
          metadata: { name: 'agy', upgradeCommand: 'agy update' },
          checkVersionCompatibility: async () => ({ isSupported: false, isBelowMinimum: true, minimumSupportedVersion: '1.5.24' }),
        },
      ]);
      const result = await new AgentsCheck().run();
      expect(result.details[0].hint).toBe('agy update');
    });

    it('reports a retired agent as retired, with no version advice', async () => {
      const checkVersionCompatibility = vi.fn();
      h.getInstalledAgentsMock.mockResolvedValue([
        {
          ...agent('gemini', { status: 'clear' }),
          displayName: 'Gemini CLI',
          metadata: { name: 'gemini', deprecation: { replacedBy: 'agy', removeOn: '2027-06-30' } },
          checkVersionCompatibility,
        },
      ]);
      const result = await new AgentsCheck().run();
      expect(result.details).toEqual([
        { status: 'info', message: 'Gemini CLI (1.0.0) - retired: codemie-gemini runs codemie-agy' },
      ]);
      expect(checkVersionCompatibility).not.toHaveBeenCalled();
    });

    it('warns with the add-to-PATH hint for a missing-on-path agent that is not installed', async () => {
      h.getInstalledAgentsMock.mockResolvedValue([]);
      h.getManageableAgentsMock.mockReturnValue([agent('codex', missingOnPath)]);
      const result = await new AgentsCheck().run();
      const warn = result.details.find((d) => d.status === 'warn');
      expect(warn?.message).toContain('codex');
      expect(warn?.hint).toContain('Add "C:\\managed\\bin" to your PATH');
    });

    it('does not re-check installed agents among the not-installed ones', async () => {
      const installed = agent('claude', { status: 'clear' });
      h.getInstalledAgentsMock.mockResolvedValue([installed]);
      h.getManageableAgentsMock.mockReturnValue([installed]);
      await new AgentsCheck().run();
      expect(installed.checkPathShadow).toHaveBeenCalledTimes(1);
      expect(installed.checkPathShadow).toHaveBeenCalledWith();
    });

    it.each([['clear'], ['missing'], ['unknown']])('leaves results unchanged for %s', async (status) => {
      h.getInstalledAgentsMock.mockResolvedValue([agent('claude', { status })]);
      h.getManageableAgentsMock.mockReturnValue([agent('codex', { status })]);
      const result = await new AgentsCheck().run();
      expect(result.details).toEqual([{ status: 'ok', message: 'claude (1.0.0)' }]);
    });

    it('treats a throwing or hanging check as unknown', async () => {
      vi.useFakeTimers();
      try {
        h.getInstalledAgentsMock.mockResolvedValue([]);
        h.getManageableAgentsMock.mockReturnValue([
          { name: 'a', displayName: 'a', checkPathShadow: async () => { throw new Error('x'); } },
          { name: 'b', displayName: 'b', checkPathShadow: () => new Promise(() => undefined) },
        ]);
        const pending = new AgentsCheck().run();
        await vi.advanceTimersByTimeAsync(5000);
        const result = await pending;
        expect(result.details).toEqual([
          { status: 'info', message: 'No agents installed (CodeMie Code is built-in)' },
        ]);
      } finally {
        vi.useRealTimers();
      }
    });

    it('runWithItemDisplay reports the same warnings', async () => {
      h.getInstalledAgentsMock.mockResolvedValue([agent('claude', shadowed)]);
      h.getManageableAgentsMock.mockReturnValue([agent('codex', missingOnPath)]);
      const displayed: Array<{ status: string }> = [];
      const result = await new AgentsCheck().runWithItemDisplay(() => undefined, (d) => displayed.push(d));
      expect(displayed.map((d) => d.status)).toEqual(['warn', 'warn']);
      expect(result.details).toHaveLength(2);
    });
  });

  it('runWithItemDisplay emits start + display callbacks per agent', async () => {
    h.getInstalledAgentsMock.mockResolvedValue([
      { displayName: 'Gemini', getVersion: async () => '2.0.0' },
    ]);
    const started: string[] = [];
    const displayed: unknown[] = [];
    const result = await new AgentsCheck().runWithItemDisplay(
      (n) => started.push(n),
      (d) => displayed.push(d),
    );
    expect(started).toEqual(['Checking Gemini...']);
    expect(displayed).toEqual([{ status: 'ok', message: 'Gemini (2.0.0)' }]);
    expect(result.details).toHaveLength(1);
  });
});

// ────────────────────────────────────────────────────────────────────────────────────
describe('AIConfigCheck', () => {
  it('errors when no profiles exist', async () => {
    h.listProfilesMock.mockResolvedValue([]);
    const result = await new AIConfigCheck().run();
    expect(result.name).toBe('Active Profile');
    expect(result.success).toBe(false);
    expect(result.details).toEqual([
      { status: 'error', message: 'No configuration found', hint: 'Not configured — run: codemie setup' },
    ]);
  });

  it('no profile on a home whose record is the local folder: the info row, no error row', async () => {
    const { mkdtemp, rm } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const home = await mkdtemp(join(tmpdir(), 'doctor-local-'));
    vi.stubEnv('CODEMIE_HOME', home);
    try {
      const { writeLocalFolderDestination } = await import('@/cli/commands/shared/analytics-collection/stored-destination.js');
      await writeLocalFolderDestination();
      h.listProfilesMock.mockResolvedValue([]);

      const result = await new AIConfigCheck().run();

      expect(result.success).toBe(true);
      expect(result.details).toEqual([{ status: 'info', message: 'No CLI profile: the analytics of this machine go to the local folder' }]);
    } finally {
      vi.unstubAllEnvs();
      await rm(home, { recursive: true, force: true });
    }
  });

  it('passes with a fully configured non-SSO provider that requires auth', async () => {
    h.listProfilesMock.mockResolvedValue([{ name: 'default', active: true }]);
    h.getActiveProfileNameMock.mockResolvedValue('default');
    h.loadMock.mockResolvedValue({
      provider: 'litellm',
      baseUrl: 'https://llm.example.com',
      apiKey: 'test-key-not-a-real-secret',
      model: 'claude-sonnet',
    });
    h.getProviderMock.mockReturnValue({ requiresAuth: true, authType: 'api-key' });

    const result = await new AIConfigCheck().run();
    expect(result.success).toBe(true);
    const messages = result.details.map((d) => d.message);
    expect(messages).toContain('Active Profile: default');
    expect(messages).toContain('Provider: litellm');
    expect(messages).toContain('Base URL: https://llm.example.com');
    expect(messages).toContain('Model: claude-sonnet');
    // API key is masked, never shown in full.
    const apiKeyDetail = result.details.find((d) => d.message.startsWith('API Key:'));
    expect(apiKeyDetail?.message).toContain('***');
    expect(apiKeyDetail?.message).not.toContain('not-a-real-secret');
  });

  it('shows CodeMie URL (not base URL) for SSO providers and skips API-key requirement', async () => {
    h.listProfilesMock.mockResolvedValue([{ name: 'sso', active: true }]);
    h.getActiveProfileNameMock.mockResolvedValue('sso');
    h.loadMock.mockResolvedValue({
      provider: 'ai-run-sso',
      codeMieUrl: 'https://codemie.example.com',
      model: 'claude-sonnet',
    });
    h.getProviderMock.mockReturnValue({ requiresAuth: true, authType: 'sso' });

    const result = await new AIConfigCheck().run();
    expect(result.success).toBe(true);
    const messages = result.details.map((d) => d.message);
    expect(messages).toContain('CodeMie URL: https://codemie.example.com');
    expect(messages.some((m) => m.startsWith('Base URL'))).toBe(false);
    expect(messages.some((m) => m.startsWith('API Key'))).toBe(false);
  });

  it('shows the profile baseUrl as CodeMie URL for a baseUrl-only SSO profile', async () => {
    h.listProfilesMock.mockResolvedValue([{ name: 'sso', active: true }]);
    h.getActiveProfileNameMock.mockResolvedValue('sso');
    h.loadMock.mockResolvedValue({
      provider: 'ai-run-sso',
      baseUrl: 'https://profile.example.com',
      model: 'claude-sonnet',
    });
    h.getProviderMock.mockReturnValue({ requiresAuth: true, authType: 'sso' });

    const result = await new AIConfigCheck().run();
    expect(result.success).toBe(true);
    const messages = result.details.map((d) => d.message);
    expect(messages).toContain('CodeMie URL: https://profile.example.com');
  });

  it('prefers the profile baseUrl over codeMieUrl for SSO providers', async () => {
    h.listProfilesMock.mockResolvedValue([{ name: 'sso', active: true }]);
    h.getActiveProfileNameMock.mockResolvedValue('sso');
    h.loadMock.mockResolvedValue({
      provider: 'ai-run-sso',
      baseUrl: 'https://profile.example.com',
      codeMieUrl: 'https://workspace.example.com',
      model: 'claude-sonnet',
    });
    h.getProviderMock.mockReturnValue({ requiresAuth: true, authType: 'sso' });

    const result = await new AIConfigCheck().run();
    const messages = result.details.map((d) => d.message);
    expect(messages).toContain('CodeMie URL: https://profile.example.com');
  });

  it('produces a consolidated error listing missing fields', async () => {
    h.listProfilesMock.mockResolvedValue([{ name: 'partial', active: true }]);
    h.getActiveProfileNameMock.mockResolvedValue('partial');
    h.loadMock.mockResolvedValue({ provider: 'litellm', baseUrl: 'https://x' }); // no model
    h.getProviderMock.mockReturnValue({ requiresAuth: false, authType: 'api-key' });

    const result = await new AIConfigCheck().run();
    expect(result.success).toBe(false);
    const errorDetail = result.details.find((d) => d.status === 'error');
    expect(errorDetail?.message).toContain('Missing configuration');
    expect(errorDetail?.message).toContain('Model');
  });

  it('catches load errors and reports a configuration error', async () => {
    h.listProfilesMock.mockResolvedValue([{ name: 'x', active: true }]);
    h.getActiveProfileNameMock.mockResolvedValue('x');
    h.loadMock.mockRejectedValue(new Error('disk boom'));
    const result = await new AIConfigCheck().run();
    expect(result.success).toBe(false);
    expect(result.details[0].status).toBe('error');
    expect(result.details[0].message).toContain('Configuration error: disk boom');
  });
});

// ────────────────────────────────────────────────────────────────────────────────────
describe('WorkflowsCheck', () => {
  it('reports info when not a git repository', async () => {
    h.detectVCSMock.mockReturnValue({ isGitRepo: false });
    const result = await new WorkflowsCheck().run();
    expect(result.name).toBe('Repository & Workflows');
    expect(result.success).toBe(true);
    expect(result.details).toEqual([{ status: 'info', message: 'Not a git repository' }]);
  });

  it('lists provider, remote and installed workflows for a git repo', async () => {
    h.detectVCSMock.mockReturnValue({
      isGitRepo: true,
      provider: 'github',
      remoteUrl: 'git@github.com:acme/repo.git',
    });
    h.listWorkflowsMock.mockReturnValue(['/path/.github/workflows/ci.yml']);
    const result = await new WorkflowsCheck().run();
    const messages = result.details.map((d) => d.message);
    expect(messages).toContain('Git repository detected');
    expect(messages).toContain('Provider: github');
    expect(messages).toContain('Remote: git@github.com:acme/repo.git');
    expect(messages).toContain('1 workflow(s) installed');
    expect(messages.some((m) => m.includes('ci.yml'))).toBe(true);
    expect(h.listWorkflowsMock).toHaveBeenCalledWith('github');
  });

  it('reports "no workflows installed" hint when none are present', async () => {
    h.detectVCSMock.mockReturnValue({ isGitRepo: true, provider: 'gitlab' });
    h.listWorkflowsMock.mockReturnValue([]);
    const result = await new WorkflowsCheck().run();
    const noWorkflows = result.details.find((d) => d.message === 'No workflows installed');
    expect(noWorkflows?.status).toBe('info');
    expect(noWorkflows?.hint).toContain('codemie workflow install');
  });

  it('warns when a git repo has no detected VCS provider', async () => {
    h.detectVCSMock.mockReturnValue({ isGitRepo: true, provider: undefined });
    const result = await new WorkflowsCheck().run();
    expect(result.details.some((d) => d.status === 'warn' && d.message === 'VCS provider not detected')).toBe(true);
    expect(h.listWorkflowsMock).not.toHaveBeenCalled();
  });
});

// ────────────────────────────────────────────────────────────────────────────────────
describe('FrameworksCheck', () => {
  const framework = (displayName: string, installed: boolean, version: string | null) => ({
    metadata: { displayName },
    isInstalled: async () => installed,
    getVersion: async () => version,
  });

  it('reports info when no frameworks are registered', async () => {
    h.getAllFrameworksMock.mockReturnValue([]);
    const result = await new FrameworksCheck().run();
    expect(result.name).toBe('Frameworks');
    expect(result.success).toBe(true);
    expect(result.details).toEqual([{ status: 'info', message: 'No frameworks registered' }]);
  });

  it('marks installed frameworks ok (with version) and uninstalled as info', async () => {
    h.getAllFrameworksMock.mockReturnValue([
      framework('LangGraph', true, '0.9.1'),
      framework('CrewAI', false, null),
    ]);
    const result = await new FrameworksCheck().run();
    expect(result.success).toBe(true);
    expect(result.details).toEqual([
      { status: 'ok', message: 'LangGraph (0.9.1)' },
      { status: 'info', message: 'CrewAI - not installed' },
    ]);
  });

  it('returns an error result when a framework probe throws', async () => {
    h.getAllFrameworksMock.mockReturnValue([
      {
        metadata: { displayName: 'Broken' },
        isInstalled: async () => {
          throw new Error('probe failed');
        },
        getVersion: async () => null,
      },
    ]);
    const result = await new FrameworksCheck().run();
    expect(result.success).toBe(false);
    expect(result.details[0].status).toBe('error');
    expect(result.details[0].message).toContain('Failed to check frameworks: probe failed');
  });

  it('runWithItemDisplay streams a start + display per framework', async () => {
    h.getAllFrameworksMock.mockReturnValue([framework('LangGraph', true, '1.0.0')]);
    const started: string[] = [];
    const displayed: unknown[] = [];
    const result = await new FrameworksCheck().runWithItemDisplay(
      (n) => started.push(n),
      (d) => displayed.push(d),
    );
    expect(started).toEqual(['Checking LangGraph...']);
    expect(displayed).toEqual([{ status: 'ok', message: 'LangGraph (1.0.0)' }]);
    expect(result.details).toHaveLength(1);
  });
});

// ────────────────────────────────────────────────────────────────────────────────────
describe('NpmPrefixOverrideCheck', () => {
  beforeEach(() => {
    h.getCodemieNpmPrefixMock.mockReturnValue(null);
  });

  it('fails with fix steps when the user .npmrc prefix is the legacy CodeMie path', async () => {
    h.getUserNpmrcPrefixMock.mockResolvedValue(getLegacyNpmPrefixPath());

    const result = await new NpmPrefixOverrideCheck().run();

    expect(result.name).toBe('npm prefix');
    expect(result.success).toBe(false);
    expect(result.details[0].status).toBe('warn');
    const messages = result.details.map((d) => d.message);
    expect(messages).toContain('2. Remove the override: npm config delete prefix --location user');
    expect(messages.some((m) => m.startsWith('4. Optionally delete'))).toBe(true);
  });

  it('keeps CodeMie and its agents in place when CodeMie itself runs from the legacy path', async () => {
    h.getUserNpmrcPrefixMock.mockResolvedValue(getLegacyNpmPrefixPath());
    h.getCodemieNpmPrefixMock.mockReturnValue(getLegacyNpmPrefixPath());

    const result = await new NpmPrefixOverrideCheck().run();

    expect(result.success).toBe(false);
    const reinstallStep = result.details.find((d) => d.message.startsWith('3.'));
    expect(reinstallStep?.message).toContain('leave @codemieai/code and agents installed by CodeMie');
    expect(result.details.some((d) => d.message.startsWith('4. Optionally delete'))).toBe(false);
  });

  it('reports ok for a custom prefix', async () => {
    h.getUserNpmrcPrefixMock.mockResolvedValue('/opt/npm');

    const result = await new NpmPrefixOverrideCheck().run();

    expect(result.success).toBe(true);
    expect(result.details).toEqual([{ status: 'ok', message: expect.any(String) }]);
  });

  it('reports ok when the user .npmrc sets no prefix', async () => {
    h.getUserNpmrcPrefixMock.mockResolvedValue(null);

    const result = await new NpmPrefixOverrideCheck().run();

    expect(result.success).toBe(true);
    expect(result.details).toEqual([{ status: 'ok', message: expect.any(String) }]);
  });
});

// ────────────────────────────────────────────────────────────────────────────────────
describe('ProxyCheck', () => {
  it('composes without the auth probe', async () => {
    h.composeMock.mockResolvedValue({ sections: [{ id: 'daemon', status: 'ok', message: 'running' }], nothingConnected: false });
    const result = await new ProxyCheck().run();
    expect(h.composeMock).toHaveBeenCalledWith({ authProbe: false, verbose: false });
    expect(result.name).toBe('Proxy');
    expect(result.success).toBe(true);
    expect(result.details).toEqual([
      { status: 'ok', message: 'running' },
      { status: 'info', message: expect.stringContaining('codemie proxy doctor') },
    ]);
  });

  it('ends with a pointer to codemie proxy doctor for the full report', async () => {
    h.composeMock.mockResolvedValue({ sections: [{ id: 'clients', status: 'warn', message: 'w', hint: 'h' }], nothingConnected: false });
    const result = await new ProxyCheck().run();
    expect(result.details.at(-1)).toEqual({ status: 'info', message: 'Full report: codemie proxy doctor' });
  });

  it('fails only on an error section, not on a warning', async () => {
    h.composeMock.mockResolvedValue({ sections: [{ id: 'clients', status: 'warn', message: 'w', hint: 'h' }], nothingConnected: false });
    expect((await new ProxyCheck().run()).success).toBe(true);
    h.composeMock.mockResolvedValue({ sections: [{ id: 'auth', status: 'error', message: 'e' }], nothingConnected: false });
    expect((await new ProxyCheck().run()).success).toBe(false);
    h.composeMock.mockResolvedValue({
      sections: [{ id: 'daemon', status: 'error', message: 'Proxy failed to start at 2026-12-11T10:00:00.000Z: [proxy-daemon] Invalid --port value: abc. Log: /l' }],
      nothingConnected: false,
    });
    expect((await new ProxyCheck().run()).success).toBe(false);
  });

  it('reports a single info line when nothing is connected', async () => {
    h.composeMock.mockResolvedValue({
      sections: [{ id: 'clients', status: 'warn', message: 'nothing is connected', hint: 'run: codemie proxy connect' }],
      nothingConnected: true,
    });
    const result = await new ProxyCheck().run();
    expect(result.success).toBe(true);
    expect(result.details.every((d) => d.status === 'info' || d.status === 'ok')).toBe(true);
  });

  it('never rejects: a thrown compose becomes an error detail', async () => {
    h.composeMock.mockRejectedValue(new Error('boom'));
    const result = await new ProxyCheck().run();
    expect(result.success).toBe(false);
    expect(result.details[0].status).toBe('error');
    expect(result.details[0].message).toContain('boom');
  });
});

// ────────────────────────────────────────────────────────────────────────────────────
describe('SelfUpdateCheck', () => {
  let root: string;
  let globalRoot: string;
  let versionRoot: string;

  async function writePkg(dir: string, bin: Record<string, string>, files: string[]): Promise<void> {
    await mkdir(path.join(dir, 'bin'), { recursive: true });
    await writeFile(path.join(dir, 'package.json'), JSON.stringify({ name: '@codemieai/code', bin }));
    for (const f of files) await writeFile(path.join(dir, f), '');
  }

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'doctor-selfupdate-'));
    globalRoot = path.join(root, 'global');
    versionRoot = path.join(root, 'version');
    h.readUpdateStateMock.mockResolvedValue(null);
    h.readLockHolderMock.mockResolvedValue(null);
    h.readActiveVersionMock.mockResolvedValue(null);
    h.versionPackageRootMock.mockReturnValue(versionRoot);
    h.installIdentityMock.mockReturnValue({ globalRoot, codeRoot: globalRoot, version: '0.17.0' });
    h.isNpmGlobalInstallMock.mockResolvedValue(true);
    h.isElevatedProcessMock.mockReturnValue(false);
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it('says that an elevated process does not update CodeMie, without failing the check', async () => {
    h.isElevatedProcessMock.mockReturnValue(true);

    const result = await new SelfUpdateCheck().run();

    expect(result.success).toBe(true);
    const info = result.details.find((d) => d.status === 'info');
    expect(info?.message).toMatch(/does not update itself/);
    expect(info?.hint).toContain('npm install -g @codemieai/code');
    expect(info?.hint).not.toContain('sudo');
  });

  it('says that an install other than a global npm one does not update itself, without failing the check', async () => {
    h.isNpmGlobalInstallMock.mockResolvedValue(false);

    const result = await new SelfUpdateCheck().run();

    expect(result.success).toBe(true);
    expect(result.details).toEqual([expect.objectContaining({ status: 'info', message: expect.stringMatching(/not a global npm install/) })]);
  });

  describe('when the active version is not the one that runs', () => {
    let previousHome: string | undefined;

    beforeEach(async () => {
      previousHome = process.env.CODEMIE_HOME;
      process.env.CODEMIE_HOME = root;
      await writePkg(globalRoot, {}, []);
      await mkdir(path.join(root, 'versions'));
      await writeFile(path.join(root, 'versions', 'active.json'), '{}');
      await utimes(path.join(root, 'versions', 'active.json'), 1000, 1000);
      h.readActiveVersionMock.mockResolvedValue({ schema: 1, version: '0.18.0', globalDir: globalRoot, installedOver: '0.17.0' });
    });

    afterEach(() => {
      if (previousHome === undefined) delete process.env.CODEMIE_HOME;
      else process.env.CODEMIE_HOME = previousHome;
    });

    const damaged = async (): Promise<boolean> =>
      (await new SelfUpdateCheck().run()).details.some((d) => d.status === 'warn' && /0\.18\.0 .*does not start/.test(d.message));

    it('warns that it does not start', async () => {
      expect(await damaged()).toBe(true);
    });

    it.each<[string, () => unknown]>([
      ['this process started before the update', () => writeFile(path.join(root, 'versions', 'active.json'), '{}')],
      ['a newer hand install won', () => h.installIdentityMock.mockReturnValue({ globalRoot, codeRoot: globalRoot, version: '0.19.0' })],
      ['the process is elevated', () => h.isElevatedProcessMock.mockReturnValue(true)],
      ['the pointer belongs to another install', async () => {
        await mkdir(path.join(root, 'other'));
        h.readActiveVersionMock.mockResolvedValue({ schema: 1, version: '0.18.0', globalDir: path.join(root, 'other'), installedOver: '0.17.0' });
      }],
    ])('says nothing when %s', async (_name, arrange) => {
      await arrange();
      expect(await damaged()).toBe(false);
    });
  });

  it('does not mention elevation for an install that never updates itself', async () => {
    h.isElevatedProcessMock.mockReturnValue(true);
    await mkdir(globalRoot, { recursive: true });
    await writeFile(path.join(globalRoot, 'codemie-connect.json'), '{}');
    expect((await new SelfUpdateCheck().run()).details.some((d) => d.status === 'info')).toBe(false);

    await rm(path.join(globalRoot, 'codemie-connect.json'));
    h.isNpmGlobalInstallMock.mockResolvedValue(false);
    expect((await new SelfUpdateCheck().run()).details.some((d) => /elevated/.test(d.message))).toBe(false);
  });

  it('warns with the target version and reason when an update failed', async () => {
    h.readUpdateStateMock.mockResolvedValue({
      target: '0.18.0', attempts: 2, startedAt: 1, lastReason: 'npm install exited with code 1',
    });

    const result = await new SelfUpdateCheck().run();

    expect(result.name).toBe('Self-update');
    expect(result.success).toBe(false);
    const warn = result.details.find((d) => d.status === 'warn');
    expect(warn?.message).toContain('0.18.0');
    expect(warn?.message).toContain('npm install exited with code 1');
  });

  it('does not warn about an attempt that is still running (live update lock)', async () => {
    h.readUpdateStateMock.mockResolvedValue({ target: '0.18.0', attempts: 1, startedAt: 1 });
    h.readLockHolderMock.mockResolvedValue({ pid: process.pid, token: 't', heartbeatAt: Date.now() });

    const result = await new SelfUpdateCheck().run();

    expect(result.success).toBe(true);
    expect(result.details.some((d) => d.status === 'warn')).toBe(false);
  });

  it('warns with the target and attempt when an attempt was interrupted (no reason, no live lock)', async () => {
    h.readUpdateStateMock.mockResolvedValue({ target: '0.18.0', attempts: 2, startedAt: 1 });

    const result = await new SelfUpdateCheck().run();

    expect(result.success).toBe(false);
    const warn = result.details.find((d) => d.status === 'warn');
    expect(warn?.message).toContain('0.18.0');
    expect(warn?.message).toContain('interrupted');
    expect(warn?.message).toContain('attempt 2');
  });

  it('warns with the npm reinstall hint when the active version ships a command with no global shim', async () => {
    await writePkg(globalRoot, { codemie: 'bin/codemie.js' }, ['bin/codemie.js']);
    await writePkg(versionRoot, { codemie: 'bin/codemie.js', 'codemie-new': 'bin/codemie-new.js' }, []);
    h.readActiveVersionMock.mockResolvedValue({ schema: 1, version: '0.18.0', globalDir: globalRoot, installedOver: '0.17.0' });

    const result = await new SelfUpdateCheck().run();

    expect(result.success).toBe(false);
    const warn = result.details.find((d) => d.status === 'warn');
    expect(warn?.message).toContain('codemie-new');
    expect(warn?.message).not.toContain('codemie,');
    expect(warn?.hint).toBe('npm install -g @codemieai/code');
  });

  it('warns when the global bin map names the command but the mapped file is missing', async () => {
    await writePkg(globalRoot, { codemie: 'bin/codemie.js', 'codemie-code': 'bin/agent-executor.js' }, ['bin/codemie.js']);
    await writePkg(versionRoot, { codemie: 'bin/codemie.js', 'codemie-code': 'bin/agent-executor.js' }, []);
    h.readActiveVersionMock.mockResolvedValue({ schema: 1, version: '0.18.0', globalDir: globalRoot, installedOver: '0.17.0' });

    const result = await new SelfUpdateCheck().run();

    expect(result.success).toBe(false);
    expect(result.details.find((d) => d.status === 'warn')?.message).toContain('codemie-code');
  });

  it('passes with no failed update and no missing shim', async () => {
    await writePkg(globalRoot, { codemie: 'bin/codemie.js', 'codemie-code': 'bin/agent-executor.js' }, ['bin/codemie.js', 'bin/agent-executor.js']);
    await writePkg(versionRoot, { codemie: 'bin/codemie.js', 'codemie-code': 'bin/agent-executor.js' }, []);
    h.readActiveVersionMock.mockResolvedValue({ schema: 1, version: '0.18.0', globalDir: globalRoot, installedOver: '0.17.0' });

    const result = await new SelfUpdateCheck().run();

    expect(result.success).toBe(true);
    expect(result.details.every((d) => d.status === 'ok' || d.status === 'info')).toBe(true);
  });

  it('passes when there is no state and no active version', async () => {
    const result = await new SelfUpdateCheck().run();

    expect(result.success).toBe(true);
    expect(result.details.every((d) => d.status === 'ok' || d.status === 'info')).toBe(true);
  });
});
