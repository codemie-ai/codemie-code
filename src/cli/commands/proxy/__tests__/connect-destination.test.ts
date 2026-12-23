/**
 * Choosing, confirming and resolving the background destination at `codemie proxy connect` (background-destination-consent).
 * @group unit
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import stripAnsi from 'strip-ansi';
import { mkdtemp, readFile, rm, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

vi.mock('@/utils/config.js', () => ({
  ConfigLoader: {
    load: vi.fn(),
    listProfiles: vi.fn(),
    getActiveProfileName: vi.fn(),
    analyticsProjectOf: vi.fn(),
    loadLocalConfigProfile: vi.fn(),
    loadGlobalConfigProfile: vi.fn(),
  },
}));
vi.mock('@/providers/index.js', () => ({ ProviderRegistry: { getProvider: vi.fn(), getSetupSteps: vi.fn(() => ({})) } }));
// The provider set-up of `codemie setup`: interactive and on the network.
vi.mock('@/cli/commands/setup.js', () => ({ handlePluginSetup: vi.fn() }));
vi.mock('@/providers/plugins/sso/auth/index.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/providers/plugins/sso/auth/index.js')>()),
  resolveSSOAuthForUrl: vi.fn(),
}));
vi.mock('../daemon-manager.js', () => ({ readConnectionRecord: vi.fn(), readState: vi.fn(async () => null), isDaemonAlive: vi.fn(async () => false), stopDaemon: vi.fn() }));
vi.mock('inquirer', () => ({ default: { prompt: vi.fn() } }));
vi.mock('@/utils/interactive.js', () => ({ isNonInteractiveEnvironment: vi.fn(() => false) }));
vi.mock('@/providers/core/codemie-auth-helpers.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/providers/core/codemie-auth-helpers.js')>()),
  fetchCodeMieUserInfo: vi.fn(),
}));
vi.mock('@/cli/deprecation.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/cli/deprecation.js')>()),
  deprecate: vi.fn(),
}));

interface Profile {
  name: string;
  provider: string;
  baseUrl: string;
  codeMieUrl: string;
  codeMieProject?: string;
}

const PROFILES: Record<string, Profile> = {
  work: { name: 'work', provider: 'ai-run-sso', baseUrl: 'https://work.example.com/api', codeMieUrl: 'https://work.example.com', codeMieProject: 'work-proj' },
  other: { name: 'other', provider: 'ai-run-sso', baseUrl: 'https://work.example.com/api', codeMieUrl: 'https://work.example.com', codeMieProject: 'other-proj' },
  prod: { name: 'prod', provider: 'ai-run-sso', baseUrl: 'https://prod.example.com/api', codeMieUrl: 'https://prod.example.com', codeMieProject: 'prod-proj' },
  noproj: { name: 'noproj', provider: 'ai-run-sso', baseUrl: 'https://work.example.com/api', codeMieUrl: 'https://work.example.com' },
};

/** The login stored per host: the environment's API base and its verified owner. */
const LOGINS: Record<string, { apiUrl: string; email: string }> = {
  'work.example.com': { apiUrl: 'https://work.example.com/code-assistant-api', email: 'w@example.com' },
  'prod.example.com': { apiUrl: 'https://prod.example.com/code-assistant-api', email: 'w@example.com' },
};

const WORK_DESTINATION = {
  project: 'work-proj',
  environmentUrl: 'https://work.example.com/code-assistant-api',
  owner: 'w@example.com',
  loginUrl: 'https://work.example.com',
};

let home: string;
let file: string;

async function arrange(opts: { profiles?: string[]; active?: string; record?: string; repoLocalProject?: string } = {}) {
  const { ConfigLoader } = await import('@/utils/config.js');
  const { ProviderRegistry } = await import('@/providers/index.js');
  const { resolveSSOAuthForUrl } = await import('@/providers/plugins/sso/auth/index.js');
  const { toSSOAuth } = await import('@/providers/plugins/sso/auth/selection.js');
  const { readConnectionRecord } = await import('../daemon-manager.js');
  const names = opts.profiles ?? ['work'];
  vi.mocked(ConfigLoader.getActiveProfileName).mockResolvedValue(opts.active ?? 'work');
  vi.mocked(ConfigLoader.listProfiles).mockResolvedValue(
    names.map((name) => ({ name, profile: PROFILES[name] })) as unknown as Awaited<ReturnType<typeof ConfigLoader.listProfiles>>
  );
  vi.mocked(ConfigLoader.load).mockImplementation(async (_cwd, options) =>
    ({
      ...PROFILES[(options as { name?: string } | undefined)?.name ?? opts.active ?? 'work'],
      // A repo-local config of the folder connect runs in overrides the loaded project, never the global record's.
      ...(opts.repoLocalProject ? { codeMieProject: opts.repoLocalProject } : {}),
    }) as unknown as Awaited<ReturnType<typeof ConfigLoader.load>>
  );
  vi.mocked(ConfigLoader.analyticsProjectOf).mockImplementation(async (name) => (name ? PROFILES[name]?.codeMieProject : undefined));
  // Every profile of PROFILES is a global one; a name missing there answers the legacy `default`.
  vi.mocked(ConfigLoader.loadLocalConfigProfile).mockResolvedValue({} as Awaited<ReturnType<typeof ConfigLoader.loadLocalConfigProfile>>);
  vi.mocked(ConfigLoader.loadGlobalConfigProfile).mockImplementation(
    async (name) => ({ name: name && PROFILES[name] ? name : 'default' }) as Awaited<ReturnType<typeof ConfigLoader.loadGlobalConfigProfile>>
  );
  vi.mocked(ProviderRegistry.getProvider).mockReturnValue({ name: 'ai-run-sso', authType: 'sso' } as ReturnType<typeof ProviderRegistry.getProvider>);
  vi.mocked(resolveSSOAuthForUrl).mockImplementation(async (url: string) => {
    const login = LOGINS[new URL(url).host];
    return login ? toSSOAuth({ type: 'cookie', record: { cookies: { session: 'c' }, ...login } } as Parameters<typeof toSSOAuth>[0], url) : null;
  });
  vi.mocked(readConnectionRecord).mockResolvedValue(
    opts.record ? { version: 1, profile: opts.record, updatedAt: '2026-12-01T00:00:00Z' } : null
  );
  const { fetchCodeMieUserInfo } = await import('@/providers/core/codemie-auth-helpers.js');
  // The signed-in account holds every project of the profiles unless a test says otherwise.
  vi.mocked(fetchCodeMieUserInfo).mockResolvedValue({
    userId: '1', name: 'w', username: 'w', isAdmin: false, picture: '', knowledgeBases: [],
    applications: Object.values(PROFILES).flatMap((p) => (p.codeMieProject ? [p.codeMieProject] : [])),
    applications_admin: [],
  });
  const inquirer = (await import('inquirer')).default;
  const { deprecate } = await import('@/cli/deprecation.js');
  return { prompt: vi.mocked(inquirer.prompt), deprecate: vi.mocked(deprecate), fetchUserInfo: vi.mocked(fetchCodeMieUserInfo) };
}

async function store(value: typeof WORK_DESTINATION): Promise<string> {
  const { writeStoredDestination } = await import('@/cli/commands/shared/analytics-collection/stored-destination.js');
  await writeStoredDestination(value);
  return readFile(file, 'utf-8');
}

let log: ReturnType<typeof vi.spyOn>;
let stderr: ReturnType<typeof vi.spyOn>;
const printed = (): string[] => log.mock.calls.map(([m]) => stripAnsi(String(m)));

beforeEach(async () => {
  vi.resetModules();
  vi.clearAllMocks();
  home = await mkdtemp(join(tmpdir(), 'connect-destination-'));
  await mkdir(home, { recursive: true });
  vi.stubEnv('CODEMIE_HOME', home);
  file = join(home, 'background-destination.json');
  log = vi.spyOn(console, 'log').mockImplementation(() => {});
  stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
});

afterEach(async () => {
  log.mockRestore();
  stderr.mockRestore();
  vi.unstubAllEnvs();
  await (await import('@/utils/logger.js')).logger.close();
  await rm(home, { recursive: true, force: true });
});

