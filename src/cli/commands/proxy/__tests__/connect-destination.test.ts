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
  ConfigLoader: { load: vi.fn(), listProfiles: vi.fn(), getActiveProfileName: vi.fn(), analyticsProjectOf: vi.fn() },
}));
vi.mock('@/providers/index.js', () => ({ ProviderRegistry: { getProvider: vi.fn() } }));
vi.mock('@/providers/plugins/sso/sso.auth.js', () => ({ CodeMieSSO: vi.fn() }));
vi.mock('../daemon-manager.js', () => ({ readConnectionRecord: vi.fn() }));
vi.mock('inquirer', () => ({ default: { prompt: vi.fn() } }));
vi.mock('@/utils/interactive.js', () => ({ isNonInteractiveEnvironment: vi.fn(() => false) }));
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
  const { CodeMieSSO } = await import('@/providers/plugins/sso/sso.auth.js');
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
  vi.mocked(ProviderRegistry.getProvider).mockReturnValue({ name: 'ai-run-sso', authType: 'sso' } as ReturnType<typeof ProviderRegistry.getProvider>);
  vi.mocked(CodeMieSSO).mockImplementation(function MockCodeMieSSO() {
    return {
      getStoredCredentials: vi.fn(async (url: string) => {
        const login = LOGINS[new URL(url).host];
        return login ? { cookies: { session: 'c' }, ...login } : null;
      }),
    };
  } as unknown as typeof CodeMieSSO);
  vi.mocked(readConnectionRecord).mockResolvedValue(
    opts.record ? { version: 1, profile: opts.record, updatedAt: '2026-12-01T00:00:00Z' } : null
  );
  const inquirer = (await import('inquirer')).default;
  const { deprecate } = await import('@/cli/deprecation.js');
  return { prompt: vi.mocked(inquirer.prompt), deprecate: vi.mocked(deprecate) };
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
  await rm(home, { recursive: true, force: true });
});

describe('resolveConnectDestination — no destination stored', () => {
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

  it('exactly one SSO-backed profile: uses it without asking (AC2)', async () => {
    const s = await arrange({ profiles: ['work'], active: 'prod' });
    const { resolveConnectDestination } = await import('../connect-destination.js');

    const r = await resolveConnectDestination({ yes: false });

    expect(s.prompt).not.toHaveBeenCalled();
    expect(r?.config.name).toBe('work');
    expect(r?.destination).toEqual(WORK_DESTINATION);
  });

  it('a connection record without a destination: the record\'s profile, no prompt (AC18)', async () => {
    const s = await arrange({ profiles: ['work', 'prod'], record: 'prod' });
    const { resolveConnectDestination } = await import('../connect-destination.js');

    const r = await resolveConnectDestination({ yes: false });

    expect(s.prompt).not.toHaveBeenCalled();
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

  it('a profile with no global project stops even when the folder resolves one (AC5)', async () => {
    await arrange({ profiles: ['noproj'], repoLocalProject: 'repo-local-proj' });
    const { resolveConnectDestination } = await import('../connect-destination.js');

    await expect(resolveConnectDestination({ profile: 'noproj', yes: true })).rejects.toThrow(/has no CodeMie project/);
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