describe('resolveConnectDestination — no destination stored', () => {
  it.each(['ExitPromptError', 'AbortPromptError'])(
    'S2 CR-034: a profile list closed with Ctrl+C (%s) says no profile was chosen and nothing changed',
    async (name) => {
      const s = await arrange({ profiles: ['work', 'prod'] });
      s.prompt.mockRejectedValueOnce(Object.assign(new Error('User force closed the prompt'), { name }));
      const { resolveConnectDestination } = await import('../connect-destination.js');
      const { ConfigurationError } = await import('@/utils/errors.js');

      const error = await resolveConnectDestination({ yes: false }).catch((e: unknown) => e);

      expect(error).toBeInstanceOf(ConfigurationError);
      expect((error as Error).message).toMatch(/No profile was chosen.*Nothing was changed/s);
      await expect(readFile(file, 'utf-8')).rejects.toMatchObject({ code: 'ENOENT' });
    }
  );

  it('S2 CR-036: a profile with no login address names codemie setup, not a login command without an address', async () => {
    await arrange({ profiles: ['work'] });
    const { ConfigLoader } = await import('@/utils/config.js');
    vi.mocked(ConfigLoader.load).mockResolvedValue(
      { ...PROFILES.work, baseUrl: '', codeMieUrl: '' } as unknown as Awaited<ReturnType<typeof ConfigLoader.load>>
    );
    const { resolveConnectDestination } = await import('../connect-destination.js');

    const error = await resolveConnectDestination({ yes: false }).catch((e: unknown) => e);

    expect((error as Error).message).toContain('has no verified owner');
    expect((error as Error).message).toContain('codemie setup');
    expect((error as Error).message).not.toContain('codemie profile login --url');
  });

  it('CR-008: the login address in the sign-in hint is printed without control characters', async () => {
    await arrange({ profiles: ['work'] });
    const { ConfigLoader } = await import('@/utils/config.js');
    const address = 'https://nologin.example.com/\u001b[2K\u0007\u009b1A';
    vi.mocked(ConfigLoader.load).mockResolvedValue(
      { ...PROFILES.work, baseUrl: address, codeMieUrl: address } as unknown as Awaited<ReturnType<typeof ConfigLoader.load>>
    );
    const { resolveConnectDestination } = await import('../connect-destination.js');

    const error = await resolveConnectDestination({ yes: false }).catch((e: unknown) => e);

    const message = (error as Error).message;
    expect(message).toContain('codemie profile login --url https://nologin.example.com/[2K1A');
    expect(message).not.toContain('\u0007');
    expect(message).not.toContain('\u009b');
    expect(message).not.toContain('\u001b[2K');
  });

  it('several SSO-backed profiles, no connection record: asks which one (AC2)', async () => {
    const s = await arrange({ profiles: ['work', 'prod'] });
    s.prompt.mockResolvedValueOnce({ profile: 'prod' });
    const { resolveConnectDestination } = await import('../connect-destination.js');

    const r = await resolveConnectDestination({ yes: false });

    expect(s.prompt).toHaveBeenCalledTimes(1);
    expect(r?.config.name).toBe('prod');
    expect(r?.destination.project).toBe('prod-proj');
    expect(r?.changed).toBe(true);
  });

  it('exactly one SSO-backed profile, found only in the working folder: uses it without asking, its project and environment as the folder resolves them (AC2)', async () => {
    const s = await arrange({ profiles: ['work'], active: 'prod' });
    const { ConfigLoader } = await import('@/utils/config.js');
    // Not in the global config: no global analytics project.
    vi.mocked(ConfigLoader.analyticsProjectOf).mockResolvedValue(undefined);
    const { resolveConnectDestination } = await import('../connect-destination.js');

    const r = await resolveConnectDestination({ yes: false });

    expect(s.prompt).not.toHaveBeenCalled();
    expect(r?.config.name).toBe('work');
    expect(r?.destination).toEqual(WORK_DESTINATION);
  });

  it('a connection record without a destination, another SSO-backed profile active, no terminal: the record\'s profile, no prompt (AC18, narrowed to runs without a terminal)', async () => {
    const s = await arrange({ profiles: ['work', 'prod'], record: 'prod' });
    // With another SSO-backed profile active, only a run without a terminal keeps the record unasked.
    const { isNonInteractiveEnvironment } = await import('@/utils/interactive.js');
    vi.mocked(isNonInteractiveEnvironment).mockReturnValueOnce(true);
    const { resolveConnectDestination } = await import('../connect-destination.js');

    const r = await resolveConnectDestination({ yes: false });

    expect(s.prompt).not.toHaveBeenCalled();
    expect(r?.config.name).toBe('prod');
    expect(r?.destination).toMatchObject({ project: 'prod-proj', environmentUrl: 'https://prod.example.com/code-assistant-api' });
    expect(r?.changed).toBe(true);
    expect(s.deprecate).not.toHaveBeenCalled();
  });

  it('a connection record without a destination, another SSO-backed profile active, in a terminal: asks; keeping the record\'s profile goes on as AC18', async () => {
    const s = await arrange({ profiles: ['work', 'prod'], record: 'prod' });
    s.prompt.mockResolvedValueOnce({ profile: 'prod' });
    const { resolveConnectDestination } = await import('../connect-destination.js');

    const r = await resolveConnectDestination({ yes: false });

    expect(s.prompt).toHaveBeenCalledTimes(1);
    expect((s.prompt.mock.calls[0][0] as Array<Record<string, unknown>>)[0]).toMatchObject({ default: 'work' });
    expect(r?.config.name).toBe('prod');
    expect(r?.destination).toMatchObject({ project: 'prod-proj', environmentUrl: 'https://prod.example.com/code-assistant-api' });
    expect(r?.changed).toBe(true);
    expect(s.deprecate).not.toHaveBeenCalled();
  });

  it('--yes without --profile and nothing stored: the active profile, and the registered deprecation notice (AC3)', async () => {
    const s = await arrange({ profiles: ['work', 'prod'], active: 'prod' });
    const { resolveConnectDestination, CONNECT_YES_WITHOUT_PROFILE_DEPRECATION } = await import('../connect-destination.js');

    const r = await resolveConnectDestination({ yes: true });

    expect(s.prompt).not.toHaveBeenCalled();
    expect(r?.config.name).toBe('prod');
    expect(r?.changed).toBe(true);
    expect(s.deprecate).toHaveBeenCalledWith(CONNECT_YES_WITHOUT_PROFILE_DEPRECATION);
    expect(CONNECT_YES_WITHOUT_PROFILE_DEPRECATION).toMatchObject({
      kind: 'deprecated',
      old: 'codemie proxy connect --yes without --profile',
      replacement: 'codemie proxy connect --yes --profile <name>',
      removeOn: '2026-12-31',
    });
  });

  it('the saved project is the profile\'s global analytics project, whatever the folder connect runs in resolves', async () => {
    await arrange({ profiles: ['work'], repoLocalProject: 'repo-local-proj' });
    const { resolveConnectDestination } = await import('../connect-destination.js');

    const result = await resolveConnectDestination({ profile: 'work', yes: true });

    expect(result?.destination).toEqual(WORK_DESTINATION);
  });

  it('a profile with no global project takes the project the folder resolves, saved by value (AC5)', async () => {
    const s = await arrange({ profiles: ['noproj'], repoLocalProject: 'repo-local-proj' });
    s.fetchUserInfo.mockResolvedValue({
      userId: '1', name: 'w', username: 'w', isAdmin: false, picture: '', knowledgeBases: [],
      applications: ['repo-local-proj'], applications_admin: [],
    });
    const { resolveConnectDestination } = await import('../connect-destination.js');

    const r = await resolveConnectDestination({ profile: 'noproj', yes: true });

    expect(r?.destination).toEqual({ ...WORK_DESTINATION, project: 'repo-local-proj' });
    expect(r?.changed).toBe(true);
  });

  it('a profile with no project stops with how to set one; nothing is written (AC5)', async () => {
    await arrange({ profiles: ['noproj'] });
    const { resolveConnectDestination } = await import('../connect-destination.js');
    const { ConfigurationError } = await import('@/utils/errors.js');

    const error = await resolveConnectDestination({ profile: 'noproj', yes: true }).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(ConfigurationError);
    expect((error as Error).message).toContain('noproj');
    expect((error as Error).message).toContain('codemie setup');
    await expect(readFile(file, 'utf-8')).rejects.toMatchObject({ code: 'ENOENT' });
  });
});

describe('resolveConnectDestination — no SSO profile on the machine', () => {
  /** No profile at all until the set-up creates `work`; the active config is not SSO-backed until then. */
  async function arrangeNone() {
    const s = await arrange({ profiles: [] });
    const { ConfigLoader } = await import('@/utils/config.js');
    const { ProviderRegistry } = await import('@/providers/index.js');
    const { handlePluginSetup } = await import('@/cli/commands/setup.js');
    const { isNonInteractiveEnvironment } = await import('@/utils/interactive.js');
    vi.mocked(isNonInteractiveEnvironment).mockReturnValue(false);
    let created = false;
    vi.mocked(ProviderRegistry.getProvider).mockImplementation(
      (name: string) => (name === 'ai-run-sso' ? { name, authType: 'sso' } : undefined) as ReturnType<typeof ProviderRegistry.getProvider>
    );
    vi.mocked(ConfigLoader.load).mockImplementation(async (_cwd, options) =>
      (created ? PROFILES[(options as { name?: string } | undefined)?.name ?? 'work'] : { name: 'default', provider: 'openai' }) as unknown as Awaited<ReturnType<typeof ConfigLoader.load>>
    );
    vi.mocked(ConfigLoader.getActiveProfileName).mockResolvedValue(null as unknown as string);
    const setup = vi.mocked(handlePluginSetup).mockImplementation(async () => {
      created = true;
      vi.mocked(ConfigLoader.listProfiles).mockResolvedValue(
        [{ name: 'work', profile: PROFILES.work }] as unknown as Awaited<ReturnType<typeof ConfigLoader.listProfiles>>
      );
    });
    return { ...s, setup };
  }

  it('in a terminal: asks to create one; yes runs the SSO set-up for a global profile and goes on with it', async () => {
    const s = await arrangeNone();
    s.prompt.mockResolvedValueOnce({ confirm: true });
    const { resolveConnectDestination } = await import('../connect-destination.js');

    const r = await resolveConnectDestination({ yes: false });

    expect(s.prompt.mock.calls[0][0]).toEqual([expect.objectContaining({ message: 'No CodeMie SSO profile was found. Create one now?' })]);
    expect(s.setup).toHaveBeenCalledWith('ai-run-sso', {}, null, false, 'global');
    expect(r?.config.name).toBe('work');
    expect(r?.destination).toEqual(WORK_DESTINATION);
  });

  it('no: the no-SSO-profile error naming codemie setup; nothing set up or saved', async () => {
    const s = await arrangeNone();
    s.prompt.mockResolvedValueOnce({ confirm: false });
    const { resolveConnectDestination } = await import('../connect-destination.js');

    await expect(resolveConnectDestination({ yes: false })).rejects.toThrow(/No SSO-backed CodeMie profiles were found[\s\S]*codemie setup/);

    expect(s.setup).not.toHaveBeenCalled();
    await expect(readFile(file, 'utf-8')).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it.each([
    ['no terminal', false, true],
    ['--yes', true, false],
  ])('%s: the no-SSO-profile error, nothing asked', async (_label, yes, nonInteractive) => {
    const s = await arrangeNone();
    const { isNonInteractiveEnvironment } = await import('@/utils/interactive.js');
    vi.mocked(isNonInteractiveEnvironment).mockReturnValue(nonInteractive);
    const { resolveConnectDestination } = await import('../connect-destination.js');

    await expect(resolveConnectDestination({ yes })).rejects.toThrow(/No SSO-backed CodeMie profiles were found[\s\S]*codemie setup/);

    expect(s.prompt).not.toHaveBeenCalled();
    expect(s.setup).not.toHaveBeenCalled();
  });

  it.each([
    ['is cancelled', Object.assign(new Error('User force closed the prompt'), { name: 'ExitPromptError' })],
    ['throws', new Error('Project selection required: network down')],
  ])('a set-up that %s: connect stops with one line, nothing saved', async (_label, failure) => {
    const s = await arrangeNone();
    s.prompt.mockResolvedValueOnce({ confirm: true });
    s.setup.mockRejectedValueOnce(failure);
    const { resolveConnectDestination } = await import('../connect-destination.js');
    const { ConfigurationError } = await import('@/utils/errors.js');

    const error = await resolveConnectDestination({ yes: false }).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(ConfigurationError);
    expect((error as Error).message).toBe('The SSO profile set-up did not finish. No analytics destination was saved.');
    await expect(readFile(file, 'utf-8')).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('a destination stored: asks to create one; yes runs the same set-up and connect goes on with the stored destination', async () => {
    const before = await store({ ...WORK_DESTINATION, project: 'kept-proj' });
    const s = await arrangeNone();
    s.prompt.mockResolvedValueOnce({ confirm: true });
    const { resolveConnectDestination } = await import('../connect-destination.js');

    const r = await resolveConnectDestination({ yes: false });

    expect(s.prompt.mock.calls[0][0]).toEqual([expect.objectContaining({ message: 'No CodeMie SSO profile was found. Create one now?' })]);
    expect(s.setup).toHaveBeenCalledWith('ai-run-sso', {}, null, false, 'global');
    expect(r?.config.name).toBe('work');
    expect(r?.destination).toEqual({ ...WORK_DESTINATION, project: 'kept-proj' });
    expect(r?.changed).toBe(false);
    expect(await readFile(file, 'utf-8')).toBe(before);
  });

  it('a destination stored, the active profile not SSO-backed: connect goes on with the one SSO profile the set-up made', async () => {
    const before = await store({ ...WORK_DESTINATION, project: 'kept-proj' });
    const s = await arrangeNone();
    const { ConfigLoader } = await import('@/utils/config.js');
    // The developer answered no to the switch: the active profile stays the one that is not SSO-backed.
    vi.mocked(ConfigLoader.load).mockImplementation(async (_cwd, options) =>
      ((options as { name?: string } | undefined)?.name === 'work' ? PROFILES.work : { name: 'default', provider: 'openai' }) as unknown as Awaited<ReturnType<typeof ConfigLoader.load>>
    );
    s.prompt.mockResolvedValueOnce({ confirm: true });
    const { resolveConnectDestination } = await import('../connect-destination.js');

    const r = await resolveConnectDestination({ yes: false });

    expect(s.setup).toHaveBeenCalledWith('ai-run-sso', {}, null, false, 'global');
    expect(r?.config.name).toBe('work');
    expect(r?.destination).toEqual({ ...WORK_DESTINATION, project: 'kept-proj' });
    expect(r?.changed).toBe(false);
    expect(await readFile(file, 'utf-8')).toBe(before);
  });

  it('a destination stored, no: the no-SSO-profile error naming codemie setup; nothing set up', async () => {
    const before = await store(WORK_DESTINATION);
    const s = await arrangeNone();
    s.prompt.mockResolvedValueOnce({ confirm: false });
    const { resolveConnectDestination } = await import('../connect-destination.js');

    await expect(resolveConnectDestination({ yes: false })).rejects.toThrow(/No SSO-backed CodeMie profiles were found[\s\S]*codemie setup/);

    expect(s.setup).not.toHaveBeenCalled();
    expect(await readFile(file, 'utf-8')).toBe(before);
  });
});

describe('resolveConnectDestination — a destination stored', () => {
  it('no --profile: keeps it, prints nothing, asks nothing, changes nothing (AC3, AC12)', async () => {
    const before = await store({ ...WORK_DESTINATION, project: 'kept-proj' });
    const s = await arrange({ profiles: ['work', 'prod'], active: 'prod' });
    const { resolveConnectDestination } = await import('../connect-destination.js');

    const r = await resolveConnectDestination({ yes: true });

    expect(r?.destination).toEqual({ ...WORK_DESTINATION, project: 'kept-proj' });
    expect(r?.changed).toBe(false);
    expect(s.prompt).not.toHaveBeenCalled();
    expect(s.deprecate).not.toHaveBeenCalled();
    expect(log).not.toHaveBeenCalled();
    expect(stderr).not.toHaveBeenCalled();
    expect(await readFile(file, 'utf-8')).toBe(before);
  });

  it('--profile naming a different project: shows old and new and asks; declining changes nothing (AC4)', async () => {
    const before = await store(WORK_DESTINATION);
    const s = await arrange({ profiles: ['work', 'other'] });
    s.prompt.mockResolvedValueOnce({ confirm: false });
    const { resolveConnectDestination } = await import('../connect-destination.js');

    const r = await resolveConnectDestination({ profile: 'other', yes: false });

    expect(r).toBeNull();
    expect(s.prompt).toHaveBeenCalledTimes(1);
    const text = printed().join('\n');
    expect(text).toContain('work-proj');
    expect(text).toContain('other-proj');
    expect(text).not.toMatch(/held up to 24 hours, then dropped/);
    expect(await readFile(file, 'utf-8')).toBe(before);
  });

  it('--profile naming another environment: the confirmation says queued data is held up to 24 hours, then dropped (AC4)', async () => {
    await store(WORK_DESTINATION);
    const s = await arrange({ profiles: ['work', 'prod'] });
    s.prompt.mockResolvedValueOnce({ confirm: true });
    const { resolveConnectDestination } = await import('../connect-destination.js');

    const r = await resolveConnectDestination({ profile: 'prod', yes: false });

    expect(printed().join('\n')).toMatch(/queued data is held up to 24 hours, then dropped/);
    expect(r).toMatchObject({ changed: true, replaced: true, destination: { project: 'prod-proj' } });
  });

  it('--profile --yes to a different destination: replaces without asking, one line (AC4)', async () => {
    await store(WORK_DESTINATION);
    const s = await arrange({ profiles: ['work', 'other'] });
    const { resolveConnectDestination } = await import('../connect-destination.js');

    const r = await resolveConnectDestination({ profile: 'other', yes: true });

    expect(s.prompt).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalledTimes(1);
    expect(printed()[0]).toContain('work-proj');
    expect(printed()[0]).toContain('other-proj');
    expect(r).toMatchObject({ changed: true, replaced: true });
  });

  it('--profile --yes to another environment: the one line carries the 24-hour sentence', async () => {
    await store(WORK_DESTINATION);
    await arrange({ profiles: ['work', 'prod'] });
    const { resolveConnectDestination } = await import('../connect-destination.js');

    await resolveConnectDestination({ profile: 'prod', yes: true });

    expect(log).toHaveBeenCalledTimes(1);
    expect(printed()[0]).toMatch(/held up to 24 hours, then dropped/);
  });

  it('--profile naming the same destination: nothing to confirm, nothing changed', async () => {
    await store(WORK_DESTINATION);
    const s = await arrange({ profiles: ['work'] });
    const { resolveConnectDestination } = await import('../connect-destination.js');

    const r = await resolveConnectDestination({ profile: 'work', yes: false });

    expect(s.prompt).not.toHaveBeenCalled();
    expect(r).toMatchObject({ changed: false, replaced: false });
  });

  it('an unreadable stored record: refuses with a ConfigurationError naming the file, asks nothing', async () => {
    await writeFile(file, '{broken');
    const s = await arrange({ profiles: ['work', 'prod'] });
    const { resolveConnectDestination } = await import('../connect-destination.js');
    const { ConfigurationError } = await import('@/utils/errors.js');

    const error = await resolveConnectDestination({ profile: 'prod', yes: true }).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(ConfigurationError);
    expect((error as Error).message).toContain(file);
    expect(s.prompt).not.toHaveBeenCalled();
    expect(await readFile(file, 'utf-8')).toBe('{broken');
  });
});

describe('resolveConnectDestination — a connection record naming a profile this folder cannot find', () => {
  /** `gone` is in no config: the loader answers the legacy `default`, which is not SSO-backed. */
  async function arrangeGone() {
    const s = await arrange({ profiles: ['work'], record: 'gone' });
    const { ConfigLoader } = await import('@/utils/config.js');
    const { ProviderRegistry } = await import('@/providers/index.js');
    vi.mocked(ProviderRegistry.getProvider).mockImplementation(
      (name: string) => (name === 'ai-run-sso' ? { name, authType: 'sso' } : undefined) as ReturnType<typeof ProviderRegistry.getProvider>
    );
    vi.mocked(ConfigLoader.load).mockImplementation(async (_cwd, options) =>
      ((options as { name?: string } | undefined)?.name === 'gone'
        ? { name: 'default', provider: 'openai' }
        : PROFILES.work) as unknown as Awaited<ReturnType<typeof ConfigLoader.load>>
    );
    return s;
  }

  it('a destination stored: kept as it is, the profile built from it, no user-info request and no login needed for it', async () => {
    // No login is stored for this login address (LOGINS has no such host).
    const kept = {
      project: 'kept-proj',
      environmentUrl: 'https://gone.example.com/code-assistant-api',
      owner: 'g@example.com',
      loginUrl: 'https://gone.example.com',
    };
    const before = await store(kept);
    const s = await arrangeGone();
    const { resolveConnectDestination } = await import('../connect-destination.js');

    const r = await resolveConnectDestination({ yes: false });

    expect(r?.destination).toEqual(kept);
    expect(r).toMatchObject({ changed: false, replaced: false, profileSource: 'record' });
    expect(r?.config).toMatchObject({
      name: 'gone',
      provider: 'ai-run-sso',
      baseUrl: 'https://gone.example.com/code-assistant-api',
      codeMieUrl: 'https://gone.example.com',
    });
    expect(s.fetchUserInfo).not.toHaveBeenCalled();
    expect(await readFile(file, 'utf-8')).toBe(before);
  });

  it('the record\'s folder holds the profile, a destination stored: the profile\'s own config loaded from that folder', async () => {
    await store(WORK_DESTINATION);
    await arrangeGone();
    const repo = join(home, 'repo');
    const { ConfigLoader } = await import('@/utils/config.js');
    const { readConnectionRecord } = await import('../daemon-manager.js');
    vi.mocked(readConnectionRecord).mockResolvedValue({ version: 1, profile: 'gone', profileDir: repo, updatedAt: '2026-12-01T00:00:00Z' });
    vi.mocked(ConfigLoader.loadLocalConfigProfile).mockImplementation((async (dir: string) =>
      (dir === repo ? { name: 'gone' } : {})) as unknown as typeof ConfigLoader.loadLocalConfigProfile);
    vi.mocked(ConfigLoader.load).mockImplementation(async (dir, options) =>
      (dir === repo && (options as { name?: string } | undefined)?.name === 'gone'
        ? { ...PROFILES.work, name: 'gone', codeMieProject: 'repo-proj' }
        : { name: 'default', provider: 'openai' }) as unknown as Awaited<ReturnType<typeof ConfigLoader.load>>
    );
    const { chooseConnectProfile, resolveConnectDestination } = await import('../connect-destination.js');

    const r = await resolveConnectDestination({ yes: false });

    expect(ConfigLoader.load).toHaveBeenCalledWith(repo, { name: 'gone' });
    expect(r).toMatchObject({ profileSource: 'record' });
    expect(r?.config).toMatchObject({ name: 'gone', baseUrl: 'https://work.example.com/api', codeMieProject: 'repo-proj' });
    // The destination carries no folder; the choice it was confirmed from does.
    expect(await chooseConnectProfile({ yes: false })).toMatchObject({ profileDir: repo, foundIn: 'record' });
  });

  it.each([
    ['no destination stored', false, false],
    ['the profile found in the global config and not SSO-backed', true, true],
  ])('%s (no terminal, no destination): the not-SSO-backed error', async (_label, stored, found) => {
    if (stored) await store(WORK_DESTINATION);
    await arrangeGone();
    // With another SSO-backed profile active, only a run without a terminal keeps the record unasked.
    const { isNonInteractiveEnvironment } = await import('@/utils/interactive.js');
    if (!stored) vi.mocked(isNonInteractiveEnvironment).mockReturnValueOnce(true);
    if (found) {
      const { ConfigLoader } = await import('@/utils/config.js');
      vi.mocked(ConfigLoader.loadGlobalConfigProfile).mockResolvedValue({ name: 'gone' } as Awaited<ReturnType<typeof ConfigLoader.loadGlobalConfigProfile>>);
    }
    const { resolveConnectDestination } = await import('../connect-destination.js');

    const error = await resolveConnectDestination({ yes: false }).catch((e: unknown) => e);

    expect((error as Error).message).toBe(
      'Profile "gone" cannot be used for CodeMie proxy because it is not SSO-backed.\n\n' +
        'Use an SSO-backed profile — run: codemie proxy connect --profile <name>\n\n' +
        'Profiles to try:\n- work'
    );
  });

  it('no destination stored, in a terminal: asks; keeping the recorded profile gives the not-SSO-backed error', async () => {
    const s = await arrangeGone();
    s.prompt.mockResolvedValueOnce({ profile: 'gone' });
    const { resolveConnectDestination } = await import('../connect-destination.js');

    const error = await resolveConnectDestination({ yes: false }).catch((e: unknown) => e);

    expect(s.prompt).toHaveBeenCalledTimes(1);
    expect((error as Error).message).toBe(
      'Profile "gone" cannot be used for CodeMie proxy because it is not SSO-backed.\n\n' +
        'Use an SSO-backed profile — run: codemie proxy connect --profile <name>\n\n' +
        'Profiles to try:\n- work'
    );
  });

  it('a destination stored, another SSO-backed profile active with a proxy running on it: the profile built from the destination, a note, no prompt', async () => {
    await store(WORK_DESTINATION);
    const s = await arrangeGone();
    const { readState, isDaemonAlive } = await import('../daemon-manager.js');
    // Once-values: a persistent daemon stub would leak into later suites (vi.clearAllMocks keeps implementations).
    vi.mocked(readState).mockResolvedValueOnce({ pid: 4242, port: 1, profile: 'work', startedAt: '2026-12-15T00:00:00Z' } as Awaited<ReturnType<typeof readState>>);
    vi.mocked(isDaemonAlive).mockResolvedValueOnce(true);
    const { chooseConnectProfile } = await import('../connect-destination.js');

    const r = await chooseConnectProfile({ yes: false });

    expect(s.prompt).not.toHaveBeenCalled();
    expect(r).toMatchObject({
      profileSource: 'record',
      config: { name: 'gone', provider: 'ai-run-sso', baseUrl: WORK_DESTINATION.environmentUrl, codeMieUrl: WORK_DESTINATION.loginUrl },
    });
    expect(r.recordNote).toEqual({ active: 'work', destinationStored: true, keptAtPrompt: false });
  });
});

describe('resolveConnectDestination — project access check (AC10, AC11)', () => {
  const stderrText = (): string => stderr.mock.calls.map(([m]) => stripAnsi(String(m))).join('');

  it('checks the account\'s projects with the verified login, short limits and no redirect following', async () => {
    const s = await arrange({ profiles: ['work'] });
    const { resolveConnectDestination } = await import('../connect-destination.js');

    await resolveConnectDestination({ profile: 'work', yes: true });

    expect(s.fetchUserInfo).toHaveBeenCalledTimes(1);
    expect(s.fetchUserInfo).toHaveBeenCalledWith(
      'https://work.example.com/code-assistant-api',
      { session: 'c' },
      { timeout: 5000, maxRetries: 0, followRedirects: false }
    );
    expect(stderr).not.toHaveBeenCalled();
  });

  it.each([true, false])('a project the account does not hold stops (yes=%s), naming project and login, with codemie setup; nothing saved', async (yes) => {
    const s = await arrange({ profiles: ['work'] });
    s.fetchUserInfo.mockResolvedValue({
      userId: '1', name: 'w', username: 'w', isAdmin: false, picture: '', knowledgeBases: [],
      applications: ['someone-else'], applications_admin: [],
    });
    const { resolveConnectDestination } = await import('../connect-destination.js');
    const { ConfigurationError } = await import('@/utils/errors.js');

    const error = await resolveConnectDestination({ profile: 'work', yes }).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(ConfigurationError);
    const message = (error as Error).message;
    expect(message).toContain('work-proj');
    expect(message).toContain('w@example.com');
    expect(message).toContain('codemie setup');
    expect(s.prompt).not.toHaveBeenCalled();
    await expect(readFile(file, 'utf-8')).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('a project the account does not hold stops before the replace question; the stored destination stays', async () => {
    const before = await store(WORK_DESTINATION);
    const s = await arrange({ profiles: ['work', 'other'] });
    s.fetchUserInfo.mockResolvedValue({
      userId: '1', name: 'w', username: 'w', isAdmin: false, picture: '', knowledgeBases: [],
      applications: ['work-proj'], applications_admin: [],
    });
    const { resolveConnectDestination } = await import('../connect-destination.js');

    await expect(resolveConnectDestination({ profile: 'other', yes: false })).rejects.toThrow(/other-proj/);

    expect(s.prompt).not.toHaveBeenCalled();
    expect(log).not.toHaveBeenCalled();
    expect(await readFile(file, 'utf-8')).toBe(before);
  });

  it.each([
    [401, 'Authentication failed - invalid or expired credentials'],
    [403, 'Authentication failed - invalid or expired credentials'],
    [302, 'Failed to fetch user info: 302 Found'],
  ])('a %i answer stops with the sign-in command, with and without --yes; nothing saved', async (statusCode, text) => {
    const s = await arrange({ profiles: ['work'] });
    const { CodeMieUserInfoError } = await import('@/providers/core/codemie-auth-helpers.js');
    s.fetchUserInfo.mockRejectedValue(new CodeMieUserInfoError(text, statusCode));
    const { resolveConnectDestination } = await import('../connect-destination.js');
    const { ConfigurationError } = await import('@/utils/errors.js');

    for (const yes of [true, false]) {
      const error = await resolveConnectDestination({ profile: 'work', yes }).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(ConfigurationError);
      expect((error as Error).message).toContain('codemie profile login --url https://work.example.com');
    }
    await expect(readFile(file, 'utf-8')).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it.each([
    ['a timeout', () => new Error('Request timeout after 5000ms')],
    ['a 500 answer', async () => new (await import('@/providers/core/codemie-auth-helpers.js')).CodeMieUserInfoError('Failed to fetch user info: 500 Internal Server Error', 500)],
    ['a body that is not JSON', () => new SyntaxError('Unexpected token < in JSON at position 0')],
    // What the user-info read throws for a 2xx answer that is no user's record.
    ['a 2xx answer that is no user record', async () => new (await import('@/providers/core/codemie-auth-helpers.js')).CodeMieUserInfoError('Invalid user info response: not a user record', undefined)],
  ])('a request that fails (%s) stops with one line, with and without --yes; nothing saved', async (_label, failure) => {
    const s = await arrange({ profiles: ['work'] });
    s.fetchUserInfo.mockRejectedValue(await failure());
    const { resolveConnectDestination } = await import('../connect-destination.js');
    const { ConfigurationError } = await import('@/utils/errors.js');

    for (const yes of [true, false]) {
      const error = await resolveConnectDestination({ profile: 'work', yes }).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(ConfigurationError);
      expect((error as Error).message).toBe('Project access could not be checked: the projects of w@example.com could not be fetched. Nothing was saved.');
    }
    expect(stderr).not.toHaveBeenCalled();
    await expect(readFile(file, 'utf-8')).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it.each([
    ['answered as it is', (s: Awaited<ReturnType<typeof arrange>>) =>
      s.fetchUserInfo.mockResolvedValue({ userId: '1', name: 'w', username: 'w' } as Awaited<ReturnType<typeof s.fetchUserInfo>>)],
    ['refused by the shape check of the user-info read ({})', async (s: Awaited<ReturnType<typeof arrange>>) => {
      const { ConfigurationError } = await import('@/utils/errors.js');
      s.fetchUserInfo.mockRejectedValue(new ConfigurationError('Invalid user info response: missing applications arrays'));
    }],
  ])('an answer without the project arrays (%s) goes on with the one line; the destination is saved', async (_label, answer) => {
    const s = await arrange({ profiles: ['work'] });
    await answer(s);
    const { resolveConnectDestination, destinationSaver } = await import('../connect-destination.js');

    const r = await resolveConnectDestination({ profile: 'work', yes: true });
    await destinationSaver(r, [])();

    expect(r).toMatchObject({ destination: WORK_DESTINATION, changed: true });
    expect(stderr).toHaveBeenCalledTimes(1);
    expect(stderrText()).toMatch(/access was not checked/);
    expect(stderrText()).toContain('work-proj');
    expect(log).not.toHaveBeenCalled();
    expect(JSON.parse(await readFile(file, 'utf-8'))).toMatchObject(WORK_DESTINATION);
  });

  it('the stored destination kept without --profile makes no request', async () => {
    await store(WORK_DESTINATION);
    const s = await arrange({ profiles: ['work'] });
    const { resolveConnectDestination } = await import('../connect-destination.js');

    await resolveConnectDestination({ yes: false });

    expect(s.fetchUserInfo).not.toHaveBeenCalled();
  });

  it('--profile naming the identical stored destination makes no request', async () => {
    await store(WORK_DESTINATION);
    const s = await arrange({ profiles: ['work'] });
    const { resolveConnectDestination } = await import('../connect-destination.js');

    await resolveConnectDestination({ profile: 'work', yes: false });

    expect(s.fetchUserInfo).not.toHaveBeenCalled();
  });

  it('the same destination under a changed login address is checked', async () => {
    await store({ ...WORK_DESTINATION, loginUrl: 'https://work.example.com/old' });
    const s = await arrange({ profiles: ['work'] });
    const { resolveConnectDestination } = await import('../connect-destination.js');

    await resolveConnectDestination({ profile: 'work', yes: true });

    expect(s.fetchUserInfo).toHaveBeenCalledTimes(1);
  });
});

describe('over the local folder', () => {
  async function localFolder(): Promise<void> {
    const { writeLocalFolderDestination } = await import('@/cli/commands/shared/analytics-collection/stored-destination.js');
    await writeLocalFolderDestination();
  }

  it('a connection record is not taken while the record is the local folder: the profile chosen as with no destination', async () => {
    const s = await arrange({ profiles: ['work', 'prod'], record: 'prod' });
    await localFolder();
    s.prompt.mockResolvedValueOnce({ profile: 'work' });
    const { resolveConnectDestination } = await import('../connect-destination.js');

    const r = await resolveConnectDestination({ yes: false });

    expect(s.prompt).toHaveBeenCalledTimes(1);
    expect(r?.destination).toEqual(WORK_DESTINATION);
    expect(r?.changed).toBe(true);
  });

  const LINE =
    'Project `work-proj` (`https://work.example.com/code-assistant-api`) replaces the local folder. Sessions already stored are still delivered by the daily job; what the local proxy has not stored yet is dropped.';

  it('--yes answers yes: the line, no question', async () => {
    const s = await arrange();
    const { confirmLocalReplacement } = await import('../local-replacement.js');

    expect(await confirmLocalReplacement(WORK_DESTINATION, true, 'codemie proxy connect')).toBe(true);
    expect(printed()).toEqual([LINE]);
    expect(s.prompt).not.toHaveBeenCalled();
  });

  it('in a terminal: asked y/N, No by default; No changes nothing', async () => {
    const s = await arrange();
    s.prompt.mockResolvedValueOnce({ answer: false });
    const { confirmLocalReplacement } = await import('../local-replacement.js');

    expect(await confirmLocalReplacement(WORK_DESTINATION, false, 'codemie proxy connect')).toBe(false);
    expect(s.prompt.mock.calls[0][0]).toEqual([expect.objectContaining({ type: 'confirm', default: false })]);
    expect(printed()).toEqual([LINE, 'The local folder was not replaced. Nothing was changed.']);
  });

  it('no terminal and no --yes: one ConfigurationError, nothing asked', async () => {
    const s = await arrange();
    const { isNonInteractiveEnvironment } = await import('@/utils/interactive.js');
    vi.mocked(isNonInteractiveEnvironment).mockReturnValue(true);
    const { confirmLocalReplacement } = await import('../local-replacement.js');
    const { ConfigurationError } = await import('@/utils/errors.js');

    const error = await confirmLocalReplacement(WORK_DESTINATION, false, 'codemie proxy connect --codex-desktop').catch((e: unknown) => e);

    expect(error).toBeInstanceOf(ConfigurationError);
    expect((error as Error).message).toBe(
      `${LINE}\nReplacing the local folder needs confirmation, but no interactive terminal is available. Nothing was changed.\n` +
        'Confirm it with --yes — run: codemie proxy connect --codex-desktop --yes'
    );
    expect(s.prompt).not.toHaveBeenCalled();
  });

  it('the replacement: the project record written after the start, the local spool removed', async () => {
    await localFolder();
    const spool = join(home, 'analytics', 'spool');
    await mkdir(spool, { recursive: true });
    const { writeFile } = await import('node:fs/promises');
    await writeFile(join(spool, 's9.hooks.ndjson'), '');
    const { replaceLocalFolder } = await import('../local-replacement.js');
    const { readBackgroundChoice } = await import('@/cli/commands/shared/analytics-collection/stored-destination.js');
    const seen: string[] = [];

    expect(await replaceLocalFolder(WORK_DESTINATION, async () => {
      seen.push((await readBackgroundChoice()).kind);
      return 'started';
    })).toBe('started');

    expect(seen).toEqual(['local-folder']);
    expect(await readBackgroundChoice()).toMatchObject({ kind: 'project', value: WORK_DESTINATION });
    const { existsSync } = await import('node:fs');
    expect(existsSync(spool)).toBe(false);
  });

  it('a start that fails: the local-folder record stays, the move marker and the folder files as they were', async () => {
    await localFolder();
    const folder = join(home, 'analytics', 'sessions');
    await mkdir(folder, { recursive: true });
    // A move whose session left the spool: settling it would cut the folder file back to the marker's length 0.
    const streams = { hooks: 0, logsJson: 0, metricsJson: 0, tracesJson: 0 };
    const marker = JSON.stringify({ lengths: {}, from: streams, upto: streams, nowMs: 0 });
    await writeFile(join(folder, 's9.moving'), marker);
    await writeFile(join(folder, 's9.hooks.jsonl'), '{"line":1}\n');
    const { replaceLocalFolder } = await import('../local-replacement.js');
    const { readBackgroundChoice } = await import('@/cli/commands/shared/analytics-collection/stored-destination.js');

    await expect(replaceLocalFolder(WORK_DESTINATION, async () => { throw new Error('port in use'); })).rejects.toThrow('port in use');
    expect(await readBackgroundChoice()).toEqual({ kind: 'local-folder' });
    expect(await readFile(join(folder, 's9.moving'), 'utf-8')).toBe(marker);
    expect(await readFile(join(folder, 's9.hooks.jsonl'), 'utf-8')).toBe('{"line":1}\n');
  });

  it('a record that cannot be written: the daemon the start started stopped, the local-folder record and the spool kept', async () => {
    await localFolder();
    const spool = join(home, 'analytics', 'spool');
    await mkdir(spool, { recursive: true });
    await writeFile(join(spool, 's9.hooks.ndjson'), '');
    const { replaceLocalFolder } = await import('../local-replacement.js');
    const { readBackgroundChoice } = await import('@/cli/commands/shared/analytics-collection/stored-destination.js');
    const { stopDaemon } = await import('../daemon-manager.js');

    // No local daemon state: the only stop is the one after the record write. An empty owner: the store refuses the record.
    await expect(replaceLocalFolder({ ...WORK_DESTINATION, owner: '' }, async () => 'started'))
      .rejects.toThrow('The background destination was not saved: owner is empty.');

    expect(stopDaemon).toHaveBeenCalled();
    expect(await readBackgroundChoice()).toEqual({ kind: 'local-folder' });
    const { existsSync } = await import('node:fs');
    expect(existsSync(join(spool, 's9.hooks.ndjson'))).toBe(true);
  });

  it('a record that cannot be written over a daemon the start found running and kept: that daemon not stopped, the write error thrown', async () => {
    await localFolder();
    const { replaceLocalFolder } = await import('../local-replacement.js');
    const { readState, stopDaemon } = await import('../daemon-manager.js');
    vi.mocked(readState).mockResolvedValue({ pid: 4242, profile: 'work' } as Awaited<ReturnType<typeof readState>>);

    await expect(replaceLocalFolder({ ...WORK_DESTINATION, owner: '' }, async () => 'kept'))
      .rejects.toThrow('The background destination was not saved: owner is empty.');

    expect(stopDaemon).not.toHaveBeenCalled();
  });

  it('a record that cannot be written over a daemon the start replaced by its own: the new daemon stopped, the write error thrown', async () => {
    await localFolder();
    const { replaceLocalFolder } = await import('../local-replacement.js');
    const { readState, stopDaemon } = await import('../daemon-manager.js');
    const state = (pid: number) => ({ pid, profile: 'work' }) as Awaited<ReturnType<typeof readState>>;
    // The state names one process before the start and another after it.
    vi.mocked(readState).mockResolvedValueOnce(state(1)).mockResolvedValueOnce(state(1)).mockResolvedValue(state(2));

    await expect(replaceLocalFolder({ ...WORK_DESTINATION, owner: '' }, async () => 'started'))
      .rejects.toThrow('The background destination was not saved: owner is empty.');

    expect(stopDaemon).toHaveBeenCalledTimes(1);
  });

  it('a stop that rejects after a record that cannot be written: the write error is the one thrown', async () => {
    await localFolder();
    const { replaceLocalFolder } = await import('../local-replacement.js');
    const { readState, stopDaemon } = await import('../daemon-manager.js');
    vi.mocked(readState).mockResolvedValue(null);
    vi.mocked(stopDaemon).mockRejectedValueOnce(new Error('kill failed'));

    await expect(replaceLocalFolder({ ...WORK_DESTINATION, owner: '' }, async () => 'started'))
      .rejects.toThrow('The background destination was not saved: owner is empty.');
    expect(stopDaemon).toHaveBeenCalled();
  });

  // A folder's mode keeps no removal out on Windows, nor for root.
  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('a spool that cannot be removed after the record was written: the replacement resolves, the record is the project', async () => {
    await localFolder();
    const analytics = join(home, 'analytics');
    const spool = join(analytics, 'spool');
    await mkdir(spool, { recursive: true });
    await writeFile(join(spool, 's9.hooks.ndjson'), '');
    const { chmod } = await import('node:fs/promises');
    // A read-only parent: the spool folder cannot be unlinked from it.
    await chmod(analytics, 0o555);
    const { replaceLocalFolder } = await import('../local-replacement.js');
    const { readBackgroundChoice } = await import('@/cli/commands/shared/analytics-collection/stored-destination.js');

    try {
      expect(await replaceLocalFolder(WORK_DESTINATION, async () => 'started')).toBe('started');
    } finally {
      await chmod(analytics, 0o755);
    }

    expect(await readBackgroundChoice()).toMatchObject({ kind: 'project', value: WORK_DESTINATION });
    const { existsSync } = await import('node:fs');
    expect(existsSync(spool)).toBe(true);
  });
});

describe('activeSsoProfile', () => {
  it('no active profile name: null, nothing loaded', async () => {
    await arrange();
    const { ConfigLoader } = await import('@/utils/config.js');
    vi.mocked(ConfigLoader.getActiveProfileName).mockResolvedValue(null as unknown as string);
    const { __testing } = await import('../connect-destination.js');

    expect(await __testing.activeSsoProfile()).toBeNull();
    expect(ConfigLoader.load).not.toHaveBeenCalled();
  });

  it('an active profile that cannot be loaded: null, never throws', async () => {
    await arrange();
    const { ConfigLoader } = await import('@/utils/config.js');
    vi.mocked(ConfigLoader.load).mockRejectedValue(new Error('broken config'));
    const { __testing } = await import('../connect-destination.js');

    expect(await __testing.activeSsoProfile()).toBeNull();
  });

  it('an active profile of a non-SSO provider: isSso false', async () => {
    await arrange();
    const { ProviderRegistry } = await import('@/providers/index.js');
    vi.mocked(ProviderRegistry.getProvider).mockReturnValue({ name: 'litellm', authType: 'api-key' } as ReturnType<typeof ProviderRegistry.getProvider>);
    const { __testing } = await import('../connect-destination.js');

    expect(await __testing.activeSsoProfile()).toMatchObject({ name: 'work', isSso: false });
  });

  it('an SSO-backed active profile: its name, its config loaded by name, isSso true', async () => {
    await arrange({ profiles: ['work', 'prod'], active: 'prod' });
    const { ConfigLoader } = await import('@/utils/config.js');
    const { __testing } = await import('../connect-destination.js');

    const active = await __testing.activeSsoProfile();

    expect(active).toMatchObject({ name: 'prod', isSso: true, config: { name: 'prod' } });
    expect(ConfigLoader.load).toHaveBeenCalledWith(process.cwd(), { name: 'prod' });
  });
});

describe('chooseConnectProfile — a recorded profile other than the SSO-backed active one', () => {
  /** `work` active, `prod` recorded, in a terminal, no daemon running unless `daemon` names its profile. */
  async function arrangeStale(opts: { profiles?: string[]; daemon?: string; tty?: boolean } = {}) {
    const s = await arrange({ profiles: opts.profiles ?? ['work', 'prod'], active: 'work', record: 'prod' });
    const { isNonInteractiveEnvironment } = await import('@/utils/interactive.js');
    vi.mocked(isNonInteractiveEnvironment).mockReturnValue(opts.tty === false);
    const { readState, isDaemonAlive } = await import('../daemon-manager.js');
    vi.mocked(readState).mockResolvedValue(
      opts.daemon ? ({ pid: 4242, port: 1, profile: opts.daemon, startedAt: '2026-12-15T00:00:00Z' } as Awaited<ReturnType<typeof readState>>) : null
    );
    vi.mocked(isDaemonAlive).mockResolvedValue(Boolean(opts.daemon));
    return s;
  }

  const question = (prompt: ReturnType<typeof vi.fn>) => (prompt.mock.calls[0][0] as Array<Record<string, unknown>>)[0];

  it('in a terminal: one list, the active profile preselected, each choice naming its role and project', async () => {
    const s = await arrangeStale();
    s.prompt.mockResolvedValueOnce({ profile: 'work' });
    const { chooseConnectProfile } = await import('../connect-destination.js');

    const r = await chooseConnectProfile({ yes: false });

    expect(s.prompt).toHaveBeenCalledTimes(1);
    expect(question(s.prompt)).toMatchObject({
      message: 'Which profile should connect use?',
      default: 'work',
      choices: [
        { name: 'work — active profile, reports to work-proj', value: 'work' },
        { name: 'prod — last connect, reports to prod-proj', value: 'prod' },
      ],
    });
    expect(r).toMatchObject({ profileSource: 'active', config: { name: 'work' } });
    expect(r.recordNote).toBeUndefined();
  });

  it('in a terminal, the recorded profile picked: today\'s record result, with a note that it was kept at the prompt', async () => {
    const s = await arrangeStale();
    s.prompt.mockResolvedValueOnce({ profile: 'prod' });
    const { chooseConnectProfile } = await import('../connect-destination.js');

    const r = await chooseConnectProfile({ yes: false });

    expect(r).toMatchObject({ profileSource: 'record', config: { name: 'prod' } });
    expect(r.recordNote).toEqual({ active: 'work', destinationStored: false, keptAtPrompt: true });
  });

  it('a choice whose project cannot be looked up is labelled without one', async () => {
    const s = await arrangeStale();
    const { ConfigLoader } = await import('@/utils/config.js');
    vi.mocked(ConfigLoader.analyticsProjectOf).mockImplementation(async (name) => {
      if (name === 'prod') throw new Error('unreadable');
      return name ? PROFILES[name]?.codeMieProject : undefined;
    });
    s.prompt.mockResolvedValueOnce({ profile: 'work' });
    const { chooseConnectProfile } = await import('../connect-destination.js');

    await chooseConnectProfile({ yes: false });

    expect(question(s.prompt).choices).toEqual([
      { name: 'work — active profile, reports to work-proj', value: 'work' },
      { name: 'prod — last connect', value: 'prod' },
    ]);
  });

  // Installed inquirer never rejects on Ctrl+C; it closes the prompt and re-raises SIGINT on the process
  // (process.kill(process.pid, 'SIGINT')) and its promise never settles. promptForProfile owns SIGINT while
  // the list is shown, so connect still says "No profile was chosen. Nothing was changed." (EPMCDME-19181).
  it('the list closed with Ctrl+C (SIGINT re-raised, prompt never settles): no profile was chosen, nothing changed', async () => {
    const s = await arrangeStale();
    // Deliver the re-raised SIGINT only to listeners added during this test, never to the runner's own.
    const runnerListeners = new Set(process.listeners('SIGINT'));
    const kill = vi.spyOn(process, 'kill').mockImplementation(((pid: number, signal?: string | number) => {
      if (pid === process.pid && signal === 'SIGINT') {
        for (const listener of process.listeners('SIGINT')) {
          if (!runnerListeners.has(listener)) (listener as (signal: NodeJS.Signals) => void)('SIGINT');
        }
      }
      return true;
    }) as typeof process.kill);
    s.prompt.mockImplementationOnce((() => {
      setImmediate(() => process.kill(process.pid, 'SIGINT'));
      return new Promise<never>(() => undefined);
    }) as unknown as typeof s.prompt);
    const { chooseConnectProfile } = await import('../connect-destination.js');
    const { ConfigurationError } = await import('@/utils/errors.js');

    // Bounded: a connect still waiting on the never-settling list after 1s is the defect, not a hang.
    const stillWaiting = Symbol('still waiting at the profile list');
    let timer: NodeJS.Timeout | undefined;
    const error = await Promise.race([
      chooseConnectProfile({ yes: false }).catch((e: unknown) => e),
      new Promise((resolve) => { timer = setTimeout(() => resolve(stillWaiting), 1000); }),
    ]);
    clearTimeout(timer);
    kill.mockRestore();

    expect(error).toBeInstanceOf(ConfigurationError);
    expect((error as Error).message).toBe('No profile was chosen. Nothing was changed.');
  });

  it.each([
    ['--yes', { yes: true }, true, false],
    ['no terminal', { yes: false }, false, false],
    ['the setup reconnect (keepRecordedProfile)', { yes: false, keepRecordedProfile: true }, true, false],
    ['a destination stored', { yes: false }, true, true],
  ] as const)('%s: the recorded profile as today, no prompt, a note naming the active profile', async (_label, options, tty, stored) => {
    if (stored) await store(WORK_DESTINATION);
    const s = await arrangeStale({ tty });
    const { chooseConnectProfile } = await import('../connect-destination.js');

    const r = await chooseConnectProfile(options);

    expect(s.prompt).not.toHaveBeenCalled();
    expect(s.deprecate).not.toHaveBeenCalled();
    expect(r).toMatchObject({ profileSource: 'record', config: { name: 'prod' } });
    expect(r.recordNote).toEqual({ active: 'work', destinationStored: stored, keptAtPrompt: false });
  });

  it('the active profile not SSO-backed: today\'s record result, no note', async () => {
    const s = await arrangeStale();
    const { ConfigLoader } = await import('@/utils/config.js');
    const { ProviderRegistry } = await import('@/providers/index.js');
    vi.mocked(ConfigLoader.load).mockImplementation(async (_cwd, options) => {
      const name = (options as { name?: string } | undefined)?.name ?? 'work';
      return (name === 'work' ? { ...PROFILES.work, provider: 'litellm' } : PROFILES[name]) as unknown as Awaited<ReturnType<typeof ConfigLoader.load>>;
    });
    vi.mocked(ProviderRegistry.getProvider).mockImplementation(
      (name: string) => ({ name, authType: name === 'ai-run-sso' ? 'sso' : 'api-key' }) as ReturnType<typeof ProviderRegistry.getProvider>
    );
    const { chooseConnectProfile } = await import('../connect-destination.js');

    const r = await chooseConnectProfile({ yes: false });

    expect(s.prompt).not.toHaveBeenCalled();
    expect(r).toMatchObject({ profileSource: 'record', config: { name: 'prod' } });
    expect(r.recordNote).toBeUndefined();
  });

  it('the recorded profile is the active one: today\'s record result, no note', async () => {
    const s = await arrangeStale();
    const { ConfigLoader } = await import('@/utils/config.js');
    vi.mocked(ConfigLoader.getActiveProfileName).mockResolvedValue('prod');
    const { chooseConnectProfile } = await import('../connect-destination.js');

    const r = await chooseConnectProfile({ yes: false });

    expect(s.prompt).not.toHaveBeenCalled();
    expect(r).toMatchObject({ profileSource: 'record', config: { name: 'prod' } });
    expect(r.recordNote).toBeUndefined();
  });

  it('no profile named active (an SSO config made from the environment): today\'s record result, no note', async () => {
    const s = await arrangeStale();
    const { ConfigLoader } = await import('@/utils/config.js');
    vi.mocked(ConfigLoader.getActiveProfileName).mockResolvedValue(null as unknown as string);
    const { chooseConnectProfile } = await import('../connect-destination.js');

    const r = await chooseConnectProfile({ yes: false });

    expect(s.prompt).not.toHaveBeenCalled();
    expect(r).toMatchObject({ profileSource: 'record', config: { name: 'prod' } });
    expect(r.recordNote).toBeUndefined();
  });

  it('a daemon running on the active profile: the active profile, no question', async () => {
    const s = await arrangeStale({ daemon: 'work' });
    const { chooseConnectProfile } = await import('../connect-destination.js');

    const r = await chooseConnectProfile({ yes: false });

    expect(s.prompt).not.toHaveBeenCalled();
    expect(r).toMatchObject({ profileSource: 'active', config: { name: 'work' } });
    expect(r.recordNote).toBeUndefined();
  });

  it.each([
    ['--yes', { yes: true }, true, false],
    ['no terminal', { yes: false }, false, false],
  ] as const)('a daemon running on the active profile, %s: the active profile, no prompt, no note', async (_label, options, tty) => {
    const s = await arrangeStale({ daemon: 'work', tty });
    const { chooseConnectProfile } = await import('../connect-destination.js');

    const r = await chooseConnectProfile(options);

    expect(s.prompt).not.toHaveBeenCalled();
    expect(r).toMatchObject({ profileSource: 'active', config: { name: 'work' } });
    expect(r.recordNote).toBeUndefined();
  });

  it.each([
    ['the setup reconnect (keepRecordedProfile)', { yes: false, keepRecordedProfile: true }, false],
    ['the setup reconnect with --yes', { yes: true, keepRecordedProfile: true }, false],
    ['a destination stored', { yes: false }, true],
    ['a destination stored, --yes', { yes: true }, true],
  ] as const)('a daemon running on the active profile, %s: the recorded profile is kept, no prompt, a note', async (_label, options, stored) => {
    if (stored) await store(WORK_DESTINATION);
    const s = await arrangeStale({ daemon: 'work' });
    const { chooseConnectProfile } = await import('../connect-destination.js');

    const r = await chooseConnectProfile(options);

    expect(s.prompt).not.toHaveBeenCalled();
    expect(r).toMatchObject({ profileSource: 'record', config: { name: 'prod' } });
    expect(r.recordNote).toEqual({ active: 'work', destinationStored: stored, keptAtPrompt: false });
  });

  it('a daemon running on the recorded profile: the list labels it last connect, not running proxy', async () => {
    const s = await arrangeStale({ daemon: 'prod' });
    s.prompt.mockResolvedValueOnce({ profile: 'prod' });
    const { chooseConnectProfile } = await import('../connect-destination.js');

    const r = await chooseConnectProfile({ yes: false });

    expect(question(s.prompt).choices).toEqual([
      { name: 'work — active profile, reports to work-proj', value: 'work' },
      { name: 'prod — last connect, reports to prod-proj', value: 'prod' },
    ]);
    expect(r).toMatchObject({ profileSource: 'record', config: { name: 'prod' } });
    expect(r.recordNote).toEqual({ active: 'work', destinationStored: false, keptAtPrompt: true });
  });

  it('a daemon running on a third profile: the list offers it as the running proxy; picking it uses it', async () => {
    const s = await arrangeStale({ profiles: ['work', 'prod', 'other'], daemon: 'other' });
    s.prompt.mockResolvedValueOnce({ profile: 'other' });
    const { chooseConnectProfile } = await import('../connect-destination.js');

    const r = await chooseConnectProfile({ yes: false });

    expect(question(s.prompt).choices).toEqual([
      { name: 'work — active profile, reports to work-proj', value: 'work' },
      { name: 'other — running proxy, reports to other-proj', value: 'other' },
    ]);
    expect(r).toMatchObject({ profileSource: 'chosen', config: { name: 'other' } });
    expect(r.recordNote).toEqual({ active: 'work', destinationStored: false, keptAtPrompt: true });
  });

  it('a local-folder daemon is not a running profile: the list compares against the record', async () => {
    const s = await arrangeStale({ daemon: 'work' });
    const { readState } = await import('../daemon-manager.js');
    vi.mocked(readState).mockResolvedValue({ pid: 4242, port: 1, profile: 'work', mode: 'local', startedAt: '' } as Awaited<ReturnType<typeof readState>>);
    s.prompt.mockResolvedValueOnce({ profile: 'work' });
    const { chooseConnectProfile } = await import('../connect-destination.js');

    await chooseConnectProfile({ yes: false });

    expect(s.prompt).toHaveBeenCalledTimes(1);
  });

  // @case TC-001
  it('--profile names a third profile: it is used over the record and the active profile, no list, no note', async () => {
    const s = await arrangeStale({ profiles: ['work', 'prod', 'other'] });
    const { chooseConnectProfile } = await import('../connect-destination.js');

    const r = await chooseConnectProfile({ yes: false, profile: 'other' });

    expect(s.prompt).not.toHaveBeenCalled();
    expect(r).toMatchObject({ profileSource: 'explicit', config: { name: 'other' } });
    expect(r.recordNote).toBeUndefined();
  });
});

describe('recordedProfileHint', () => {
  it('no note: empty', async () => {
    const { recordedProfileHint } = await import('../connect-destination.js');

    expect(recordedProfileHint('prod', undefined)).toBe('');
  });

  it.each([
    [false, false, '(from the existing proxy connection; the active profile is "work". To use it: codemie proxy connect --profile work)'],
    [true, false, '(from the existing proxy connection; the active profile is "work". To use it: codemie proxy connect --profile work) Background analytics still go to the saved destination.'],
    [false, true, '(from the existing proxy connection; the active profile is "work". To use it: codemie proxy connect --profile work) To stop this question: codemie profile switch prod'],
  ])('destinationStored=%s keptAtPrompt=%s', async (destinationStored, keptAtPrompt, expected) => {
    const { recordedProfileHint } = await import('../connect-destination.js');

    expect(recordedProfileHint('prod', { active: 'work', destinationStored, keptAtPrompt })).toBe(expected);
  });

  it('profile names are printed without control characters', async () => {
    const { recordedProfileHint } = await import('../connect-destination.js');

    const hint = recordedProfileHint('pr\u001b[2Kod', { active: 'wo\u0007rk', destinationStored: false, keptAtPrompt: true });

    expect(hint).not.toContain('\u0007');
    expect(hint).not.toContain('\u001b');
  });
});
